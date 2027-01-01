# 更新日志（Changelog）

本文件按照 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 规范记录 **匹诺曹桌面（DSH Pinocchio）** 的公开版本变更，版本号遵循[语义化版本](https://semver.org/lang/zh-CN/)。

## [0.7.9] — 2027-01-02

### 重大变更与架构重构（Breaking / Changed）

- **升级最低宿主基线至 DeepSeek Harness `0.4.0-rc.2+`（全面清理 `0.2.2` / `0.3.0` 历史兼容回退）**：
  - **Workspace 环境模型与统一独占归属挂载（`lib/host-compat.js`、`index.js`、`lib/internal-workspaces.js`、`lib/orphan-session-patrol.js`、`lib/session-transfer.js`、`lib/session-trash.js`、`lib/workspace-relocate.js`、`lib/toaster-service.js`）**：新增 `readWorkspacePath(workspace, registry)` 经 `registry.environments.mainDirectory(ws.defaultEnvironmentId)` 解析工作区主目录（适配 `0.4.0` 移除 `Workspace.path`）与 `extractEnvironmentMainDir(env)` 驱动 `applyWorkspaceFrame` 同步处理 `workspace/follow` 新增的 `environment` / `environmentRemoved` 增量帧；新增事务型单归属挂载辅助函数 `attachSessionExclusive(targetWorkspace, sessionId, registry)` 并全仓替换全部裸 `attachSession` 调用，彻底适配 `0.4.0` 独占归属锁（`WORKSPACE_SESSION_OWNED`），迁移前先发现并解绑所有非目标所有者，目标挂载失败时原子回滚至原工作区。
  - **Sidechat 底层重构为 DSH `0.4.0` 原生 `sessionController.forkSession`（`lib/ai-sidechat-store.js`、`index.js`、`lib/orphan-session-patrol.js`、`lib/session-transfer.js`、`src/app.js`）**：创建侧边对话时若宿主已安装可选实验插件 `@deepseek-ai/dsh-client-ui-sidechat` 则优先复用 `ctx.sidechat.fork`（并通过 `sessionQuery.observeSession(..., { projectionMode: 'none' })` 补齐 `forkAtSeq` 且在 `finally` 释放观察句柄）；否则直接调用核心内置 `sessionController.forkSession` 写入原生 `meta: { origin: 'side', parentSession }`、采用 `cut: { kind: 'latest-started' }`（冷观察优先取 `persistedEventCount - 1` 规避合成封口偏移）并在挂载前后清空继承的 `inbox`、`todos`、`plan/mode`、`goal` 与设置标题；原生 `origin: 'side'` 会话自动隐藏于宿主左侧栏，全链路（创建、回收/恢复、孤儿巡查、主会话搬迁克隆）彻底去除 `temp` 工作区隔离并在搬迁中保留 `origin: 'side'` 与新 `parentSession`；「转正」对不可变 `origin: 'side'` 会话改为经 `sessionController.forkSession(..., { cut: { kind: 'latest-started' } })` 创建普通工作区会话（运行中或首轮未结束亦可转正），同步真实 `workspaceId` / `workspaceSnapshot` 与标题/摘要谱系，取消并携带 `stopActivity: true` 归档原侧边会话且持久化保持原记录 `archived: true` 与隐藏态，前端点击历史已转正条目自动打开 `promotedSessionId`。
  - **清理 `0.2.2` / `0.3.0` 旧兼容层并迁移 Cordis `:` 关联服务键（`lib/host-compat.js`、`lib/http-routes.js`、`lib/prism-service.js`、`src/ai/direct.js`、`src/core/pending-inbox.js`、`src/plugin/diagnostics.js` 及 8 个 `lib/` AI 服务）**：移除 `sessionController.modelCatalog`、`openWorkspacePath`、`connection.authenticatedUrl`、`connection.requestRejection`、旧 `ui.sessionStatus` 与点号服务键回退；HTTP 路由严格校验 WebServer 传入的 owner `peer`（缺失返回 `401`、非 owner 返回 `403`）；客户端全面切换至 Cordis `0.4.0` 冒号服务键 `remote:session` 与 `uiSession:sessionStatus`。
  - **测试基线更新**：兼容回归套件升级为 `test/dsh-0.4.0-compat.unit.mjs`（**24** 项检查，覆盖 Workspace 环境目录解析、`attachSessionExclusive` 迁移与原子回滚、`extractEnvironmentMainDir`、Sidechat 原生 `forkSession` / `persistedEventCount - 1` / 官方 `ctx.sidechat` + `sessionQuery` 句柄释放 / `forkSession` 分支转正与 `stopActivity: true` / `replaceMigrated` 保真、严格 owner `peer` 鉴权与 Cordis `:` 服务键）；同步迁移 19 个单测夹具与 `test/release-identity.unit.mjs` 至 DSH `0.4.0` 契约，`TZ=UTC node test/run.mjs full` 全部 **175/175** 通过。

## [0.7.8] — 2026-12-21

### 修复（Fixed）

- **修复后台只读 Agent 分章节中途被强杀且进度条永久卡死在「划分中」的缺陷**：
  - **消除后台会话切模型改写全局默认模型与触发 HMR 热重载（`lib/host-compat.js`、`index.js`、`lib/ai-phase-service.js`、`lib/prism-service.js`、`lib/toaster-service.js`、`lib/upstream-service.js`、`lib/ai-sidechat-store.js`）**：新增 `selectSessionLocalModel`，优先经 `agents.get(sessionId)` / `sessionController.resolveAgent(sessionId)` 校验 `llm.resolveCallConfig()` 后直接调用单会话级 `agent.model.select()`，避免 DSH `0.3.0+` `sessionController.selectModel()` 后台改写 `cordis.patch.yml` 的 `agent-default-model` 导致覆盖用户默认模型并触发 HMR 热重载强杀在途后台会话（旧版宿主无会话级接口时无缝回退）；同时增强 `ai-phase-service` 对异常中止 `turn/end`（`aborted` / `interrupted` / `max-tokens` 等）的明确错误上报。
  - **客户端轮询 `job: null` 防永久挂死（`src/ai/phase-client.js`、`src/supervisor/workspace-schedule-view.js`）**：当 Host 重载/重启导致 `aiPhaseOrganizeStatus` 返回 `job: null` 时，通知中心任务卡立即原地结算为「章节分块已中断」错误态，工作日程详情浮窗同步退出 `running` 态并给出明确提示，不再无限旋转卡死；同步补充 `test/dsh-0.3.0-compat.unit.mjs`（22 项）、`test/ai-phase-service.unit.mjs`、`test/ai-phase-client.unit.mjs` 与 `test/workspace-schedule-ui.unit.mjs` 回归守卫。

## [0.7.7] — 2026-12-19

### 新增与优化（Added / Changed）

- **DeepSeek Harness `0.3.0-rc.3` / `0.3.0-rc.4` CUA 桌面自动化审批卡、阻塞倒计时与工具映射适配（保留 `0.2.2` 无缝回退）**：
  - **阻塞倒计时实时订阅与交互式暂停（`src/ai/interactive-card.js`）**：`NativePendingCard` 实时订阅原生 `PendingQuestion.subscribe()` 并通过 `getSnapshot()` / `snapshot()` 读取阻塞倒计时 `autoReject`（30s 超时自动拒批）与前台倒计时 `countdown`；仅在用户实际交互（指针移动、点击、聚焦、按键或勾选）时触发 `autoReject.hold()` / `pending.takeTime()`，挂载即冻结永不触发，确保通知中心、工作区总管待处理收件箱、AI 面板与 Toaster 四处表面语义完全一致，同时无缝兼容无 `subscribe`/`getSnapshot` 的 `0.2.2` 载体。
  - **CUA 单点授权卡与首次使用说明卡（`src/ai/interactive-card.js`、`src/ui/styles/ai.js`、`src/ui/styles-light.js`）**：识别单题 `intent.kind === 'approval'` 提问（如 `cua-app-access`、`cua-system-input`），优先按 `{ zh, en }` 本地化呈现标题、主语、说明与按钮文案；`cua-app-access` 提供默认未勾选的「记住此应用选择」复选框（未勾选提交 `Allow for this session` / `Deny`，勾选提交 `Always allow` / `Always deny`），标准 `kind === 'approval'` 审批卡（`bash`/`fs`）严格保持禁止 `always-allow` 铁律；识别并防伪校验 `cua-first-use` 首次使用说明卡，内置精简中文说明与一键「知道了」确认按钮（隐藏自由输入框）。
  - **CUA 交互历史与工具行映射（`src/ai/interaction-history.js`、`src/ai/native-rows.js`、`src/ai/dsh-primitives.js`）**：`extractPendingTitle` / `extractPendingDetail` / `summarizeAiOutcome` 补齐 CUA 本地化摘要与决策文案（`允许本次会话`、`始终允许`、`拒绝`、`始终拒绝`、`知道了`）；`native-rows.js` 与 `dsh-primitives.js` 新增原始 `cua` 工具映射（`操作电脑`、`args.method` 摘要与 `IconCursorOutline` 图标）；`test/dsh-0.3.0-compat.unit.mjs` 扩充至 **21** 项回归校验（含 `0.3.0-rc.4` `bash` 省略 `description` 渲染守卫）。

## [0.7.6] — 2026-12-19

### 新增（Added）

- **工作日程（Workspace Schedule）全量对齐 `dsh-session-cal` v0.2.1 新特性**（完整保留 DSH-OS Stage 1 章节与双色模式、AI 总管引用及 4 态磨玻璃体系）：
  - **横向转置瀑布流视图（`⇄`）**：新增 `src/supervisor/workspace-schedule-transposed.js` 与 `src/supervisor/workspace-schedule-transposed-motion.js`，提供左侧可拖宽分栏表（`240–560px` / `≤55%`）+ 右侧 24h 水平时间轴（偶点紧凑刻度与顶栏红色当前时刻胶囊），支持单键「展开全部消息 / 收起全部消息」、日 → 会话块 → 逐条消息三层展开、GPU WAAPI FLIP 位移与卷帘退场动效、折叠日 20px 彩色汇总条与合并时长标签（展开自动隐藏）、多消息块展开隐藏父条并切换 `–HH:MM` 与时长胶囊、描边 `N条 ▾` 旋转徽章（联动隐藏消息数设置）、空白轨道折叠以及 Direct-DOM Hover Scrub（含「间隙归属」与点击展开高亮 `.is-scrub-hl`）。
  - **未划章多消息卡片与系统唤醒折叠**：`src/core/ai-events.js` 新增系统唤醒折叠分类，自动将 `task-notification` 与系统唤醒归入前一条真实用户消息的 `+N唤醒` 徽章，同时独立保留 `[定时]` 与 `[Webhook]` 标签；未划章会话块在垂直时间网格中按真实用户消息展示 `N条` 列表；新增周视图「隐藏消息行时间」选项（默认开启）、卡片头部 160ms GPU 垂直悬浮切换（会话标题 ↔ 工作区名）与全卡片直写 DOM 悬浮预览提示。
  - **周视图自定义隐藏星期、16 色与自由拾色器、双粒度清单与交互式文件芯片**：支持按需隐藏周视图任意 1–6 天（内置「5 天工作日」预设、顶栏 `N天` 胶囊、迷你月历灰显与点击就地临时展开 / `×` 收起）；工作区调色板由 8 色升级为 4×4 16 色低饱和矿物色，并支持原生拾色器、`#RRGGBB` 自由输入（深浅主题自动 WCAG 亮度钳制）与恢复默认；左栏底部清单旁新增 `32×32` 圆形粒度切换（会话块 / 逐条消息）；详情浮窗支持 `#N` 消息自动滚动高亮与交互式交付文件芯片（左键打开、内联复制路径、右键菜单）。
  - **永久排除规则与安全缓存重建**：`settings.json` 新增第 6 个 `schedule` 分区；Host 新增 `workspaceScheduleSettings` / `workspaceScheduleSettingsSave` / `workspaceScheduleCacheReset` 三个受 `workspaceManagerActive()` 门控的 RPC（Host 注册动作总计 **193** 项），配套 `src/supervisor/workspace-schedule-settings-modal.js` 设置弹窗，支持按工作区 ID、路径前缀与标题/提示词关键词永久排除会话，并提供「仅清理日程表与元数据、保留 Stage 1 LLM 章节」的安全重建索引功能。
  - **文档与在线试玩升级**：同步更新 README、Wiki、模块手册与独立零后端演示页 `docs/demo/workspace-schedule.html`（横向转置瀑布流与 `dsh-session-cal` 试玩 1:1 视觉与动效对齐）。

### 修复与性能优化（Fixed）

- **日程引擎 SQLite Schema v3 与增量聚合重构**：
  - `lib/ai-turn-summary-store.js` 升级日程派生表至 Schema v3（含 `getWriteVersion()` 写版本号、tail-batch 增量写入与独立 `resetScheduleCache()`）。
  - `lib/workspace-schedule-service.js` 实现基于 `stopAtSeq` 的增量尾扫、4 路轻扫 + 1 槽重扫并发调度、10 分钟损坏会话退避与孤立会话清理、基于写版本 + 标题/工作区签名自动失效的 4 槽暖缓存、SQLite 快路径详情读取（绕开冗余 JSONL 回放）以及工作区归属 `workspace.sessionIds[]` 实时对齐。
  - `lib/ai-phase-service.js` 补齐取消/异常 `turn/end`、`turn/start` 封口以及 10 分钟连续未应答防误粘连守卫，修复旧数据尾轮时间戳漂移。
- **主题感知、交互边界与单测回归修复**：
  - 修复深浅外观切换检测（监听 `data-fm-appearance` 而非缺失类名）、慢路径 `stopAtSeq` 轮号偏移、单卡与消息行复合键防误双击、设置弹窗保存失败状态回滚及 Flex 纵向滚动收缩缺陷；补齐 `test/settings.smoke.mjs` 对 `schedule` 设置分区的断言覆盖（`npm run test:full` 全部 **175/175** 通过）。

## [0.7.5] — 2026-12-16

### 新增（Added）

- **DeepSeek Harness `0.3.0-rc.2` 双版本兼容层（保留 `0.2.2-rc.5` 无缝回退）**：
  - **Host 兼容适配层（`lib/host-compat.js`）**：统一封装 `readHostModelCatalog` / `hasHostModelCatalog`（优先 `ctx.modelController.catalog()`，回退 `sessionController.modelCatalog()`，覆盖 `index.js` 与全部 9 个后台 AI 服务及 `prism-service` 诊断探针）、`openPathViaHost`（优先 `ctx.desktopFiles.open({ path, action }, signal)`，回退 `openWorkspacePath` 与 shell）、`resolveDebugWebUrl`（`authenticatedUrl` → `remoteConnection.loginUrl()` → 主动 `emit('webserver/entry-url')` → 裸 origin，并在 `loader.await()` 后补写）、`normalizeSessionOrigin`（完整保留 `'subagent' | 'side' | 'rewind'` 防止原生 `'side'`/`'rewind'` 被误判为子智能体或孤儿清理）及 `buildSessionAddress`（对子智能体构造 `{ kind: 'subagent', parentSessionId, childSessionId, mode: 'unknown' }`，满足 `0.3.0-rc.2` 持久父地址约束）。
  - **HTTP 路由 Owner-Only 鉴权边界**：`lib/http-routes.js` 全部 7 组 / 13 条精确路由（含 `/api/pinocchio/held-blob` 与 `/api/pinocchio/session-upload`）显式声明 `auth: 'required'`；在 DSH `0.3.0+` 消费 WebServer 传入的尾参 `peer` 并严格校验 `peer.principal.kind === 'owner'`（非 owner Peer 返回 `403`，不重复调用 `connection.admit()`），`peer === undefined` 时自动回退 `0.2.2` 的 `connection.requestRejection`。
  - **客户端原生服务与工具映射兼容**：`src/core/pending-inbox.js` 新增 `readNativePendingSource`，按 `ctx.get('uiSession.sessionStatus')` → `try/catch ui.sessionStatus` → `ui.pendingInteractions` 三级无报错读取审批/提问载体；`src/ai/native-rows.js` 与 `src/ai/dsh-primitives.js` 补齐 `0.3.0` 更名内置工具（`document_render` / `document_convert` / `document_recalculate` / `enter_worktree` / `cordis_inspect`）的文案与图标映射；新增 `test/dsh-0.3.0-compat.unit.mjs`（16 项双版本契约回归）。
- **AI 面板输入栏 —「待发消息（Held Messages）」多条目暂存与原生附件限额对齐**：
  - 新增 `lib/ai-held-store.js`、7 个 `aiHeld*` RPC、`/api/pinocchio/held-blob` 永久附件通道与 `/api/pinocchio/session-upload` 流式会话上传路由（绕过 64 MiB JSON RPC 限制），并与宿主 DSH 原生附件限额完全对齐（单图 50 MiB / 单条 20 张 / 总图 200 MiB，通用文件与 0 字节文件不设额外人为上限）。
  - 输入栏上方提供双态「待发 / 存入待发」胶囊与 `Alt+Enter` 快捷暂存，懒加载 4 标签页浮层（`当前会话 / 本工作区 / 独立 / 全部`）支持双击就地编辑、失焦/`Esc` 自动保存、会话/工作区改名或删除后松耦合自动转入「独立」、一键发送或载入主输入框与 5 秒撤销；数据落盘于 `<DATA_DIR>/ai-panel/held-messages/`，与缓存清理完全隔离。
- **工作区总管 — 全工作区「工作日程（Workspace Schedule）」V1**：
  - **顶栏模式切换与可收起左栏 AI 总管**：工作区总管顶栏新增 `[ 工作区 | 工作日程 ]` 一级视图切换与左栏收展开关（`leftCollapsedByMode` 按模式独立记忆，收起态保留实时琥珀色待审批计数角标并一键直达「待处理」；工作区模式收起左栏按既有中右比例无缝分配宽度而不篡改三栏比例）。
  - **零 Token 冷启动与章节自动升格**：新增 `lib/workspace-schedule.js`、`lib/workspace-schedule-service.js` 及 `workspaceSchedule` / `workspaceScheduleDetail` 两个受 `workspaceManagerActive()` 门控的 Host RPC；在 `turn-summaries.db` 新增 `schedule_session_meta` / `schedule_turn_index` 派生缓存表实现 `(session_id, as_of_seq)` 命中零重扫与全局 `<= 2` 并发预算扫描（超预算返回 `partial: true` 渐进补齐）；未划章节会话按静默间隔（`15/30/60m`）即时聚类，已划 v2 章节区间自动升格展示。
  - **Fantastical 风格日历、A1+ 多章复合时间块与原型级动效打磨**：支持 `日 / 三天（固定 3 天分桶）/ 周` 视图、阶段色（默认）与 8 色低饱和矿物工作区色切换、`0px` 扁平 `42px` 事件块、`@container` 窄卡退让与跨列 `clip-path` 截断；同会话连续短章自动合成单时间块并按时长比例分段渲染左侧色带，支持点击 `+ 其余 N 章` / 窄卡末尾 `+K` 切换隐藏滚动条块内滚动（切出周期桶自动复位）及零 `setState` DOM 引用悬浮预览提示；全视图统一圆形 SVG 控件、4 组滑动磨玻璃指示块（`useSlidingThumb`，兼容 W3C `ResizeObserver` 防预绘制取消过渡）、网格/月历方向翻页动效与烟熏深色磨玻璃对比度优化。
  - **三端滚动联动侧栏、持久化工作区筛选与定向避让浮窗**：左侧可折叠子侧栏提供 0px 无缝衔接的迷你月历、隐藏滚动条的 `-21d..+35d` 跨月缓冲日程清单（支持切月后异步数据重对齐）、底部 `[ 清单 | 筛选 ]` 浮动胶囊（移除筛选开启圆点角标）及持久化至 `fm.workspace-manager.schedule-ui.v1` 的工作区勾选/单看状态（`hiddenWorkspaceIds`）；详情采用 `~392px` 无 `×` 定向避让浮窗（从左侧清单点击时锚定于清单右侧，滚动网格或切焦点日自动关闭），支持逐轮扫读、精确跨页跳轮（`unit-view.js` 扩展 `registerTurnJumper` 自动向前翻页至多 20 页）、原地真归档/取消归档、引用到 AI 总管与按需触发章节划分。
  - **多信号内部工作区过滤、Fork 主干去重与跨 Fork 章节双向同步**：`lib/internal-workspaces.js` 新增目录标记文件 `.pinocchio-internal-workspace.json` 与 `classifyInternalWorkspaces` 多信号分类器，工作日程默认隐藏内部 Agent 会话（可通过「选项 → 包含内部 Agent 会话」独立开启）；跨会话/跨工作区按「活跃主干优先（Active Mainline Priority）」严格全序去重 Fork 重复轮次并统计 `sharedForkCount`（已转正 Sidechat 始终保留 `forkAtSeq` 截断）；扩展 `lib/ai-phase-service.js` 与 `lib/ai-turn-summary-store.js` 支持已归档会话受控尾章封口（`allowTailCap` + 单话题自动收尾）、跨月 `scope: 'full-unorganized'` 整理、跨原生 Fork 章节双向同步（单事务原子 `saveManualPhasesAndSync` + 本地手动锁与阻断区间保护）与零成本自动回填。
- **溯流 · 证据墙（Upstream）布局与运镜重构**：
  - 升级为默认左→右防重叠分层列布局、同心分层控制柄防重叠贝塞尔连线、经典卡片审美、`< 60%` 语义缩放 LOD 大标题态（同步缩放 Emoji/徽章/标题）、防晕动滑轨运镜，以及基于原点可达性的级联上游隐藏与单击下游主卡整支临时揭示。
- **测试、试玩馆与守卫基线**：
  - 在线交互试玩馆新增独立「工作日程」演示页（`docs/demo/workspace-schedule.html`）并同步「待发消息」演示；Host 注册动作总计 **190** 项；`npm test`（`test:fast`）提升至 **140** 项（4 项静态守卫 + 136 项快速套件）、`npm run test:full` 提升至 **175** 项（4 守卫 + 101 legacy + 68 AI + 2 磁盘集成），全部结构守卫与 `client.js <= 2,100 KB` 体积红线通过。

### 修复与性能优化（Fixed）

- **DSH `0.3.0-rc.2` 实机问题与跨时区 CI 修复**：
  - **工作日程冷扫描 60s 空白修复**：`lib/workspace-schedule-service.js` 在预算循环中以 `Promise.race` 严格执行 `budgetMs` 截止（首屏 600ms / 稳态 1500ms），对 `asOfSeq > 3000` 的巨型待迁移会话施加单槽并发上限避免双槽同时阻塞在 0.3.0 懒迁移（单次 `events()` 25s 超时）；超预算后将已启动任务托管为后台持久化（`bgPersistBySid`）继续写入 `schedule_turn_index`，并以 `meta.asOfSeq >= rowSeq` 放宽刷新新鲜度；`src/supervisor/workspace-schedule-view.js` 新增冷同步状态横幅（`data-fm-sched-sync-banner`）与渐进续拉，121 会话冷扫描首屏缩至亚秒级。
  - **AI 面板审批后流式停滞与误报「已完成」修复**：`src/ai/direct.js` 优先通过宿主原生 `clientCtx.get('remote.session').follow(req, signal)` 建立跟随流（兼容 Electron `file://` IPC 与认证 Web mux），依次回退同源 `/api/remote.mux` 与 Host `sessionDrain` 轮询；修复 `src/app.js` `syncNativePending()` 对 `panelRuntime.unitOf(unitId)` 未解包 `.unit` 导致审批后无法触发 `forceRearm` 的缺陷；`src/ai/polling.js` 在 `pendingInput` / `nativePending` 存在期间保活轮询并由 `runSyncTick` 依据 Host `running: true` 自愈重挂；`src/ai/turn-fold.js` 与 `src/ai/unit-view.js` 引入 `waitingForInput`，审批等待期间保持当前轮次未闭合而不误标「已完成，用时 X 秒」；修复新建会话前预设权限胶囊回弹问题（`composer.js` 在 `sessionFollow`/`startDirect` 前执行 `applyPendingAiOptions` 并同步 `conv.projections`）。
  - **AI 精简摘要水合、单测缓存隔离与跨时区测试修复**：`lib/ai-turn-summary-store.js`、`lib/ai-turn-summary-service.js` 与 `src/ai/turn-summary-client.js` 新增 `catalogReady` 标记防止冷启动期目录未就绪锁死 `hydratedKeys`，默认空模型/空提示词配置下启用 `allowAnyPromptHash` 回退兼容跨升级模型目录变动（自定义提示词/固定模型仍严格按 `promptHash` 隔离）；`test/ai-held-store.unit.mjs` 与 `test/prism-store.unit.mjs` 独立运行时强制隔离 `FM_CACHE_DIR`，彻底杜绝单测误清空真实 `cache/` 目录；`test/workspace-schedule-ui.unit.mjs` 改用运行环境本地墙钟时间戳，消除 UTC 等非东八区 CI 误报。
- **AI 面板长会话展开/收起与章节/书脊跳转掉帧消除**：
  - 精简回复/长用户消息展开及单章/全部章节展开统一切换至 Scheme 2（绘制前同步定锚 + 纯 GPU WAAPI 动效 + 抗 `transform` 的 `layoutRelTop` 布局读数），彻底移除展开路径的主线程 `scrollTop` 动画循环；
  - `src/markdown/highlight.js` 引入 200 项实例级 LRU 缓存与 6ms rAF 帧预算队列；远距章节/书脊跳转改为绘制前直锁目标偏移 + 纯 GPU 方向到达动效与 `pinRowKey` 防爆窗护栏；停靠书签大纲对收起章节惰性卸载 `.fm-tl-ch-body` 并配合两阶段读写分离杜绝强制同步回流。

## [0.7.4] — 2026-12-10

### 修复（Fixed）

- **AI 面板书脊跳转卡顿消除与用量弹窗/交付菜单防裁切**：
  - 消除点击书脊色条跳转瞬间的卡顿：新增 `createSpineCalloutStore`、`sameSpineCallout` 与独立 `<BookmarkSpineCalloutHost />` 挂载至 `.fm-root` 顶层，解除 `spineCallout` 对全局桌面 `store.patch` 的耦合，并在 `BookmarkSpine` 中抑制鼠标 `pointerdown → focus` 重复触发 `openCallout`（保留键盘 `:focus-visible` 导航），避免点击跳转第 0 帧伴随整棵 `<Desktop>` 树全量重渲染。
  - 修复 AI 面板「本轮用量」弹窗（`.fm-ai-usage-popover`）及「交付文件更多操作菜单」（`.fm-delivered-menu`）在窄分屏单元中被章节色条与单元边框截断的问题：`rows-view.js` 新增 `computeFloatingAnchorPlacement` 与 `AnchoredFloatingPortal`，通过 `createPortal` 渲染到 `.fm-root` 顶层（`position: fixed; z-index: 9690`），支持上方优先/不足下翻、视口 `10px` 边距钳制、`useLayoutEffect` 实测校准及 `.fm-ai-flow` 滚动/`resize`/外部点击/`Esc` 自动收起。
- **AI 面板初次划分章节外观刷新与书脊跨分页跳转修复**：
  - 修复初次划分章节完成后瀑布流未及时切换章节外观的问题：`phase-client` 轮询期间通过 `rememberAnchors` 保留更早全量锚点、补齐同步 `done` 分支的 `hydrate` 并在完成态绕过旧并发，引入 `hydrateGen` 世代守卫防止旧 `aiPhaseGet` 响应回退状态；`unit-view` 通过 `reconcilePhasesLoadedWithMinSeq` 按已加载最小 `seq` 实时同步章节 `loaded` 标记并触发高度重测。
  - 修复点击书脊色条无法跳转到更早章节（含未加载及部分加载章节）的问题：`jumpChapter` / `jumpToTurn` 分页改用 `preserveScroll: false`，`scrollToRowKey` 清理残留 `pagingAnchorKey` 并保持离底 `holdMs: 1200`，经最新 ref 调用跳转并在目标行尚未提交时以 `await-row` 等待 `decoratedFlowRows` / `phaseTick` 渲染后平滑定位。
- **工作区总管与 AI 面板三阶段全面审查与加固（P0 / P1 / P2 + `AI-C9`）**：
  - **组件门控与生命周期收口**：为工作区总管及 AI 面板专属 Host RPC（含跨组件 `aiUsageLogs`）补齐 `workspaceManagerActive()` / `aiActive()` 启用门控；`cacheClear` 同步重置 `cardSummaryService`、`supervisorBriefingService`、`replySummaryService` 与 `aiTurnSearchService` 并清空 `turn-summaries.db`（保留 `ai-usage-ledger.db`）；拆开文件/会话回收站 `trashHasItems` 探测，`orphanSessionPatrolScan` 增加基线就绪守卫，并修复多处组件卸载后的定时器、监听与 Canvas 显存清理问题。
  - **Host 存储一致性、路径安全与并发边界**：强化 `workspace-relocate` UNC/分段路径改写与重叠迁徙互斥、`supervisor-store` 串行写锁 / 原子写入重试 / 2 MB 日志轮转 / 16 MB 备份上限与 200 检查点裁剪、`ai-turn-summary-store` SQLite 批量事务 / `usageDirty` 安全清零与多级 Fork 区间重叠去重、`ai-phase-service` 非增量空结果保护、`ai-turn-diff` 严格路径匹配与回放上限保护，以及 `ai-turn-summary-service` / `ai-turn-search` / `shared-session-list` 并发请求去重与世代隔离。
  - **Client 交互、状态同步与渲染稳定**：修复工作区预览切工作区越界 `scrollLeft` 导致卡片窗口空白、`WeakMap` 载体包装缓存、`unit-view` `Escape` 快捷键被书签开关误拦截、`composer-bar` 附件失败提示覆盖、`polling` 已关闭直连流延迟回调、`row-cache` 工具错误字段失效、`disclosure` 更新器外回调触发、`timeline-view` 内联重命名撤销栈同步、`usage-ledger-modal` 清空失败报错与 `session-transfer-client` 释放后轮询终止。
  - **回归验证基线**：新增 `wm-ai-p0-*`、`wm-ai-p1*` 与 `wm-ai-p2-*` 系列单元套件，`npm test` 全部 130 项与 4 项静态守卫校验全通过。

## [0.7.3] — 2026-12-08（匹诺曹首次开源发布）

**匹诺曹桌面（DSH Pinocchio）** 正式开源，作为 DeepSeek Harness（DSH）的原生桌面级文件管理与多智能体工作台插件发布。

### 新增与交付功能基线（Added）

- **桌面外壳、多窗口管理与四态主题**
  - 全屏原生桌面：提供 32px 精简顶栏、DSH 控制中心（外观/材质/壁纸/缓存统计与清理/减弱动态效果/窗口布局持久化控制）、最小化窗口胶囊托盘与飞行收纳动效、日期时钟与无边框通知中心抽屉。
  - 多窗口与贴靠系统：支持自由拖拽、八向缩放、边缘与四角磨玻璃贴靠预览、面板宽度等比联动、窄窗自动收起为零挤占浮层抽屉，以及跨刷新恢复窗口几何/标签页/滚动与路径草稿。
  - 桌面叠放（Stacks）与四态外观：按类型智能叠放桌面文件并支持全量 FLIP 展开，文件名自动采样本机壁纸亮度切换对比度阴影；支持**深色/浅色 × 实体石墨/磨玻璃**四态实时切换。
- **Finder Pro 文件浏览与批量处理**
  - 三视图浏览：支持**图标网格**、**可调列宽与行内展开的列表**、**Miller 分栏视图**，以及面板内多标签页（支持页内重排、拖出拆窗、全向跨窗合并与 500ms 拖放悬停自动切页）。
  - 高效导航与操作：智能面包屑中间段折叠、集成存储空间状态栏、桌面/窗口独立 4 档网格缩放（`Ctrl+滚轮` / `Ctrl+=/-/0`）、全视图 750ms 弹簧加载文件夹、iOS 弹性滚动回弹、多选批量重命名（替换/添加/格式化三模式 + 循环互换与单步撤销）、`Ctrl+D` 创建副本、用所选项目新建文件夹、异步可取消属性面板（`Alt+Enter`）。
  - 归档、外部拖入与长耗时文件任务：基于原生 `bsdtar` 的 ZIP 压缩与 `.zip/.tar/.tar.gz/.tgz/.7z` 解压（含 Zip Slip 路径预检）、免解压归档内容预览、OS 外部拖入快拷与 `/api/pinocchio/upload` 流式上传、可中途取消并回滚的复制/移动/删除/撤销/重做任务栈、本地回收站簿记及桌面/文件/回收站统一右键菜单。
- **窗口内嵌 AI 面板与长会话治理**
  - 原生交互对齐：支持按目录按需创建并续接工作区与会话、多标签并发与独立状态、底部紧凑输入条（`@` 多级目录与文件引用、`/` 斜杠命令、图片/文件智能拖入与粘贴分流）、输入框上方 `QueueDock` 排队/插话控制、以及直接复用宿主原生渲染控件的思考过程/工具调用/终端/Diff/图片画廊/原图灯箱/多文件交付与子智能体消息块。
  - 长会话治理：支持长回复精简与长用户消息折叠、只读隔离智能体自动划分阶段章节与增量检测、三态时间线树状目录与剪辑式双向磁吸分隔条调整、跨轮次与单轮统一 Diff 查看、本地与 AI 混合检索，以及不打断主对话的「顺便问（Sidechat）」多开浮窗（支持原位转正为主会话与随主工作区迁移）。
- **多格式即时预览**
  - 右侧预览栏支持单击选中即预览（文本、GFM Markdown + KaTeX 数学公式、Shiki 代码高亮、图片、归档压缩包目录、Git Diff 局部行号定位），大文件自动采用虚拟滚动与流式行窗读取。
  - PDF 首页通过内置 `@hyzyla/pdfium`（WASM）在可回收 Worker 中渲染，并支持切换为基于 `/api/pinocchio/pdf` Range 流式路由的内置阅读器；Office 文档（`.doc`/`.docx`/`.ppt`/`.pptx`/`.xls`/`.xlsx`/`.odt`/`.ods`/`.odp`）优先调用宿主自带 LibreOfficeKit 渲染首页及按需转 PDF。
- **工作区总管（`pinocchio-workspace-manager`）与 AI 总管**
  - 工作区总管支持 Grid / List / 卡片三视图、卡片 AI 自动概括、双向纵深转场动效，以及移动/重命名工作区文件夹时的活跃与归档会话联动迁移（含取消回滚与基于树指纹的回收站直接恢复）。
  - 右栏态势预览支持「会话大卡片 / 最近 32 个文件」及多级嵌套子智能体实时灯阵监控；左栏内置可插拔 AI 总管面板（`对话 | 简报 | 待处理` 三视图），支持引用注入、分层长期记忆、可逆操作审计账本、统一待处理审批与一键巡查清理孤儿会话。
- **通知中心与统一实时浮窗栈**
  - 右上角统一实时浮窗栈整合文件操作进度、余额/预算提醒、面包机任务与棱镜采编进度，支持悬浮暂停倒计时与原地任务结算；未打开会话的 AI 新回复可弹出智能摘要浮窗并归档至独立 SQLite（`<DATA_DIR>/notifications/notifications.db`）。
- **可选增强组件（均可在插件管理器独立开关）**
  - `pinocchio-balance`：顶栏右上角 DeepSeek 余额胶囊、双路余额查询、北京时间峰谷与节假日时段倒计时、本地消费记账与 30 天趋势弹窗。
  - `pinocchio-toaster`：批量 AI 文件处理面包机与右侧停放区（Dock），支持按扩展名路由、拖拽双向投递、文件夹监听自动化路由（含防环路熔断）与批量产出定位。
  - `pinocchio-prism`：文件夹棱镜多透镜引擎，内置「目录简报（Briefing）」与 7 大刊物文风「专属报道（Gazette）」，搭载四主题莫兰迪无框杂志排版、只读采访与独立事实核查、Commit 范围选择器、按需分片 Git Diff 清单、KaTeX 公式与离线安全交互图表沙盒，并由纯 WASM SQLite 持久化配置与真实 Token 账本。
  - `pinocchio-upstream`：「溯流 · 证据墙」逻辑溯源工具，支持全表面划词/右键/预览顶栏触发只读沙箱智能体溯源、证据墙与单卡精读双视图浮窗、跨目录线索文件拖入、原文行片防幻觉校验与全量原型诊断台。

### 变更与开源化工程（Changed）

- **品牌与仓库结构定型**：将插件重构为仓库根目录单包 **`dsh-pinocchio`**，品牌定名为**匹诺曹桌面（DSH Pinocchio）**，许可采用 **MIT License**。
- **路由、数据目录与扩展点统一**：
  - 全部 5 条本地 HTTP 路由统一至 `/api/pinocchio/{rpc,pdf,wallpaper,upload,bundle/}`（共 183 个已登记 Host RPC 动作）；
  - 默认数据与日志目录切换为 `%LOCALAPPDATA%\dsh-pinocchio\`（非 Windows 为 `~/.local/share/dsh-pinocchio/`）；
  - 10 个 Cordis 可选组件统一命名为 `pinocchio` 与 `pinocchio-{selftest,thumbs,preview,ai,workspace-manager,balance,toaster,prism,upstream}`，4 个公开扩展 Slot 统一为 `pinocchio.{ai,preview,workspace-manager,workspace-manager.ai}`。
- **依赖边界拆分与双模式打包**：将构建与测试专用的 `shiki`、`katex`、`mdast-*`、`micromark*`、`esbuild`、`prettier` 移入 `devDependencies`，`dependencies` 仅保留运行时必需的 `@hyzyla/pdfium` 与 `sql.js`；`npm run release` 生成与在线直装同身份的标准发布包，`npm run release:coexist` 保留本地共存测试模式。
- **质量门禁与自动化**：接入 GitHub Actions CI（代码格式检查、142 项全量单元测试与 4 项结构守卫、`client.js` 及 7 个按需懒加载分块字节级新鲜度校验）与 `v*.*.*` Tag 自动发布流程。

### 修复（Fixed）

- **预览面板大文件自动换行截断修复**：新增宽字符列宽与 CRLF 规范化布局算法，改用自然文档流与 DOM 实测高度回填，修复中文、全角标点与代理对字符在换行开启时被截断及跨行偏移问题。
- **溯流证据墙画布拖拽防文字误选**：在画布平移与卡片拖拽期间捕获期拦截 `selectstart` 并临时禁用选区（松手或失焦自动恢复），同时保留单卡正文与详情区的正常划词复制能力。
