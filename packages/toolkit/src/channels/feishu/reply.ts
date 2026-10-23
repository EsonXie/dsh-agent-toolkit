/** 出站句柄：turn 级流式卡片（确认式状态机 + 失败分类治理 + 拆卡定格）。 */
import type { ChannelTunables, DebugSink, Disposer, ReplyHandle, TurnSegment, TurnStatus } from '../channel.ts'
import { feishuErrorCode, type FeishuApi } from './api.ts'
import { preview } from './debug-log.ts'
import { sanitizeSegments, stripImages, type ImageLookup, type ImageResolverPort } from './images.ts'
import {
  buildClosedCardJson, initialStreamState, isPanelKind, PENDING_CARD_ID, STATUS_BREAK, STATUS_ELEMENT_ID, STATUS_STREAMING,
  planFinalize, planSync, type CardOp, type PlannedOp, type StreamState,
} from './cards.ts'

/** 指数退避重试（默认 3 次，300ms 起）。 */
export async function withRetry<T>(fn: () => Promise<T>, attempts = 3, baseDelayMs = 300): Promise<T> {
  let lastError: unknown
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn()
    } catch (error) {
      lastError = error
      if (i < attempts - 1) await new Promise((resolve) => setTimeout(resolve, baseDelayMs * 2 ** i))
    }
  }
  throw lastError
}

/** 卡片输出异常时的用户提示（仅真实废弃一张已发卡时发送）。 */
const ABANDON_NOTICE = '⚠️ 卡片输出异常，已在新卡片继续；如有内容缺失请重发。'

/** 关流后全量重放失败的用户提示（罕见：重试耗尽；关流截停打字机后未渲染存量只靠重放补齐，失败即缺字）。 */
const REPLAY_FAILURE_NOTICE = '⚠️ 卡片内容重放失败，末尾内容可能缺失；完整内容请在 web 端会话查看。'

/** 单次 flush 内连续废弃换卡的上限（防异常死循环；超限抛给出站链日志）。 */
const MAX_ABANDON_PER_FLUSH = 3

export class FeishuReplyHandle implements ReplyHandle {
  private state: StreamState = initialStreamState()
  private segments: readonly TurnSegment[] = []
  private tail: Promise<unknown> = Promise.resolve()
  private timer: ReturnType<typeof setTimeout> | undefined
  private planQueued = false
  private finalized = false
  /** settings 关流时捕获的真实 cardId（replace op 为 PENDING 占位时的解析锚点）。 */
  private closedCardId: string | null = null
  /** 200570 兜底：命中后本句柄余下输出一律剥离图片语法（净化层漏网的防御纵深）。 */
  private stripAllImages = false

  constructor(
    private readonly api: FeishuApi,
    private readonly chatId: string,
    /** 话题回复锚点（入站消息 messageId）；undefined = chat 级 create（非话题现状）。 */
    private readonly replyToMessageId: string | undefined,
    private readonly tunables: ChannelTunables,
    private readonly log: (message: string) => void,
    private readonly debugLog?: DebugSink,
    /** 出站图片上传器（缺席 = 图片引用一律降级文案）。 */
    private readonly resolver?: ImageResolverPort,
  ) {}

  beginTurn(): Promise<void> {
    return Promise.resolve()
  }

  update(segments: readonly TurnSegment[]): Promise<void> {
    if (this.finalized) return Promise.resolve()
    this.segments = segments
    if (this.timer === undefined) {
      this.timer = setTimeout(() => {
        this.timer = undefined
        this.flush()
      }, this.tunables.cardUpdateThrottleMs)
    }
    return Promise.resolve()
  }

  async finalize(status: TurnStatus, detail?: string): Promise<void> {
    if (this.finalized) {
      await this.tail
      return
    }
    this.finalized = true
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    this.flush()
    // 等 flush 定局（含失败恢复）后再规划定格：状态此刻是已确认态。
    await this.tail
    const hadCard = this.state.cardId !== null
    const { ops } = planFinalize(this.state, status, this.sanitizedSegments(), this.tunables.processMaxBytes)
    // 定格批不触发废弃重规划（卡已在收尾）：遇 abandon 直接止步。
    this.enqueue(async () => {
      for (const op of ops) {
        const outcome = await this.execOne({ op, commit: (s: StreamState) => s })
        if (outcome === 'abandoned') return
      }
    })
    if (!hadCard && detail !== undefined) {
      this.enqueue(() => withRetry(() => this.api.sendText(this.chatId, detail, this.replyToMessageId)).then(() => undefined))
    }
    await this.tail
  }

  /**
   * 定格当前流式卡并整卡重放，后续 update 开新卡续写。
   * 关流后发全量重放（同拆卡/定格路径，根治关流时平台打字机存量未渲染完），状态行缺省定格为
   * STATUS_BREAK「已暂停」（2026-09-17 验收裁定，取代 RULING A 的「保持输出中」——旧卡被状态重置
   * 丢弃后不再有收尾机会，残留「输出中」永久误导；同 09-08 拆卡路径确立的「关流即换状态行」不变量）；
   * 调用方可传 statusLine 覆写（问答/审批打断时为等待态文案）。
   * 顺序与 closeCard()/planFinalize 一致：settings 关流 seq+1、replace 重放 seq+2。
   * 问答/审批卡 present 前调用：旧卡先定格，卡片随后发出，作答/审批后的输出在下方新卡继续打字机。
   * 无卡（turn 尚无产出）/ 已 finalize 时空操作；错误一律经 enqueue 吞掉，绝不向调用方抛。
   */
  async breakCard(statusLine: string = STATUS_BREAK): Promise<void> {
    if (this.finalized) return
    // 先落定在飞的 flush（与 finalize 同款的 timer 清理 + flush + await tail）。
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
      this.flush()
    }
    await this.tail
    const { cardId, seq, tail, cardSegs } = this.state
    const live = cardId !== null && cardId !== PENDING_CARD_ID
    if (live) {
      this.enqueue(() => withRetry(() => this.api.setCardStreaming(cardId, false, seq + 1)).then(() => undefined))
      await this.tail
      // 重放负载须取重置前的已提交内容（cardSegs/segments/tail），与卡片当前直显逐字节一致。
      const replayJson = buildClosedCardJson(cardSegs, this.sanitizedSegments(), tail, statusLine, this.tunables.processMaxBytes)
      this.enqueue(() => withRetry(() => this.api.replaceCard(cardId, replayJson, seq + 2)).then(() => undefined))
      await this.tail
      this.closedCardId = cardId
    }
    // 状态重置：已完整展示的段计入 closedSegCount；尾段未打完部分经 carry 在新卡续打（abandon 同款回卷，reshowTail=false）。
    // 无尾段（无卡/已拆卡）时保留既有 carry：连续 breakCard（多个问答/审批先后 present 前打断）不得回退续写基准，否则下次 flush 会重播已显示段。
    this.state = {
      ...initialStreamState(),
      closedSegCount: tail !== undefined ? tail.segIndex : this.state.closedSegCount,
      ...(tail !== undefined
        ? { carry: { segIndex: tail.segIndex, base: tail.base + tail.shownText.length } }
        : this.state.carry !== undefined ? { carry: this.state.carry } : {}),
    }
  }

  /** 图片上传落定回调（resolver 传入）：未 finalize 时触发一次 flush，占位刷为正显/降级。 */
  notifyImageSettled(): void {
    if (this.finalized) return
    this.flush()
  }

  notice(text: string): Promise<void> {
    this.enqueue(() => withRetry(() => this.api.sendText(this.chatId, text, this.replyToMessageId)).then(() => undefined))
    return this.tail.then(() => undefined)
  }

  /** 文件消息与卡片序列无关：直接调用（不进 enqueue 串行链），带重试，错误传播给调用方。 */
  async sendFile(name: string, data: Uint8Array): Promise<void> {
    await withRetry(async () => {
      const fileKey = await this.api.uploadFile(name, data)
      await this.api.sendFile(this.chatId, fileKey, this.replyToMessageId)
    })
  }

  /** 卡片用段序列：原始 segments 经净化（200570 命中后整体剥离）。 */
  private sanitizedSegments(): readonly TurnSegment[] {
    if (this.stripAllImages) return this.segments.map((s) => ({ ...s, content: stripImages(s.content) }))
    const lookup: ImageLookup = (p) => this.resolver?.resolve(p) ?? { status: 'failed' }
    return sanitizeSegments(this.segments, lookup)
  }

  /**
   * 规划入串行链：planSync 在执行点读最新已确认状态与最新 segments，
   * 在飞期间到达的 flush 只标位不重复规划（杜绝重复建卡/重复 insert）。
   */
  private flush(): void {
    if (this.planQueued) return
    this.planQueued = true
    this.enqueue(async () => {
      this.planQueued = false
      const { ops } = planSync(this.state, this.sanitizedSegments(), this.tunables.cardMaxBytes, this.tunables.processMaxBytes, this.tunables.cardPrintStep)
      await this.exec(ops)
    })
  }

  /** 逐 op 确认执行；遇废弃从已确认状态重新规划续写（上限 MAX_ABANDON_PER_FLUSH 次）。 */
  private async exec(ops: readonly PlannedOp[]): Promise<void> {
    let pending = ops
    for (let attempts = 0; ; attempts++) {
      let abandoned = false
      for (const planned of pending) {
        const outcome = await this.execOne(planned)
        if (outcome === 'abandoned' || outcome === 'replan') {
          abandoned = true
          break
        }
      }
      if (!abandoned) return
      if (attempts >= MAX_ABANDON_PER_FLUSH) throw new Error('卡片连续废弃超限，本批输出放弃（下一 flush 继续）')
      pending = planSync(this.state, this.sanitizedSegments(), this.tunables.cardMaxBytes, this.tunables.processMaxBytes, this.tunables.cardPrintStep).ops
    }
  }

  /**
   * 单个 op：成功（或 insert 300301 视同成功）才 commit；
   * 失败按错误码分类：流式超时重激活重放 / 200860 废弃续写 / 200570 剥离图片重规划 / 未知错误 seq+2 重放一次。
   */
  private async execOne(planned: PlannedOp): Promise<'ok' | 'abandoned' | 'replan'> {
    const { op } = planned
    if (op.type === 'noop') {
      this.commit(planned)
      return 'ok'
    }
    if (op.type === 'replace') {
      // 整卡重放：与同卡其他写 op 同一 sequence 空间，必须随已确认 seq 抬升——前序 op 重放/重激活
      // 推高 state.seq 后按规划旧序号照发，平台视作幂等 no-op 静默丢弃（invokeThenCommit 同款不变量），
      // 而关流已截停打字机，未渲染存量只靠本次重放补齐 → 丢弃即末尾缺字。
      const cardId = op.cardId === PENDING_CARD_ID ? this.closedCardId : op.cardId
      const started = Date.now()
      if (cardId === null || cardId === PENDING_CARD_ID) {
        this.debugLog?.({ event: 'replace', chatId: this.chatId, ok: false, reason: 'no-card-id' })
        this.log('[project-bot] 关流后全量重放跳过：取不到真实 cardId')
        this.commit(planned)
        return 'ok'
      }
      const sequence = Math.max(op.sequence, this.state.seq + 1)
      try {
        await withRetry(() => this.api.replaceCard(cardId, op.cardJson, sequence), 2)
        this.debugLog?.({ event: 'replace', chatId: this.chatId, cardId, ok: true, elements: op.elements, dslBytes: Buffer.byteLength(op.cardJson, 'utf8'), durationMs: Date.now() - started })
      } catch (error) {
        this.debugLog?.({ event: 'replace', chatId: this.chatId, cardId, ok: false, code: feishuErrorCode(error), durationMs: Date.now() - started })
        this.log(`[project-bot] 关流后全量重放失败，卡片可能缺少末尾内容：${error instanceof Error ? error.message : String(error)}`)
        // 失败即缺字（非纯显示修复）：告知用户去 web 端看完整内容；notice 失败静默
        await withRetry(() => this.api.sendText(this.chatId, REPLAY_FAILURE_NOTICE, this.replyToMessageId)).catch(() => undefined)
      }
      this.commit(planned)
      return 'ok'
    }
    const liveCard = this.state.cardId !== null && this.state.cardId !== PENDING_CARD_ID
    try {
      await this.invokeThenCommit(planned)
      return 'ok'
    } catch (error) {
      // 建卡链路（尚无活卡）：状态未推进，抛给出站链日志，下次 flush 自然重试。
      if (!liveCard) throw error
      const code = feishuErrorCode(error)
      if (op.type === 'insert' && code === 300301) {
        // 元素重复 = 服务端已执行（此前响应丢失），视同成功。
        this.commit(planned)
        return 'ok'
      }
      if (code === 200850 || code === 200510) {
        // 流式被平台超时自动关闭：重激活（占一个 sequence）后以新 sequence 重放一次。
        if (await this.reactivate()) {
          const started = Date.now()
          try {
            await this.invokeThenCommit(planned, this.state.seq + 1)
            this.emitOp(op, 'reactivated', started)
            return 'ok'
          } catch {
            return this.abandon('流式超时重激活后重放失败', true)
          }
        }
        return this.abandon('流式超时且重激活失败', true)
      }
      if (code === 200860) {
        // 确定性超限：op 未被应用。废弃换卡，从确认点续写（不重演已显示部分）。
        return this.abandon('卡片超出平台大小上限', false)
      }
      if (code === 200570 && !this.stripAllImages) {
        // 确定性内容校验失败（非法 image key）：op 未被应用；净化层漏网才走到这。
        // 剥离图片语法从确认点重规划——不 abandon：换卡重放同样内容必然再失败。
        this.stripAllImages = true
        this.log('[project-bot] 卡片内容含非法图片引用，已剥离图片语法继续（200570）')
        return 'replan'
      }
      // 未知/网络错误（op 可能已执行）：sequence 跳过可能已消耗的序号重放一次
      // （update/settings 幂等；insert 重演由 300301 兜底）。跳步按本次尝试的 sequence
      // 计（state.seq 是最后已确认序号，未包含本次尝试，用它 +2 会差一）。
      try {
        const retrySeq = (op.type === 'insert' || op.type === 'update' || op.type === 'settings' ? op.sequence : this.state.seq) + 2
        const started = Date.now()
        await this.invokeThenCommit(planned, retrySeq)
        this.emitOp(op, 'replayed', started)
        return 'ok'
      } catch (retryError) {
        if (op.type === 'insert' && feishuErrorCode(retryError) === 300301) {
          this.commit(planned)
          return 'ok'
        }
        return this.abandon('卡片操作重放失败', true)
      }
    }
  }

  /** op 执行结果事件（insert/update 带内容摘要；settings 带 streaming 标记）。 */
  private emitOp(op: CardOp, outcome: string, started: number, code?: number): void {
    if (this.debugLog === undefined) return
    const base = {
      event: 'op' as const, chatId: this.chatId, op: op.type, cardId: this.state.cardId,
      outcome, durationMs: Date.now() - started, ...(code !== undefined ? { code } : {}),
    }
    if (op.type === 'update') this.debugLog({ ...base, elementId: op.elementId, seq: op.sequence, content: preview(op.content) })
    else if (op.type === 'insert') this.debugLog({ ...base, seq: op.sequence, content: preview(op.elementJson) })
    else if (op.type === 'settings') this.debugLog({ ...base, seq: op.sequence, streaming: op.streaming })
    else this.debugLog(base)
  }

  /**
   * 执行 API 并在成功后 commit；seqOverride 用于重放（create 的真实 cardId 在此覆盖进状态）。
   * 带序号 op 的发送/提交序号一律取 max(本次序号, 已确认 seq+1)：重放/重激活会推高已确认 seq，
   * 批内后续 op 的规划序号可能落后，照发会以非递增序号碰撞（平台可能视作幂等 no-op 静默丢 op →
   * 定格/关流 op 消失 → 卡死「输出中」）。
   */
  private async invokeThenCommit(planned: PlannedOp, seqOverride?: number): Promise<void> {
    const effectiveSeq = effectiveSeqOf(planned.op, seqOverride, this.state.seq)
    const op = withSeq(planned.op, effectiveSeq)
    const started = Date.now()
    if (op.type === 'create') {
      const id = await withRetry(() => this.api.createCard(op.cardJson))
      this.state = { ...planned.commit(this.state), cardId: id }
      return
    }
    if (op.type === 'send') {
      await withRetry(() => this.api.sendCardMessage(this.chatId, this.state.cardId!, this.replyToMessageId))
    } else if (op.type === 'insert') {
      await this.api.insertElement(this.state.cardId!, op.elementJson, STATUS_ELEMENT_ID, op.sequence)
    } else if (op.type === 'update') {
      await this.api.updateCardElement(this.state.cardId!, op.elementId, op.content, op.sequence)
    } else if (op.type === 'settings') {
      await this.api.setCardStreaming(this.state.cardId!, op.streaming, op.sequence, op.summary)
      if (!op.streaming) {
        this.closedCardId = this.state.cardId   // replace op 的 PENDING 解析来源（commit 后 state.cardId 即 null）
        const t = this.state.tail
        this.debugLog?.({
          event: 'close', chatId: this.chatId, cardId: this.state.cardId, seq: op.sequence, summary: op.summary,
          tailShownLen: t?.shownText.length,
          tailSegLen: t !== undefined ? this.segments[t.segIndex]?.content.length : undefined,
          cardBytes: this.state.cardBytes,
        })
      }
    }
    this.emitOp(op, 'ok', started)
    this.commit(planned, effectiveSeq)
  }

  private commit(planned: PlannedOp, seqOverride?: number): void {
    const next = planned.commit(this.state)
    // 建卡批次里 create 已把真实 cardId 叠入状态，后续 op 的规划快照仍带 PENDING 占位：
    // 占位符不得回写真实卡号，否则同批末尾的 insert/update 会对 __pending__ 发 op。
    const current = this.state.cardId
    const cardId = next.cardId === PENDING_CARD_ID && current !== null && current !== PENDING_CARD_ID
      ? current
      : next.cardId
    this.state = seqOverride !== undefined
      ? { ...next, seq: seqOverride, cardId }
      : { ...next, seq: Math.max(next.seq, this.state.seq), cardId }
  }

  /** 流式超时后的官方恢复路径：settings 重设 streaming_mode:true（占一个 sequence）。 */
  private async reactivate(): Promise<boolean> {
    const { cardId, seq } = this.state
    if (cardId === null || cardId === PENDING_CARD_ID) return false
    try {
      await this.api.setCardStreaming(cardId, true, seq + 1)
      this.state = { ...this.state, seq: seq + 1 }
      return true
    } catch {
      return false
    }
  }

  /**
   * 废弃当前卡：尽力关流 → cardId 归零、尾段回卷为 carry → 调用方重新规划续写。
   * reshowTail=true（未知失败，op 可能已执行）时从尾段 base 重演（少量重复优于丢失）；
   * reshowTail=false（200860 确定性未应用）时跳过已显示部分（零重复）。
   */
  private async abandon(reason: string, reshowTail: boolean): Promise<'abandoned'> {
    const { cardId, tail, seq } = this.state
    const hadRealCard = cardId !== null && cardId !== PENDING_CARD_ID
    if (hadRealCard) {
      await this.api.setCardStreaming(cardId as string, false, seq + 1).catch(() => undefined)
    }
    if (tail !== undefined) {
      const seg = this.segments[tail.segIndex]
      const base = seg !== undefined && isPanelKind(seg.kind) ? 0 : reshowTail ? tail.base : tail.base + tail.shownText.length
      this.state = {
        ...this.state,
        cardId: null,
        tail: undefined,
        closedSegCount: tail.segIndex,
        carry: { segIndex: tail.segIndex, base },
        cardSegs: [],
      }
      // 废弃直接关流（不经 invokeThenCommit 的 settings 分支），必须清掉 closedCardId，防旧卡残留被误解析
      this.closedCardId = null
    } else {
      this.state = { ...this.state, cardId: null, cardSegs: [] }
      this.closedCardId = null
    }
    this.log(`[project-bot] 卡片输出异常（${reason}），已废弃当前卡并在新卡继续`)
    this.debugLog?.({ event: 'abandon', chatId: this.chatId, cardId, reason, carrySegIndex: this.state.carry?.segIndex, carryBase: this.state.carry?.base })
    if (hadRealCard) {
      await withRetry(() => this.api.sendText(this.chatId, ABANDON_NOTICE, this.replyToMessageId)).catch(() => undefined)
    }
    return 'abandoned'
  }

  private enqueue(task: () => Promise<void>): void {
    this.tail = this.tail.then(task).catch((error) => {
      this.log(`[project-bot] 卡片操作失败：${error instanceof Error ? error.message : String(error)}`)
    })
  }
}

/** 重放用：仅带 sequence 语义的 op 替换序号（create/send 无序号）。 */
function withSeq(op: CardOp, sequence: number | undefined): CardOp {
  if (sequence === undefined) return op
  if (op.type === 'insert') return { ...op, sequence }
  if (op.type === 'update') return { ...op, sequence }
  if (op.type === 'settings') return { ...op, sequence }
  return op
}

/**
 * 带序号 op 的生效 sequence（create/send 返回 undefined = 不占序号）：
 * 重放/重激活推高已确认 seq 后，规划或重放序号落后时抬升到已确认 seq+1，保证单调不碰撞。
 */
function effectiveSeqOf(op: CardOp, override: number | undefined, confirmedSeq: number): number | undefined {
  if (op.type !== 'insert' && op.type !== 'update' && op.type !== 'settings') return undefined
  return Math.max(override ?? op.sequence, confirmedSeq + 1)
}

/** 「处理中」表情：加上后返回删除 disposer；加/删失败都静默（表情残留无害）。 */
export function makeAck(api: FeishuApi, messageId: string, emojiType: string): () => Promise<Disposer | undefined> {
  return async () => {
    try {
      const reactionId = await api.addReaction(messageId, emojiType)
      return () => {
        void api.removeReaction(messageId, reactionId).catch(() => undefined)
      }
    } catch {
      return undefined
    }
  }
}
