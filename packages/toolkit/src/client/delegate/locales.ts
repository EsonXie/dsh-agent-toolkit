/** agent-toolkit-delegate 浏览器半文案：zh 为真源，en 键集严格一致。 */
export const NS = 'agent-toolkit-delegate'

export const zh = {
  'card.viewChild': '查看子对话',
  'card.running': '成员执行中',
  'card.failed': '委派失败',
  'card.modelAria': '子 Agent 使用模型 {route}',
  'card.copy': '复制',
  'card.copied': '已复制',
  'card.footnotes': '脚注',
  'header.modelAria': '子会话模型 {route}',
} as const

export type AgentTeamKey = keyof typeof zh

export const en: Record<AgentTeamKey, string> = {
  'card.viewChild': 'View sub-conversation',
  'card.running': 'Member running',
  'card.failed': 'Delegation failed',
  'card.modelAria': 'Subagent runs on {route}',
  'card.copy': 'Copy',
  'card.copied': 'Copied',
  'card.footnotes': 'Footnotes',
  'header.modelAria': 'Subagent session model {route}',
}
