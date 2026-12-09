# windows/ 与窗口几何

> [src/windows/](../../../src/windows/)（共 **14** 个模块）与根级纯模块 [src/window-geometry.js](../../../src/window-geometry.js) 共同负责多窗口生命周期、`state.panelState` 真源管理、统一宽度求解与响应式窗口外壳。

---

## 1. 设计目标与上下游关系

- **设计目标**：使窗口的拖动、缩放、贴靠、面板布局算法与子区域（`ai` / `files` / `preview` / `trash`）完全解耦，保证多标签切换与窗口调焦切换时 DOM 稳定、滚动条不丢失且渲染不撕裂；
- **上下游关系**：`app.js` 装配 `dragShield`、`panelRuntime`、`panelActions`、`split`、`windowDrag`、`viewState` 与 `frame`；`desktop/desktop.js` 渲染 `WindowFrame`；`windows` 作为“壳层容器”不自行发送网络 RPC，通过注入函数驱动 `ai`、`files`、`preview` 与 `ui` 模块。

---

## 2. 面板布局纯模型与状态真源

### 2.1 `windows/panel-layout.js`（统一几何与宽度求解器）

Layer 2 纯几何算术引擎（只从 `core/settings-schema.js` 读取 `AI_MAX_CONCURRENT_UNITS`，无 DOM / 无可变状态）：

| 常量 / 导出函数 | 数值与算法逻辑 |
| :--- | :--- |
| 基础几何常量 | `PANEL_IDS = ['ai', 'files', 'preview']`、`UNIT_SPLITTER = 5`、`PANEL_SPLITTER = 4`、`WINDOW_MIN = { w: 360, h: 220 }`、`DEFAULT_WINDOW_SIZE = { w: 760, h: 500 }` |
| 单元硬下限 `UNIT_MIN_WIDTH` | `ai: 320px`、`files: 280px`、`preview: 260px`（无论缩放或扩缩面板，绝不允许压破最小宽） |
| 舒适目标宽 `PANEL_COMFORT_WIDTH` | `ai: 420px`、`files: 420px`（按网格每行 4 列 + 滚动条裕量测算）、`preview: 610px`（按 PEP 8 79 个等宽半角字符 + 内边距测算） |
| `distributeProportionally` / `computePanelRatioWidths` / `solvePanelWidths` | 基于注水算法与各自 `minWidth` 分配可见面板实时渲染像素宽度，返回 `{ widths, overflow }`。 |
| `solveEdgeResize(visibleIds, widths, mins, delta, edge)` | **拖左右边框 `w` / `e` 渐进级联分配**：优先压缩/扩张紧贴被拖边缘的那一栏；抵达到底最小宽后再顺次向内级联相邻可见面板，直至到达 `windowMinWidth`。 |
| `solveCornerResize(visibleIds, widths, mins, nextContentWidth)` | **拖底角 `sw` / `se` 等比同步缩放**：所有当前可见面板按权重等比联动，严格保证不低于下限且**绝不改写已隐藏面板记住的 `preferredWidth`**。 |
| `planPanelToggle` & `planWindowGrowthForPanels` | **开关面板与新增 AI 单元对称扩缩规划**：展开某面板时按 `preferredWidth` 优先借用其他可见面板超出舒适宽的 slack 富余空间；仍不足则按面板归属方位（靠左向左扩、靠右向右扩、中间向双侧均分）自动撑大窗口并在画布内夹紧平移（写入 `panelShift`）；若触及最大画布边界，则退化为等比压缩各列并**完好保留其记忆宽 `preferredWidth`**。若之后收起面板且未经过人为挪窗/缩放，则完整逆向收回此前的自动扩张增量与位移。 |

### 2.2 `windows/panel-state.js` 与 `windows/panel-defs.js`

- **`windows/panel-state.js`**：复用 `panel-layout.js` 的核心常数，定义 `PANEL_STATE_VERSION = 2` 与 `ACTIVATE_AI_ON_PANEL_CLICK = true`；提供所有纯数据转换工具（`createWindowState`、`createAiUnit`、`addAiUnit`、`removeAiUnit`、`moveAiUnit`、`absorbCancelledUnit`、`canAddAiUnit`、`hidePanel`/`showPanel`、`setPanelWidth`/`setPanelWidths({ transient })`、`setWindowBaseWidth`、`setPanelOrder`、`normalizeWorkspaceKey`、`validatePanelState`）。其中 `panelAvailability(info)`、`visiblePanelOrder(windowState, available)` 与 `canHideVisiblePanel` 根据宿主组件开关（`pinocchio-ai`、`pinocchio-preview`）派生有效可显示列与禁止全部关闭校验（当关闭非 AI 最后一栏时拒绝隐藏；当关闭 AI 作为唯一可见栏时可协同关闭整个窗口）。
- **`windows/panel-defs.js`**：导出 `PANEL_DEFS` 与 `initialWindowWidth(id, defs)`（不低于 320，默认独立 AI 窗起始宽 `760`），决定标题图标（预览切换 📘/📖）并在组件启用时按 `order: 10/20` 向文件右键菜单贡献「问 AI」与「预览」。

### 2.3 `windows/panel-runtime.js` & `windows/panel-actions.js`

- **`windows/panel-runtime.js`** 是全应用写入 `state.panelState` 的**唯一 writer**：
  - 将每扇窗口按目录归入对应 `workspaceKey`，并在 `mw.activeAiSessionId` 上维护**每窗独立高亮会话与输入目标绑定**（同目录可多窗并行观测不同会话）；
  - 目录切换规则：向下进入已注册工作区根的子目录时保持同工作区上下文和面板布局（已注册根会将旧未发对话单元原位转为可重绑 draft）；**未注册目录或盘符根向下导航则向前推进 `mw.workspacePath` 不死锁父级**，仅当向上越出当前工作区根分支时重置面板状态；
  - `layoutOf(winId)` 是视图渲染读取像素尺寸、排序与最小宽的唯一只读数据源，`panel-dom.js` 的 `paintFixedWidth` 与 `fitUnitWidths` 仅在拖拽动画瞬态写入内联 DOM 宽度，松手立交回 `panelState` 覆盖接管。
- **`windows/panel-actions.js`** 提供高级事务操作：`togglePanel`、`addConcurrentUnit`、`cancelUnit`、`popOutUnit`（把多单元面板中任意一列拆出为同目录独立 AI 窗口，继承源窗口高度与单元真实宽，保留隐蔽但完整的 `files`/`preview` 单元）、`commitPanelSplit`、`commitUnitSplit` 与 `commitWindowResize`。`cancelUnit` 与 `popOutUnit` 共用 `shrinkHostAfterUnitRemoval`，拆除某并发单元时窗口宽度平滑回缩「被移除单元实测宽 + `UNIT_SPLITTER`（5px）」。

---

## 3. 窗口层叠、贴靠几何、拖动与跨窗标签拖并

### 3.1 `windows/window-stack.js` 与 `src/window-geometry.js`

- **`window-stack.js`**：`computeWindowZIndices` 将窗口集合按 `(zOrder, arrayIndex)` 映射为紧凑连续的 CSS `z-index`（`1..N`），切换前置焦点只更新 `zOrder` 字段而**永远不打乱 `state.windows` 数组下标**——从而确保 `.fm-win` DOM 节点不卸载重建、内嵌 PDF、虚拟列表与 AI 流滚动位置零破坏，并始终低于浮窗层级（工作区浮窗 `400`、全画布工作区总管 `500`、框选框 `600`、菜单 `9600+`）。另提供 `topStackedWindow`（含非最小化焦点回退）与 `resolveCloseWindowShortcut`。
- **`src/window-geometry.js`**：导出纯最大化边界计算 `maximizeBounds(w, h)`（四边 `INSET = 8`，下限 `320×240`）、`centeredHalfWidthBounds(w, h, minW)`（居中全高半宽窗口，用于工作区预览双击打开单列会话窗口）与 `restoreBounds`。

### 3.2 `windows/window-tiling.js`（边缘与四角贴靠 + 窄窗浮层状态机）

- **贴靠区 `TILE_ZONES = ['left', 'right', 'top', 'tl', 'tr', 'bl', 'br']`**：`detectSnapZone` 定义 L 形边缘与四角探测热区，支持悬停预览框平滑变形、贴靠态直接改拖至新区域及超过 `UNSNAP_DRAG_THRESHOLD = 8` 后从指针下方跟手复原 `win.restore`（`computeUnsnapBounds` / `computeTileBounds`）；
- **安全可拖边界 `clampWindowDragPosition`**：桌面窗口允许向**画布左、右与底边适度移出部分区域**以便让位浏览，同时强制约束：上沿 `y >= 0`（绝不滑入 32px 顶栏之下）、左右两边至少在画布内留存 `min(120px, winW)` 可抓取宽度、底边至少在画布内留存 `WINDOW_VISIBLE_TITLEBAR_H = 38` px 标题栏高度；
- **窄窗抽屉阈值 `evaluateNarrowRailTransition`**：当文件面板实际宽度跨越 `FILES_NARROW_THRESHOLD = 380` 从宽变窄时触发一次自动收起侧栏，并将侧栏切换为点击零挤占展开的浮层抽屉模式（允许用户在窄窗状态手动再度打开抽屉）。

### 3.3 `windows/window-drag.js` & `windows/split.js` & `windows/drag-shield.js`

- **`window-drag.js`**：
  - 拖动标题栏期间仅临时抬高当前帧 DOM `style.zIndex` 与 `will-change`/`transform: translate(...)` 不触发 React 重渲染；松手经 `bringToFront` + `patchWindow` 提交并清除此前的 `panelShift`；
  - 集成单标签窗口**跨窗标签拖并探测**：`isPointerInTabMergeZone` 与 `detectTabMergeTarget` 会考虑前景窗口遮挡，仅当拖拽指针悬停于目标文件夹窗口的文件标签条（含单标签展开热区）时高亮预展并松手并入目标窗口；
  - 8 向缩放手柄（`.fm-win-grip`：`n/s/w/e/nw/ne/sw/se`，其中上缘手柄在标题栏顶端留 `5px` 且左右各让开 `14px` 防止干扰角标拖动）在拖拽期间向 `dragShield` 传入对应方向缩放光标（`ns-resize`/`col-resize`/`nwse-resize`/`nesw-resize`）并直接缩放 DOM，松手通过 `panelActions.commitWindowResize` 一次性原子提交面板宽、`baseWidth` 与递增的 `sizeEpoch`（并清除 `panelShift`）。
- **`split.js`**：`startPanelSplit` 与 `startUnitSplit` 接管跨面板分隔条与 AI 多单元分隔条拖动（均传入 `shield.show('col-resize')`），按 `UNIT_MIN_WIDTH` 钳制实时 DOM，松手交 `panelActions.commitPanelSplit`/`commitUnitSplit` 提交。
- **`drag-shield.js`**：`createDragShield` 在任何拖窗口/缩放/分隔拖拽起始时向 `document.body` 挂载 `z-index: 2147483647` 透明全屏防护层（`.fm-drag-shield` 默认保持 `cursor: default` 普通桌面箭头，缩放/分隔拖动时支持传入自定义方向光标如 `'ns-resize'` / `'col-resize'`），杜绝内嵌 PDF viewer 吞噬全局指针事件。

---

## 4. 自适应窗口外壳与视图 DOM 记忆（`frame.js`、`view-state.js`、`window-ai.js`）

- **`windows/frame.js`**：导出 `approxChromeTextPx`、`shouldCollapseTitlebarAi`、`buildCompactAiMenuItems`、`computeToolbarResponsive` 与 `createWindowFrame`。
  - **标题栏响应式收缩（`shouldCollapseTitlebarAi`）**：左端渲染 macOS 红黄绿灯（`.fm-traffic-lights`），普通 AI 窗口展示模型/推理强度/权限胶囊按钮；当标题栏净宽小于阈值（受模型标签宽、`title` 目标宽、是否含推理等级与面板切换钮数量影响，基线阈值 `560px` / 无推理 `500px`）时，自动合并收纳进紧凑下拉胶囊菜单（由 `buildCompactAiMenuItems` 构造嵌套子菜单）；右端按 `panelOrder` 显示面板开关（拖拽按钮可交换左右两个面板槽位）与贴靠角标。
  - **文件工具栏两阶段折叠（`computeToolbarResponsive`）**：随着文件面板变窄先自动收起棱镜文字仅保留图标（Stage 1，`prismIconOnly`），进一步变窄则把视图模式与网格缩放钮归并收纳进悬浮弹出胶囊（Stage 2，`compactViewControls` → `.fm-view-zoom-pop`）。
  - **内部子视图与全量集成**：承载文件多标签（`.fm-file-tabs`，标签页右键菜单「在新窗口打开」`file-tab.open-new-window` 复用 `tabActions.tearOffTab(win.id, tab.id)` 在新错位窗口中打开并同步关闭旧标签，仅单标签页时自动禁用）、可折叠星标侧栏/窄窗浮层抽屉、Grid / List Tree / Miller 分栏主体（全部接通 `elastic-scroll` 弹性滚动）、压缩智能面包屑（支持 750ms 弹簧拖放导航）、`Ctrl+F` 窗口内筛选与递归搜索、三页签回收站、以及底部 `~38px` 紧凑输入栏与附件/引用条；AI 内容列走 `pinocchio.ai` 子 Slot，预览列走 `pinocchio.preview` 子 Slot。
- **`windows/view-state.js`**：`createWindowViewState` 独立存储各窗口的体容器、输入栏与 AI 流 DOM 节点、按 `windowId|path`（含分栏/虚拟列表与预览面板键）索引的滚动位置记忆 `scrollMemory`、未按 Enter 提交的目录输入框草稿 `pathDrafts` 以及按单元追踪的 AI 流贴底锁定态 `isFlowPinned`。`scrollToEnd(id, force)` 在用户未向上滚动脱离底部的前提下平滑吸收后续 800ms 内的动态变高测量，支持在全画布工作区总管 ↔ 普通桌面间往返切换后零丢失还原阅读进度与输入草稿；插件卸载时调用 `dispose()` 清空所有节点引用。
- **`windows/window-ai.js`**：导出只读聚合 selector `aiOfWindow(winOrUnit)`，实时把对应 `aiUnit` 中的对话/streaming/nativePending 与窗口的 `win.composer`（附件、引用、`@`/`/` 菜单草稿）组合为统一视图对象（旧 `win.ai` 副本已彻底淘汰）。
