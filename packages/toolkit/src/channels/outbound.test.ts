import { describe, expect, test, vi } from 'vitest'
import type { AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import type { ReplyHandle, TurnSegment, TurnStatus } from './channel.ts'
import { DEFAULT_PROCESS_DISPLAY, Outbound, lastTextOf, mapTurnEnd, processOf, reasoningOf, reconcileTrailingText, textOf } from './outbound.ts'
import type { SessionRuntime } from './ports.ts'

/** 构造一个 chunk 帧（attemptId/revision/index/time 宿主细节对 outbound 不消费，用占位；chunk 帧无 turn/step，由 start 帧建基线）。 */
function chunkFrame(chunk: StreamChunk): AssistantStreamFrame {
  return { type: 'chunk', attemptId: 'a1' as never, revision: 1, index: 0, time: 0, chunk }
}

/** 构造一个 start 帧（attempt 的 turn/step 基线来源）。 */
function startFrame(turn: number, step: number): AssistantStreamFrame {
  return { type: 'start', attemptId: 'a1' as never, revision: 1, turn, step }
}

function fakeRuntime(reply: ReplyHandle): SessionRuntime {
  return {
    botId: 'b', chatId: 'oc_1', sessionId: 's1', initiatorOpenId: 'ou_x',
    agent: { sessionId: 's1', followup: vi.fn(), cancel: vi.fn(), whenIdle: async () => undefined, dispose: vi.fn(async () => undefined) },
    reply, inflight: { ack: undefined }, tail: Promise.resolve(), turn: undefined, retiring: false,
  }
}

function recorder() {
  const calls: { op: string; arg?: string }[] = []
  const reply: ReplyHandle = {
    beginTurn: async () => { calls.push({ op: 'beginTurn' }) },
    update: async (segs) => {
      calls.push({ op: 'update', arg: (segs as readonly { kind: string; content: string }[]).map((s) => `${s.kind}:${s.content}`).join(' | ') })
    },
    finalize: async (status: TurnStatus, detail?: string) => { calls.push({ op: 'finalize', arg: `${status}${detail ? `:${detail}` : ''}` }) },
    notice: async (text) => { calls.push({ op: 'notice', arg: text }) },
  }
  return { calls, reply }
}

async function drain(rt: SessionRuntime): Promise<void> { await rt.tail }

describe('textOf / mapTurnEnd', () => {
  test('textOf 只取 text 块并拼接', () => {
    expect(textOf([{ type: 'text', text: 'a' }, { type: 'tool-call', id: 'x' }, { type: 'text', text: 'b' }])).toBe('ab')
    expect(textOf([])).toBe('')
  })

  test('mapTurnEnd 状态映射（reason 为 TurnEndReason 对象，按 kind 判定）', () => {
    expect(mapTurnEnd({ kind: 'completed' })).toBe('done')
    expect(mapTurnEnd({ kind: 'aborted' })).toBe('cancelled')
    expect(mapTurnEnd({ kind: 'interrupted' })).toBe('cancelled')
    expect(mapTurnEnd({ kind: 'error' })).toBe('error')
    expect(mapTurnEnd({ kind: 'max-tokens' })).toBe('error')
    expect(mapTurnEnd({ kind: 'blocked' })).toBe('error')
  })
})

describe('processOf', () => {
  test('reasoning 取全文；tool_call 渲染摘要行；其余块忽略', () => {
    expect(processOf([
      { type: 'reasoning', text: '想一下' },
      { type: 'text', text: '正文' },
      { type: 'tool_call', id: 'c1', name: 'shell', arguments: { command: 'ls' } },
    ])).toBe('想一下\n\n🔧 **shell** — {"command":"ls"}\n\n')
    expect(processOf([{ type: 'text', text: 'a' }])).toBe('')
  })

  test('参数摘要截断到 120 字符', () => {
    const out = processOf([{ type: 'tool_call', id: 'c', name: 'n', arguments: { x: 'y'.repeat(200) } }])
    const line = out.split('\n')[0]
    expect(line.length).toBeLessThan(200)
    expect(line.endsWith('…')).toBe(true)
  })
})

describe('Outbound.handleSessionEvent', () => {
  test('turn 全流程：beginTurn 一次 → 全量 update → turn/end 定格并释放 inflight + 删除表情', async () => {
    const { calls, reply } = recorder()
    const rt = fakeRuntime(reply)
    const ack = vi.fn()
    rt.inflight = { ack }
    const outbound = new Outbound(new Map([['s1', rt]]), () => undefined)

    outbound.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 1 } })
    outbound.handleAssistantFrame('s1', startFrame(1, 1))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'text-delta', index: 0, text: '你好' }))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'text-delta', index: 0, text: '，世界' }))
    outbound.handleSessionEvent('s1', { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    await drain(rt)

    expect(calls).toEqual([
      { op: 'beginTurn' },
      { op: 'update', arg: 'text:你好' },
      { op: 'update', arg: 'text:你好，世界' },
      { op: 'finalize', arg: 'done' },
    ])
    expect(ack).toHaveBeenCalledOnce()
    expect(rt.inflight).toBeUndefined()
    expect(rt.turn).toBeUndefined()
  })

  test('turn/end 释放 inflight 后同步触发 onTurnIdle（占槽转移先于删表情）', async () => {
    const { reply } = recorder()
    const rt = fakeRuntime(reply)
    const ack = vi.fn()
    rt.inflight = { ack }
    // 模拟核心侧排水：回调内同步重新占槽（验证释→占同窗，finalize/ack 不覆盖新槽）。
    const idle = vi.fn(() => { rt.inflight = { ack: undefined } })
    const outbound = new Outbound(new Map([['s1', rt]]), () => undefined, 500, idle)
    outbound.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 1 } })
    outbound.handleSessionEvent('s1', { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    await drain(rt)
    expect(idle).toHaveBeenCalledOnce()
    expect(idle).toHaveBeenCalledWith(rt)
    expect(idle.mock.invocationCallOrder[0]!).toBeLessThan(ack.mock.invocationCallOrder[0]!)
    expect(rt.inflight).toEqual({ ack: undefined })
  })

  test('reasoning 与 tool_call 进过程缓冲：block-end 补段分隔后并入同一 process 段', async () => {
    const { calls, reply } = recorder()
    const rt = fakeRuntime(reply)
    const outbound = new Outbound(new Map([['s1', rt]]), () => undefined)
    outbound.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 1 } })
    outbound.handleAssistantFrame('s1', startFrame(1, 1))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'reasoning-delta', index: 0, text: '先读文件' }))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'block-end', index: 0, block: { type: 'reasoning', text: '先读文件' } }))
    outbound.handleSessionEvent('s1', { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'fs_read', arguments: '{"path":"a.ts"}' } })
    await drain(rt)
    expect(calls).toEqual([
      { op: 'beginTurn' },
      { op: 'update', arg: 'process:先读文件' },
      { op: 'update', arg: 'process:先读文件\n\n' },
      { op: 'update', arg: 'process:先读文件\n\n🔧 **fs_read** — {"path":"a.ts"}\n\n' },
    ])
  })

  test('思考/工具/正文交替进段序列', async () => {
    const { calls, reply } = recorder()
    const rt = fakeRuntime(reply)
    const outbound = new Outbound(new Map([['s1', rt]]), () => undefined)
    outbound.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 1 } })
    outbound.handleAssistantFrame('s1', startFrame(1, 1))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'reasoning-delta', index: 0, text: '想' }))
    outbound.handleSessionEvent('s1', { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'fs_read', arguments: '{}' } })
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'text-delta', index: 1, text: '好' }))
    await drain(rt)
    expect(calls).toEqual([
      { op: 'beginTurn' },
      { op: 'update', arg: 'process:想' },
      { op: 'update', arg: 'process:想🔧 **fs_read** — {}\n\n' },
      { op: 'update', arg: 'process:想🔧 **fs_read** — {}\n\n | text:好' },
    ])
  })

  test('无文本输出的 error turn：finalize 带错误 detail（无卡降级文本），仍释放 inflight 与表情', async () => {
    const { calls, reply } = recorder()
    const rt = fakeRuntime(reply)
    const ack = vi.fn()
    rt.inflight = { ack }
    const outbound = new Outbound(new Map([['s1', rt]]), () => undefined)
    outbound.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 1 } })
    outbound.handleSessionEvent('s1', { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { message: 'rate limited', code: 'RATE_LIMIT' } } } })
    await drain(rt)
    expect(calls).toEqual([{ op: 'finalize', arg: 'error:rate limited' }])
    expect(ack).toHaveBeenCalledOnce()
    expect(rt.inflight).toBeUndefined()
  })

  test('error turn 的 detail 截断到 maxErrorDetailChars', async () => {
    const { calls, reply } = recorder()
    const rt = fakeRuntime(reply)
    const outbound = new Outbound(new Map([['s1', rt]]), () => undefined, 10)
    outbound.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 1 } })
    outbound.handleSessionEvent('s1', { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { message: 'a'.repeat(50) } } } })
    await drain(rt)
    expect(calls).toEqual([{ op: 'finalize', arg: `error:${'a'.repeat(10)}…` }])
  })

  test('无文本输出且非 error 的 turn：不建卡不出 detail，仍释放 inflight 与表情', async () => {
    const { calls, reply } = recorder()
    const rt = fakeRuntime(reply)
    const ack = vi.fn()
    rt.inflight = { ack }
    const outbound = new Outbound(new Map([['s1', rt]]), () => undefined)
    outbound.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 1 } })
    outbound.handleSessionEvent('s1', { type: 'turn/end', data: { turn: 1, reason: { kind: 'blocked' } } })
    await drain(rt)
    expect(calls).toEqual([])
    expect(ack).toHaveBeenCalledOnce()
    expect(rt.inflight).toBeUndefined()
  })

  test('非本插件 session 与错序 turn 的帧被忽略', async () => {
    const { calls, reply } = recorder()
    const rt = fakeRuntime(reply)
    const outbound = new Outbound(new Map([['s1', rt]]), () => undefined)
    outbound.handleSessionEvent('other-session', { type: 'turn/start', data: { turn: 1 } })
    outbound.handleAssistantFrame('s1', startFrame(9, 1))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'text-delta', index: 0, text: 'x' }))
    await drain(rt)
    expect(calls).toEqual([])
  })

  test('start 帧只建 attempt 基线不产生卡操作；end 帧被忽略', async () => {
    const { calls, reply } = recorder()
    const rt = fakeRuntime(reply)
    const outbound = new Outbound(new Map([['s1', rt]]), () => undefined)
    outbound.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 1 } })
    outbound.handleAssistantFrame('s1', startFrame(1, 1))
    outbound.handleAssistantFrame('s1', { type: 'end', attemptId: 'a1' as never, revision: 1, index: 3, outcome: { kind: 'committed', eventType: 'assistant/message', seq: 5 as never } })
    await drain(rt)
    expect(calls).toEqual([])
    expect(rt.turn!.attemptStep).toBe(1)
  })

  test('chunk 帧在 turn/start 前到达被忽略', async () => {
    const { calls, reply } = recorder()
    const rt = fakeRuntime(reply)
    const outbound = new Outbound(new Map([['s1', rt]]), () => undefined)
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'text-delta', index: 0, text: 'x' }))
    await drain(rt)
    expect(calls).toEqual([])
  })

  test('chunk 帧无 start 基线（attempt 未开始）被忽略', async () => {
    const { calls, reply } = recorder()
    const rt = fakeRuntime(reply)
    const outbound = new Outbound(new Map([['s1', rt]]), () => undefined)
    outbound.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 1 } })
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'text-delta', index: 0, text: 'x' }))
    await drain(rt)
    expect(calls).toEqual([])
  })

  test('assistant/message 对账补齐缺帧正文：尾 text 段替换为权威全文', async () => {
    const { calls, reply } = recorder()
    const rt = fakeRuntime(reply)
    const outbound = new Outbound(new Map([['s1', rt]]), () => undefined)
    outbound.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 1 } })
    outbound.handleAssistantFrame('s1', startFrame(1, 1))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'text-delta', index: 0, text: '你好' }))
    outbound.handleSessionEvent('s1', { type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: '你好，世界' }] } } })
    await drain(rt)
    expect(calls).toEqual([
      { op: 'beginTurn' },
      { op: 'update', arg: 'text:你好' },
      { op: 'update', arg: 'text:你好，世界' },
    ])
    expect(rt.turn!.segments).toEqual([{ kind: 'text', content: '你好，世界' }])
  })

  test('assistant/message 对账对 process 段零改动', async () => {
    const { calls, reply } = recorder()
    const rt = fakeRuntime(reply)
    const outbound = new Outbound(new Map([['s1', rt]]), () => undefined)
    outbound.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 1 } })
    outbound.handleAssistantFrame('s1', startFrame(1, 1))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'reasoning-delta', index: 0, text: '想' }))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'text-delta', index: 1, text: '你好' }))
    outbound.handleSessionEvent('s1', { type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: '你好，世界' }] } } })
    await drain(rt)
    expect(rt.turn!.segments).toEqual([
      { kind: 'process', content: '想' },
      { kind: 'text', content: '你好，世界' },
    ])
    const last = calls[calls.length - 1]!
    expect(last).toEqual({ op: 'update', arg: 'process:想 | text:你好，世界' })
  })

  test('assistant/attempt 被忽略：不产生 update，turn/end 照常定格', async () => {
    const { calls, reply } = recorder()
    const rt = fakeRuntime(reply)
    const outbound = new Outbound(new Map([['s1', rt]]), () => undefined)
    outbound.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 1 } })
    outbound.handleAssistantFrame('s1', startFrame(1, 1))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'reasoning-delta', index: 0, text: '想' }))
    outbound.handleSessionEvent('s1', { type: 'assistant/attempt', data: { turn: 1, step: 1, stream: [] } })
    outbound.handleSessionEvent('s1', { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    await drain(rt)
    expect(calls).toEqual([
      { op: 'beginTurn' },
      { op: 'update', arg: 'process:想' },
      { op: 'finalize', arg: 'done' },
    ])
  })

  test('防护：step2 正文帧全部丢失时对账 append 补回，step1 已提交正文不被覆盖', async () => {
    const { calls, reply } = recorder()
    const rt = fakeRuntime(reply)
    const outbound = new Outbound(new Map([['s1', rt]]), () => undefined)
    outbound.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 1 } })
    outbound.handleAssistantFrame('s1', startFrame(1, 1))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'text-delta', index: 0, text: 'A' }))
    outbound.handleSessionEvent('s1', { type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'A' }] } } })
    outbound.handleSessionEvent('s1', { type: 'assistant/message', data: { turn: 1, step: 2, message: { content: [{ type: 'text', text: 'B' }] } } })
    await drain(rt)
    // 防护未命中 ⇒ 不替换 step1 已提交正文；帧全丢 ⇒ append 补回 step2 正文
    expect(rt.turn!.segments).toEqual([{ kind: 'text', content: 'AB' }])
    expect(calls[calls.length - 1]).toEqual({ op: 'update', arg: 'text:AB' })
  })

  test('防护反向：step2 至少应用过一帧 text-delta 时对账正常补齐', async () => {
    const { calls, reply } = recorder()
    const rt = fakeRuntime(reply)
    const outbound = new Outbound(new Map([['s1', rt]]), () => undefined)
    outbound.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 1 } })
    outbound.handleAssistantFrame('s1', startFrame(1, 1))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'text-delta', index: 0, text: 'A' }))
    outbound.handleSessionEvent('s1', { type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'A' }] } } })
    outbound.handleAssistantFrame('s1', startFrame(1, 2))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'text-delta', index: 0, text: 'B' }))
    outbound.handleSessionEvent('s1', { type: 'assistant/message', data: { turn: 1, step: 2, message: { content: [{ type: 'text', text: 'BC' }] } } })
    await drain(rt)
    expect(rt.turn!.segments).toEqual([{ kind: 'text', content: 'BC' }])
    expect(calls[calls.length - 1]).toEqual({ op: 'update', arg: 'text:BC' })
  })

  test('turn 内两 step 交错次序：按宿主发射顺序喂入，段序列与 update 次数正确', async () => {
    const { calls, reply } = recorder()
    const rt = fakeRuntime(reply)
    const outbound = new Outbound(new Map([['s1', rt]]), () => undefined)
    outbound.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 1 } })
    outbound.handleAssistantFrame('s1', startFrame(1, 1))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'reasoning-delta', index: 0, text: '想一' }))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'text-delta', index: 1, text: '你好' }))
    outbound.handleSessionEvent('s1', { type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: '你好' }] } } })
    outbound.handleSessionEvent('s1', { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'fs_read', arguments: '{}' } })
    outbound.handleAssistantFrame('s1', startFrame(1, 2))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'reasoning-delta', index: 0, text: '再想' }))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'text-delta', index: 1, text: '世界' }))
    outbound.handleSessionEvent('s1', { type: 'assistant/message', data: { turn: 1, step: 2, message: { content: [{ type: 'text', text: '世界' }] } } })
    outbound.handleSessionEvent('s1', { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    await drain(rt)
    expect(rt.turn).toBeUndefined()
    expect(calls).toEqual([
      { op: 'beginTurn' },
      { op: 'update', arg: 'process:想一' },
      { op: 'update', arg: 'process:想一 | text:你好' },
      { op: 'update', arg: 'process:想一 | text:你好 | process:🔧 **fs_read** — {}\n\n' },
      { op: 'update', arg: 'process:想一 | text:你好 | process:🔧 **fs_read** — {}\n\n再想' },
      { op: 'update', arg: 'process:想一 | text:你好 | process:🔧 **fs_read** — {}\n\n再想 | text:世界' },
      { op: 'finalize', arg: 'done' },
    ])
  })
})

describe('过程区按 step 切段', () => {
  function splitOutbound(rt: SessionRuntime): Outbound {
    return new Outbound(new Map([['s1', rt]]), () => undefined, 500, undefined, undefined,
      { ...DEFAULT_PROCESS_DISPLAY, mode: 'split' })
  }

  test('split：step 变化切段，reasoning 进 process、工具行进 tools，切段时写标题', async () => {
    const { reply } = recorder()
    const rt = fakeRuntime(reply)
    const outbound = splitOutbound(rt)
    outbound.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 1 } })
    outbound.handleAssistantFrame('s1', startFrame(1, 1))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'reasoning-delta', index: 0, text: 'r1' }))
    outbound.handleSessionEvent('s1', { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'shell', arguments: '{}' } })
    outbound.handleAssistantFrame('s1', startFrame(1, 2))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'reasoning-delta', index: 0, text: 'r2' }))
    await drain(rt)
    expect(rt.turn!.segments).toEqual([
      { kind: 'process', content: 'r1', title: '步骤 1 · 思考' },
      { kind: 'tools', content: '🔧 **shell** — {}\n\n', title: '步骤 1 · 工具调用' },
      { kind: 'process', content: 'r2', title: '步骤 2 · 思考' },
    ])
  })

  test('mixed：工具行同进 process 段，不按 step 切段且不写标题（整 turn 单面板）', async () => {
    const { reply } = recorder()
    const rt = fakeRuntime(reply)
    const outbound = new Outbound(new Map([['s1', rt]]), () => undefined)
    outbound.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 1 } })
    outbound.handleAssistantFrame('s1', startFrame(1, 1))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'reasoning-delta', index: 0, text: 'r1' }))
    outbound.handleSessionEvent('s1', { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'shell', arguments: '{}' } })
    outbound.handleAssistantFrame('s1', startFrame(1, 2))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'reasoning-delta', index: 0, text: 'r2' }))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'block-end', index: 0, block: { type: 'reasoning', text: 'r2' } }))
    await drain(rt)
    expect(rt.turn!.segments).toEqual([
      { kind: 'process', content: 'r1🔧 **shell** — {}\n\nr2\n\n' },
    ])
  })
})

describe('tool/result 消费', () => {
  function setup(display: Partial<typeof DEFAULT_PROCESS_DISPLAY> = {}) {
    const { calls, reply } = recorder()
    const rt = fakeRuntime(reply)
    const outbound = new Outbound(new Map([['s1', rt]]), () => undefined, 500, undefined, undefined,
      { ...DEFAULT_PROCESS_DISPLAY, mode: 'split', ...display })
    outbound.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 1 } })
    outbound.handleSessionEvent('s1', { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'shell', arguments: '{}' } })
    return { calls, rt, outbound }
  }

  function result(data: Record<string, unknown>): { type: string; data: Record<string, unknown> } {
    return { type: 'tool/result', data: { turn: 1, step: 1, ...data } }
  }

  test('成功结果：向 tools 段追加 ✅ 行（带工具名）', async () => {
    const { rt, outbound } = setup()
    outbound.handleSessionEvent('s1', result({ message: { content: [{ type: 'text', text: 'ok 1.2KB' }], source: { callId: 'c1' } } }))
    await drain(rt)
    expect(rt.turn!.segments).toEqual([
      { kind: 'tools', content: '🔧 **shell** — {}\n\n　└ ✅ **shell** — ok 1.2KB\n\n', title: '步骤 1 · 工具调用' },
    ])
  })

  test('多行结果折叠空白为单行（不破坏 └ 行缩进与 markdown 结构）', async () => {
    const { rt, outbound } = setup()
    outbound.handleSessionEvent('s1', result({
      message: { content: [{ type: 'text', text: '  第一行\n\n# 第二行\t末  ' }], source: { callId: 'c1' } },
    }))
    await drain(rt)
    expect(rt.turn!.segments).toEqual([
      { kind: 'tools', content: '🔧 **shell** — {}\n\n　└ ✅ **shell** — 第一行 # 第二行 末\n\n', title: '步骤 1 · 工具调用' },
    ])
  })

  test('失败结果：❌ 行并按 toolResultMaxChars 截断', async () => {
    const { rt, outbound } = setup()
    outbound.handleSessionEvent('s1', result({
      message: { content: [{ type: 'text', text: 'x'.repeat(250) }], isError: true, source: { callId: 'c1' } },
    }))
    await drain(rt)
    expect(rt.turn!.segments).toEqual([
      { kind: 'tools', content: `🔧 **shell** — {}\n\n　└ ❌ **shell** — ${'x'.repeat(200)}…\n\n`, title: '步骤 1 · 工具调用' },
    ])
  })

  test('无 text 块且无 error.reason：按 isError 兜底「执行完成」/「执行失败」', async () => {
    const ok = setup()
    ok.outbound.handleSessionEvent('s1', result({ message: { content: [], source: { callId: 'c1' } } }))
    await drain(ok.rt)
    expect(ok.rt.turn!.segments[0]!.content).toContain('　└ ✅ **shell** — 执行完成')

    const failed = setup()
    failed.outbound.handleSessionEvent('s1', result({ message: { content: [], isError: true, source: { callId: 'c1' } } }))
    await drain(failed.rt)
    expect(failed.rt.turn!.segments[0]!.content).toContain('　└ ❌ **shell** — 执行失败')
  })

  test('无 text 块时取 error.reason', async () => {
    const { rt, outbound } = setup()
    outbound.handleSessionEvent('s1', result({
      message: { content: [{ type: 'image', data: 'x' }], isError: true, source: { callId: 'c1' } },
      error: { name: 'Error', code: 'FAILED', reason: 'permission denied' },
    }))
    await drain(rt)
    expect(rt.turn!.segments[0]!.content).toContain('　└ ❌ **shell** — permission denied')
  })

  test('并行工具：结果行按 callId 取正确工具名', async () => {
    const { rt, outbound } = setup()
    outbound.handleSessionEvent('s1', { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c2', name: 'read_file', arguments: '{}' } })
    outbound.handleSessionEvent('s1', result({ message: { content: [{ type: 'text', text: 'done' }], source: { callId: 'c2' } } }))
    await drain(rt)
    expect(rt.turn!.segments).toEqual([
      {
        kind: 'tools',
        content: '🔧 **shell** — {}\n\n🔧 **read_file** — {}\n\n　└ ✅ **read_file** — done\n\n',
        title: '步骤 1 · 工具调用',
      },
    ])
  })

  test('turn 不匹配的迟到结果：段与 update 均不变', async () => {
    const { calls, rt, outbound } = setup()
    await drain(rt)
    const before = rt.turn!.segments.map((s) => ({ ...s }))
    const updatesBefore = calls.length
    outbound.handleSessionEvent('s1', result({ turn: 2, message: { content: [{ type: 'text', text: 'late' }], source: { callId: 'c1' } } }))
    await drain(rt)
    expect(rt.turn!.segments).toEqual(before)
    expect(calls).toHaveLength(updatesBefore)
  })

  test('toolResults=false：结果事件不产出任何行', async () => {
    const { calls, rt, outbound } = setup({ toolResults: false })
    await drain(rt)
    const before = rt.turn!.segments.map((s) => ({ ...s }))
    const updatesBefore = calls.length
    outbound.handleSessionEvent('s1', result({ message: { content: [{ type: 'text', text: 'ok' }], source: { callId: 'c1' } } }))
    await drain(rt)
    expect(rt.turn!.segments).toEqual(before)
    expect(calls).toHaveLength(updatesBefore)
  })

  test('mixed：结果行追加进 process 段（无标题）', async () => {
    const { calls, reply } = recorder()
    const rt = fakeRuntime(reply)
    const outbound = new Outbound(new Map([['s1', rt]]), () => undefined)
    outbound.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 1 } })
    outbound.handleSessionEvent('s1', { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'shell', arguments: '{}' } })
    outbound.handleSessionEvent('s1', result({ message: { content: [{ type: 'text', text: 'ok' }], source: { callId: 'c1' } } }))
    await drain(rt)
    expect(rt.turn!.segments).toEqual([
      { kind: 'process', content: '🔧 **shell** — {}\n\n　└ ✅ **shell** — ok\n\n' },
    ])
    expect(calls[calls.length - 1]).toEqual({ op: 'update', arg: 'process:🔧 **shell** — {}\n\n　└ ✅ **shell** — ok\n\n' })
  })
})

describe('reasoningOf', () => {
  test('reasoning 块按流式格式重建（块间段落分隔 + 尾部分隔）；空块忽略', () => {
    expect(reasoningOf([{ type: 'reasoning', text: 'r1' }, { type: 'text', text: 't' }, { type: 'reasoning', text: 'r2' }])).toBe('r1\n\nr2\n\n')
    expect(reasoningOf([{ type: 'reasoning', text: '想' }])).toBe('想\n\n')
    expect(reasoningOf([{ type: 'reasoning', text: '' }, { type: 'text', text: 't' }])).toBe('')
    expect(reasoningOf([])).toBe('')
  })
})

describe('assistant/message 过程区对账', () => {
  test('reasoning 部分丢帧：settle 用权威全文原位替换本 attempt 过程段', async () => {
    const { calls, reply } = recorder()
    const rt = fakeRuntime(reply)
    const events: { event: string; [k: string]: unknown }[] = []
    const outbound = new Outbound(new Map([['s1', rt]]), () => undefined, 500, undefined, (e) => { events.push(e) })
    outbound.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 1 } })
    outbound.handleAssistantFrame('s1', startFrame(1, 1))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'reasoning-delta', index: 0, text: '先读' }))   // 后半「再写」丢帧
    outbound.handleSessionEvent('s1', { type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'reasoning', text: '先读再写' }, { type: 'text', text: '好' }] } } })
    await drain(rt)
    expect(rt.turn!.segments).toEqual([
      { kind: 'process', content: '先读再写\n\n' },
      { kind: 'text', content: '好' },
    ])
    expect(calls[calls.length - 1]).toEqual({ op: 'update', arg: 'process:先读再写\n\n | text:好' })
    expect(events).toContainEqual(expect.objectContaining({ event: 'reconcile', reasoning: 'replaced' }))
  })

  test('reasoning 并入上一步过程段：原位替换只动本 attempt 区间，不碰已有内容', async () => {
    const { reply } = recorder()
    const rt = fakeRuntime(reply)
    const outbound = new Outbound(new Map([['s1', rt]]), () => undefined)
    outbound.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 1 } })
    outbound.handleAssistantFrame('s1', startFrame(1, 1))
    outbound.handleSessionEvent('s1', { type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'A' }] } } })
    outbound.handleSessionEvent('s1', { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'fs_read', arguments: '{}' } })
    outbound.handleAssistantFrame('s1', startFrame(1, 2))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'reasoning-delta', index: 0, text: '想' }))   // 丢帧，权威为「想全」
    outbound.handleSessionEvent('s1', { type: 'assistant/message', data: { turn: 1, step: 2, message: { content: [{ type: 'reasoning', text: '想全' }] } } })
    await drain(rt)
    expect(rt.turn!.segments).toEqual([
      { kind: 'text', content: 'A' },
      { kind: 'process', content: '🔧 **fs_read** — {}\n\n想全\n\n' },
    ])
  })

  test('reasoning 帧全丢但正文流式正常：append 新过程段补回（落在正文之后）', async () => {
    const { reply } = recorder()
    const rt = fakeRuntime(reply)
    const outbound = new Outbound(new Map([['s1', rt]]), () => undefined)
    outbound.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 1 } })
    outbound.handleAssistantFrame('s1', startFrame(1, 1))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'text-delta', index: 0, text: '好' }))
    outbound.handleSessionEvent('s1', { type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'reasoning', text: '想' }, { type: 'text', text: '好' }] } } })
    await drain(rt)
    expect(rt.turn!.segments).toEqual([
      { kind: 'text', content: '好' },
      { kind: 'process', content: '想\n\n' },
    ])
  })

  test('start 帧整丢（本 step 一帧未流式）：先补过程段再补正文段，保持时序', async () => {
    const { calls, reply } = recorder()
    const rt = fakeRuntime(reply)
    const outbound = new Outbound(new Map([['s1', rt]]), () => undefined)
    outbound.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 1 } })
    outbound.handleSessionEvent('s1', { type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'reasoning', text: '想' }, { type: 'text', text: '好' }] } } })
    await drain(rt)
    expect(rt.turn!.segments).toEqual([
      { kind: 'process', content: '想\n\n' },
      { kind: 'text', content: '好' },
    ])
    expect(calls[calls.length - 1]).toEqual({ op: 'update', arg: 'process:想\n\n | text:好' })
  })

  test('reasoning 无丢失：对账 no-op，不产生额外 update', async () => {
    const { calls, reply } = recorder()
    const rt = fakeRuntime(reply)
    const outbound = new Outbound(new Map([['s1', rt]]), () => undefined)
    outbound.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 1 } })
    outbound.handleAssistantFrame('s1', startFrame(1, 1))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'reasoning-delta', index: 0, text: '想' }))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'block-end', index: 0, block: { type: 'reasoning', text: '想' } }))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'text-delta', index: 1, text: '好' }))
    outbound.handleSessionEvent('s1', { type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'reasoning', text: '想' }, { type: 'text', text: '好' }] } } })
    await drain(rt)
    expect(rt.turn!.segments).toEqual([
      { kind: 'process', content: '想\n\n' },
      { kind: 'text', content: '好' },
    ])
    expect(calls[calls.length - 1]).toEqual({ op: 'update', arg: 'process:想\n\n | text:好' })   // 最后一更仍是流式帧那更
  })

  test('reasoning 与正文交错（多过程段）：无法定位权威归属，保守跳过', async () => {
    const { reply } = recorder()
    const rt = fakeRuntime(reply)
    const outbound = new Outbound(new Map([['s1', rt]]), () => undefined)
    outbound.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 1 } })
    outbound.handleAssistantFrame('s1', startFrame(1, 1))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'reasoning-delta', index: 0, text: 'r1' }))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'text-delta', index: 1, text: 't' }))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'reasoning-delta', index: 2, text: 'r2' }))
    outbound.handleSessionEvent('s1', { type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'reasoning', text: 'r1x' }, { type: 'text', text: 't' }, { type: 'reasoning', text: 'r2x' }] } } })
    await drain(rt)
    expect(rt.turn!.segments).toEqual([
      { kind: 'process', content: 'r1' },
      { kind: 'text', content: 't' },
      { kind: 'process', content: 'r2' },
    ])
  })

  test('settle 清空 attempt 基线：下一 step start 帧丢失时 chunk 丢弃不串步，settle append 补回一次不重复', async () => {
    const { calls, reply } = recorder()
    const rt = fakeRuntime(reply)
    const outbound = new Outbound(new Map([['s1', rt]]), () => undefined)
    outbound.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 1 } })
    outbound.handleAssistantFrame('s1', startFrame(1, 1))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'text-delta', index: 0, text: 'A' }))
    outbound.handleSessionEvent('s1', { type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'A' }] } } })
    expect(rt.turn!.attemptStep).toBeUndefined()   // settle 后基线清空
    // step2 的 start 帧丢失：chunk 不得沿用 step1 的陈旧基线（否则 settle append 会重复）
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'text-delta', index: 0, text: 'B' }))
    outbound.handleSessionEvent('s1', { type: 'assistant/message', data: { turn: 1, step: 2, message: { content: [{ type: 'text', text: 'B' }] } } })
    await drain(rt)
    expect(rt.turn!.segments).toEqual([{ kind: 'text', content: 'AB' }])
    expect(calls[calls.length - 1]).toEqual({ op: 'update', arg: 'text:AB' })
  })
})

describe('流式 chunk 消费与 reconcileTrailingText / lastTextOf', () => {
  test('未消费的 chunk（block-start/usage/finish/tool-call-delta）不产生 update，段不变', async () => {
    const { calls, reply } = recorder()
    const rt = fakeRuntime(reply)
    const outbound = new Outbound(new Map([['s1', rt]]), () => undefined)
    outbound.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 1 } })
    outbound.handleAssistantFrame('s1', startFrame(1, 1))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'text-delta', index: 0, text: 'a' }))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'block-start', index: 0, blockType: 'text' }))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'finish', reason: { kind: 'stop' } }))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'tool-call-delta', index: 0, id: 'c1' as never, argumentsDelta: '{}' }))
    await drain(rt)
    expect(calls).toEqual([{ op: 'beginTurn' }, { op: 'update', arg: 'text:a' }])
    expect(rt.turn!.segments).toEqual([{ kind: 'text', content: 'a' }])
  })

  test('reconcileTrailingText 幂等：内容相等返回 false 且不改段', () => {
    const segments: TurnSegment[] = [{ kind: 'text', content: 'abc' }]
    expect(reconcileTrailingText(segments, 'abc')).toBe(false)
    expect(segments).toEqual([{ kind: 'text', content: 'abc' }])
  })

  test('reconcileTrailingText 补齐前缀：返回 true 且替换为权威全文', () => {
    const segments: TurnSegment[] = [{ kind: 'text', content: 'ab' }]
    expect(reconcileTrailingText(segments, 'abcd')).toBe(true)
    expect(segments).toEqual([{ kind: 'text', content: 'abcd' }])
  })

  test('reconcileTrailingText：authoritative 为空不改段，无 text 段返回 false', () => {
    expect(reconcileTrailingText([{ kind: 'text', content: 'abc' }], '')).toBe(false)
    const processOnly: TurnSegment[] = [{ kind: 'process', content: '想' }]
    expect(reconcileTrailingText(processOnly, 'abc')).toBe(false)
    expect(processOnly).toEqual([{ kind: 'process', content: '想' }])
  })

  test('reconcileTrailingText 多 text 段只改尾段（不动前序 text 与 process）', () => {
    const segments: TurnSegment[] = [
      { kind: 'process', content: 'p1' },
      { kind: 'text', content: 'A' },
      { kind: 'process', content: 'p2' },
      { kind: 'text', content: 'B' },
    ]
    expect(reconcileTrailingText(segments, 'B2')).toBe(true)
    expect(segments).toEqual([
      { kind: 'process', content: 'p1' },
      { kind: 'text', content: 'A' },
      { kind: 'process', content: 'p2' },
      { kind: 'text', content: 'B2' },
    ])
  })

  test('lastTextOf 无 text 块返回空串（非 undefined）', () => {
    expect(lastTextOf([{ type: 'reasoning', text: 'r' }, { type: 'tool-call', id: 'c' }])).toBe('')
    expect(lastTextOf([])).toBe('')
    expect(lastTextOf([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }])).toBe('b')
  })

  test('lastTextOf 多 text 块只取最后块，不与前序块串接', () => {
    expect(lastTextOf([{ type: 'text', text: '前序' }, { type: 'reasoning', text: 'r' }, { type: 'text', text: '末尾' }])).toBe('末尾')
    expect(lastTextOf([{ type: 'text', text: '前序' }, { type: 'text', text: '末尾' }])).toBe('末尾')
  })
})

describe('Outbound.handleAgentError（turn 外错误）', () => {
  test('无进行中 turn：notice 错误摘要并释放 inflight + 删除表情', async () => {
    const { calls, reply } = recorder()
    const rt = fakeRuntime(reply)
    const ack = vi.fn()
    rt.inflight = { ack }
    const outbound = new Outbound(new Map([['s1', rt]]), () => undefined)
    outbound.handleAgentError('s1', 'provider unavailable')
    await drain(rt)
    expect(calls).toEqual([{ op: 'notice', arg: '出错了：provider unavailable' }])
    expect(ack).toHaveBeenCalledOnce()
    expect(rt.inflight).toBeUndefined()
  })

  test('有进行中 turn：跳过（由 turn/end 报告，避免双发）', async () => {
    const { calls, reply } = recorder()
    const rt = fakeRuntime(reply)
    const outbound = new Outbound(new Map([['s1', rt]]), () => undefined)
    outbound.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 1 } })
    outbound.handleAgentError('s1', 'boom')
    await drain(rt)
    expect(calls).toEqual([])
  })

  test('非本插件 session 的 agent/error 被忽略', async () => {
    const { calls, reply } = recorder()
    const rt = fakeRuntime(reply)
    const outbound = new Outbound(new Map([['s1', rt]]), () => undefined)
    outbound.handleAgentError('other-session', 'boom')
    await drain(rt)
    expect(calls).toEqual([])
  })

  test('notice 文本同样截断到 maxErrorDetailChars', async () => {
    const { calls, reply } = recorder()
    const rt = fakeRuntime(reply)
    const outbound = new Outbound(new Map([['s1', rt]]), () => undefined, 5)
    outbound.handleAgentError('s1', 'x'.repeat(20))
    await drain(rt)
    expect(calls).toEqual([{ op: 'notice', arg: `出错了：${'x'.repeat(5)}…` }])
  })

  test('agent/error（turn 外）释放 inflight 后同样触发 onTurnIdle', async () => {
    const { reply } = recorder()
    const rt = fakeRuntime(reply)
    rt.inflight = { ack: undefined }
    const idle = vi.fn()
    const outbound = new Outbound(new Map([['s1', rt]]), () => undefined, 500, idle)
    outbound.handleAgentError('s1', 'boom')
    await drain(rt)
    expect(idle).toHaveBeenCalledOnce()
  })
})

describe('对账 replace-or-append', () => {
  test('本 step 一帧未到（start 帧丢）：append 新 text 段补回权威全文', async () => {
    const { calls, reply } = recorder()
    const rt = fakeRuntime(reply)
    const events: { event: string; [k: string]: unknown }[] = []
    const outbound = new Outbound(new Map([['s1', rt]]), () => undefined, 500, undefined, (e) => { events.push(e) })
    outbound.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 1 } })
    // start 帧丢失、chunk 全丢：直接来持久结算事件
    outbound.handleSessionEvent('s1', { type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: '完整答复' }] } } })
    await drain(rt)
    expect(calls).toEqual([{ op: 'beginTurn' }, { op: 'update', arg: 'text:完整答复' }])
    expect(events).toContainEqual(expect.objectContaining({ event: 'reconcile', result: 'appended', authoritativeLen: 4 }))
  })

  test('防护未命中且权威文本为空：跳过（skipped-empty），不产生 update', async () => {
    const { calls, reply } = recorder()
    const rt = fakeRuntime(reply)
    const outbound = new Outbound(new Map([['s1', rt]]), () => undefined)
    outbound.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 1 } })
    outbound.handleSessionEvent('s1', { type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'tool_call', id: 'c', name: 'n' }] } } })
    await drain(rt)
    expect(calls).toEqual([])
  })

  test('多 text 块消息：权威文本为全部 text 块拼接（textOf），不丢前块', async () => {
    const { calls, reply } = recorder()
    const rt = fakeRuntime(reply)
    const outbound = new Outbound(new Map([['s1', rt]]), () => undefined)
    outbound.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 1 } })
    outbound.handleAssistantFrame('s1', startFrame(1, 1))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'text-delta', index: 0, text: 'A' }))   // B 的帧丢了
    outbound.handleSessionEvent('s1', { type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'A' }, { type: 'tool_call', id: 'c', name: 'n' }, { type: 'text', text: 'B' }] } } })
    await drain(rt)
    // 对账把尾 text 段从 'A' 替换为拼接全文 'AB'
    expect(calls[calls.length - 1]).toEqual({ op: 'update', arg: 'text:AB' })
  })

  test('frame-stats：turn/end 输出帧统计（含基线缺失丢弃计数）', async () => {
    const { reply } = recorder()
    const rt = fakeRuntime(reply)
    const events: { event: string; [k: string]: unknown }[] = []
    const outbound = new Outbound(new Map([['s1', rt]]), () => undefined, 500, undefined, (e) => { events.push(e) })
    outbound.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 1 } })
    outbound.handleAssistantFrame('s1', startFrame(1, 1))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'text-delta', index: 0, text: '你好' }))
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'reasoning-delta', index: 1, text: '想' }))
    // 无基线丢弃：把 attemptStep 清掉模拟 start 帧丢失后的 chunk（直接改 turn 状态模拟第二步丢 start）
    rt.turn!.attemptStep = undefined
    outbound.handleAssistantFrame('s1', chunkFrame({ type: 'text-delta', index: 0, text: '丢' }))
    outbound.handleSessionEvent('s1', { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    await drain(rt)
    expect(events).toContainEqual(expect.objectContaining({
      event: 'frame-stats', turn: 1, starts: 1, textDeltas: 1, reasoningDeltas: 1, droppedNoBaseline: 1, lastTextStep: 1,
    }))
  })
})
