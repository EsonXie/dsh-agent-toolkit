import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { ChannelTunables, TurnSegment } from '../channel.ts'
import type { FeishuApi } from './api.ts'
import { buildCardJson, buildSegmentJson, initialStreamState, type StreamState } from './cards.ts'
import type { ImageResolution, ImageResolverPort } from './images.ts'
import { FeishuReplyHandle, makeAck, withRetry } from './reply.ts'

const TUNABLES = { cardUpdateThrottleMs: 500, cardMaxBytes: 26_000, processMaxBytes: 8000, cardPrintStep: 5, processingReactionEmoji: 'OneSecond', imageUpload: true }

/** 飞书业务错误（模拟 lark SDK 的 axios error 形状）。 */
const bizError = (code: number): Error => Object.assign(new Error(`biz ${code}`), { response: { data: { code } } })

interface Call { op: string; args: unknown[] }

function fakeApi() {
  const calls: Call[] = []
  let cardSeq = 0
  const api: FeishuApi = {
    createCard: async () => { calls.push({ op: 'createCard', args: [] }); return `card_${++cardSeq}` },
    sendCardMessage: async (...args) => { calls.push({ op: 'sendCardMessage', args }) },
    updateCardElement: async (...args) => { calls.push({ op: 'updateCardElement', args }) },
    insertElement: async (...args) => { calls.push({ op: 'insertElement', args }) },
    setCardStreaming: async (...args) => { calls.push({ op: 'setCardStreaming', args }) },
    replaceCard: async (...args) => { calls.push({ op: 'replaceCard', args }) },
    sendText: async (...args) => { calls.push({ op: 'sendText', args }) },
    addReaction: async (...args) => { calls.push({ op: 'addReaction', args }); return 'reaction_1' },
    removeReaction: async (...args) => { calls.push({ op: 'removeReaction', args }) },
    downloadImage: async (...args) => { calls.push({ op: 'downloadImage', args }); return { data: new Uint8Array(), mediaType: 'image/png' } },
    getBotOpenId: async () => 'ou_bot_self',
    uploadFile: vi.fn(async (name: string) => { calls.push({ op: 'uploadFile', args: [name] }); return 'file_v3_xxx' }),
    uploadImage: async (...args) => { calls.push({ op: 'uploadImage', args }); return 'img_v3_fake' },
    sendFile: vi.fn(async (...args) => { calls.push({ op: 'sendFile', args }) }),
  }
  return { api, calls }
}

function make(api: FeishuApi, tunables: ChannelTunables = TUNABLES) {
  const logs: string[] = []
  const reply = new FeishuReplyHandle(api, 'oc_1', undefined, tunables, (m) => { logs.push(m) })
  return { reply, logs }
}

// 推一次节流 flush（本文件既有用法，抽名便于图片用例阅读）
const flushReply = async (): Promise<void> => { await vi.advanceTimersByTimeAsync(500) }

// 最后一次卡片段内容：首刷走 insertElement（整段插入），尾段增长走 updateCardElement
function lastCardContent(calls: Call[]): string {
  for (let i = calls.length - 1; i >= 0; i--) {
    const c = calls[i]!
    if (c.op === 'updateCardElement') return String(c.args[2])
    if (c.op === 'insertElement') return String((JSON.parse(String(c.args[1])) as { content: string }).content)
  }
  return ''
}

// 构造带 resolver 的 reply（TUNABLES 复用文件顶部常量）
function makeReplyWithResolver(resolver?: ImageResolverPort): { reply: FeishuReplyHandle; calls: Call[] } {
  const { api, calls } = fakeApi()
  const reply = new FeishuReplyHandle(api, 'oc_1', undefined, TUNABLES, () => undefined, undefined, resolver)
  return { reply, calls }
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('FeishuReplyHandle', () => {
  test('首次 update 建卡并发卡；节流窗口内多次 update 只同步最新内容', async () => {
    const { api, calls } = fakeApi()
    const { reply } = make(api)
    await reply.update([{ kind: 'text', content: '你好' }])
    await reply.update([{ kind: 'text', content: '你好，世界' }])
    await vi.advanceTimersByTimeAsync(500)
    expect(calls.map((c) => c.op)).toEqual(['createCard', 'sendCardMessage', 'insertElement'])
    await reply.update([{ kind: 'text', content: '你好，世界！' }])
    await vi.advanceTimersByTimeAsync(500)
    const updates = calls.filter((c) => c.op === 'updateCardElement')
    expect(updates).toHaveLength(1)
    expect(updates[0].args[0]).toBe('card_1')         // 真实 cardId 未被 PENDING 快照覆盖（flush fold 须在 exec 前）
    expect(updates[0].args[1]).toBe('seg_1')          // elementId
    expect(updates[0].args[2]).toBe('你好，世界！')
    expect(updates[0].args[3]).toBe(2)                // sequence（insert 占 1 后接续）
  })

  test('过程区增量更新路由到 process 元素', async () => {
    const { api, calls } = fakeApi()
    const { reply } = make(api)
    await reply.update([{ kind: 'process', content: '想一下' }])
    await vi.advanceTimersByTimeAsync(500)
    expect(calls.map((c) => c.op)).toEqual(['createCard', 'sendCardMessage', 'insertElement'])
    await reply.update([{ kind: 'process', content: '想一下再想想' }])
    await vi.advanceTimersByTimeAsync(500)
    const updates = calls.filter((c) => c.op === 'updateCardElement')
    expect(updates).toHaveLength(1)
    expect(updates[0].args[1]).toBe('seg_1')
    expect(updates[0].args[2]).toBe('想一下再想想')
  })

  test('段切换：text 后插入 process 折叠面板', async () => {
    const { api, calls } = fakeApi()
    const { reply } = make(api)
    await reply.update([{ kind: 'text', content: '正文' }])
    await vi.advanceTimersByTimeAsync(500)
    await reply.update([{ kind: 'text', content: '正文' }, { kind: 'process', content: '想一想' }])
    await vi.advanceTimersByTimeAsync(500)
    const inserts = calls.filter((c) => c.op === 'insertElement')
    expect(inserts).toHaveLength(2)
    const panel = JSON.parse(String(inserts[1].args[1])) as { tag: string; elements: { content: string }[] }
    expect(panel.tag).toBe('collapsible_panel')
    expect(panel.elements[0].content).toBe('想一想')
  })

  test('带 title 的 tools 段：insert 面板标题保留，breakCard 重放同样保留', async () => {
    const { api, calls } = fakeApi()
    const { reply } = make(api)
    await reply.update([{ kind: 'tools', content: '🔧 **shell** — {}\n\n', title: '步骤 1 · 工具调用' }])
    await vi.advanceTimersByTimeAsync(500)
    const insert = calls.find((c) => c.op === 'insertElement')!
    const panel = JSON.parse(String(insert.args[1])) as { header: { title: { content: string } } }
    expect(panel.header.title.content).toBe('步骤 1 · 工具调用')
    // 重放路径：整卡重建同样取段 title（不回落默认标题）
    await reply.breakCard()
    const replace = calls.find((c) => c.op === 'replaceCard')!
    const replayed = JSON.parse(String(replace.args[1])) as {
      body: { elements: { tag: string; header?: { title: { content: string } } }[] }
    }
    expect(replayed.body.elements[0]!.header!.title.content).toBe('步骤 1 · 工具调用')
  })

  test('finalize：冲刷尾部 → 关流式 → 状态行定格 → 全量重放', async () => {
    const { api, calls } = fakeApi()
    const { reply } = make(api)
    await reply.update([{ kind: 'text', content: '结论' }])
    await reply.finalize('done')
    const ops = calls.map((c) => c.op)
    expect(ops.slice(0, 2)).toEqual(['createCard', 'sendCardMessage'])
    expect(ops).toContain('setCardStreaming')
    expect(ops[ops.length - 1]).toBe('replaceCard')
    // 正确顺序：状态行定格更新在前（流式还开着），关流式 + summary 定格在后，最后全量重放
    const statusUpdate = calls.find((c) => c.op === 'updateCardElement' && c.args[1] === 'status')
    expect(statusUpdate).toBeDefined()
    expect(statusUpdate!.args[2]).toBe('✅ 输出完成')
    const close = calls.find((c) => c.op === 'setCardStreaming' && c.args[1] === false)
    expect(close).toBeDefined()
    expect(close!.args[3]).toBe('✅ 输出完成')   // summary 透传
    const replace = calls[calls.length - 1]!
    const card = JSON.parse(String(replace.args[1])) as { config: { streaming_mode: boolean }; body: { elements: { content?: string }[] } }
    expect(card.config.streaming_mode).toBe(false)
    expect(card.body.elements[0]!.content).toBe('结论')
    expect(card.body.elements.at(-1)!.content).toBe('✅ 输出完成')
  })

  test('建卡失败：重试耗尽只记日志不抛出，finalize 补建仍失败则降级文本', async () => {
    const { api, calls } = fakeApi()
    api.createCard = async () => { calls.push({ op: 'createCard', args: [] }); throw new Error('rate limited') }
    const { reply, logs } = make(api)
    await reply.update([{ kind: 'text', content: '内容' }])
    await vi.advanceTimersByTimeAsync(500)
    await vi.advanceTimersByTimeAsync(5000)   // 退避窗口（300+600ms + 余量）
    const fin = reply.finalize('error', '出错了')
    await vi.advanceTimersByTimeAsync(5000)   // finalize 的补建重试退避
    await fin
    expect(calls.filter((c) => c.op === 'createCard').length).toBe(6)   // 首次 flush 3 次 + finalize 补建 3 次
    expect(logs.length).toBeGreaterThan(0)
    // 失败后降级文本（无卡片 + detail）
    expect(calls.some((c) => c.op === 'sendText' && String(c.args[1]).includes('出错了'))).toBe(true)
  })

  test('建卡瞬时失败：下一次 flush 重新建卡并完整插入内容（不丢失、不对 null 卡号发 update）', async () => {
    const { api, calls } = fakeApi()
    let failing = true
    api.createCard = async () => {
      calls.push({ op: 'createCard', args: [] })
      if (failing) throw new Error('rate limited')
      return 'card_recreated'
    }
    const { reply } = make(api)
    await reply.update([{ kind: 'text', content: '你好' }])
    await vi.advanceTimersByTimeAsync(500)
    await vi.advanceTimersByTimeAsync(5000)   // 退避窗口，失败定局
    failing = false
    await reply.update([{ kind: 'text', content: '你好呀' }])
    await vi.advanceTimersByTimeAsync(500)
    // 恢复路径必须是重建（create → send → insert 全量内容），而不是对 null 卡号发 update
    expect(calls.filter((c) => c.op === 'updateCardElement')).toHaveLength(0)
    const tail3 = calls.slice(-3).map((c) => c.op)
    expect(tail3).toEqual(['createCard', 'sendCardMessage', 'insertElement'])
    const insert = calls[calls.length - 1]
    expect(String(insert.args[1])).toContain('你好呀')
    expect(insert.args[0]).toBe('card_recreated')
  })

  test('无卡片输出的 error finalize 降级为文本通知', async () => {
    const { api, calls } = fakeApi()
    const { reply } = make(api)
    await reply.finalize('error', '模型服务不可用')
    expect(calls.some((c) => c.op === 'sendText' && String(c.args[1]).includes('模型服务不可用'))).toBe(true)
  })

  test('notice 走普通文本', async () => {
    const { api, calls } = fakeApi()
    const { reply } = make(api)
    await reply.notice('上一条还在处理中')
    expect(calls).toEqual([{ op: 'sendText', args: ['oc_1', '上一条还在处理中', undefined] }])
  })
})

describe('makeAck', () => {
  test('加表情返回删除 disposer；删除失败静默', async () => {
    const { api, calls } = fakeApi()
    const ack = await makeAck(api, 'om_1', 'OneSecond')()
    expect(calls).toEqual([{ op: 'addReaction', args: ['om_1', 'OneSecond'] }])
    await ack?.()
    await vi.advanceTimersByTimeAsync(0)
    expect(calls[1]).toEqual({ op: 'removeReaction', args: ['om_1', 'reaction_1'] })
  })

  test('加表情失败返回 undefined', async () => {
    const { api } = fakeApi()
    api.addReaction = async () => { throw new Error('forbidden') }
    expect(await makeAck(api, 'om_1', 'OneSecond')()).toBeUndefined()
  })
})

describe('withRetry', () => {
  test('成功后立即返回；耗尽后抛最后错误', async () => {
    let n = 0
    const first = withRetry(async () => (++n === 2 ? 'ok' : Promise.reject<string>(new Error('x'))), 3, 1)
    await vi.advanceTimersByTimeAsync(10)   // 假定时器下推进 withRetry 退避（baseDelayMs=1）
    expect(await first).toBe('ok')
    const second = expect(withRetry(async () => { throw new Error('boom') }, 3, 1)).rejects.toThrow('boom')
    await vi.advanceTimersByTimeAsync(100)   // 推进第 1、2 次退避，第 3 次尝试抛错
    await second
  })
})

describe('确认式出站与失败治理', () => {
  test('insert 遇 300301（元素重复）= 服务端已执行，视为成功', async () => {
    const { api, calls } = fakeApi()
    let once = true
    api.insertElement = async (...args) => {
      calls.push({ op: 'insertElement', args })
      if (once) { once = false; throw bizError(300301) }
    }
    const { reply } = make(api)
    await reply.update([{ kind: 'text', content: '你好' }])
    await vi.advanceTimersByTimeAsync(500)
    // 简化：直接再 update 一个增长触发 update 即可；核心断言：insert 只调一次且后续 update 正常
    await reply.update([{ kind: 'text', content: '你好呀' }])
    await vi.advanceTimersByTimeAsync(500)
    expect(calls.filter((c) => c.op === 'insertElement')).toHaveLength(1)   // 300301 未触发重插
    expect(calls.some((c) => c.op === 'updateCardElement')).toBe(true)
  })

  test('update 遇 200850（流式超时关闭）：重激活后重放，内容完整', async () => {
    const { api, calls } = fakeApi()
    let once = true
    api.updateCardElement = async (...args) => {
      calls.push({ op: 'updateCardElement', args })
      if (once) { once = false; throw bizError(200850) }
    }
    const { reply } = make(api)
    await reply.update([{ kind: 'text', content: '你好' }])
    await vi.advanceTimersByTimeAsync(500)
    await reply.update([{ kind: 'text', content: '你好，世界' }])
    await vi.advanceTimersByTimeAsync(500)
    const reactivate = calls.find((c) => c.op === 'setCardStreaming' && c.args[1] === true)
    expect(reactivate).toBeDefined()                        // 重激活发生
    const updates = calls.filter((c) => c.op === 'updateCardElement')
    expect(updates[updates.length - 1].args[2]).toBe('你好，世界')   // 重放后内容完整
    expect(updates[updates.length - 1].args[3]).toBeGreaterThan(updates[0].args[3] as number)  // sequence 递增
  })

  test('批内 insert 200850 重激活重放后 trailing noop 不回归已确认 seq：下一 flush 更新序号严格大于重放序号', async () => {
    const { api, calls } = fakeApi()
    let n = 0
    api.insertElement = async (...args) => {
      calls.push({ op: 'insertElement', args })
      if (++n === 2) throw bizError(200850)   // flush2 的 insert 首试命中 200850（flush1 正常）
    }
    const { reply } = make(api)
    await reply.update([{ kind: 'text', content: '你好' }])
    await vi.advanceTimersByTimeAsync(500)                            // flush1：建卡 + insert seg_1@1
    await reply.update([{ kind: 'text', content: '你好' }, { kind: 'text', content: '再见' }])
    await vi.advanceTimersByTimeAsync(500)                            // flush2：insert seg_2 200850 → 重激活 → seq+1 重放
    const inserts = calls.filter((c) => c.op === 'insertElement')
    expect(inserts).toHaveLength(3)                                   // flush1 + flush2 首试 + 重放
    const replaySeq = inserts[2].args[3] as number                    // 重放成功那次的序号
    expect(calls.some((c) => c.op === 'setCardStreaming' && c.args[1] === true)).toBe(true)
    await reply.update([{ kind: 'text', content: '你好' }, { kind: 'text', content: '再见啦' }])
    await vi.advanceTimersByTimeAsync(500)                            // flush3：seg_2 增长 → update
    const updates = calls.filter((c) => c.op === 'updateCardElement')
    expect(updates).toHaveLength(1)
    expect(updates[0].args[3] as number).toBeGreaterThan(replaySeq)   // 不回归：更新序号严格大于重放序号
  })

  test('update 遇 200860（超 30KB）：废弃旧卡拆新卡续写，内容零丢失零重复', async () => {
    const { api, calls } = fakeApi()
    api.updateCardElement = async (...args) => { calls.push({ op: 'updateCardElement', args }); throw bizError(200860) }
    const { reply } = make(api)
    await reply.update([{ kind: 'text', content: '前半' }])
    await vi.advanceTimersByTimeAsync(500)
    await reply.update([{ kind: 'text', content: '前半后半' }])
    await vi.advanceTimersByTimeAsync(500)
    await vi.advanceTimersByTimeAsync(5000)
    // 旧卡尝试关流；新卡从「后半」（确认点之后）续写，不重演「前半」
    const inserts = calls.filter((c) => c.op === 'insertElement')
    const newCardInsert = inserts[inserts.length - 1]
    expect(String(newCardInsert.args[1])).toContain('后半')
    expect(String(newCardInsert.args[1])).not.toContain('前半')
    expect(calls.some((c) => c.op === 'createCard')).toBe(true)
    expect(calls.filter((c) => c.op === 'createCard').length).toBe(2)
  })

  test('续卡 process 遇到 200860：只从本卡已确认末尾续写，不回卷段首', async () => {
    const { api, calls } = fakeApi()
    api.updateCardElement = async (...args) => { calls.push({ op: 'updateCardElement', args }); if (args[1] !== 'status') throw bizError(200860) }
    const { reply } = make(api, { ...TUNABLES, processMaxBytes: 40 })
    await reply.update([{ kind: 'process', content: 'x'.repeat(50) }])
    await flushReply()
    await reply.update([{ kind: 'process', content: 'x'.repeat(60) }])
    await flushReply()
    const inserts = calls.filter((c) => c.op === 'insertElement')
    const panel = JSON.parse(String(inserts[inserts.length - 1]!.args[1]))
    expect(panel.elements[0].content).toBe('x'.repeat(10))
  })

  test('续卡 process 持续网络失败：abandon 只重演本卡片段，不整段重播', async () => {
    const { api, calls } = fakeApi()
    api.updateCardElement = async (...args) => { calls.push({ op: 'updateCardElement', args }); if (args[1] !== 'status') throw new Error('down') }
    const { reply } = make(api, { ...TUNABLES, processMaxBytes: 40 })
    await reply.update([{ kind: 'process', content: 'x'.repeat(50) }])
    await flushReply()
    await reply.update([{ kind: 'process', content: 'x'.repeat(60) }])
    await flushReply()
    const inserts = calls.filter((c) => c.op === 'insertElement')
    const panel = JSON.parse(String(inserts[inserts.length - 1]!.args[1]))
    expect(panel.elements[0].content).toBe('x'.repeat(20))
  })

  test('未知网络错误：sequence+2 重放一次成功；持续失败则废弃重演尾段并 notice', async () => {
    const { api, calls } = fakeApi()
    let fail = 1
    api.updateCardElement = async (...args) => {
      calls.push({ op: 'updateCardElement', args })
      if (fail-- > 0) throw new Error('socket hangup')
    }
    const { reply } = make(api)
    await reply.update([{ kind: 'text', content: '你好' }])
    await vi.advanceTimersByTimeAsync(500)
    await reply.update([{ kind: 'text', content: '你好，世界' }])
    await vi.advanceTimersByTimeAsync(500)
    const updates = calls.filter((c) => c.op === 'updateCardElement')
    expect(updates).toHaveLength(2)                                   // 首次失败 + 重放成功
    expect(updates[1].args[3]).toBe((updates[0].args[3] as number) + 2)  // seq+2
    expect(updates[1].args[2]).toBe('你好，世界')

    // 持续失败分支
    const { api: api2, calls: calls2 } = fakeApi()
    api2.updateCardElement = async (...args) => { calls2.push({ op: 'updateCardElement', args }); throw new Error('down') }
    const { reply: reply2 } = make(api2)
    await reply2.update([{ kind: 'text', content: '前半' }])
    await vi.advanceTimersByTimeAsync(500)
    await reply2.update([{ kind: 'text', content: '前半后半' }])
    await vi.advanceTimersByTimeAsync(500)
    const inserts2 = calls2.filter((c) => c.op === 'insertElement')
    // 废弃时重演尾段：新卡 insert 含完整段（从 base 重插）
    expect(String(inserts2[inserts2.length - 1].args[1])).toContain('前半后半')
    expect(calls2.some((c) => c.op === 'sendText' && String(c.args[1]).includes('卡片输出异常'))).toBe(true)
  })

  test('建卡链路失败保持现状语义：不重放不废弃，下次 flush 重试', async () => {
    const { api, calls } = fakeApi()
    let failing = true
    api.createCard = async () => {
      calls.push({ op: 'createCard', args: [] })
      if (failing) throw new Error('rate limited')
      return 'card_back'
    }
    const { reply } = make(api)
    await reply.update([{ kind: 'text', content: '你好' }])
    await vi.advanceTimersByTimeAsync(500)
    await vi.advanceTimersByTimeAsync(5000)
    failing = false
    await reply.update([{ kind: 'text', content: '你好呀' }])
    await vi.advanceTimersByTimeAsync(500)
    const tail3 = calls.slice(-3).map((c) => c.op)
    expect(tail3).toEqual(['createCard', 'sendCardMessage', 'insertElement'])
    expect(String(calls[calls.length - 1].args[1])).toContain('你好呀')
  })

  /** 单次 flush 产出 insert + 定格(update status) + 关流(settings) + 续卡(create) 多 op 批：
   *  卡预算只够 4 字符/卡，7 字符内容恰好拆两张（首卡 4 字符后 closeCard，续卡 3 字符收尾）。 */
  function overflowBatchTunables(): ChannelTunables {
    const CARD_BASE = Buffer.byteLength(buildCardJson(5))
    const OVERHEAD = Buffer.byteLength(buildSegmentJson('text', 'seg_1', ''), 'utf8')
    return { ...TUNABLES, cardMaxBytes: CARD_BASE + OVERHEAD + 4 }
  }

  test('批内重放推高已确认 seq（200850 重激活）：后续定格/关流 op 序号抬升，不碰撞不回归', async () => {
    const { api, calls } = fakeApi()
    let once = true
    api.insertElement = async (...args) => {
      calls.push({ op: 'insertElement', args })
      if (once) { once = false; throw bizError(200850) }
    }
    const { reply } = make(api, overflowBatchTunables())
    await reply.update([{ kind: 'text', content: 'x'.repeat(7) }])
    await vi.advanceTimersByTimeAsync(500)
    const inserts = calls.filter((c) => c.op === 'insertElement')
    expect(inserts).toHaveLength(3)                                  // 首卡失败 + 重激活后重放 + 续卡
    const replaySeq = inserts[1].args[3] as number
    expect(replaySeq).toBeGreaterThan(inserts[0].args[3] as number)  // 重激活占一位后以 seq+1 重放
    expect(calls.some((c) => c.op === 'setCardStreaming' && c.args[1] === true)).toBe(true)
    const updates = calls.filter((c) => c.op === 'updateCardElement')
    expect(updates).toHaveLength(1)                                  // 首卡状态行定格
    expect(updates[0].args[3]).toBeGreaterThan(replaySeq)            // 定格 update > 已确认 seq（避让碰撞）
    const closes = calls.filter((c) => c.op === 'setCardStreaming' && c.args[1] === false)
    expect(closes).toHaveLength(1)                                   // 首卡关流
    expect(closes[0].args[2]).toBeGreaterThan(updates[0].args[3] as number)  // 关流继续递增
    expect(inserts[2].args[3]).toBe(1)                               // 续卡从新卡 seq 0 起排
  })

  test('批内未知错误重放（seq+2）：后续定格/关流 op 序号抬升到已确认 seq+1，不回归不碰撞', async () => {
    const { api, calls } = fakeApi()
    let once = true
    api.insertElement = async (...args) => {
      calls.push({ op: 'insertElement', args })
      if (once) { once = false; throw new Error('socket hangup') }
    }
    const { reply } = make(api, overflowBatchTunables())
    await reply.update([{ kind: 'text', content: 'x'.repeat(7) }])
    await vi.advanceTimersByTimeAsync(500)
    const inserts = calls.filter((c) => c.op === 'insertElement')
    expect(inserts).toHaveLength(3)
    const replaySeq = inserts[1].args[3] as number
    expect(replaySeq).toBeGreaterThan(inserts[0].args[3] as number)  // seq+2 重放
    const updates = calls.filter((c) => c.op === 'updateCardElement')
    expect(updates).toHaveLength(1)
    expect(updates[0].args[3]).toBeGreaterThan(replaySeq)
    const closes = calls.filter((c) => c.op === 'setCardStreaming' && c.args[1] === false)
    expect(closes).toHaveLength(1)
    expect(closes[0].args[2]).toBeGreaterThan(updates[0].args[3] as number)
    expect(inserts[2].args[3]).toBe(1)
  })

  test('同次规划内建卡即拆卡：replace 占位解析为关流 settings 捕获的真实 cardId', async () => {
    const { api, calls } = fakeApi()
    const { reply } = make(api, overflowBatchTunables())
    await reply.update([{ kind: 'text', content: 'x'.repeat(7) }])
    await vi.advanceTimersByTimeAsync(500)
    const replaces = calls.filter((c) => c.op === 'replaceCard')
    expect(replaces).toHaveLength(1)
    expect(replaces[0].args[0]).toBe('card_1')   // 折叠后的真实 id，非 PENDING 占位
    const card = JSON.parse(String(replaces[0].args[1])) as { body: { elements: { content?: string; element_id?: string }[] } }
    expect(card.body.elements[0]!.content).toBe('xxxx')   // 本卡已提交 piece 全量重放
    expect(card.body.elements.at(-1)!.content).toBe('📦 内容较长，已接续到下一张卡片')
    expect(replaces[0].args[2]).toBe(4)   // 关流 settings 后一位的 sequence
    // 拆卡批内后续 op 照常执行：续卡建卡并承接剩余
    const inserts = calls.filter((c) => c.op === 'insertElement')
    expect(inserts).toHaveLength(2)
    expect(inserts[1].args[0]).toBe('card_2')
    expect(JSON.parse(String(inserts[1].args[1])).content).toBe('xxx')
  })

  test('定格批前序 op 重放推高已确认 seq 后：replace 抬升到已确认 seq+1 发出（不被平台静默丢弃）', async () => {
    const { api, calls } = fakeApi()
    let once = true
    api.updateCardElement = async (...args) => {
      calls.push({ op: 'updateCardElement', args })
      // 只让定格批的状态行 update 首试失败（未知错误 → seq+2 重放推高已确认 seq）
      if (once && args[1] === 'status') { once = false; throw new Error('socket hangup') }
    }
    const { reply } = make(api)
    await reply.update([{ kind: 'text', content: '结论' }])
    await vi.advanceTimersByTimeAsync(500)      // flush：建卡 + insert seg_1@1
    await reply.finalize('done')                // 定格批：status update@2 失败 → 重放@4；settings@3 抬升@5；replace 规划@4 须抬升到 6
    const updates = calls.filter((c) => c.op === 'updateCardElement')
    expect(updates).toHaveLength(2)             // 首试失败 + 重放成功
    const settings = calls.find((c) => c.op === 'setCardStreaming' && c.args[1] === false)!
    const replace = calls.filter((c) => c.op === 'replaceCard').at(-1)!
    expect(replace.args[2] as number).toBeGreaterThan(settings.args[2] as number)   // 严格大于关流序号
    expect(replace.args[2]).toBe((updates[1].args[3] as number) + 2)                // 抬升到已确认 seq+1 之后
  })

  test('replace 失败：记日志、照常 commit、批内后续 op 继续，并发「重放失败」notice 告知用户', async () => {
    const { api, calls } = fakeApi()
    api.replaceCard = async (...args) => { calls.push({ op: 'replaceCard', args }); throw new Error('network down') }
    const { reply, logs } = make(api, overflowBatchTunables())
    await reply.update([{ kind: 'text', content: 'x'.repeat(7) }])
    await vi.advanceTimersByTimeAsync(500)    // flush：replace 首试失败，排 300ms 重试
    await vi.advanceTimersByTimeAsync(1000)   // 重试再败 → 记日志 + notice + commit + 批内续卡继续
    expect(logs.some((m) => m.includes('全量重放失败'))).toBe(true)
    const replaces = calls.filter((c) => c.op === 'replaceCard')
    expect(replaces.length).toBeGreaterThan(0)
    expect(replaces[0].args[0]).toBe('card_1')   // 重放仍解析到真实卡号
    // 失败不再静默吞掉：用户拿到「重放失败、内容可能缺失」的文本提示（非废弃 notice，不触发废弃）
    expect(calls.some((c) => c.op === 'sendText' && String(c.args[1]).includes('重放失败'))).toBe(true)
    expect(calls.some((c) => c.op === 'sendText' && String(c.args[1]).includes('卡片输出异常'))).toBe(false)
    // 批内后续 op 照常 commit（续卡建卡并承接剩余）
    expect(calls.filter((c) => c.op === 'createCard').length).toBe(2)
    const inserts = calls.filter((c) => c.op === 'insertElement')
    expect(inserts[inserts.length - 1].args[0]).toBe('card_2')
    expect(JSON.parse(String(inserts[inserts.length - 1].args[1])).content).toBe('xxx')
  })

  test('abandon 重置 closedCardId：废弃后重规划 replace 命中新批次关流卡，绝不落入废弃前旧卡', async () => {
    const { api, calls } = fakeApi()
    let failGrowth = false
    api.updateCardElement = async (...args) => {
      calls.push({ op: 'updateCardElement', args })
      // 只让尾段内容增长更新（非 status）失败：状态行定格/重规划批次的 status 更新须放行
      if (failGrowth && args[1] !== 'status') throw bizError(200860)
    }
    const { reply } = make(api, overflowBatchTunables())
    // Flush 1：建卡即拆卡 → card_1 经 settings 关流（closedCardId = card_1），card_2 承接 'xxx'
    await reply.update([{ kind: 'text', content: 'x'.repeat(7) }])
    await vi.advanceTimersByTimeAsync(500)
    expect(calls.filter((c) => c.op === 'replaceCard').at(-1)!.args[0]).toBe('card_1')
    // Flush 2：card_2 尾段增长 → update 200860 → 废弃 card_2（直接关流，不经 settings 捕获）→ 自动重规划拆卡
    failGrowth = true
    await reply.update([{ kind: 'text', content: 'x'.repeat(20) }])
    await vi.advanceTimersByTimeAsync(500)
    await vi.advanceTimersByTimeAsync(5000)
    // 废弃确实发生（notice 已发）
    expect(calls.some((c) => c.op === 'sendText' && String(c.args[1]).includes('卡片输出异常'))).toBe(true)
    // 废弃后重规划批次的 replace 必须命中新批次建卡的关流卡，绝不落入废弃前 card_1（或废弃卡 card_2）
    const replaces = calls.filter((c) => c.op === 'replaceCard')
    expect(replaces.length).toBeGreaterThan(1)
    for (const c of replaces.slice(1)) {
      expect(c.args[0]).not.toBe('card_1')
      expect(c.args[0]).not.toBe('card_2')
      expect(c.args[0]).toMatch(/^card_[3-9]\d*$/)
    }
  })
})

test('sendFile：上传后经 chatId 发文件消息，不走卡片串行链', async () => {
  const { api, calls } = fakeApi()
  const { reply } = make(api)
  await reply.sendFile!('report.md', new TextEncoder().encode('# 报告'))
  expect(calls.map((c) => c.op)).toEqual(['uploadFile', 'sendFile'])
  expect(calls[0].args[0]).toBe('report.md')
  expect(calls[1].args).toEqual(['oc_1', 'file_v3_xxx', undefined])
})

test('sendFile：上传失败向调用方传播（重试耗尽后抛最后一次错误）', async () => {
  const { api } = fakeApi()
  vi.mocked(api.uploadFile).mockRejectedValue(new Error('网络错误'))
  const { reply } = make(api)
  const pending = reply.sendFile!('a.md', new Uint8Array(1))
  const assertion = expect(pending).rejects.toThrow('网络错误')
  await vi.advanceTimersByTimeAsync(3000)
  await assertion
})

test('debug 事件：op/close/replace 落 sink；replace 失败非致命且有事件', async () => {
  const { api, calls } = fakeApi()
  const events: { event: string; [k: string]: unknown }[] = []
  const reply = new FeishuReplyHandle(api, 'oc_1', undefined, TUNABLES, () => undefined, (e) => { events.push(e) })
  await reply.update([{ kind: 'text', content: '你好' }])
  await vi.advanceTimersByTimeAsync(500)
  await reply.finalize('done')
  const kinds = events.map((e) => e.event)
  expect(kinds).toContain('op')
  expect(kinds).toContain('close')
  expect(kinds).toContain('replace')
  const close = events.find((e) => e.event === 'close')!
  expect(close.chatId).toBe('oc_1')
  expect(close.tailShownLen).toBe(2)
  expect(close.tailSegLen).toBe(2)
  const replace = events.find((e) => e.event === 'replace')!
  expect(replace.ok).toBe(true)
  expect(replace.elements).toBe(2)   // 1 段 + 状态行
  // 状态行 update op 事件带内容摘要而非全文（finalize 批的 update 是状态行定格）
  const statusOp = events.find((e) => e.event === 'op' && e.op === 'update' && e.elementId === 'status')!
  expect(statusOp.content).toEqual({ len: 6, head: '✅ 输出完成', tail: '' })
  void calls
})

test('debug 事件：replaceCard 失败记 replace failed + 日志 + notice，不触发废弃通知', async () => {
  const { api, calls } = fakeApi()
  const failing = { ...api, replaceCard: async () => { throw bizError(999999) } }
  const events: { event: string; [k: string]: unknown }[] = []
  const logs: string[] = []
  const reply = new FeishuReplyHandle(failing, 'oc_1', undefined, TUNABLES, (m) => { logs.push(m) }, (e) => { events.push(e) })
  await reply.update([{ kind: 'text', content: '结论' }])
  const fin = reply.finalize('done')
  await vi.advanceTimersByTimeAsync(1000)   // withRetry 的 300ms 退避
  await fin
  expect(events).toContainEqual(expect.objectContaining({ event: 'replace', ok: false, code: 999999 }))
  expect(logs.some((m) => m.includes('全量重放失败'))).toBe(true)
  const texts = calls.filter((c) => c.op === 'sendText').map((c) => String(c.args[1]))
  expect(texts.some((t) => t.includes('重放失败'))).toBe(true)          // 重放失败 notice
  expect(texts.some((t) => t.includes('卡片输出异常'))).toBe(false)     // 非废弃，无 ABANDON_NOTICE
})

describe('ReplyHandle.breakCard', () => {
  /** 装填内部流式状态：planSync 每次落定都把尾段提交到段内容末尾（含拆卡续写）且成功后 commit，
   *  「尾段只显示了一部分」态只在 flush 在飞（未 commit）或失败窗口存在——只能直接构造以覆盖 carry 回卷分支。 */
  function seedPartialTail(reply: FeishuReplyHandle, segments: readonly TurnSegment[], state: StreamState): void {
    const inner = reply as unknown as { segments: readonly TurnSegment[]; state: StreamState }
    inner.segments = segments
    inner.state = state
  }

  test('有活卡：关流 + 整卡重放（状态行定格「已暂停」），后续输出建新卡只含 break 之后的段', async () => {
    const { api, calls } = fakeApi()
    const { reply } = make(api)
    await reply.update([{ kind: 'text', content: '结论' }])
    await vi.advanceTimersByTimeAsync(500)
    await reply.breakCard()
    // 旧卡：关流（settings streaming:false）后整卡重放（中途定格状态行，不残留「输出中」）
    expect(calls.map((c) => c.op)).toEqual(['createCard', 'sendCardMessage', 'insertElement', 'setCardStreaming', 'replaceCard'])
    expect(calls[3].args).toEqual(['card_1', false, 2])   // insert 占 seq 1 → 关流 seq+1
    const replace = calls[4]
    expect(replace.args[0]).toBe('card_1')
    expect(replace.args[2]).toBe(3)                        // 关流后一位
    const replayed = JSON.parse(String(replace.args[1])) as {
      config: { streaming_mode: boolean; summary: { content: string } }
      body: { elements: { tag: string; content: string; element_id: string }[] }
    }
    expect(replayed.config.streaming_mode).toBe(false)
    expect(replayed.body.elements[0]).toMatchObject({ content: '结论', element_id: 'seg_1' })
    expect(replayed.body.elements.at(-1)).toMatchObject({ content: '⏸ 已暂停，后续输出见下方新卡片', element_id: 'status' })
    // 流完整性不变量：关流次数 === 整卡重放次数（breakCard 同步入列）
    expect(calls.filter((c) => c.op === 'replaceCard')).toHaveLength(
      calls.filter((c) => c.op === 'setCardStreaming' && c.args[1] === false).length,
    )
    // 后续输出：新卡只含 break 之后的增量，不重播旧段
    await reply.update([{ kind: 'text', content: '结论后续' }])
    await vi.advanceTimersByTimeAsync(500)
    const inserts = calls.filter((c) => c.op === 'insertElement')
    expect(inserts).toHaveLength(2)
    expect(inserts[1].args[0]).toBe('card_2')
    expect(JSON.parse(String(inserts[1].args[1])).content).toBe('后续')
    expect(calls.filter((c) => c.op === 'updateCardElement')).toEqual([])   // 全程无状态行/尾段 update
  })

  test('自定义状态行：定格卡重放使用传入文案', async () => {
    const { api, calls } = fakeApi()
    const { reply } = make(api)
    await reply.update([{ kind: 'text', content: '结论' }])
    await vi.advanceTimersByTimeAsync(500)
    await reply.breakCard('⏸ 等待回答，后续输出见下方新卡片')
    const replace = calls.find((c) => c.op === 'replaceCard')!
    const replayed = JSON.parse(String(replace.args[1])) as {
      body: { elements: { content: string; element_id: string }[] }
    }
    expect(replayed.body.elements.at(-1)).toMatchObject({
      content: '⏸ 等待回答，后续输出见下方新卡片', element_id: 'status',
    })
  })

  test('breakCard 后无新增量：update 不建空卡、不重播旧段', async () => {
    const { api, calls } = fakeApi()
    const { reply } = make(api)
    await reply.update([{ kind: 'text', content: '结论' }])
    await vi.advanceTimersByTimeAsync(500)
    await reply.breakCard()
    const settled = calls.map((c) => c.op)
    await reply.update([{ kind: 'text', content: '结论' }])   // 同段重发（settle 后首帧可能是原样）
    await vi.advanceTimersByTimeAsync(500)
    expect(calls.map((c) => c.op)).toEqual(settled)          // 零新 API 调用（不建空卡/不重播）
  })

  test('连续两次 breakCard（多个问答先后 settle）：不丢 carry，后续输出不重播已显示段', async () => {
    const { api, calls } = fakeApi()
    const { reply } = make(api)
    await reply.update([{ kind: 'text', content: '结论' }])
    await vi.advanceTimersByTimeAsync(500)
    await reply.breakCard()
    await reply.breakCard()   // 无活卡：空操作但须保留第一次的续写基准
    await reply.update([{ kind: 'text', content: '结论后续' }])
    await vi.advanceTimersByTimeAsync(500)
    const inserts = calls.filter((c) => c.op === 'insertElement')
    expect(inserts).toHaveLength(2)
    expect(JSON.parse(String(inserts[1].args[1])).content).toBe('后续')
  })

  test('无卡（turn 尚无产出）：空操作（零 API 调用），后续 update 正常建首卡', async () => {
    const { api, calls } = fakeApi()
    const { reply } = make(api)
    await reply.breakCard()
    expect(calls).toEqual([])
    await reply.update([{ kind: 'text', content: '首段' }])
    await vi.advanceTimersByTimeAsync(500)
    expect(calls.map((c) => c.op)).toEqual(['createCard', 'sendCardMessage', 'insertElement'])
    expect(JSON.parse(String(calls[2].args[1])).content).toBe('首段')
  })

  test('打字机尾段未打完：旧卡关流，尾段未显示部分在新卡续打（不丢字、不重播）', async () => {
    const { api, calls } = fakeApi()
    const { reply } = make(api)
    seedPartialTail(reply, [{ kind: 'text', content: '第一段第二段' }], {
      ...initialStreamState(),
      cardId: 'card_live', seq: 2, segCounter: 1,
      tail: { segIndex: 0, elementId: 'seg_1', base: 0, shownText: '第一段' },
      cardSegs: [{ segIndex: 0, elementId: 'seg_1', kind: 'text', base: 0, len: 3 }],
    })
    await reply.breakCard()
    expect(calls.map((c) => c.op)).toEqual(['setCardStreaming', 'replaceCard'])
    expect(calls[0].args).toEqual(['card_live', false, 3])
    expect(calls[1].args[0]).toBe('card_live')
    expect(calls[1].args[2]).toBe(4)
    const seeded = JSON.parse(String(calls[1].args[1])) as { body: { elements: { content: string }[] } }
    expect(seeded.body.elements[0]!.content).toBe('第一段')   // 重放取 tail.shownText：未打完部分不在旧卡
    expect(seeded.body.elements.at(-1)!.content).toBe('⏸ 已暂停，后续输出见下方新卡片')
    await reply.update([{ kind: 'text', content: '第一段第二段第三段' }])
    await vi.advanceTimersByTimeAsync(500)
    const inserts = calls.filter((c) => c.op === 'insertElement')
    expect(inserts).toHaveLength(1)
    const shown = JSON.parse(String(inserts[0].args[1])).content as string
    expect(shown).toBe('第二段第三段')                   // 只续打未显示部分，不重播「第一段」
    expect('第一段' + shown).toBe('第一段第二段第三段')   // 与旧卡已显示部分合计守恒（不丢字）
  })

  test('finalize 之后 breakCard：空操作（零 API 调用）', async () => {
    const { api, calls } = fakeApi()
    const { reply } = make(api)
    await reply.update([{ kind: 'text', content: '结论' }])
    await reply.finalize('done')
    const before = calls.length
    await reply.breakCard()
    expect(calls.length).toBe(before)
  })

  test('节流窗口内到达的增量：先落定在飞 flush（不丢字）再关流，后续输出开新卡', async () => {
    const { api, calls } = fakeApi()
    const { reply } = make(api)
    await reply.update([{ kind: 'text', content: '前半' }])
    await vi.advanceTimersByTimeAsync(500)
    await reply.update([{ kind: 'text', content: '前半后半' }])   // 在飞：timer 未到期，尚未落卡
    await reply.breakCard()
    const growth = calls.filter((c) => c.op === 'updateCardElement')
    expect(growth).toHaveLength(1)                              // 在飞增量先打到旧卡（不丢字）
    expect(growth[0].args).toEqual(['card_1', 'seg_1', '前半后半', 2])
    const close = calls.find((c) => c.op === 'setCardStreaming' && c.args[1] === false)
    expect(close!.args[0]).toBe('card_1')
    expect(calls.some((c) => c.op === 'updateCardElement' && c.args[1] === 'status')).toBe(false)
    await reply.update([{ kind: 'text', content: '前半后半第三段' }])
    await vi.advanceTimersByTimeAsync(500)
    const inserts = calls.filter((c) => c.op === 'insertElement')
    expect(inserts).toHaveLength(2)
    expect(inserts[1].args[0]).toBe('card_2')
    expect(JSON.parse(String(inserts[1].args[1])).content).toBe('第三段')
  })
})

describe('出站图片净化', () => {
  const fakeResolver = (states: Record<string, ImageResolution>): ImageResolverPort => ({
    resolve: (p) => states[p] ?? { status: 'failed' },
  })

  test('ready 引用进卡为 img_key；failed 降级纯文本；无 resolver 全降级', async () => {
    const ready = makeReplyWithResolver(fakeResolver({ 'a.png': { status: 'ready', imgKey: 'img_v3_ok' } }))
    await ready.reply.update([{ kind: 'text', content: '见 ![chart](a.png) 完' }])
    await flushReply()
    expect(lastCardContent(ready.calls)).toBe('见 ![chart](img_v3_ok) 完')

    const failed = makeReplyWithResolver(fakeResolver({}))
    await failed.reply.update([{ kind: 'text', content: '![chart](a.png)' }])
    await flushReply()
    expect(lastCardContent(failed.calls)).toBe('🖼 chart（图片无法发送）')

    const none = makeReplyWithResolver(undefined)
    await none.reply.update([{ kind: 'text', content: '![chart](a.png)' }])
    await flushReply()
    expect(lastCardContent(none.calls)).toBe('🖼 chart（图片无法发送）')
  })

  test('notifyImageSettled：上传落定后触发 flush，占位刷为 img_key；finalize 后空操作', async () => {
    const states: Record<string, ImageResolution> = { 'a.png': { status: 'pending' } }
    const { reply, calls } = makeReplyWithResolver(fakeResolver(states))
    await reply.update([{ kind: 'text', content: '![chart](a.png)' }])
    await flushReply()
    expect(lastCardContent(calls)).toBe('🖼 chart（图片上传中…）')
    states['a.png'] = { status: 'ready', imgKey: 'img_v3_late' }
    reply.notifyImageSettled()
    await flushReply()
    expect(lastCardContent(calls)).toBe('![chart](img_v3_late)')

    await reply.finalize('done')
    const before = calls.length
    reply.notifyImageSettled()
    await flushReply()
    expect(calls.length).toBe(before)
  })

  test('整卡重放（finalize replace）用净化后内容', async () => {
    const { reply, calls } = makeReplyWithResolver(fakeResolver({ 'a.png': { status: 'ready', imgKey: 'img_v3_ok' } }))
    await reply.update([{ kind: 'text', content: '见 ![chart](a.png)' }])
    await flushReply()
    await reply.finalize('done')
    const replace = calls.find((c) => c.op === 'replaceCard')
    expect(JSON.stringify(replace?.args)).toContain('img_v3_ok')
    expect(JSON.stringify(replace?.args)).not.toContain('a.png')
  })

  test('200570：剥离图片语法重规划，不 abandon 不建新卡，流式继续', async () => {
    // 净化层漏网形态 = img_v* 原样放行但 key 非法（幂等规则的固有缝隙）。
    const { api, calls } = fakeApi()
    const guard = (content: unknown): void => {
      if (typeof content === 'string' && content.includes('img_v3_bogus')) throw bizError(200570)
    }
    const guarded: FeishuApi = {
      ...api,
      updateCardElement: async (cardId, elementId, content, sequence) => { guard(content); await api.updateCardElement(cardId, elementId, content, sequence) },
      insertElement: async (cardId, elementJson, target, sequence) => { guard(elementJson); await api.insertElement(cardId, elementJson, target, sequence) },
    }
    const reply = new FeishuReplyHandle(guarded, 'oc_1', undefined, TUNABLES, () => undefined)
    await reply.update([{ kind: 'text', content: '前文 ![chart](img_v3_bogus) 后文' }])
    await flushReply()
    await reply.update([{ kind: 'text', content: '前文 ![chart](img_v3_bogus) 后文 追加' }])
    await flushReply()
    // 无新卡（createCard 只调一次）、无废弃提示、最终卡内容无图片语法
    expect(calls.filter((c) => c.op === 'createCard').length).toBe(1)
    expect(calls.some((c) => c.op === 'sendText' && String(c.args[1]).includes('卡片输出异常'))).toBe(false)
    const last = lastCardContent(calls)
    expect(last).not.toContain('![')
    expect(last).not.toContain('img_v3_bogus')
    expect(last).toContain('chart')
    expect(last).toContain('追加')   // 命中后流式继续（第二次 flush 增量仍落卡）
  })
})

test('带锚点句柄的 notice 与发卡均走锚点', async () => {
  const sent: unknown[][] = []
  const api = {
    createCard: async () => 'card_1',
    sendCardMessage: async (...args: unknown[]) => { sent.push(['sendCardMessage', ...args]) },
    sendText: async (...args: unknown[]) => { sent.push(['sendText', ...args]) },
    setCardStreaming: async () => undefined,
    replaceCard: async () => undefined,
    insertElement: async () => undefined,
    updateCardElement: async () => undefined,
  } as unknown as FeishuApi
  const handle = new FeishuReplyHandle(api, 'oc_1', 'om_anchor', TUNABLES, () => undefined)
  await handle.notice('hi')
  expect(sent).toEqual([['sendText', 'oc_1', 'hi', 'om_anchor']])
  // 发卡同走锚点：sendCardMessage 第三参透传话题锚点（话题内发卡）
  await handle.update([{ kind: 'text', content: '结论' }])
  await vi.advanceTimersByTimeAsync(500)
  const cardSent = sent.find((entry) => entry[0] === 'sendCardMessage')
  expect(cardSent).toEqual(['sendCardMessage', 'oc_1', 'card_1', 'om_anchor'])
})
