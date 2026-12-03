import { describe, expect, test, vi } from 'vitest'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import {
  createSessionTitleRecovery,
  type SessionTitleRecoverySnapshot,
  type SessionTitleRecoveryService,
} from './session-title-recovery.ts'

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

function fakeSession(id: string): Session {
  return { header: { id } } as unknown as Session
}

const headerEvent = { type: 'request/header' } as unknown as SessionEvent
const turnEvent = { type: 'turn/start' } as unknown as SessionEvent

function snapshot(kind: string): SessionTitleRecoverySnapshot {
  return { source: { kind } }
}

interface HarnessOptions {
  maxAttempts?: number
  owns?: (sessionId: string) => boolean
  get?: (session: Session) => SessionTitleRecoverySnapshot | undefined
  refresh?: (session: Session, signal?: AbortSignal) => Promise<SessionTitleRecoverySnapshot | undefined>
}

function harness(options: HarnessOptions = {}) {
  const debug: Array<{ event: string; [key: string]: unknown }> = []
  const warn = vi.fn()
  const get = vi.fn(options.get ?? (() => undefined))
  const refresh = vi.fn(options.refresh ?? (async () => snapshot('provider')))
  const service: SessionTitleRecoveryService = { get, refresh }
  const sessionTitle = vi.fn(() => service)
  const recovery = createSessionTitleRecovery({
    ownsSession: options.owns ?? (() => true),
    sessionTitle,
    maxAttempts: options.maxAttempts ?? 2,
    debugLog: (event) => { debug.push(event) },
    warn,
  })
  return { recovery, debug, warn, get, refresh, sessionTitle }
}

function results(debug: Array<{ event: string; result?: unknown }>): unknown[] {
  return debug.map((event) => event.result)
}

describe('createSessionTitleRecovery', () => {
  test('非自有会话与非 request/header 事件忽略', async () => {
    const foreign = harness({ owns: () => false })
    foreign.recovery.handleSessionEvent(fakeSession('foreign'), headerEvent)
    await flush()
    expect(foreign.get).not.toHaveBeenCalled()
    expect(foreign.refresh).not.toHaveBeenCalled()

    const nonHeader = harness()
    nonHeader.recovery.handleSessionEvent(fakeSession('s1'), turnEvent)
    await flush()
    expect(nonHeader.get).not.toHaveBeenCalled()
    expect(nonHeader.refresh).not.toHaveBeenCalled()
  })

  test('首个 header 启动且重复 header 不重入', async () => {
    let release!: (value: SessionTitleRecoverySnapshot) => void
    const pending = new Promise<SessionTitleRecoverySnapshot>((resolve) => { release = resolve })
    const h = harness({ refresh: () => pending })
    const session = fakeSession('s1')

    h.recovery.handleSessionEvent(session, headerEvent)
    h.recovery.handleSessionEvent(session, headerEvent)
    h.recovery.handleSessionEvent(session, headerEvent)
    await flush()
    expect(h.refresh).toHaveBeenCalledTimes(1)

    release(snapshot('provider'))
    await vi.waitFor(() => { expect(results(h.debug)).toContain('success') })

    h.recovery.handleSessionEvent(session, headerEvent)
    await flush()
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })

  test('首次异常第二次 provider 成功', async () => {
    let calls = 0
    const h = harness({
      refresh: async () => {
        calls += 1
        if (calls === 1) throw new Error('transient')
        return snapshot('provider')
      },
    })
    h.recovery.handleSessionEvent(fakeSession('s1'), headerEvent)

    await vi.waitFor(() => { expect(results(h.debug)).toContain('success') })
    expect(h.refresh).toHaveBeenCalledTimes(2)
    expect(results(h.debug)).toEqual(['start', 'retry', 'success'])
    expect(h.warn).not.toHaveBeenCalled()
  })

  test('第一次 provider 成功不重试', async () => {
    const h = harness()
    h.recovery.handleSessionEvent(fakeSession('s1'), headerEvent)

    await vi.waitFor(() => { expect(results(h.debug)).toContain('success') })
    expect(h.refresh).toHaveBeenCalledTimes(1)
    expect(results(h.debug)).toEqual(['start', 'success'])
  })

  test('provider 或 user 标题跳过', async () => {
    for (const kind of ['provider', 'user']) {
      const h = harness({ get: () => snapshot(kind) })
      h.recovery.handleSessionEvent(fakeSession('s1'), headerEvent)
      await flush()
      expect(h.refresh).not.toHaveBeenCalled()
      expect(h.get).toHaveBeenCalledTimes(1)
      expect(h.debug).toHaveLength(1)
      expect(h.debug[0]).toMatchObject({ event: 'title-recovery', result: 'skipped', titleSource: kind })
    }
  })

  test('fallback 或 undefined 返回不做无效重试', async () => {
    for (const value of [snapshot('fallback'), undefined]) {
      const h = harness({ refresh: async () => value })
      h.recovery.handleSessionEvent(fakeSession('s1'), headerEvent)
      await vi.waitFor(() => { expect(results(h.debug)).toContain('skipped') })
      expect(h.refresh).toHaveBeenCalledTimes(1)
      expect(h.warn).not.toHaveBeenCalled()
    }
  })

  test('永久异常严格受 maxAttempts 限制', async () => {
    const h = harness({
      maxAttempts: 2,
      refresh: async () => { throw new Error('provider down') },
    })
    h.recovery.handleSessionEvent(fakeSession('s1'), headerEvent)

    await vi.waitFor(() => { expect(h.warn).toHaveBeenCalledTimes(1) })
    expect(h.refresh).toHaveBeenCalledTimes(2)
    const failed = h.debug.find((event) => event.result === 'failed')
    expect(failed).toMatchObject({ event: 'title-recovery', result: 'failed', attempt: 2, sessionId: 's1' })
  })

  test('titleMaxAttempts 为 0 完全停用', async () => {
    const h = harness({ maxAttempts: 0 })
    h.recovery.handleSessionEvent(fakeSession('s1'), headerEvent)
    await flush()
    expect(h.sessionTitle).not.toHaveBeenCalled()
    expect(h.refresh).not.toHaveBeenCalled()
  })

  test('cancel 与 dispose 中止且不在 reject 后重试', async () => {
    // cancel: aborts the in-flight signal, and dispose waits for the rejected task.
    let cancelSignal: AbortSignal | undefined
    let rejectCancelled!: (error: Error) => void
    const cancelled = harness({
      refresh: (_session, abortSignal) => {
        cancelSignal = abortSignal
        return new Promise((_resolve, reject) => { rejectCancelled = reject })
      },
    })
    cancelled.recovery.handleSessionEvent(fakeSession('s1'), headerEvent)
    await vi.waitFor(() => { expect(cancelled.refresh).toHaveBeenCalledTimes(1) })

    cancelled.recovery.cancel('s1')
    expect(cancelSignal?.aborted).toBe(true)
    let cancelDisposeSettled = false
    const cancelDispose = cancelled.recovery.dispose().then(() => { cancelDisposeSettled = true })
    await flush()
    expect(cancelDisposeSettled).toBe(false)
    rejectCancelled(new Error('aborted'))
    await cancelDispose
    expect(cancelled.refresh).toHaveBeenCalledTimes(1)
    expect(cancelled.warn).not.toHaveBeenCalled()

    // dispose: aborts its own in-flight task and waits for settlement.
    let disposeSignal: AbortSignal | undefined
    let rejectDisposed!: (error: Error) => void
    const disposed = harness({
      refresh: (_session, abortSignal) => {
        disposeSignal = abortSignal
        return new Promise((_resolve, reject) => { rejectDisposed = reject })
      },
    })
    disposed.recovery.handleSessionEvent(fakeSession('s2'), headerEvent)
    await vi.waitFor(() => { expect(disposed.refresh).toHaveBeenCalledTimes(1) })

    let disposeSettled = false
    const disposing = disposed.recovery.dispose().then(() => { disposeSettled = true })
    expect(disposeSignal?.aborted).toBe(true)
    await flush()
    expect(disposeSettled).toBe(false)
    rejectDisposed(new Error('disposed'))
    await disposing
    expect(disposed.refresh).toHaveBeenCalledTimes(1)
    expect(disposed.warn).not.toHaveBeenCalled()
  })

  test('失败日志不泄露错误消息正文', async () => {
    const leaked = 'USER_MESSAGE_BODY: please summarize my private notes'
    const error = new Error(leaked)
    error.name = 'TitleProviderError'
    const h = harness({
      maxAttempts: 1,
      refresh: async () => { throw error },
    })
    h.recovery.handleSessionEvent(fakeSession('s1'), headerEvent)

    await vi.waitFor(() => { expect(h.warn).toHaveBeenCalledTimes(1) })
    const failed = h.debug.find((event) => event.result === 'failed')
    expect(failed).toMatchObject({ event: 'title-recovery', result: 'failed', attempt: 1, sessionId: 's1', errorName: 'TitleProviderError' })
    expect(failed).not.toHaveProperty('error')
    expect(JSON.stringify(h.debug)).not.toContain(leaked)
    expect(String(h.warn.mock.calls[0][0])).not.toContain(leaked)
    expect(String(h.warn.mock.calls[0][0])).toContain('TitleProviderError')
  })

  test('重试前发现 user 标题立即停止', async () => {
    let getCalls = 0
    const h = harness({
      get: () => {
        getCalls += 1
        return getCalls === 1 ? undefined : snapshot('user')
      },
      refresh: async () => { throw new Error('transient') },
    })
    h.recovery.handleSessionEvent(fakeSession('s1'), headerEvent)

    await vi.waitFor(() => { expect(results(h.debug)).toContain('skipped') })
    expect(h.refresh).toHaveBeenCalledTimes(1)
    expect(h.warn).not.toHaveBeenCalled()
    expect(h.debug.find((event) => event.result === 'skipped')).toMatchObject({ titleSource: 'user' })
  })
})
