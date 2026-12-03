import test from 'node:test'
import assert from 'node:assert/strict'
import { optimizeStream, assembledText, extractLastUserText } from './index.js'
import { buildReplyContext, latestUserRequest, MAX_CONTEXT_CHARS, MAX_CONTEXT_IMAGES } from './reply-context.js'

// All streams and diagnostic writes stay in memory: no provider or data directory.
const DRAFT = '原稿：先核实用户提供的事实，再给出可以直接执行的说明；不增加未经确认的结论。'.repeat(3)
const REVISED = '改写：保留已经核实的事实、立场与引用，按先结论后步骤整理说明，不补造任务完成状态。'.repeat(3)
const CLASSIFY = '{"scenario":"generic"}'
const CRITIQUE = '{"pass":false,"issues":["先给结论"]}'
const PASS = '{"pass":true,"issues":[]}'
const config = { diagnostics: true, scenarios: [{ id: 'generic', label: '通用', match: '全部', sections: [] }] }
const text = value => ({ type: 'text', text: value })
const user = (id, content, source = { kind: 'user' }) => ({ id, role: 'user', content: typeof content === 'string' ? [text(content)] : content, ...(source ? { source } : {}) })
const defaultMessages = () => [user('request', '请结合完整对话和图片优化表达。')]
const image = (digit, offloaded = false) => ({
  type: 'image',
  attachment: { attachmentId: `sha256:${digit.repeat(64)}`, mediaType: 'image/png', bytes: 42, width: 30, height: 20, name: `image-${digit}.png`, originalDimensions: { width: 60, height: 40 } },
  ...(offloaded ? { offloaded: true } : {}),
})

function response(value, reason = 'stop') {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: value },
    { type: 'block-end', index: 0, block: text(value) },
    { type: 'usage', usage: { inputTokens: 2, outputTokens: 3 } },
    { type: 'finish', reason: { kind: reason } },
  ]
}
function originalStream() {
  return [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'PRIVATE_REASONING' } },
    ...response(DRAFT).map(chunk => chunk.index === undefined ? chunk : { ...chunk, index: 1 }),
  ].map(chunk => chunk.type === 'usage' ? { type: 'usage', usage: { inputTokens: 10, outputTokens: 20 } }
    : chunk.type === 'finish' ? { ...chunk, replayState: { provider: 'opaque-main-replay' } } : chunk)
}
async function* stream(chunks) { yield* chunks }

async function run({ messages = defaultMessages(), scripts = [CLASSIFY, CRITIQUE, REVISED], settings = {}, writer, controller = new AbortController(), original = originalStream(), minChars = 1 } = {}) {
  const calls = []
  const records = []
  const attempts = []
  const events = []
  const logs = []
  const options = { sessionId: 'optimization-memory-test', provider: 'mock', model: 'mock-model', reasoningEffort: 'low', system: 'PRIVATE_HOST_SYSTEM', tools: ['PRIVATE_TOOL_SCHEMA'], replayState: 'PRIVATE_OPTIONS_REPLAY', messages, signal: controller.signal }
  const ctx = {
    logger: { info: value => logs.push(value), warn: value => logs.push(value) },
    llm: { stream(request) {
      const index = calls.length
      calls.push(request)
      events.push(`model:${index}`)
      assert.ok(index < scripts.length, 'unexpected auxiliary model call')
      const script = scripts[index]
      if (script?.throwBefore) throw new Error('MOCK_TRANSPORT_SECRET')
      return (async function* () {
        yield* typeof script === 'string' ? response(script) : script.chunks
        if (script?.abortAfter) controller.abort()
        if (script?.throwAfter) throw new Error('MOCK_TRANSPORT_SECRET')
      })()
    } },
  }
  const memoryWriter = async (sessionId, record) => {
    assert.equal(sessionId, options.sessionId)
    attempts.push(record)
    if (writer) await writer(sessionId, record)
    records.push(structuredClone(record))
    events.push(`write:${record.stage}${record.call ? `:${record.call}` : ''}`)
  }
  const chunks = []
  for await (const chunk of optimizeStream(ctx, { ...config, ...settings }, options, stream(original), minChars, memoryWriter)) {
    events.push(`publish:${chunk.type}`)
    chunks.push(chunk)
  }
  return { chunks, calls, records, attempts, events, logs, original, options }
}
function complete(result) { return result.records.findLast(record => record.stage === 'complete') }
function assertOriginal(result) {
  assert.equal(assembledText(result.chunks), DRAFT)
  // Except token accounting, preserve every main chunk and its replay envelope.
  assert.deepEqual(result.chunks.filter(chunk => chunk.type !== 'usage'), result.original.filter(chunk => chunk.type !== 'usage'))
  assert.strictEqual(result.chunks.at(-1), result.original.at(-1))
  assert.equal(complete(result)?.applied, false)
  assert.equal(complete(result)?.final, DRAFT)
}
function contextOf(request) { return request.messages[0].content.slice(0, -1) }

// The user role alone is not evidence that a message is a real human request.
test('time, skill and runtime user-role reminders are excluded from every auxiliary call', async () => {
  const messages = [
    { role: 'system', content: [text('PRIVATE_SYSTEM_MESSAGE')] },
    user('human', 'HUMAN_REQUEST'),
    user('time', 'Time sampled while preparing turn 2, step 1: TIME_REMINDER', null),
    user('skill', '<system-reminder>SKILL_REMINDER</system-reminder>', null),
    user('runtime', 'RUNTIME_REMINDER', { kind: 'runtime' }),
    user('source-skill', 'SOURCE_SKILL_REMINDER', { kind: 'skill' }),
    user('source-tool', 'SOURCE_TOOL_REMINDER', { kind: 'assistant' }),
  ]
  const result = await run({ messages })
  assert.equal(result.calls.length, 3)
  assert.equal(latestUserRequest(messages).id, 'human')
  assert.equal(extractLastUserText(messages), 'HUMAN_REQUEST')
  for (const request of result.calls) {
    const serialized = JSON.stringify(request)
    assert.match(serialized, /HUMAN_REQUEST/)
    for (const secret of ['TIME_REMINDER', 'SKILL_REMINDER', 'RUNTIME_REMINDER', 'SOURCE_TOOL_REMINDER', 'PRIVATE_HOST_SYSTEM', 'PRIVATE_SYSTEM_MESSAGE', 'PRIVATE_TOOL_SCHEMA', 'PRIVATE_OPTIONS_REPLAY', 'PRIVATE_REASONING']) assert.ok(!serialized.includes(secret), secret)
    assert.equal(request.provider, 'mock')
    assert.equal(request.model, 'mock-model')
    assert.equal(request.reasoningEffort, 'low')
    assert.strictEqual(request.signal, result.options.signal)
  }
})

test('source.kind=user takes current-request priority over later identity-free messages', async () => {
  const explicit = user('explicit', '<system-reminder>This text really came from the user</system-reminder>')
  const messages = [explicit, user('legacy-later', 'LEGACY_BACKGROUND', null)]
  assert.strictEqual(latestUserRequest(messages), explicit)
  assert.equal(extractLastUserText(messages), explicit.content[0].text)
  const result = await run({ messages })
  assert.equal(result.calls.length, 3)
  assert.equal(result.records[0].context.requestMessageId, 'explicit')
  for (const request of result.calls) {
    const content = contextOf(request)
    const markers = content.filter(block => block.type === 'text').flatMap(block => {
      try { const item = JSON.parse(block.text); return 'currentRequest' in item ? [item] : [] } catch { return [] }
    })
    assert.deepEqual(markers, [{ role: 'user', currentRequest: true }, { role: 'user', currentRequest: false }])
  }
})

test('identity-free legacy callers select the latest non-reminder user request', async () => {
  const messages = [user('old', 'OLD', null), user('legacy', 'LEGACY_CURRENT', null), user('time', 'Time sampled while preparing turn 3, step 1: later', null), user('skill', '  <system-reminder>later</system-reminder>', null)]
  assert.equal(latestUserRequest(messages).id, 'legacy')
  const result = await run({ messages })
  assert.equal(result.calls.length, 3)
  assert.equal(result.records[0].context.requestMessageId, 'legacy')
  assert.equal(assembledText(result.chunks), REVISED)
})

test('all three auxiliary calls retain earlier images, multiple turns, interleaving and offloaded refs', async () => {
  const earlier = image('a')
  const offloaded = image('b', true)
  const latest = image('c')
  const file = { type: 'file', attachment: { attachmentId: `sha256:${'d'.repeat(64)}`, mediaType: 'text/plain', bytes: 12, name: 'notes.txt' }, offloaded: true }
  const messages = [
    user('earlier', [text('EARLY_BEFORE'), earlier, text('EARLY_AFTER')]),
    { id: 'assistant', role: 'assistant', content: [text('ASSISTANT_CONTEXT'), { type: 'reasoning', text: 'HIDDEN_REASONING' }, { type: 'tool-call', name: 'HIDDEN_TOOL_SCHEMA' }] },
    { id: 'tool', role: 'tool', content: [{ type: 'tool-result', content: [text('TOOL_RESULT_CONTEXT'), offloaded] }] },
    user('current', [text('CURRENT_BEFORE'), latest, text('CURRENT_MIDDLE'), file, text('CURRENT_AFTER')]),
  ]
  const expected = buildReplyContext(messages)
  const result = await run({ messages })
  assert.equal(result.calls.length, 3)
  assert.deepEqual(expected.messageIds, ['earlier', 'assistant', 'tool', 'current'])
  for (const request of result.calls) {
    const content = contextOf(request)
    assert.deepEqual(content, expected.content)
    assert.deepEqual(content.filter(block => block.type === 'image'), [earlier, offloaded, latest])
    const start = content.findIndex(block => block.text === JSON.stringify({ text: 'CURRENT_BEFORE' }))
    assert.deepEqual(content.slice(start, start + 5), [text(JSON.stringify({ text: 'CURRENT_BEFORE' })), latest, text(JSON.stringify({ text: 'CURRENT_MIDDLE' })), file, text(JSON.stringify({ text: 'CURRENT_AFTER' }))])
    assert.ok(!JSON.stringify(request).includes('HIDDEN_REASONING'))
    assert.ok(!JSON.stringify(request).includes('HIDDEN_TOOL_SCHEMA'))
  }
})

test('pure-image current request is available to classify, critique and revise', async () => {
  const attachment = image('e', true)
  const result = await run({ messages: [user('pure-image', [attachment])] })
  assert.equal(result.calls.length, 3)
  assert.equal(result.records[0].context.requestMessageId, 'pure-image')
  for (const request of result.calls) assert.deepEqual(contextOf(request).filter(block => block.type === 'image'), [attachment])
  assert.equal(assembledText(result.chunks), REVISED)
})

for (const [name, messages, reason] of [
  ['empty context', [], 'missing-user-request'],
  ['empty user request', [user('empty', '  ')], 'empty-user-request'],
  ['unsupported user media', [user('audio', [{ type: 'audio', data: 'DO_NOT_COPY' }])], 'unsupported-user-content'],
  ['invalid attachment', [user('bad-image', [{ type: 'image', data: 'DO_NOT_COPY' }])], 'invalid-attachment-reference'],
  ['only runtime reminders', [user('reminder', '<system-reminder>not a request</system-reminder>', null)], 'missing-user-request'],
  ['text budget exceeded', [user('large', 'x'.repeat(MAX_CONTEXT_CHARS + 1))], 'context-budget-exceeded'],
  ['image budget exceeded', [user('images', Array.from({ length: MAX_CONTEXT_IMAGES + 1 }, () => image('f')))], 'context-budget-exceeded'],
]) test(`${name}: skip auxiliary calls and preserve the original`, async () => {
  const result = await run({ messages })
  assert.equal(result.calls.length, 0)
  assertOriginal(result)
  assert.equal(complete(result).outcome, reason)
})

const failureScripts = {
  'max-tokens': value => ({ chunks: response(value, 'max-tokens') }),
  'missing finish': value => ({ chunks: response(value).filter(chunk => chunk.type !== 'finish') }),
  'tool-calls finish': value => ({ chunks: response(value, 'tool-calls') }),
  'tool-call block': value => ({ chunks: [{ type: 'block-start', index: 9, blockType: 'tool-call' }, { type: 'block-end', index: 9, block: { type: 'tool-call', name: 'not_allowed', arguments: {} } }, ...response(value)] }),
  'error finish': value => ({ chunks: response(value, 'error') }),
  'throw before stream': () => ({ throwBefore: true }),
  'throw during stream': value => ({ chunks: response(value), throwAfter: true }),
  'abort': value => ({ chunks: response(value), abortAfter: true }),
  'empty output': () => ({ chunks: response(' \n\t') }),
}
for (const [stageIndex, stage] of ['classify', 'critique', 'revise'].entries()) {
  for (const [failure, makeScript] of Object.entries(failureScripts)) {
    test(`${stage} ${failure}: fail closed to the original and preserve replay`, async () => {
      const scripts = [CLASSIFY, CRITIQUE, REVISED]
      scripts[stageIndex] = makeScript(scripts[stageIndex])
      const result = await run({ scripts })
      assert.equal(result.calls.length, stageIndex + 1)
      assertOriginal(result)
      assert.equal(complete(result).outcome, failure === 'abort' ? 'aborted' : 'fallback')
      assert.ok(!JSON.stringify(result.logs).includes('MOCK_TRANSPORT_SECRET'))
    })
  }
}

for (const verdict of ['not JSON', '{"pass":', '{}', '{"pass":"false","issues":["x"]}', '{"pass":false,"issues":[]}', '{"pass":false,"issues":[null]}', '{"pass":false,"issues":[" "]}', '{"pass":true,"issues":"none"}', JSON.stringify({ pass: false, issues: Array(6).fill('x') })]) {
  test(`invalid critique verdict ${verdict}: preserve the original`, async () => {
    const result = await run({ scripts: [CLASSIFY, verdict] })
    assert.equal(result.calls.length, 2)
    assertOriginal(result)
    assert.equal(complete(result).outcome, 'fallback')
  })
}
for (const classification of ['not JSON', '{}', '{"scenario":"unknown"}']) test(`invalid classification ${classification}: preserve the original`, async () => {
  const result = await run({ scripts: [classification] })
  assert.equal(result.calls.length, 1)
  assertOriginal(result)
})

test('passed critique keeps replay and aggregates usage without rewriting', async () => {
  const result = await run({ scripts: [CLASSIFY, PASS] })
  assertOriginal(result)
  assert.equal(complete(result).outcome, 'passed')
  assert.deepEqual(result.chunks.find(chunk => chunk.type === 'usage').usage, { inputTokens: 14, outputTokens: 26 })
})

test('identical revision keeps replay; unusably short revision also keeps the original', async t => {
  for (const [revision, outcome] of [[DRAFT, 'unchanged'], ['短', 'unusable-revision']]) await t.test(outcome, async () => {
    const result = await run({ scripts: [CLASSIFY, CRITIQUE, revision] })
    assertOriginal(result)
    assert.equal(complete(result).outcome, outcome)
  })
})

test('only an actual rewrite clears replay and preserves earlier blocks', async () => {
  const result = await run()
  assert.equal(assembledText(result.chunks), REVISED)
  assert.equal(Object.hasOwn(result.chunks.at(-1), 'replayState'), false)
  assert.deepEqual(result.chunks.at(-1).reason, result.original.at(-1).reason)
  assert.deepEqual(result.chunks.slice(0, 2), result.original.slice(0, 2))
  assert.deepEqual(result.chunks.find(chunk => chunk.type === 'usage').usage, { inputTokens: 16, outputTokens: 29 })
  assert.equal(complete(result).applied, true)
  assert.equal(complete(result).final, REVISED)
})

test('trace persists original before model calls, all stages in order, and applied before publication', async () => {
  const result = await run()
  assert.deepEqual(result.records.map(record => [record.stage, record.call].filter(Boolean).join(':')), ['start', 'aux-request:classify', 'aux-result:classify', 'scenario', 'aux-request:critique', 'aux-result:critique', 'aux-request:revise', 'aux-result:revise', 'complete'])
  assert.equal(result.records[0].original, DRAFT)
  assert.equal(result.events[0], 'write:start')
  for (const [index, stage] of ['classify', 'critique', 'revise'].entries()) {
    assert.ok(result.events.indexOf(`write:aux-request:${stage}`) < result.events.indexOf(`model:${index}`))
    const record = result.records.find(record => record.stage === 'aux-result' && record.call === stage)
    assert.equal(record.text, [CLASSIFY, CRITIQUE, REVISED][index])
    assert.equal(record.finish, 'stop')
  }
  assert.ok(result.events.indexOf('write:complete') < result.events.findIndex(event => event.startsWith('publish:')))
  assert.equal(complete(result).outcome, 'revised')
  assert.equal(complete(result).applied, true)
  assert.equal(new Set(result.records.map(record => record.runId)).size, 1)
  assert.ok(result.records.every(record => record.sessionId === 'optimization-memory-test' && record.provider === 'mock' && record.model === 'mock-model'))
})

for (const [stage, call] of [['start'], ['aux-request', 'classify'], ['aux-result', 'classify'], ['scenario'], ['aux-request', 'critique'], ['aux-result', 'critique'], ['aux-request', 'revise'], ['aux-result', 'revise'], ['complete']]) {
  test(`journal failure at ${stage}${call ? `:${call}` : ''} never publishes a rewrite`, async () => {
    const result = await run({ writer: async (_sessionId, record) => {
      if (record.stage === stage && (!call || record.call === call)) throw new Error('journal unavailable')
    } })
    assert.equal(assembledText(result.chunks), DRAFT)
    assert.deepEqual(result.chunks.filter(chunk => chunk.type !== 'usage'), result.original.filter(chunk => chunk.type !== 'usage'))
    assert.strictEqual(result.chunks.at(-1), result.original.at(-1))
    assert.ok(!result.records.some(record => record.stage === 'complete' && record.applied))
    if (stage === 'start') assert.equal(result.calls.length, 0)
    if (stage !== 'complete') assertOriginal(result)
  })
}

test('cancellation during final journal fsync never publishes the revision', async () => {
  const controller = new AbortController()
  const result = await run({ controller, writer: async (_sessionId, record) => {
    if (record.stage === 'complete' && record.applied) controller.abort()
  } })
  assertOriginal(result)
  assert.equal(complete(result).outcome, 'aborted')
})

test('diagnostics:false performs zero writes while still optimizing', async () => {
  const result = await run({ settings: { diagnostics: false }, writer: async () => { assert.fail('diagnostics are disabled') } })
  assert.equal(result.calls.length, 3)
  assert.equal(assembledText(result.chunks), REVISED)
  assert.deepEqual(result.attempts, [])
  assert.deepEqual(result.records, [])
})
