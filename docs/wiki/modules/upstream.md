# 溯流 · 证据墙（Upstream · 主线 B1）

## 1. 设计目的

面向代码、Diff、Markdown、长纯文本（如长篇小说/笔记）、AI 回复与棱镜简报的**只读逻辑溯源图谱引擎**：读者在任意可读表面划选片段（或在预览顶栏直接发起整文件/模糊追问），零确认弹出非模态证据墙浮窗，由隐藏的严格只读 Agent 主动跨文件检索一手源码或前文，把理解当前选区所必需的 **2–5 个紧邻上游前置节点**以左→右 DAG 证据墙清晰显形，并支持继续向上下钻、顺流汇合重串原点、按需开启红线严谨审计与一键直达原文。

核心硬性原则：

- **严格只读、绝不弹审批窗**：1 面证据墙对应 1 个隐藏只读 Agent 会话（真实 `cwd`），通过 `permissionPresets` 强制 fail-closed 绑定 `sandbox: 'read-only'` 预设；轮询 `sessionController.state()` 一旦检出 `pendingInput` 立即通过 `cancelSessionSafe` 熔断取消；所有隐藏会话 ID 经 `hidden-sessions.json` 与 `isHiddenSessionId` 同步过滤出侧栏会话列表、标签页、归档计数、孤儿巡查与全局审批弹窗监听；
- **零用户目录污染**：不在用户文件夹写任何隐藏文件；所有持久化数据隔离于 `%LOCALAPPDATA%\dsh-pinocchio\upstream\`（`upstream.db`、`hidden-sessions.json`、`diagnostics.jsonl`），不进入 `<cacheRoot>`，也不写入公开 `<DATA_DIR>/log.jsonl` 或 `state.panelState`；
- **确定性 SpecGuard 与双层路径校验**：所有 `local` 节点在 Host 侧经词法校验 `isPathLexicallyAllowed` + `fsp.stat` + `isRealpathAllowed` 约束（严格限定在 `{workspaceRoot, originFilePath 所在目录, extraFiles}` 内，拒绝路径越界与符号链接逃逸），校验真实文件与 1-based 行号；模型摘录 `quote` 与真实行区间失配时由 `quoteMatchesRealLines` 自动替换为真实行片；未核实节点强制降级为不可跳转概念卡；
- **可选组件开关**：通过 [cordis.patch.yml](../../../cordis.patch.yml) 的 `pinocchio-upstream`（`dsh-pinocchio/upstream`）与 Host `info.upstream` / `upstreamActive()` 统一门禁；停用时全量隐藏前端入口、跳过 WASM 加载并拒绝全部 14 个 `upstream*` RPC；
- **视口性能与无回归**：证据墙卡片禁止施加 `backdrop-filter`，浮窗磨玻璃层独立挂在 `::before` 伪元素；浮窗拖移、缩放与画布平移全程直写 DOM 样式并在松手时单次提交，统一接入 `dragShield` 与 `acquireSelectGuard`；画布滚轮缩放采用非被动原生事件与 `350ms` 防抖落盘。

---

## 2. 上下游与模块关系

| 角色 | 依赖 / 调用方 | 说明 |
| :--- | :--- | :--- |
| Host 组件声明 | [cordis.patch.yml](../../../cordis.patch.yml)（`pinocchio-upstream`）、[package.json](../../../package.json)（`./upstream` → `./lib/upstream-component.js`） | 与 Prism / Toaster / Balance 同级的可插拔组件开关；`index.js` 在启停时触发 `setUpstreamActive(true/false)` |
| Host 存储、诊断与引擎 | [lib/upstream.js](../../../lib/upstream.js)、[lib/upstream-component.js](../../../lib/upstream-component.js)、[lib/upstream-store.js](../../../lib/upstream-store.js)、[lib/upstream-diag.js](../../../lib/upstream-diag.js)、[lib/upstream-service.js](../../../lib/upstream-service.js)、[lib/session-cancel.js](../../../lib/session-cancel.js) | 纯 WASM SQLite 3 表持久化（事务写 + 原子落盘 + `close()` 竞态保护）、冷启动同步隐藏会话索引、串行化并发安全诊断环形缓存与 20 MB 软轮转、只读 Agent 溯源/下钻/顺流汇合/红线审计/SpecGuard/`cancelSessionSafe` 与原子 `resetAll()` |
| Host 基础设施集成 | [index.js](../../../index.js)、[lib/action-catalog.js](../../../lib/action-catalog.js)、[lib/preview.js](../../../lib/preview.js)（`readTextLineWindow`）、[lib/orphan-session-patrol.js](../../../lib/orphan-session-patrol.js) | 注册 14 个 `upstream*` RPC 与 `summarizeAction` 日志脱敏；`isHiddenSessionId` 隐藏溯流会话；大文件行号直达流式读窗；孤儿巡查白名单保护 |
| Client 核心与视图模块 | [src/upstream/context-capture.js](../../../src/upstream/context-capture.js)、[src/upstream/layout.js](../../../src/upstream/layout.js)、[src/upstream/camera.js](../../../src/upstream/camera.js)、[src/upstream/format.js](../../../src/upstream/format.js)、[src/upstream/client.js](../../../src/upstream/client.js)、[src/upstream/selection-bar.js](../../../src/upstream/selection-bar.js)、[src/upstream/board-canvas.js](../../../src/upstream/board-canvas.js)、[src/upstream/board-focus.js](../../../src/upstream/board-focus.js)、[src/upstream/board-float.js](../../../src/upstream/board-float.js)、[src/upstream/diag-modal.js](../../../src/upstream/diag-modal.js) | 选区锚点与 ±20 行上下文捕获、左→右防重叠分层/双翼/放射布局与同心分层贝塞尔曲线路由、防晕动曲线滑轨运镜与 `< 60%` 两阶段 LOD 语义缩放、级联上游隐藏（零孤立卡）、纯格式化与图过滤、RPC 批量坐标/增量落位协调、选区浮条、证据墙/单卡双视图浮窗与原型诊断台（浮窗与诊断台经 [src/chunks/ui-overlays.js](../../../src/chunks/ui-overlays.js) 按需懒加载） |
| Client 宿主集成 | [src/app.js](../../../src/app.js)、[src/preview/panel.js](../../../src/preview/panel.js)、[src/ui/context-menu.js](../../../src/ui/context-menu.js)、[src/ui/text-commands.js](../../../src/ui/text-commands.js)、[src/desktop/desktop.js](../../../src/desktop/desktop.js)、[src/prism/canvas.js](../../../src/prism/canvas.js)、[src/files/drag.js](../../../src/files/drag.js)、[src/ai/sessions.js](../../../src/ai/sessions.js)、[src/ui/styles-overlays.js](../../../src/ui/styles-overlays.js) | 全局划词监听与防自毁门禁、预览顶栏 `🌊` 浮窗及 Diff/代码高亮跳转、全表面右键入口、文件拖拽 `application/x-dsh-fm-paths` 投递线索源、隐藏会话与全局审批监听过滤 |

---

## 3. Host 模块

### 3.1 组件开关与 WASM SQLite 持久化：[lib/upstream-store.js](../../../lib/upstream-store.js)

- **开关门禁**：[lib/upstream.js](../../../lib/upstream.js) 暴露 `setUpstreamActive` / `upstreamActive`，由 [lib/upstream-component.js](../../../lib/upstream-component.js) 随 Cordis 生命周期激活与卸载；[index.js](../../../index.js) 在 `info` 中返回 `upstream: upstreamActive()` 与 `upstreamSessionIds`。
- **3 表结构与原子落盘**：基于 `sql.js`（纯 WASM，零 `.node` 依赖，未使用前不加载 WASM），在 `<DATA_DIR>/upstream/upstream.db`（Windows 为 `%LOCALAPPDATA%\dsh-pinocchio\upstream\upstream.db`）维护三张表，所有多语句写入均包在 `BEGIN TRANSACTION / COMMIT / ROLLBACK` 中并通过临时文件原子 `rename` 落盘，损坏文件自动备份并 fail-closed 重建空库：
  1. `upstream_boards`：墙元数据、工作区与原点位置/行号/选区/首问、顺流串联总结 `synthesis_text`、线索文件 `extra_files_json`、红线开关 `audit_enabled`、模型规格 `model_spec`、绑定会话 `agent_session_id`、视图模式（`board | focus`）与视野 `viewport_json`；
  2. `upstream_nodes`：节点内容（`kind`：`origin | local | concept | assumption | context | audit`、`brief_35`、`summary_150`）、核验后坐标与原文引用（`source_path`、`source_line_start/end`、`source_quote`、`source_verified`）、深度 `depth`、`understood`、`expanded` 及手工拖拽坐标 `pos_x/pos_y/pos_manual`；
  3. `upstream_edges`：4 类语义连线（`define | prove | context | conflict`）与 `is_audit` 标记。
- **冷启动同步隐藏会话索引**：维护旁路文件 `<DATA_DIR>/upstream/hidden-sessions.json`，使得 WASM SQLite 尚未初始化前 `isHiddenSessionId` 与 `getHiddenSessionIds()` 即可同步过滤所有列表、标签、统计与巡查逻辑；`close()` 等待在途 `ensureReady()` 与 `writeChain` 完成后再释放句柄。

### 3.2 隔离诊断日志：[lib/upstream-diag.js](../../../lib/upstream-diag.js)

- 严格独立于公开 `<DATA_DIR>/log.jsonl`，写入 `<DATA_DIR>/upstream/diagnostics.jsonl`；文件超过 `DEFAULT_MAX_FILE_BYTES = 20 MB` 时软轮转至 `diagnostics.1.jsonl`；
- 内存环形缓存保留最新 `DEFAULT_MAX_MEMORY_RUNS = 50` 次运行（冷启动懒水合尾部记录），全部水合、追加、读取与 `clearAll()` 经 `runSerialized` 串行执行；
- 完整记录发送 Prompt（`buildSystemInstruction`）、工具调用链路、事件流、模型原始输出、SpecGuard 坐标核验详情（含 `quoteReplaced` / `downgradeReason`）、真实 Token usage（缺失字段严格保留 `null`）与分阶段耗时。

### 3.3 只读溯源引擎与 SpecGuard：[lib/upstream-service.js](../../../lib/upstream-service.js)

| 常量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `DEFAULT_AGENT_TIMEOUT_MS` | `180000` (3 min) | 单轮只读 Agent 侦察超时上限 |
| `DEFAULT_AGENT_POLL_MS` | `220` ms | 会话状态与 `pendingInput` 熔断轮询间隔 |
| `DEFAULT_IDLE_START_MAX_TICKS` | `16` | 会话启动等待上限 tick 数 |
| `MAX_NODES_PER_TURN` | `5` | 单轮最多保留的紧邻上游节点数 |
| `MAX_SELECTION_CHARS` | `6000` | 原点选区注入上限 |
| `MAX_EXTRA_FILE_INLINE_BYTES` | `64 KB` | 跨工作区线索文件只读内联上限（超限截断、二进制或不可读跳过） |
| `MAX_GROUND_FILE_BYTES` | `16 MB` | SpecGuard 坐标核验单文件大小上限 |

- **只读预设与安全取消**：`resolveReadonlyPreset` / `applyReadonlyPermissionPreset` 强制绑定 `sandbox === 'read-only'` 预设（若宿主注入 `permissionPresets` 却缺少只读预设或创建/设置异常，立即 fail-closed 中止并清理新建会话）；`cancelSessionSafe`（[lib/session-cancel.js](../../../lib/session-cancel.js)）兼容同步返回 `undefined` 的宿主 `controller.cancel`，避免链式 `.catch` 异常。
- **反幻觉 SpecGuard（`validateAndGroundTraceOutput` / `resolveAndVerifySourceRef`）**：
  - 所有 `local` 节点首先经 `isPathLexicallyAllowed` 验证候选路径位于允许范围，再以 `fsp.stat` + `isRealpathAllowed` 阻断符号链接逃逸（越界记 `path-outside-scope`）；
  - 校验 1-based 行号与 `quoteMatchesRealLines`，若模型摘录与真实行区间不符则置 `detail.quoteReplaced = true` 并覆盖为真实行片；未能核实的节点一律降级，不赋予「↗ 直达原文」跳转权限；
  - `originSummary` 在校验层留 180 字软缓冲、`brief35` 裁剪 40 字。
- **并发清零代数 `resetEpoch` 与生命周期**：`startBoard` / `expandNode` / `synthesizeBoard` / `auditBoard` 全流程携带并比对 `resetEpoch`，中途遇 `resetAll()` 立即中止落盘、放弃写诊断并清理新建会话；`resetAll()` 原子递增 `resetEpoch` → 取消所有在途任务 → 销毁并清理全部活跃/历史隐藏会话 → 清空 SQLite 3 表与 `hidden-sessions.json` → 清空 `diagnostics*.jsonl` 与内存环。

---

## 4. 14 个 Host RPC（[lib/action-catalog.js](../../../lib/action-catalog.js) & [index.js](../../../index.js)）

全宿主 **183** 个注册动作中 Upstream 注册 **14** 个 RPC（`!upstreamActive()` 时统一返回 `{ ok: false, disabled: true }`）：

1. `upstreamBoardList`：按 `originFilePath` 同文件优先列出历史证据墙；
2. `upstreamBoardGet`：零毫秒纯 SQLite 读取完整证据墙（不启动 Agent）；
3. `upstreamBoardStart`：创建隐藏只读会话并执行第 1 跳侦察，持久化建墙；
4. `upstreamBoardExpand`：热复用原会话（若已失效则通过 `buildCompactBoardSeed` 摘要重建会话）围绕目标节点向上下钻；
5. `upstreamBoardSynthesize`：将已探索/`✓ 我懂了`支流代回原点生成 ≤ 200 字顺流汇合串联总结；
6. `upstreamBoardAudit`：对整面证据墙执行一次红线严谨审计（输出 `kind="audit"` + `conflict` 红虚线）；
7. `upstreamBoardUpdate`：更新标题、红线开关、模型规格、线索文件、视图模式/视野坐标、节点位移/理解标记/自动整理或删除节点；
8. `upstreamBoardStatus`：查询在途侦察的单行实时工具阶段文案与耗时；
9. `upstreamBoardCancel`：中止当前在途只读溯源；
10. `upstreamBoardClose`：关闭浮窗并归档关联隐藏会话；
11. `upstreamBoardDelete`：删除单面证据墙并清理关联隐藏会话；
12. `upstreamDiagGet`：读取诊断台最近运行记录（支持按 `boardId` 过滤）；
13. `upstreamDiagProbe`：0-Token 运行环境探针（组件开关、`sessionController` 方法集、只读预设、SQLite/日志体量、孤儿巡查白名单与 `cwd` 可读性）；
14. `upstreamResetAll`：原子一键清零（中止在途运行、清理隐藏会话、清空 SQLite 与诊断日志）。

[index.js](../../../index.js) 中的 `summarizeAction` 对全部 `upstream*` 动作做日志摘要脱敏，不将选区原文、追问内容或 Prompt 写入公开 `log.jsonl`。

---

## 5. Client 模块

- **[src/upstream/context-capture.js](../../../src/upstream/context-capture.js)**：覆盖代码、纯文本（含大文件 `lineOffset` 窗口）、Diff（读取 `.fm-diff-card` / `.fm-diff-line[data-line]`）、Markdown、AI 回复、棱镜简报与证据墙本身（selector: `UPSTREAM_SURFACE_SELECTOR`），屏蔽可编辑控件并提取 ±20 行上下文（`DEFAULT_CONTEXT_RADIUS = 20`，`MAX_CAPTURED_SELECTION_CHARS = 6000`）。
- **[src/upstream/layout.js](../../../src/upstream/layout.js)**：默认**左→右防重叠分层列布局**（`computeBoardLayout`，`mode: 'layered'`，原点锚定 `x = 0`，外层列按 DFS 顺序自外向内对齐且一级列柔性收敛至原点中线，另含 `wings` 左右双翼与 `radial` 互不相交扇区中心放射）；提供 `placeNewNodesIncrementally` 冻结旧卡仅向外增量放置新溯流卡、`computeBezierEdges` 计算从上游中点出发、在目标边按来源坐标均匀分散落点并用**同心分层控制柄**杜绝同侧曲线合并重叠的平滑贝塞尔曲线及防重叠胶囊标签、以及 `resolveEvidenceWallVisibility` 统一裁决红线开关、`collapsedBranch` 支流折叠、**基于原点可达性的级联上游隐藏**（隐藏任意节点时同步收起其独占上游子树、杜绝孤立卡）与单击下游主卡整支临时揭示（Peek Reveal）。
- **[src/upstream/camera.js](../../../src/upstream/camera.js)**：纯运镜与偏好层（零模块可变状态），包含光标锚定连续缩放（`0.28x–2.0x`）、世界锁定同步点阵（`< 14px` 自动倍频防摩尔纹）、两阶段语义缩放 LOD 滞回（`< 0.60` 进入大标题态、`>= 0.66` 回到详览态，同步放大标题、Emoji 与类型徽章）、防晕动世界坐标滑轨插值、点击卡片下游聚簇聚焦（叶子卡复用父聚簇防乱甩、舒适缩放 `[0.76x, 1.02x]` + 离群节点渐进剔除 + 视口死区）、点击曲线/胶囊沿贝塞尔轨道跳转对端与 `localStorage` 客户端偏好存储（`dsh.upstream.prefs.v1.<boardId>`）。
- **[src/upstream/format.js](../../../src/upstream/format.js)**：共享坐标徽章 `formatSourceCoord`、`formatBytesShort` 与红线开/关图过滤 `filterVisibleBoardGraph`。
- **[src/upstream/client.js](../../../src/upstream/client.js)**：管理浮窗实例数组 `state.upstreamFloats`（默认 `780×540`、`z-index` `9650..9659`，独立于 `state.panelState`）、`450ms` 进度轮询（`DEFAULT_POLL_MS = 450`）、`moveNodes` 批量坐标同步（复用 Host `op: 'updatePositions'`）、`toggleCollapseBranch` 支流折叠持久化（`op: 'updateNode'`）、`startBoard`/`expandNode`/`auditBoard` 增量落位与 `lastExpandMeta` 运镜信号、打开历史全自动旧墙时的一次性左→右分层迁移（保留 `posManual: true` 手摆墙），以及 `resetAll()` 同步清空客户端偏好。
- **[src/upstream/selection-bar.js](../../../src/upstream/selection-bar.js)**：随首屏加载的极简划词条 `[ 🌊 溯流 ] [ 💬 带问题… ]`，拦截 `pointerdown`/`mouseup`/`click` 冒泡并配合 [src/app.js](../../../src/app.js) 排除 `.fm-upstream-sel-bar`，避免点击自毁。
- **懒加载浮窗与诊断台（[src/chunks/ui-overlays.js](../../../src/chunks/ui-overlays.js)）**：
  - [src/upstream/board-float.js](../../../src/upstream/board-float.js)：macOS 风格非模态浮窗壳，集成标题重命名、双视图 `[ 🕸️ 证据墙 | 📄 单卡 ]`、红线开关、模型/思考强度选择、历史列表、拖拽投递线索文件（解析 `application/x-dsh-fm-paths` / `dataTransfer.files` / 绝对路径文本）与底部串联栏；
  - [src/upstream/board-canvas.js](../../../src/upstream/board-canvas.js)：经典卡片审美（左侧语义色带、无顶部圆点、原生 Emoji + 右上角语义徽章 + 已懂绿圈 `✓`、所有非原点上游卡统一 `290px` 宽、原点卡 `364px` 含内嵌选区原文框与完整摘要、底栏无冗余勾选前缀的核验坐标或无文件类型副标保持等高）、无重叠平滑贝塞尔曲线（按 `boardId` 隔离 SVG `<marker>` ID + 切线箭头 + 蓝框胶囊标签 + 沿曲线行进光珠锚点）、`overflow: clip` 防点击偏移、`ResizeObserver` 锁定 `--card-h` 的 `< 60%` 大标题态（同步居中放大 Emoji + 类型徽章 + 标题）、单卡/`Shift` 或「拖支流」子树/框选批量拖拽与 `6px` 磁吸辅助线（`Alt` 暂关）、底部 HUD（抓手/框选/缩放/适配/原点/已知切换/版式整理与 6.5s 一键撤销）、右下角可拖拽迷你地图及右侧 280px 详情抽屉（含级联隐藏支流计数、隐藏列表与一键恢复常驻）；
  - [src/upstream/board-focus.js](../../../src/upstream/board-focus.js)：单卡大字精读视图 + 顶部路径面包屑 + 上游胶囊与「✓ 我懂了」标记；
  - [src/upstream/diag-modal.js](../../../src/upstream/diag-modal.js)：`z-index: 9710` 诊断弹窗，含 0-Token 环境探针、4 标签明细审阅、一键复制诊断 JSON、打开日志目录与带二次确认的红色一键清零。

---

## 6. 关键不变量与回退

1. **只读熔断与会话隐身不变量**：任何 `pendingInput` 出现必须由服务端立即 `cancelSessionSafe` 中止并拒绝暴露到用户交互队列；全部溯流会话同时纳入 `hidden-sessions.json` 与 `isHiddenSessionId`，不得混入 AI 标签栏、侧栏工作区或孤儿巡查清理目标；
2. **严禁卡片层磨玻璃（[src/ui/styles-overlays.js](../../../src/ui/styles-overlays.js)）**：`.fm-upstream-card` 不使用 `backdrop-filter`，`.fm-upstream-float` 在玻璃态仅于 `::before` 伪元素声明模糊层，确保卡片拖拽与滚轮缩放流畅无残影；
3. **停用平滑退化**：当 [cordis.patch.yml](../../../cordis.patch.yml) 中 `pinocchio-upstream` 禁用时，Host 不加载 `sql.js`、不写入 `upstream.db`，`info.upstream = false`，前端跳过选区监听与入口渲染，全部 14 个 RPC 返回 `{ ok: false, disabled: true }`。
