import { describe, expect, test } from 'vitest'
import {
  formatToolCall,
  formatToolResult,
  formatToolResultNotice,
  isInteractiveTool,
  type ToolCallView,
  type ToolResultView,
} from './tool-presenter.ts'

function call(name: string, args: unknown): ToolCallView {
  return { name, arguments: args }
}

function result(overrides: Partial<ToolResultView> = {}): ToolResultView {
  return { status: 'success', showDetail: true, maxChars: 200, ...overrides }
}

function lines(entry: string): string[] {
  return entry.split('\n')
}

function headOf(entry: string): string {
  return lines(entry)[0]!
}

function summaryOf(entry: string): string {
  return lines(entry)[1]?.replace(/^　/, '') ?? ''
}

describe('工具分类与运行条目', () => {
  const cases: { name: string; args: unknown; action: string; object?: string }[] = [
    { name: 'read', args: { path: 'src/channels/outbound.ts' }, action: '读取文件', object: 'src/channels/outbound.ts' },
    { name: 'write', args: { path: 'notes.txt' }, action: '写入文件', object: 'notes.txt' },
    { name: 'edit', args: { path: 'src/index.ts' }, action: '编辑文件', object: 'src/index.ts' },
    { name: 'read_image', args: { path: 'docs/image.png' }, action: '读取图片', object: 'docs/image.png' },
    { name: 'glob', args: { pattern: '**/*.ts', path: 'src' }, action: '查找文件', object: '**/*.ts' },
    { name: 'grep', args: { pattern: 'TODO', path: 'src' }, action: '搜索代码', object: 'TODO' },
    { name: 'bash', args: { command: 'pnpm test', cwd: 'packages/toolkit' }, action: '执行命令', object: 'pnpm test' },
    { name: 'pwsh', args: { command: 'Get-ChildItem' }, action: '执行命令', object: 'Get-ChildItem' },
    { name: 'web_search', args: { queries: ['dsh plugin', 'feishu card'] }, action: '网页搜索', object: 'dsh plugin' },
    { name: 'web_fetch', args: { url: 'https://example.com/a/b?q=1' }, action: '抓取网页', object: 'example.com' },
    { name: 'team_delegate', args: { role: 'reviewer', task: '检查出站实现' }, action: '委派任务', object: 'reviewer' },
    { name: 'todo_write', args: { todos: [{ content: 'a' }, { content: 'b' }] }, action: '更新清单', object: '2 项' },
    { name: 'job_list', args: {}, action: '查询任务' },
    { name: 'job_output', args: { job_id: 'job-1' }, action: '查询任务', object: 'job-1' },
    { name: 'skill', args: { name: 'tdd' }, action: '加载技能', object: 'tdd' },
  ]

  for (const item of cases) {
    test(`${item.name} 使用中文动作与关键对象`, () => {
      const entry = formatToolCall(call(item.name, item.args))
      expect(entry.startsWith('⏳ ')).toBe(true)
      expect(headOf(entry)).toContain(`**${item.action}**`)
      if (item.object !== undefined) expect(entry).toContain(item.object)
      expect(entry).not.toContain('{')
      expect(entry).not.toContain('"path"')
      for (const line of lines(entry).slice(1)) expect(line.startsWith('　')).toBe(true)
    })
  }

  test('web_fetch 只展示主机名与路径摘要', () => {
    const entry = formatToolCall(call('web_fetch', { url: 'https://example.com/a/b?token=SECRET' }))
    expect(entry).toContain('example.com/a/b')
    expect(entry).not.toContain('token=SECRET')
  })

  test('别名映射到同一语义动作', () => {
    expect(formatToolCall(call('fs_read', { path: 'x.ts' }))).toContain('**读取文件**')
    expect(formatToolCall(call('read_file', { path: 'x.ts' }))).toContain('**读取文件**')
    expect(formatToolCall(call('fs_write', { path: 'x.ts' }))).toContain('**写入文件**')
    expect(formatToolCall(call('fs_edit', { path: 'x.ts' }))).toContain('**编辑文件**')
    expect(formatToolCall(call('fs_search', { pattern: 'x' }))).toContain('**搜索代码**')
    expect(formatToolCall(call('shell', { command: 'ls -la' }))).toContain('**执行命令**')
    expect(formatToolCall(call('run_code', { code: 'print(1)' }))).toContain('**执行代码**')
  })

  test('未知工具只展示原始工具名，不展示参数', () => {
    const entry = formatToolCall(call('mystery_tool', { path: '/secret/path', apiKey: 'SECRET-VALUE' }))
    expect(entry.startsWith('⏳ ')).toBe(true)
    expect(entry).toContain('mystery_tool')
    expect(entry).not.toContain('/secret/path')
    expect(entry).not.toContain('SECRET-VALUE')
    expect(entry).not.toContain('{')
  })

  test('结果条目只改变状态与摘要，不改变工具对象', () => {
    const toolCall = call('read', { path: 'src/channels/outbound.ts' })
    const runningHead = headOf(formatToolCall(toolCall)).replace(/^⏳ /, '')
    const ok = formatToolResult(toolCall, result({ status: 'success', text: '读取完成' }))
    const failed = formatToolResult(toolCall, result({ status: 'error', reason: '权限不足' }))
    const cancelled = formatToolResult(toolCall, result({ status: 'cancelled' }))
    expect(headOf(ok)).toBe(`✅ ${runningHead}`)
    expect(headOf(failed)).toBe(`❌ ${runningHead}`)
    expect(headOf(cancelled)).toBe(`— ${runningHead}`)
    expect(summaryOf(ok)).toBe('读取完成')
    expect(summaryOf(failed)).toBe('权限不足')
    expect(summaryOf(cancelled)).toBe('已取消')
  })

  test('命令调用带工作目录时第二行展示 cwd', () => {
    const entry = formatToolCall(call('bash', { command: 'pnpm test', cwd: 'packages/toolkit' }))
    expect(summaryOf(entry)).toBe('工作目录：packages/toolkit')
  })

  test('委派条目优先使用 description 而非完整 prompt', () => {
    const entry = formatToolCall(call('team_delegate', {
      role: 'reviewer',
      description: '检查出站实现',
      prompt: '请详细检查出站实现的全部边界情况，并把完整报告写入子会话。'.repeat(5),
    }))
    expect(entry).toContain('reviewer · 检查出站实现')
    expect(entry).not.toContain('请详细检查')
  })
})

describe('安全降级与截断', () => {
  const unsafeArgs: unknown[] = ['{bad json', {}, ['a', 'b'], null, undefined, { foo: 'bar' }, 42]
  for (const args of unsafeArgs) {
    test(`损坏/缺失参数安全降级：${JSON.stringify(args)}`, () => {
      const entry = formatToolCall(call('read', args))
      expect(entry.startsWith('⏳ ')).toBe(true)
      expect(entry).toContain('**读取文件**')
      expect(entry).not.toContain('{bad json')
      expect(entry).not.toContain('foo')
      expect(entry).not.toContain('{')
    })
  }

  test('交互工具识别', () => {
    expect(isInteractiveTool('ask_user_question')).toBe(true)
    expect(isInteractiveTool('exit_plan_mode')).toBe(true)
    expect(isInteractiveTool('read')).toBe(false)
    expect(isInteractiveTool('shell')).toBe(false)
  })

  test('参数中的图片、链接与控制字符不形成富文本或额外段落', () => {
    const entry = formatToolCall(call('read', { path: 'src/![x](https://evil.test/a.png)\n\n# 标题\u0007' }))
    expect(entry).not.toContain('![')
    expect(entry).not.toContain('](')
    expect(entry).not.toContain('\n\n')
    expect(entry).not.toContain('\u0007')
    expect(lines(entry)).toHaveLength(1)
  })

  test('结果文本中的链接、控制字符被中和且空白压平', () => {
    const entry = formatToolResult(
      call('mystery_tool', {}),
      result({ text: 'line1\n\nline2\u0007 [click](https://evil.test)' }),
    )
    expect(entry).not.toContain('](')
    expect(entry).not.toContain('\u0007')
    expect(entry).not.toContain('\n\n')
    expect(summaryOf(entry)).toBe('line1 line2 ［click］（https://evil.test）')
    expect(lines(entry)).toHaveLength(2)
  })

  test('长命令截断为 100 字符并追加省略号', () => {
    const command = 'x'.repeat(120)
    const entry = formatToolCall(call('bash', { command }))
    expect(entry).toContain(`${'x'.repeat(100)}…`)
    expect(entry).not.toContain('x'.repeat(101))
  })

  test('搜索词截断为 60 字符并追加省略号', () => {
    const query = 'q'.repeat(80)
    const entry = formatToolCall(call('grep', { pattern: query }))
    expect(entry).toContain(`${'q'.repeat(60)}…`)
    expect(entry).not.toContain('q'.repeat(61))
  })

  test('长路径压缩中间目录并保留文件名', () => {
    const filename = 'target-file.ts'
    const longPath = `packages/${'nested/'.repeat(20)}${filename}`
    const entry = formatToolCall(call('read', { path: longPath }))
    expect(entry).toContain(filename)
    expect(entry).toContain('…')
    expect(entry).not.toContain(longPath)
  })

  test('关键对象保留命令、路径与正则的原始字符', () => {
    const filterCommand = formatToolCall(call('bash', { command: "pnpm test -- --filter='a(b)'" }))
    expect(filterCommand).toContain("pnpm test -- --filter='a(b)'")

    const redirect = formatToolCall(call('bash', { command: 'echo hi > out.txt' }))
    expect(redirect).toContain('echo hi > out.txt')

    const notEqual = formatToolCall(call('bash', { command: 'cmd != other' }))
    expect(notEqual).toContain('cmd != other')

    const angle = formatToolCall(call('bash', { command: 'echo <x>' }))
    expect(angle).toContain('echo <x>')

    const pattern = formatToolCall(call('grep', { pattern: 'a(b)' }))
    expect(pattern).toContain('a(b)')

    const bracketPath = formatToolCall(call('read', { path: 'src/[id]/page.tsx' }))
    expect(bracketPath).toContain('src/[id]/page.tsx')

    const windowsPath = formatToolCall(call('read', { path: 'C:\\Program Files (x86)\\tool.exe' }))
    expect(windowsPath).toContain('C:\\Program Files (x86)\\tool.exe')
  })

  test('白名单外敏感字段不出现', () => {
    const entry = formatToolCall(
      call('read', {
        path: 'safe.ts',
        token: 'TOKEN-VALUE',
        headers: { authorization: 'AUTH-VALUE' },
        apiKey: 'KEY-VALUE',
      }),
    )
    for (const secret of ['TOKEN-VALUE', 'AUTH-VALUE', 'KEY-VALUE', 'token', 'headers', 'apiKey']) {
      expect(entry).not.toContain(secret)
    }
  })

  test('命令环境变量等非白名单字段不出现', () => {
    const entry = formatToolCall(call('bash', { command: 'echo hi', env: { TOKEN: 'ENV-SECRET' }, cwd: '/work' }))
    expect(entry).not.toContain('ENV-SECRET')
    expect(entry).not.toContain('env')
  })
})

describe('结果摘要与终态提示', () => {
  test('error 优先使用 reason，无 reason 才用安全文本', () => {
    const withReason = formatToolResult(
      call('read', { path: 'a.ts' }),
      result({ status: 'error', reason: 'reason-value', text: 'text-value' }),
    )
    expect(withReason).toContain('reason-value')
    expect(withReason).not.toContain('text-value')

    const withoutReason = formatToolResult(
      call('read', { path: 'a.ts' }),
      result({ status: 'error', text: 'text-value' }),
    )
    expect(withoutReason).toContain('text-value')
  })

  test('showDetail=false 只展示类别完成语或失败语', () => {
    const ok = formatToolResult(
      call('read', { path: 'a.ts' }),
      result({ status: 'success', text: 'SECRET DETAIL', reason: 'SECRET REASON', showDetail: false }),
    )
    expect(summaryOf(ok)).toBe('读取完成')
    expect(ok).not.toContain('SECRET DETAIL')
    expect(ok).not.toContain('SECRET REASON')

    const failed = formatToolResult(
      call('bash', { command: 'false' }),
      result({ status: 'error', text: 'SECRET DETAIL', reason: 'SECRET REASON', showDetail: false }),
    )
    expect(summaryOf(failed)).toBe('执行失败')
    expect(failed).not.toContain('SECRET DETAIL')
    expect(failed).not.toContain('SECRET REASON')
  })

  test('空文本回退为类别完成语/失败语', () => {
    const ok = formatToolResult(call('read', { path: 'a.ts' }), result({ status: 'success', text: '   ' }))
    expect(summaryOf(ok)).toBe('读取完成')

    const failed = formatToolResult(call('read', { path: 'a.ts' }), result({ status: 'error', text: '' }))
    expect(summaryOf(failed)).toBe('读取失败')
  })

  test('未知工具成功文本仍压平空白并按 maxChars 截断', () => {
    const flattened = formatToolResult(
      call('mystery_tool', {}),
      result({ text: '  a\n\n b\t c  ' }),
    )
    expect(summaryOf(flattened)).toBe('a b c')

    const truncated = formatToolResult(
      call('mystery_tool', {}),
      result({ text: 'x'.repeat(50), maxChars: 10 }),
    )
    expect(summaryOf(truncated)).toBe(`${'x'.repeat(10)}…`)
  })

  test('已知工具成功只展示类别完成语，不泄露宿主正文', () => {
    const cases = [
      {
        name: 'read',
        args: { path: 'src/channels/outbound.ts' },
        body: 'export class Outbound {\n  // FILE-CONTENT-SECRET\n}',
        completion: '读取完成',
      },
      {
        name: 'grep',
        args: { pattern: 'needle' },
        body: 'src/channels/outbound.ts:118:FILE-CONTENT-SECRET',
        completion: '搜索完成',
      },
      {
        name: 'glob',
        args: { pattern: '**/*.ts' },
        body: 'src/channels/outbound.ts\nsrc/channels/tool-presenter.ts',
        completion: '查找完成',
      },
      {
        name: 'web_fetch',
        args: { url: 'https://example.com/report' },
        body: '<html><body>FETCHED-BODY-SECRET</body></html>',
        completion: '抓取完成',
      },
      {
        name: 'team_delegate',
        args: { role: 'reviewer', description: '检查出站实现' },
        body: 'DELEGATE-REPORT-SECRET：子会话完整报告',
        completion: '委派完成',
      },
    ]
    for (const item of cases) {
      const entry = formatToolResult(call(item.name, item.args), result({ status: 'success', text: item.body }))
      expect(summaryOf(entry)).toBe(item.completion)
      expect(entry).not.toContain(item.body)
      expect(entry).not.toContain('SECRET')
    }
  })

  test('命令成功不展示 stdout，只显示退出码 0 或完成语', () => {
    const withZero = formatToolResult(
      call('bash', { command: 'ls' }),
      result({ text: 'file-a\nfile-b\n[exit code: 0]' }),
    )
    expect(summaryOf(withZero)).toBe('退出码 0')
    expect(withZero).not.toContain('file-a')

    const withoutMarker = formatToolResult(
      call('bash', { command: 'ls' }),
      result({ text: 'file-a\nfile-b' }),
    )
    expect(summaryOf(withoutMarker)).toBe('执行完成')
    expect(withoutMarker).not.toContain('file-a')
  })

  test('命令尾部非零退出标记即使 isError=false 也判失败并显示退出码', () => {
    const entry = formatToolResult(
      call('bash', { command: 'false' }),
      result({ status: 'success', text: 'failing\n[exit code: 3]' }),
    )
    expect(headOf(entry)).toContain('❌')
    expect(summaryOf(entry)).toBe('退出码 3')

    const pwsh = formatToolResult(
      call('pwsh', { command: 'false' }),
      result({ status: 'success', text: 'out\n[stderr]\nerr\n[exit code: 1]' }),
    )
    expect(headOf(pwsh)).toContain('❌')
    expect(summaryOf(pwsh)).toBe('退出码 1')

    const shell = formatToolResult(
      call('shell', { command: 'false' }),
      result({ status: 'success', text: '[exit code: 7]' }),
    )
    expect(summaryOf(shell)).toBe('退出码 7')
  })

  test('截断预算很小时仍显示尾部退出状态', () => {
    const entry = formatToolResult(
      call('bash', { command: 'false' }),
      result({ status: 'success', text: 'failing body that is long\n[exit code: 3]', maxChars: 5 }),
    )
    expect(summaryOf(entry)).toBe('退出码 3')
    expect(entry).not.toContain('failing')
  })

  test('超时与信号终止判失败并显示短状态', () => {
    const timeout = formatToolResult(
      call('bash', { command: 'sleep 1' }),
      result({ status: 'success', text: '(no output)\n[timed out after 100ms]\n[exit code: null]' }),
    )
    expect(headOf(timeout)).toContain('❌')
    expect(summaryOf(timeout)).toBe('执行超时')

    const signal = formatToolResult(
      call('bash', { command: 'sleep 1' }),
      result({ status: 'success', text: 'killed\n[killed by signal: SIGTERM]' }),
    )
    expect(headOf(signal)).toContain('❌')
    expect(summaryOf(signal)).toBe('被信号 SIGTERM 终止')
  })

  test('isError=true 仍为权威：即使尾部是 exit code 0 也判失败', () => {
    const entry = formatToolResult(
      call('bash', { command: 'false' }),
      result({ status: 'error', reason: 'boom', text: 'out\n[exit code: 0]' }),
    )
    expect(headOf(entry)).toContain('❌')
    expect(summaryOf(entry)).toBe('boom')
  })

  test('notice 为单行短终态提示且不含参数 JSON', () => {
    const ok = formatToolResultNotice(call('read', { path: 'a.ts' }), result({ text: 'detail' }))
    expect(ok).not.toContain('\n')
    expect(ok.startsWith('✅ ')).toBe(true)
    expect(ok).toContain('读取完成')
    expect(ok).toContain('a.ts')
    expect(ok).not.toContain('{')
    expect(ok).not.toContain('"path"')

    const failed = formatToolResultNotice(call('bash', { command: 'false' }), result({ status: 'error', reason: 'boom' }))
    expect(failed).not.toContain('\n')
    expect(failed.startsWith('❌ ')).toBe(true)
    expect(failed).toContain('执行失败')
    expect(failed).toContain('boom')

    const textFallback = formatToolResultNotice(call('bash', { command: 'false' }), result({ status: 'error', text: 'safe text' }))
    expect(textFallback).toContain('safe text')

    const longReason = 'r'.repeat(100)
    const truncated = formatToolResultNotice(
      call('bash', { command: 'false' }),
      result({ status: 'error', reason: longReason }),
    )
    expect(truncated).toContain(`${'r'.repeat(60)}…`)
    expect(truncated).not.toContain('r'.repeat(61))
  })

  test('showDetail=false 的 notice 不含 result reason/text', () => {
    const failed = formatToolResultNotice(
      call('bash', { command: 'false' }),
      result({ status: 'error', text: 'SECRET DETAIL', reason: 'SECRET REASON', showDetail: false }),
    )
    expect(failed).toBe('❌ 执行失败 · `false`')
    expect(failed).not.toContain('SECRET')

    const ok = formatToolResultNotice(
      call('bash', { command: 'true' }),
      result({ status: 'success', text: 'SECRET DETAIL', showDetail: false }),
    )
    expect(ok).toBe('✅ 执行完成 · `true`')
    expect(ok).not.toContain('SECRET')
  })

  test('未知工具 notice 不含参数对象', () => {
    const notice = formatToolResultNotice(
      call('mystery_tool', { path: '/secret/path' }),
      result({ text: 'detail' }),
    )
    expect(notice).not.toContain('\n')
    expect(notice).toContain('mystery_tool')
    expect(notice).not.toContain('/secret/path')
    expect(notice).not.toContain('{')
  })

  test('命令非零退出的 notice 展示短状态而非 stdout', () => {
    const notice = formatToolResultNotice(
      call('bash', { command: 'false' }),
      result({ status: 'success', text: 'failing body\n[exit code: 3]' }),
    )
    expect(notice.startsWith('❌ ')).toBe(true)
    expect(notice).toContain('执行失败')
    expect(notice).toContain('退出码 3')
    expect(notice).not.toContain('failing body')
  })
})
