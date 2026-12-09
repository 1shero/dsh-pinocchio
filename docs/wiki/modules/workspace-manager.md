# workspace-manager（工作区总管、预览监控与 AI 总管）

> [src/supervisor/](../../../src/supervisor/)（共 **21** 个模块）、[src/chunks/workspace-manager.js](../../../src/chunks/workspace-manager.js) 与 Host 侧 [lib/workspace-manager-component.js](../../../lib/workspace-manager-component.js)、[lib/workspace-manager.js](../../../lib/workspace-manager.js)、[lib/workspace-metrics.js](../../../lib/workspace-metrics.js)、[lib/workspace-metrics-service.js](../../../lib/workspace-metrics-service.js)、[lib/workspace-file-index.js](../../../lib/workspace-file-index.js)、[lib/card-summary.js](../../../lib/card-summary.js)、[lib/supervisor-briefing.js](../../../lib/supervisor-briefing.js)、[lib/supervisor-chat.js](../../../lib/supervisor-chat.js)、[lib/supervisor-store.js](../../../lib/supervisor-store.js) 共同构成全画布三栏式工作区总管体系。

---

## 1. 设计定位与插件架构（按需分块 + 双 Slot）

- **组件开关与懒加载分块**：由可选组件 `pinocchio-workspace-manager`（包导出 `dsh-pinocchio/workspace-manager`，入口 [lib/workspace-manager-component.js](../../../lib/workspace-manager-component.js)）控制 `info.workspaceManager`；前端通过 [src/chunks/workspace-manager.js](../../../src/chunks/workspace-manager.js) 编译为独立分块 `client-workspace-manager.js`（导出 `createWorkspaceManager` 与 `SUPERVISOR_CSS`），仅在用户打开总管时经 `/api/pinocchio/bundle/workspace-manager.js` 首次加载。
- **桌面视图切换边界**：打开时真正卸载桌面图标网格、窗口与工作区悬浮窗（窗口外壳保存在 `desktop-cache.js`，底层 `panelState` 与 AI 会话保留于 `store`）；全部视图模式、筛选排序、三栏分享比例与左右栏 UI 偏好均为 **manager-local 状态，绝不写入 `state.panelState`**。
- **双可插拔子 Slot（`pinocchio.workspace-manager` & `pinocchio.workspace-manager.ai`）**：
  - `WORKSPACE_MANAGER_SLOT = 'pinocchio.workspace-manager'`（中栏，缺省渲染内置 `SupervisorView`），通过冻结的 `WORKSPACE_MANAGER_SLOT_PROPS` 向外部插件透传标准工作区集合与操作回调；
  - `WORKSPACE_SUPERVISOR_SLOT = 'pinocchio.workspace-manager.ai'`（左栏，缺省渲染内置 `SupervisorPanel`）。

---

## 2. 外壳、布局与共享数据/实时通道（`src/supervisor/`）

### 2.1 三栏外壳、宽度与列配置

| 模块 | 职责与核心常量 / 导出 |
| :--- | :--- |
| [workspace-manager.js](../../../src/supervisor/workspace-manager.js) | `createWorkspaceManager(deps)` → `{ WorkspaceManager, consumeEscape, deleteSelection }`；导出 `resolveFocusedTarget`、`WORKSPACE_MANAGER_SLOT`、`WORKSPACE_SUPERVISOR_SLOT`、`WORKSPACE_MANAGER_SLOT_PROPS`；管理三栏（左 AI 总管 / 中总管 / 右工作区预览）、双分隔条、Esc/Delete 优先队列与最大 `MAX_SELECTION = 500` 选中上限 |
| [workspace-manager-widths.js](../../../src/supervisor/workspace-manager-widths.js) | 纯三栏比例算术：默认 `1:2:1`（`DEFAULT_SHARES = [0.25, 0.5, 0.25]`）、最小宽 `COLUMN_MINS = [220, 360, 220]`、分隔条 `SPLITTER_WIDTH = 6`，归一化比例持久化至 `fm.workspace-manager.widths.v1` |
| [workspace-manager-state.js](../../../src/supervisor/workspace-manager-state.js) | 持久化视图状态（`fm.workspace-manager.state.v1`：网格/列表/卡片、排序、筛选、搜索、归档范围、缩放）与双主题 `WORKSPACE_MANAGER_THEME_KEY = 'fm.workspace-manager.theme.v1'`（`solid` / `glass`，默认 `solid`） |
| [workspace-manager-columns.js](../../../src/supervisor/workspace-manager-columns.js) | 列表 9 列配置（`fm.workspace-manager.columns.v1`：`name/updatedAt/fileCount/sessionCount/turnCount/subagentCount/totalTokens/modelDurationMs/timeSpanMs`）；`name` 为 critical 列不可隐藏，宽范围 `44–420px`（`name >= 110px`），窄窗始终横向滚动而不自动隐藏列 |
| [context-menus.js](../../../src/supervisor/context-menus.js) | `registerWorkspaceContextMenus(registry, deps)` 注册工作区悬浮窗、工作区总管与 AI 会话标签右键动作（含「加入 AI 总管」、开关单卡概括、归档、移入会话回收站等） |

### 2.2 中心总管视图、纯模型与实时流

- **[workspace-manager-view.js](../../../src/supervisor/workspace-manager-view.js)**：`createWorkspaceSupervisorView(deps)` → `{ SupervisorView }`：
  - 支持 **Grid / List / Card** 三视图切换、框选/Shift 连选/拖拽（补齐 `pointercancel` / `window.blur` 中止与列宽拖拽/框选卸载清理）、List 行内展开会话、表头列宽拖拽（复用 `ui/column-resize.js`）与表头换序；
  - Card 视图及 Preset C 磨玻璃设置面板（`⚙️`）支持开启卡片 AI 概括、调整 `previewMaxLiveStreams`（`1–32`，默认 `10`）、切换「显示内部系统工作区」（`settings.ai.showInternalWorkspaces`）及触发「🧹 清理一次性会话」孤儿巡查；
  - 卡片 AI 区域由 `workspace-manager-summary.js`（`fm.workspace-manager.ai-summary.v1`，上限 500 条工作区排除记录）驱动 4 态右下角悬浮角标（`三` / `....` / `正在概括...` / `原文 · ↺ 重试`），`<=200` 字或 busy 态隐藏角标；List 选中普通会话行自动同步右栏预览聚焦。
- **[workspace-manager-data.js](../../../src/supervisor/workspace-manager-data.js)**：批量数据源协调器——每个节拍仅发 1 次 `workspaceMetrics` 与至多 1 次 `workspaceCards`（覆盖渲染卡加 overscan，范围上限 `WM_CARDS_SCOPE_LIMIT = 48`），均携带 `sinceRevision` 支持 `{ unchanged: true }` 增量跳过；轮询间隔可见页 **2s**、隐藏页 **15s**；`workspaceSessions` 仅在 List 展开工作区时懒加载。
- **[workspace-manager-realtime.js](../../../src/supervisor/workspace-manager-realtime.js)**：复用 `ai/direct.js` 的 `session/follow` + `assistant-stream`（断连退回 200ms `sessionDrain`、失败 30s 冷却），节流 **10Hz**（`LIVE_THROTTLE_MS = 100`）、保留 800 字符；使用 `ai/process-rows.js` 的 `classifyLiveFrame`、`applyStreamFrame`、`applyProcessEvent` 与 `attemptActivity` 驱动卡片过程行与 M9.4 LED 指示灯。
- **[workspace-manager-model.js](../../../src/supervisor/workspace-manager-model.js)** / **`format.js`** / **`seen.js`** / **`unread.js`**：纯过滤排序、虚拟窗口 `managerLayout`、`cardLiveContent`（以本地流 `updatedAt` 仲裁 Host live 是否进入新 attempt）、缺失指标严格显示 `—`（`EMPTY_METRIC`）、`fm.workspace-manager.seen.v1` 已读游标与仅挂载期有效的绿点未读状态。

---

## 3. 右栏工作区预览（M9.4）与左栏 AI 总管（M9.5）

### 3.1 M9.4 右栏工作区预览（`workspace-preview*.js` & `led-sprite-cache.js`）

- **[workspace-preview.js](../../../src/supervisor/workspace-preview.js)**：`createWorkspacePreview(deps)` → `{ WorkspacePreview }`，围绕主焦点工作区提供 **24 工作区内存 LRU 缓存**、切换工作区自动重置横向滚动条位置、0ms 乐观骨架（`seedPreviewFromSnapshot`）+ `stage: 'fast'`（90ms 预算）优先拉取 Top-6 父会话 + `180ms`（`PREVIEW_HYDRATE_POLL_MS`）渐进补齐，稳态后恢复 visible 2s / hidden 15s 轮询：
  - **上半区 `[ 会话 | 最近文件 ]`**：`会话`（默认）横排展示父会话大卡片（`>8` 张自动激活 `computeHorizontalCardWindow` 横向虚拟化并钳制越界 `scrollLeft` 防止卡片窗口空白）、工作区级 SVG 自动概括开关与单卡按需角标，单击过滤下区子智能体树，双击以半宽居中 AI 窗口打开该会话；`最近文件`展示最新修改的最多 **32 个**普通文件（网格/列表切换，复用 `files/icons` 缩略图与系统图标）；
  - **下半区（多级嵌套子智能体监控）**：通过 `buildSubagentTree` 构建最大 6 级（`MAX_SUBAGENT_DEPTH = 6`）DFS 树并从 `subagentCatalog` 解析 `label`/`name`；提供 `[ 宽列表 | 名称灯阵(默认) | 密集灯阵 ]` 三视图与 `6–24px` 胶囊滑块，悬停指示灯 **300ms** 弹出实时流式浮窗（`z-index: 9850`，低于孤儿巡查遮罩 `9900`）并按「300ms 悬停子智能体 > 运行中父会话 > 运行中子智能体」调度 `previewMaxLiveStreams` 并发流。
- **[workspace-preview-model.js](../../../src/supervisor/workspace-preview-model.js)** & **[led-sprite-cache.js](../../../src/supervisor/led-sprite-cache.js)**：实现 7 态拟物竖直胶囊指示灯状态机（`thinking` 蓝 / `output` 浅琥珀 6Hz 快闪、`tool` 黄绿 / `code` 紫常亮且切调用单闪、`pending` 亮黄 / `running` 蓝 / `idle` 哑灰 / `error` 红，统一 11px 外漫射光晕）及 `(theme, width, height, dpr)` 8×2 离屏 Canvas 精灵缓存（导出 DataURL 后立即归零 Canvas 宽高释放位图内存）。
- **[workspace-preview-state.js](../../../src/supervisor/workspace-preview-state.js)**：持久化垂直分割比（`fm.workspace-manager.preview-split.v1`，默认 **6:4**、范围 `0.15–0.85`、单区最小高度 `120px`）与界面偏好（`fm.workspace-manager.preview-ui.v1`，`autoSummaryWorkspaces` 上限 500）。

### 3.2 M9.5 左栏 AI 总管（`workspace-supervisor-*.js`）

| 模块 | 核心功能 |
| :--- | :--- |
| [workspace-supervisor-state.js](../../../src/supervisor/workspace-supervisor-state.js) | 持久化左栏偏好至 `fm.workspace-manager.supervisor-ui.v1`（`activeTab: 'chat' \| 'briefing' \| 'pending'` 默认 `'briefing'`、`subagentFilter` 默认 `'all'`、`chatMode: 'chat' \| 'task'`） |
| [workspace-supervisor-model.js](../../../src/supervisor/workspace-supervisor-model.js) | `mergePendingInboxItems`（合并实时 `uiSession` 原生载体 `answerable: true` 与 Host `pendingInbox` 后台项 `answerable: false`，按 `approval > plan-review > question` 排序）、`parseBriefingSections`（解析三段式简报）、`shouldAutoRequestBriefing`（20s 冷却与失败保护）、引用规范化与拖放解析 |
| [workspace-supervisor-panel.js](../../../src/supervisor/workspace-supervisor-panel.js) | 顶栏 `[ 对话 \| 简报 \| 待处理(N) ]` 切换、全局琥珀色待处理提醒条；`简报` 展示当前选中工作区最近 3 轮普通父会话简报 + 子智能体 3 行诊断；`待处理` 嵌入共享 `NativePendingCard` 原地审批/提问（绝不自动批准，载体包装缓存改用 `WeakMap` 防止泄漏） |
| [workspace-supervisor-chat.js](../../../src/supervisor/workspace-supervisor-chat.js) | M9.5-S2 对话与治理面板：自动引用并支持拖放工作区/会话/子智能体/文件，复用 `ai/attachments` / `commands` / `mentions` 输入条（悬停浮现 `[ Chat \| Task ]` 切换，当前 `Task` 保持阶段 3 占位提示）；顶栏集成 Chat 会话切换/归档抽屉（补充请求序号与挂载态校验防止竞态误覆盖）、过时会话巡查归档、根目录文件整理预览执行、全局/工作区长期记忆与不可变日志抽屉，以及每轮「撤回并回退」确认卡（`sessionFork` + 逆序操作回退） |

---

## 4. Host 侧聚合、文件索引、摘要简报与总管存储（`lib/`）

- **[lib/workspace-metrics.js](../../../lib/workspace-metrics.js)** & **[lib/workspace-metrics-service.js](../../../lib/workspace-metrics-service.js)**：
  - 严格只读真实宿主投影（`sessionController.list` / `projections` / `events` / `state`），不估算 Token 或轮数（缺失保持 `null`，纯工具调用空文本回复不覆盖既有有效文本，`row.stats.turns` 优先并兼容 `turnCount`）；`workspaceMember` Fork 计为工作区独立成员而非子智能体；
  - 提供交互高优（默认 6 并发）与后台低优（默认 1–3 并发）双通道调度、`DEFAULT_LIST_TTL_MS = 300` 列表合并、切焦点丢弃过期排队任务、`workspacePreview` 两阶段预热（`FAST_PREVIEW_BUDGET_MS = 90`，`previewRevisionState` 存 SHA-1 指纹并做 64 条 LRU 淘汰），以及兼容 `\\?\UNC\` 的内部工作区隐藏过滤（默认过滤 `internal-workspace/*` 及历史 `supervisor-router`/`toaster-runs`，随 `settings.ai.showInternalWorkspaces` 实时切换）。
- **[lib/workspace-file-index.js](../../../lib/workspace-file-index.js)**：有界文件索引（递归常规文件，排除 `.git`、`node_modules`、`cache`、`$RECYCLE.BIN` 等 `DEFAULT_EXCLUDED_DIRS` 噪声目录且不跟随符号链接；共享 semaphore `DEFAULT_SCAN_CONCURRENCY = 3`，`DEFAULT_FILE_TTL_MS = 10s`，单工作区 `DEFAULT_MAX_FILES = 200000`，保留最新 `DEFAULT_MAX_KEEP_FILES = 32` 文件），使用 PID+递增序号 `.tmp` 持久化缓存 `<DATA_DIR>/workspace-file-index.json`，在 `dispose()` 时先落盘再终止扫描，并与文件/上传变更联动失效。
- **[lib/card-summary.js](../../../lib/card-summary.js)**：单并发（`concurrency = 1`）卡片摘要队列，直调 `ctx.llm.stream`（首选 Flash + 最低推理强度）；自动跳过纯工具空回复与 `<= 200` 字（`CARD_SUMMARY_SHORT_LIMIT`），超过 `50,000` 字取头 15,000 + 尾 35,000，**15s 超时**（通过 `Promise.race` 响应取消并在结束时清理迭代器），支持并发 `await` 后状态复核与 `clear()` 复位，结果落盘 `cache/summary/`；另导出共享 `resolveSummaryModelSpec`、`streamLlmText` 与 `streamLlmTextWithRetry`。
- **[lib/supervisor-briefing.js](../../../lib/supervisor-briefing.js)**：工作区最近 3 轮普通父会话简报（`【近期主线】`/`【已达成】`/`【待继续】`）与子智能体 3 行诊断（`🎯`/`✅`/`⏳`，提取任务指令 + 最多 20 条尾过程事件），`BRIEFING_COOLDOWN_MS = 20s`、`BRIEFING_TIMEOUT_MS = 20s`，落盘 `cache/briefing/` 并记录 `sourceSessionIds` 支持 `purgeSessions` 与 `clear()` 清理。
- **[lib/supervisor-store.js](../../../lib/supervisor-store.js)** & **[lib/supervisor-chat.js](../../../lib/supervisor-chat.js)**：AI 总管 `Chat` 会话锚定 `<DATA_DIR>/internal-workspace/supervisor`（兼容旧 `supervisor-router/`），在 `<DATA_DIR>/supervisor/` 下通过内置 `runSerialized` 写锁与带重试的原子写入持久化 `state.json`（最近 100 轮）、不可变 `logs/messages.jsonl` 与 `logs/operations.jsonl`（2 MB 自动日志轮转）、分层记忆 `memory/global.md` / `memory/workspaces/<key>.md`（单文件上限 64 KB）及每轮回退检查点 `checkpoints/<turnId>/`（16 MB 备份上限与 200 项旧检查点裁剪）。
