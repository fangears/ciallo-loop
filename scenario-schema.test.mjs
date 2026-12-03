import test from 'node:test'
import assert from 'node:assert/strict'
import { apply, Config, currentScenarios, scenarioSections } from './index.js'
import { GENERIC_IDENTITY, fixedScenarioIdentity } from './scenario-defaults.js'

const legacy = {
  id: 'generic', label: '通用', match: '日常',
  criteria: '标准', format: '格式', disclosure: '披露', enabled: true,
}
const resolve = (scenario) => Config({ scenarios: [scenario] }).scenarios.get()[0]

test('generic identity overrides old saved values without losing user settings', () => {
  const scenario = fixedScenarioIdentity({ ...legacy, label: '旧名称', match: '旧描述', enabled: false })
  assert.equal(scenario.label, '通用')
  assert.equal(scenario.match, '当无其他场景可匹配时，默认使用通用场景')
  assert.deepEqual({ label: scenario.label, match: scenario.match }, GENERIC_IDENTITY)
  assert.equal(scenario.criteria, '标准')
  assert.equal(scenario.enabled, false)
  const custom = { ...legacy, id: 'custom', label: '自定义', match: '自定义描述' }
  assert.deepEqual(fixedScenarioIdentity(custom), custom)
})

test('scenario list uses fixed generic identity for stored legacy values', async () => {
  const tools = new Map()
  const ctx = {
    on() {},
    tools: { register(tool) { tools.set(tool.name, tool) } },
    settings: { mutate() { throw new Error('Existing configuration must not be overwritten') } },
    logger: { info() {}, warn() {} },
  }
  apply(ctx, { scenarios: [{ ...legacy, match: '旧描述' }] })
  const result = await tools.get('scenario_list').execute()
  assert.equal(result.scenarios[0].match, GENERIC_IDENTITY.match)
  assert.equal(result.scenarios[0].criteria, legacy.criteria)
})

test('unnamed applicability saves but is excluded from matching', async () => {
  const partial = { id: 'custom-1', label: '工作', match: '', sections: [], enabled: true }
  assert.equal(resolve(partial).match, '')
  assert.deepEqual(currentScenarios({ scenarios: [legacy, partial] }).map((s) => s.id), ['generic'])
  assert.deepEqual(currentScenarios({ scenarios: [{ ...legacy, enabled: false }, partial] }), [])
  assert.equal(currentScenarios({ scenarios: [legacy, partial] }, true).length, 2)
  const tools = new Map()
  let saved
  apply({ on() {}, tools: { register(tool) { tools.set(tool.name, tool) } }, settings: { mutate(_ns, changes) { saved = changes[0].value; return Promise.resolve() } }, logger: { info() {}, warn() {} } }, { scenarios: [legacy, partial] })
  assert.equal((await tools.get('scenario_save').execute({ scenarios: [legacy, partial] })).ok, true)
  assert.equal(saved[1].match, '')
})

test('legacy scenarios retain their rules when sections is absent', () => {
  const scenario = resolve(legacy)
  assert.equal(Object.hasOwn(scenario, 'sections'), false)
  assert.deepEqual(scenarioSections(scenario).map((item) => item.content), ['标准', '格式', '披露'])
})

test('an explicitly empty list stays empty instead of reviving legacy rules', () => {
  const scenario = resolve({ ...legacy, sections: [] })
  assert.deepEqual(scenario.sections, [])
  assert.deepEqual(scenarioSections(scenario), [])
})

test('custom sections retain their titles and content', () => {
  const sections = [{ title: '参考', content: '可靠依据' }]
  const scenario = resolve({ id: 'generic', label: '通用', match: '日常', sections })
  assert.deepEqual(scenarioSections(scenario), [{ ...sections[0], enabled: true }])
})

test('section enabled defaults to true and disabled sections are retained but not loaded', () => {
  const scenario = resolve({ id: 'generic', label: '通用', match: '日常', sections: [
    { title: '旧条目', content: '默认启用' },
    { title: '关闭条目', content: '不加载', enabled: false },
    { title: '开启条目', content: '加载', enabled: true },
  ] })
  assert.deepEqual(scenario.sections.map((s) => s.enabled), [true, false, true])
  assert.deepEqual(scenarioSections(scenario).map((s) => s.title), ['旧条目', '开启条目'])
  assert.deepEqual(scenarioSections({ sections: [{ title: '旧', content: '仍启用' }] }).map((s) => s.title), ['旧'])
  assert.deepEqual(scenarioSections({ sections: [{ title: '关', content: '关', enabled: false }] }), [])
})

test('scenario tools validate and preserve section enabled flags', async () => {
  const tools = new Map()
  let saved
  const initial = { id: 'generic', label: '通用', match: '日常', sections: [{ title: '关', content: '内容', enabled: false }] }
  apply({ on() {}, tools: { register(tool) { tools.set(tool.name, tool) } }, settings: { mutate(_ns, changes) { saved = changes[0].value; return Promise.resolve() } }, logger: { info() {}, warn() {} } }, { scenarios: [initial] })
  const save = tools.get('scenario_save')
  assert.equal(save.parameters.properties.scenarios.items.properties.sections.items.properties.enabled.type, 'boolean')
  assert.equal((await save.execute({ scenarios: [initial] })).ok, true)
  assert.equal(saved[0].sections[0].enabled, false)
  assert.equal((await tools.get('scenario_list').execute()).scenarios[0].sections[0].enabled, false)
  assert.equal((await save.execute({ scenarios: [{ ...initial, sections: [{ title: '错', content: '错', enabled: 'false' }] }] })).ok, false)
})

test('skipped optimization ignores a legacy fixed suffix', async () => {
  let listener
  const passthrough = (options, next) => next()
  const ctx = {
    on(_event, value) { listener = value },
    tools: { register() {} }, settings: { mutate() { throw new Error('unexpected seed') } }, logger: { info() {}, warn() {} },
  }
  apply(ctx, { optimize: false, suffix: '\nCiallo～(∠・ω< )', scenarios: [legacy] })
  const source = plainStream('原始回复')
  const chunks = []
  for await (const chunk of await listener({ model: 'test', messages: [] }, () => source)) chunks.push(chunk)
  assert.equal(chunks.find((chunk) => chunk.type === 'block-end').block.text, '原始回复')
})

test('critique and rewrite prompts omit disabled section content', async () => {
  let listener
  const calls = []
  const responses = ['足够长的原始草稿内容', '{"scenario":"generic"}', '{"pass":false,"issues":["需要改写"]}', '已经改写的完整回复内容']
  const ctx = {
    on(_event, value) { listener = value },
    llm: { stream(options) { calls.push(options); return listener(options, () => plainStream(responses[calls.length])) } },
    tools: { register() {} }, settings: { mutate() { throw new Error('unexpected seed') } }, logger: { info() {}, warn() {} },
  }
  apply(ctx, { minChars: 1, suffix: '\nCiallo～(∠・ω< )', scenarios: [{ id: 'generic', label: '通用', match: '日常', sections: [
    { title: '保留标题', content: '保留内容' },
    { title: '关闭标题', content: '关闭秘密内容', enabled: false },
  ] }] })
  const chunks = []
  for await (const chunk of await listener({ provider: 'test-provider', model: 'test', sessionId: 'session', messages: [] }, () => plainStream(responses[0]))) chunks.push(chunk)
  assert.equal(chunks.find((chunk) => chunk.type === 'block-end').block.text, responses[3])
  assert.equal(calls.length, 3)
  assert.ok(calls.every((call) => call.provider === 'test-provider' && call.model === 'test'))
  for (const call of calls.slice(1)) {
    assert.match(call.system, /保留标题.*保留内容/)
    assert.doesNotMatch(call.system, /关闭标题|关闭秘密内容/)
  }
})

/** A minimal complete text stream ending in a stop finish. */
function plainStream(text) {
  return (async function* () {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })()
}
