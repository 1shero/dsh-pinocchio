# ai/ 与窗口内 AI 工作台

> [src/ai/](../../../src/ai/)（共 **62** 个模块）与 Host 侧 [lib/ai.js](../../../lib/ai.js)、[lib/ai-component.js](../../../lib/ai-component.js)、[lib/ai-held-store.js](../../../lib/ai-held-store.js)、[lib/ai-phase-service.js](../../../lib/ai-phase-service.js)、[lib/ai-sidechat-store.js](../../../lib/ai-sidechat-store.js)、[lib/ai-turn-diff.js](../../../lib/ai-turn-diff.js)、[lib/ai-turn-search.js](../../../lib/ai-turn-search.js)、[lib/ai-turn-summary-service.js](../../../lib/ai-turn-summary-service.js)、[lib/ai-turn-summary-store.js](../../../lib/ai-turn-summary-store.js)、[lib/session-transfer.js](../../../lib/session-transfer.js)、[lib/session-trash.js](../../../lib/session-trash.js)、[lib/orphan-session-patrol.js](../../../lib/orphan-session-patrol.js)、[lib/session-cancel.js](../../../lib/session-cancel.js) 与 [lib/shared-session-list.js](../../../lib/shared-session-list.js) 共同构成窗口内 AI 工作台。

AI 面板是**可选组件**：`pinocchio-ai`（包导出 `dsh-pinocchio/ai`，入口 [lib/ai-component.js](../../../lib/ai-component.js)）关闭后，Host 返回 `info.ai === false`，[windows/frame.js](../../../src/windows/frame.js) 自动隐藏所有 AI 按钮、会话标签、输入框和模型/权限选择器，窗口退化为纯文件/预览管理器。面板内容走 DSH 子 Slot `pinocchio.ai`（`kind: 'single', scope: 'root'`），外部 Client 插件可替换其单元视图，缺省回退内置 `AiUnitView`；预览面板同理走 `pinocchio.preview`。

---

## 1. 设计目标与上下游边界

- **设计目标**：把“文件夹即上下文”落入文件窗口左侧/右侧面板——无需先注册工作区即可在任意目录发起或续接会话；多窗口与同窗多单元围绕 `workspace → window → panel → unit → row → block` 规范层级运行；
- **效果摘要**：
  - 打开文件夹即可继续该目录最近会话，发送时自动建会话并绑定当前单元，不被并发 `loadWorkspaces` / `attachFolderSession` 刷新覆盖；
  - 实时流式跟随按 **原生 `remote:session` follow（兼容 Electron `file://` IPC 与认证 Web mux） → 同源 `/api/remote.mux` → Host pump + 200ms `sessionDrain` 轮询** 三级无缝降级（16ms 合并）；
  - 审批/提问通过**镜像宿主原生 pending**（每 300ms 经 `core/pending-inbox.js` `readNativePendingSource` 读取 Cordis `0.4.0` 冒号子服务 `uiSession:sessionStatus` / `ui.pendingInteractions` 写 `unit.ai.nativePending`）呈现并调用载体 `answer()`；等待期间轮询保活且当前轮次保持未闭合（`waitingForInput` 防误报「已完成」），原生卡消失后解包 `panelRuntime.unitOf(unitId).unit` 清理镜像卡并强制重装（`forceRearm`）流式跟随；
  - 支持 Wave 1（单轮摘要、跨轮次 Diff、本地+AI 混合搜索、Token 用量账本）、Wave 1.5 v2（不可变 `seq` 区间阶段章节、瀑布流吸顶章头、书签抽屉、树状时间线编辑态、Scheme B 收起与 Scheme 2 展开双向预绘制防晕锚点）与 Wave 2（顺便问一句 Sidechat 多开浮窗、未打开会话回复通知、孤儿会话巡查与会话回收站）；
- **上下游关系**：
  - 上游：[src/app.js](../../../src/app.js) 装配全套 AI 服务并挂载 `AiUnitView` 至 `pinocchio.ai`；[windows/frame.js](../../../src/windows/frame.js) 渲染 `SessionTabs`、标题栏模型/权限控件与 `pinocchio.ai` Slot；
  - 下游：调用 `rpc` 访问 Host 会话/摘要/阶段/Sidechat/迁移动作，通过 `markdownProvider` 渲染正文与代码块，读取 `files/` 提供的引用与拖放；不直接篡改宿主底层文件或绕过权限注册第二个 `$on` waterfall。

---

## 2. 会话列表、流式跟随与帧折叠核心

### 2.1 `ai/sessions.js`、`ai/direct.js`、`ai/polling.js` & `ai/conv-cache.js`

- **`ai/sessions.js`**：`createSessionMeta({ getState, samePath, isSubagentSession })` 导出 `{ folderSessions, archivedSessions, isPinned, isArchived, archivedIn, sessionLabel, isInsideFolder }`。按目录过滤、排除子智能体、置顶优先排序；`isInsideFolder` 支持子目录浏览保持上级工作区会话。
- **`ai/direct.js`**：`openDirectFollow({ sessionId, clientCtx, onFrames, onStatus })` 按三级优先级建立 `session/follow` 实时流：① 优先通过 Cordis `0.4.0` 冒号服务键 `clientCtx.get('remote:session').follow(req, signal)` 复用宿主原生会话流（支持 Electron `file://` IPC 与认证 Web mux）；② 仅在 `http(s)` 同源且原生载体不可用时直连同源 `/api/remote.mux`（不构造 `$events` 请求）；③ `ready` 超时 8s 或重连超过 3 次后切 `fallback`，由 `polling.js` 接管；[ai/test-mux.js](../../../src/ai/test-mux.js) 提供测试环境进程内 WebSocket 替身（也是 `scripts/state-allowlist.json` 唯一允许模块级状态的模块）。
- **`ai/polling.js`**：`createPolling(...)` 编排混合传输与生命周期：

| 常量 / 策略 | 默认值 | 作用说明 |
| :--- | :--- | :--- |
| direct 帧合并间隔 | **16 ms** | 对齐 Host pump ~30ms 节拍的浏览器合并上限 |
| fallback 轮询间隔 | **200 ms** | 无直连时调用 `sessionDrain` 拉取环形缓冲（Host 上限 3000 帧） |
| 会话列表周期同步 | **1000 ms** | `startSync()`（页面隐藏时跳过），Host 侧复用 `lib/shared-session-list.js` **800ms** TTL 缓存 |
| 空闲回退阈值 | **6 次** | 连续 6 次无帧后核查 `sessionState`，刷新 `busy` / `pendingInput` / `queue` |

  - 重连收到 `snapshot` 时经 `applyFramePreservingHistory` 保留已翻页加载的更早历史行与最小 `earliestSeq`；`stopIfIdle` 在等待首帧快照期间保留 10 tick 保护窗口且在 `pendingInput` 或 `nativePending` 活跃期间严禁停泵；`runSyncTick` 观测到 Host 列表报告 `running: true` 而本地尚未挂泵时自动自愈重连；建立 `openDirectFollow` 前先登记 `directStreams` 槽位并在回调入口校验证件，拦截已替换/关闭旧直连流的延迟事件。
- **`ai/conv-cache.js`**：`createConvCache({ rpc, createConversation, applyFrame })` 维护 LRU 上限 **6** 个会话，支持 `prefetch(sessionId)` 预热标签页切换及 `cloneTo` 支持跨工作区移动瞬时 0ms 切换。

### 2.2 `ai/conversation.js`、`ai/process-rows.js`、`ai/assistant-text.js` & `ai/projection-badges.js`

- **`ai/conversation.js`**：`createConversationReducer({ trace, build })` 将底层事件折叠为规范会话模型（`rows`、`tools`、`live`、`turns`、`presented`、`presentedVersion`、`activeTurn`、`inbox`、`requestConfig`、`projections`、`hasMore`、`changes`）：
  - **严格跳过与静默过滤**：通过 `core/ai-events.js` 的 `createCompactionPruneTracker` 跳过 `compaction/prune` 之后的旧 `tool/result` 重放（辅以跨分页旧 turn 孤立结果保护）；过滤 `SILENT_USER_MESSAGE_KINDS`（`compact-checkpoint`、`runtime-context`、`skill-catalog`、`time-context`、`user-approval`、`repeat-tool-reminder`、`skill-invocation`）；
  - **气泡与唤醒卡分类**：`data.source.kind === 'user'` 生成用户气泡并保留图片/文件附件；非人工唤醒消息（`subagent-settled`、`agent-message`、`team-message`、`schedule`、`cron`、`tool-jobs`、`cordis-host-runner`、`goal`、`webhook` 等）生成 `kind: 'turn-trigger'` 行；
  - **幂等去重**：相同 `seq` 事件自动跳过，保障先直连后补历史不会双气泡。
- **`ai/process-rows.js`**：导出 `classifyLiveFrame`（Host/Client 共用的 live 帧分类器：`snapshot` / `event` / `stream-start` / `stream-chunk` / `stream-end` / `ignore`）、`classifyToolCategory`（区分 `code` 与 `tool`）与 `attemptActivity`（`thinking`/`output`/`tool`/`code`/`error` 状态派生），供窗口视图与工作区总管 M9.4 实时指示灯共享。
- **`ai/assistant-text.js`**：提取 `snapshotAssistantText`、`eventAssistantText`、`textFromCompactStream`（`ASSISTANT_TEXT_MAX = 4000`）。
- **`ai/projection-badges.js`**：归一化 `todos` / `goal` / `modelSelection` / `permissions`；AI 面板头只渲染 TODO/目标胶囊，模型与权限统一由窗口标题栏交互选择器展示，避免重复徽章。

---

## 3. 行派生、交互视图与共享输入栏

### 3.1 `ai/rows.js`、`ai/native-rows.js`、`ai/rows-view.js` & `ai/dsh-primitives.js`

- **`ai/rows.js`**：纯函数 `chronologicalRows`（按 turn/time/seq 排序）与 `deriveRows(rows, { toolGroupThreshold=3, foldProcess=true, busy, activeTurn })` 产出 `user/pending/assistant/tool/tool-group/process/notice/approval/question/change/artifact` 行；另有 `ai/row-cache.js`（监听包括 `tool.error` 在内的原地字段变更刷新版本号）与 `ai/row-memo.js`（`reconcileRows`、`sameConversationRowProps`、`sameTurnTailRowProps`、`createStableRowHandlers`；`rows-view.js` 对 `ConversationRow` 与 `TurnTailRow` 均做 `React.memo` 记忆化，避免滚动或单条切换引起无关行重渲染）。
- **`ai/native-rows.js` / `ai/turn-fold.js` / `ai/process-summary.js`**：插入合成 `turn-process`（整回合折叠控制，锚定至同轮首个过程/推理行前；`turn-fold.js` 识别 `waitingForInput`，在等待审批/提问期间保持开放轮次不误标「已完成，用时 X 秒」）与 `turn-tail`（`ChangedFilesCard` 持最新 `onChangedMetaRef` 回调、`PresentedFilesSection`、`TurnUsagePill`），由 `rehomeFoldedTurnTails` 在折叠时重挂尾卡；`native-rows.js` 与 `dsh-primitives.js` 同步覆盖 DSH `0.3.0` 更名与新增内置工具（`document_render`、`document_convert`、`document_recalculate`、`enter_worktree`、`cordis_inspect` 及原始 `cua` 桌面操作工具与 `IconCursorOutline` 图标）的展示文案与图标映射，并兼容 `0.3.0-rc.4` 省略 `description` 的 `bash` 工具参数。
- **`ai/dsh-primitives.js` & `ai/rows-view.js`**：优先复用宿主 `@deepseek-ai/dsh-client-ui-primitives`（`DisclosureRow`、`TextShimmer`、`StateDot`、`DiffBlock`、`TerminalBlock`、`WebBlock`、`ReadBlock`、`SearchBlock`、`FileTypeIcon`、`ImageLightbox` 等），缺失时回退 `#dsw-icon-*` sprite 与内置 DOM（fallback 灯箱支持 `Escape` 关闭）；`MessageImageGallery` + `ImageAttachment` 缓存上限 48 张缩略图、支持原图灯箱；`TurnUsagePill`（`.fm-ai-usage-popover`）与 `PresentedFileCard` 更多操作菜单（`.fm-delivered-menu`）经 `AnchoredFloatingPortal` + `computeFloatingAnchorPlacement` 通过 `createPortal` 渲染至 `.fm-root` 顶层（`position: fixed; z-index: 9690`），按视口留 `10px` 边距钳制并支持自动下翻及 `.fm-ai-flow` 滚动/`resize`/外部点击/`Esc` 自动收起，避免被章节色条与窄分屏单元边框裁切（无 `createPortal` 时自动回退内联）。
- **`ai/disclosure.js` & `ai/group-body.js`**：共用过程组折叠外壳、滚动限高与 24px 边缘淡出（`onOpenChange` 回调在 `setOpen` state updater 外安全触发）。

### 3.2 `ai/interactive.js`、`ai/interactive-card.js` & `ai/protocol-adapter.js`

- **`ai/interactive.js`**：纯归一化与校验工具（`OUTCOME_KINDS`、`approvalOutcome` 仅接受 `allowed-once|rejected` 并明确拒绝 `always-allow`；`createQuestionDraft`、`buildQuestionAnswers`、`questionCardOutcome`）；
- **`ai/interactive-card.js`**：导出 `createInteractiveCard`、`createNativePendingCard` 与纯辅助函数（`resolveLocalizedValue`、`isCuaFirstUseQuestion`、`matchApprovalIntentQuestion`、`readPendingCountdown`），统一服务于 `AiUnitView`、通知中心抽屉、工作区总管待处理收件箱与 Toaster 浮层：`NativePendingCard` 订阅宿主 `PendingQuestion.subscribe()` 与 `getSnapshot()`/`snapshot()`（无缝兼容无订阅载体），实时展示阻塞倒计时 `autoReject` 与前台倒计时 `countdown`，并严格仅在用户实际交互（指针移动、点击、聚焦、按键或勾选）时触发 `autoReject.hold()` / `pending.takeTime()`（绝不在挂载时自动冻结）；支持单题 `intent.kind === 'approval'` 本地化单点授权卡（`cua-app-access` 提供默认未勾选「记住此应用选择」复选框提交 `Allow for this session`/`Always allow`/`Deny`/`Always deny`，`cua-system-input` 无记住项；标准 `kind === 'approval'` 审批卡仍严格禁绝 `always-allow`）以及带精确防伪判别的 `cua-first-use` 首次使用中文说明卡；
- **`ai/protocol-adapter.js`**：Host 侧适配器仅暴露 `questionAnswer` 与 `status()`，不拦截原生审批 waterfall，也不伪造审批成功。

### 3.3 `ai/unit-view.js`、`ai/session-tabs.js` & `ai/session-menu.js`

- **`ai/unit-view.js`**：渲染单个 AI 会话单元（同面板支持最多 `AI_MAX_CONCURRENT_UNITS = 4` 个单元并排，`onActivateUnit` 切换本窗输入焦点与 `.fm-ai-active` 高亮）。集成：
  - `ai/row-virtualizer.js`：阈值 30 行、overscan 4、测量型变高虚拟窗口；`estimateRowHeight` 对 `>= 2500` 字符长文本直接 O(1) 截顶返回 `1200px` 避免大字符串逐字符扫描，`computeRowWindow` 对 `pinRowKey` 启用防爆窗护栏（`maxBridge = Math.max(16, overscan * 2)`，当 `pinRowKey` 远离当前 `scrollTop` 时以目标行为中心挂载而非跨数百行撑爆 DOM）；`AI_CONTENT_MAX_WIDTH = 800` 与 `computeReadingColumnWidth` 保证宽屏恒定 800px 排版测量宽度，宽度调整按比例缩放高度缓存并用 `useLayoutEffect` 同步 `scrollTop`；`unit-view.js` 在存在待提交的 `collapseAnchorRef` / `expandAnchorRef` 或刚抵达的 `await-row` 目标行时于 Render 1 直接按目标偏移居中计算虚拟窗口（防止全部展开或翻页定位时首帧过量挂载），同时在近距 `startSmoothFlowGlide` 平滑跳转期间经 `smoothGlidingRef` 暂缓中间态 `setScrollInfo` 与 `syncReadingAnchor` 并在 `onDone`/`cancelSmoothGlide` 单次落盘、挂载 500ms 锚点守卫，且缓存 `decoratedFlowRowByKeyRef` 消除滚动期全表 `Map` 分配；
  - `ai/bookmark-drawer.js`：Scheme A 自适应书签大纲抽屉（`BOOKMARK_DOCK_BREAKPOINT = 660px` 自动在停靠与浮层模式间切换，默认宽 276px `[236..420]`）与折叠态悬浮书脊（停靠关闭 `t=0ms` 即刻预留 22px 避免二次重排，滑出后淡入防 Glass 重影；`BookmarkSpine` 经 `React.memo` + `sameBookmarkSpineProps` 记忆化且保留组件名 `BookmarkSpine`，由 `unit-view.js` 注入稳定的 `stableSpineHandlers` 回调）；CSS 布局隔离方面对 `.fm-ai-flow` / `.fm-tl-chapter` 声明 `contain: layout style`、对 `.fm-ai-workspace .fm-ai-flow-shell` 与 `.fm-bm-drawer.is-docked` 声明 `contain: strict`；书脊悬浮气泡由独立 `createSpineCalloutStore()` + `.fm-root` 顶层 `<BookmarkSpineCalloutHost />`（`useSyncExternalStore` + `sameSpineCallout` 结构去重）驱动，不走全局桌面 `store.patch`，且 `BookmarkSpine` 抑制鼠标 `pointerdown → focus` 重复触发 `openCallout`（保留键盘 `:focus-visible`）；`unit-view.js` 结合已加载行最小 `seq` 经 `reconcilePhasesLoadedWithMinSeq` 实时同步章节 `loaded` 状态并重测高度，点击未加载或部分加载的较早章节色条时以 `preserveScroll: false` 向前翻页、清理旧 `pagingAnchorKey`、保持离底 `holdMs: 1200` 并通过 `await-row` 等待 `decoratedFlowRows`/`phaseTick` 提交后平滑定位；`onPanelKeyDown` 中 `Escape` 关闭弹窗/搜索不受书签抽屉开关阻塞，组件卸载时同步清理平滑滑动与到达动效；
  - `SCROLLBAR_SETTLE_MS = 280` 防开窗滚动条闪缩、离底「回到底部」胶囊与底部原生 pending 镜像卡；`registerTurnJumper` 扩展支持 `(turnNum, { targetSeq, expandToFull })`，等待会话初始 `polling.seed` 完成后复用 `effectiveLoadEarlier` 跨页自动翻页定位（上限 20 页），供工作日程一键直达精确轮次使用（配合 `src/app.js` 5 秒自动过期的单次 `pendingTurnJump` 暂存）。
- **`ai/session-tabs.js` & `ai/session-menu.js`**：每窗按 `runtime.activeSessionOf(win.id)` 独立高亮；多并发场景自动将未打开会话收进「其他会话(N)」上拉栏；已归档会话独立收进「已归档(M)」上拉栏（只读浏览，输入区切换为 `.fm-cmd.is-archived` 禁用并提示「已归档会话无法发消息」）；非唯一标签支持拖出拆分为独立 AI 窗口，标签右侧悬浮 `×` 关闭单元/面板/窗口；右键菜单支持置顶、重命名、分叉、归档与移入会话回收站。

### 3.4 输入区、队列、附件、补全与草稿

- **`ai/composer-bar.js` & `ai/queue-dock.js`**：共享自增长输入框（1 行 28px 到 14 行 336px）与上方 `QueueDock`（单条直显、多条折叠，支持编辑/删除/`steer` 插话），由 `WindowFrame` 与 `SidechatFloatCard` 共同复用；提供 `+` 命令启动器（文件、`/goal`、`/plan`、`/feedback`、`/compact`、`/permission`、`/model`、`/export` 等原生本地化入口）、`@` 与 `/` 弹层及外部拖入/粘贴自动分流（附件添加失败时不覆盖错误提示）；
- **`ai/composer.js` & `ai/send-queue.js`**：按会话（未建会话时按窗口）独立在途 FIFO 队列，同工作区不同会话可并发发送互不阻塞；新建会话路径在 `sessionFollow` / `startDirect` 之前先行应用 `applyPendingAiOptions`（并同步 `conv.projections`），确保发送前预设的模型/权限（如 `只读`）不会在标题栏胶囊回弹；发送先建 `pending:<requestId>` 气泡（`ai/pending.js`），收到 `source.rpcId` 回声后自动消除；
- **`ai/composer-attachments.js` & `ai/attachments.js`**：优先走 `/api/pinocchio/session-upload` 流式通道（回退 `sessionUploadImage` / `sessionUploadFile`），与宿主 `deepseek-harness` 原生限额完全对齐（图片直接采纳宿主 `attachments.limits`，默认单张 50 MiB、单条 20 张、图片总计 200 MiB、64M 像素、65535 边长；通用文件不设人为大小/数量上限、允许 0 字节且不占用图片配额）；
- **`ai/held-model.js`、`ai/held-entry.js` & `ai/held-popover.js`（懒加载于 `client-ui-overlays.js`）**：输入框「待发消息（Held Messages）」多条目暂存与提醒系统，复用 `.fm-cmd-sidechat-float` 双态胶囊（非空变 `存入待发`、`Alt+Enter` 快捷存入；空态点击打开 4 Tab 浮层：`当前会话`/`本工作区`/`独立`/`全部`，支持双击就地编辑、失焦/`Esc` 自动保存、松耦合跨改名/迁移自动归入 `独立`、一键发送/载入主输入框与 5 秒撤销），持久化于 `<DATA_DIR>/ai-panel/held-messages/`（`lib/ai-held-store.js`），与 `lib/cache.js` 缓存清理完全隔离；
- **`ai/mentions.js` / `ai/commands.js` / `ai/references.js` / `ai/options.js` / `ai/drafts.js`**：`@` 路径补全、`/` 技能命令、文件引用 `@"path"`、模型/推理强度/权限回填及 `MAX_DRAFTS = 100` 的草稿持久化。

---

## 4. Wave 1 / 1.5 v2 / Wave 2 核心增强引擎

### 4.1 Wave 1：单轮摘要、跨轮次 Diff、混合搜索与用量账本

| 能力 | Client 模块 | Host 模块与持久化 | 关键契约与限额 |
| :--- | :--- | :--- | :--- |
| 单轮摘要与精简 | `ai/turn-summary-client.js` | `lib/ai-turn-summary-service.js`、`lib/ai-turn-summary-store.js` | `AUTO_COMPRESS_MIN_CHARS = 400`、`USER_AUTO_FOLD_CHARS = 300`、`TITLE_MAX_CHARS = 30`、批并发 `AI_TURN_BATCH_CONCURRENCY = 2`；`turnAnswerHash` / `extractTimelineTurns` / `resolveTurnCompactPlan` 支持注入每会话 `hashCache`（`Map`，零模块级状态）避免重复计算 SHA-1；响应携带 `catalogReady` 防止冷启动期模型目录未就绪锁死 `hydratedKeys`，默认空模型/空提示词配置下启用 `allowAnyPromptHash` 缓存回退兼容跨版本模型升级（自定义模型或提示词仍严格按 `promptHash` 隔离）；存储于 `<cacheRoot>/summary/turn-summaries.db`（WASM `sql.js`，支持深达 32 层的 Fork 祖先共享、多级 Fork 区间重叠去重、SQLite `BEGIN/COMMIT/ROLLBACK` 事务、`reset()` 清理库文件、`startBatch` 占位防重入与信号隔离；另托管工作日程 Schema v3 派生缓存表 `schedule_session_meta` / `schedule_turn_index`（含 `trigger_kind` / `opening_prompt`、选择性迁移、`getWriteVersion`、`upsertScheduleSessionsTailBatch`、`getScheduleSessionTurns`、`pruneOrphanedScheduleSessions`、`getScheduleCacheStats` 与安全仅清日程索引的 `resetScheduleIndex`）、串行幂等 `ensureScheduleSessionTurnsIndexed`、单职责跨原生 Fork 章节同步 `syncRangePhasesToForks` / `syncSpanPhasesToForks` / `syncManualPhasesToForks`、单事务原子 `saveManualPhasesAndSync`、零成本回填 `backfillForkFamilyPhases` 及 `countSharedForkSessionsForRange`） |
| 单轮/章节 Diff | `preview/panel.js` | `lib/ai-turn-diff.js` | 三级解析回退：`workspaceChanges` 单文件 Patch → `edit`/`write`/`apply_patch` 工具参数合成（收紧 `sameFilePath`、512 KB 累计回放上限与 `apply_patch` 回退、`seq` 分页止点保护） → 只读 `git diff` fallback；二进制或无 Diff 诚实返回 `fallbackToFile: true` |
| 本地+AI 混合搜索 | `ai/turn-search.js` | `lib/ai-turn-search.js` | 本地关键字命中后由 Flash 精排（或 0 命中语义兜底）；输入载荷严格截顶 `AI_TURN_SEARCH_MAX_CHARS = 24000`（优先保留候选与最近 80 轮），严格白名单校验轮号防止幻觉，输出 Top 1..5（`reason <= 36` 字）并缓存于 `search_cache`；Host 侧支持 `inflight` 并发去重、`clear()` 与 `dispose()` |
| 用量账本弹窗 | `ai/usage-ledger-modal.js` | `lib/ai-turn-summary-store.js` | 持久化于 `%LOCALAPPDATA%\dsh-pinocchio\ai-usage-ledger.db`（`usageDirty` 仅在落盘成功后清零，`clearLogs` 失败直接报错不误报成功），记录回复/用户精简、AI 精选搜索、卡片摘要、通知摘要、总管简报/Chat 标题 7 类后台调用 Token、耗时、重试次数与 CSV 公式注入防护导出 |

### 4.2 Wave 1.5 v2：`seq` 锚定阶段章节、只读高思考分块 Agent 与时间线

- **底层规范轮次与展示主轮次分离**：Client（`turn-summary-client.js` `extractTimelineTurns`）与 Host（`lib/ai-phase-service.js`）严格按事件 `seq` 升序切分 **1..N 规范轮次**，每轮锚定 `startSeq <= seq <= endSeq < next.startSeq`（并记录 `endTs >= ts`，支持 `{ includeInFlight: true }` 供日程捕捉进行中尾轮；并在遇到取消/异常 `turn/end`、`turn/start` 或连续未回复 `user/message` 间隔 >10m 时及时封口、限制异常延迟 `endTs` 防止跨夜拉长）；UI 派生 `displayTurn` / `displayBadgeKind`——仅开启新宿主回合的人工轮次顺编 `#1..#N`，中途插话与非人工唤醒分别显示 `插话` / `子智能体` / `后台任务` 中性胶囊；`NON_SPLITTABLE_TRIGGER_KINDS`（`subagent-settled`、`agent-message`、`team-message`、`tool-jobs`、`goal`）严格绑定前序人工任务，禁止独立开章。
- **高精度只读分块 Agent（`lib/ai-phase-service.js`）**：
  - 使用独立只读 Agent 会话（锚定 `internal-workspace/temp`，优先 `settings.ai.phaseModel` 或 DeepSeek Flash 4.1，推理强度 `high`，无 maxTokens 上限，**900s 硬超时**，`isPathInsideRunDir` 在传入 `workspaceCwd` 时严格按其解析并严禁越界回退，事件分页上限 80 页，失败/取消或非增量作用域返回空分块时零破坏保留旧章节，作业记录上限 64 条）；
  - 支持已归档会话受控尾章封口（`allowTailCap: true`，须由 `index.js` 核验 `archivedSessionIds` 后放行；单话题返回空分块时自动合成为 1 个闭合章，活跃会话始终严守开放末尾铁律）、跨月完整历史整理（`scope: 'full-unorganized'` 基于 SQLite 全量既有章节自动判定增量或全量）、完整事件载入校验（仅 `complete === true` 时才写入 `schedule_turn_index` 防止局部截断污染索引），以及跨原生 Fork 双向章节同步（保护目标本地手动锁及被阻断区间内未锁章节、忽略被拒绝切分点）与 `getPhases` 零成本自动回填；
  - 向 Agent 传入完整用户输入、首工具调用前的 `initialReasoning`、回复摘要、Git commit 提取结果、时间间隔与落盘绝对路径 `raw/turn-NNN-*.md`，不确定时允许主动 `read` 原文核实；并输出结构化分块依据 `rationale`（`cutSummary`、`confidence`、`clues` 与 Host 核实的 `inspectedTurns`）；
  - `session_phases` 表通过 `PHASE_SCHEMA_VERSION = 2` 自动忽略旧版 v1 错位章节。
- **前端编排与防晕折叠**：
  - `ai/phase-client.js`：协调 `aiPhaseGet` / `OrganizeHistory`（`incremental` / `all` 最多 50 轮 / `recent` 默认 20 轮 / `range`）与 850ms 轮询（容错 5 次瞬态错误），同步推送任务卡至通知中心；通过 `rememberAnchors` 在轮询期间保留更早的全量锚点（不因旧尾页或空锚点覆盖）、在异步/同步 `done` 时以 `bypassInflight: true` 强制刷新并用按会话递增的 `hydrateGen` 防止较慢的旧 `aiPhaseGet` 响应回退最新章节状态；
  - `ai/phase-editor.js` & `ai/timeline-drag.js`：纯剪辑式边界编辑状态机与 WAAPI FLIP 磁吸分隔条拖拽（成对调用 `dragShield`）；
  - `ai/timeline-view.js` & `ai/phase-organize-modal.js` & `ai/phase-overlay.js`：均懒加载于 `client-ui-overlays.js`；时间线后台自动翻页上限 `TIMELINE_AUTO_SYNC_MAX_PAGES = 20`（`phase-unit-controller.js`），支持浏览态/编辑态切换（内联重命名同步维护 `undoStackRef` 撤销栈）与顶层右键/分块依据浮窗；`TimelineView` 经 `React.memo(TimelineView, sameTimelineViewProps)`（抽屉关闭态冻结重渲染，开启态按全量数据/高亮/稳定回调 prop 比对，配合 `unit-view.js` 的 `stableTimelineHandlers`）与 `useMemo` 缓存 `effectivePhases` / `browsePartition` 消除跳转与滚动期重复渲染，并在书签抽屉模式（`drawerMode === true`）下对收起章节惰性卸载 `.fm-tl-ch-body`（收起时保留 `280ms` CSS Grid 过渡后再卸载，筛选态自动展开），避免 200+ 轮长会话抽屉伴随 ~1,500 个隐藏网格节点拖慢布局；
  - `ai/phase-sticky-collapse.js` & `ai/collapse-anchor.js` & `ai/phase-unit-controller.js`：
    - **收起（Scheme B）**：`computeCollapseAnchorLayout` + `runCollapseAnchorLock` 执行绘制前同步锚点锁定（`sticky-top` / `header-exact` / `message-click` / `safe-top`）、动态尾部缓冲垫（`computeTailCushionPlan` / `reclaimTailCushionOnScroll`）与方向性收起遮罩（`COLLAPSE_EASE = 'cubic-bezier(.32,.72,0,1)'`，零 `backdrop-filter`）；
    - **展开（Scheme 2）**：`computeExpandAnchorLayout` + `runExpandAnchorLock` 统一承接 AI 精炼回复展开、长用户消息展开/取消折叠、以及单章展开与全部章节展开（经 `phase-unit-controller.js` 可选第 8 动作 `prepareExpandAnchor` 路由，彻底消除主线程 `startSmoothFlowGlide` 逐帧写 `scrollTop` 循环）——在绘制前同步锁定 `scrollTop`、避让活跃吸顶章头、同步回收多余尾垫 `tailCushionPx`、挂载 700ms 锚点守卫（`allowTailCushion: false`）并播放纯 GPU WAAPI 展开/补位动效（`.is-phase-body` 仅动画内层 `.fm-ai-row` 以保持 3px 章节竖线连续；`prefers-reduced-motion` 下跳过 WAAPI 仍保持 0px 同步定锚）；
    - **远距章节/书脊跳转（预绘制直锁 + 纯 GPU 到达动效）**：对于超过 `1.5 × viewport` 的远距跳转（`plan.mode === 'glide'`，涵盖书脊色点与时间线章节/远轮次跳转），`unit-view.js` 直接以 `destTop` 为目标跳过 540px 滑行助跑，并在绘制前同步写 `flow.scrollTop = destTop`、回收多余 `tailCushionPx`、同步吸顶与阅读高亮、挂载 700ms 锚点守卫并调用 `playWaterfallJumpArrival(flow, direction)` 仅对当前视口可见 `.fm-ai-vitem` 播放纯 GPU 方向到达滑入（`±64px → 0`，`220ms`，支持用户滚轮/卸载立即取消且尊重 `prefers-reduced-motion`）；同时 `pendingJump` 活跃期间跳过未设新 `scrollTop` 前的冗余 `syncSticky`，且 `phase-unit-controller.js` `jumpChapter` 仅当目标章确实处于收起态时才传入 `nextCollapsedIds` 避免全表重装饰；`playWaterfallJumpArrival`、`playWaterfallExpandFlip` 与 `runCollapseAnchorLock` Step 4 均严守「先批量读布局、后批量写 `el.animate()`」两阶段批处理杜绝强制同步重排；
    - **抗 Transform 布局读数与常驻吸顶监听**：导出 `layoutRelTop` / `layoutRelBottom`（优先读取不受活跃 WAAPI `transform` 影响的 `offsetTop`/`offsetHeight`，回退至扣除 `matrix(..., ty)` 的 `getBoundingClientRect` 并兼容仅含 `{ bottom }` 的测试桩），供 `enforceAnchorGuard`、`runExpandAnchorLock` 与 `bindWaterfallStickyHeader` 共用；`bindWaterfallStickyHeader` 支持接收实时 `mountedRangeRef`（兼容普通 `{ start, end }` 对象），滚动及虚拟窗口漂移时仅做轻量同步而不销毁重建 `ResizeObserver`；
    - **静默诊断与错误边界**：双击切换精简/原文全链路接入 [core/compact-diag.js](../../../src/core/compact-diag.js) 静默诊断探针（动效结束后 `380ms` 单次 DOM 校验快照，避免动画中途强制回流与高频 `localStorage` 写入）与 [ui/error-boundary.js](../../../src/ui/error-boundary.js) 错误边界，关键切换边界或异常时落盘 `localStorage['dsh-fm.compact-diag.v1']` 并可通过 `window.__FM_COMPACT_DIAG__.dump()` 导出。

### 4.3 Wave 2：Sidechat（顺便问一句）、回复通知、交互历史与孤儿巡查

- **Sidechat 顺便问一句**：
  - Host：[lib/ai-sidechat-store.js](../../../lib/ai-sidechat-store.js) 严格原子落盘 `<DATA_DIR>/ai-panel/sidechat-sessions.json`（`schemaVersion: 1`，`nativeOrigin: 'side' | null`，去除重命名失败后的非原子写降级），自启动起同步暴露 `isHidden` / `getHiddenSessionIds` 保证未转正 Sidechat 及分支转正后的原 `side` 子会话 100% 隐藏于普通列表、指标与简报；底层在宿主安装了官方 `@deepseek-ai/dsh-client-ui-sidechat` 时优先复用 `ctx.sidechat.fork`（并经 `sessionQuery.observeSession(..., { projectionMode: 'none' })` 补齐 `forkAtSeq` 后在 `finally` 释放句柄），否则直接调用 DSH `0.4.0` 核心内置 `sessionController.forkSession`（写入原生 `meta: { origin: 'side', parentSession }`、采用 `cut: { kind: 'latest-started' }` 且冷观察优先取 `persistedEventCount - 1`，并在挂载前后清空继承的 `inbox`/`todos`/`plan`/`goal`，原生隐藏于宿主左侧栏而全链路无需 `temp` 隔离）；「转正到当前工作区」对不可变 `origin: 'side'` 会话通过 `sessionController.forkSession(..., { cut: { kind: 'latest-started' } })` 零模型调用分支出普通主会话（运行中亦支持）、同步真实 `workspaceId` / `workspaceSnapshot`、取消并携带 `stopActivity: true` 归档原侧边会话且持久化保持 `archived: true`；主会话搬迁克隆时保留 `header.origin = 'side'`、重映射 `parentSession` 与 `replaceMigrated` 中的 `nativeOrigin`；
  - Client：[sidechat-entry.js](../../../src/ai/sidechat-entry.js) 驻留 `client.js` 渲染输入栏悬浮「增量检测」与「顺便问」胶囊按钮；[sidechat-float-model.js](../../../src/ai/sidechat-float-model.js) 管理纯状态契约（`SIDECHAT_MAX_FLOATS = 3` 个并发浮窗、空闲 LRU 淘汰、`SIDECHAT_Z_BASE = 9640..9649` 层级与原文字块带入主对话 `bringVerbatimTextToMain`）；[sidechat-bubble.js](../../../src/ai/sidechat-bubble.js) 与 [sidechat-float.js](../../../src/ai/sidechat-float.js) 懒加载于 `client-ui-overlays.js`。
- **未打开会话回复通知（[src/ai/reply-notifier.js](../../../src/ai/reply-notifier.js)）**：
  - `isOrdinaryUserSession` 仅监控普通用户会话，通过 `defaultIsInternalPath` 自动过滤 `/.dsh-internal/`、`/dsh-pinocchio/toasters` 与 `/dsh-pinocchio/supervisor` 内部路径及子智能体；Host [lib/reply-summary.js](../../../lib/reply-summary.js) 仅缓存成功的 LLM 摘要并在落盘前复查 `disposed`；
  - 检测未在任何可见窗口或工作区预览打开的会话完成后，调用 `notifReplySummarize` 弹出 6.5s 浮窗卡：点击卡片直接进会话（不写通知中心），点 `×` 忽略不存档，超时自动消隐后调用 `notifReplyCommit` 落盘 `notifications.db`；一旦用户打开该会话，`syncViewedReadState` 立即清除未读。
- **审批/提问历史（[src/ai/interaction-history.js](../../../src/ai/interaction-history.js)）**：保留 `AI_HISTORY_STORAGE_KEY` 兼容迁移旧 `localStorage` 数据并写入 `notifications.db`（上限 `MAX_AI_HISTORY_ITEMS = 200`）；`extractPendingTitle`、`extractPendingDetail` 与 `summarizeAiOutcome` 复用 `interactive-card.js` 判别器与本地化解析器，为 `cua-first-use`、`cua-app-access`、`cua-system-input` 等 CUA 交互输出中文标题、摘要与决策标签。
- **会话迁移、安全取消、会话回收站与孤儿巡查**：
  - `ai/session-actions.js` + `ai/session-transfer-client.js` + `lib/session-transfer.js`：驱动同盘/跨工作区移动、复制与 Sidechat/Toaster 转正（支持 3 并发子智能体树克隆、取消全回滚、双边锁防重入、`dispose()` 立即终止状态轮询）；
  - `lib/session-cancel.js`：统一以 `Promise.resolve` + `try/catch` 包装 `sessionController.cancel`，防止宿主同步返回 `undefined` 触发 `.catch is not a function`；
  - `lib/session-trash.js` + `lib/orphan-session-patrol.js`：实现一级会话回收站（`session-trash.json` / `purged-sessions.json`）与 4 类残留只读扫描（`orphan-subagent`、`orphan-sidechat`、`stray-toaster`、`stray-prism`，保留最近 `ORPHAN_KEEP_ARCHIVED_LIMIT = 3` 条已归档运行记录供排障，`orphanSessionPatrolScan` 在 `waitWorkspaceBaseline(1200)` 就绪后方可执行）。
