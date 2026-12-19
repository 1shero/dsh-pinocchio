# core/ 与基础静态/诊断子域

> 本页完整记录 [src/core/](../../../src/core/) 全部 **16** 个 Layer 0 基础模块，以及同样默认归为 Layer 0 的按需分块机制 [src/chunks/](../../../src/chunks/)、[src/plugin/diagnostics.js](../../../src/plugin/diagnostics.js) 与 [src/diagnostics/workspace-snapshot.js](../../../src/diagnostics/workspace-snapshot.js)。

---

## 1. 设计目标与上下游关系

- **设计目标**：将所有业务层共用的**纯计算能力、错误与日志格式、配置 Schema、RPC 通信封装、外观持久化与分块按需装载逻辑**沉淀到最低层，消除跨业务模块重复实现并确保任何异常不会扩散。
- **上游 / 下游边界**：`src/app.js` 实例化 `bridge`、`debug`、`input-trace`、`chunkLoader` 等基础设施并将方法注入上层；`core/*` **绝对禁止 import 任何 Layer 1/2/3 模块**（由 `npm run check:imports` 强制保证）。

---

## 2. `src/core/` 16 个模块全索引

### 2.1 错误守卫、国际化、路径与格式化

| 模块 | 主要导出 | 核心语义与契约 |
| :--- | :--- | :--- |
| `core/errors.js` | `FmError`, `fmError`, `scopedError`, `guard`, `guardAsync` | `FmError` 与 `fmError` 为异常消息添加 `[scope]` 前缀；`scopedError` 在不篡改可读文案前提下附加 `.scope`（RPC 报错专用）；`guard`/`guardAsync` 捕获同步/异步异常并输出 `[scope]` 警告后返回调用方给定的 `fallback` 值。 |
| `core/i18n.js` | `DICT`, `createTranslator`, `createLocalizedText` | 内置中英文静态词典 `DICT`（`en.open='Desktop'`、`zh.open='桌面'`）；`createTranslator({ getBound, getLocaleId })` 返回的 `t(key)` 懒读取当前语言环境，优先级为：**宿主 `'pinocchio'` 命名空间绑定翻译 → 本地 `zh*`/`en` 字典 → `DICT.en` → key 原文**；`createLocalizedText` 从多语言对象按当前 locale 提取可读字符串。 |
| `core/paths.js` | `isRootPath`, `canNavigateUp`, `baseName`, `dirName`, `samePath`, `isPathUnder` | Windows / UNC / POSIX 纯路径函数。`isRootPath` 识别盘符根（`C:\`）、UNC 共享根（`\\server\share`）与 `/`；`canNavigateUp` 控制工具栏「上一级」禁用态；`samePath` 与 `isPathUnder` 统一折算斜杠与大小写并做边界校验，保证兄弟前缀如 `D:\Work2` 不会被误判在 `D:\Work` 下方。 |
| `core/format.js` | `previewLanguage`, `isMarkdownName`, `formatBytes`, `formatDiskBytes`, `formatTokens`, `rowTime`, `lineCount` | 扩展名到 Shiki 语言 ID 映射、Markdown 扩展名判定、`B / KB / MB` 自动进位（避免 `1024 KB` 现象）、磁盘剩余 `GB/TB` 格式化（`formatDiskBytes` 供状态元信息显示 `XX GB 可用`）、Token 计数（`tok`/`k tok`/`M tok`）、`HH:mm` 时间 formatting 及 `\n` 行统计。 |

### 2.2 RPC 通信、调试追踪与行为采样

| 模块 | 主要导出 | 核心语义与契约 |
| :--- | :--- | :--- |
| `core/bridge.js` | `createBridge({ endpoint })` → `{ rpc, rpcRaw, trace, attachDebug }` | 由 `src/app.js` 注入 `endpoint = '/api/pinocchio/rpc'`。`rpcRaw` 发同源 JSON `POST` 并严格检查 HTTP 状态与 `data.ok === true`，失败抛带 scope 的错误；`rpc` 附带 `rpc-call` / `rpc-ok` / `rpc-fail` 调试记录，并对缺少 scope 的异常补写 `bridge.rpc:<action>`；`trace(kind, extra)` 以即发即弃模式上报 `rpc('report', ...)`。 |
| `core/debug.js` | `describeTarget`, `summarize`, `createDebugRecorder` | 启用调试开关后将交互事件缓存并每 **500ms** 批量推送至宿主；队列容量超 400 条自动截断保留最新 200 条。`summarize()` 对大型数据结构脱敏摘要（数组转为 `{ count }`、普通对象仅取前 8 个键名）。 |
| `core/input-trace.js` | `createInputTrace({ rpc, onError })` → `{ bind, unbind, flush }` | 在 `document` 捕获阶段记录 `pointerdown/up`、关键修饰键/功能键 `keydown` 与 `.fm-dialog-btn` 点击（`Enter` 落在输入框时截取前 200 字符），经 400ms 或 200 条阈值由 `rpc('clientEvents')` 批量发送；卸载插件时必须调用 `unbind()`。 |
| `core/compact-diag.js` | `createCompactDiagProbe({ rpc, build, copyText })` → `{ startToggle, mark, captureFlowSnapshot, recordError, attachWindowListeners, exposeGlobal, dump, copy, clear, readPersisted, dispose }` | 面向 AI 面板双击切换「精简 / 原文」黑屏排查的静默诊断探针（不受 `debug` 开关门控，零模块级可变状态）。在切换链路埋点并在动效结束后（`380ms`）抓取 `.fm-root` / `.fm-ai-panel` / `.fm-ai-flow` 几何、`scrollTop`、`clipPath`、虚拟列表挂载与遮罩状态，自动检测画布/滚动异常并监听全局 `error` / `unhandledrejection`；仅在显式 `opts.persist` 或关键事件（`error\|anomaly\|crash\|toggle\|boundary`）时同步持久化至 `localStorage['dsh-fm.compact-diag.v1']`（避免动画帧期同步存储卡顿），暴露 `window.__FM_COMPACT_DIAG__`（`.dump()` / `.copy()` / `.clear()` / `.readPersisted()`），异常或报错时通过 `rpc('report', { urgent: true })` 直写宿主 `log.jsonl`。 |

### 2.3 与 Host 共用的 Schema 与事件/Diff 算法（纯跨端共享）

| 模块 | 主要导出与常数 | 用途与双端共用方 |
| :--- | :--- | :--- |
| `core/settings-schema.js` | `AI_MAX_CONCURRENT_UNITS`（1–8，默认 4）、`AI_SUMMARY_MAX_TOKENS`（100–4000，默认 400）、`AI_PREVIEW_MAX_LIVE_STREAMS`（1–32，默认 10）、`WALLPAPER_PRESET_COUNT`（3）、`WALLPAPER_DIM`（0–60，默认 0）、`DEFAULT_CARD_SUMMARY_PROMPT`、`SETTINGS_SECTIONS`（`['theme','preview','cache','ai','wallpaper','schedule']`）、`DEFAULT_SETTINGS`、`sanitizeSettings`、`sanitizeScheduleSettings`、`isWorkspacePermanentlyExcluded`、`matchesHiddenTitleKeyword`、`mergeSettingsPatch`、`sanitizeManagerBackground`、各数值 clamp 与 `sanitizeWallpaper*` | 被 Host `lib/settings.js` 与 Client `src/app.js` 共享。`ai` 段除模型与并发外，完整定义 8 个面板体验开关及 `phaseModel`；`schedule` 段定义 Host 级永久排除规则（`hiddenWorkspaceIds`、`hiddenPathPrefixes`、`hiddenTitleKeywords`、`hideInternalByDefault`）。`sanitizeSettings` 会丢弃任何白名单外的字段并将异常 hex/单位/超界值安全回退默认。 |
| `core/ai-text-diff.js` | `DEFAULT_MAX_LCS_CELLS`（160000）、`splitDiffLines`、`computeLineDiffCounts`、`computeUnifiedEditLines`、`parseApplyPatchSections` | 被 Host `lib/ai-turn-diff.js` 与 Client `ai/rows.js`、`ai/native-rows.js` 共用。基于前后缀裁剪与 `O(n)` 滚动数组 LCS 计算统一增量/删除行数（超过 `160000` 格则回退整块替换计数）及解析 `*** (Update\|Add\|Delete) File:` 补丁。 |
| `core/ai-events.js` | `SILENT_USER_MESSAGE_KINDS`、`SILENT_WAKEUP_FOLD_KINDS`、`LABELED_SCHEDULE_TRIGGER_KINDS`、`isSilentUserMessageKind`、`isSilentWakeupKind`、`isLabeledScheduleKind`、`isCompactionMetaEventType`、`isToolResultEvent`、`createCompactionPruneTracker` | 被 Host `lib/ai-phase-service.js`、`lib/ai-turn-diff.js`、`lib/workspace-schedule.js` 与 Client `ai/conversation.js` 共用。精确过滤 7 类静默系统注入消息、折叠日程静默唤醒（`subagent-settled` / `tool-jobs-settled`）并标识 `[定时]`/`[Webhook]` 触发源，以及在遇到 `compaction/prune` 时精准跳过对应数量的历史重放 `tool/result`。 |

### 2.4 外观偏好、分块加载器、待办整合与工作区格式化

| 模块 | 主要导出与存储键 | 核心能力 |
| :--- | :--- | :--- |
| `core/appearance-state.js` | `APPEARANCE_KEY` (`'fm.appearance.v1'`)、`APPEARANCE_MODES` (`dark\|light\|system`)、`REDUCED_MOTION_KEY` (`'fm.reduced-motion.v1'`)、`PERSIST_WINDOWS_KEY` (`'fm.persist-windows.v1'`)、`GRID_ZOOM_DESKTOP_KEY` (`'fm.grid-zoom.desktop.v1'`)、`GRID_ZOOM_WINDOW_KEY` (`'fm.grid-zoom.window.v1'`)、`GRID_ZOOM_LEVELS`（4 档：`紧凑 44/78×88`、`标准 56/94×102`、`大图标 72/112×120`、`超大 96/136×146`）、`isBrightRgb`（Rec.709 亮壁纸阈值 `>= 168`，结合 `0–60%` 暗化系数计算） | 封装桌面/窗口外观模式、系统跟随解析、减弱动效开关、跨刷新窗口持久化开关及壁纸文字对比度自适应判定，所有 `localStorage` 读写均捕获隐私模式或配额异常。 |
| `core/wm-theme.js` | `WORKSPACE_MANAGER_THEME_KEY` (`'fm.workspace-manager.theme.v1'`)、`WORKSPACE_MANAGER_THEMES` (`['glass', 'solid']`)、`DEFAULT_WORKSPACE_MANAGER_THEME` (`'solid'`)、`loadWorkspaceManagerTheme`、`saveWorkspaceManagerTheme`、`sanitizeWorkspaceManagerTheme` | 管理实体石墨（`solid`，默认）与磨玻璃（`glass`）双材质偏好。 |
| `core/chunk-loader.js` | `CHUNK_NAMES`（7 块白名单）、`DEFAULT_BUNDLE_BASE` (`'/api/pinocchio/bundle/'`)、`createChunkLoader(options)` → `{ loadChunk, getLoaded, revalidateChunks, subscribeInvalidation, scheduleIdlePrefetch, cancelIdlePrefetch, dispose }` | 管理全部客户端懒加载 `<script>` 分块的请求去重、15s 超时防卡死、执行注册在 `globalThis.__fmChunks__[name]` 上的分块工厂，并结合 `HEAD` 请求探测弱 ETag 变更；一旦检测到热重建产物更新，`revalidateChunks()` 自动驱逐缓存、写入 `?v=<etag>` 并通知订阅组件（`lazy-chunk-shell`）无缝重渲染。另提供面向 `['shiki', 'katex']` 的空闲预热调度（`document.hidden` 时自动中止）。 |
| `core/pending-inbox.js` | `pathKey`, `leafName`, `mergePendingInboxItems`, `readNativePendingSource` | 被桌面通知系统、AI 面板与左栏 AI 总管共用的纯函数与兼容读取器：`readNativePendingSource(clientCtx)` 按 `ctx.get('uiSession.sessionStatus')`（DSH 0.3.0+ 独立子服务）→ `try/catch ui.sessionStatus`（0.2.2）→ `ui.pendingInteractions`（0.3.0 只读回退）安全读取待审批载体；`mergePendingInboxItems` 将可就地应答的原生载体与 Host 跨工作区 `pendingInbox` 按 `sessionId` 去重合并，并按紧迫度（`approval > plan-review > question`）→ 可就地应答性 → 最长等待时间排序。 |
| `core/workspace-props.js` | `EMPTY_METRIC` (`'—'`), `formatMetricCount`, `formatMetricTokens`, `formatDurationMs`, `formatTimeSpanMs`, `formatMetricByKey`, `formatRelativeTime`, `formatFullTime`, `statusLabel`, `formatCountLabel`, `metricNumber`, `metricCellText`, `workspaceName`, `workspacePropertiesFields`, `sessionPropertiesFields` | 工作区与会话统计展示及右键「属性」弹窗字段构造器，在主视图与按需加载的 `workspace-manager` 分块间复用。 |

---

## 3. 按需懒加载分块（`src/chunks/`）

`build.mjs` 将核心框架与 7 个独立入口分别打包为 IIFE：主包 `client.js` 经 `browserRuntimeShimPlugin()` 将 Node 侧 `shiki-runtime.js`/`katex-runtime.js` 自动替换为浏览器分块代理 `*.browser.js`；7 个分块则挂载工厂到 `globalThis.__fmChunks__[name]`，通过 `/api/pinocchio/bundle/<name>.js` 分发：

- `src/chunks/shiki.js` → `client-shiki.js`（**2030.0 KB**）：JavaScript 正则引擎 + 常用语言包 + Shiki 高亮核心（空闲预热）；
- `src/chunks/katex.js` → `client-katex.js`（**262.7 KB**）：KaTeX 公式渲染器（空闲预热）；
- `src/chunks/workspace-manager.js` → `client-workspace-manager.js`（**804.5 KB**）：导出全画布工作区总管视图（`SupervisorView`）、工作日程（竖向网格 + 横向转置瀑布流 + 永久排除设置弹窗）、AI 总管（`SupervisorPanel`）及 `SUPERVISOR_CSS`；
- `src/chunks/ui-overlays.js` → `client-ui-overlays.js`（**549.9 KB**）：导出 `OVERLAYS_CSS` 以及重型按需交互浮窗与弹窗工厂（`createControlCenter`、`createWallpaperPanel`、`createNotificationCenterDrawer`、`createBalanceWidget`、`createTrashBody`、`createBatchRenameDialog`、`createPropertiesDialog`、`createHeldPopover`、`createTimelineView`、`createTurnSearchBar`、`createPhaseOverlayHost`、`createPhaseOrganizeModal`、`createSidechatFloatLayer`、`createSidechatBubble`、`createAiUsageLedgerModal`、`createUpstreamBoardFloatLayer`、`createUpstreamDiagModal`）；
- `src/chunks/prism.js` → `client-prism.js`（**339.0 KB**）：导出文件夹棱镜视图、Preflight/Settings/Progress 弹窗、Gazette 透镜及 `PRISM_CSS`；
- `src/chunks/toaster.js` → `client-toaster.js`（**291.7 KB**）：导出面包机右栏/顶栏胶囊/Morph A 流窗/管理台/向导/武器轮及 `TOASTER_CSS`；
- `src/chunks/theme-light.js` → `client-theme-light.js`（**174.1 KB**）：仅在有效外观解析为 `light` 时注入 `LIGHT_THEME_CSS`。

---

## 4. 诊断读模型与环境探针（`diagnostics/`、`plugin/`）

- **[src/diagnostics/workspace-snapshot.js](../../../src/diagnostics/workspace-snapshot.js)**：导出 `SNAPSHOT_SCHEMA = 'fm-workspace-snapshot'`、`SNAPSHOT_VERSION = 2` 与 `collectWorkspaceSnapshot(deps)`。基于 `state.panelState`、窗口几何和可选 DOM `getBoundingClientRect()` 测量，产出稳定版本的只读结构树，通过 `window.__FM_TEST__.workspaceSnapshot({ measure })` 供 Node 契约与 Playwright 布局断言消费。
- **[src/plugin/diagnostics.js](../../../src/plugin/diagnostics.js)**：导出 `createDiagnostics(deps)` → `{ sessionApi, report, redactEvent, probeLegacy, probe }`。启动上报在显式开启调试标记时经 `rpc('report', { kind: 'boot', hasHostGlobal, hostCallable, hasRemote, reactVersion, ... })` 检查运行环境；会话探针默认关闭，仅当用户显式设置历史兼容调试探针开关（`localStorage` 沿用历史兼容键缀 `.probe = '1'`）时才会拉起只读抽样。
- **AI 精简切换静默哨兵（[src/core/compact-diag.js](../../../src/core/compact-diag.js) + [src/ui/error-boundary.js](../../../src/ui/error-boundary.js)）**：常驻无日志噪声监听；若发生 React 渲染崩溃由 `DiagnosticErrorBoundary` 拦截并展示可一键复制诊断报告的恢复卡片，若发生无报错黑屏/白屏可通过 DevTools 执行 `window.__FM_COMPACT_DIAG__.dump()` 或读取 `localStorage.getItem('dsh-fm.compact-diag.v1')` 获取最近切换轨迹与动效后 DOM 校验快照。
