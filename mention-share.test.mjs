import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const source = await readFile(new URL('./client.source.js', import.meta.url), 'utf8')
const manifest = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'))
let plugin, helpers
const window = { __ModuleLoader__: { load({ factory }) { plugin = factory(() => ({ createElement(type, props, ...children) { return { type, props, children } } })) } } }
vm.runInNewContext(source
  .replace('/* CIALLO_GENERIC_IDENTITY */ null', "{ label: '通用', match: 'all' }")
  .replace('/* CIALLO_GENERIC_SECTIONS */ null', '[]')
  .replace('    return {\n      inject:', '    globalThis.testHelpers = { sharePayload, mentionSource, mentionTextRule, MentionText, MENTION_TOKEN, draftComparison, draftChangedRows, acceptedDraftObserved, DICTS };\n    return {\n      inject:'), { window, get testHelpers() { return helpers }, set testHelpers(v) { helpers = v } })
const t = (key) => helpers.DICTS.zh[key]

test('source is registered and disposed through the host service', () => {
  assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-input-trigger'))
  assert.ok(plugin.inject.includes('inputTriggers'))
  let source, disposed = false
  let rule
  const renderers = []
  const ctx = { effect(fn) { const off = fn(); if (typeof off === 'function') off() }, locale: { register() {}, bind() { return t } }, inputTriggers: { registerSource(value) { source = value; return () => { disposed = true } } }, uiConversation: { userText: { register(value) { rule = value } } }, configForms: { get() { return {} } }, slots: { inject(_name, fn) { fn() }, register(options, component) { renderers.push({ options, component }); return () => {} } } }
  plugin.apply(ctx)
  assert.equal(source.trigger, '@')
  assert.equal(source.name, 'ciallo-loop')
  assert.equal(disposed, true)
  assert.equal(rule.id, 'ciallo-loop-mention')
  assert.ok(renderers.some(({ options, component }) => options.name === 'conversation.user.text.node' && options.key === rule.id && component === helpers.MentionText))
  assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-conversation'))
})

test('native candidate uses a namespaced durable mention', async () => {
  const src = helpers.mentionSource(t)
  assert.equal((await src.candidates({}, { query: '说人', quoted: false })).length, 1)
  assert.equal((await src.candidates({}, { query: 'other', quoted: false })).length, 0)
  assert.equal((await src.candidates({}, { query: '', quoted: true })).length, 0)
  const result = src.onPick({ candidate: { name: '说人话' }, action: 'pick' })
  assert.equal(result.insert.clipboardText, '@说人话')
  assert.equal(src.codec.clipboardText(result.insert.ref), '@说人话')
  assert.deepEqual(Array.from(src.lexicon()), ['说人话'])
  const serialized = await src.codec.serialize(result.insert.ref, new AbortController().signal)
  assert.equal(serialized, helpers.MENTION_TOKEN)
  assert.match(serialized, /@说人话/)
  assert.notEqual(serialized, '@说人话')
  await assert.rejects(src.codec.serialize('unknown', new AbortController().signal))
  const controller = new AbortController(); controller.abort()
  await assert.rejects(src.codec.serialize(result.insert.ref, controller.signal))
})

test('sent text matcher claims only complete marked mentions, not files or old bare text', () => {
  const rule = helpers.mentionTextRule, token = helpers.MENTION_TOKEN
  const text = `@说人话 ${token} @./说人话 ${token}`
  const first = rule.match(text, 0)
  assert.equal(text.slice(first.start, first.end), token)
  assert.equal(first.id, 'ciallo-loop-mention')
  const second = rule.match(text, first.end)
  assert.equal(text.slice(second.start, second.end), token)
  assert.equal(rule.match(text, second.end), undefined)
  assert.equal(rule.match('@说人话 @./说人话', 0), undefined)
  assert.equal(rule.match('⟦ciallo-loop:mention:v2:@说人话⟧', 0), undefined)
  const rendered = helpers.MentionText()
  assert.equal(rendered.type, 'span')
  assert.equal(rendered.children[0], '@说人话')
  assert.equal(rendered.props.onClick, undefined)
})

test('draft comparison preserves ordered rules, disabled items, and legacy values', () => {
  const old = { id: 'work', label: 'Work', match: '', criteria: 'Old\nrule', format: 'Format', disclosure: 'More', enabled: false }
  const next = { id: 'work', label: 'Work', match: 'Tasks', sections: [{ title: 'First', content: 'New\nrule', enabled: false }, { title: 'Second', content: 'Second rule' }] }
  const proposal = { operation: 'upsert', scenarioId: 'work', base: JSON.stringify(old), scenario: next }
  const result = helpers.draftComparison(proposal, t)
  assert.equal(result.before.enabled, false)
  assert.equal(result.oldItems[0].content, 'Old\nrule')
  assert.equal(result.newItems[0].enabled, false)
  assert.equal(result.newItems[1].enabled, true)
  assert.equal(result.pairs.length, 3)
  assert.equal(proposal.base, JSON.stringify(old))
  assert.equal(helpers.draftComparison({ ...proposal, base: null }, t).before, null)
  assert.equal(helpers.draftComparison({ operation: 'delete', scenarioId: 'work', base: JSON.stringify(old) }, t).after, null)
  assert.equal(helpers.draftComparison({ ...proposal, scenario: { ...next, sections: [] } }, t).newItems.length, 0)
})

test('draft items match by name first, then pair remaining in order with blanks', () => {
  const section = (title, content) => ({ title, content })
  const old = { id: 'work', label: 'Work', match: '', sections: [section('B', 'old B'), section('X', 'old X'), section('A', 'old A'), section('B', 'old B2'), section('Z', 'old Z')] }
  const next = { ...old, sections: [section('A', 'new A'), section('B', 'new B'), section('Y', 'new Y'), section('B', 'new B2')] }
  const result = helpers.draftComparison({ operation: 'upsert', scenarioId: 'work', base: JSON.stringify(old), scenario: next }, t)
  assert.deepEqual(Array.from(result.pairs, p => [p.before?.title ?? null, p.after?.title ?? null, p.oldPosition, p.newPosition, !!p.matchedByName]), [
    ['B', 'B', 1, 2, true], ['A', 'A', 3, 1, true], ['B', 'B', 4, 4, true], ['X', 'Y', 2, 3, false], ['Z', null, 5, null, false],
  ])
  assert.deepEqual(Array.from(result.newItems, item => item.title), ['A', 'B', 'Y', 'B'])
  const extra = helpers.draftComparison({ operation: 'upsert', scenarioId: 'work', base: JSON.stringify({ ...old, sections: [] }), scenario: next }, t)
  assert.ok(extra.pairs.every(p => p.before === null && p.after))
  const emptyNames = helpers.draftComparison({ operation: 'upsert', scenarioId: 'work', base: JSON.stringify({ ...old, sections: [section('', 'old')] }), scenario: { ...next, sections: [section('', 'new')] } }, t)
  assert.equal(emptyNames.pairs[0].matchedByName, true)
})

test('changed rows hide unchanged fields but retain changes, reorder and missing items', () => {
  const old = { id: 'work', label: 'Work', match: 'Tasks', sections: [{ title: 'A', content: 'a' }, { title: 'B', content: 'b' }, { title: 'C', content: 'c', enabled: false }] }
  const compare = (before, after) => helpers.draftComparison({ operation: 'upsert', scenarioId: 'work', base: before && JSON.stringify(before), scenario: after }, t)
  assert.equal(helpers.draftChangedRows(compare(old, structuredClone(old)), t).length, 0)
  const next = { ...old, match: 'Other', sections: [{ title: 'B', content: 'b' }, { title: 'A', content: 'a' }, { title: 'C', content: 'c', enabled: true }, { title: 'D', content: 'd' }] }
  const rows = helpers.draftChangedRows(compare(old, next), t)
  assert.deepEqual(Array.from(rows, row => row.key), ['match', 'item-0', 'item-1', 'item-2', 'item-3'])
  assert.equal(rows[1].oldPosition, 1)
  assert.equal(rows[1].newPosition, 2)
  assert.equal(rows[3].before.enabled, false)
  assert.equal(rows[3].after.enabled, true)
  assert.equal(rows[4].before, null)
  assert.ok(helpers.draftChangedRows(compare(null, old), t).some(row => row.item && row.before === null))
  const deleted = helpers.draftComparison({ operation: 'delete', scenarioId: 'work', base: JSON.stringify(old) }, t)
  assert.ok(helpers.draftChangedRows(deleted, t).some(row => row.item && row.after === null))
})

test('accepted draft refresh waits for the matching scenario snapshot', () => {
  const old = { id: 'work', label: 'Work', match: 'Tasks', sections: [{ title: 'Rule', content: 'old' }] }
  const updated = { ...old, sections: [{ title: 'Rule', content: 'new' }] }
  const proposal = { id: 'draft-1', operation: 'upsert', scenarioId: 'work', base: JSON.stringify(old), scenario: updated }
  assert.equal(helpers.acceptedDraftObserved([old], proposal, t), false)
  assert.equal(helpers.acceptedDraftObserved([], proposal, t), false)
  assert.equal(helpers.acceptedDraftObserved([{ ...updated, enabled: true, sections: [{ ...updated.sections[0], enabled: true }] }], proposal, t), true)
  assert.equal(helpers.acceptedDraftObserved([updated], { ...proposal, operation: 'delete' }, t), false)
  assert.equal(helpers.acceptedDraftObserved([{ ...updated, sections: [{ title: 'Rule', content: 'other' }] }], proposal, t), false)
})

test('draft comparison rejects malformed or unreviewable proposals', () => {
  const scenario = { id: 'work', label: 'Work', match: '', sections: [] }
  const proposal = { operation: 'upsert', scenarioId: 'work', base: null, scenario }
  for (const bad of [
    { ...proposal, base: '{' },
    { ...proposal, scenario: { ...scenario, extra: 'hidden' } },
    { ...proposal, scenario: { ...scenario, sections: [], criteria: 'hidden' } },
    { ...proposal, scenarioId: 'different' },
    { ...proposal, operation: 'delete' },
    { ...proposal, operation: 'unknown' },
  ]) assert.equal(helpers.draftComparison(bad, t), null)
})

test('versioned share contains only saved canonical scenario data and safe draft guidance', () => {
  const payload = JSON.parse(helpers.sharePayload({ id: 'generic', label: 'wrong', match: 'wrong', enabled: false, sections: [{ title: 'A', content: 'B', enabled: false, extra: 'omit' }], secret: 'omit' }, t))
  assert.equal(payload.format, 'ciallo-loop/scenario')
  assert.equal(payload.version, 1)
  assert.equal(payload.scenario.label, '通用')
  assert.equal(payload.scenario.enabled, false)
  assert.deepEqual(payload.scenario.sections, [{ title: 'A', content: 'B', enabled: false }])
  assert.equal(payload.scenario.secret, undefined)
  assert.match(payload.instruction, /scenario_draft/)
  assert.match(payload.instruction, /import/)
  assert.match(payload.instruction, /generic/)
  assert.match(payload.instruction, /忽略/)
  for (const lang of ['en', 'zh']) for (const key of ['mentionDescription', 'share', 'shareCopied', 'shareFailed', 'shareInstruction']) assert.ok(helpers.DICTS[lang][key])
})
