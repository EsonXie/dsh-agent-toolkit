/** 出站：持久会话事件 + 瞬态流式帧 → turn 级回复驱动（per-session Promise 链保序）。 */
import type { AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import type { TurnSegment, TurnStatus, DebugSink } from './channel.ts'
import type { SessionRuntime, TrackedToolCall } from './ports.ts'
import { formatToolCall, formatToolResult, formatToolResultNotice, isInteractiveTool, resolveToolResultStatus, type ToolCallView, type ToolResultView } from './tool-presenter.ts'

/** 窄化的事件信封：核心只读 type/data。 */
export interface SessionEventLike {
  type: string
  data: Record<string, unknown>
}

/** 从 assistant 消息内容块提取正文纯文本（只取 text 块进正文；reasoning/tool_call 由 processOf 进过程区）。 */
export function textOf(content: readonly unknown[]): string {
  return (content as readonly { type?: unknown; text?: unknown }[])
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('')
}

/** 从 assistant 消息内容块重建过程区 reasoning 的流式等价文本（块间与尾部段落分隔；空块忽略）。 */
export function reasoningOf(content: readonly unknown[]): string {
  const parts = (content as readonly { type?: unknown; text?: unknown }[])
    .filter((b): b is { type: 'reasoning'; text: string } => b.type === 'reasoning' && typeof b.text === 'string' && b.text.length > 0)
    .map((b) => b.text)
  return parts.length === 0 ? '' : `${parts.join('\n\n')}\n\n`
}

/** 从 assistant 消息内容块取最后一个 text 块的纯文本；无 text 块返回 ''（非 undefined）。 */
export function lastTextOf(content: readonly unknown[]): string {
  const texts = (content as readonly { type?: unknown; text?: unknown }[])
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
  return texts.length === 0 ? '' : texts[texts.length - 1]!
}

/** 过程区展示选项（Config feishu.processPanelMode/toolResults/toolResultMaxChars 的归一化视图）。 */
export interface ProcessDisplayOptions {
  /** mixed = reasoning 与工具行同进过程段；split = 工具行独立成段。 */
  mode: 'mixed' | 'split'
  /** 是否展示工具结果详情（状态更新不受影响）。 */
  toolResults: boolean
  /** 工具结果摘要截断字符数。 */
  toolResultMaxChars: number
  maxSegmentBytes: number
}

export const DEFAULT_PROCESS_DISPLAY: ProcessDisplayOptions = { mode: 'mixed', toolResults: true, toolResultMaxChars: 200, maxSegmentBytes: 8_000 }

/** 向段序列追加内容：与尾段同类则合并，异类开新段。 */
export function appendToSegments(segments: TurnSegment[], kind: 'text' | 'process', text: string): void {
  const tail = segments[segments.length - 1]
  if (tail !== undefined && tail.kind === kind) tail.content += text
  else segments.push({ kind, content: text })
}

/**
 * 对账尾 text 段：把最后一个 text 段的内容替换为权威全文（丢帧补齐）。
 * 前置条件：调用方已保证尾 text 段归属本结算 step（lastTextStep 命中结算 step）。
 * 返回是否发生替换；authoritative 为空、无 text 段或内容已相等时返回 false。
 */
export function reconcileTrailingText(segments: TurnSegment[], authoritative: string): boolean {
  if (authoritative === '') return false
  let tail: TurnSegment | undefined
  for (let i = segments.length - 1; i >= 0; i--) {
    if (segments[i]!.kind === 'text') {
      tail = segments[i]!
      break
    }
  }
  if (tail === undefined || tail.content === authoritative) return false
  tail.content = authoritative
  return true
}

/** （保留供测试）从组装消息提取过程输出：reasoning 全文 + 语义工具条目（段落间空行分隔）。 */
export function processOf(content: readonly unknown[]): string {
  const parts: string[] = []
  for (const b of content as readonly { type?: unknown; text?: unknown; name?: unknown; arguments?: unknown }[]) {
    if (b.type === 'reasoning' && typeof b.text === 'string' && b.text.length > 0) {
      parts.push(b.text)
    } else if (b.type === 'tool_call' && typeof b.name === 'string' && !isInteractiveTool(b.name)) {
      parts.push(formatToolCall({ name: b.name, arguments: b.arguments }))
    }
  }
  return parts.length === 0 ? '' : `${parts.join('\n\n')}\n\n`
}

export type ProcessReconcileResult = 'replaced' | 'appended' | 'kept' | 'skipped-empty' | 'skipped-multi' | 'skipped-closed'

/**
 * 过程区对账：把本 step 的 reasoning 收敛到持久消息的权威全文。
 * - 权威为空：保留已流式内容（绝不删除；消息可能本就不带 reasoning 块）。
 * - 基线缺席（start 帧整丢 ⇒ 本 attempt 一帧未流式）：append 新过程段补回（调用方保证在正文 append 之前，时序保持）。
 * - 基线命中且本 attempt 恰好一个过程段：原位替换其 attempt 区间（缺帧补齐/重试去重；只许原位或追加，
 *   中段插入会错位卡片 cardSegs 的 segIndex 台账）。
 * - 基线命中但无本 attempt 过程段（reasoning 帧全丢、正文流式正常）：append 到末尾（落在正文之后）。
 * - 多过程段（reasoning/正文交错）：无法定位权威归属，保守不动。
 */
export function reconcileProcess(
  turn: { segments: TurnSegment[]; attemptStep?: number; processStep?: number; attemptProcessBase?: { seg: number; len: number } },
  step: number,
  authoritative: string,
  maxSegmentBytes = Number.POSITIVE_INFINITY,
): ProcessReconcileResult {
  if (authoritative === '') return 'skipped-empty'
  const base = turn.attemptProcessBase
  if (turn.attemptStep !== step || base === undefined) {
    appendToSegments(turn.segments, 'process', authoritative)
    turn.processStep = step
    return 'appended'
  }
  const segments = turn.segments
  const locations: { seg: number; from: number }[] = []
  const scanFrom = base.len > 0 ? base.seg + 1 : base.seg
  if (base.len > 0) {
    const seg = segments[base.seg]
    if (seg !== undefined && seg.kind === 'process' && seg.content.length > base.len) locations.push({ seg: base.seg, from: base.len })
  }
  for (let i = scanFrom; i < segments.length; i++) {
    if (segments[i]!.kind === 'process') locations.push({ seg: i, from: 0 })
  }
  if (locations.length === 0) {
    appendToSegments(segments, 'process', authoritative)
    turn.processStep = step
    return 'appended'
  }
  if (locations.length > 1) return 'skipped-multi'
  const [{ seg, from }] = locations
  const target = segments[seg]!
  const streamed = target.content.slice(from)
  if (streamed === authoritative) return 'kept'
  if (seg !== segments.length - 1 || Buffer.byteLength(target.content, 'utf8') > maxSegmentBytes) {
    if (!authoritative.startsWith(streamed)) return 'skipped-closed'
    appendToSegments(segments, 'process', authoritative.slice(streamed.length))
    turn.processStep = step
    return 'appended'
  }
  target.content = target.content.slice(0, from) + authoritative
  turn.processStep = step
  return 'replaced'
}

/** turn/end 的 reason 形状（宿主 TurnEndReason 的窄化视图：核心只读 kind 与 error.message）。 */
export interface TurnEndReasonLike {
  kind: string
  error?: { message?: unknown }
}

export function mapTurnEnd(reason: TurnEndReasonLike): TurnStatus {
  if (reason.kind === 'completed') return 'done'
  if (reason.kind === 'aborted' || reason.kind === 'interrupted') return 'cancelled'
  return 'error'
}

/** 截断错误摘要到 max 字符，超出追加省略号。 */
export function truncateDetail(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/** 从 turn/end reason 提取错误摘要；非 error 或无 message 返回 undefined。 */
function errorDetailOf(reason: TurnEndReasonLike, max: number): string | undefined {
  if (reason.kind !== 'error') return undefined
  const message = reason.error?.message
  const text = typeof message === 'string' && message.length > 0 ? message : '未知错误'
  return truncateDetail(text, max)
}

export class Outbound {
  constructor(
    private readonly sessions: Map<string, SessionRuntime>,
    private readonly onError: (message: string) => void,
    /** 回传渠道的错误摘要最大字符数。 */
    private readonly maxErrorDetailChars = 500,
    /** 槽位释放后同步触发（核心侧排水排队消息）；实现须同步完成占槽转移，先于删表情返回。 */
    private readonly onTurnIdle?: (rt: SessionRuntime) => void,
    /** 生产调试事件 sink（reconcile/frame-stats；缺省不记录）。 */
    private readonly debugLog?: DebugSink,
    /** 过程区展示选项（缺省 DEFAULT_PROCESS_DISPLAY）。 */
    private readonly processDisplay: ProcessDisplayOptions = DEFAULT_PROCESS_DISPLAY,
  ) {}

  /** 过程区展示选项（只读）。 */
  display(): ProcessDisplayOptions {
    return this.processDisplay
  }

  handleSessionEvent(sessionId: string, event: SessionEventLike): void {
    const rt = this.sessions.get(sessionId)
    if (rt === undefined) return

    if (event.type === 'turn/start') {
      rt.turn = { n: event.data.turn as number, segments: [], began: false, stats: { starts: 0, textDeltas: 0, reasoningDeltas: 0, droppedNoBaseline: 0 } }
      return
    }

    if (event.type === 'assistant/message') {
      const turn = rt.turn
      if (turn === undefined || turn.n !== (event.data.turn as number)) return
      const step = event.data.step as number
      const content = (event.data.message as { content?: readonly unknown[] }).content ?? []
      // 权威文本 = 全部 text 块拼接（与流式合并语义对齐；多 text 块消息不丢前块）。
      const authoritative = textOf(content)
      // 过程区对账先于正文：基线缺席（start 帧整丢）时 append 补回须保持「过程区在正文前」的时序。
      const reasoningResult = reconcileProcess(turn, step, reasoningOf(content), this.processDisplay.maxSegmentBytes)
      let tailLen: number | undefined
      for (let i = turn.segments.length - 1; i >= 0; i--) {
        if (turn.segments[i]!.kind === 'text') { tailLen = turn.segments[i]!.content.length; break }
      }
      let result: 'replaced' | 'appended' | 'skipped-noop' | 'skipped-empty'
      if (turn.lastTextStep === step) {
        // 防护（必需）：尾 text 段归属本结算 step 才替换，否则篡改上一步已提交正文（宁缺勿错）。
        result = reconcileTrailingText(turn.segments, authoritative) ? 'replaced' : 'skipped-noop'
      } else if (authoritative !== '') {
        // 本 step 正文一帧没应用（start 帧丢/帧全丢）：append 新段补回，不篡改已显示内容。
        appendToSegments(turn.segments, 'text', authoritative)
        turn.lastTextStep = step
        result = 'appended'
      } else {
        result = 'skipped-empty'
      }
      // settle 后清空 attempt 基线：下一 step 的 start 帧若丢失，chunk 不得沿用本 step 的陈旧基线
      // （陈旧基线会把下一 step 的帧并入本 step 段，settle append 补回时造成重复）。
      turn.attemptStep = undefined
      turn.attemptProcessBase = undefined
      this.debugLog?.({ event: 'reconcile', sessionId, chatId: rt.chatId, turn: turn.n, step, result, reasoning: reasoningResult, tailLen, authoritativeLen: authoritative.length })
      const changed = result === 'replaced' || result === 'appended' || reasoningResult === 'replaced' || reasoningResult === 'appended'
      if (!changed) return
      this.updateSegments(rt, turn)
      return
    }

    // assistant/attempt：该 attempt 无表面消息（失败/重试/取消无内容/流错误），不消费；
    // 已通过帧显示的过程区内容留在段里，由 turn/end 兜底定格。

    if (event.type === 'tool/call') {
      const turn = rt.turn
      if (turn === undefined || turn.n !== (event.data.turn as number)) return
      const name = event.data.name
      const callId = event.data.callId
      if (typeof name !== 'string' || typeof callId !== 'string' || callId === '') return
      if (isInteractiveTool(name)) return
      turn.toolCalls ??= new Map()
      if (turn.toolCalls.has(callId)) return
      const call: ToolCallView = { name, arguments: event.data.arguments }
      const range = this.appendKind(turn, this.toolSegmentKind(), event.data.step as number, `${formatToolCall(call)}\n\n`)
      turn.toolCalls.set(callId, { call, segmentIndex: range.segmentIndex, start: range.start, end: range.end, status: 'running' })
      this.updateSegments(rt, turn)
      return
    }

    if (event.type === 'tool/result') {
      const turn = rt.turn
      if (turn === undefined || turn.n !== (event.data.turn as number)) return
      const message = event.data.message as { content?: readonly unknown[]; isError?: unknown; source?: { callId?: unknown } } | undefined
      const callId = message?.source?.callId
      if (typeof callId !== 'string') return
      const toolCalls = turn.toolCalls
      if (toolCalls === undefined) return
      const tracked = toolCalls.get(callId)
      if (tracked === undefined || tracked.status !== 'running') return
      const reason = (event.data.error as { reason?: unknown } | undefined)?.reason
      const resultView: ToolResultView = {
        status: message?.isError === true ? 'error' : 'success',
        text: textOf(message?.content ?? []) || (typeof reason === 'string' ? reason : ''),
        reason: typeof reason === 'string' ? reason : undefined,
        showDetail: this.processDisplay.toolResults,
        maxChars: this.processDisplay.toolResultMaxChars,
      }
      const status = resolveToolResultStatus(tracked.call, resultView)
      resultView.status = status
      // 历史段（非 runtime 尾段）无法经现有卡片同步原位更新：保留旧条目，当前过程尾段追加一次短终态提示。
      if (tracked.segmentIndex !== turn.segments.length - 1
        || Buffer.byteLength(turn.segments[tracked.segmentIndex]?.content ?? '', 'utf8') > this.processDisplay.maxSegmentBytes) {
        tracked.status = status
        const step = this.currentTailGroupStep(turn) ?? (event.data.step as number)
        this.appendKind(turn, this.toolSegmentKind(), step, `${formatToolResultNotice(tracked.call, resultView)}\n\n`)
        this.updateSegments(rt, turn)
        return
      }
      if (!this.replaceTrackedEntry(turn, tracked, `${formatToolResult(tracked.call, resultView)}\n\n`)) return
      tracked.status = status
      this.updateSegments(rt, turn)
      return
    }

    if (event.type === 'turn/end') {
      const turn = rt.turn
      if (turn === undefined || turn.n !== (event.data.turn as number)) return
      if (turn.stats !== undefined) {
        this.debugLog?.({ event: 'frame-stats', sessionId, chatId: rt.chatId, turn: turn.n, ...turn.stats, lastTextStep: turn.lastTextStep })
      }
      const reason = event.data.reason as TurnEndReasonLike
      const status = mapTurnEnd(reason)
      const detail = errorDetailOf(reason, this.maxErrorDetailChars)
      // aborted/interrupted：仅定格当前尾段 running 项；update 先于 finalize 排入同一出站链。
      if (status === 'cancelled') this.cancelRunningInTail(rt, turn)
      this.enqueue(rt, async () => {
        // 有卡定格；无卡但有错误 detail 时也要调 finalize（渠道降级为文本送出）。
        if ((turn.began || detail !== undefined) && rt.reply !== undefined) await rt.reply.finalize(status, detail)
        const ack = rt.inflight?.ack
        rt.inflight = undefined
        // 排水先于删表情：占槽转移须同步完成（inflight 空 ⇒ 队列空 不变量），否则与新到消息双发。
        this.onTurnIdle?.(rt)
        if (ack !== undefined) await ack()
      })
      rt.turn = undefined
    }
  }

  /**
   * 出站：瞬态流式帧 → 段构建 + 打字机。chunk 帧不携带 turn/step，由 start 帧建 attempt 基线
   * （turn/step，宿主 accumulator 同款取数）；end 帧不消费；生命周期仍由 turn/start、turn/end 驱动。
   * 帧为 fire-and-forget，丢帧后无重传，正文由 assistant/message 结算对账有界恢复。
   */
  handleAssistantFrame(sessionId: string, frame: AssistantStreamFrame): void {
    const rt = this.sessions.get(sessionId)
    if (rt === undefined) return
    const turn = rt.turn
    if (turn === undefined) return
    if (frame.type === 'start') {
      if (turn.n !== frame.turn) return
      turn.attemptStep = frame.step
      // 过程区对账基线：本 attempt 的 reasoning 只可能并入尾过程段（同类合并）或新开段，
      // 记录起点（段索引 + 已有长度），settle 时按此区间与权威 reasoning 比对补齐。
      const tail = turn.segments[turn.segments.length - 1]
      turn.attemptProcessBase = tail !== undefined && tail.kind === 'process'
        ? { seg: turn.segments.length - 1, len: tail.content.length }
        : { seg: turn.segments.length, len: 0 }
      if (turn.stats !== undefined) turn.stats.starts += 1
      return
    }
    if (frame.type !== 'chunk') return
    // start 帧丢失 → attemptStep 基线缺失，chunk 帧全部忽略：本 attempt 的正文+过程区同时缺席
    // （比对账「只缺正文」的降级更广，assistant/message 对账因 lastTextStep 不匹配同样跳过）。
    // 方向安全：不伪造内容，宁缺勿错（spec「防护的覆盖范围」段）。
    const step = turn.attemptStep
    if (step === undefined) {
      if (turn.stats !== undefined && (frame.chunk.type === 'text-delta' || frame.chunk.type === 'reasoning-delta')) turn.stats.droppedNoBaseline += 1
      return
    }
    if (!this.applyChunk(turn, frame.chunk, step)) return
    if (turn.stats !== undefined) {
      if (frame.chunk.type === 'text-delta') turn.stats.textDeltas += 1
      else if (frame.chunk.type === 'reasoning-delta') turn.stats.reasoningDeltas += 1
    }
    if (frame.chunk.type === 'text-delta') turn.lastTextStep = step   // 对账防护：尾 text 段的归属 step
    this.updateSegments(rt, turn)
  }

  /** 工具行进 tools 段（split）或 process 段（mixed）。 */
  private toolSegmentKind(): 'process' | 'tools' {
    return this.processDisplay.mode === 'split' ? 'tools' : 'process'
  }

  /** 原位替换已登记条目的字符区间，并同步调整同段位于其后的条目偏移。 */
  private replaceTrackedEntry(
    turn: NonNullable<SessionRuntime['turn']>,
    tracked: TrackedToolCall,
    entry: string,
  ): boolean {
    const segment = turn.segments[tracked.segmentIndex]
    if (segment === undefined) return false
    const originalStart = tracked.start
    segment.content = segment.content.slice(0, tracked.start) + entry + segment.content.slice(tracked.end)
    const delta = entry.length - (tracked.end - tracked.start)
    tracked.end = tracked.start + entry.length
    for (const other of turn.toolCalls?.values() ?? []) {
      if (other === tracked || other.segmentIndex !== tracked.segmentIndex) continue
      if (other.start <= originalStart) continue
      other.start += delta
      other.end += delta
    }
    return true
  }

  /** aborted/interrupted 取消定格：只处理当前尾段 running 项，历史条目不重建旧卡。 */
  private cancelRunningInTail(rt: SessionRuntime, turn: NonNullable<SessionRuntime['turn']>): void {
    const tailIndex = turn.segments.length - 1
    if (tailIndex < 0) return
    let changed = false
    for (const tracked of turn.toolCalls?.values() ?? []) {
      if (tracked.status !== 'running' || tracked.segmentIndex !== tailIndex) continue
      const entry = `${formatToolResult(tracked.call, {
        status: 'cancelled',
        showDetail: false,
        maxChars: this.processDisplay.toolResultMaxChars,
      })}\n\n`
      if (!this.replaceTrackedEntry(turn, tracked, entry)) continue
      tracked.status = 'cancelled'
      changed = true
    }
    if (changed) this.updateSegments(rt, turn)
  }

  /** 当前尾过程/工具/正文组的归属 step；无尾段时返回 undefined（调用方回退事件 step）。 */
  private currentTailGroupStep(turn: NonNullable<SessionRuntime['turn']>): number | undefined {
    const tail = turn.segments[turn.segments.length - 1]
    if (tail === undefined) return undefined
    if (tail.kind === 'process') return turn.processStep
    if (tail.kind === 'tools') return turn.toolsStep
    if (tail.kind === 'text') return turn.lastTextStep
    return undefined
  }

  /**
   * 向 process/tools 段追加内容：mixed 模式仅按尾段同类合并（整 turn 单面板，不按 step 切）；
   * split 模式还要求归属同一 step 才合并，否则新开段并写标题 `步骤 N · 思考/工具调用`。title 只在建段时写一次。
   * 返回追加文本在 runtime segment 原文中的区间（工具条目原位替换的定位依据）。
   */
  private appendKind(
    turn: NonNullable<SessionRuntime['turn']>,
    kind: 'process' | 'tools',
    step: number,
    text: string,
  ): { segmentIndex: number; start: number; end: number } {
    const tail = turn.segments[turn.segments.length - 1]
    const kindStep = kind === 'process' ? turn.processStep : turn.toolsStep
    const sameRun = this.processDisplay.mode === 'mixed' || kindStep === step
    let segmentIndex: number
    let start: number
    if (tail !== undefined && tail.kind === kind && sameRun) {
      segmentIndex = turn.segments.length - 1
      start = tail.content.length
      tail.content += text
    } else {
      const title = this.processDisplay.mode === 'split' ? `步骤 ${step} · ${kind === 'process' ? '思考' : '工具调用'}` : undefined
      segmentIndex = turn.segments.length
      start = 0
      turn.segments.push(title === undefined ? { kind, content: text } : { kind, content: text, title })
    }
    if (kind === 'process') turn.processStep = step
    else turn.toolsStep = step
    return { segmentIndex, start, end: start + text.length }
  }

  /** 流式 chunk → 段：text-delta → text、reasoning-delta → process、reasoning block-end → 过程段段落分隔；其余不消费返回 false。 */
  private applyChunk(turn: NonNullable<SessionRuntime['turn']>, chunk: StreamChunk, step: number): boolean {
    if (chunk.type === 'text-delta') {
      appendToSegments(turn.segments, 'text', chunk.text)
    } else if (chunk.type === 'reasoning-delta') {
      this.appendKind(turn, 'process', step, chunk.text)
    } else if (chunk.type === 'block-end' && chunk.block?.type === 'reasoning') {
      if (turn.segments[turn.segments.length - 1]?.kind !== 'process') return false
      if (this.processDisplay.mode === 'split' && turn.processStep !== step) return false
      this.appendKind(turn, 'process', step, '\n\n')
    } else {
      return false
    }
    return true
  }

  /** 全量段快照 → 渠道（beginTurn 惰性建卡；同一 turn 只调一次）。 */
  private updateSegments(rt: SessionRuntime, turn: NonNullable<SessionRuntime['turn']>): void {
    const snapshot = turn.segments.map((s) => ({ ...s }))
    this.enqueue(rt, async () => {
      if (rt.reply === undefined) return
      if (!turn.began) {
        await rt.reply.beginTurn()
        turn.began = true
      }
      await rt.reply.update(snapshot)
    })
  }

  /**
   * turn 外错误（agent/error：resume/驱动边界失败等没有 turn/end 的场景）：
   * notice 错误摘要并释放 inflight 槽 + 删除表情；turn 进行中的错误由 turn/end 报告，跳过防双发。
   */
  handleAgentError(sessionId: string, errorText: string): void {
    const rt = this.sessions.get(sessionId)
    if (rt === undefined || rt.turn !== undefined) return
    const detail = truncateDetail(errorText, this.maxErrorDetailChars)
    this.enqueue(rt, async () => {
      if (rt.reply !== undefined) await rt.reply.notice(`出错了：${detail}`)
      const ack = rt.inflight?.ack
      rt.inflight = undefined
      this.onTurnIdle?.(rt)
      if (ack !== undefined) await ack()
    })
  }

  private enqueue(rt: SessionRuntime, task: () => Promise<void>): void {
    rt.tail = rt.tail.then(task).catch((error) => {
      this.onError(`[project-bot] 出站处理失败：${error instanceof Error ? error.message : String(error)}`)
    })
  }
}
