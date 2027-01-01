# 宿主与运行时基础设施（`index.js` & `lib/`）

## 1. 设计目的

浏览器前端不具备直接访问本地文件系统与原生运行时服务的能力，所有真实磁盘 I/O、图像处理、PDF/Office 转换、原生窗口对话框、WASM SQLite 持久化以及 DSH 会话/工作区协调全部收口在 **Host 半**（根目录 [index.js](../../../index.js) + [lib/](../../../lib) **84** 个文件，共 **85** 个文件：84 个 `.js` 与 [lib/shell-icon.ps1](../../../lib/shell-icon.ps1)）。

核心设计目标：

1. **安全边界收敛**：浏览器只发送白名单内的具名 RPC `action` 或命中精确 HTTP 路由，经 `auth: 'required'` + DSH `0.4.0+` owner-only `peer`（缺失 `401` / 非 owner `403`）鉴权与 `resolveUploadTarget` / `resolvePdfPath` 校验后才接触磁盘；
2. **原生包体与 Electron 兼容**：通过 [lib/raw-fs.js](../../../lib/raw-fs.js) 在 Electron 进程内透明加载 `original-fs`（不篡改全局 `process.noAsar`），确保把包含 `.asar` 文件的目录当作普通不透明文件进行列举、复制、移动与回收，避免 `Invalid package app.asar` 错误；
3. **可选能力插拔**：除主插件 `pinocchio`（`dsh-pinocchio`）外，其余 9 个子功能均作为独立 Cordis 组件声明于 [cordis.patch.yml](../../../cordis.patch.yml) 与 [package.json](../../../package.json) `exports`，按开关独立启用或 fail-closed 降级；
4. **有界内存与进程回收**：所有长生命周期内存表使用 [lib/bounded-map.js](../../../lib/bounded-map.js) 施加 LRU/TTL 硬上限；PDFium（6 页后重建 / 60s 空闲销毁）、LibreOfficeKit（90s 空闲销毁）与 PowerShell Shell 图标工作进程（120s 空闲销毁）按需拉起并自动回收。

---

## 2. 上下游与宿主组装

| 角色 | 所在模块 | 说明 |
| :--- | :--- | :--- |
| Cordis 入口与 9 个组件 | [index.js](../../../index.js)、[cordis.patch.yml](../../../cordis.patch.yml)、[package.json](../../../package.json)、[lib/*-component.js](../../../lib/thumbs-component.js) | `index.js` 顶层仅硬声明 `export const inject = ['webServer']`，业务能力经 `ctx.get(...)` 动态获取；`cordis.patch.yml` 注册 `pinocchio` 及 8 个可选组件 |
| HTTP 传输层（7 类 / 13 条精确路由） | [lib/http-routes.js](../../../lib/http-routes.js) | 以 `kind: 'exact', auth: 'required'` 向 `ctx.webServer` 注册 `/api/pinocchio/{rpc,pdf,wallpaper,upload,held-blob,session-upload}` 与 7 条 `/api/pinocchio/bundle/<name>.js` 分块路由，严格执行 DSH `0.4.0+` owner-only `peer` 鉴权（缺失 401 / 非 owner 403，参见 [host-and-transport](../host-and-transport.md)） |
| 宿主服务适配层 | [lib/host-compat.js](../../../lib/host-compat.js) | 面向 DSH `0.4.0+` 的统一宿主适配：`readWorkspacePath`、`extractEnvironmentMainDir`、`attachSessionExclusive`、`readHostModelCatalog` / `hasHostModelCatalog`、`openPathViaHost`、`resolveDebugWebUrl`、`normalizeSessionOrigin`、`buildSessionAddress`、`selectSessionLocalModel` |
| 动作目录与分发校验 | [lib/action-catalog.js](../../../lib/action-catalog.js)、[index.js](../../../index.js) | `ACTION_NAMES` 冻结 **193** 个动作；`dispatch` 先校验 `hasAction(action)`，执行后记脱敏 `opLog` 并按 `mutationScope` 失效工作区缓存 |
| 持久化数据目录 | `%LOCALAPPDATA%\dsh-pinocchio\`（非 Windows 回退 `~/.local/share/dsh-pinocchio/`） | 存放 `log.jsonl`、`settings.json`、`trash/`、`wallpapers/`、`notifications/notifications.db`、`ai-usage-ledger.db`、`ai-panel/sidechat-sessions.json`、`balance-usage*.json`、`internal-workspace/`、`supervisor/`、`toaster/`（`toasters/<cardDir>/toaster.json`、`runtime-state.json`、`placements.json`、`dock.json`、`ledger.json`、`batches.json`）、`prism/prism.db`、`upstream/` |
| 可清理缓存根目录 | [lib/cache.js](../../../lib/cache.js)（默认 `<packageRoot>/cache/`，可配 `settings.cache.dir` 或 `FM_CACHE_DIR`） | 存放 `pic/`、`pdf/`、`ico/`、`thumb/`、`summary/`（含 `turn-summaries.db`）、`briefing/`、`prism/`（`prism-cache.db`）；`cacheClear` 同步调用 `aiTurnSummaryStore.reset()`（删除 `turn-summaries.db`）与 `cardSummaryService` / `supervisorBriefingService` / `replySummaryService` / `aiTurnSearchService` 的 `clear()`，不影响用户配置与 `ai-usage-ledger.db` |

### 9 个 Cordis 组件清单（[cordis.patch.yml](../../../cordis.patch.yml)）

| Cordis ID | Package 导出名 | Host 组件入口 | 停用影响 |
| :--- | :--- | :--- | :--- |
| `pinocchio` | `dsh-pinocchio` | [index.js](../../../index.js) | 主插件路由、RPC 调度与侧栏入口 |
| `pinocchio-thumbs` | `dsh-pinocchio/thumbs` | [lib/thumbs-component.js](../../../lib/thumbs-component.js) | 仅退化为字形图标，停用 Sharp 缩略图与内存探针 |
| `pinocchio-preview` | `dsh-pinocchio/preview` | [lib/preview-component.js](../../../lib/preview-component.js) | 移除预览列与 `▤` 开关，拒绝 `preview` 等动作 |
| `pinocchio-ai` | `dsh-pinocchio/ai` | [lib/ai-component.js](../../../lib/ai-component.js) | 移除嵌入式 AI 面板、标签栏与会话交互，并由 `aiActive()` 门控 `aiTurn*` / `aiSidechat*` 专属 RPC（`aiPhase*` 与 `aiUsageLogs` 需 `aiActive()` 或 `workspaceManagerActive()` 其一启用） |
| `pinocchio-workspace-manager` | `dsh-pinocchio/workspace-manager` | [lib/workspace-manager-component.js](../../../lib/workspace-manager-component.js) | 移除桌面「工作区总管」入口与全画布控制台（含工作日程），并由 `workspaceManagerActive()` 门控工作区总管 / 工作日程 / AI 总管 / 迁徙 / 孤儿巡查专属 RPC（`aiUsageLogs` 与全套 `aiPhase*` 需 `aiActive()` 或 `workspaceManagerActive()` 其一启用） |
| `pinocchio-balance` | `dsh-pinocchio/balance` | [lib/balance-component.js](../../../lib/balance-component.js) | 隐藏顶栏余额胶囊，停止 DeepSeek 余额轮询与后台记账 |
| `pinocchio-toaster` | `dsh-pinocchio/toaster` | [lib/toaster-component.js](../../../lib/toaster-component.js) | 隐藏面包机右轨、悬浮停放区与目录监听器 |
| `pinocchio-prism` | `dsh-pinocchio/prism` | [lib/prism-component.js](../../../lib/prism-component.js) | 隐藏棱镜页签与角标，停用双 WASM SQLite 与扫描 |
| `pinocchio-upstream` | `dsh-pinocchio/upstream` | [lib/upstream-component.js](../../../lib/upstream-component.js) | 隐藏划词浮条、证据墙浮窗与诊断台，停用 `upstream*` |

---

## 3. 核心内核与基础服务

### 3.1 HTTP 路由、鉴权与动作目录

- **[lib/http-routes.js](../../../lib/http-routes.js)**：全部 7 类 / 13 条路由均显式声明 `auth: 'required'`，在 DSH `0.4.0+` 严格校验 WebServer 传入的 `peer`（缺失返回 `401`，`peer.principal?.kind !== 'owner'` 返回 `403`），并校验 `sec-fetch-dest`：
  - `/api/pinocchio/rpc`（`POST`）：接收 `{ action, payload }` 并返回 `{ ok: true, value }` 或 `{ ok: false, error }`；
  - `/api/pinocchio/pdf`（`GET`/`HEAD`）：`resolvePdfPath` 严格校验绝对 `.pdf` 常规文件，支持 `parseByteRange` 单段 `206 Range`，附加 `nosniff`、`cache-control: no-store` 与严格沙箱 CSP；
  - `/api/pinocchio/wallpaper`（`GET`/`HEAD`）：按 ID 提供 `%LOCALAPPDATA%\dsh-pinocchio\wallpapers\` 图片流与长效 `immutable` 缓存；
  - `/api/pinocchio/upload`（`POST`）：浏览器外部拖入文件流式上传，上限 `MAX_UPLOAD_BYTES = 2 GB`（超限 `413`），`resolveUploadTarget` 拦截路径穿越/盘符/非法字符与空字节（`400`），写入 `.part` 临时文件后原子 `rename` 落盘，并触发 `onUploaded` 失效工作区缓存；
  - `/api/pinocchio/held-blob`（`POST`/`GET`/`HEAD`）：「待发消息」永久附件流式读写通道（`<DATA_DIR>/ai-panel/held-messages/blobs/`，隔离于 `cache/` 清理）；
  - `/api/pinocchio/session-upload`（`POST`）：浏览器 `File`/`Blob` 直通宿主 `fileUploads.uploadImageStream`/`uploadStream` 的流式附件通道（绕过 64 MiB JSON RPC 限制）；
  - `/api/pinocchio/bundle/<name>.js`（`GET`/`HEAD`）：严格白名单分发 `CHUNK_NAMES`（`shiki`、`katex`、`prism`、`toaster`、`workspace-manager`、`theme-light`、`ui-overlays`）产出文件 `client-<name>.js`，附 Weak ETag 与 `304 Not Modified` 支持。
- **[lib/host-compat.js](../../../lib/host-compat.js)**：面向 DSH `0.4.0+` 的统一宿主适配层：
  - `readWorkspacePath(workspace, registry)` & `extractEnvironmentMainDir(env)`：经 `registry.environments.mainDirectory(ws.defaultEnvironmentId)` 解析 `WorkspaceEntity` 主目录（兼容 `workspace/follow` 投影的 `WorkspaceView.path` 及 `environment` 增量帧 `env.resources[0].path`）；
  - `attachSessionExclusive(targetWorkspace, sessionId, registry)`：事务型单归属挂载，适配 DSH `0.4.0+` `WORKSPACE_SESSION_OWNED` 约束——挂载前先发现并解绑全部非目标所有者，目标挂载失败时原子回滚至原工作区（统一覆写 `internal-workspaces`、`session-trash`、`workspace-relocate`、`session-transfer`、`toaster-service` 与 `index.js`）；
  - `readHostModelCatalog` / `hasHostModelCatalog`：调用 `ctx.modelController.catalog()`，集中供 `index.js` 与全部 9 个后台 AI 服务及 `prism-service` 诊断探针复用；
  - `openPathViaHost`：调用 `ctx.desktopFiles.open({ path, action }, signal)`（不传 `sessionId`），失败时交由插件 shell 回退；
  - `resolveDebugWebUrl`：按 `remoteConnection.loginUrl()` → 主动 `emit('webserver/entry-url')` → 裸 origin 解析，并在 `loader.await()` 后复写一次；
  - `normalizeSessionOrigin`：完整保留 `'subagent' | 'side' | 'rewind'`，防止原生 `'side'`/`'rewind'` 被抹为 `null` 后误判为子智能体或孤儿清理；
  - `buildSessionAddress`：对子智能体构造 `{ kind: 'subagent', parentSessionId, childSessionId, mode: 'unknown' }`，满足读取子智能体 `events()` 的持久父地址约束；
  - `selectSessionLocalModel`：后台/派生只读 Agent（分块、棱镜、面包机、溯流、Sidechat）优先通过 `agents.get` / `sessionController.resolveAgent` 调用单会话级 `agent.model.select()`（经 `llm.resolveCallConfig` 校验），避免调用全局 `sessionController.selectModel()` 改写 `cordis.patch.yml` 覆盖默认模型或触发 HMR 热重载。
- **[lib/action-catalog.js](../../../lib/action-catalog.js)**：
  - `ACTION_NAMES` 冻结 **193** 个 RPC 动作，由 `scripts/check-action-catalog.mjs` 与 `index.js` 唯一 `switch (action)` 双向比对；
  - `FILE_MUTATION_SCOPE` / `mutationScope(action)` 登记 **17** 个文件变更动作的缓存失效粒度：8 项局部路径失效 `'paths'`（`newFolder`、`newFile`、`rename`、`batchRename`、`paste`、`trash`、`copy`、`archive`）与 9 项全量失效 `'all'`（`trashRestore`、`trashDelete`、`trashEmpty`、`undo`、`redo`、`supervisorOrganizeFiles`、`supervisorChatWithdraw`、`toasterOutputs`、`workspaceRelocateStart`）；
  - `summarizeAction(action, body)` 对日志记录统一脱敏，不将上传 Base64、AI 正文、搜索词、API Key（`balanceKeySave` 仅记 `{ remove, hasValue }`）、Prism/Upstream Prompt 或选区原文写入 `log.jsonl`。

### 3.2 内核文件系统、回收站、文件任务、归档与统计

- **[lib/core.js](../../../lib/core.js)**：所有通用文件操作的单一内核边界（通过 `lib/raw-fs.js` 透明适配 `.asar`）：
  - `roots` / `listDrivesDetailed`（PowerShell `DriveInfo` 解析驱动器卷标与类型）/ `listTree`（一并返回 `birthtime`）/ `ensureDirectory` / `copyTree`（> `CHUNK_COPY_THRESHOLD = 2 MB` 自动走 `1 MB` 分块带进度与取消拷贝）/ `renameTree` / `batchRenamePairs`（两阶段临时改名原子执行 `a ↔ b` 互换并失败回滚）/ `diskSpace`（原生 `fsp.statfs`）/ `statMeta` / `uniqueDuplicatePath` / `uniqueFolderPath`；
  - `thumb` 保留 `MAX_THUMB_BYTES = 2 MB` 原始字节读取保护；`index` 目录检索默认上限 `MAX_INDEX_ENTRIES = 20000`、`DEFAULT_MAX_DEPTH = 8`。
- **[lib/trash.js](../../../lib/trash.js)**：插件安全回收站，`trash(target)` 通过 `copyTree(..., { mode: 'move' })` 将目标移入 `<DATA_DIR>/trash/<uuid>/` 并写入 `origin.json` 元数据，支持 `list` / `restore` / `remove` / `empty`；绝不绕过记录直接静默删用户文件。
- **[lib/file-ops.js](../../../lib/file-ops.js)**：`createFileOpManager` 管理长耗时后台文件作业（`fileOpStart` / `fileOpStatus` / `fileOpCancel`），支持 `copy`、`move`、`trash`、`trashRestore`、`trashDelete`、`trashEmpty`、`undo`、`redo`、`compress`、`extract`、`duplicate`、`groupIntoFolder`、`batchRename`；同卷 `move` 快路径与跨卷分段复制并进，支持中途 `AbortController` 取消与逆序回滚；完成作业缓存有界（`MAX_FINISHED_JOBS = 40`、`FINISHED_JOB_TTL_MS = 5m`）。
- **[lib/archive-ops.js](../../../lib/archive-ops.js)**：调用系统原生 `bsdtar`（Windows 为 `System32\tar.exe`，POSIX 回退 `tar`）实现零第三方依赖归档（`ARCHIVE_EXTENSIONS = ['zip', 'tar', 'tgz', '7z']` 及 `.tar.gz`）；`validateArchiveEntries` 在解压前执行严格 Zip Slip 校验（拦截 `..`、绝对路径、盘符前缀与空字节）；`listArchiveEntries` 免解压预览最多 500 项；`extractArchive` 先解压入隐藏 staging 目录再按冲突策略原子落位。
- **[lib/folder-stats.js](../../../lib/folder-stats.js)**：属性详情 Pro 的异步目录统计（`DEFAULT_MAX_MS = 25000`、`DEFAULT_MAX_ENTRIES = 500000`、`MAX_FINISHED_JOBS = 24`、`FINISHED_JOB_TTL_MS = 2m`），支持多选目标汇总并在弹窗关闭时经 `folderStatsCancel` 立即中止遍历。
- **[lib/dir-watch.js](../../../lib/dir-watch.js)**：面向打开文件夹窗口与桌面的轻量级 `fs.watch` 管理器（`DEFAULT_MAX_WATCHERS = 24`、`DEFAULT_DEBOUNCE_MS = 280`），对不可监听路径安全静默并按窗口活跃列表 LRU 回收句柄。

### 3.3 日志、缓存、配置与公共基础设施

- **[lib/host-log.js](../../../lib/host-log.js)**：异步串行 JSONL 日志器（默认仅落盘 `host-apply` 与含 `error/rejected/failed/crash` 事件；设置 `DSH_FM_DEBUG_LOG=1` 或创建 `<DATA_DIR>/debug-log` 开启全量日志）；单文件上限 `16 MB` 自动轮转为 `log.jsonl.1`。
- **[lib/settings.js](../../../lib/settings.js)**：读写 `<DATA_DIR>/settings.json`，与前端 [src/core/settings-schema.js](../../../src/core/settings-schema.js) 共用 `sanitizeSettings`、`mergeSettingsPatch` 与 `schedule` 永久排除辅助函数（`sanitizeScheduleSettings` / `isWorkspacePermanentlyExcluded` / `matchesHiddenTitleKeyword`）；通过 `writeChain` 串行“读取-局部合并-临时文件原子写”，防止并发局部保存相互覆盖。
- **[lib/bounded-map.js](../../../lib/bounded-map.js)**：全 Host 复用的无依赖 `touchMapLru` 与 `pruneMapByTtl` 工具，驱动缓存淘汰且跳过 `shouldKeep` 指定的在途活跃槽位。
- **[lib/session-cancel.js](../../../lib/session-cancel.js)**：`cancelSessionSafe(controller, sessionId, timeoutMs)` 统一以 `Promise.resolve(...)` 包装 `sessionController.cancel`，兼容宿主同步返回 `undefined` 的实现（复用于 `index.js`、`prism-service.js`、`upstream-service.js` 与 `ai-sidechat-store.js`）。
- **[lib/shared-session-list.js](../../../lib/shared-session-list.js)**：Host 侧共享 `sessionController.list` 缓存（`800ms` TTL + 在途请求去重；`force: true` 递增 `generation` 并接管 `inFlight`，防止陈旧请求回写覆盖），`createSharedSessionProxy` 仅拦截 `list()` 方法并保留宿主对象原生私有字段与 getter 绑定。
- **[lib/internal-workspaces.js](../../../lib/internal-workspaces.js)**：管理统一嵌套内部工作区树 `<DATA_DIR>/internal-workspace`（根工作区 **「匹诺曹桌面（内部）」**，根目录写入 `.pinocchio-internal-workspace.json` 标记文件；下挂子工作区 `supervisor`「AI 总管」、`toaster`「面包机」、`prism`「棱镜」、`temp`「临时与试运行」，同时兼容历史 `supervisor-router` 与 `toaster-runs`）；提供纯多信号分类器 `classifyInternalWorkspaces`（标记文件祖先链 + 已注册 ID + 结构路径段 + 父工作区继承，与路径命名脱钩且防深路径负缓存污染）及冷启动 `getKnownWorkspaceIds()`；默认从公开工作区列表、会话统计与工作日程隐藏（工作区总管受 `settings.ai.showInternalWorkspaces` 控制，工作日程独立受 `includeInternal` 开关与 `settings.schedule.hideInternalByDefault` 控制），并提供 `disposeDisposableSession`（区分 `rootDeleted` 与 `physicalDeleted`）与 `archiveAndTrimSessions` 清理临时目录并标记 `purged-sessions.json` 避免进入用户回收站。
- **[lib/folder-picker.js](../../../lib/folder-picker.js)**：按需启动的原生 OS 目录选择器（`pickDirectory`）：Windows 通过 PowerShell `-STA` 调用现代资源管理器 `IFileOpenDialog`（`FOS_PICKFOLDERS`）并回退 WinForms，macOS 使用 `osascript`，Linux 回退 `zenity` / `kdialog`；无常驻进程。

### 3.4 媒体预览、图标与缩略图管线

- **[lib/cache.js](../../../lib/cache.js)**：统一管理可清理磁盘缓存目录及其淘汰上限：`pic/`（`PIC_LIMIT = 50`）、`pdf/`（`PDF_FILE_LIMIT = 15`）、`ico/`（`ICO_LIMIT = 200`）、`thumb/`（`THUMB_LIMIT = 200`）、`summary/`、`briefing/`、`prism/`。
- **[lib/thumbs.js](../../../lib/thumbs.js) & [lib/thumbs-switch.js](../../../lib/thumbs-switch.js)**：优先从自有或 DSH 宿主束加载 `sharp`（受 `.thumbs-off` 与 `thumbsActive()` 开关控制）；提供 `makeImage`、`makeThumb`（`64px`，JPEG 质量 `72`）、`pngFromRaw`、`probeImageDimensions`（内置零依赖 PNG/GIF/JPEG 头解析兜底）及 `cropAndTrimPng`（供 Gazette 文档页裁剪去白边）。
- **[lib/exe-icon.js](../../../lib/exe-icon.js)**：纯 Node Buffer 解析 Windows PE 资源段（`RT_GROUP_ICON` / `RT_ICON`），直接提取内嵌 PNG 或最小编码 DIB 转 PNG，免子进程解析 `.exe` 图标。
- **[lib/shell-icon.js](../../../lib/shell-icon.js)、[lib/shell-icon.ps1](../../../lib/shell-icon.ps1) & [lib/icon-cache.js](../../../lib/icon-cache.js)**：非 `.exe` 系统图标走常驻 PowerShell UTF-8 JSON-line Worker（优先 `pwsh.exe`，调用 `SHGetFileInfo` 与系统资源管理器完全一致；`TIMEOUT_MS = 4000`，连续两次崩溃路径加入 `POISONED` 熔断，`120s` 空闲退出）；前后端配合 `icon-cache.js` 20 条热内存 LRU + `ico/` 200 项磁盘持久缓存。
- **[lib/vendor-resolve.js](../../../lib/vendor-resolve.js)**：零顶层可变状态的 WASM 运行时依赖解析器（`loadSqlJs` / `resolveSqlWasmDir` / `loadPdfium`），优先使用标准 Node/ESM 包解析（开发、npm 与 GitHub 直装），遇到 `ERR_MODULE_NOT_FOUND` / `MODULE_NOT_FOUND` 时平滑回退至离线 Release 包内置的 `vendor/sql.js` 与 `vendor/@hyzyla/pdfium`。
- **[lib/pdf.js](../../../lib/pdf.js) & [lib/pdf-worker.js](../../../lib/pdf-worker.js)**：在独立 `worker_threads` 线程内通过 `vendor-resolve.js` 加载 `@hyzyla/pdfium` 渲染 PDF 页（渲染后经 `pngFromRaw` 编码 PNG）；每渲染 **6 页**（`MAX_RENDERS_PER_WORKER = 6`）或空闲 **60 秒**（`IDLE_TIMEOUT_MS = 60000`）主动终止并重建 Worker 以回收持续膨胀的 PDFium WASM 堆，单页超时 `15000ms`。
- **[lib/office.js](../../../lib/office.js) & [lib/rtf.js](../../../lib/rtf.js)**：集成 DSH 宿主自带的 LibreOfficeKit（MPL-2.0），按 `CACHE_LIMIT = 8` 内存 PNG 缓存与 `PDF_CACHE_LIMIT = 5` 转换 PDF 缓存复用，空闲 `90s`（`IDLE_MS`）自动卸载转换器；支持 `.rtf` 文本嗅探与剥离（`rtf.js`）。
- **[lib/preview.js](../../../lib/preview.js)**：文本 256 KB 截断、图片/PDF/Office `64 MB` 上限、`readTextLineWindow({ radius: 200 })` 局部行窗口读取及多文件/目录/归档汇总预览（详情见 [preview](preview.md)）。

### 3.5 会话 Follow 泵与各业务 Host 服务索引

- **Follow 泵（[index.js](../../../index.js)）**：因浏览器直连 `/api/remote.mux` 可能断开，Host 为每个订阅会话维持至多 1 个 `startPump(sessionId, activate)`，帧缓冲上限 **`PUMP_LIMIT = 3000`**（溢出丢弃最旧并累计 `dropped`），供 `sessionDrain` 增量消费；`sessionStop` 主动关闭，已结束泵由 `sweepPumps` 在闲置后回收。
- **各独立业务服务手册**：
  - AI 会话、Wave 1/1.5 v2/Wave 2、转存与孤儿巡查：[ai](ai.md)（[lib/ai*.js](../../../lib/ai.js)、[lib/session-transfer.js](../../../lib/session-transfer.js)、[lib/session-trash.js](../../../lib/session-trash.js)、[lib/orphan-session-patrol.js](../../../lib/orphan-session-patrol.js)）；
  - 桌面壁纸、通知中心 SQLite v2 与工作区文件夹迁徙：[desktop](desktop.md)（[lib/wallpapers.js](../../../lib/wallpapers.js)、[lib/notification-store.js](../../../lib/notification-store.js)、[lib/reply-summary.js](../../../lib/reply-summary.js)、[lib/workspace-relocate.js](../../../lib/workspace-relocate.js)）；
  - 工作区总管、工作日程与 AI 总管 Chat/简报/整理：[workspace-manager](workspace-manager.md)（[lib/workspace-metrics*.js](../../../lib/workspace-metrics-service.js)、[lib/workspace-schedule*.js](../../../lib/workspace-schedule-service.js)、[lib/workspace-file-index.js](../../../lib/workspace-file-index.js)、[lib/card-summary.js](../../../lib/card-summary.js)、[lib/supervisor-*.js](../../../lib/supervisor-chat.js)）；
  - 可选扩展插件服务：[balance](balance.md)、[toaster](toaster.md)、[prism](prism.md)、[upstream](upstream.md)。

---

## 4. 关键不变量与维护校验

1. **目录-分发器双向校验**：在 [lib/action-catalog.js](../../../lib/action-catalog.js) 增删改 `ACTION_NAMES`、`FILE_MUTATION_SCOPE` 或调整 [index.js](../../../index.js) `switch (action)` 后，必须运行 `node scripts/check-action-catalog.mjs`（随 `npm test` 一并运行），任何漏登记、多登记或重复 `case` 均会立即拦截；
2. **宿主按需获取**：`index.js` 只允许对 `['webServer']` 做强依赖声明，其余宿主能力（`llm`、`sessionController`、`workspaceRegistry`、`permissionPresets` 等）一律通过 `ctx.get(...)` 动态读取与容错回退，确保 DSH 局部模块就绪顺序变动不阻塞桌面启动；
3. **Host 代码变更后完整重启 DSH**：由于 Node ESM 模块与已注册的精确 HTTP 路由常驻内存，改动 `index.js` 或 `lib/*.js` 后必须完整退出并重启 DSH 进程，否则浏览器侧会遇到旧路由 404/405 或过时 RPC 契约。
