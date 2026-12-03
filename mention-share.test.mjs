import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const source = await readFile(new URL('./client.source.js', import.meta.url), 'utf8')
const manifest = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'))
let plugin, helpers
const window = { __ModuleLoader__: { load({ factory }) { plugin = factory(() => ({ createElement() {} })) } } }
vm.runInNewContext(source
  .replace('/* CIALLO_GENERIC_IDENTITY */ null', "{ label: '通用', match: 'all' }")
  .replace('/* CIALLO_GENERIC_SECTIONS */ null', '[]')
  .replace('    return {\n      inject:', '    globalThis.testHelpers = { sharePayload, mentionSource, DICTS };\n    return {\n      inject:'), { window, get testHelpers() { return helpers }, set testHelpers(v) { helpers = v } })
const t = (key) => helpers.DICTS.zh[key]

test('source is registered and disposed through the host service', () => {
  assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-input-trigger'))
  assert.ok(plugin.inject.includes('inputTriggers'))
  let source, disposed = false
  const ctx = { effect(fn) { const off = fn(); if (typeof off === 'function') off() }, locale: { register() {}, bind() { return t } }, inputTriggers: { registerSource(value) { source = value; return () => { disposed = true } } }, configForms: { get() { return {} } }, slots: { inject() {} } }
  plugin.apply(ctx)
  assert.equal(source.trigger, '@')
  assert.equal(source.name, 'ciallo-loop')
  assert.equal(disposed, true)
})

test('native candidate and codec preserve plain text and serialize instructions', async () => {
  const src = helpers.mentionSource(t)
  assert.equal((await src.candidates({}, { query: '说人', quoted: false })).length, 1)
  assert.equal((await src.candidates({}, { query: 'other', quoted: false })).length, 0)
  assert.equal((await src.candidates({}, { query: '', quoted: true })).length, 0)
  const result = src.onPick({ candidate: { name: '说人话' }, action: 'pick' })
  assert.equal(result.insert.clipboardText, '@说人话')
  assert.equal(src.codec.clipboardText(result.insert.ref), '@说人话')
  assert.deepEqual(Array.from(src.lexicon()), ['说人话'])
  assert.match(await src.codec.serialize(result.insert.ref, new AbortController().signal), /scenario_draft/)
  await assert.rejects(src.codec.serialize('unknown', new AbortController().signal))
  const controller = new AbortController(); controller.abort()
  await assert.rejects(src.codec.serialize(result.insert.ref, controller.signal))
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
  for (const lang of ['en', 'zh']) for (const key of ['mentionDescription', 'mentionInstruction', 'share', 'shareHint', 'shareCopied', 'shareFailed', 'shareInstruction']) assert.ok(helpers.DICTS[lang][key])
})
