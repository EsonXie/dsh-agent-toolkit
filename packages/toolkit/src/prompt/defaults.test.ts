import { describe, expect, test } from 'vitest'
import {
  ANTHROPIC_TEXT,
  CODEX_TEXT,
  DEEPSEEK_APPEND,
  DEFAULT_LAYERS,
  DEFAULT_RULES,
  GEMINI_TEXT,
  GLM_APPEND,
  GPT_TEXT,
  KIMI_TEXT,
} from './defaults.ts'
import { selectRule } from './match.ts'

/** 所有默认文本中禁止出现的 opencode 专有标记（大小写不敏感者另行小写化比较）。 */
const FORBIDDEN = ['opencode', '/bug', '/help', 'ctrl+p', 'todowrite', 'apply_patch', 'webfetch', 'opencode.ai', 'anomalyco']

function allTexts(): string[] {
  const texts = DEFAULT_LAYERS.map(layer => layer.text)
  for (const rule of DEFAULT_RULES) {
    texts.push(...Object.values(rule.overrides ?? {}))
    if (rule.append !== undefined) texts.push(rule.append)
  }
  return texts
}

describe('DEFAULT_LAYERS / DEFAULT_RULES 结构', () => {
  test('默认单层：persona（order 10，默认空串）；base 移出层集', () => {
    expect(DEFAULT_LAYERS).toEqual([{ name: 'persona', order: 10, text: '' }])
  })

  test('16 条默认规则；deepseek/glm 仅 append 无 overrides', () => {
    expect(DEFAULT_RULES).toHaveLength(16)
    const deepseek = DEFAULT_RULES.find(rule => rule.match.modelPattern === 'deepseek*')
    const glm = DEFAULT_RULES.find(rule => rule.match.modelPattern === 'glm-*')
    expect(deepseek?.match).toEqual({ modelPattern: 'deepseek*' })
    expect(deepseek?.overrides).toBeUndefined()
    expect(deepseek?.append).toBe(DEEPSEEK_APPEND)
    expect(glm?.match).toEqual({ modelPattern: 'glm-*' })
    expect(glm?.overrides).toBeUndefined()
    expect(glm?.append).toBe(GLM_APPEND)
  })
})

describe('默认文本卫生', () => {
  test('不含 opencode 专有标记', () => {
    for (const text of allTexts()) {
      const lower = text.toLowerCase()
      for (const token of FORBIDDEN) {
        expect(lower, `文本不应包含 "${token}"`).not.toContain(token)
      }
    }
  })

  test('各模型族常量保留标志性段落', () => {
    expect(ANTHROPIC_TEXT).toContain('Professional objectivity')
    expect(GEMINI_TEXT).toContain('Core Mandates')
    expect(GPT_TEXT).toContain('Autonomy and persistence')
    expect(CODEX_TEXT).toContain('Editing constraints')
    expect(KIMI_TEXT).toContain('same language as the user')
  })
})

describe('默认文本契约', () => {
  test('Anthropic/Kimi 的 <system-reminder> 不升级为权威指令', () => {
    expect(ANTHROPIC_TEXT).not.toContain('authoritative')
    expect(KIMI_TEXT).not.toContain('authoritative')
  })

  test('Kimi 委派段收紧，不确定时自己处理', () => {
    expect(KIMI_TEXT).toContain('If unsure whether to delegate, do it yourself.')
  })

  test('DeepSeek 思考说明通用且不再点名具体模型', () => {
    expect(DEEPSEEK_APPEND).toContain('Thinking-enabled DeepSeek models')
    expect(DEEPSEEK_APPEND).not.toContain('deepseek-reasoner')
  })

  test('默认文本不含宿主协议字段与隐测试表述', () => {
    const joined = allTexts().join('\n')
    expect(joined).not.toContain('reasoning_content')
    expect(joined).not.toContain('hidden tests')
  })
})

describe('默认规则的选择行为', () => {
  test('claude/gemini/deepseek/glm/kimi 路由', () => {
    expect(selectRule(DEFAULT_RULES, 'anthropic', 'claude-sonnet-4')?.overrides?.base).toBe(ANTHROPIC_TEXT)
    expect(selectRule(DEFAULT_RULES, 'google', 'gemini-2.5-pro')?.overrides?.base).toBe(GEMINI_TEXT)
    expect(selectRule(DEFAULT_RULES, 'deepseek', 'deepseek-v4')?.append).toBe(DEEPSEEK_APPEND)
    expect(selectRule(DEFAULT_RULES, 'zhipu', 'glm-4.6')?.append).toBe(GLM_APPEND)
    expect(selectRule(DEFAULT_RULES, 'moonshotai', 'k2')?.overrides?.base).toBe(KIMI_TEXT)
    expect(selectRule(DEFAULT_RULES, 'kimi-coding', 'k3-256k')?.overrides?.base).toBe(KIMI_TEXT)
    expect(selectRule(DEFAULT_RULES, 'custom-provider', 'k2')?.overrides?.base).toBe(KIMI_TEXT)
    // Kimi Coding 的 provider 名下可挂任意模型名，也走 kimi 族文本。
    expect(selectRule(DEFAULT_RULES, 'kimi-coding', 'custom-model')?.overrides?.base).toBe(KIMI_TEXT)
  })

  test('gpt-4*/o1*/o3*/o4* 走 GPT_TEXT，codex 单独命中', () => {
    expect(selectRule(DEFAULT_RULES, 'openai', 'gpt-4o')?.overrides?.base).toBe(GPT_TEXT)
    expect(selectRule(DEFAULT_RULES, 'openai', 'o1-preview')?.overrides?.base).toBe(GPT_TEXT)
    expect(selectRule(DEFAULT_RULES, 'openai', 'o3-mini')?.overrides?.base).toBe(GPT_TEXT)
    expect(selectRule(DEFAULT_RULES, 'openai', 'o4-mini')?.overrides?.base).toBe(GPT_TEXT)
    expect(selectRule(DEFAULT_RULES, 'openai', 'gpt-5-codex')?.overrides?.base).toBe(CODEX_TEXT)
    expect(selectRule(DEFAULT_RULES, 'openai', 'gpt-5')?.overrides?.base).toBe(GPT_TEXT)
  })

  test('未知模型无命中', () => {
    expect(selectRule(DEFAULT_RULES, 'unknown', 'mystery-1')).toBeUndefined()
  })
})
