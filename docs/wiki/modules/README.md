# 模块手册

## 1. 设计理念与代码规模

**匹诺曹桌面（DSH Pinocchio）** 在静态客户端代码边界遵循严格装配原则——[src/app.js](../../../src/app.js) 作为唯一依赖组装根，把业务拆分至独立工厂模块或无状态纯函数模块，核心目标有三点：

1. **低耦合边界**：文件浏览、预览、AI 会话、桌面壳、工作区总管及各可选插件扩展各自独立成域，避免改一处波及全局；
2. **故障可隔离降级**：业务入口通过 `core/errors.js` 挂载作用域前缀（如 `[files.icons.attach]`），单点异常安全回退空列表/字形而不冲击 React 主树；
3. **单一状态真源**：全应用共用唯一由 `ui/store.js` 创建的 `store`，以及唯一由 `windows/panel-runtime.js` 写入的 `state.panelState`。

当前仓库（`dsh-pinocchio` v`0.7.7`）模块分布如下：

- **Client 源码（`src/`）**：共 **264** 个 `.js` 模块（横跨 16 个目录组，全部由 `npm run check:imports` 与 `npm run check:state` 检查），打包产出首屏 `client.js`（**2068.3 KB**）及 `src/chunks/` 下 **7** 个按需懒加载分块（`shiki`、`katex`、`prism`、`toaster`、`workspace-manager`、`theme-light`、`ui-overlays`）；
- **Host 源码（`index.js` + `lib/`）**：`lib/` **84** 个文件（83 个 `.js` 与 [lib/shell-icon.ps1](../../../lib/shell-icon.ps1)），连同 `index.js` 共 **85** 个文件，支撑 [lib/action-catalog.js](../../../lib/action-catalog.js) 中的 **193** 个注册 RPC 动作；
- **测试体系（`test/`）**：`test/run.mjs` 编排 **4** 项静态架构守卫 + **136** 项快速套件（`npm test` 共 **140** 项）与全量 **175** 项矩阵（`npm run test:full`：4 守卫 + 101 legacy + 68 AI + 2 磁盘集成）。

---

## 2. 运行时数据与依赖流向

```text
                       ┌──────────────────────────────────────┐
                       │   ui/store.js（唯一全局 store）      │
                       │ windows / desktop / panelState / ... │
                       └──────────────────▲───────────────────┘
                                          │ getState() / patch()
用户交互 ──▶ React 视图组件 ──▶ 领域服务 ─┘
             (desktop / frame)  (files / ai / windows / ...)
                                          │ rpc(action, payload)
                                          ▼
                               core/bridge.js ──▶ POST /api/pinocchio/rpc
                                          │
                                Host (index.js / lib/) ──▶ lib/core.js / SQLite / 宿主服务
                                          │ JSON { ok, value }
                                          ▼
                                 patch() ──▶ useSyncExternalStore 触发重渲染
```

- **Layer 0**（`core/` 及默认归为 0 层的 `markdown/`、`diagnostics/`、`plugin/` 与根级纯辅助模块）：零业务依赖，禁止反向引用任何上层；
- **Layer 1**（`ui/`）：唯一 `store`、通用交互组件（弹窗/右键菜单/回收站体/文本命令/统一通知协调）及核心样式拼装，仅通过工厂参数接收高层回调；
- **Layer 2**（`windows/`、`files/`、`preview/`、`ai/`、`desktop/`、`supervisor/`、`toaster/`、`prism/`、`upstream/`）：按域实现各自交互与纯状态数学模型；
- **Layer 3**（`chunks/`、`app.js`、`index.js`）：分块导出入口与唯一组合根。

---

## 3. 全子系统模块关系（`src/` 16 个目录组 + `lib/`）

| 模块 / 目录 | 解决的问题 | 主要上游与下游 | 手册 |
| :--- | :--- | :--- | :--- |
| `core/`（16 文件） | 作用域错误与守卫、国际化、路径归一化、格式化、RPC 桥接、调试与输入采样、`settings-schema`、`ai-text-diff`、`ai-events`、外观/缩放存储、动态分块加载 `chunk-loader`、折叠诊断 `compact-diag`、待办整合 `pending-inbox`、工作区材质与属性 | 上游：`app.js` 装配与全代码层直接 import 纯函数；下游：不引用业务层（Layer 0） | [core](core.md) |
| `chunks/`（7 文件） | 将非首屏大引擎（`shiki`、`katex`）及按需弹窗/扩展模块（`prism`、`toaster`、`workspace-manager`、`theme-light`、`ui-overlays`）拆为独立 ESBuild 入口 | 上游：`build.mjs` 编译产出 `client-<name>.js` 并由 `/api/pinocchio/bundle/<name>.js` 分发；下游：`core/chunk-loader` 与 `ui/lazy-chunk-shell` 按需装载 | [core](core.md) |
| `diagnostics/`（1 文件）& `plugin/`（1 文件）& 根辅助（`nav-history.js` / `window-geometry.js`） | `workspace-snapshot.js` 输出 `panelState` 只读结构快照（供 `__FM_TEST__.workspaceSnapshot` 使用）；`plugin/diagnostics.js` 提供启动与会话探针；`nav-history.js` 与 `window-geometry.js` 封装纯导航历史与窗口几何 | 上游：`app.js` 创建并在 `__FM_TEST__` 或诊断开关触发时调用；下游：仅依赖 `core/` | [core](core.md) · [files](files.md) · [windows](windows.md) |
| `ui/`（32 文件） | 单一 `store`、统一通知中心协调与浮窗栈（`.fm-file-ops`）、WAAPI/FLIP/弹性滚动动效、悬浮滚动条与诊断错误边界、嵌套右键菜单注册表与弹窗宿主、3 页签回收站、文本编辑命令、共享列宽拖拽、`lazy-chunk-shell` 及 `styles-core` + 5 份按需 CSS 分块 | 上游：`app.js` 装配并传入各域回调；下游：`desktop` 与 `windows/frame` 消费视图原语 | [ui](ui.md) |
| `files/`（26 文件） | 选中与多表面镜像、框选、拖拽、内部/跨窗拖并多标签 `tabs-state`、Miller 分栏 `column-state`/`column-view`、List 树形展开 `list-tree`、虚拟化视口、智能面包屑、侧栏星标与折叠偏好、批量重命名、异步属性 Pro、外部拖入流式上传与 3 路图标/缩略图管线 | 上游：`app.js` 装配；`windows/frame` 与 `desktop` 渲染；下游：经 `rpc` 访问 Host，调用 `ai/references` | [files](files.md) |
| `windows/`（14 文件） | 窗口外壳与自适应标题栏/工具栏（`frame`）、`panelState` 纯数据模型与 `panel-layout` 宽度求解器、`panel-runtime` 唯一写入口、边角拖动/缩放与跨窗标题栏标签拖并、`window-stack` CSS `z-index` 层叠管理、`window-tiling` 边缘四角贴靠、跨面板 `split` 分隔线、`drag-shield` 与 `view-state` 滚动记忆 | 上游：`app.js` 创建并绑定；`desktop` 渲染 `WindowFrame`；下游：通过 `panel-runtime` 更新 `state.panelState` | [windows](windows.md) |
| `preview/`（3 文件） | 右侧预览列：单击即预览，文本/代码/Diff 局部定位、Markdown、图片、PDF 流式、Office 转图/PDF、原生归档免解压列表预览 | 上游：`app.js`；`windows/frame` 渲染；下游：复用 `markdown/provider` 与 `rpc` | [preview](preview.md) |
| `markdown/`（12 文件） | 流式语法修复、micromark/mdast 解析渲染、大代码块虚拟滚动布局（`virtual-code-layout.js`）、Node/浏览器双端垫片及全应用统一 `markdownProvider` | 上游：`app.js` 创建全局唯一 provider 实例；下游：`ai`、`preview`、`supervisor`、`toaster`、`ui` | [markdown](markdown.md) |
| `ai/`（62 文件） | 窗口内 AI 会话列、多并发单元、`remote.session.follow` / `/api/remote.mux` / Host pump 三级跟随、QueueDock 与输入栏（含待发消息 Held Messages）、`@`/`/` 补全、原生审批/提问载体镜像、Wave 1 摘要/Diff/搜索/Token 账本、Wave 1.5 v2 `seq` 锚定阶段章节与时间线、Wave 2 Sidechat 多开浮窗 | 上游：`app.js`、`windows/frame`；下游：直连流、Host RPC 与 `uiSession` | [ai](ai.md) |
| `desktop/`（18 文件） | 桌面画布、32px 精简顶栏、控制中心、壁纸与亮度自适应、桌面叠放 Stacks、状态缓存与持久化、工作区浮窗、通知中心抽屉及工作区文件夹迁徙前端客户端 | 上游：`app.js` 注册至 `main` 与 `sidebar.panellist`；下游：聚合所有悬浮与全画布组件 | [desktop](desktop.md) |
| `supervisor/`（30 文件） | 全画布工作区总管（Grid/List/卡片三视图、M9.3-sum 摘要、M9.4 右栏预览面板）、**工作日程（竖向时间网格 + 横向转置瀑布流、自定义隐藏星期、16 色与自定义拾色器、双粒度清单、多消息/多章复合卡、定向详情浮窗与永久排除设置弹窗）**及可收起左栏 AI 总管（简报、分层记忆、Chat 会话、工作区清理/整理与孤儿会话巡查） | 上游：`app.js` 通过 `client-workspace-manager.js` 按需挂载并注册 `pinocchio.workspace-manager(.ai)`；下游：消费 `workspaceMetrics*`、`workspaceSchedule*`、`supervisor*` 与 `orphanSessionPatrol*` RPC | [workspace-manager](workspace-manager.md) |
| `desktop/balance-*` & `lib/balance-*` | 可选顶栏 DeepSeek 余额查询、峰谷时段倒计时、实时记账与预算阈值弹窗 | 上游：`app.js` 装配、`ui-overlays` 按需挂载 `BalanceWidget`；下游：7 个 `balance*` RPC 与 `pinocchio-balance` 组件 | [balance](balance.md) |
| `toaster/`（13 文件）& `lib/toaster-*` | 可选面包机 v5 批处理（独立配置库、模板向导、Morph A 3 行实时流式浮窗、Shift 8 扇区武器轮、文件夹监听与 5 跳防环）及全局文件停放区 | 上游：`client-toaster.js` 分块、顶部菜单栏胶囊与文件窗口侧边栏；下游：9 个 `toaster*` 与 `pickDirectory` RPC | [toaster](toaster.md) |
| `prism/`（15 文件）& `lib/prism-*` | 可选文件夹棱镜（WASM SQLite 双库、4 级扫描与 Git 嗅探、SpecGuard、Layout B 纵流画布、Gazette 专属报道与富媒体信息图透镜） | 上游：`client-prism.js` 分块、文件面板工具栏与右键入口；下游：5 个 `prism*` RPC 与 `pinocchio-prism` | [prism](prism.md) |
| `upstream/`（10 文件）& `lib/upstream-*` | 可选溯流 · 证据墙（严格只读 Agent 逻辑溯源图谱、WASM SQLite 与同步隐藏会话索引、划词浮条、双视图证据板与全量诊断台） | 上游：`client-ui-overlays.js` 懒加载视图、全局划词与预览/右键入口；下游：14 个 `upstream*` RPC 与 `pinocchio-upstream` | [upstream](upstream.md) |
| `index.js` & `lib/`（84+1 文件） | Host 侧 `/api/pinocchio/*` 7 类 / 13 条路由、193 个动作校验与分发、DSH `0.2.2 ↔ 0.3.0` 双版本适配（`host-compat.js`）、内核 fs 边界与全部宿主/WASM SQLite 持久化引擎 | 上游：`cordis.patch.yml` 启动；下游：`node:fs`/`original-fs`、sharp、`@hyzyla/pdfium`、`sql.js`（及离线 `vendor/` 回退）、LibreOfficeKit、系统工具与 DSH 宿主服务 | [host](host.md) |

---

## 4. 模块阅读指引与代码规范摘要

### 按修改目标快速定位阅读路径

- **调整文件选中 / 菜单 / 视图**：[core](core.md) → [ui](ui.md) (`store` / `context-menu`) → [files](files.md) → [windows](windows.md) (`frame`)
- **修改面板或列表列宽**：[ui](ui.md) (`column-resize`) → [files](files.md) (`list-columns`) / [workspace-manager](workspace-manager.md) → [windows](windows.md) (`panel-layout` / `panel-dom`)
- **调整通知浮窗或主题样式**：[ui](ui.md) (`notification-center` / `styles-core`) → [desktop](desktop.md) (`control-center` / `notification-center-drawer`)
- **新增或改动 Host RPC**：[host-and-transport](../host-and-transport.md) → [lib/action-catalog.js](../../../lib/action-catalog.js) → [index.js](../../../index.js) → 对应 `lib/*.js`（改完务必重启 DSH 并跑通 `node scripts/check-action-catalog.mjs`）

### 全仓库代码编写约束（详见 [CONTRIBUTING](../../../CONTRIBUTING.md)）

- **工厂签名与纯模块隔离**：有状态模块导出 `createX(deps)`（React 组件以 `{ Component }` 返回），所有可变容器封入实例闭包；无状态算法与结构计算模块（如 `paths`、`format`、`panel-state`、`panel-layout`、`tabs-state`、`column-state`、`list-tree`、`nav-history`、`window-geometry`）直接导出具名纯函数。
- **零顶层可变状态**：受 `npm run check:state` 强约束，禁止在模块顶层声明 `let`/`var` 或 `new Map/Set`（白名单 [scripts/state-allowlist.json](../../../scripts/state-allowlist.json) 仅留 `src/ai/test-mux.js`）。
- **作用域守护与统一回退**：对外回调普遍包裹 `guard(scope, fn, fallback)` / `guardAsync`，失败记录 `[scope] ...` 警告并返回约定零值（菜单/列表返回 `[]`、布尔返回 `false`、异步操作返回 `null`）。
