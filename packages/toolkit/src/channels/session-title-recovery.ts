import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { DebugSink } from './channel.ts'

export interface SessionTitleRecoverySnapshot {
  source: { kind: string }
}

export interface SessionTitleRecoveryService {
  get(session: Session): SessionTitleRecoverySnapshot | undefined
  refresh(session: Session, signal?: AbortSignal): Promise<SessionTitleRecoverySnapshot | undefined>
}

export interface SessionTitleRecovery {
  handleSessionEvent(session: Session, event: SessionEvent): void
  cancel(sessionId: string): void
  dispose(): Promise<void>
}

export function createSessionTitleRecovery(deps: {
  ownsSession(sessionId: string): boolean
  sessionTitle(): SessionTitleRecoveryService | undefined
  maxAttempts: number
  debugLog?: DebugSink
  warn(message: string): void
}): SessionTitleRecovery {
  interface SessionState {
    readonly controller: AbortController
    cancelled: boolean
  }

  const states = new Map<string, SessionState>()
  const tasks = new Set<Promise<void>>()
  let disposed = false

  const log = (
    result: 'start' | 'retry' | 'success' | 'failed' | 'skipped',
    sessionId: string,
    attempt: number,
    extra?: { titleSource?: string; errorName?: string },
  ): void => {
    deps.debugLog?.({ event: 'title-recovery', result, sessionId, attempt, ...extra })
  }

  const errorName = (error: unknown): string => {
    if (error instanceof Error) return error.name || error.constructor.name || 'Error'
    return typeof error === 'object' && error !== null ? error.constructor?.name || 'Error' : typeof error
  }

  const run = async (session: Session, sessionId: string, state: SessionState): Promise<void> => {
    for (let attempt = 1; attempt <= deps.maxAttempts; attempt += 1) {
      if (disposed || state.cancelled) return

      const service = deps.sessionTitle()
      if (!service) {
        log('skipped', sessionId, attempt)
        return
      }

      const currentKind = service.get(session)?.source.kind
      if (currentKind === 'provider' || currentKind === 'user') {
        log('skipped', sessionId, attempt, { titleSource: currentKind })
        return
      }

      log(attempt === 1 ? 'start' : 'retry', sessionId, attempt)

      try {
        const result = await service.refresh(session, state.controller.signal)
        if (disposed || state.cancelled) return
        if (result?.source.kind === 'provider') {
          log('success', sessionId, attempt, { titleSource: result.source.kind })
          return
        }
        log('skipped', sessionId, attempt, result ? { titleSource: result.source.kind } : undefined)
        return
      } catch (error) {
        if (disposed || state.cancelled) return
        if (attempt >= deps.maxAttempts) {
          const name = errorName(error)
          log('failed', sessionId, attempt, { errorName: name })
          deps.warn(`title recovery failed for session ${sessionId} after ${attempt} attempt(s): ${name}`)
          return
        }
      }
    }
  }

  return {
    handleSessionEvent(session, event) {
      if (disposed || deps.maxAttempts <= 0) return
      if (event.type !== 'request/header') return

      const sessionId = String(session.header.id)
      if (!deps.ownsSession(sessionId)) return
      if (states.has(sessionId)) return

      const state: SessionState = { controller: new AbortController(), cancelled: false }
      states.set(sessionId, state)

      let task: Promise<void>
      task = run(session, sessionId, state)
        .catch(() => undefined)
        .finally(() => { tasks.delete(task) })
      tasks.add(task)
    },

    cancel(sessionId) {
      const state = states.get(sessionId)
      if (!state) return
      state.cancelled = true
      state.controller.abort()
      states.delete(sessionId)
    },

    async dispose() {
      disposed = true
      for (const state of states.values()) {
        state.cancelled = true
        state.controller.abort()
      }
      states.clear()
      await Promise.allSettled([...tasks])
    },
  }
}
