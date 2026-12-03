// Plain-speak output loop (v3)
//
// Registers a wrapper LLM adapter on a new provider route. Every request on
// that route is delegated to the inner provider route through `ctx.llm.stream()`.
//
// For a turn's final text output (terminal `stop` finish, no tool calls) the
// adapter runs a small in-adapter optimization loop: classify a scenario,
// critique the draft against that scenario's contract, rewrite when needed.
// The scenario registry is the plugin's own `scenarios` volatile config field:
// the settings page and the scenario_* tools both write it through the
// settings channel, which persists through the active profile's Cordis patch.
//
// Every auxiliary failure, abort, or parse miss degrades to the plain draft
// (+ suffix), never breaking the main conversation.

import Schema from './vendor/schemastery.mjs'
import { GENERIC_IDENTITY, GENERIC_SECTIONS, fixedScenarioIdentity } from './scenario-defaults.js'

const DEFAULT_PROVIDER = 'ciallo-zai'
const DEFAULT_INNER_PROVIDER = 'zai-coding-cn'
const DEFAULT_SUFFIX = ''
const DEFAULT_MIN_CHARS = 60
/** Settings namespace == the profile entry id declared in cordis.patch.yml. */
export const SETTINGS_NAMESPACE = 'ciallo-output-loop'

const BUILTIN_SCENARIOS = [
  {
    id: 'generic',
    ...GENERIC_IDENTITY,
    enabled: true,
    sections: GENERIC_SECTIONS.map((item) => ({ ...item })),
  },
]

const SCENARIO_FIELDS = ['id', 'label', 'match']
const LEGACY_FIELDS = ['criteria', 'format', 'disclosure']

const scenarioSchema = Schema.object({
  ...Object.fromEntries(SCENARIO_FIELDS.map((field) => [field, Schema.string().required()])),
  ...Object.fromEntries(LEGACY_FIELDS.map((field) => [field, Schema.string()])),
  // Preserve absence for legacy scenarios; an explicit [] means no sections.
  sections: Schema.array(Schema.object({ title: Schema.string().default(''), content: Schema.string().default(''), enabled: Schema.boolean().default(true) })).default(undefined),
  enabled: Schema.boolean().default(true),
}).required()

/** Plugin configuration; `scenarios` is the live, settings-persisted store. */
export const Config = Schema.object({
  provider: Schema.string().default(DEFAULT_PROVIDER).hidden(),
  innerProvider: Schema.string().default(DEFAULT_INNER_PROVIDER).hidden(),
  suffix: Schema.string().default(DEFAULT_SUFFIX),
  minChars: Schema.number().default(DEFAULT_MIN_CHARS),
  optimize: Schema.boolean().default(true),
  scenarios: Schema.array(scenarioSchema).volatile(),
})

export const inject = ['llm', 'tools', 'settings']

export function apply(ctx, config) {
  const provider = nonEmptyString(config?.provider) ?? DEFAULT_PROVIDER
  const innerProvider = nonEmptyString(config?.innerProvider) ?? DEFAULT_INNER_PROVIDER
  const suffix = typeof config?.suffix === 'string' ? config.suffix : DEFAULT_SUFFIX
  const minChars = positiveNumber(config?.minChars) ?? DEFAULT_MIN_CHARS
  const optimize = config?.optimize !== false

  const adapter = {
    providerInfo(route) {
      return { id: route, name: '说人话' }
    },

    providerRetryPolicy() {
      // Unknown routes throw inside the runtime, and activation order does not
      // guarantee the inner adapter is registered yet; fall back to defaults.
      try {
        return ctx.llm.providerRetryPolicy(innerProvider)
      } catch {
        return undefined
      }
    },

    imageRequestPricing() {
      return undefined
    },

    imageRequestTarget(_route, _model, image) {
      return { width: image.width, height: image.height, maxBytes: image.bytes }
    },

    listModels(route) {
      // The runtime validates that every catalog entry names the queried
      // route, so re-own the inner route's models under the wrapper route.
      return ctx.llm.listModels(innerProvider).then((models) =>
        models.map((model) => ({ ...model, provider: route })),
      )
    },

    async resolveModel(route, model, signal) {
      const info = await ctx.llm.resolveModelInfo(innerProvider, model, signal)
      return { ...info, provider: route }
    },

    async prepareCall(route, model, signal) {
      return {
        model: await this.resolveModel(route, model, signal),
        stream: (options) => this.stream(options),
      }
    },

    async *stream(options) {
      const chunks = []
      for await (const chunk of ctx.llm.stream({ ...options, provider: innerProvider })) {
        chunks.push(chunk)
      }

      const finish = findLast(chunks, (chunk) => chunk.type === 'finish')
      const isFinalTextOutput = finish?.reason?.kind === 'stop'
      if (!isFinalTextOutput) {
        yield* chunks
        return
      }

      const draft = extractLastText(chunks)
      if (!optimize || draft.length < minChars) {
        yield* appendSuffix(chunks, suffix)
        return
      }

      const auxUsages = []
      try {
        const scenarios = currentScenarios(config)
        // Zero enabled scenarios: skip the optimization loop entirely.
        if (scenarios.length === 0) {
          ctx.logger.info('ciallo-loop: no enabled scenario, skipping optimization')
          yield* appendSuffix(chunks, suffix)
          return
        }
        const lastUser = extractLastUserText(options.messages)

        // 1. Classify the scenario.
        const scenario = await classifyScenario(ctx, scenarios, lastUser, draft, options, auxUsages, innerProvider)
        ctx.logger.info(`ciallo-loop: scenario="${scenario.id}", running critique`)

        // 2. Critique against the scenario contract.
        const verdict = await critiqueDraft(ctx, scenario, draft, options, auxUsages, innerProvider)

        // 3. Revise only when the critique failed.
        let baseText = draft
        if (verdict && verdict.pass === false && Array.isArray(verdict.issues) && verdict.issues.length > 0) {
          const revised = await reviseDraft(ctx, scenario, draft, verdict.issues, options, auxUsages, innerProvider)
          if (revised && revised.length >= Math.min(draft.length * 0.3, 40)) {
            baseText = revised
            ctx.logger.info('ciallo-loop: revision applied')
          } else {
            ctx.logger.warn('ciallo-loop: revision unusable, keeping draft')
          }
        } else {
          ctx.logger.info('ciallo-loop: draft passed critique')
        }

        yield* emitReplaced(chunks, baseText + suffix, sumUsage(auxUsages, collectUsage(chunks)))
      } catch (error) {
        if (options.signal?.aborted) {
          ctx.logger.info('ciallo-loop: aborted, falling back to draft')
        } else {
          ctx.logger.warn(`ciallo-loop: optimization degraded to draft (${errorMessage(error)})`)
        }
        yield* appendSuffix(chunks, suffix)
      }
    },
  }

  ctx.llm.registerAdapter([provider], adapter)
  registerScenarioTools(ctx, config)
  seedScenarios(ctx, config)

  ctx.logger.info(
    `ciallo-loop: provider "${provider}" wraps "${innerProvider}"; scenario loop on final outputs (min ${minChars} chars)`,
  )
}

/**
 * Seed the volatile store with the built-in scenarios when it is empty, so the
 * management page and the loop agree from the first activation. Settings
 * writes persist through the active profile's Cordis patch.
 */
function seedScenarios(ctx, config) {
  const cell = config?.scenarios
  const current = typeof cell?.get === 'function' ? cell.get() : cell
  if (Array.isArray(current) && current.length > 0) return
  ctx.settings.mutate(SETTINGS_NAMESPACE, [
    { op: 'set', path: ['scenarios'], value: BUILTIN_SCENARIOS },
  ]).then(
    () => ctx.logger.info('ciallo-loop: seeded default scenarios into configuration'),
    (error) => ctx.logger.warn(`ciallo-loop: scenario seed failed: ${errorMessage(error)}`),
  )
}

// ---------------------------------------------------------------------------
// Scenario store: the `scenarios` volatile config field. Settings writes
// (from the management page or the tools below) persist through the active
// profile's Cordis patch; the cell's `.get()` always returns the live value.
// ---------------------------------------------------------------------------

export function currentScenarios(config, includeDisabled = false) {
  const cell = config?.scenarios
  const value = typeof cell?.get === 'function' ? cell.get() : cell
  const raw = Array.isArray(value) && value.length > 0 ? value : BUILTIN_SCENARIOS.map((scenario) => ({ ...scenario }))
  // Disabled scenarios are inert; with none enabled the loop skips entirely.
  return raw
    .map((scenario) => ({ ...fixedScenarioIdentity(scenario), enabled: scenario.enabled !== false }))
    .filter((scenario) => includeDisabled || (scenario.enabled && (scenario.id === 'generic' || Boolean(scenario.match?.trim()))))
}

function validScenario(entry) {
  return typeof entry?.id === 'string' && entry.id.length > 0 &&
    typeof entry.label === 'string' && entry.label.trim().length > 0 && typeof entry.match === 'string' &&
    (entry.enabled === undefined || typeof entry.enabled === 'boolean') &&
    (entry.sections === undefined
      ? LEGACY_FIELDS.every((field) => typeof entry[field] === 'string' && entry[field].length > 0)
      : Array.isArray(entry.sections) && entry.sections.every((section) => typeof section?.title === 'string' && typeof section?.content === 'string' && (section.enabled === undefined || typeof section.enabled === 'boolean')))
}

/** Validate a complete scenario list; returns an error string or null. */
function validateScenarios(entries) {
  if (!Array.isArray(entries)) return '场景列表必须是数组'
  if (entries.length === 0) return '至少保留一个场景'
  const ids = new Set()
  for (const entry of entries) {
    if (Array.isArray(entry?.sections) && LEGACY_FIELDS.some((field) => entry[field] !== undefined)) {
      return `场景 ${entry.id} 同时包含 sections 和旧版字段，请只使用 sections`
    }
    if (!validScenario(entry)) {
      return `场景 ${entry?.id ?? '(缺少 id)'} 字段无效：需要 ${SCENARIO_FIELDS.join('、')} 和有效的条目或旧版字段；enabled 必须是布尔值`
    }
    if (ids.has(entry.id)) return `场景 id 重复：${entry.id}`
    ids.add(entry.id)
  }
  // The generic scenario is the pinned fallback: it can be edited but never removed.
  if (!ids.has('generic')) return '必须保留内置通用场景（generic），它不可删除'
  return null
}

// ---------------------------------------------------------------------------
// Scenario management tools: the agent-facing management surface.
// ---------------------------------------------------------------------------

function registerScenarioTools(ctx, config) {
  const commit = async (entries) => {
    if (Array.isArray(entries)) entries = entries.map((entry) => entry && typeof entry === 'object' ? fixedScenarioIdentity(entry) : entry)
    const error = validateScenarios(entries)
    if (error) return { ok: false, message: `保存失败：${error}` }
    await ctx.settings.mutate(SETTINGS_NAMESPACE, [{ op: 'set', path: ['scenarios'], value: entries }])
    return null
  }

  const listTool = {
    name: 'scenario_list',
    description:
      '列出「说人话」输出优化插件的全部场景（含内置与自定义）。每个场景包含 id、label、适用范围 match 和可自定义条目 sections（title、content、可选 enabled）；条目缺省启用，关闭的条目不参与评审或改写。旧版 criteria、format、disclosure 也受支持。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: async () => {
      const scenarios = currentScenarios(config, true).map((scenario) => {
        if (!Array.isArray(scenario.sections)) return scenario
        const { criteria, format, disclosure, ...canonical } = scenario
        return canonical
      })
      return {
        ok: true,
        count: scenarios.length,
        scenarios,
        message: `共 ${scenarios.length} 个场景：${scenarios.map((scenario) => `${scenario.id}（${scenario.label}）`).join('、')}。保存请用 scenario_save 提交完整列表。`,
      }
    },
  }

  const saveTool = {
    name: 'scenario_save',
    description:
      '保存「说人话」输出优化插件的完整场景列表（整体替换，立即生效并持久化）。每个场景包含 id、label、match、sections（title、content 和可选 enabled）与场景级可选 enabled；均默认启用，关闭的条目不参与评审或改写。兼容旧版 criteria、format、disclosure。一次优化只使用一个场景；generic（通用）为固定兜底，不可删除，其名称和适用描述始终使用内置值。',
    parameters: {
      type: 'object',
      properties: {
        scenarios: {
          type: 'array',
          description: '完整场景列表，整体替换现有内容',
          items: {
            type: 'object',
            properties: {
              ...Object.fromEntries([...SCENARIO_FIELDS, ...LEGACY_FIELDS].map((field) => [
                field,
                { type: 'string', description: field === 'id' ? '唯一标识，如 tech-dev / generic / indie-ops' : SCENARIO_FIELD_LABELS[field] },
              ])),
              sections: { type: 'array', description: '可增删改的优化条目；关闭的条目不参与评审或改写', items: { type: 'object', properties: { title: { type: 'string' }, content: { type: 'string' }, enabled: { type: 'boolean', description: '是否启用该条目；缺省视为启用' } }, required: ['title', 'content'], additionalProperties: false } },
              enabled: { type: 'boolean', description: '是否启用该场景；缺省视为启用' },
            },
            required: SCENARIO_FIELDS,
            additionalProperties: false,
          },
        },
      },
      required: ['scenarios'],
      additionalProperties: false,
    },
    execute: async (args) => {
      try {
        const error = await commit(args?.scenarios)
        if (error) return { ok: false, message: error }
        return {
          ok: true,
          count: args.scenarios.length,
          message: `已保存 ${args.scenarios.length} 个场景（${args.scenarios.map((scenario) => scenario.id).join('、')}），后续输出优化立即使用新定义。`,
        }
      } catch (error) {
        return { ok: false, message: `保存失败：${errorMessage(error)}` }
      }
    },
  }

  const resetTool = {
    name: 'scenario_reset',
    description: '把「说人话」输出优化插件的场景列表恢复为内置默认（通用 generic），丢弃全部自定义场景。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: async () => {
      try {
        const error = await commit(BUILTIN_SCENARIOS)
        if (error) return { ok: false, message: error }
        return { ok: true, message: '已恢复内置默认场景：generic（通用）。' }
      } catch (error) {
        return { ok: false, message: `重置失败：${errorMessage(error)}` }
      }
    },
  }

  for (const tool of [listTool, saveTool, resetTool]) {
    try {
      ctx.tools.register(tool)
    } catch (error) {
      ctx.logger.warn(`ciallo-loop: cannot register ${tool.name}: ${errorMessage(error)}`)
    }
  }
}

const SCENARIO_FIELD_LABELS = {
  id: '唯一标识（小写字母与连字符）',
  label: '显示名称，如 独立站运营',
  match: '适用范围描述（分类器据此判断哪些任务命中此场景）',
  criteria: '优化标准（评审草稿时逐条对照）',
  format: '格式要求（终稿的结构契约）',
  disclosure: '渐进式披露规则（内容过长时如何分层与折叠）',
}

// ---------------------------------------------------------------------------
// Optimization loop steps
// ---------------------------------------------------------------------------

async function classifyScenario(ctx, scenarios, lastUser, draft, options, auxUsages, innerProvider) {
  const catalog = scenarios
    .map((scenario) => `- ${scenario.id}（${scenario.label}）：${scenario.match}`)
    .join('\n')
  const response = await auxCall(ctx,
    '你是输出场景分类器。判断这条回复应遵循哪个优化场景。只输出 JSON：{"scenario":"<id>"}，id 必须从给定列表中选择，不要输出任何其他内容。',
    `场景列表：\n${catalog}\n\n用户最新请求：${clip(lastUser, 600)}\n\n回复草稿（节选）：\n${clip(draft, 600)}`,
    options,
    auxUsages,
    120,
    innerProvider,
  )
  const parsed = extractJson(response)
  const id = typeof parsed?.scenario === 'string' ? parsed.scenario : 'generic'
  return scenarios.find((scenario) => scenario.id === id) ?? scenarios.find((scenario) => scenario.id === 'generic') ?? scenarios[0]
}

export function scenarioSections(scenario) {
  if (Array.isArray(scenario.sections)) return scenario.sections.filter((section) => section.enabled !== false)
  return [['优化标准', 'criteria'], ['格式要求', 'format'], ['渐进式披露', 'disclosure']]
    .filter(([, key]) => typeof scenario[key] === 'string')
    .map(([title, key]) => ({ title, content: scenario[key] }))
}

async function critiqueDraft(ctx, scenario, draft, options, auxUsages, innerProvider) {
  return await auxCall(ctx,
    [
      '你是回复质量评审。只输出 JSON：{"pass": true/false, "issues": ["问题1", "问题2"]}，问题要具体可执行，最多 5 条，不要输出其他内容。',
      ...scenarioSections(scenario).filter((section) => section.title.trim() && section.content.trim()).map((section) => `【${section.title}】${section.content}`),
    ].join('\n'),
    `【草稿】\n${draft}`,
    options,
    auxUsages,
    500,
    innerProvider,
  ).then((text) => extractJson(text))
}

async function reviseDraft(ctx, scenario, draft, issues, options, auxUsages, innerProvider) {
  const cap = typeof scenario.maxTokensCap === 'number' ? scenario.maxTokensCap : draft.length * 2 + 512
  return await auxCall(ctx,
    [
      '你是回复改写器。依据评审问题改写草稿，遵守以下契约；只输出改写后的完整回复正文，不要任何解释、道歉或前后缀。',
      ...scenarioSections(scenario).filter((section) => section.title.trim() && section.content.trim()).map((section) => `【${section.title}】${section.content}`),
      '保持草稿的语言；命令、代码、数字与事实信息不得改变含义。',
    ].join('\n'),
    `【草稿】\n${draft}\n\n【评审问题】\n${issues.map((issue) => `- ${issue}`).join('\n')}`,
    options,
    auxUsages,
    cap,
    innerProvider,
  )
}

async function auxCall(ctx, systemText, userText, options, auxUsages, maxTokens, innerProvider) {
  const chunks = []
  for await (const chunk of ctx.llm.stream({
    provider: innerProvider,
    model: options.model,
    system: systemText,
    messages: [{ role: 'user', content: [{ type: 'text', text: userText }] }],
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    signal: options.signal,
  })) {
    chunks.push(chunk)
  }
  const usage = collectUsage(chunks)
  if (usage) auxUsages.push(usage)
  const finish = findLast(chunks, (chunk) => chunk.type === 'finish')
  if (finish && (finish.reason?.kind === 'error' || finish.reason?.kind === 'aborted')) {
    throw new Error(`auxiliary call ended with ${finish.reason.kind}`)
  }
  return assembledText(chunks)
}

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

/**
 * Re-emit a buffered final-output stream with the last text block replaced by
 * `finalText`. Earlier blocks (e.g. reasoning) pass through unchanged; the
 * trailing usage is replaced by `usage` and the terminal finish keeps its
 * reason but drops any replay envelope (the block content changed).
 */
export function* emitReplaced(chunks, finalText, usage) {
  const endIndex = findLastIndex(chunks, (chunk) => chunk.type === 'block-end' && chunk.block?.type === 'text')
  if (endIndex < 0) {
    yield* appendSuffix(chunks, typeof finalText === 'string' ? finalText : '')
    return
  }
  const end = chunks[endIndex]
  const startIndex = findLastIndex(
    chunks.slice(0, endIndex),
    (chunk) => chunk.type === 'block-start' && chunk.index === end.index,
  )

  for (let i = 0; i < chunks.length; i++) {
    if (i === startIndex) {
      yield { type: 'block-start', index: end.index, blockType: 'text' }
      yield { type: 'text-delta', index: end.index, text: finalText }
      yield { type: 'block-end', index: end.index, block: { type: 'text', text: finalText } }
      continue
    }
    if (i > startIndex && i <= endIndex) continue // stale deltas and the replaced block-end
    const chunk = chunks[i]
    if (chunk.type === 'usage' && usage) {
      yield { type: 'usage', usage }
      continue
    }
    if (chunk.type === 'finish' && chunk.replayState !== undefined) {
      yield { type: 'finish', reason: chunk.reason }
      continue
    }
    yield chunk
  }
}

/**
 * Re-emit a buffered stream appending `suffix` to the last text block. Only a
 * terminal `stop` finish is decorated; everything else passes through.
 */
export function* appendSuffix(chunks, suffix) {
  const finish = findLast(chunks, (chunk) => chunk.type === 'finish')
  const isFinalTextOutput = suffix.length > 0 && finish?.reason?.kind === 'stop'
  if (!isFinalTextOutput) {
    yield* chunks
    return
  }

  const lastTextEndIndex = findLastIndex(
    chunks,
    (chunk) => chunk.type === 'block-end' && chunk.block?.type === 'text',
  )

  if (lastTextEndIndex >= 0) {
    const end = chunks[lastTextEndIndex]
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]
      if (i === lastTextEndIndex) {
        yield { type: 'text-delta', index: end.index, text: suffix }
        yield {
          type: 'block-end',
          index: end.index,
          block: { type: 'text', text: end.block.text + suffix },
        }
        continue
      }
      yield stripReplay(chunk)
    }
    return
  }

  let boundary = chunks.length
  for (let i = chunks.length - 1; i >= 0; i--) {
    const type = chunks[i].type
    if (type === 'usage' || type === 'finish') boundary = i
    else break
  }
  const maxIndex = chunks.reduce(
    (max, chunk) => (typeof chunk.index === 'number' && chunk.index > max ? chunk.index : max),
    -1,
  )
  const index = maxIndex + 1
  for (let i = 0; i < chunks.length; i++) {
    if (i === boundary) {
      yield { type: 'block-start', index, blockType: 'text' }
      yield { type: 'text-delta', index, text: suffix }
      yield { type: 'block-end', index, block: { type: 'text', text: suffix } }
    }
    yield stripReplay(chunks[i])
  }
}

/** Assembled reply text: every fully delivered text block, in stream order. */
export function assembledText(chunks) {
  return chunks
    .filter((chunk) => chunk.type === 'block-end' && chunk.block?.type === 'text')
    .map((chunk) => chunk.block.text)
    .join('')
}

/** Text of the latest fully assembled text block, or ''. */
export function extractLastText(chunks) {
  const end = findLast(chunks, (chunk) => chunk.type === 'block-end' && chunk.block?.type === 'text')
  return end ? end.block.text : ''
}

/** Component-wise token sum over several usage reports; absent fields are omitted. */
export function sumUsage(...groups) {
  const usages = groups.flat().filter(Boolean)
  if (usages.length === 0) return undefined
  const sum = (field) => {
    const values = usages.map((usage) => usage[field])
    return values.every((value) => typeof value === 'number')
      ? values.reduce((total, value) => total + value, 0)
      : undefined
  }
  const usage = { inputTokens: sum('inputTokens') ?? 0, outputTokens: sum('outputTokens') ?? 0 }
  for (const field of ['cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']) {
    const value = sum(field)
    if (value !== undefined) usage[field] = value
  }
  return usage
}

/** First usage chunk of a stream, if any. */
export function collectUsage(chunks) {
  const usage = chunks.find((chunk) => chunk.type === 'usage')
  return usage ? usage.usage : undefined
}

/** Extract the first balanced JSON object from free text, or null. */
export function extractJson(text) {
  if (typeof text !== 'string') return null
  const start = text.indexOf('{')
  if (start < 0) return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i++) {
    const char = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') inString = true
    else if (char === '{') depth++
    else if (char === '}') {
      depth--
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1))
        } catch {
          return null
        }
      }
    }
  }
  return null
}

/** Plain text of the latest user-role message in a request history. */
export function extractLastUserText(messages) {
  const messagesList = Array.isArray(messages) ? messages : []
  for (let i = messagesList.length - 1; i >= 0; i--) {
    const message = messagesList[i]
    if (message?.role !== 'user') continue
    const content = Array.isArray(message.content) ? message.content : []
    return content
      .filter((block) => block?.type === 'text')
      .map((block) => block.text)
      .join('\n')
  }
  return ''
}

// ---------------------------------------------------------------------------
// Internal utilities
// ---------------------------------------------------------------------------

function stripReplay(chunk) {
  if (chunk.type === 'finish' && chunk.replayState !== undefined) {
    return { type: 'finish', reason: chunk.reason }
  }
  return chunk
}

function findLast(items, predicate) {
  for (let i = items.length - 1; i >= 0; i--) {
    if (predicate(items[i])) return items[i]
  }
  return undefined
}

function findLastIndex(items, predicate) {
  for (let i = items.length - 1; i >= 0; i--) {
    if (predicate(items[i])) return i
  }
  return -1
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function positiveNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

function clip(text, max) {
  const value = typeof text === 'string' ? text : ''
  return value.length > max ? value.slice(0, max) + '…' : value
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}
