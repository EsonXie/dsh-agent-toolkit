/** 集成复现（问题 3「提问打断时消息展示不全」）：Outbound + FeishuReplyHandle + QuestionCenter 全链路。 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { FeishuReplyHandle } from './reply.ts'
import { Outbound } from '../outbound.ts'
import { STATUS_WAIT_ANSWER } from '../channel.ts'
import {
  QuestionCenter,
  type QuestionPresentation,
  type QuestionPrompt,
} from '../questions/center.ts'
import type { FeishuApi } from './api.ts'
import type { SessionRuntime } from '../ports.ts'

const CHAT = 'oc_1'
const INITIATOR = 'ou_initiator'

const TUNABLES = { cardUpdateThrottleMs: 50, cardMaxBytes: 26_000, processMaxBytes: 8_000, cardPrintStep: 5, processingReactionEmoji: 'OneSecond', imageUpload: true }

function chunkFrame(chunk: StreamChunk): AssistantStreamFrame {
  return { type: 'chunk', attemptId: 'a1' as never, revision: 1, index: 0, time: 0, chunk }
}

function startFrame(turn: number, step: number): AssistantStreamFrame {
  return { type: 'start', attemptId: 'a1' as never, revision: 1, turn, step }
}

interface FakeCard {
  elements: Map<string, string>
  order: string[]
  streaming: boolean
  sent: boolean
}

/** 模拟飞书服务端：卡片实体表（按 replace 负载重建）+ 调用序列，断言「旧卡定格 → 新卡续写」。 */
function fakeFeishu() {
  const cards = new Map<string, FakeCard>()
  const calls: { op: string; args: unknown[] }[] = []
  let cardSeq = 0
  const api: FeishuApi = {
    createCard: async (cardJson) => {
      calls.push({ op: 'createCard', args: [cardJson] })
      const id = `card_${++cardSeq}`
      cards.set(id, { elements: new Map([['status', '⏳ 输出中…']]), order: ['status'], streaming: true, sent: false })
      return id
    },
    sendCardMessage: async (_chat, cardId) => {
      calls.push({ op: 'sendCardMessage', args: [cardId] })
      cards.get(cardId)!.sent = true
    },
    updateCardElement: async (cardId, elementId, content, sequence) => {
      calls.push({ op: 'updateCardElement', args: [cardId, elementId, content, sequence] })
      if (!cards.get(cardId)!.streaming) throw Object.assign(new Error('biz 200850'), { response: { data: { code: 200850 } } })
      cards.get(cardId)!.elements.set(elementId, content)
    },
    insertElement: async (cardId, elementJson, target, sequence) => {
      calls.push({ op: 'insertElement', args: [cardId, elementJson, target, sequence] })
      if (!cards.get(cardId)!.streaming) throw Object.assign(new Error('biz 200850'), { response: { data: { code: 200850 } } })
      const el = JSON.parse(elementJson) as { tag: string; element_id?: string; content?: string; elements?: { element_id: string; content: string }[] }
      const id = el.tag === 'collapsible_panel' ? el.elements![0]!.element_id : el.element_id!
      const content = el.tag === 'collapsible_panel' ? el.elements![0]!.content : el.content!
      const card = cards.get(cardId)!
      card.order.splice(card.order.indexOf(target), 0, id)
      card.elements.set(id, content)
    },
    setCardStreaming: async (cardId, streaming, sequence, summary) => {
      calls.push({ op: 'setCardStreaming', args: [cardId, streaming, sequence, summary] })
      cards.get(cardId)!.streaming = streaming
    },
    replaceCard: async (cardId, cardJson, sequence) => {
      calls.push({ op: 'replaceCard', args: [cardId, cardJson, sequence] })
      const card = cards.get(cardId)
      if (card === undefined) return
      const parsed = JSON.parse(cardJson) as {
        body: { elements: Array<{ tag: string; content?: string; element_id?: string; elements?: Array<{ content: string; element_id: string }> }> }
      }
      const elements = new Map<string, string>()
      const order: string[] = []
      for (const el of parsed.body.elements) {
        const id = el.tag === 'collapsible_panel' ? el.elements![0]!.element_id : el.element_id!
        const content = el.tag === 'collapsible_panel' ? el.elements![0]!.content : el.content!
        elements.set(id, content)
        order.push(id)
      }
      card.elements = elements
      card.order = order
    },
    sendText: async (_chat, text) => { calls.push({ op: 'sendText', args: [text] }) },
    addReaction: async () => 'r1',
    removeReaction: async () => undefined,
    downloadImage: async () => ({ data: new Uint8Array(), mediaType: 'image/png' }),
    getBotOpenId: async () => 'ou_bot',
    uploadFile: async () => 'file_v3_xxx',
    uploadImage: async () => 'img_v3_fake',
    sendFile: async () => undefined,
  }
  return { api, cards, calls }
}

function contentsOf(card: FakeCard | undefined): string[] {
  if (card === undefined) return []
  return card.order.filter((id) => id !== 'status').map((id) => card.elements.get(id)!)
}

/** 纯微任务排空（fake timers 下不推进时钟）：让 Outbound 串行链执行到 reply.update。 */
async function drain(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

describe('提问打断集成复现', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  test('breakCard 先于问答卡 present：旧卡全量重放，作答后续写完整落新卡（不重播/不丢段）', async () => {
    const { api, cards, calls } = fakeFeishu()
    const reply = new FeishuReplyHandle(api, CHAT, undefined, TUNABLES, () => undefined)
    const rt: SessionRuntime = {
      botId: 'reviewer', chatId: CHAT, sessionId: 's1', initiatorOpenId: INITIATOR,
      agent: { sessionId: 's1', followup: () => undefined, cancel: () => undefined, whenIdle: async () => undefined, dispose: async () => undefined },
      reply, inflight: undefined, tail: Promise.resolve(), turn: undefined, retiring: false,
    }
    const sessions = new Map([['s1', rt]])
    const outbound = new Outbound(sessions, () => undefined)

    // 1) turn 进行中：先落一段过程区 + 正文，首卡已建。
    outbound.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 1 } })
    outbound.handleAssistantFrame('s1', startFrame(1, 1))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'reasoning-delta', index: 0, text: '思考一段' }))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'text-delta', index: 1, text: '正文A' }))
    await drain()
    await vi.advanceTimersByTimeAsync(60)
    expect(contentsOf(cards.get('card_1'))).toEqual(['思考一段', '正文A'])

    // 2) 打字机存量未走完：update 已调但节流窗口未到来（正文B 尚未落卡）。
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'text-delta', index: 1, text: '正文B' }))
    await drain()
    expect(cards.get('card_1')!.elements.get('seg_2')).toBe('正文A')
    expect(calls.filter((c) => c.op === 'updateCardElement')).toEqual([])

    // 3) 提问进核：断言 present 时旧卡已关流 + 全量重放（断点前的正文B 已补齐）。
    let resolvePresented: () => void = () => undefined
    const presented$ = new Promise<void>((resolve) => { resolvePresented = resolve })
    const presented: QuestionPrompt[] = []
    const finalized: string[] = []
    let atPresent: { ops: string[]; callCount: number; status: string | undefined; contents: string[] } | undefined
    const presentation: QuestionPresentation = {
      finalize: async (_prompt, _view, status) => { finalized.push(status) },
    }
    const center = new QuestionCenter(
      sessions,
      (botId) => botId === 'reviewer'
        ? {
            botName: '评审',
            presenter: {
              present: async (prompt) => {
                atPresent = {
                  ops: calls.map((c) => c.op),
                  callCount: calls.length,
                  status: cards.get('card_1')?.elements.get('status'),
                  contents: contentsOf(cards.get('card_1')),
                }
                presented.push(prompt)
                resolvePresented()
                return presentation
              },
            },
          }
        : undefined,
      () => undefined,
    )
    const pending = center.handleRequest({
      agent: { session: { id: 's1' } },
      questions: [{ id: 'q1', question: '继续吗', options: [{ label: '继续' }] }],
    })
    await presented$

    expect(atPresent!.ops.at(-1)).toBe('replaceCard')
    expect(atPresent!.ops.filter((op) => op === 'replaceCard')).toHaveLength(1)
    expect(atPresent!.status).toBe(STATUS_WAIT_ANSWER)
    expect(atPresent!.contents).toEqual(['思考一段', '正文A正文B'])

    const replays = calls.filter((c) => c.op === 'replaceCard')
    expect(replays).toHaveLength(1)
    expect(replays[0]!.args[0]).toBe('card_1')
    const replayed = JSON.parse(String(replays[0]!.args[1])) as {
      config: { streaming_mode: boolean }
      body: { elements: Array<{ tag: string; content?: string; elements?: Array<{ content: string }> }> }
    }
    expect(replayed.config.streaming_mode).toBe(false)
    expect(replayed.body.elements.slice(0, -1).map((el) => el.tag === 'collapsible_panel' ? el.elements![0]!.content : el.content)).toEqual(['思考一段', '正文A正文B'])
    expect(replayed.body.elements.at(-1)!.content).toBe(STATUS_WAIT_ANSWER)

    // 4) 作答 settle（不再 breakCard）→ 继续 text-delta。
    await drain()
    expect(center.handleCardAction({
      chatId: CHAT, operatorOpenId: INITIATOR,
      value: { kind: 'question', key: presented[0]!.key, submit: true },
      formValue: { q0: '继续' },
    })).toEqual({ toast: '已提交作答' })
    await expect(pending).resolves.toEqual({ answers: [{ id: 'q1', selected: ['继续'] }] })
    await drain()
    expect(finalized).toEqual(['answered'])

    outbound.handleAssistantFrame('s1', startFrame(1, 3))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'text-delta', index: 0, text: '正文C' }))
    await drain()
    await vi.advanceTimersByTimeAsync(60)

    // 5) 续写只落新卡：carry 基准正确（无「正文A正文B」重播）、不丢段、旧卡不再被写。
    expect(contentsOf(cards.get('card_2'))).toEqual(['正文C'])
    expect(cards.get('card_2')!.sent).toBe(true)
    const afterPresent = calls.slice(atPresent!.callCount)
    expect(afterPresent.filter((c) => c.op === 'replaceCard')).toEqual([])
    expect(afterPresent.filter((c) => c.op === 'updateCardElement' && c.args[0] === 'card_1')).toEqual([])
    expect(cards.get('card_1')!.elements.get('status')).toBe(STATUS_WAIT_ANSWER)
    expect([...contentsOf(cards.get('card_1')).filter((c) => c !== '思考一段'), ...contentsOf(cards.get('card_2'))].join('')).toBe('正文A正文B正文C')
  })
})
