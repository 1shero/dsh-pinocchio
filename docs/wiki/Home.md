# 匹诺曹桌面（DSH Pinocchio）Wiki

**匹诺曹桌面（DSH Pinocchio）** 把**桌面式文件管理**与 **DeepSeek Harness（DSH）的对话 / 多智能体能力**整合在同一个全屏界面里：**在文件所在处直接开展工作**——工作区从“前置条件”降级为按需触发的“事后归置动作”。

> 本目录（`docs/wiki/`）全部文档与当前 `dsh-pinocchio` v`0.7.9` 源码严格对齐；开发约束、构建流程与联调方法见 [README](../../README.md) 与 [CONTRIBUTING](../../CONTRIBUTING.md)。

---

## 当前状态快照

| 项 | 现状 |
| :--- | :--- |
| 插件包与源码 | `dsh-pinocchio`（v`0.7.9`，`MIT`，`private: false`）；源码平铺于仓库根目录（`index.js`、`lib/`、`src/`、`test/`、`scripts/`、`locale/`） |
| 宿主入口与路由 | 侧栏图标 `id: 'files'`（`sidebar.panellist`，`order: 20`，文案「桌面 / Desktop」）或快捷键 `Ctrl+Alt+E`，注册至 `main` 面板页（`key: 'files'`）；本地化命名空间 `'pinocchio'`；HTTP 路由前缀 `/api/pinocchio/*` |
| 运行时数据目录 | Windows：`%LOCALAPPDATA%\dsh-pinocchio\`（环境变量回退 `APPDATA`；当前仅在 Windows 10/11 完成开发与验证，尚未针对 macOS / Linux 做适配） |
| 宿主版本基线 | 面向 **DeepSeek Harness `0.4.0-rc.2`+** 构建（已移除 `0.2.x` / `0.3.x` 历史兼容层） |
| 代码与构建规模 | 源码：`index.js` + `lib/`（`lib/` **84** 个文件：83 个 `.js` + `lib/shell-icon.ps1`，含 `index.js` 共 **85** 个文件）+ `src/` **264** 个 `.js` 文件（16 个目录分组）；构建产物：首屏 `client.js` **2068.7 KB** + **7** 个按需懒加载分块（`shiki` / `katex` / `prism` / `toaster` / `workspace-manager` / `theme-light` / `ui-overlays`） |
| 核心已交付能力 | **桌面与多窗口壳**：32px 精简顶部菜单栏（控制中心入口、停靠工作区入口、最小化窗口胶囊与飞行动画、面包机胶囊、余额胶囊、工作区总管按钮、实时日期时钟/通知中心开关）、盘符栏、真实 Desktop 目录网格与桌面叠放（Stacks）、壁纸预设/自定义与 Rec.709 亮度自适应文字阴影、4 档桌面/窗口独立网格缩放、`dark/light/system` × `solid/glass` 主题材质、边缘/四角窗口贴靠与统一面板布局求解器、窄窗（`< 380px`）浮层侧栏抽屉、跨刷新布局持久化；<br>**Finder Pro 文件工作台**：AI/文件/预览三面板按 `panelState` 排列与比例伸缩、窗口内文件多标签及全向跨窗拖拽合并/拆窗、Icon / List（含行内 `▸` 树形展开与双向缩进） / Miller 分栏视图、`...` 压缩智能面包屑、全视图 750ms 弹簧加载文件夹、原生 `bsdtar` ZIP 压缩与多格式解压/免解压列表、三模式批量重命名（撤销单步还原）、异步可取消目录统计「显示简介 Pro」、OS 外部文件流式上传（`/api/pinocchio/upload`，2 GB 上限）与 AI 智能拖入分流；<br>**窗口内 AI workbench 与多智能体扩展**：基于 `panelState` 的同窗多并发 AI 单元、原生 `remote:session` follow → `/api/remote.mux` → Host pump 三级流式跟随、原生 `uiSession:sessionStatus` / `pendingInteractions` 镜像、待发消息（Held Messages）、Wave 1 单轮摘要/跨轮次 Diff/混合搜索/Token 用量账本、Wave 1.5 v2 `seq` 锚定阶段章节分块与树状时间线（含跨原生 Fork 章节双向同步与零成本自动回填）、Wave 2「顺便问一句」Sidechat 浮窗（基于 DSH `0.4.0` 原生 `forkSession` / `origin: 'side'` 与分支转正）、工作区总管与 AI 总管（M9.3/M9.4/M9.5 + **工作日程全工作区时间网格与横向转置瀑布流** + Launchpad 转场 + 孤儿会话巡查）、文件夹迁移联动（方案 A）、以及桌面顶栏余额与峰值倒计时、面包机（Toaster v5）& 文件停放区（Dock）、文件夹棱镜（Prism + Gazette）、溯流 · 证据墙（Upstream） |
| Host RPC 与守卫基线 | `lib/action-catalog.js` 收录 **193** 个注册 RPC 动作；`test/run.mjs` 包含 **4** 项静态架构守卫（`npm run check:imports`、`npm run check:state`、`npm run check:manifests`、`node scripts/check-action-catalog.mjs`）、**136** 项快速套件（`npm test` 共 **140** 项，含 24 项 DSH `0.4.0+` 契约回归）与全量 **175** 项矩阵（`npm run test:full`：4 守卫 + 101 legacy + 68 AI + 2 磁盘集成） |
| 已知部署限制 | Host 半（`index.js`、`lib/*`、`cordis.patch.yml`、`locale/*.json`）改动需**完整退出并重启 DSH** 生效；Client 半（`src/**/*.js`）需执行 `npm run build:promote` 后刷新页面生效；浏览器交互与视觉排版需真机联调确认 |

---

## 9 个 Cordis 可选组件（`cordis.patch.yml`）

`package.json` 的 `exports` 与 `cordis.patch.yml` 共同声明以下 **10** 个组件条目（其中除主插件外其余 9 个可独立启停）：

| 组件 ID | 包导出入口 | Host 入口模块 | 职责与关闭后降级行为 |
| :--- | :--- | :--- | :--- |
| `pinocchio` | `dsh-pinocchio` | [index.js](../../index.js) | 核心桌面外壳、多窗口文件管理器、HTTP 路由与 Host RPC 调度中心 |
| `pinocchio-thumbs` | `dsh-pinocchio/thumbs` | [lib/thumbs-component.js](../../lib/thumbs-component.js) | 图片缩略图、`.exe` PE 图标与 PowerShell 系统图标管线；支持 `.thumbs-off` 熔断开关，关闭后回退字形 |
| `pinocchio-preview` | `dsh-pinocchio/preview` | [lib/preview-component.js](../../lib/preview-component.js) | 右侧预览列与全文/PDF/Office/归档内容预览；关闭后隐藏预览切换按钮、菜单项与预览面板 |
| `pinocchio-ai` | `dsh-pinocchio/ai` | [lib/ai-component.js](../../lib/ai-component.js) | 窗口内 AI 列、多单元并发、会话标签、底部输入栏与阶段章节/Sidechat 能力；关闭后窗口退化为纯文件管理器 |
| `pinocchio-workspace-manager` | `dsh-pinocchio/workspace-manager` | [lib/workspace-manager-component.js](../../lib/workspace-manager-component.js) | 全画布工作区总管、工作区预览面板、工作日程（时间网格 + 横向转置瀑布流）与 AI 总管面板；关闭后隐藏顶栏入口与工作区右键管理 |
| `pinocchio-balance` | `dsh-pinocchio/balance` | [lib/balance-component.js](../../lib/balance-component.js) | 顶栏 DeepSeek 余额胶囊、峰谷倒计时、实时费用记账与预算预警（集成改编自 `DeepSeek-Balance-Whale-Widget`，MIT）；关闭后停用后台轮询与记账 |
| `pinocchio-toaster` | `dsh-pinocchio/toaster` | [lib/toaster-component.js](../../lib/toaster-component.js) | 面包机 v5 批处理自动化、文件夹监听、定时任务与全局文件停放区；关闭后隐藏右侧栏、顶栏胶囊与关联菜单 |
| `pinocchio-prism` | `dsh-pinocchio/prism` | [lib/prism-component.js](../../lib/prism-component.js) | 文件夹棱镜多透镜简报与 Gazette 专属报道；关闭后隐藏工具栏棱镜入口并拒接 `prism*` RPC |
| `pinocchio-upstream` | `dsh-pinocchio/upstream` | [lib/upstream-component.js](../../lib/upstream-component.js) | 溯流 · 证据墙只读 Agent 逻辑溯源图谱与原型诊断台；关闭后隐藏划词/右键/预览栏入口并拒接 `upstream*` RPC |

---

## Wiki 文档导航

### 核心架构与机制（总览）

| 文档 | 内容摘要 |
| :--- | :--- |
| [术语表](glossary.md) | 桌面外壳层级、窗口与面板 `workspace → window → panel → unit → row → block` 固定层级、`state.panelState`（Schema v2）、面包机 v5 与 AI 阶段章节 Schema v2 术语 |
| [架构与扩展边界](architecture.md) | 产品定位、三端职责边界、完整目录树、7 懒加载分块、`check:imports`/`check:state` 分层守卫、`store` 单一真源、`lib/core.js` 内核 Seam、10 组件与 4 个 `pinocchio.*` 内容 Slot |
| [通信与宿主映射](host-and-transport.md) | 7 类 / 13 条 `/api/pinocchio/*` 同源 HTTP 路由与 Owner-Only 安全策略、三级直连流与原生 pending 镜像、Host/Client 双版本服务映射（含 `lib/host-compat.js`）、193 个 RPC 动作分类及 M9.3/M9.4/日程投影载荷 |
| [子系统机制](subsystems.md) | 文件操作与回收站护栏、`%LOCALAPPDATA%\dsh-pinocchio\` 与 `cache/` 落盘拓扑、图标/缩略图 3 条管线、拖拽/框选/统一通知中心、运行时外观 `__FM_THEME__`、6 段 `settings.json` 与兼容边界 |

### 分模块手册（`docs/wiki/modules/`）

- 总索引：[模块手册总览](modules/README.md)（含全部 16 个 `src/` 子系统、依赖流向与编码约定）
- 基础层与核心窗口：[core](modules/core.md) · [ui](modules/ui.md) · [files](modules/files.md) · [windows](modules/windows.md)
- 内容预览与工作台：[preview](modules/preview.md) · [markdown](modules/markdown.md) · [ai](modules/ai.md) · [desktop](modules/desktop.md) · [workspace-manager](modules/workspace-manager.md)
- 扩展组件与 Host 服务：[balance](modules/balance.md) · [toaster](modules/toaster.md) · [prism](modules/prism.md) · [upstream](modules/upstream.md) · [host](modules/host.md)

---

## 仓库工程文档

- 项目介绍、安装方式与常用命令：[README](../../README.md)
- 贡献指南、开发副本挂载与 4 项静态守卫说明：[CONTRIBUTING](../../CONTRIBUTING.md)
- 安全策略与本地同源路由设计：[SECURITY](../../SECURITY.md)
- 版本变更历史：[CHANGELOG](../../CHANGELOG.md)
- 第三方依赖许可说明：[THIRD_PARTY_NOTICES](../../THIRD_PARTY_NOTICES.md)
