# ui/

> [src/ui/](../../../src/ui/)（共 **32** 个模块）属于 Layer 1：承载全应用唯一状态源、统一通知协调与浮窗栈、可组合动效原语、上下文菜单注册表、弹窗宿主、3 页签回收站以及核心与按需分层样式系统。

---

## 1. 设计目标与上下游关系

- **设计目标**：保持“完全接近 React，但完全不知晓文件系统与 AI 协议细节”的通用展示边界——为 `desktop` 与 `windows` 提供统一状态订阅、模态覆盖、可复用滚动/列表动效、菜单注册规范和通知队列协调；
- **上下游关系**：`app.js` 创建 `store`、`notificationCenter`、`contextMenu`、`dialogs` 与 `textCommands`，并将业务服务（如 `mutations`、`clipboard`、`workspaceActions`、`sessionTrash`）以回调函数参数形式注入；`ui/*` 绝不 `import` 任何 Layer 2/3 模块。

---

## 2. 唯一状态源：`ui/store.js`

`createStore({ React, managedToastTimers?, onToastPushed? })` → `{ getState, subscribe, patch, setTip, pushToast, useStore, dispose }`。

### 核心初始状态总览

| 状态分区 | 关键字段与默认初值 | 说明与写入方 |
| :--- | :--- | :--- |
| 应用与桌面基线 | `active: false`, `loading: false`, `error: null`, `info: null`, `desktop: null`, `debug: false`, `showHidden: false` | 宿主 `info` 能力位、桌面条目列表与调试开关 |
| 窗口、焦点与多表面选区 | `windows: []`, `focusId: 'desktop'`, `hoverId: null`, `selection: []`, `anchor: null`, `desktopSelection: []`, `desktopAnchor: null`, `desktopLayout` (`flow:'vertical', sortKey:'name', sortDir:'asc', dirsFirst:true, positions:{}`) | 每窗口拥有独立的 `zOrder` 与局部 `selection/anchor`；`state.selection` 镜像当前焦点表面的选区；`desktopLayout` 管理桌面手动排布格位 |
| 通用浮层与剪贴板 | `clipboard: null`, `renaming: null`, `dialog: null`, `menu: null`, `tip: null`, `typeahead: ''`, `sidebarPrefs: { collapsed:{}, starred:[] }` | 框选后抑点态以外的临时编辑、快捷键前瞻缓存与侧栏配置 |
| 外观与壁纸 | `wallpaper: 0`, `wallpaperConfig: { kind:'preset', preset:0, customId:'', dim:0 }`, `customWallpapers: []`, `wallpaperPanelOpen: false`, `wmTheme: 'solid'` | 随 `appearance-state.js` 与 `wm-theme.js` 初始化并持久化 |
| 会话、Sidechat 与工作区 | `sessions: []`, `workspaces: []`, `archivedIds: []`, `pinnedIds: []`, `models: []`, `permissions: []`, `defaultModelValue: ''`, `defaultPermission: ''`, `sidechatSessionIds: []`, `sidechatFloats: []`, `sidechatBubble: null`, `sidechatHistoryMenu: null`, `transferringSessionIds: []`, `globalNativePending: []` | 来自宿主投影、Wave 2 顺便提问浮窗状态与原生 `uiSession` pending 镜像 |
| 悬浮停靠与总管开关 | `wsOpen: true`, `wsHeight: 220`, `wsPaths: true`, `wsX: null`, `wsY: null`, `wsDocked: false`, `managerOpen: false` | 工作区浮窗与全画布工作区总管显隐开关 |
| 持久化设置镜像 | `settings: { preview:{rawPdf:false}, ai:{...}, wallpaper:{...} }`, `history: { undo:0, redo:0 }` | 与 Host `settings.json` 及撤销重做栈计数保持同步 |
| 通知与回收站状态 | `fileOps: []`, `toasts: []`, `notifCenterOpen: false`, `notificationSettings: {...}`, `aiReplyNotifications: []`, `aiInteractionHistory: []`, `gazetteNotices: []`, `snoozedPendingKeys: []`, `trashedSessions: []`, `trashTab: 'files'` | 统一通知中心任务卡、`toasts` 队列、未读 AI 回复历史及 3 页签回收站当前页签 |
| 可选扩展面板域 | `toaster`, `toasterPopover`, `toasterManager`, `toasterWizard`, `prism` (含预设/历史/窗口/诊断), `prismPreflight`, `prismPitch`, `prismProgress`, `prismSettings`, `aiUsageLedger` | 供面包机、文件夹棱镜、AI 用量账本按需读写 |
| Canonical 面板状态树 | `panelState: null` | **唯一写入方为 `windows/panel-runtime.js`**，首次 `reconcile` 后创建并持有工作区→窗口→面板→单元真源 |

### 关键行为机制

- **`patch(next)` & `useStore()`**：执行浅合并并通过 `React.useSyncExternalStore` 同步广播，单个监听回调异常被捕获隔离，不影响其余订阅者；
- **`setTip(text)`**：置入 `state.tip`（`3600ms` 后自动清空）并同步调用 `pushToast(text)` 推入右上角浮窗队列；
- **`pushToast(text, options)`**：当 `app.js` 传入 `managedToastTimers: true` 与 `onToastPushed` 时，支持同文案去重累加 `repeatCount`、保留最新 **8** 条（`current.slice(-7)` + 新条目）并将倒计时完全托管给 `ui/notification-center.js`（Markdown 通知默认 `6500ms`、普通错误 `4500ms`、常规提示 `2600ms`，可点击卡片携带 `onClick`/`actionHint`）；未启用托管的独立测试模式仍维持 `slice(-3)` 与 `3000ms` 自动移除兜底。

---

## 3. 统一通知中心与浮窗队列（`notification-center.js`、`file-op-toast.js`、`notif-motion.js`）

| 模块 | 主要导出与关键常数值 | 运行机制与分层保障 |
| :--- | :--- | :--- |
| `ui/notification-center.js` | `selectVisibleLiveItems`, `createNotificationCenter` (`DEFAULT_DONE_MS=2400`, `DEFAULT_ERROR_MS=4500`, `DEFAULT_TOAST_MS=2600`, `DEFAULT_MD_TOAST_MS=6500`, `UNPAUSE_MIN_TAIL_MS=900`) | 统一协调 `.fm-file-ops` 全部任务与通知（`upsertTask` / `settleTask` 原位结算 / `showNotice` 防重复或 `replaceKey` 原位替换 / `trackToast`）。<br>**分层排序规则**：`runningJobs`（始终可见、不封顶）→ `floatingPending`（原生 AI 审批/提问卡）→ `persistentNotices`（如 `autoDismissMs === 0` 预算常驻预警）→ `nonRunning`（已结算任务 + Toast 按最新时间排序，默认最多显示 `maxNonRunning = 3` 条）。<br>**防遮挡与顶卡单计时引擎**：通知抽屉展开时除运行中任务外其余自动隐藏；只有列表最顶部第一张**非运行中定时卡**走倒计时（100ms 惰性定时器在无待计时项时自动停止并 `unref()`），常驻卡永不卡住下方的定时卡；鼠标悬停超 `300ms` 暂停倒计时并在移开时补充至少 `900ms` 尾缓冲。 |
| `ui/file-op-toast.js` | `formatProgressBytes`, `fileOpProgressModel`, `createFileOpOverlay` | 渲染 `.fm-file-ops` 浮动列表，计算复制/移动/批量改名/迁徙字节与文件进度百分比、`cancelling/rolling-back` 状态提示、可点击直达卡、`structuredReply` AI 摘要卡片以及悬停 300ms 停表回调；接管 `useNotifListMotion` 完成流畅进出栈。 |
| `ui/notif-motion.js` | `useNotifListMotion` | 基于 Web Animations API（WAAPI）为垂直通知栈和通知抽屉列表提供 4 种进入动效（`slide-left-live` / `slide-left-nc` / `cascade-down` / `fade-in`）、移除节点时挂载脱离 React DOM 冲突的定位克隆执行 `slide-right` 或 `fold-up` 离场动画，并对保留节点执行 280ms `translateY` FLIP 位移（`prefers-reduced-motion` 下自动直切）。 |

---

## 4. 菜单、弹窗、文本命令与回收站体

### 4.1 `ui/context-menu.js`（声明式上下文菜单注册与分级解析引擎）

导出 `MENU_GROUPS`、`READABLE_TEXT_SELECTOR`、`extractReadableSelectionText`、`capabilitiesOf`、`detectTextSelection`、`detectImageTarget`、`detectSurfaceFromDom`、`createContextMenuRegistry(deps)`：

- **5 级目标优先级（由内而外确定唯一 `ctx.target`）**：`1. text-editable`（文本框/编辑区）→ `2. text-selection`（需通过几何相交或同消息边界验证，防止旧消息选区劫持其他行右键）→ `3. image` → `4. entity`（文件/文件夹/工作区/会话/回收站条目等；只读子智能体固定返回空列表禁右键）→ `5. blank`（容器空白处）；
- **统一排序与分隔线裁剪**：匹配 `(targets × surfaces × capabilities × selectionMode × when)` 后按 `MENU_GROUPS` 权重（`primary:100`, `ai:200`, `history:300`, `clipboard:400`, `create:500`, `locate:600`, `mutate:700`, `system:800`, `view:900`, `select:1000`, `meta:1100`）排序并自动在非空相邻分组间插入分割线，支持嵌套 `children` 子菜单定义。

### 4.2 `ui/dialogs.js`（上下文菜单与模态弹窗宿主）

导出 `resolveMenuBounds`、`computeMenuPlacement`、`computeSubmenuPlacement`、`createDialogComponents(deps)` → `{ ContextMenu, PromptDialog, DialogHost }`：

- **`ContextMenu`**：支持基于可用画布/视口自动定位的主菜单与嵌套二级子菜单（`160ms` 对角防误触悬停优雅延迟、键盘上下左右/Enter/Esc 全支持、超长菜单自动触发上下感应滚动边 `.fm-menu-scroll-edge`）；
- **`DialogHost`**：统一分发多种弹窗形态：`toaster-watch-bind`（监听路由与补跑向导）、`input`（`PromptDialog` 重命名/新建输入框）、`image`（全屏原图灯箱）、`toaster-dedup`（重复投入提示跳过/重跑）、`batch-rename`（挂载注入的三模式批量改名弹窗）、`properties`（优先渲染注入的 `PropertiesDialog`，未注入则回退经典 `{ fields }` 键值对卡片）、`conflict`（保留两者/覆盖/跳过/取消）以及通用二次确认对话框。

### 4.3 `ui/text-commands.js`

`createTextCommands({ rpc, setTip })` → `{ textFieldOf, insertIntoTextField, pasteIntoTextField, runTextCommand, textMenuItems }`：识别 Shadow DOM / 标准输入框及 `contenteditable` / `role="textbox"`，粘贴优先读取 `navigator.clipboard.readText()` 并无缝回退 Host `clipboardRead`，插入优先尝试 `execCommand('insertText')` 以保活受控 React 组件更新。

### 4.4 `ui/trash.js`（三页签回收站外壳，经 `client-ui-overlays.js` 懒加载）

`createTrashBody(deps)` → `{ TrashBody }`：

- **三页签统一治理**：`'files'`（文件回收站：逐项还原、移入系统回收站删除、清空回收站）、`'workspaces'`（工作区移除记录：重建 `workspaceCreate` 或遗忘记录）、`'sessions'`（一级会话回收站：带 `orphan-subagent` / `orphan-sidechat` / `stray-toaster` / `stray-prism` 分类标记的批量恢复、永久清除及清空）；
- **统一交互体验**：三页签全面支持单击/Ctrl 加选/`Shift` 连选、空白拖拽**框选（`.fm-marquee`）**及全选/Delete 快捷键钩子，同时监听拖入的文件在丢弃区内直接转调 `trashPaths`。

---

## 5. 通用动效、图标与懒加载骨架

| 模块 | 导出与作用 |
| :--- | :--- |
| `ui/lazy-chunk-shell.js` | `createLazyChunkShell({ h, React, chunkLoader, mountChunkStyle })` → `{ useChunk, LoadingCard, ErrorCard }`。Hook 负责拉取指定分块、挂载附带的域 CSS 文本（如 `OVERLAYS_CSS`）、订阅热更新失效通知并在加载中/失败时渲染标准占位与一键重试按钮。 |
| `ui/presence.js` | `usePresence(React, open, exitMs)` 与 `usePresenceQueue`。提供进入与离场滞后卸载的布尔状态机（减弱动效模式开启时跳过离场延迟），共用于控制中心、菜单、子菜单、总管转场及弹窗。 |
| `ui/flip-motion.js` | `useFlipList`, `computeFlipDeltas`, `shouldSkipFlip`（`FLIP_DURATION_MS`, `FLIP_MAX_ITEMS`）。为桌面叠放展开/收起、文件网格/列表重排、面包机卡片顺序变化提供基于 WAAPI 的元素位移缓动。 |
| `ui/elastic-scroll.js` | `computeRubberBandOffset`, `attachElasticScroll`。使用双曲阻尼曲线实现 iOS 风格越界弹性回弹（滚轮停顿 90ms 后 340ms 弹簧回弹；结束立即清除 `transform`/`transition` 属性以避免产生意外的 Backdrop Root，并在减弱动效时自动跳过）。 |
| `ui/overlay-scrollbar.js` | `createOverlayScrollbarController`, `computeOverlayThumb`, `isEdgeHotZoneHit`, `resolveOverlayZIndex`。挂接于 `.fm-root` 的零占宽 macOS 悬浮滚动条引擎（默认隐藏原生槽位并保持零常驻 DOM，滚动或指针进入右/底 18px 热区时 5px 胶囊淡入、抓握/拖拽微扩至 7px、空闲 900ms 自动淡出，支持双向滚动与窗口/弹窗精确 `z-index` 叠层，原生 `<textarea>`/`<select>` 与 AI 面板虚拟滚动条共享同一套 `--fm-sb-*` 视觉变量）。 |
| `ui/column-resize.js` | `clampColumnWidth`, `beginColumnResize`。被 `files/list-view.js` 与 `supervisor/workspace-manager-view.js` 共用的纯单列边线拖拽手势（按 `startWidth + deltaX` 算绝对宽度而非累加位移）。 |
| `ui/chrome-icons.js` & `ui/pin-icon.js` | `chrome-icons.js` 统一提供桌面、顶栏、盘符（本地/网络/移动磁盘）、红绿灯、系统线框文件分类图标及控制中心/总管图标 SVG；`pin-icon.js` 提供 `PIN_TOOLTIP`、`pinIconSvg` 与 `renderPinButton` 供会话/项目置顶。 |
| `ui/error-boundary.js` | `createDiagnosticErrorBoundary({ React, h, onError, getDump, copyText })` → `{ DiagnosticErrorBoundary }`。分别包裹 `Desktop` 根壳与各 `AiUnitView`，拦截渲染/生命周期抛错防止整个槽位退化为纯黑屏，同步上报 `compactDiag` 并展示内联样式的诊断恢复卡片（支持一键复制完整 JSON 报告与尝试恢复；无 `React.Component` 的精简 Node 桩环境自动退化为透明直通组件）。 |

---

## 6. CSS 模块化架构与四态主题层

核心样式与按需注入拆分为「核心拼装 + 8 个域子文件 + 5 个按需域 CSS + 1 个兼容筒」：

```text
ui/styles-core.js（首屏 CORE_SHARED_CSS / DESKTOP_CSS / TOAST_CSS / DROP_CSS）
 └─ 组合 ui/styles/{tokens,desktop,files,windows,preview-trash,ai,dialogs-menus,motion}.js

按需随分块异步注入的独立样式（通过 lazy-chunk-shell 挂载）：
 ├─ ui/styles-light.js      → theme-light 分块（浅色模式暖奶白磨玻璃 rgba(252,251,248,.68)、工作日程浅色双主题与全控件亮色适配）
 ├─ ui/styles-overlays.js   → ui-overlays 分块（控制中心、壁纸面板、通知抽屉、余额、时间线、Sidechat、回收站、批量改名、属性、Evidence Board）
 ├─ ui/styles-prism.js      → prism 分块（棱镜与 Gazette 专属报道画布样式）
 ├─ ui/styles-toaster.js    → toaster 分块（面包机侧栏/向导/武器轮/流式气泡样式）
 └─ ui/styles-supervisor.js → workspace-manager 分块（全画布总管三视图、预览、AI 总管左栏及工作日程扁平网格/横向转置瀑布流/16 色矿物变量/永久排除弹窗/`@container` 窄卡退让样式，零嵌套 `backdrop-filter`、零桌面 `cursor:pointer`）

ui/styles.js：向后兼容总重导出（兼容单测试/直接引用全部 CSS 字符串的单元测试）。
```

**关键全局 CSS 契约（`styles/tokens.js` 与 `styles/desktop.js`）**：

- **`corner-shape: round !important` 全局覆盖**：针对 `.fm-root,.fm-root *,.fm-root *::before,.fm-root *::after` 覆写宿主默认 `squircle`，保证桌面窗口圆角、`::before` 毛玻璃背景与胶囊按钮弧度一致；
- **四态主题属性开关**：通过 `.fm-root[data-fm-theme="solid|glass"][data-fm-appearance="dark|light"]` 与 `.fm-wm[data-fm-wm-theme="solid|glass"]` 控制深色/浅色与实体石墨/通透磨玻璃材质切换，其中磨玻璃窗体将背景模糊置于 `.fm-win::before` 伪元素以保持前景字符锐度；
- **离屏骨架占位**：`styles/desktop.js` 内保留 `.fm-nc-col[data-fm-nc-drawer="1"]` 的 `position:absolute` 离屏占位规则，保证 `ui-overlays` 尚未注入时常驻通知抽屉节点不坍塌落入正常文档流；
- **列表双向滚动与禁选规则**：`.fm-list` 配合 `.fm-list-head { position: sticky; top: 0 }` 与 `width: max-content` 让窗口 body 统一承担双向滚动；外壳 chrome 一律 `user-select: none`，仅可编辑输入框及 `READABLE_TEXT_SELECTOR` 内容域显式恢复文字选区。
- **原生桌面指针规范**：全站交互控件（按钮、图标按钮、红黄绿灯、标签页、菜单项、下拉/复选/单选/滑块、侧栏、文件条目、卡片、开关、折叠栏与按钮外观链接）以及窗口/浮窗标题栏（`.fm-win-head`、`.fm-drag-shield`、`.fm-sidechat-head`、`.fm-sidechat-bubble-head`、`.fm-upstream-head`、`.fm-ws-head-drag`、`.fm-toaster-float-head`）与标题栏/表头重排控件（`.fm-panel-toggle`、`.fm-wm-list-col-wrap`）统一使用 `cursor: default`（取消标题栏 `move` 十字与控件 `pointer` 手型，且不在 `.fm-root` 覆写以免破坏正文 I-beam 选字）；`cursor: pointer` 仅保留给正文内联超链接与引用（`.fm-ai-tool-web-link`、`.fm-ai-link,.fm-ai-file-link`、`.fm-ai-file-mention`、`.gazette-cite-sup`、`.gazette-ref-link` 及 Markdown/通知正文的 `<a href>`）；`grab`/`grabbing` 保留给 `.fm-upstream-board` 画布平移、Dock 排序模式磁贴与 `.fm-ed-divider` 阶段分隔拖动手柄；`*-resize`、`text`、`zoom-in`/`zoom-out` 及 `not-allowed`/`wait`/`progress` 维持原有语义。
