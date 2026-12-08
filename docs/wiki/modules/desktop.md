# desktop/ 与桌面外壳、壁纸、控制中心、通知中心

> [src/desktop/](../../../src/desktop/)（共 **18** 个模块，含 3 个余额模块另见 [balance](balance.md)）与 Host 侧 [lib/wallpapers.js](../../../lib/wallpapers.js)、[lib/notification-store.js](../../../lib/notification-store.js)、[lib/workspace-relocate.js](../../../lib/workspace-relocate.js) 共同负责桌面全画布外壳、32px 顶部菜单栏、控制中心、壁纸与 Rec.709 亮度自适应、桌面叠放（Stacks）、跨刷新缓存、工作区浮窗/迁徙及通知中心 v2。

---

## 1. 设计目标与四态外观架构

- **设计目标**：将壁纸、32px 顶部菜单栏、盘符栏、桌面图标与叠放、所有窗口、停靠/悬浮工作区面板以及全画布工作区总管入口收束在一个根容器（`.fm-root`）内；同时严格将“桌面窗口外壳视图”与“底层规范 `panelState` / AI 会话”解耦，使切换工作区总管与跨刷新重建都不丢失 AI 上下文。
- **四态表面与按需浅色分块（`client-theme-light.js` & `client-ui-overlays.js`）**：
  - `.fm-root` 同时承载 `data-fm-theme="solid" | "glass"` 与 `data-fm-appearance="dark" | "light"`、`data-fm-reduced-motion="0" | "1"`；
  - [wallpaper-luminance.js](../../../src/desktop/wallpaper-luminance.js) 的 `createThemeChunkController` 管理按需 CSS 分块：仅当 `effectiveAppearance === 'light'` 时通过 `chunkLoader.loadChunk('theme-light')`（入口 [src/chunks/theme-light.js](../../../src/chunks/theme-light.js)）挂载 `LIGHT_THEME_CSS`，切回深色立即卸载；[src/app.js](../../../src/app.js) 的 `mountChunkStyle` 确保 `theme-light` 样式节点永远插入在其余分块样式之后以覆盖所有弹出层与扩展模块颜色；
  - 控制中心、通知中心抽屉、壁纸面板、余额组件、时间线、Sidechat 浮窗、批量重命名与属性框等非首屏重弹窗统一打包于 [src/chunks/ui-overlays.js](../../../src/chunks/ui-overlays.js)（`OVERLAYS_CSS` + 16 个工厂导出），按需挂载。

---

## 2. 桌面外壳与核心子系统

### 2.1 `desktop/desktop.js`（顶栏、盘符、网格、窗栈与 Launchpad 转场）

`createDesktop(deps)` → `{ Desktop }`：

- **32px 精简顶栏（`.fm-topbar`）**：
  - 左侧：DSH 鲸鱼品牌/控制中心触发钮（`data-fm-control-center-toggle="1"`）、停靠态工作区入口 `WorkspaceTopbarButton`、最小化窗口胶囊区 `.fm-min-tray`（最多 3 枚内联胶囊 + `+N` 溢出菜单，支持 Scale-to-Capsule 飞行动画与右键还原/关闭）；
  - 右侧：错误重试、面包机胶囊 `ToasterTopbar`、余额胶囊 `BalanceWidget`、工作区总管入口（`info.workspaceManager === true`）、整合通知中心角标的实时日期时钟（每 15s 刷新）。
- **盘符栏（`.fm-drives`）与桌面网格（`.fm-grid`）**：
  - 盘符栏展示回收站入口（空/满双态 SVG，单击置顶复用）与本地盘符/网络盘（单击新建窗口）；
  - 桌面网格独立维护 `desktopSelection` / `desktopAnchor` 与 4 档网格缩放（`Ctrl+滚轮` / `Ctrl+=/-/0` + 1.2s `.fm-zoom-hud`），支持外部 OS 文件直接拖入桌面、`z-index: 0` 叠放、框选与上下文菜单；
- **工作区总管 Launchpad 双向转场**：`.fm-wm`（`z-index: 500`）打开时由 `usePresence(React, managerOpen, 230)` 驱动 `.fm-canvas`（`1 ↔ 0.965`）与 `.fm-wm`（`1.035 ↔ 1`）纵深缩放淡入；稳定进入后**真正卸载**桌面子层与窗口 DOM（保留 `panelState` 与 AI 单元于 store），返回桌面时跳过开窗动画并无损恢复滚动位置与 `pathDraft`。

### 2.2 `desktop/desktop-layout-state.js` & `desktop/desktop-stacks.js`

- **`desktop-layout-state.js`**：无 DOM 纯桌面网格布局引擎：
  - 持久化键 `DESKTOP_LAYOUT_KEY = 'fm.desktop-layout.v1'`（记录 `flow: 'vertical' | 'horizontal'`、`sortKey`、`sortDir`、`dirsFirst`、`stacksEnabled` 与最多 `DESKTOP_POSITIONS_LIMIT = 1000` 个自定义网格坐标 `{ col, row }`）；
  - 默认单元格 `80×104px`（间距 4px、内边距 16px），支持指针坐标映射 `pointToDesktopCell`、贴靠网格空位检索 `findNearestFreeCell`、跨多选相对偏移移动 `moveDesktopItemsToCell`、外拖落位 `placeIncomingDesktopEntries`、桌面重命名/移出重映射 `remapDesktopPositions` 与网格放大后自动回流越界图标 `reflowOutOfBandDesktopPositions`。
- **`desktop-stacks.js`**：macOS 风格桌面叠放（Stacks）纯分组器：
  - `STACK_CATEGORIES = ['images', 'documents', 'code', 'media', 'archives', 'other']`；
  - `isUnstackedDesktopEntry` 保持文件夹、独立应用（`.exe` / `.msi` / `.bat` / `.url` 等 `DESKTOP_APP_EXTENSIONS`）、文件夹快捷方式与应用快捷方式平铺不入堆，普通文件快捷方式随目标类型归组；仅同组 `>= 2` 项才叠放为斜叠卡片，支持原地展开/收起（配合 `ui/flip-motion.js`）。

### 2.3 `desktop/control-center.js` & `desktop/desktop-cache.js`

- **`control-center.js`**：`createControlCenter(deps)` → `{ ControlCenterPopover }`，聚合外观模式（深色 / 浅色 / 跟随系统）、界面材质（磨玻璃 / 实体石墨）、3 套壁纸预设快捷切换与自定义入口、记住上次窗口布局开关与「清空」、本地缓存统计与「一键清理」（`cacheStats` / `cacheClear`）、减弱动态效果开关、调试日志/自检与底部的「退出桌面」。
- **`desktop-cache.js`**：跨刷新窗口布局持久化与切换快照（键 `DESKTOP_CACHE_KEY = 'fm.desktop-cache.v1'`，`DESKTOP_CACHE_VERSION = 1`）：
  - 由 `core/appearance-state.js` 的 `persistWindows` 开关控制；通过 `snapshotWindow` 仅白名单存储几何、`zOrder`、`minimized`、`tile`、`sidebarExpanded`、`panelSummary`、轻量化 `tabs`（`id/path/title/viewMode/sortKey/sortDir`）、导航历史（上限 200）、`previewPath`/`previewWrap` 与滚动位置；
  - **绝不缓存** `entries`、`previewData`、`previewPdfUrl`、AI 消息正文或完整 `panelState`；恢复时由 `clampWindowToCanvas` 夹紧至当前画布可视区，并对非最小化窗口的活跃标签重载目录与预览，最小化/非活跃标签延迟加载。

---

## 3. 壁纸与工作区悬浮/迁徙子系统

### 3.1 `desktop/wallpaper-state.js`、`wallpaper-luminance.js`、`wallpaper-panel.js` & `lib/wallpapers.js`

- **内置与自定义壁纸**：`WALLPAPER_PRESETS` 提供 3 套渐变（`0: 深海蓝`、`1: 极夜青`、`2: 星云紫`）；`WALLPAPER_STORAGE_KEY = 'fm.wallpaper.v1'`（兼读历史兼容键 `LEGACY_WALLPAPER_KEY`）作为首屏同步镜像；背景暗化 `0%–60%` 通过 CSS `backgroundImage` 叠层写在 `.fm-root` 上（`wallpaperRootPresentation`），不额外插入遮罩节点以免干扰磨玻璃 `backdrop-filter` 采样；
- **亮度自适应**：`presetWallpaperIsBright` 与 `sampleWallpaperLuminance`（24×24 离屏 Canvas 采样 Rec.709 亮度）决定亮壁纸自适应文字色与柔和文字阴影（无药丸衬底）；
- **Host 持久化和路由（[lib/wallpapers.js](../../../lib/wallpapers.js) + [lib/http-routes.js](../../../lib/http-routes.js)）**：导入图片上限 `MAX_WALLPAPER_BYTES = 20 MB`（支持 png/jpeg/webp/gif/bmp/avif，落盘 `%LOCALAPPDATA%\dsh-pinocchio\wallpapers\` 与 `index.json`）；浏览器经 `GET/HEAD /api/pinocchio/wallpaper?id=<id>` 读取（按文件头魔数检测真实 MIME，附加 `private, max-age=31536000, immutable` 缓存头）。

### 3.2 `desktop/workspace-panel.js`、`workspace-dock-state.js`、`workspace-actions.js` & `workspace-relocate-client.js`

- **工作区悬浮/停靠面板**：`workspace-dock-state.js` 管理 `WORKSPACE_DOCK_KEY = 'fm.workspace-dock.v1'`（`width: 264px`，高度 `120–560px` 默认 220，最多渲染 40 项）；`workspace-panel.js` 实现画布左下角自由悬浮态（`z-index: 400`，`.fm-ws-grip-top` 无高光透明上边热区 + 上下调高）与顶栏左侧停靠按钮 `WorkspaceTopbarButton`（拖拽标题栏 `>= 4px` 平滑浮出）；
- **`workspace-actions.js`**：管理工作区删除 trail（`WS_TRASH_KEY` 保留浏览器兼容存储键）、单个/批量删除（统一确认并重置相关窗口 AI 状态）、恢复/彻底移除记录及右键菜单项；
- **工作区文件夹迁徙方案 A（`workspace-relocate-client.js` & [lib/workspace-relocate.js](../../../lib/workspace-relocate.js)）**：
  - 由 `files/mutations.js` 与 `files/clipboard.js` 的 `beforePathsMove` 钩子触发；`hasAffectedWorkspacePaths` 对普通文件零 RPC 短路；
  - 迁徙前调用 `workspaceRelocateInspect({ paths, busyOnly: true })`（耗时超 `80ms` 在 `.fm-file-ops` 弹出实时检测卡）；若工作区或其子孙子智能体正在运行/等待审批，强制阻塞并返回 `{ blocked: true, reason: 'busy' }`；
  - 空工作区静默同步，含会话工作区弹窗确认后执行可取消、支持回滚的 `workspaceRelocateStart`；Host 维护 `<DATA_DIR>/workspace-relocate-lineage.json`（上限 500 条 + SHA-256 事件与子智能体树指纹），当用户撤销移回原目录且会话未改动时直接从会话回收站无损原样还原，否则自动克隆迁移并迁移 AI 总管工作区记忆。

---

## 4. 通知中心 v2（Chrome + Drawer + SQLite 引擎）

- **前端拆分**：
  - 轻量常驻层 [notification-center-chrome.js](../../../src/desktop/notification-center-chrome.js)：提供顶栏时钟/角标按钮 `NotificationCenterButton`、悬浮实时审批/提问气泡 `FloatingPendingCard`、`NOTIF_CENTER_SEEN_KEY`（保留兼容存储键）与 `DEFAULT_NOTIF_SETTINGS`；
  - 按需抽屉层 [notification-center-drawer.js](../../../src/desktop/notification-center-drawer.js)（打包进 `client-ui-overlays.js`）：聚合展示 ① 最小化运行中的棱镜/专属报道任务卡（`data-fm-nc-prism-progress="1"`，支持「↗ 悬浮显示」与「⏹ 停止」）、② 置顶实时待处理 AI 审批/提问卡（联合 `mergePendingInboxItems`）、③ 已发行专属报道合并提醒（`state.gazetteNotices`）、④ 按来源折叠分组的面包机通知（`toaster:<id>`）、未读 AI 新回复（`ai-reply:<workspaceKey>`）与已处理 AI 交互历史（`ai:<workspaceKey>`），顶部 `⚙` 齿轮提供内联开关控制弹窗与 SQLite 收录；
- **Host SQLite 存储（[lib/notification-store.js](../../../lib/notification-store.js)）**：独立 WASM SQLite（`sql.js`）持久化于 `%LOCALAPPDATA%\dsh-pinocchio\notifications\notifications.db`，含 `notification_settings`、`ai_reply_notifications`（上限 200 条）与 `ai_interaction_history`（上限 200 条，支持从旧 `localStorage` 自动迁移），具备原子临时文件重命名与损坏 Fail-Closed 重建保护；
- **图/回收站上下文菜单（[context-menus.js](../../../src/desktop/context-menus.js)）**：`registerTrashContextMenus` 注册回收站 3 页签（文件 / 工作区 / 会话）的还原、永久删除、清空动作，并导出图片复制至系统剪贴板逻辑（`copyImageToClipboard`）。
