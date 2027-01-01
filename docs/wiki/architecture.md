# 架构与扩展边界

> 术语定义见 [术语表](glossary.md)；跨模块目录索引、导出工厂与默认值见 [模块手册总览](modules/README.md)。

---

## 1. 产品定位与整体能力边界

**匹诺曹桌面（DSH Pinocchio）** 在 DeepSeek Harness 内部提供与宿主对话页并列的全屏桌面环境：把**文件夹浏览器**、**实时文件预览**与 **多智能体工作台** 放在同一个可分栏窗口里，使用户不必先创建“工作区”再去对话中反复粘贴路径，而是**在目录与文件旁直接发起会话、拖入引用并就地完成交付**。

- **文件夹即会话上下文**：会话直接绑定工作目录或工作区，工具调用和文件变更就地发生；工作区从前置条件变为可按需补建的动作（`workspaceCreate`）。
- **入口与挂载方式**：Client 注册于宿主 `main` 面板页（`key: 'files'`），配套注册 `sidebar.panellist` 侧栏图标（`id: 'files'`、`order: 20`），支持点击图标或快捷键 `Ctrl+Alt+E` 切入。采用 `main` 面板页而非全屏 `shell.overlay` 浮层，可避免与宿主原生侧栏及底部输入区在层级和命中区上抢占冲突。
- **桌面外壳能力**：真实 Desktop 目录网格与按类型折叠的桌面叠放（Stacks）、3 套内置壁纸 + 本地自定义壁纸导入与 `0–60%` 暗化 + Rec.709 亮度采样自适应字体阴影、32px 精简顶部菜单栏（左上品牌控制中心、停靠工作区入口、最小化窗口胶囊、面包机胶囊、余额胶囊、工作区总管入口、集成通知中心触发的日期时钟）、盘符栏（回收站与本地盘符单击开窗）、可自由拖动/停靠的工作区悬浮窗、以及带双向 Launchpad 纵深转场的全画布工作区总管。
- **文件管理器窗口与交互边界**：支持多窗口叠放（仅通过紧凑 `zOrder` 映射 `z-index` 保活 DOM 滚动位置）、拖边/拖角/贴靠与统一面板布局求解；窗口底部集成单行紧凑输入栏，同时服务当前聚焦的 AI 单元与文件操作；支持 OS 外部文件直拖进 DSH（Electron 读本地路径复制；纯浏览器场景降级为流式上传至 `/api/pinocchio/upload`，单文件上限 2 GB），但不向外部 OS 资源管理器拖出二进制文件实体；删除操作默认一律走插件回收站及会话回收站体系。

---

## 2. 三端职责分离与界面层级

### 三个职责边界

1. **Client 半（浏览器渲染层，`src/`）**：只处理界面状态、布局算术、视图渲染与交互手势，不直接触碰本机文件系统。
2. **Host 半（Node/Cordis 插件层，`index.js` + `lib/`）**：承载全部同源 HTTP 路由（`/api/pinocchio/*`）与受鉴权 RPC 分发；直接经 `lib/raw-fs.js`（Electron 下加载 `original-fs` 绕过 `.asar` 虚拟包拦截）与 `lib/core.js` 执行本机文件系统 I/O，并通过 `ctx.get(...)` 与宿主服务通信。
3. **Host 会话与审批桥接**：会话新建/续用/取消/排队由 Host 转发宿主 `sessionController`（模型目录走 `ctx.modelController.catalog()`、原生文件打开走 `ctx.desktopFiles.open()`，由 `lib/host-compat.js` 封装 DSH `0.4.0+` 宿主接口）；实时流式跟随由 Client `src/ai/direct.js` 按 **宿主原生 `remote:session` follow（兼容 Electron `file://` IPC 与认证 Web mux） → 同源 `/api/remote.mux` → Host 侧 `sessionFollow` 环形缓冲 + `sessionDrain` 轮询** 三级无缝降级；审批与用户提问不抢注册 `ctx.remote.$on` waterfall，而是每 300ms 经 `core/pending-inbox.js` `readNativePendingSource` 安全镜像原生 `uiSession:sessionStatus` / `pendingInteractions` 并调用其载体 `answer()`。

### 界面层级树

```text
main 面板（key="files"，sidebar.panellist id="files", order=20）
└ 桌面根容器（.fm-root，data-fm-theme="solid|glass"，data-fm-appearance="dark|light"）
   ├ 顶部菜单栏（.fm-topbar，32px）：品牌控制中心 ▾ · 停靠工作区 · 最小化胶囊 │ 面包机胶囊 · 余额胶囊 · 工作区总管 · 日期时钟（通知中心）
   ├ 桌面画布（.fm-canvas，切换工作区总管时按 presence 纵深转场卸载/挂载）
   │  ├ 盘符栏（.fm-drives）：回收站（空/满双态，单击聚焦/打开）+ 本地盘符
   │  ├ 桌面图标网格与 Stacks 叠放（.fm-grid，真实 Desktop 目录 + 4 档网格缩放）
   │  ├ 窗口层（WindowFrame，按 zOrder 排布，跨刷新持久化）
   │  │  └ 文件管理器窗口（.fm-win）
   │  │     ├ 标题栏（.fm-win-head）：macOS 红黄绿灯 + AI 模型/推理/工作区胶囊（窄窗自动折叠）+ 面板开关与排序 + 贴靠标签
   │  │     ├ 多面板容器（按 panelState.windows[id].panelOrder 排列可见列）
   │  │     │  ├ ai 面板（插槽 pinocchio.ai）：并发多 AI 单元 + 分隔线，每单元独立 AiUnitView
   │  │     │  ├ files 面板：内部多标签栏（.fm-file-tabs）+ 工具栏（.fm-file-toolbar）+ 压缩面包屑栏（含 .fm-crumb-meta）
   │  │     │  │              + 窄窗浮层抽屉/固定侧栏 + Grid / List Tree / Miller Columns 视图 + 可选右侧面包机停放栏
   │  │     │  └ preview 面板（插槽 pinocchio.preview）：代码/Markdown/文本/图片/PDF/Office/归档清单预览与定位
   │  │     ├ AI 会话标签栏 / 附件条 / 引用 Chips（pinocchio-ai 启用时）
   │  │     └ 底部命令输入栏（.fm-cmd：支持 @ 提及、/ 命令、拖入上传与 Ctrl+V 智能分流）
   │  └ 工作区悬浮窗（.fm-ws：自由拖动、调高，可停靠顶栏）
   └ 悬浮层群：右键菜单 / DialogHost / 统一右上角通知栈（.fm-file-ops）/ 控制中心 / 壁纸面板 /
               通知中心抽屉 / 回收站窗口 / 面包机管理台与武器轮 / Sidechat 浮窗 /
               Prism 画布 / Upstream 证据墙 / 工作区总管全画布视图（含 pinocchio.workspace-manager(.ai) 插槽）
```

### 运行时请求流

```text
用户操作 → React 组件 → 服务回调 → core/bridge.js (POST /api/pinocchio/rpc)
   ↑                                           ↓
store.patch() ◀── JSON { ok, value } ◀── Host auth:'required' (0.4.0+ owner peer)
   │                                           ↓
useSyncExternalStore 重渲染              handle(action, payload) → lib/action-catalog.js 校验
                                               ↓
                                         lib/core.js / archive-ops / folder-stats /
                                         SQLite stores / 宿主服务 (sessionController, llm, workspaceRegistry...)
```

---

## 3. 代码目录、懒加载分块与分层守卫

### 根目录平铺结构

`dsh-pinocchio` 采用直接平铺在仓库根的包结构：

```text
dsh-pinocchio/
  package.json       包名 dsh-pinocchio (v0.7.9)，exports 导出主入口、./client、./icon、./package.json、./locale/*.json 与 9 个可选组件；
                     devDependencies（esbuild / shiki / katex / micromark / mdast / prettier）不打入运行期依赖；
                     dependencies 仅保留 @hyzyla/pdfium 与 sql.js（零原生 C++ 插件；离线 Release 包打入 vendor/）
  cordis.patch.yml   插入 9 个 Cordis 条目（pinocchio + 8 个可选开关子组件）
  build.mjs          esbuild 构建器：输出首屏 client.js 与 7 个 client-<chunk>.js 懒加载分块；
                     通过 browserRuntimeShimPlugin 把 shiki-runtime / katex-runtime 切换为浏览器代理分块实现
  index.js           Host 入口与 composition root：DATA_DIR 初始化、193 个 RPC case 分发、宿主生命周期、日志与路由挂载
  lib/               84 个文件（83 个 .js + lib/shell-icon.ps1）：DSH 0.4.0+ 宿主适配（host-compat.js）、内核 fs、压缩归档、异步目录统计、路由、
                     动作目录、依赖解析（vendor-resolve.js）、缩略图/图标/PDF/Office 渲染、缓存、设置、工作区统计/日程/迁移、总管/余额/面包机/棱镜/溯流、
                     AI 摘要/待发消息/阶段章节/Diff/搜索/Sidechat/巡查、通知中心与 9 个 *-component.js 门控入口
  src/               264 个客户端 ESM 模块（按 16 个子域组织）：
    app.js           唯一装配根：创建 store、bridge、chunkLoader、lazyChunkShell、服务、快捷键，注入 4 个 slots
    index.js         导出 factory
    nav-history.js   纯净前进/后退导航栈与缺失路径自动跳过算法
    window-geometry.js 窗口最大化/居中半宽/恢复几何纯函数
    chunks/ (7)      7 个按需懒加载入口：shiki / katex / prism / toaster / workspace-manager / theme-light / ui-overlays
    core/ (16)       零业务基础能力：errors / i18n / paths / format / bridge / debug / input-trace / settings-schema /
                     ai-text-diff / ai-events / appearance-state / chunk-loader / compact-diag / pending-inbox / wm-theme / workspace-props
    ui/ (32)         唯一 store、WAAPI/FLIP/弹性滚动动效、通知中心协调与浮窗栈、图标/菜单/对话框/回收站外壳、错误边界与分层样式
    files/ (26)      选中/框选/拖拽/剪贴板/重命名/批量改名/属性/外部上传/多标签/分栏/列表树/虚拟窗口/侧栏偏好
    windows/ (14)    panelState 定义与运行时、统一宽度求解器、窗口叠放与贴靠、拖拽缩放、分隔条、DOM 与焦点视图状态
    preview/ (3)     预览状态机（actions）、Diff 解析（diff-parser）与右侧预览面板（panel）
    markdown/ (12)   流式修复、micromark 管线、virtual-code-layout、Shiki/KaTeX 节点与浏览器运行期双端垫片、统一 provider
    ai/ (62)         会话还原器、三级流式直连/轮询桥接、队列输入栏与待发消息（Held Messages）、原生控件映射、Wave 1 摘要/Diff/搜索、Wave 1.5 v2 章节/时间线、
                     Wave 2 Sidechat、交互通知历史与未读回复提醒
    desktop/ (18)    桌面画布、控制中心、壁纸面板与亮度采样、Stacks 叠放、状态缓存与恢复、工作区浮窗、通知抽屉、余额控件
    supervisor/ (30) 全画布工作区总管三视图与列宽/未读/实时模型、工作区预览、AI 总管面板（Chat/简报/记忆/整理）及工作日程（竖向网格、横向转置瀑布流、自定义隐藏星期、双粒度清单、多消息/多章卡、16 色+自定义色、定向浮窗与永久排除设置弹窗）
    toaster/ (13)    面包机状态机、模板预设、右侧栏、顶栏胶囊、Morph A 实时流窗、管理台、向导、扇区武器轮与文件夹角标
    prism/ (15)      棱镜画布、状态、RPC 客户端、预检/进度/设置弹窗、Gazette 富媒/信息图/排版/选材征稿透镜
    upstream/ (10)   溯流 · 证据墙客户端、DAG 布局与聚焦、划词捕捉浮条、可拖放双视图证据画板与全量诊断台
    diagnostics/ (1) workspace-snapshot 读模型（`__FM_TEST__.workspaceSnapshot` 数据来源）
    plugin/ (1)      diagnostics 启动/会话探针（默认仅在显式调试开关开启时发送上报）
  client.js          esbuild 首屏核心包产物（2068.7 KB）
  client-*.js        7 个按需懒加载分块产物（经 `/api/pinocchio/bundle/<name>.js` 分发）
  locale/            宿主读取的插件描述本地化字典（en.json / zh.json）
  scripts/           架构守卫脚本、构建发布脚本、产物大小基线检查与包内修复脚本
  test/              Node 单元/契约/集成测试（由 test/run.mjs 统一调度）
  tools/             Playwright UI 端到端验证脚本（playwright-tests/）与 MCP 辅助工具
```

### 静态架构守卫规则

1. **分层依赖规则（`npm run check:imports`）**：
   - `scripts/check-imports.mjs` 通过 `LAYERS` 映射校验 `src/` 下全部 264 个 `.js` 文件的静态 `import` 与 `export ... from` 再导出边，严禁**循环依赖**和**低层引用高层**：
     - **Layer 0**：`core/`，以及未显式列入高层映射的基础纯模块（`markdown/`、`diagnostics/`、`plugin/` 与根级辅助模块 `nav-history.js`、`window-geometry.js`；按 `layerOf()` 默认归为 `0`，因此这些模块同样禁止反向依赖 Layer 1/2/3）；
     - **Layer 1**：`ui/`（共享状态容器与展示原语）；
     - **Layer 2**：`windows/`、`files/`、`preview/`、`ai/`、`desktop/`、`supervisor/`、`toaster/`、`prism/`、`upstream/`；
     - **Layer 3**：`chunks/`、`app.js`、`index.js`（懒加载入口与唯一装配根）。
2. **零模块级可变状态（`npm run check:state`）**：
   - 除 `src/app.js`、`src/index.js` 以及只减不增的 `scripts/state-allowlist.json`（仅豁免测试桩 `src/ai/test-mux.js`）外，全 `src/` 禁止顶层 `let` / `var` 或顶层实例化可变容器，状态必须放入工厂闭包。
3. **清单零 BOM 与动作目录一致（`npm run check:manifests` 与 `node scripts/check-action-catalog.mjs`）**：
   - 保证 `package.json`、`cordis.patch.yml` 及发行清单无 UTF-8 BOM；确保 `index.js` 的 `switch (action)` 与 `lib/action-catalog.js` 中的 193 个 `ACTION_NAMES` 严格一一对应。

### 7 个按需懒加载分块（`src/chunks/`）

| 分块名 | 文件 (`client-<name>.js`) | 磁盘大小 | 加载时机与职责 |
| :--- | :--- | :--- | :--- |
| `shiki` | `client-shiki.js` | **2030.0 KB** | 桌面激活后在浏览器空闲期通过 `chunkLoader.scheduleIdlePrefetch(['shiki', 'katex'])` 静默预热（页面隐藏时暂停），承载语法高亮引擎 |
| `katex` | `client-katex.js` | **262.6 KB** | 与 `shiki` 同步空闲预热，承载 LaTeX 数学公式渲染引擎 |
| `workspace-manager` | `client-workspace-manager.js` | **812.0 KB** | 首次打开工作区总管时加载，含三视图、工作区预览、工作日程（时间网格 + 横向转置瀑布流 + 永久排除设置）、AI 总管面板及 `SUPERVISOR_CSS` |
| `ui-overlays` | `client-ui-overlays.js` | **556.8 KB** | 首次打开对应浮窗时加载，承载 `OVERLAYS_CSS` 与重型交互界面工厂（控制中心、壁纸面板、通知中心抽屉、余额控件、回收站体、批量重命名弹窗、属性 Pro、待发消息浮层、Timeline、TurnSearch、Phase 浮层/整理窗、Sidechat 浮层与气泡、AI 用量账本、Upstream 证据墙与诊断台） |
| `prism` | `client-prism.js` | **339.0 KB** | 首次打开文件夹棱镜视图或预览弹窗时加载，含 Prism 画布、Gazette 透镜及 `PRISM_CSS` |
| `toaster` | `client-toaster.js` | **298.7 KB** | 首次启用/展开面包机交互面板、武器轮或向导时加载，含全套 Toaster UI 与 `TOASTER_CSS` |
| `theme-light` | `client-theme-light.js` | **174.3 KB** | 仅当解析外观 `effectiveAppearance === 'light'` 时挂载，注入 `LIGHT_THEME_CSS` 覆盖浅色表面样式（含工作日程浅色双主题与转置视图） |

---

## 4. 状态真源、Markdown Provider 与会话链路

- **单一 Client Store（`src/ui/store.js`）**：全应用只有一个由 `createStore` 构建的 store，React 视图通过 `useSyncExternalStore` 订阅，不使用 React Context。
- **Canonical 布局真源 `state.panelState`**：由 `windows/panel-state.js` 定义、`windows/panel-runtime.js` 唯一写入，维护 `workspace → window → panels.{ai,files,preview}`、`panelOrder`、每窗口独立的 `activeAiSessionId` 与工作区级单在途发送队列；导航仅在**向上脱离当前已注册工作区分支**时重置面板。`state.windows[]` 仅保存几何坐标、紧凑 `zOrder`（改聚焦时不重排数组以保留所有面板 DOM 滚动条）、独立文件选区 `selection/anchor` 与视图状态。
- **统一 Markdown / 高亮 Provider（`src/markdown/provider.js`）**：由 `src/markdown/view.js` 驱动流式修复（`stream-repair.js`）、缓存与引擎访问，暴露单一 `renderMarkdown`、`renderCode` 与虚拟化代码视口（`virtual-code-layout.js`），在 AI 会话流、预览列、工作区总管卡片、面包机流式输出以及桌面 Markdown 通知间共用，分块尚未就绪或引擎异常时无感降级纯文本。
- **三级通道会话同步**：实时跟随时 `src/ai/direct.js` 优先通过宿主原生 `clientCtx.get('remote:session').follow(...)` 建立实时流（兼容 Electron `file://` IPC 与认证 Web mux）；若宿主未提供或不可用，则仅在 `http(s)` 同源下回退至 `/api/remote.mux` 直连；若直连异常、就绪超时或重连超限，自动降级至 Host RPC（`sessionFollow` 建环形缓冲 pump，上限 3000 帧 → Client `sessionDrain` 增量消费），所有通道输出的帧统一进入 `ai/conversation.js` 纯归约器与 `ai/rows.js` 过程聚合。

---

## 5. 语言约束与内核边界（`lib/core.js`）

### 运行时硬约束

- **JS / ESM 同构约束**：Host 运行于 Node ESM（Electron/Node 主进程内的 Cordis 模块），Client 运行于浏览器 `window.__ModuleLoader__`；不引入 JVM 依赖，亦不在插件本包中直接编译受 Electron ABI 绑定的原生 C++ `.node` 插件（SQLite 与 PDF 解析均通过 WASM 实现：`sql.js` 与 `@hyzyla/pdfium`）。
- **未来的 Sidecar 演化路径**：若后续需引入重度原生计算（如全盘高频增量索引、视频帧缩略图解码），应以 **stdin/stdout 行式 JSON-RPC 的独立 Sidecar 进程**形式接在 `lib/core.js` 边界之后，保持上层零感知。

### `lib/core.js` 内核 Seam

Host 通过 `lib/raw-fs.js`（Electron 下优先加载 `original-fs`，防止将 `.asar` 当只读目录而破坏包含 Electron 应用的文件夹操作）向 `lib/core.js` 提供底层文件系统语义：

| 导出函数 | 职责与核心规则 |
| :--- | :--- |
| `roots()` / `listDrivesDetailed()` | 计算系统根目录（桌面按 `%USERPROFILE%\Desktop` → `%USERPROFILE%\桌面` → 家目录回退）、盘符列表及卷标/空间 |
| `listTree(target, opts)` / `previewDirectorySummary(target, opts)` | 读取单层目录（目录优先，自然/指定排序，过滤系统噪声项如 `$RECYCLE.BIN`、`pagefile.sys` 等）或目录摘要 |
| `copyTree(src, dst, opts)` / `renameTree(src, name, opts)` / `batchRenamePairs(pairs)` | 跨卷 `EXDEV` 自动退化为复制 + 删源；就地与批量两阶段防冲突改名（校验非法字符及目标冲突） |
| `ensureDirectory(dir)` / `safeRemove(target, opts)` / `measureTree(paths, opts)` | 幂等建目录、安全清理与有界目录递归统计 |
| `thumb(target, opts)` / `diskSpace(path)` / `statMeta(targets)` | 图片字节读取、可用磁盘空间探测与精确 `birthtime/mtime/size` 元数据查询 |
| `index(root, opts)` / `archive(target, opts)` | 有界递归搜索（默认 `maxDepth: 8`、`maxEntries: 20000`）；压缩与解包委派 `lib/archive-ops.js`（原生 `bsdtar`，严格 Zip Slip 校验） |
| `openPath(target)` / `revealPath(target)` / `moveToSystemTrash(target)` | 脱离主机打开默认程序、资源管理器定位，以及最终永久删除前的系统回收站转移 |

---

## 6. 9 个组件与 4 个 `pinocchio.*` 内容 Slot

### 可独立开关的 9 个 Cordis 条目

`cordis.patch.yml` 在宿主安装阶段注入主组件 `pinocchio` 以及 8 个可选开关子组件（完整启停说明见首页快照表）。关闭某子组件时，Host 侧对应的服务会在 `ctx.effect` 清理阶段置为非激活态（并返回禁用响应），Client 侧 `state.info` 下发对应能力位，UI 同步隐藏相关面板、菜单与按钮。注：若通过 `npm run release:coexist` 构建并存测试发行版，包名与全部 9 个组件 ID 会附加 `-release` 后缀，但因与开发版共用 `/api/pinocchio/*` 路由，同一 DSH 实例中切勿同时启用两份副本。

### 4 个插件扩展 Slot

主插件在根作用域声明 4 个 **single / root** 子 Slot，只接管对应区域的**内容渲染**，外壳几何、分割线、宽度计算与开关协调仍由核心面板/总管壳层独占控制：

| Slot 名称 | 所在位置与默认回退实现 | Props 契约（摘要） |
| :--- | :--- | :--- |
| `pinocchio.ai` | 普通窗口 AI 列（无占位时回退 `AiUnitView`） | `{ kind: 'ai', view: { win, panel, units, layout, width, order, renderUnit }, panelActions }` |
| `pinocchio.preview` | 普通窗口预览列（无占位时回退 `PreviewPanel`） | `{ kind: 'preview', view: { win, panel, unit, layout, width, order, onCancel }, panelActions }` |
| `pinocchio.workspace-manager` | 全画布工作区总管中栏（无占位时回退 `SupervisorView`） | 总管外壳注入工作区聚合数据、视图模式与动作回调（见 [workspace-manager](modules/workspace-manager.md)） |
| `pinocchio.workspace-manager.ai` | 全画布工作区总管左栏 AI 总管（无占位时回退 `SupervisorPanel`） | 由总管壳层注入简报、对话与待办收件箱控制桥（见 [workspace-manager](modules/workspace-manager.md)） |

外部 Client 插件注册示例：

```js
export const inject = ['slots']

export function apply(ctx) {
  ctx.slots.inject('pinocchio.preview', () =>
    ctx.slots.register({ name: 'pinocchio.preview', id: 'my-preview' }, MyPreviewComponent),
  )
}
```

文件右键菜单中「问 AI」（order `10`）与「预览」（order `20`）由 `src/windows/panel-defs.js` 根据宿主组件能力注册，当 `pinocchio-ai` 或 `pinocchio-preview` 关闭时自动从菜单消失。自动化测试可通过 `__FM_TEST__.registerPanelSlot(kind, component)` 注入测试替换组件。
