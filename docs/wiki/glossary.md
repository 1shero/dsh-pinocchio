# 术语表

> 本文档定义**匹诺曹桌面（DSH Pinocchio）** 在代码与文档中统一使用的界面层级、状态结构与扩展领域专有术语。

---

## 1. 桌面外壳层级

```text
desktop 桌面容器（.fm-root，承载壁纸与四态外观主题）
├─ topbar 顶部菜单栏（.fm-topbar：32px 精简栏）
└─ desktop canvas 桌面画布（.fm-canvas，普通桌面态或全画布工作区总管）
   ├─ drive bar 盘符栏（.fm-drives：回收站与本地盘符单击入口）
   ├─ desktop grid 桌面图标网格与叠放（.fm-grid，真实 Desktop 目录 + Stacks）
   ├─ window 窗口层（WindowFrame 多窗口叠放与贴靠）
   └─ workspace dock 工作区悬浮窗（.fm-ws：自由拖动/调高，亦可停靠顶栏）
```

| 术语 | 含义与对应 DOM / 模块 |
| :--- | :--- |
| **顶部菜单栏** / `topbar` | 桌面顶部固定 32px 控制栏（`.fm-topbar`）：左侧包含品牌控制中心按钮、停靠态工作区入口与最小化窗口胶囊（`inlineMinimized`）；右侧集成面包机胶囊（`pinocchio-toaster`）、余额胶囊（`pinocchio-balance`）、工作区总管开关（`pinocchio-workspace-manager`）及绑定通知中心抽屉入口的日期时钟。外壳 Chrome 统一禁选文字，仅弹窗内文本输入框保持可编辑选中。 |
| **控制中心** / `ControlCenter` | 点击顶栏最左侧品牌徽标弹出的 macOS 风格系统设置浮层（`src/desktop/control-center.js`，通过 `ui-overlays` 分块按需加载），收纳深色/浅色/跟随系统（`appearance`）、实体石墨/磨玻璃（`wmTheme`）、壁纸快速预设与入口、跨刷新窗口持久化（`persistWindows`）、本地缓存统计与清理、减弱动态效果（`reducedMotionMode`）、调试/自检开关与「退出桌面」。 |
| **通知中心** / `Notification Center` | 由右上角实时浮窗栈 `.fm-file-ops`（`src/ui/notification-center.js` + `src/ui/file-op-toast.js`）与右侧无边框滑动抽屉 `NotificationCenterDrawer`（`src/desktop/notification-center-drawer.js`，`ui-overlays` 分块）共同组成；底层通过 Host `notifications/notifications.db`（`lib/notification-store.js`）持久化提醒设置、未读 AI 回复结构化摘要与交互历史。 |
| **盘符栏** / `drive bar` | 桌面画布上方横向条带（`.fm-drives`），包含「回收站」（空/满双态切换，支持文件直接拖入回收与单击聚焦复用）及本地盘符按钮（单击新开文件夹窗口）。 |
| **桌面叠放** / `Stacks` | 当桌面启用按文件类别叠放时（`src/desktop/desktop-stacks.js`），桌面同类散落文件收拢为带堆栈图标与数量的叠放组，支持原位或 FLIP 展开浏览并受独立 4 档桌面缩放驱动。 |
| **工作区悬浮窗** / `workspace dock` | 桌面上的快捷工作区列表浮窗（`.fm-ws`，`src/desktop/workspace-panel.js`），支持拖动移动、上下边缘拉伸调高、显示/隐藏完整路径与停靠到顶部菜单栏左侧，偏好持久化于 `localStorage['fm.workspace-dock.v1']`。 |
| **壁纸面板** / `wallpaper panel` | 从控制中心或桌面右键弹出的壁纸浮层（`.fm-wallpaper-popover`，`src/desktop/wallpaper-panel.js`），支持 3 套内置渐变、本地自定义图片导入/删除（经 `/api/pinocchio/wallpaper` 提供）及 `0%–60%` 背景暗化，配合 `wallpaper-luminance.js` 进行 Rec.709 亮度采样自适应字体阴影。 |

---

## 2. 窗口与面板固定层级

```text
workspace 工作区（由 workspaceKey 逻辑分组）
└─ window 窗口（WindowFrame）
   └─ panel 面板（ai / files / preview）
      └─ unit 单元（会话单元 / 文件单元 / 预览单元）
         └─ row 会话行（仅 AI transcript）
            └─ block 内容块
```

| 术语 | 含义 |
| :--- | :--- |
| **`workspace`** / 工作区 | 规范化路径键（`workspaceKey`）对应的逻辑分组，不是独立实体容器；窗口导航进入某已注册工作区子目录时共用同一个 `workspaceKey`。 |
| **`window`** / 窗口 | 桌面画布中的一个可移动/缩放/最小化/贴靠容器（`state.windows[]` 与 `.fm-win`），包含 macOS 三色红绿灯标题栏、可选多标签栏/AI 标签栏、最多三栏面板与底栏。 |
| **`panel`** / 面板 | 窗口内的三类区域之一：`ai`、`files`、`preview`；每个面板具备独立的 `hidden`、`width`、`lastWidth`、`preferredWidth`、`minWidth` 与 `units[]`。 |
| **`unit`** / 单元 | 面板内部的一个内容单元：`ai` 面板支持同一窗口并发多个会话单元（带 5px 单元分隔线），`files` 与 `preview` 各自恒定只含 1 个单元。 |
| **`row`** / 会话行 | AI 对话流中的一条消息行：`user` / `assistant` / `tool` / `notice`，经 `src/ai/rows.js` 派生后还包含过程折叠组（`process` / `tool-group` / `turn-process`）。 |
| **`block`** / 内容块 | 一条 `row` 内部的原子内容单元：`text`、`reasoning`、`tool-call`、`tool-result` 等结构化块。 |
| **`tab`** / 标签 | 存在两种明确区分的标签：AI 面板顶部的**会话标签**（`src/ai/session-tabs.js`）与文件面板顶部的**内部文件标签**（`.fm-file-tabs`，`src/files/tabs-state.js`，单标签自动隐藏）。 |
| **`layout`** / 布局 | `panel-runtime.layoutOf(winId)` 输出的只读快照，包含当前可见面板排列 `order`、实际像素宽 `widths`、各面板下限 `mins`、`aiUnits`、`overflow` 等，视图组件渲染完全受其驱动。 |

---

## 3. Canonical 状态树（`state.panelState`）

`state.panelState` 是窗口面板结构与工作区活跃会话的唯一运行时真源，由 `src/windows/panel-state.js` 定义形态并由 `src/windows/panel-runtime.js` 独家写入：

```text
state.panelState = {
  version,                                       // PANEL_STATE_VERSION = 2
  windows: {
    [windowId]: {
      id, kind, workspaceKey, workspacePath,
      activeAiSessionId,                         // 本窗口当前高亮且绑定底栏输入的会话 ID
      panelOrder,                                // 默认 ['ai', 'files', 'preview']
      baseWidth,                                 // 用户手动缩放确定后的窗口基准宽
      geometry: { x, y, w, h },                  // 由 reconcile 从窗口记录同步
      panels: {
        ai:      { id, hidden, width, lastWidth, preferredWidth, minWidth, units: [aiUnit…] },
        files:   { id, hidden, width, lastWidth, preferredWidth, minWidth, units: [fileUnit] },
        preview: { id, hidden, width, lastWidth, preferredWidth, minWidth, units: [previewUnit] },
      },
    },
  },
  active:  { [workspaceKey]: sessionId },        // 工作区级活跃会话映射
  queues:  { [workspaceKey]: { inFlight, pending } }, // 工作区级单在途 FIFO 发送队列镜像
}
```

- 每个 `aiUnit` 自带 `kind: 'ai'`、`id`、`sessionId`、`title`、`hostWindowId`、`width`/`widthShare`/`lastWidth`/`minWidth`/`hidden` 以及单位内的会话视图状态 `ai`（会话流、pending、模型/权限与 `nativePending`）。
- 附件列表、引用 chips、`@`/`/` 补全菜单态与 `sendMode` 归属窗口记录 `win.composer`；`windows/window-ai.js` 的 `aiOfWindow()` 只读组合目标 `aiUnit` 与 `composer`。
- `state.windows[]` 中每扇窗口维护独立的文件选区 `selection`/`anchor`、文件多标签页 `tabs`/`activeTabId`、List 列宽 `listWidths`、`viewMode`（`grid | list | column`）与折叠/分栏路径（`expandedDirs` / `columnTrail` / `columnWidths`），以及互不影响滚动条与 DOM 稳定性的紧凑排名字段 `zOrder`；桌面网格独立维护 `state.desktopSelection`/`desktopAnchor`，`state.selection`/`anchor` 实时镜像当前焦点表面。
- 所有新代码统一使用 `panelState`、`panelOrder`、`PANEL_IDS`、`PANEL_DEFS`、`panels.{ai,files,preview}` 与 `units`，避免旧称 `pane` / `column` 混淆面板布局模型与 Finder 的 `column`（Miller 分栏）文件视图。

---

## 4. 扩展与持久域专用术语

### 面包机（Toaster v5）持久化模型

| 术语 | 含义 |
| :--- | :--- |
| **面包机设定文件** / `toaster definition` | 单个面包机的声明式业务定义（`<DATA_DIR>/toaster/toasters/<cardDir>/toaster.json`），仅存身份、双引擎（Agent / `ctx.llm.stream`）、提示词、自定义脚本运行入口（`node`/`python`/`pwsh`）、过滤与输出模板及监听路由 `watchRoutes[]`，与界面摆放及易变状态隔离。 |
| **面包机运行时状态** / `toaster runtime state` | `<DATA_DIR>/toaster/runtime-state.json`：记录监听目录基线、扫描/触发时间戳、熔断标记（5 跳防环）、定时任务进度及顶栏关闭状态。 |
| **面板布局状态** / `toaster placement` | `<DATA_DIR>/toaster/placements.json`：保存右侧栏宽度/分栏比例与每张卡片的排序、常驻侧栏、固定顶栏及归档开关；搭配 `dock.json` 存储纯路径快捷停放区（置顶 Pin + 最近 7 项历史）。 |
| **托管产出目录** / `managed output dir` | 位于 `<DATA_DIR>/internal-workspace/toaster/` 下的隔离输出与隔离运行目录（`runs/<jobId>/`），与 `toasters/<cardDir>/` 设定文件目录物理隔离，清理任务产物不会误删用户设定或自定义代码。 |

### AI 阶段章节与轮次（Wave 1.5 v2）

| 术语 | 含义 |
| :--- | :--- |
| **规范轮次** / `canonical turn` | `lib/ai-phase-service.js` 与 `src/ai/turn-summary-client.js` 共用的底层 1..N 稠密事件分段索引，严格按事件 `seq` 升序切分并锚定区间 `[startSeq, endSeq]`（`endSeq < next.startSeq`），不受压缩事件、多次中途插话或子智能体回报导致宿主 `data.turn` 偏移的影响。 |
| **展示主轮次与辅助胶囊** / `display turn` | 时间线与搜索 UI 展示用语义标注：由人工发起的新宿主回合顺序编号 `#1..#N`；同回合内的中途人工补充标注中性胶囊「插话」，子智能体回报标注「子智能体」，后台唤醒标注「后台任务」。 |
| **阶段章节** / `phase chapter` | 在 `turn-summaries.db` 表 `session_phases` 中按 `[start_seq, end_seq]` 持久化的闭合阶段段落，携带 `phase_type`、`title_18`、`status`、`one_line_36`、`recap_200`、累计 Diff 统计及结构化分块依据 `rationale_json`；UI 上表现为瀑布流 3px 左右交替色条与吸顶章头，以及时间线可展开节点。 |
| **开放末尾** / `open tail` | 最后一道已闭合章节之后、尚未触发话题切换或人工切分的活跃对话尾部区间；系统不在最后一轮后强制切割，瀑布流保持原生消息流，时间线则将其收纳于「进行中」动态分支下。 |
| **Phase Schema v2** | `session_phases.schema_version = 2` 版本契约；Host 读取时过滤 `schema_version < 2` 的早期记录并返回 `staleLegacyCount`，引导用户在时间线视图重新整理。 |
