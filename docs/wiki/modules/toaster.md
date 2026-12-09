# toaster/（面包机 v5、文件停放区与工作流引擎）

> [src/toaster/](../../../src/toaster/)（共 **13** 个模块）、[src/chunks/toaster.js](../../../src/chunks/toaster.js) 与 Host 侧 [lib/toaster-component.js](../../../lib/toaster-component.js)、[lib/toaster.js](../../../lib/toaster.js)、[lib/toaster-store.js](../../../lib/toaster-store.js)、[lib/toaster-migration.js](../../../lib/toaster-migration.js)、[lib/toaster-service.js](../../../lib/toaster-service.js) 共同实现面包机自动化批处理、文件夹监听、智能 4 槽顶栏胶囊、Shift 武器轮与全局文件停放区（Dock）。

作为可选组件 `pinocchio-toaster`（包导出 `dsh-pinocchio/toaster`，入口 [lib/toaster-component.js](../../../lib/toaster-component.js)）交付，由 Host `info.toaster` 能力门控制；禁用后对文件窗口、AI 列、预览列与 `panelState` 零影响，全部 `toaster*` RPC 返回 `{ ok: false, disabled: true, error }`。UI 层通过 [src/chunks/toaster.js](../../../src/chunks/toaster.js) 打包为按需分块 `client-toaster.js`（导出 `ToasterRail`、`ToasterPopover`、`ToasterManagerModal`、`ToasterWizardModal`、`ToasterWheel` 与 `TOASTER_CSS`）。

---

## 1. v4/v5 核心架构特性

1. **统一单层文件夹存储（v4 托盘即文件夹）**：每台面包机直接将产出落地至真实目录 `outputDir`（默认托管于 `%LOCALAPPDATA%\dsh-pinocchio\internal-workspace\toaster\<safeName>\`，保留 `'runs'` 子目录供后台运行；亦可配置自定义路径），彻底移除暂存托盘二次收纳步骤；任务入炉时 `stageInputsForRun` 优先硬链接、跨卷则复制 `<= 64 MB` 输入文件至隔离运行目录；完成任意终态立即释放一次性后台会话，确保宿主侧栏零堆积。
2. **Apple 窄图标 Dock 侧栏（v5 方案 3）& 全局停放区**：
   - `1 / 2 / 3` 列对应 `56 / 98 / 140px`（折叠态 `24px`），`36×36px` Apple Squircle 承托 [src/toaster/icons.js](../../../src/toaster/icons.js) 16 组 SF 线性 SVG（无逐卡 `backdrop-filter`，避免合成层卡顿）；`idle` 状态彻底隐灯，仅活跃态展示 7 态 LED，磨玻璃未读角标使用 `12px * scale(0.625)` 实现光学 `7.5px`；
   - **单窗口作用域拖拽激活（Single-Window Scoped Drag）**：`files/drag.js` 通过 `subscribeFilePanelHover` 与 `getActiveFilePanelWinId()` 追踪指针当前悬停的唯一文件面板；`src/toaster/rail.js` 的 `isMyFilePanelDragActive()` 仅在拖拽指针真正停留在**当前窗口**时点亮该窗侧栏的 `⊞ 全部卡片`、`📌 固定到停放区` 落点条与兼容浮动标签，绝不波及其他未悬停窗口；
   - **Portal 浮层防裁切（`portalToRoot`）**：`ToasterRail` 将折叠悬浮标签（`renderHoverCallout`）、全部卡片抽屉（`renderAllCardsDrawer`）与单列兼容浮出标签（`renderDragFloatingTags`）统一通过 `createPortal(..., .fm-root)` 挂载至桌面根节点，避免被侧栏/窗口边界裁切；
   - **全局停放区（Dock）**：固定全局共享 `dock.json`（`34×34px` 纯图标磁贴，5px 蓝色置顶微点遇到左上棱镜徽标自动左下避让），内置历史（磁盘存 24 条 / 展示最近 7 条）与排序按钮；**从停放区拖出默认复制（`defaultMode: 'copy'`，不移动原文件）**，拖入文件到卡片/停放区同样声明 `dropEffect = 'copy'`；`deployFromTemplate` / `op: 'deploy'` 或 `op: 'duplicate'` 复制卡片时自动分配独立托管 `outputDir`。
3. **Morph A 迷你文件浏览器悬浮窗 + Shift 8 扇区武器轮**：
   - `ToasterPopover`（368px 4 态中性卡片）内嵌 [live-stream.js](../../../src/toaster/live-stream.js) 3 行实时思考/工具/输出流（基于 `session/follow` + 200ms `sessionDrain` 兜底），支持 `+N` 并发切换、点击标题打开 `outputDir`、`listFolder` 实时子目录钻取与多选批量拖出（`prepareFolderDrag` 复制分组产出至暂存包）；
   - 文件拖拽中按住 `Shift` 锁定唤出 `396×396` SVG 8 扇区圆形武器轮（`ToasterWheel`，56px 中心死区、滚轮翻页、`Esc` 取消、松手投炉）。
4. **v5 单卡配置库 + DAG 校验 + 5 跳熔断器**：
   - 配置拆分为每卡独立 `toasters/<cardDir>/toaster.json`（`schemaVersion: 5`）、高频只读分离的 `runtime-state.json`、`placements.json`、`dock.json`、`ledger.json`（按 `toasterId + fingerprint + versionHash` 去重，自动计入外部脚本 `code.entry` 哈希）与 `batches.json`；
   - 静态防环校验 `validateUnifiedPipelineDag`（拒绝 `A -> B -> A` 环路与目录重合）+ **5 跳运行时熔断器（`MAX_CHAIN_DEPTH = 5`）**：`recentAutoOutputs` 追踪自动化产出链路深度，当监听路由连续串联触发达到第 **5 跳** 时调用 `tripCircuitBreaker`，自动关闭该路由、弹出错误通知并在 `runtime-state.json` 记录 `tripped: true` 与 `pausedReason` 防止死循环；
   - 支持外部直接修改单卡 `toaster.json` 或同目录脚本后通过 `reloadConfigs` 热重载；文件改名/移动/删除前 `prepareFileMutation` 预释放 Windows `fs.watch` 句柄防 `EBUSY`，操作后 `onFilesMutated` 级联更新监听路由与停放区路径。

---

## 2. Host 模块（`lib/toaster-*.js`）

| 模块 | 职责与核心导出 / 常量 |
| :--- | :--- |
| [lib/toaster-component.js](../../../lib/toaster-component.js) & [lib/toaster.js](../../../lib/toaster.js) | Cordis 组件开关（`toasterActive` / `setToasterActive`） |
| [lib/toaster-store.js](../../../lib/toaster-store.js) | v5 单卡仓库：`SCHEMA_VERSION = 5`、`MAX_PER_TOASTER_CONCURRENCY = 5`、`MAX_CHAIN_DEPTH = 5`、`DEFAULT_WATCH_DEBOUNCE_MS = 2000`、`NO_UPDATE_TOKEN = '[NO_UPDATE]'`、`CODE_MODES` / `CODE_RUNTIMES`、`resolveCardCodeEntryPath`（防 `..` 逃逸）、`allocateManagedOutputDir`、`resolveToasterPath`、`validateUnifiedPipelineDag`、`validateManualDropLoop` |
| [lib/toaster-migration.js](../../../lib/toaster-migration.js) | 冷路径无损迁移：将旧版 `v1–v4` `toasters.json` 或 `v2` `templates.json + instances.json` 原子拆分为单卡 `toaster.json` + `runtime-state.json` + `placements.json` + `batches.json` |
| [lib/toaster-service.js](../../../lib/toaster-service.js) | `createToasterService(deps)`：直接落地引擎（`agent` / `llm` / 可注入 `codeRunner`）、`reloadConfigs` 热重载、`prepareFileMutation` / `onFilesMutated` / `checkWatchRoutesHealth`、5 跳熔断 `tripCircuitBreaker`、`stageInputsForRun`（`STAGE_COPY_LIMIT_BYTES = 64 MB`）、`promoteSession`（复用持久化克隆或 handoff 续聊）、安全删除（默认 `trashManagedDir: false`）与 9 个 `toaster*` RPC 处理 |

**Host RPC（9 个 `toaster*` + 通用 `pickDirectory`）**：`toasterState`、`toasterSave`、`toasterPlace`、`toasterWatch`、`toasterInspectDrop`、`toasterEnqueue`、`toasterControl`、`toasterOutputs`、`toasterDock`、`pickDirectory`。

---

## 3. Client 模块（`src/toaster/` 13 个文件）

| 模块 | 公开入口与职责 |
| :--- | :--- |
| [float-bounds.js](../../../src/toaster/float-bounds.js) | 纯浮窗边界与事件生命周期辅助：`clampFloatBounds`（将非模态管理/向导浮窗位置与宽高钳制在视口内）与 `attachWindowPointerDrag`（统一托管 `pointermove`/`pointerup`/`pointercancel`/`blur`/卸载清理） |
| [icons.js](../../../src/toaster/icons.js) | 16 组 SF 线性 SVG 图标映射（`TOASTER_SVG_ICON_KEYS`、`renderToasterGlyph`、兼容旧版 Emoji）与 9 组通用线框图标（`renderToasterChromeSvg`） |
| [presets.js](../../../src/toaster/presets.js) | 模型档位 `WIZARD_MODEL_TIERS`、路径占位符、提示词模板与 2 步向导草稿映射（`draftToToasterPayload`） |
| [state.js](../../../src/toaster/state.js) | 纯视图模型：`TOASTER_LED_SPECS` 7 态调色板、`resolveToasterLedAndStatus`、`selectTopbarCapsules`（`TOPBAR_MAX_INLINE = 4`）、`railWidthForColumns`（`56 / 98 / 140`）、`toasterAccentInk`（Rec.709 浅色压深）、`cardMatchesExtensions`、`folderWatchersIndex` / `folderWatchersForPath`、`combinedDockItems`、`buildPopoverModel`、`playToasterChime` |
| [folder-badges.js](../../../src/toaster/folder-badges.js) | 共享文件夹徽章：`renderFolderPrismBadge`（左上棱镜微标）与 `renderFolderWatcherBadges`（文件夹监听角标胶囊） |
| [live-stream.js](../../../src/toaster/live-stream.js) | `createToasterLiveStream`：三行流式引擎（复用 `ai/process-rows.js` `classifyLiveFrame` + `200ms` `sessionDrain` 兜底） |
| [client.js](../../../src/toaster/client.js) | `createToasterClient`：RPC 同步与防乱序轮询、通知 Markdown Toast、`pickDirectory`、`listFolder`、`deployFromTemplate`（`workspace` / `global` / `topbar`）、Dock 拖出默认 `copy`（`defaultMode: 'copy'`）与 `guard`/`guardAsync` 降级 |
| [rail.js](../../../src/toaster/rail.js) | `createToasterRail` → `{ ToasterRail }`：方案 3 窄图标 Dock、单窗作用域拖拽感知、Portal 悬浮标签与全部卡片抽屉、`useLiveFlipReorder` 实时排序与下方精简全局停放区 |
| [topbar.js](../../../src/toaster/topbar.js) | `createToasterTopbar` → `{ ToasterTopbar }`：顶栏智能 4 槽 `999px` 胶囊、临时虚线胶囊 1 键钉选/消隐与 `+N` 溢出菜单 |
| [popover.js](../../../src/toaster/popover.js) | `createToasterPopover` → `{ ToasterPopover }`（持久化键 `POPOVER_VIEW_STORAGE_KEY`）：368px Morph A 迷你文件窗、实时 3 行流式与 `+N` 队列、子目录钻取与多选批量拖出 |
| [wheel.js](../../../src/toaster/wheel.js) | `createToasterWheel` → `{ ToasterWheel }` + 纯几何函数（`computeWheelSector`、`clampWheelCenter`、`sliceWheelPage`、`shouldLatchWheelOnDragOver`）：Shift 锁定 8 扇区 SVG 武器轮（`z-index: 9695`） |
| [wizard.js](../../../src/toaster/wizard.js) | `createToasterWizard` → `{ ToasterWizardModal }`：非模态可拖拽 2 步新建向导（含第 2 步 1:1 迷你侧栏试运行与自动清理） |
| [manager.js](../../../src/toaster/manager.js) | `createToasterManager` → `{ ToasterManagerModal }`：4 态中性管理控制台（监听路由、`reloadConfigs` 热重载、文件夹直达与安全移除弹窗） |

---

## 4. 关键不变量与回退

- **零模块级可变状态**：所有 `src/toaster/*.js` 受 `npm run check:state` 检查，可变容器严格封装在工厂闭包内；
- **交付模式隔离**：`deliveryMode === 'file'` 隐藏通知条；`deliveryMode === 'notification'` 隐藏产出目录与文件列表；仅 `hybrid` 双显；
- **层级与交互隔离**：`.fm-toasts` (`9680`) < 武器轮 (`9695`) < 悬浮窗/模态框 (`9710`) < `.fm-menu` (`9860`)；武器轮仅拖拽中按 `Shift` 触发，不抢全局快捷键；
- **安全回退**：组件关闭或出错时，`toasterClient` 异步方法回退 `null` / `{ ok: false, path: '' }`、布尔回退 `false`；`removeToaster` 默认不触碰磁盘。
