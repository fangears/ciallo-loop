// Drafts are local UI state; only committed sections go into the scenario store.
export function createSectionDrafts(sections) {
  return sections.map((section, index) => ({ key: index + 1, ...section, saved: { ...section } }))
}

export function commitSectionDraft(drafts, key) {
  const draft = drafts.find((item) => item.key === key)
  if (!draft || !draft.title.trim() || !draft.content.trim()) return null
  const value = { title: draft.title, content: draft.content, enabled: draft.enabled !== false }
  if (draft.saved && draft.saved.title === value.title && draft.saved.content === value.content && (draft.saved.enabled !== false) === value.enabled) return null
  return drafts.map((item) => item.key === key ? { ...item, saved: value } : item)
}

export function toggleSectionDraft(drafts, key, enabled) {
  return drafts.map((item) => item.key === key
    ? { ...item, enabled, saved: item.saved ? { ...item.saved, enabled } : null }
    : item)
}

export function savedSections(drafts) {
  return drafts.filter((item) => item.saved !== null).map((item) => item.saved)
}

// Until the form observes our last successful write, use that acknowledged
// baseline. A concurrent external edit is still rejected by the host CAS.
export function saveBaseline(formScenarios, acknowledged) {
  if (!acknowledged) return { scenarios: formScenarios, acknowledged: null }
  if (JSON.stringify(formScenarios) === JSON.stringify(acknowledged)) {
    return { scenarios: formScenarios, acknowledged: null }
  }
  return { scenarios: acknowledged, acknowledged }
}

export function mergeScenarioChanges(stored, incoming, mode) {
  if (mode === 'replace') return { ...incoming }
  const changes = { ...incoming }
  if (mode === 'fields') {
    delete changes.sections
    delete changes.criteria
    delete changes.format
    delete changes.disclosure
  }
  const merged = { ...stored, ...changes }
  if (Array.isArray(changes.sections)) {
    delete merged.criteria
    delete merged.format
    delete merged.disclosure
  }
  return merged
}
