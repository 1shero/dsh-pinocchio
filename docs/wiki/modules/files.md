# files/ 与导航历史

> [src/files/](../../../src/files/)（共 **26** 个模块）与根级纯模块 [src/nav-history.js](../../../src/nav-history.js) 共同实现文件夹窗口与桌面画布的文件浏览、选中框选、拖拽上传、多视图、多标签及批量文件系统操作。

---

## 1. 设计目标与上下游关系

- **设计目标**：把文件条目相关的**选择态镜像、鼠标框选、拖放粘贴、图标缩略图、List/Column/Grid 三视图、内置多标签与批量文件处理**彻底剥离窗口外壳，使桌面图标网格和多个文件夹窗口复用完全一致的行为模型；
- **上下游关系**：`app.js` 装配各个核心服务与纯函数模块；`windows/frame.js` 与 `desktop/desktop.js` 渲染 `EntryItem`、`ListView`、`ColumnView` 与面包屑栏；业务动作通过 `core/bridge.js` 调用 Host RPC 与 `/api/pinocchio/upload` 流式上传路由，并与 `ai/references` 及工作区迁徙 clients 联动。

---

## 2. 选中、框选、拖拽与外部文件导入

### 2.1 多表面独立选区（`files/selection.js`）

导出纯函数 `surfaceSelection`、`surfaceAnchor`、`remapSelectionInState`、`pruneSelectionInState` 以及服务工厂 `createSelectionService(deps)`：

- **表面隔离与焦点镜像**：桌面网格存储在 `state.desktopSelection` / `state.desktopAnchor`，每扇文件窗口（包括同时打开同一目录的多个窗口）各自拥有独立 `win.selection` / `win.anchor`；`state.selection` / `state.anchor` 仅实时镜像当前获得焦点的表面供快捷键与剪贴板使用；
- **选中跟随与同步**：支持 `selectOnly`、`toggleSelected`（`Ctrl` 加选）、`selectRangeTo`（`Shift` 连选）、`selectAllFocused` 及点击触发 `refreshPreviewForSelection` 自动同步右侧预览面板；重命名、移动或删除后自动调用 `remapSelectionInState` / `pruneSelectionInState` 维护各表面与所有标签页选区。

### 2.2 空白处鼠标框选（`files/marquee.js`）

`createMarquee({ patch, setSelection, refreshPreviewForSelection })` → `{ start, consumeSuppressedClick }`：

- 仅当鼠标左键落于容器空白区域时触发；窗口内与桌面分别使用基于内容滚动坐标的精确命中判定，窗口选框采用 `position: fixed; z-index: 600` 并实时与滚动视口边界及 sticky 列表表头下沿裁剪对齐；
- 拖拽位移超 `3px` 即标记抑点态，`mouseup` 后由 `consumeSuppressedClick()` 消费随后伴发的 `click` 事件（无论拖拽持续多久都不会误清空选区），到达容器边缘（动态 `24–48px`）时以每帧 `14px` 步进自动滚动并同步刷新选中范围。

### 2.3 内部拖拽与 OS 外部流式上传（`files/drag.js`、`files/external-drop.js`）

- **`files/drag.js`**：`createDragService` 读取当前选区快照并在拖动时维护跟随鼠标的文件名或「共 N 个文件」徽标；仅在有效可投递目标变更时直接更新节点 class 与浮标，不触发 React 重渲染；拖放默认移动（按住 `Ctrl` 为复制），同目录或向多选内部包含自身文件夹投递直接阻断，成功松手交由 `clipboard.dropPathsOn` 完成移动并清空选区（`drop` 捕获态绝不提前清空选中）。
- **`files/external-drop.js`**：
  - 常数：`AI_ATTACHMENT_MAX_BYTES = 8 MB`（8 × 1024 × 1024）、`IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'avif']`、`UPLOAD_ENDPOINT = '/api/pinocchio/upload'`；
  - `isExternalFileDrag` 识别系统外部文件拖入；`resolveLocalFilePath` 优先探测 Electron/宿主暴露的本地绝对路径（`webUtils.getPathForFile` 等）实现直接复制；无路径（纯浏览器访问）时 `collectDroppedFileItems` 递归遍历文件夹 Entry 并调用 `uploadExternalFileStream` 按 `?destDir=...&relPath=...&conflict=...` 流式 POST 至 `/api/pinocchio/upload`（服务端上限 2 GB）；
  - `classifyAiDropItems` 专供窗口底栏与 AI 面板拖拽/`Ctrl+V` 智能分流：≤8 MB 图片转图片附件、已知本地磁盘路径转 `@` 文件引用、其余 ≤8 MB 浏览器流文件转文本/二进制文件附件。

---

## 3. 文件操作、异步进度、批量改名、属性 Pro 与导航历史

| 模块 | 主要导出与核心行为 |
| :--- | :--- |
| `files/mutations.js` | `createMutations(deps)` 驱动内联重命名（`begin/cancel/commitRename`）、移入回收站、回收站批量还原与永久清理。移动/改名前通过注入的 `beforePathsMove` 执行工作区忙态阻断预检；操作成功后触发 `onPathsMoved` / `onPathsRemoved` 同步修剪全窗口与标签页的历史栈，并按返回 `moved` 映射驱动工作区同步迁移或会话恢复。 |
| `files/clipboard.js` | `createClipboard(deps)` 管理 `copy`/`cut` 记忆体及 `pasteInto`/`runPaste`/`resolveConflict`/`dropPathsOn`。对移动前触发 `beforePathsMove` 校验，检测目标同名碰撞时唤起 `conflict` 对话框（保留两者/覆盖/跳过/取消），全胜移动时清空剪贴板，部分失败则在 `reportFailures` 中汇总报错。 |
| `files/file-op-runner.js` | `createFileOpRunner` 统筹长时异步文件系统任务（`fileOpStart` / `fileOpStatus` / `fileOpCancel`）并接入统一通知协调层：常规显示防闪延时 `DEFAULT_SHOW_DELAY_MS = 120ms`（20 项以上大批量缩至 `60ms`），前几帧状态轮询采用 `25ms → 60ms → 120ms` 自适应步进；Windows 同盘或同 UNC 移动跳过全量预扫描。 |
| `files/batch-rename.js` & `batch-rename-modal.js` | **三模式批量重命名**（`F2` 多选 ≥2 项或右键触发）：支持「替换文本」、「添加文本（前缀/后缀）」、「格式化（序列计数与自定义模板）」，内建扩展名保护开关与 `ILLEGAL_FILENAME_RE` 非法字符及目标重名检查；确认提交给 Host `fileOpStart({ kind: 'batchRename' })` 做两阶段改名（安全支持环形互换），单步 `Ctrl+Z` 整体撤销。 |
| `files/properties-dialog.js` | `createPropertiesDialog`（经 `app.js` 注入 `ui/dialogs.js` 维持 Layer 1→2 边界），展示单文件、文件夹或多选混合属性（「显示简介 Pro」`Alt+Enter`）：实时查看类型/创建时间/修改时间/位置与一键复制路径，后台启动 `folderStatsStart` 递归统计累计字节与子项总数，关闭对话框自动发起 `folderStatsCancel`。 |
| `src/nav-history.js` | 纯前/后退历史算法：`pushHistory`、`stepIndex`、`canStep`、`isMissingPathError`、`pruneHistory`、`remapHistory`、`stepHistoryWithSkip`。文件移动后自动随 `remapHistory` 改写历史栈；条目被删除后 `stepHistoryWithSkip` 顺滑跳过报错路径而不卡在死链接上。 |

---

## 4. 三态文件视图、内部多标签与 Finder 导航体系

### 4.1 内部多标签与全向跨窗合并（`files/tabs-state.js`）

- 导出纯状态转换函数：`createFileTab`、`ensureWindowTabs`、`syncActiveTabFromWindow`、`projectActiveTabToWindow`、`openFileTab`、`switchFileTab`、`closeFileTab`、`reorderFileTabs`、`moveFileTabBetweenWindows`、`mergeAllTabsBetweenWindows`、`tearOffFileTab`、`sanitizePersistedTabs`（单标签历史最多保留 `MAX_TAB_HISTORY = 200` 条）；
- **零侵入镜像规则**：窗口仅剩 1 个标签时 `.fm-file-tabs` 标签栏高度自动收起为 `0px`；窗口顶层字段（`path`、`entries`、`viewMode`、`sortKey`、`selection`、`expandedDirs`、`columnTrail`、`previewPath`、`scrollTop` 等）始终映射当前 `activeTabId`；标签页拖出与右键菜单「在新窗口打开」共同复用 `tearOffFileTab`（同步关闭原窗口中的旧标签页、完整保留浏览历史/视图/排序/选中/列宽与侧栏状态，未传入拖拽坐标时相对原窗口向右下错位 `+28px, +28px` 弹出），同时支持页内重排、基于 `isPointerInTabMergeZone` 的全向跨窗并入（`1→1 / 1→N / N→1 / N→N`）以及拖动文件在非活动标签上悬停 **500ms** 自动切换。

### 4.2 Grid / List Tree / Miller Column 视图与虚拟滚动

| 视图与模块 | 核心特性、常量与算法 |
| :--- | :--- |
| **Compact Grid & 键盘/过滤** (`files/keyboard-nav.js` & `core/appearance-state.js`) | `keyboard-nav.js` 定义经典紧凑网格参考常数值（`64×76px`，水平间隙 `2px`，垂直 `5px`，`computeGridColumns`）并与桌面/窗口 4 档可调网格缩放变量（`--fm-cell-w`/`--fm-cell-h`/`--fm-ico-box`）协同驱动居中自适应排布；内置 `isHiddenDotfile`（点文件切换）、`matchesSearchTypeFilter`（`'all' \| 'doc' \| 'code' \| 'img'`）、`filterWindowEntries`、`resolveArrowNavigation` 方向键计算与 `findTypeaheadMatch`（950ms 连续键入首字母跳转）。 |
| **大目录虚拟窗口** (`files/virtual-window.js`) | 常数：`VIRTUAL_THRESHOLD = 120`、`VIRTUAL_LIST_ROW_H = 30`、`VIRTUAL_GRID_ROW_STEP = 81`。条目总数 `> 120` 时开启 `computeVirtualSlice`（List 默认前后缓冲 `overscan = 8` 行，Grid `overscan = 3` 行）与 `scrollTopForIndex` 滚入计算，百万级项目下保持瞬时渲染。 |
| **List 列表列模型与行内 `▸` 展开树** (`files/list-columns.js`, `list-view.js`, `list-tree.js`) | 四列结构：`name` (260/min 120)、`mtime` (132/min 80)、`size` (84/min 60)、`type` (110/min 70)，加上 `FILE_LIST_ICON_WIDTH = 24`、`FILE_LIST_GAP = 6`，单列上限 `FILE_LIST_MAX_WIDTH = 600`；表头拖动通过 `ui/column-resize.js` 更新 `win.listWidths`（独立于 `panelState`）；`list-tree.js` 导出 `isPathExpanded`、`toggleExpandedPath`、`flattenListTree`（在虚拟列表下无损展平嵌套已展开子文件夹并维持逐层独立排序）与 `stepListTreeKey`（`→` 展开/`←` 收起或回跳父节点）。拖动与投放只认定名称列整体 `.fm-list-name`，在元数据列按下可直接启动框选。 |
| **Miller 分栏视图** (`files/column-state.js`, `column-view.js`) | 常数：`DEFAULT_COLUMN_WIDTH = 200`、`MIN_COLUMN_WIDTH = 140`、`MAX_COLUMN_WIDTH = 380`。`column-state.js` 基于 `buildColumnChain` 生成分栏序列（不设多余尾端假预览栏，聚焦后共用窗口右预览面板）、`autoFitColumnWidth` 双击分隔线按中英文字符测宽自适应、以及 `stepColumnSelection` 跨列 `↑↓←→` 导航。`column-view.js` 嵌套独立 `.fm-col-scroll` 避免横向滚动吞并，接入 `elastic-scroll.js` 弹性滚动与 **750ms 悬停弹簧展开文件夹**。 |

### 4.3 智能面包屑、侧栏偏好与图标渲染管线

- **`files/breadcrumbs.js` & `sidebar-prefs.js`**：
  - `splitPathBreadcrumbs`、`formatDriveDisplay` 与 `buildSidebarSections` 构建 Windows 盘符、UNC 路径与常用系统目录区；`compressBreadcrumbSegments` 在工具栏狭小空间自动将中间目录路径折叠为可点击切换且**支持拖放文件悬停 750ms 触发跳转**的 `...` 下拉胶囊；`formatBreadcrumbStatusMeta` 合并显示选中计数与可用空间（窄窗 `...` 触发时自动精简为短文案并把全文装入 tooltip）；
  - `sidebar-prefs.js`（持久化于 `dsh-fm-sidebar-prefs-v1`）支持侧栏分组折叠（`toggleSidebarCollapsed`）与星标收藏（`toggleSidebarStar`，分组折叠后星标项依然顶格可见）。
- **`files/file-info.js`**：导出 `SORT_OPTIONS`、`fileTypeLabel`、`formatDate`、`formatSize`、`sortEntries`（默认目录置顶 `dirsFirst = true`）、`splitFileNameForDisplay` 与 `propertiesFields`。
- **`files/icons.js`**：`createIconPipeline` 实现受 `info.thumbs` / `info.shellIcons`（`pinocchio-thumbs` 组件）控制的三通道图标管线——`16ms` 合并系统图标请求至 `iconBatch`、图片缩略图走最大 2 并发 `thumbSmall` 队列、目录加载自动预热最多 40 个 `.exe` 图标及首次启动按 35 个常用扩展名预填充扩展名缓存（上限 120 项存入历史兼容 `localStorage` 键，页面缓存路径上限 80 项）。
- **`files/glyphs.js`、`workspace-folders.js`、`entry-item.js`**：`glyphFor` 提供全系列扩展名兜底字符；`workspace-folders.js` 按精确规范路径（`workspacePathKey`）为**准确匹配的工作区根目录**标蓝绘制专属蓝色文件夹 SVG（`data-fm-workspace-root`）；`entry-item.js` 经 `toaster/folder-badges.js` 的 `renderWatchedFolderGlyph` 叠加面包机监听状态角标。
- **`files/menus.js`**：使用 `ui/context-menu.js` 的 `createContextMenuRegistry` 注册桌面、文件窗口、工作区预览及棱镜画布右键菜单：完整覆盖打开、问 AI/预览（`panel-defs.js`）、`Ctrl+D` 创建副本、所选项目新建文件夹（`groupIntoFolder`）、三模式批量改名、ZIP 压缩/提取解压、棱镜多透镜快捷子菜单、`workspaceCreate`/`workspaceDelete`/`rename`（精确工作区根目录追加删除入口）及桌面壁纸切换。
