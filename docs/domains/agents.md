# Agent 注册表、工具白名单与会话工具面（现行事实）

> 本文是该功能域**现行状态**的权威描述（2026-09-10 自 AGENTS.md 拆出）；改动该域时同步本文。「为什么这样设计」的决策考古见 `docs/superpowers/specs/archive/`。

## 注册表与存储

Agent 注册表：UI 管理（**设置面板 → Agent 工具箱 → Agents**，创建/编辑/删除，编辑/新建内联展开）+ YAML 首启导入（`roles_yaml_imported` 一次性标记）；存储域 `dsh_agent_toolkit`（表 `agents` + `meta`），schema 与 domain 布局的单一来源在 `src/agents/store.ts`。卡片流按 `createdAt` 升序渲染（服务端排序：main 恒置顶只读、无编辑/删除按钮；内置卡带「内置」徽标且不渲染删除按钮；存量缺时间戳记录经 `agents_timestamps_backfilled` 一次性按 id 序回填）；删除名下有 Bot 的角色返回 409 `{ error, bots }`（前端提示 Bot 数量），保存/删除成功 toast（已知收窄：设计稿的「离开编辑区前二次确认未保存修改」未实现，2026-09-17 计划有意收窄，用户确认记录不实现）。内置 explorer 默认携带只读白名单 10 个（旧 5 个派生 + web_search/todo_write/job_list/job_output/skill），general 默认显式 preset 面 20 个（不含 team_delegate/run_code），存量仍是旧默认值的 builtin 记录经 meta 标记 `builtin_tools_recatalog_migrated` 一次性条件迁移（用户改过的跳过）；Agents 页工具区块为「不限制 / 自定义白名单」radio 二选一（不限制 = 省略 tools 字段），deny 语义不存在。飞书 Bot 列表也并入本页各 Agent 卡片（见 [feishu.md](feishu.md)）。

## 工具名册与白名单求交

`/tools` 名册 = 动态枚举 agent-team standing 面（`agents/tool-catalog.ts`，agentPresets 缺席/枚举失败回退 `NATIVE_TOOL_NAMES` 兜底）；存量自定义白名单一次性并入「preset 面 − 内置常量」差集（`meta` 表 `tools_preset_catalog_migrated` 标记，幂等；内置角色只 widen，枚举失败下次启动重试）；白名单两条生效路径：bot 会话经 `channels/agent-setup.ts` 与该会话真实可见面求交、未知名 warn-drop、空交集抛错（不再抛 unknown global tools）；委派侧（0.2.1 已无 `toolFilter` 请求字段）在 `delegate/role-composition.ts` 的 `agent/created` 监听器里与**子会话真实可见面**求交后对子 scope `tools.restrict({ allow })`（未知名与 run_code warn-drop；空交集 fail-closed 为无工具；`role.tools` 省略 = 不限制），详见 [delegation.md](delegation.md)。


工具名读取统一走 `src/shared/tool-surface.ts`：旧宿主存在 `tools.schemas(scope)` 时优先读取其 `{ name }[]`；仅当旧接口缺席时使用 0.3.0 `tools.getAll(scope)`，每项读取 `tool.name`（不是 `definition.name`）。两者都缺席是能力缺失、响亮失败，不返回空表或内置常量；`ToolRegistryUnavailableError` 原样透传。Agents 名册的 preset 枚举按能力分支：`standingKeyFor` → 「无 schemas 且有 `acquireScope`」租约（同一同步读取的 try/finally 中释放，成功/异常都 `await lease[Symbol.asyncDispose]()`）→ 常量 fallback；工具根缺失/组合错误不吞。
## 内置 preset 自动生成

启动时经宿主 registry 声明式注册 preset `agent-team`（dsh 0.1.7 起文件根扫描协议删除，preset 全走 registry）：`agentPresets.readDocument(source)` 读源 preset composition（Loader 方言 plugins 列表 YAML 文本）→ `disableSubagentRows` 文本级禁用 subagent 工具族 4 行（整行锚点精确匹配防前缀误中，块内已有 `disabled:` 则跳过，幂等；`tool-subagent-list-agents` 在新版宿主可能已合并缺席，标为允许缺席且缺席不告警，其余必需锚点缺失仍 warn 并跳过）→ Entry YAML 兼容解析（旧宿主存在 `entryListSchema` 时优先 `js-yaml.load(..., { schema: entryListSchema })`；仅旧接口缺席时使用 0.3.0 `parseEntryYaml(content)`，原生支持 YAML 1.2 core schema 与 `!!js`）→ `agentPresets.register({ id, name, description, plugins })` 声明注册，注册生命周期接 `ctx.effect`（插件卸载/HMR 重组时宿主自动注销，无文件残留；0.1.5 时代的写入首个 trust=user root、`.generated-by` 标记目录保护与 `agent-bot` legacy 清理已随之删除）。`agentPresets` 为可选服务经 ctx.get 读取，缺席静默跳过（无 subagent/team_delegate 竞争问题）；id 非法、读源失败、解析失败均 warn 降级跳过，不影响插件其余功能。实现与测试在 `src/agents/team-preset.ts`。

## 会话创建与工具面（setup / scope / restrict）

内存 setup 建会话：`ctx.agents.create` + `setup` 建实时 agent；基础工具行（persona/instructions/shell/fs/fs-search）由 `tool-scope.ts` 的 standing scope 一次性挂载（祖先 scope 层），`setupAgentScope` 在 setup 里 join（`bindScopeParent`）后叠 persona/tools 白名单。bot 会话例外（preset 优先 joiner，`scope-joiner.ts` `createScopeJoiner`）：挂 `agent-team` preset（`agentTeamPreset.id`；`enabled: false` 时不下达 id、直接走 standing scope）mount 成功即挂、失败 warn 回退 `BASIC_TOOLS` standing scope；preset standing mount 父链让宿主 `composeFrom` 认父，bot 会话委派子会话继承同一 agent-team 工具面（角色白名单求交底面随 preset 从 bot 最小面变为 agent-team 面，委派子会话继承 agent-team preset 后在子 scope 按该面求交并 restrict（`delegate/role-composition.ts`））。**restrict 只能过滤继承面（global + 祖先 scope 层），own 层（agentCtx 直挂）的名字既不可 restrict 也不受 restrict 影响**——直挂后 restrict 白名单会抛 unknown global tools（2026-09-03 第二起"fake 单测掩盖宿主语义"事故，第一起是未声明包的 tsx 兜底）。
