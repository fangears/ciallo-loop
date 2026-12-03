import test from 'node:test'
import assert from 'node:assert/strict'
import { apply, Config } from './index.js'
import { saveBaseline } from './section-drafts.js'
import { fixedScenarioIdentity } from './scenario-defaults.js'

const generic = { id: 'generic', label: '旧通用', match: '旧范围', criteria: '原标准', format: '原格式', disclosure: '原披露' }
const custom = { id: 'work', label: '工作', match: '工作', sections: [{ title: '规则', content: '原内容', enabled: false }] }
function fixture() {
  let state = { scenarios: [structuredClone(generic), structuredClone(custom)] }
  let queue = Promise.resolve()
  const tools = new Map(), commands = new Map()
  const config = { scenarios: { get: () => Config({ scenarios: state.scenarios }).scenarios.get() } }
  const ctx = { fiber: { entry: {} }, on() {}, logger: { info() {}, warn() {} }, tools: { register: t => tools.set(t.name, t) }, commands: { register: c => commands.set(c.name, c) }, settings: {}, configEditor: { edit(_entry, change) { const task = queue.then(() => { state = structuredClone(change(structuredClone(state))) }); queue = task.catch(() => {}); return task } } }
  apply(ctx, config)
  const command = async (input) => { if (['accept', 'reject'].includes(input.action) && !('baseDraft' in input)) input = { ...input, baseDraft: JSON.parse(state.scenarioDrafts ?? '[]').find(d => d.id === input.draftId) }; const r = await commands.get('ciallo-scenarios').handler({ rawInput: JSON.stringify(input) }); return { kind: r.kind, ...JSON.parse(r.text) } }
  return { tools, commands, command, get state() { return structuredClone(state) }, mutate(fn) { state = fn(structuredClone(state)) } }
}

test('registered tools expose canonical output and render live scenario data', async () => {
  const f = fixture()
  for (const tool of f.tools.values()) {
    assert.deepEqual(tool.output.schema, { type: 'object', additionalProperties: true })
    assert.equal(typeof tool.output.render, 'function')
  }
  const tool = f.tools.get('scenario_list')
  const result = await tool.execute({})
  assert.equal(result.scenarios.find(s => s.id === 'work').sections[0].enabled, false)
  assert.deepEqual(JSON.parse(tool.output.render({}, result)[0].text), result)
})

test('single scenario draft persists without applying, user accept preserves others', async () => {
  const f = fixture(), proposal = { ...custom, sections: [{ title: '规则', content: '新内容' }] }
  const result = await f.tools.get('scenario_draft').execute({ operation: 'upsert', scenario: proposal })
  assert.equal(result.ok, true)
  assert.deepEqual(f.state.scenarios, [generic, custom])
  assert.equal(JSON.parse(f.state.scenarioDrafts)[0].scenario.sections[0].content, '新内容')
  assert.equal((await f.command({ action: 'accept', draftId: result.draftId })).ok, true)
  assert.deepEqual(f.state.scenarios, [generic, proposal])
  assert.deepEqual(JSON.parse(f.state.scenarioDrafts), [])
  assert.equal((await f.command({ action: 'accept', draftId: result.draftId })).ok, false)
})

test('conflict rejects stale drafts but allows unrelated change', async () => {
  const f = fixture(), tool = f.tools.get('scenario_draft')
  const a = await tool.execute({ operation: 'delete', scenarioId: 'work' })
  f.mutate(s => { s.scenarios[1].label = '其他修改'; return s })
  assert.equal((await f.command({ action: 'accept', draftId: a.draftId })).ok, false)
  assert.equal(JSON.parse(f.state.scenarioDrafts).length, 1)
  assert.equal((await f.command({ action: 'reject', draftId: a.draftId })).ok, true)
  const b = await tool.execute({ operation: 'delete', scenarioId: 'work' })
  f.mutate(s => { s.scenarios.push({ id: 'other', label: '其他', match: '', sections: [] }); return s })
  assert.equal((await f.command({ action: 'accept', draftId: b.draftId })).ok, true)
  assert.deepEqual(f.state.scenarios.map(s => s.id), ['generic', 'other'])
})

test('old tools are blocked and user save detects stale baseline', async () => {
  const f = fixture()
  assert.equal((await f.tools.get('scenario_save').execute({ scenarios: [] })).ok, false)
  assert.equal((await f.tools.get('scenario_reset').execute()).ok, false)
  const base = Config({ scenarios: f.state.scenarios }).scenarios.get()
  f.mutate(s => { s.scenarios[1].label = '并发'; return s })
  assert.equal((await f.command({ action: 'save', scenarios: base, baseScenarios: base })).ok, false)
  const now = Config({ scenarios: f.state.scenarios }).scenarios.get()
  assert.equal((await f.command({ action: 'save', scenarios: now, baseScenarios: now })).ok, true)
  assert.equal(f.commands.get('ciallo-scenarios').recordInput, false)
})

test('consecutive toggles use acknowledged baseline until form catches up and retain conflict protection', async () => {
  const f = fixture()
  const form = Config({ scenarios: f.state.scenarios }).scenarios.get()
  const first = structuredClone(form)
  first[1].sections[0].enabled = true
  const saved = await f.command({ action: 'save', scenarios: first, baseScenarios: form })
  assert.equal(saved.ok, true)
  const baseline = saveBaseline(form, first.map(fixedScenarioIdentity))
  const second = structuredClone(baseline.scenarios)
  second[1].sections[0].enabled = false
  assert.equal((await f.command({ action: 'save', scenarios: second, baseScenarios: baseline.scenarios })).ok, true)
  assert.equal(f.state.scenarios[1].sections[0].enabled, false)
  assert.equal(saveBaseline(second, second).acknowledged, null)
  f.mutate(s => { s.scenarios[1].label = '外部修改'; return s })
  assert.equal((await f.command({ action: 'save', scenarios: first, baseScenarios: second })).ok, false)
  assert.equal(f.state.scenarios[1].label, '外部修改')
})

test('imports assign fresh IDs for generic and collisions, normalize legacy', async () => {
  const f = fixture(), tool = f.tools.get('scenario_draft')
  for (const scenario of [generic, { ...generic, id: 'work' }]) {
    const result = await tool.execute({ operation: 'import', share: { format: 'ciallo-loop/scenario', version: 1, scenario } })
    assert.equal(result.ok, true)
    assert.match(result.scenarioId, /^import-/)
    const draft = JSON.parse(f.state.scenarioDrafts).find(d => d.id === result.draftId)
    assert.equal(draft.scenario.sections.length, 3)
    assert.equal('criteria' in draft.scenario, false)
    assert.equal((await f.command({ action: 'accept', draftId: result.draftId })).ok, true)
  }
  assert.equal(f.state.scenarios.length, 4)
})

test('draft validation rejects unrecognized keys, overlong content and generic deletion', async () => {
  const f = fixture(), tool = f.tools.get('scenario_draft')
  for (const args of [
    { operation: 'upsert', scenario: { ...custom, extra: 'x' } },
    { operation: 'upsert', scenario: { ...custom, sections: [{ title: 'x', content: 'x'.repeat(10001) }] } },
    { operation: 'import', share: { format: 'ciallo-loop/scenario', version: 2, scenario: custom } },
    { operation: 'import', share: { format: 'ciallo-loop/scenario', version: 1, scenario: custom, extra: true } },
    { operation: 'delete', scenarioId: 'generic' },
    { operation: 'delete', scenarioId: 'work', extra: true },
  ]) assert.equal((await tool.execute(args)).ok, false)
  assert.equal(f.state.scenarioDrafts, undefined)
})

test('concurrent proposals and approvals do not overwrite unrelated updates', async () => {
  const f = fixture(), tool = f.tools.get('scenario_draft')
  const [a, b] = await Promise.all(['one', 'two'].map(id => tool.execute({ operation: 'upsert', scenario: { id, label: id, match: '', sections: [] } })))
  assert.equal(JSON.parse(f.state.scenarioDrafts).length, 2)
  const results = await Promise.all([a, b].map(d => f.command({ action: 'accept', draftId: d.draftId })))
  assert.ok(results.every(r => r.ok))
  assert.deepEqual(f.state.scenarios.map(s => s.id), ['generic', 'work', 'one', 'two'])
})

test('approval rejects a modified or absent reviewed draft', async () => {
  const f = fixture(), tool = f.tools.get('scenario_draft')
  const result = await tool.execute({ operation: 'delete', scenarioId: 'work' })
  const reviewed = JSON.parse(f.state.scenarioDrafts)[0]
  f.mutate(s => { const drafts = JSON.parse(s.scenarioDrafts); drafts[0].base = null; s.scenarioDrafts = JSON.stringify(drafts); return s })
  assert.equal((await f.command({ action: 'reject', draftId: result.draftId, baseDraft: reviewed })).ok, false)
  assert.equal(JSON.parse(f.state.scenarioDrafts).length, 1)
})

test('optional system prompt advertises explicit mention without requiring it', () => {
  let section
  const ctx = { on() {}, logger: { info() {}, warn() {} }, tools: { register() {} }, commands: { register() {} }, inject(names, fn) { assert.deepEqual(names, ['systemPrompt']); fn({ systemPrompt: { section(value) { section = value } } }) } }
  apply(ctx, { scenarios: [generic] })
  assert.match(section.text, /@说人话/)
  assert.match(section.text, /先调用 scenario_list/)
  assert.match(section.text, /普通问答/)
})
