import { describe, expect, test } from 'vitest'
import { setupBots, type BotsModuleConfig } from './index.ts'

describe('bots 模块导出', () => {
  test('导出 setupBots 模块函数（suite apply 接线用）', () => {
    expect(typeof setupBots).toBe('function')
  })

  test('BotsModuleConfig 二十三字段（sessionsPageSize 为 /sessions 分页新增，imageUpload 为出站图片正显新增，processPanelMode/toolResults/toolResultMaxChars 为流式卡展示新增，titleMaxAttempts 为标题恢复新增）', () => {
    const config: BotsModuleConfig = {
      cardUpdateThrottleMs: 0, cardMaxBytes: 0, cardPrintStep: 0, processMaxBytes: 0,
      registerAppTimeoutMs: 0, processingReactionEmoji: '', errorDetailMaxChars: 0, injectSender: false, approval: false, questions: false, docMaxBytes: 0,
      debugLog: false, debugLogDir: '', debugLogRetentionDays: 0, permissionPreset: 'danger-full-access',
      questionTimeoutMs: 0, approvalTimeoutMs: 0, sessionsPageSize: 0, imageUpload: false,
      processPanelMode: 'mixed', toolResults: true, toolResultMaxChars: 200, titleMaxAttempts: 2,
    }
    expect(Object.keys(config).sort()).toEqual([
      'approval', 'approvalTimeoutMs', 'cardMaxBytes', 'cardPrintStep', 'cardUpdateThrottleMs', 'debugLog', 'debugLogDir', 'debugLogRetentionDays',
      'docMaxBytes', 'errorDetailMaxChars', 'imageUpload', 'injectSender', 'permissionPreset', 'processMaxBytes', 'processPanelMode',
      'processingReactionEmoji', 'questionTimeoutMs', 'questions', 'registerAppTimeoutMs', 'sessionsPageSize', 'titleMaxAttempts',
      'toolResultMaxChars', 'toolResults',
    ])
  })
})
