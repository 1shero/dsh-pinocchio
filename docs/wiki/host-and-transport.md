# 通信通道与宿主能力映射

> 本页对应 `lib/http-routes.js`、`lib/action-catalog.js`、`index.js`（Host 半）及 `src/core/bridge.js`、`src/ai/direct.js`、`src/app.js`（Client 半）的真实通信契约。

---

## 1. Client ↔ Host HTTP 路由（7 类 / 13 条精确路由）

所有浏览器到插件 Host 的请求一律复用宿主同源鉴权边界，**不注入自造令牌、不使用静态资源不兼容的 `host.call`**。`lib/http-routes.js` 全部 13 条路由均通过 `ctx.webServer.register({ kind: 'exact', auth: 'required', path, handler })` 显式声明认证策略，并双版本兼容 DSH `0.3.0+` 与 `0.2.2`：
- **DSH `0.3.0+`（`peer !== undefined`）**：由 WebServer 在入站阶段完成来源与凭据校验并传入第 3 参 `peer`；handler 严格要求 `peer?.principal?.kind === 'owner'`（非 owner Peer 如 LiveShare 访客直接返回 `403`，**不**在 handler 内重复调用 `connection.admit()`）。
- **DSH `0.2.2`（`peer === undefined`）**：无缝回退调用 `ctx.connection.requestRejection({ headers })`。

以下为全部 **7** 类精确路由（共计 13 个 exact path 条目，含 7 个分块脚本）：

| 路由路径 | HTTP 方法 | 安全策略与请求约束 | 用途与响应形态 |
| :--- | :--- | :--- | :--- |
| `/api/pinocchio/rpc` | `POST` | `auth: 'required'` + owner-only `peer`（0.2.2 回退 `requestRejection`，401/403）；非 POST 返回 405；JSON 格式错误返回 400 | 插件全部业务动作总入口。请求体 `{ action, payload }`，经 `lib/action-catalog.js` 白名单校验与 `index.js` dispatch 处理；成功返回 `200 { ok: true, value }`，业务错误返回 `200 { ok: false, error }` |
| `/api/pinocchio/pdf` | `GET` / `HEAD` | owner-only / 同源鉴权；校验 `sec-fetch-dest` 属于 `iframe / embed / object / document / frame`；`resolvePdfPath` 仅允许绝对路径、`.pdf` 后缀及普通文件 | PDF 内嵌阅读器字节流。支持单段 `Range`（206 Partial Content / 416）；强制 `inline`、`nosniff`、`cache-control: no-store` 与 `default-src 'none'; object-src 'none'; frame-ancestors 'self'` CSP。客户端 `src/preview/actions.js` 发起相对路径 `api/pinocchio/pdf?path=...`（在根路径页面下等价命中本路由） |
| `/api/pinocchio/wallpaper` | `GET` / `HEAD` | owner-only / 同源鉴权；校验 `sec-fetch-dest` 属于 `image / empty / document`；由 `lib/wallpapers.js` 解析安全 `id` | 流式读取 `%LOCALAPPDATA%\dsh-pinocchio\wallpapers\` 下的自定义进口壁纸（按文件头魔数检测真实 MIME，禁止信任文件名后缀；附加 `private, max-age=31536000, immutable` 强缓存头） |
| `/api/pinocchio/upload` | `POST` | owner-only / 同源鉴权；`MAX_UPLOAD_BYTES = 2 GB`（超限返 `413`）；`resolveUploadTarget` 校验绝对 `destDir`、禁用 `..`/驱动器前缀/Windows 非法文件名字符与空字节（`400`） | 浏览器拖入外部 OS 文件（无法读取原生 `path` 时）的流式上传降级通道。Query 参数 `destDir`、`relPath`（或 `name`）、`conflict=rename \| overwrite \| skip`；先写入 `.dsh-upload-<uuid>.part` 临时文件再原子 `rename` 落盘，异常或中断自动清理 `.part` 并触发文件变更/工作区索引失效联动 |
| `/api/pinocchio/held-blob` | `POST` / `GET` / `HEAD` | owner-only / 同源鉴权；`GET`/`HEAD` 校验 `sec-fetch-dest` 属于 `image / empty`；图片遵循宿主 `imageLimits`，通用文件无大小上限且允许 0 字节；禁用路径穿越 | 「待发消息」独立永久附件流式写入与读取通道（存盘于 `<DATA_DIR>/ai-panel/held-messages/blobs/`，不随缓存清理删除），支持缩略图预览与「载入输入框」无损水合 |
| `/api/pinocchio/session-upload` | `POST` | owner-only / 同源鉴权；校验必填 `sessionId`；绕过 64 MiB JSON RPC 上限 | 浏览器 `File`/`Blob` 直通宿主 `fileUploads.uploadImageStream` / `uploadStream` 的流式附件上传通道，返回真实 `receiptId` |
| `/api/pinocchio/bundle/<name>.js` | `GET` / `HEAD` | owner-only / 同源鉴权；仅开放白名单 `CHUNK_NAMES`（`shiki`、`katex`、`prism`、`toaster`、`workspace-manager`、`theme-light`、`ui-overlays` 7 项）；校验 `sec-fetch-dest` 属于 `script / empty` | 逐项以 `kind: 'exact'` 分发预构建分块 `client-<name>.js`。支持基于 `size + mtimeMs` 的 Weak ETag 与 `304 Not Modified`；客户端 `src/core/chunk-loader.js` 的 `revalidateChunks()` 可发 `HEAD` 探测热更新后的变更并自动附加 `?v=<etag>` 清理重拉 |

### 为何采用 `handler` 同源 HTTP 路由而非其它方式

1. **为什么不用 `host.call`**：`host.call` 仅在动态加载包的 Client half 运行上下文存在；经 `window.__ModuleLoader__.load` 加载的静态预构建客户端工厂拿不到 `host.call`（`src/plugin/diagnostics.js` 启动探针会探测记录 `hostCallable` 状态）。
2. **为什么必须用 `handler` 形式而非 `resource` 形式**：`ctx.webServer.register` 的 `resource` 形式只允许 `GET`/`HEAD`，向其发送 `POST` 会被拦截为空体 `405`；同时显式写 `kind: 'exact'` 可避免尾部斜杠或更短前缀匹配优先级错位。
3. **为什么依赖 WebServer `auth: 'required'` + owner `peer`（与 `requestRejection` 回退）而非手写鉴权脚本注入**：桌面宿主自行托管 HTML 壳，`tapIndex` 或外部 HTML 注入无法稳定拿到自定义 token；直接消费宿主准入上下文可复用与 DSH `/api/*` 原生完全一致的凭证、Origin 检查与 owner 边界。

---

## 2. 三级直连会话流与原生 Pending 镜像

| 通信通道 | 承载内容 | 当前归属与降级机制 |
| :--- | :--- | :--- |
| 宿主原生 `remote.session.follow` → 同源 `/api/remote.mux` → Host pump | `snapshot` / `event` / `assistant-stream` 增量流 | 由 `src/ai/direct.js` 按三级优先级建立实时流（`activate: true`, `assistantStream: true`, `maxMessages: 200`）：① 优先调用 `clientCtx.get('remote.session').follow(req, signal)`（兼容 Electron `file://` IPC 与认证 Web mux）；② 仅在 `http(s)` 同源且原生接口不可用时回退同源 `/api/remote.mux` WebSocket；③ 断连、`ready` 超时或重连超限时降级为 Host RPC 轮询（`sessionFollow` 建环形缓冲 pump，上限 3000 帧 + `sessionDrain` 200ms 轮询），每 16ms 合并一次 store 更新 |
| 宿主原生 `ctx.remote.$on` waterfall | 原始 `approval/request` 与 `user-questions/request` | 独占由宿主原生 UI（`ui-user-questions` / `ui-approval`）消费；插件不抢注册第二个 `$on` 拦截 |
| `readNativePendingSource`（`uiSession.sessionStatus` / `ui.sessionStatus` / `ui.pendingInteractions`） | 进行中审批/提问的只读载体状态 | 插件每 300ms 经 `src/core/pending-inbox.js` 的 `readNativePendingSource(clientCtx)` 无报错读取快照（兼容 DSH `0.3.0+` 拆分后的独立子服务 `'uiSession.sessionStatus'`、`0.2.2` 的 `ui.sessionStatus` 与 `0.3.0` 的 `ui.pendingInteractions`），并与 Host `pendingInbox` 合并展示；等待审批期间轮询保活且当前轮次保持未闭合，用户调用载体 `answer()` 后载体消逝即解包 `panelRuntime.unitOf(unitId).unit` 清理镜像卡并 `forceRearm` 重跟流（`runSyncTick` 亦按 Host `running: true` 自愈） |

### 通信异常快速定位

| 常见现象 | 排查位置 | 原因说明 |
| :--- | :--- | :--- |
| 界面报错「Host 拒绝了请求」 / `401` / `403` | `<DATA_DIR>/log.jsonl` 的 `rpc-rejected` | Origin/凭证未通过 WebServer `auth: 'required'`，或非 owner Peer 被拒（0.2.2 为 `connection.requestRejection` 拒绝） |
| `POST /api/pinocchio/rpc` 返回 `405` | 检查 DSH 进程是否刚更新 Host 代码 | 旧版 Host 未挂载新路由，需**完整退出并重启 DSH** |
| RPC 返回 `{ ok: false, error }` | `<DATA_DIR>/log.jsonl` 的 `rpc-error` | `ACTION_NAMES` 未命中（未知动作）或底层处理器抛出异常 |
| 分块弹窗加载失败并显示重试卡片 | `/api/pinocchio/bundle/<name>.js` 404/网络 | 目标 `client-<name>.js` 缺失或需要执行 `npm run build:promote` 重新打包 |

---

## 3. Client 侧与 Host 侧宿主服务映射

### Client 侧注入与调用（`src/app.js`）

| 能力类别 | 使用的宿主 API | 实现细节 |
| :--- | :--- | :--- |
| 模块加载 | `window.__ModuleLoader__.load({ id, factory })` | `build.mjs` 自动注入 `pkg.name`（默认 `'dsh-pinocchio'`，测试并存包通过 `FM_PLUGIN_ID` 覆写），工厂接收外部 `require` 以共享 `react` / `react-dom` |
| 主画布槽位 | `ctx.slots.inject('main', ...)` | 注册 `key: 'files'`（承载 `desktop.Desktop`），同时声明 4 个 `kind: 'single', scope: 'root'` 子插槽：`pinocchio.ai`、`pinocchio.preview`、`pinocchio.workspace-manager`、`pinocchio.workspace-manager.ai` |
| 侧栏入口 | `ctx.slots.inject('sidebar.panellist', ...)` | 注册 `id: 'files', order: 20`，点击或按 `Ctrl+Alt+E` 调用 `ctx.get('layout').selectPanel('files')` |
| 国际化 | `ctx.get('locale')` | 调用 `register('pinocchio', code, DICT[code])` 与 `bind('pinocchio')`，并读取 `getLocale()` 供本地回退 |
| 原生交互、直连流与跳转 | `ctx.get('remote.session')` / `ctx.get('uiSession.sessionStatus')` / `ctx.get('uiSession')` / `ctx.get('uiWorkspace')` | `remote.session.follow` 作为实时流首选通道（兼容 Electron `file://` IPC）；`readNativePendingSource` 兼容读取 `uiSession.sessionStatus` / `ui.sessionStatus` / `ui.pendingInteractions` 同步原生待审批卡片；标题栏 `↗` 跳转原生对话页调 `uiWorkspace.openSession(sessionId)` |
| 原生 UI 原语复用 | `@deepseek-ai/dsh-client-ui-primitives` | Client 构建设为 `external`，运行时由 `src/ai/dsh-primitives.js` 按需加载并降级内置 DOM |
| 视觉令牌 | `--dsw-alias-*` | 桌面外壳与控件继承宿主暗/亮颜色变量（`bg-base`、`bg-layer-1/2`、`bg-overlay`、`border-l1/l2`、`brand-primary`、`label-primary/secondary` 等） |

### Host 侧仅依赖 `['webServer']`

Host 模块只在导出顶层声明 `export const inject = ['webServer']`，业务能力一律按需通过 `ctx.get(...)` 或 `hostCtx.get(...)` 动态探测获取（防止可选宿主服务未就绪导致主插件阻塞启用）：

| Host 服务名 | 插件消费场景 |
| :--- | :--- |
| `webServer` / `connection` / `remoteConnection` | 挂载 `/api/pinocchio/*` 7 类 / 13 条 `auth: 'required'` 精确路由与 owner-only 鉴权（0.2.2 回退 `connection.requestRejection`）；`lib/host-compat.js` `resolveDebugWebUrl` 按 `connection.authenticatedUrl` → `remoteConnection.loginUrl()` → `emit('webserver/entry-url')` → 裸 origin 解析调试入口 URL |
| `modelController` / `desktopFiles` | DSH `0.3.0+` 新增服务，统一经 `lib/host-compat.js` 读取模型目录（优先 `modelController.catalog()`，回退 `sessionController.modelCatalog()`）与系统原生打开/定位文件（优先 `desktopFiles.open({ path, action }, signal)`，回退 `sessionController.openWorkspacePath` 与 shell） |
| `sessionController` / `sessions` / `agents` | 会话创建（`{ workspaceId }` 与 `{ cwd }` 严禁混传）、列表与 projections（复用 `sharedSessionList` 800ms TTL 共享缓存；保留 `'subagent' \| 'side' \| 'rewind'` 来源）、取消/停止、改名/Fork/follow/events（子智能体经 `buildSessionAddress` 传 `{ kind: 'subagent', parentSessionId, childSessionId, mode: 'unknown' }`）/resolveAgent |
| `sessionPersistence` / `sessionProjectionCache` | `session-transfer`（工作区迁徙与 Sidechat 转正）与 `session-trash` 的日志克隆与投影缓存交互 |
| `workspaceRegistry` / `workspaceController` | `list`/`resolveByPath`/`create`/`rename`/`delete`/`archiveSession`/`unarchiveSession`/`pinSession`/`unpinSession`/`follow` |
| `workspaceChanges` / `commands` / `sessionSkillCatalog` | Git 变更摘要（`changesSummary` / `aiTurnDiff`）、斜杠命令执行（`aiSlashExecute`）与技能列表 |
| `fileUploads` / `attachments` / `permissionPresets` | 图片/文件上传校验（`attachmentCapability`）与权限模板读取/切换 |
| `llm` / `agentDefaultModel` / `credentials` / `deepseekAccount` | 旁路摘要/简报/阶段分块/棱镜/面包机推理、默认模型选择探测、余额 API Key 与账号余额回退及 `session/event` 计费监听 |

---

## 4. Host RPC 动作目录概览（193 个注册动作）

全部 RPC 动作定义于 `lib/action-catalog.js` 的 `ACTION_NAMES`（当前共 **193** 个，受 `node scripts/check-action-catalog.mjs` 与 `index.js` 唯一 `switch (action)` 双向校验）。文件变更动作另通过 `mutationScope(action)` 划分为 `paths`（局部路径缓存失效，8 项：`newFolder`、`newFile`、`rename`、`batchRename`、`paste`、`trash`、`copy`、`archive`）与 `all`（全量缓存失效，9 项：`trashRestore`、`trashDelete`、`trashEmpty`、`undo`、`redo`、`supervisorOrganizeFiles`、`supervisorChatWithdraw`、`toasterOutputs`、`workspaceRelocateStart`）；`summarizeAction()` 负责为审计日志脱敏截取路径及统计数量，绝不把文件内容或敏感原文写入 `log.jsonl`。各可选组件专属动作均在 `index.js` 按 `aiActive()` / `workspaceManagerActive()` / `balanceActive()` / `toasterActive()` / `prismActive()` / `upstreamActive()` 实施 fail-closed 门控（跨组件 `aiUsageLogs` 与全套 `aiPhase*` 均要求 `aiActive() || workspaceManagerActive()`）。

| 业务域（动作数） | 代表 RPC Action 与核心职责 |
| :--- | :--- |
| 基础信息、配置与日志（10） | `opLog`、`clientEvents`、`undo`、`redo`、`info`、`settings`、`saveSettings`、`cacheStats`、`cacheClear`、`report`（`info.trashHasItems` 独立探测文件回收站与会话回收站，互不屏蔽） |
| 文件浏览、变更、回收站与预览管线（40） | `list`、`dirWatchPoll`、`historyState`、`newFolder`、`newFile`、`rename`、`batchRename`、`copy`、`paste`、`trash`/`trashList`/`Restore`/`Delete`/`Empty`、`fileOpStart`/`Status`/`Cancel`、`archive`/`archiveList`/`Inspect`、`search`、`statMeta`、`diskSpace`、`folderStatsStart`/`Status`/`Cancel`、`clipboardWrite`/`Read`、`openFile`、`openTerminal`、`pickDirectory`、`preview`、`officeToPdf`、`pdfBytes`、`thumb`/`thumbSmall`/`thumbsProbe`、`icon`/`iconBatch`、`changesSummary` |
| 桌面壁纸与余额记账（10） | `wallpaperList`、`wallpaperImport`、`wallpaperDelete`（3）；`balanceGet`、`balanceRecords`、`balanceSettingsGet`/`Save`、`balanceAdjustmentsGet`/`Save`、`balanceKeySave`（7，`pinocchio-balance` 门控） |
| 会话运行、模型权限、附件斜杠与迁移回收（38） | `sessionList`、`sessionCreate`、`sessionPrompt`、`sessionCancel`、`sessionUpdateQueue`、`sessionState`、`sessionEvents`、`sessionFollow`、`sessionDrain`、`sessionStop`、`sessionRename`、`sessionFork`、`sessionArchive`/`Unarchive`、`sessionPin`/`Unpin`、`sessionUploadImage`/`File`、`sessionAttachment`、`modelCatalog`、`sessionSelectModel`、`permissionCatalog`/`State`/`Set`、`aiSlashCatalog`/`Execute`、`protocolStatus`、`questionAnswer`、`sessionMoveStart`/`Status`/`Cancel`、`sessionTrash`/`List`/`Restore`/`Purge`/`Empty`、`orphanSessionPatrolScan`/`Trash` |
| AI 单轮摘要、Diff、搜索、阶段章节、Sidechat 与待发消息（29） | `aiTurnSummaryGet`/`Request`/`Batch`/`Cancel`、`aiTurnDiff`、`aiTurnSearch`/`History`、`aiUsageLogs`、`aiPhaseGet`/`OrganizeHistory`/`Status`/`Cancel`/`DetectBoundary`/`SummarizeSpan`/`SaveManual`/`RejectCut`、`aiSidechatList`/`ForkAndSend`/`Close`/`Resume`/`Promote`/`Delete`、`aiHeldList`/`Create`/`Update`/`Delete`/`Restore`/`StageForSession`/`CheckRefs` |
| 工作区、总管统计、工作日程、简报、迁徙与 AI 总管 Chat（31） | `workspaceList`/`Create`/`Rename`/`Delete`/`State`、`workspaceMetrics`、`workspaceCards`、`workspaceSessions`、`workspacePreview`、`workspaceSchedule`、`workspaceScheduleDetail`、`workspaceScheduleSettings`、`workspaceScheduleSettingsSave`、`workspaceScheduleCacheReset`、`cardSummaryRequest`、`workspaceBriefingState`/`Request`、`pendingInbox`、`workspaceRelocateInspect`/`Start`/`Status`/`Cancel`、`supervisorChatState`/`Send`/`Reset`/`Withdraw`/`LogReply`/`Sessions`、`supervisorMemory`、`supervisorStaleSessions`、`supervisorOrganizeFiles` |
| 通知中心、面包机 v5、棱镜与溯流证据墙（35） | 通知中心 7 项（`notifState`、`notifSettingsSave`、`notifReplySummarize`/`Commit`/`Dismiss`、`notifInteractionSave`/`Delete`）；面包机 9 项（`toasterState`/`Save`/`Place`/`Watch`/`InspectDrop`/`Enqueue`/`Control`/`Outputs`/`Dock`）；棱镜 5 项（`prismState`/`Preflight`/`Generate`/`Config`/`GitDiff`）；溯流 · 证据墙 14 项（`upstreamBoardList`/`Get`/`Start`/`Expand`/`Synthesize`/`Audit`/`Update`/`Status`/`Cancel`/`Close`/`Delete`、`upstreamDiagGet`/`Probe`、`upstreamResetAll`） |

> 注：精确计数（10 + 40 + 10 + 38 + 29 + 31 + 35 = **193**）以 [lib/action-catalog.js](../../lib/action-catalog.js) 中冻结的 `ACTION_NAMES` 数组及 `node scripts/check-action-catalog.mjs` 的校验输出为唯一准绳。

---

## 5. 工作区总管与预览真实投影契约（M9.3 / M9.4 / M9.5）

`lib/workspace-metrics-service.js` 坚持**只读真实宿主投影、绝不估算 Token 或轮数**（宿主缺失数据时返回 `null`，前端显示 `—`）：

| 投影字段 | 宿主来源接口 | 关键处理规则 |
| :--- | :--- | :--- |
| 会话元信息与 Token | `sessionController.list({})` | 从 `projections.values` 提取 `title` / `sessionTitle`、`subagentCatalog` 与 `tokenUsage`（`uncachedInputTokens + outputTokens + cacheReadTokens + cacheWriteTokens`） |
| 轮数与模型用时 | `sessionController.projections({ sessionId })` | 读取独立 `sessionStats: { turns, llmMs, steps }`（优先取 `turns`，兼容 `turnCount`） |
| 首末消息快照 | `sessionController.events({ address, ... })` | 仅统计已完成提交且含有效文本的回复对（纯工具空文本回复仅刷新时间，不覆盖既有预览）；子智能体通过 `buildSessionAddress` 传递 `{ kind: 'subagent', parentSessionId, childSessionId, mode: 'unknown' }` 满足 0.3.0 持久父地址约束；进行中的流式文本归入 `live` 投影字段 |
| 子智能体归属 | `subagentCatalog` ∪ `parentSessionId/origin` | `workspaceMember` Fork、原生 `'side'` 与 `'rewind'` 均不折算为子智能体；保留 `subagentLabel`/`subagentName` 语义名称 |
| 文件索引 | `lib/workspace-file-index.js` | 递归常规文件（跳过构建噪声、不跟随符号链接），提供总文件数、`workspaceCards` 最近 2 个文件以及 `workspacePreview` 最多 32 个最近文件；唯一临时文件名落盘并在 `dispose()` 时先 flush 再停扫描 |

### 核心投影 RPC 返回边界

- **增量游标复用**：`workspaceMetrics`、`workspaceCards`、`workspacePreview` 均支持 `{ sinceRevision, budgetMs, fileWaitMs, includeArchived }`；命中相同 `sinceRevision` 时返回 `{ unchanged: true }` 避免重复序列化，`previewRevisionState` 改存 SHA-1 指纹并限定 64 条 LRU 上限。
- **M9.3-sum 与 M9.5-S1 简报**：`cardSummaryRequest` 与 `workspaceBriefingRequest` 使用单并发或冷却节流的旁路 `ctx.llm.stream` 生成（不污染宿主会话列表），缓存落盘至 `<cacheRoot>/summary/` 与 `<cacheRoot>/briefing/`，支持工作区 `sourceSessionIds` 联动清洗、并发状态复核与 `clear()` 复位。
- **工作日程（`workspaceSchedule`、`workspaceScheduleDetail`、`workspaceScheduleSettings`、`workspaceScheduleSettingsSave`、`workspaceScheduleCacheReset`）**：由 `lib/workspace-schedule-service.js` 与 `lib/workspace-schedule.js` 驱动，受 `workspaceManagerActive()` 门控（关闭时返回 `{ ok: true, available: false, disabled: true, ... }`）。基于 `<cacheRoot>/summary/turn-summaries.db` 的 Schema v3 派生表 `schedule_session_meta` / `schedule_turn_index`（含 `trigger_kind` 与 `opening_prompt`，旧库选择性仅重扫 `>30m` 疑似跨夜单轮）实现按 `(session_id, as_of_seq)` 缓存命中、新增轮次 `stopAtSeq` 增量尾扫、轻会话 4 并发 + 重会话（`asOfSeq > 3000`）单槽隔离与 `Promise.race` 严守 `budgetMs`（首屏 `600ms` / 稳态 `1500ms`，单次 `events()` 25s 超时，超预算交由 `bgPersistBySid` 后台落盘返回 `partial: true` 与 `scanningCount`，损坏日志 10m 退避、10m 孤儿行懒清理）；内建 4 槽暖响应缓存（签名涵盖 `store.getWriteVersion()`、会话标题与工作区状态，随划章/摘要/改名即时失效）；在工作区目录就绪时严格对齐 `workspace.sessionIds[]` 成员归属，配合 `settings.schedule` 执行 Host 级永久排除（工作区 ID、目录前缀、标题/首句关键词、`hideInternalByDefault`），`workspaceScheduleCacheReset` 仅清空日程派生表而不影响 `session_phases` 与 `turn_summaries`；按「活跃主干优先」全局跨会话/跨工作区去重 Fork 重复轮次并统计 `sharedForkCount`，保留转正 Sidechat 的 `forkAtSeq` 截断；详情读取优先命中 SQLite 短预览零 `events()` 快路径，慢路径回退事件流并严格保留真实规范轮号 `#N` 与 `totalTurns`。
- **M9.5-S2 AI 总管、迁移与孤儿巡查**：总管 `Chat` 会话默认锚定 `<DATA_DIR>/internal-workspace/supervisor`（兼容历史 `supervisor-router`），面包机运行态与棱镜采编运行态、未转正 Sidechat 分别隔离至 `internal-workspace/toaster`、`internal-workspace/prism`、`internal-workspace/temp`；`workspaceRelocate*` 支持 `\\?\UNC\` 按段路径改写及重叠迁移互斥；`orphanSessionPatrolScan` 要求 `waitWorkspaceBaseline(1200)` 就绪，防止冷启动期误报。
