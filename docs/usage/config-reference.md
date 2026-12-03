# 配置参考

插件全部可调参数都在 `cordis.yml` 中按 id `dsh-agent-toolkit` 覆盖。修改配置触发 HMR 热替换，无需重启。

## 完整示例

```yaml
- id: dsh-agent-toolkit
  config:
    modules:
      feishu: true
      usage: true
    timezone: Asia/Shanghai
    provider: spawn
    toolName: team_delegate
    layers:
      - name: persona
        order: 10
        text: '...'
    rules:
      - match: { modelPattern: 'claude*' }
        overrides: { base: '...' }
    feishu:
      cardUpdateThrottleMs: 500
      cardMaxBytes: 26000
      cardPrintStep: 5
      processMaxBytes: 8000
      processPanelMode: mixed
      toolResults: true
      toolResultMaxChars: 200
      registerAppTimeoutMs: 600000
      processingReactionEmoji: OneSecond
      errorDetailMaxChars: 500
      injectSender: true
      approval: true
    agentTeamPreset:
      enabled: true
      id: agent-team
      source: standard
      name: Agent 团队
      description: '...'
```

## 顶层字段

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `modules.feishu` | boolean | `true` | 启用飞书 bots 模块。`false` 时不注册 bots API、面板 Agents 页的 Bot 列表降级为空（`project_bot` 存储域仍开启——agents 删除守卫需 Bot 计数） |
| `modules.usage` | boolean | `true` | 启用 token 用量模块。`false` 时不开 `token_usage` 域、不注册 `/token-usage` 命令 |
| `layers` | array | `[{ name: 'persona', order: 10, text: '' }]` | 语义化提示词分层，见 [prompt-layers.md](prompt-layers.md)。元素：`{name: string, order: number, text: string}` 皆必填（首启种子；若已用 UI 管理分层提示词，此后由存储域生效，此处仅在重置时作为默认值）。层结构固定：UI/API 仅可改 persona 文本，增删层/改名/改序被拒绝；`base` / `model-notes` 为保留层名不可占用 |
| `rules` | array | 内置 15 条规则 | 按模型匹配的覆盖/追加规则。元素：`{match: {provider?, model?, modelPattern?}, overrides?: Record<string,string>, append?: string}` |
| `timezone` | string | `Asia/Shanghai` | 用量按日/按小时聚合的时区（IANA 时区名） |
| `provider` | string | `spawn` | 委派用的 subagent provider 名 |
| `toolName` | string | `team_delegate` | 委派工具对模型的可见名。改名后浏览器半委派卡不再生效（按固定 key 注册），落回通用工具展示 |

## `feishu.*` 字段

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `feishu.cardUpdateThrottleMs` | number | `500` | 卡片流式更新节流间隔（毫秒） |
| `feishu.cardMaxBytes` | number | `26000` | 单张卡片真实 DSL 字节上限（含面板结构开销与 JSON 转义；飞书硬上限 30KB 留余量），超限自动拆卡，旧卡状态行定格 |
| `feishu.cardPrintStep` | number | `5` | 卡片打字机单次打印步长（越大越快），配合节流控制流式刷新观感 |
| `feishu.processMaxBytes` | number | `8000` | 单张卡片内过程区（思考 + 工具调用折叠面板）片段的原始 UTF-8 字节上限；超限定格旧卡并从已提交偏移在新卡续写，不省略前文，面板内容始终保持前缀追加 |
| `feishu.processPanelMode` | string | `mixed` | 过程区展示模式：`mixed` = 思考与工具调用合并为整 turn 一张折叠面板；`split` = 按 step 分两张面板，标题分别为「步骤 N · 思考」「步骤 N · 工具调用」。非法值回落 `mixed` 并记 warn |
| `feishu.toolResults` | boolean | `true` | 是否展示工具结果详情；`false` 时成功/失败状态仍原位更新，但只显示类别完成语/失败语，不附加结果正文（摘要压成一行并受 `feishu.toolResultMaxChars` 截断） |
| `feishu.toolResultMaxChars` | number | `200` | 工具结果摘要截断字符数（最小 1，超出追加省略号） |
| `feishu.titleMaxAttempts` | number | `2` | 飞书自有 bot 会话在首个 `request/header` 后显式刷新标题的最大尝试次数（非负整数，默认 2；仅 `refresh` 抛错才重试，其它返回即结束）。已有 `provider`/`user` 标题不刷新；最终失败保留 fallback 并记 warn。`0` 关闭主动恢复、保留宿主原生行为。详见 [飞书渠道](../domains/feishu.md) |
| `feishu.registerAppTimeoutMs` | number | `600000` | 扫码一键创建应用的轮询超时（毫秒，默认 10 分钟） |
| `feishu.processingReactionEmoji` | string | `OneSecond` | 「处理中」表情回复的 emoji_type |
| `feishu.errorDetailMaxChars` | number | `500` | 回传飞书的错误摘要最大字符数 |
| `feishu.imageUpload` | boolean | `true` | 本地路径图片上传飞书换 `img_key` 内嵌正显；`false` 时图片引用一律降级为纯文本（无 `im:resource` 权限的应用可关） |
| `feishu.injectSender` | boolean | `true` | 会话创建时注入「渠道 + 发起人 open_id」提示段（`dsh-agent-toolkit:channel:sender`），供 Agent 写多维表格人员字段等场景使用 |
| `feishu.approval` | boolean | `true` | bot 会话工具提权申请改由飞书审批卡片处理（仅会话发起人可点）。注意：存量飞书应用需在开发者后台补开「卡片回传」(card.action.trigger) 订阅，否则卡片按钮无响应、审批会一直挂起；如无法开启可将该项设为 `false` 回退 web 审批弹窗 |
| `feishu.questions` | boolean | `true` | bot 会话的 `ask_user_question` / plan 评审改由飞书问答卡片作答（仅会话发起人可答；见 [飞书渠道](../domains/feishu.md)）。注意：飞书应用需开启卡片回传订阅（同 `feishu.approval`），否则卡片按钮无响应、提问会一直挂起；如无法开启可将该项设为 `false` 回退 web 浏览器作答 |
| `feishu.permissionPreset` | string | `danger-full-access`（插件自带 cordis.patch.yml 默认） | bot 会话建账（create/冷 resume/web 存活接管）即应用的宿主权限预设名；`danger-full-access` = 完全权限、不再发起任何审批（审批卡路径不触发）。**安全警示**：任何能给 bot 发消息的人（含群聊 @ 它的成员）即获宿主完全文件/命令权限，建议仅私聊 bot 启用。回落宿主默认审批：在你的 profile/home `cordis.patch.yml` 用同 id 覆盖 config 且不写此键（patch 整行替换 config，不写即 `undefined` = 维持宿主默认审核） |
| `feishu.debugLog` | boolean | `true` | 生产调试日志总开关：出站卡片 op/close/replace/abandon 与流对账 reconcile/frame-stats 事件写 JSONL 文件（内容只记长度+首尾 20 字，不落全文） |
| `feishu.debugLogDir` | string | `''` | 调试日志目录（留空 = `~/.dsh/logs/feishu-debug/`；JSONL 按日滚动 `feishu-YYYY-MM-DD.jsonl`） |
| `feishu.debugLogRetentionDays` | number | `7` | 调试日志按文件日期保留天数，超出删除最旧 |

## `agentTeamPreset.*` 字段

Agent 团队 preset 自动生成（见 [agent-team-preset.md](agent-team-preset.md)）。启动时派生源 preset 的 composition、文本级禁用 subagent 工具族 4 行后写入首个 trust=user 的 preset root；无 presets 架构的旧宿主（如 rc2）下自动静默关闭。

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `agentTeamPreset.enabled` | boolean | `true` | 总开关。`false` 时启动不生成/刷新 preset |
| `agentTeamPreset.id` | string | `agent-team` | 生成的 preset id（即目录名）。须匹配 `^[a-z0-9][a-z0-9-]*$`，非法时记 warn 跳过 |
| `agentTeamPreset.source` | string | `standard` | 派生源 preset id，读其 composition 做文本级派生 |
| `agentTeamPreset.name` | string | `Agent 团队` | preset.yml 的显示名（roster 显示） |
| `agentTeamPreset.description` | string | `Agent 团队模式：禁用原生 subagent 工具族，委派统一走 team_delegate 团队角色` | preset.yml 的描述 |

## `schedule.*` 字段

定时任务（cron）模块（见 [cron-tasks.md](cron-tasks.md)）的执行参数。模块恒启用，不随 `modules.*` 门控。

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `schedule.runTimeoutMinutes` | number | `60` | 单次运行超时（分钟）：任务触发到 `whenIdle` 超过该时长未空闲即取消并记为失败（防失控任务永占重叠锁） |
| `schedule.runHistoryLimit` | number | `20` | 每任务运行历史环形保留条数，超出删最旧 |
| `schedule.permissionPreset` | string | `danger-full-access`（插件自带 cordis.patch.yml 默认） | 任务会话建账即应用的宿主权限预设名，语义与回落方式同 `feishu.permissionPreset`。**安全警示**：完全权限下任务文本（cron 表达式触发的提示词）即直接驱动宿主完全文件/命令操作，无任何审批拦截 |

## 注意事项

- **layers/rules 是整体替换**：配置了自己的 `layers` 或 `rules` 会完全替换内置默认值，不是合并。想保留默认行为需把默认内容一并写入。
- **激活期校验**：`layers`/`rules` 非法（空数组、层名重复、保留层名 `base`/`model-notes`、overrides 引用未定义层、match 全空、modelPattern 非法 glob）时插件激活直接失败并给出具体原因，见 [prompt-layers.md](prompt-layers.md)。
- **委派卡与 toolName 绑定**：见上表 `toolName` 行。
- **空 overrides 自动丢弃**：只写 `append` 的规则不需要（也不应）提供空 `overrides` 对象。
