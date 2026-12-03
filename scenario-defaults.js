// Shared fixed identity and default rules of the built-in fallback scenario.
export const GENERIC_IDENTITY = Object.freeze({
  label: '通用',
  match: '当无其他场景可匹配时，默认使用通用场景',
})

export const GENERIC_SECTIONS = Object.freeze([
  { title: '优化标准', content: '直接回答问题本身；删除重复与客套；要点可扫读；保持草稿的原有语言与语气' },
  { title: '格式要求', content: '先给结论 → 必要细节按短小节展开；每节不超过 14 行' },
  { title: '渐进式披露', content: '内容过长时优先摘录与当前问题最相关的部分，其余用一句指引概括' },
  { title: 'Ciallo', content: '在每个对话结尾的新一行新增一个“Ciallo～(∠・ω< )”' },
])

export function fixedScenarioIdentity(scenario) {
  return scenario.id === 'generic' ? { ...scenario, ...GENERIC_IDENTITY } : scenario
}
