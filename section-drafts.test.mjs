import test from 'node:test'
import assert from 'node:assert/strict'
import { createSectionDrafts, commitSectionDraft, toggleSectionDraft, savedSections, mergeScenarioChanges } from './section-drafts.js'
import { GENERIC_SECTIONS } from './scenario-defaults.js'

test('generic template ends with the Ciallo instruction enabled by default', () => {
  const item = GENERIC_SECTIONS.at(-1)
  assert.equal(item.title, 'Ciallo')
  assert.equal(item.content, '在每个对话结尾的新一行新增一个“Ciallo～(∠・ω< )”')
  assert.notEqual(item.enabled, false)
})

test('blank and incomplete new entries never enter saved configuration', () => {
  const old = { title: '已有', content: '保留' }
  let drafts = createSectionDrafts([old])
  drafts.unshift({ key: 2, title: '', content: '', saved: null })
  assert.equal(commitSectionDraft(drafts, 2), null)
  drafts[0] = { ...drafts[0], title: '新条目' }
  assert.equal(commitSectionDraft(drafts, 2), null)
  assert.deepEqual(savedSections(drafts), [old])
  drafts[0] = { ...drafts[0], content: ' 新内容 ' }
  const committed = commitSectionDraft(drafts, 2)
  assert.deepEqual(savedSections(committed), [{ title: '新条目', content: ' 新内容 ', enabled: true }, old])
  assert.equal(commitSectionDraft(committed, 2), null)
})

test('invalid changes retain existing saved entries and other drafts', () => {
  const old = { title: '已有', content: '内容' }
  const invalidLegacy = { title: '', content: '旧内容' }
  const drafts = createSectionDrafts([old, invalidLegacy])
  drafts[0] = { ...drafts[0], content: ' ' }
  assert.equal(commitSectionDraft(drafts, 1), null)
  assert.deepEqual(savedSections(drafts), [old, invalidLegacy])
})

test('switching an item preserves uncommitted text and its enabled state', () => {
  let drafts = createSectionDrafts([{ title: '原名称', content: '原内容' }])
  drafts[0] = { ...drafts[0], content: '新草稿' }
  drafts = toggleSectionDraft(drafts, 1, false)
  assert.deepEqual(savedSections(drafts), [{ title: '原名称', content: '原内容', enabled: false }])
  assert.deepEqual(savedSections(commitSectionDraft(drafts, 1)), [{ title: '原名称', content: '新草稿', enabled: false }])
  const blank = toggleSectionDraft([{ key: 2, title: '', content: '', saved: null }], 2, false)
  assert.deepEqual(savedSections(blank), [])
  assert.equal(blank[0].enabled, false)
})

test('restoring a scenario replaces old rules and unknown fields with the template', () => {
  const stored = { id: 'generic', label: '旧名称', match: '旧描述', enabled: false, extra: '旧配置', sections: [{ title: '自定义', content: '不保留' }] }
  const template = { id: 'generic', label: '通用', match: '兜底', enabled: true, sections: GENERIC_SECTIONS.map((item) => ({ ...item })) }
  const result = mergeScenarioChanges(stored, template, 'replace')
  assert.deepEqual(result, template)
  assert.equal(Object.hasOwn(result, 'extra'), false)
  assert.notStrictEqual(result, template)
})

test('changing scenario settings preserves latest stored sections', () => {
  const remote = { id: 'generic', enabled: true, sections: [{ title: '更新', content: '远端' }] }
  const stale = { ...remote, enabled: false, sections: [{ title: '旧', content: '旧' }] }
  assert.deepEqual(mergeScenarioChanges(remote, stale, 'fields').sections, remote.sections)
  assert.equal(mergeScenarioChanges(remote, stale, 'fields').enabled, false)
  assert.deepEqual(mergeScenarioChanges(remote, stale, 'sections').sections, stale.sections)
  const legacy = mergeScenarioChanges({ id: 'generic', criteria: '旧规则' }, stale, 'sections')
  assert.equal(Object.hasOwn(legacy, 'criteria'), false)
})

test('committing one entry excludes other unsaved draft changes', () => {
  const drafts = createSectionDrafts([{ title: '一', content: '旧' }, { title: '二', content: '旧' }])
  drafts[0] = { ...drafts[0], content: '新一' }
  drafts[1] = { ...drafts[1], content: '新二' }
  assert.deepEqual(savedSections(commitSectionDraft(drafts, 1)), [{ title: '一', content: '新一', enabled: true }, { title: '二', content: '旧' }])
})
