import { expect, onTestFinished, test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountToolkitTestHost } from './host-composition.ts'

/** 宿主 testkit 已挂 executor 时必须复用，不能再注册第二个。 */
test('mountToolkitTestHost mounts when the host testkit already selected a tool executor', async () => {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })

  await expect(mountToolkitTestHost(ctx)).resolves.toBeUndefined()
})
