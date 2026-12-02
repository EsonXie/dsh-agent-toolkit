import { expect, test, vi } from 'vitest'
import { setupDelegateClient } from './index.ts'

test('委派卡使用独立 locale 命名空间，不与宿主 agent-team 冲突', () => {
  const registered = new Set<string>(['agent-team'])
  const register = vi.fn((name: string) => {
    if (registered.has(name)) throw new Error(`locale namespace "${name}" already has locale "zh"`)
    registered.add(name)
  })
  const slotsRegister = vi.fn(() => () => {})
  const ctx = {
    effect: (fn: () => unknown) => {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    locale: { register, bind: () => () => '' },
    slots: { inject: (_name: string, callback: () => unknown) => callback(), register: slotsRegister },
    uiWorkspace: { openSession: vi.fn() },
  }
  expect(() => setupDelegateClient(ctx as never)).not.toThrow()
  expect(register).toHaveBeenCalledWith('agent-toolkit-delegate', expect.anything())
  expect(register).not.toHaveBeenCalledWith('agent-team', expect.anything())
  expect(slotsRegister).toHaveBeenCalledWith(
    expect.objectContaining({ locale: 'agent-toolkit-delegate' }),
    expect.anything(),
  )
})
