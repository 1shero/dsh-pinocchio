<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/banner-light.png" />
  <img alt="匹诺曹桌面（DSH Pinocchio）— 在 DSH 中用熟悉的方式管理桌面文件和会话" src="docs/assets/banner-light.png" width="100%" />
</picture>

<br />

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Version: 0.7.3](https://img.shields.io/badge/version-0.7.3-10b981.svg)](CHANGELOG.md)
[![Windows 10/11](https://img.shields.io/badge/Platform-Windows%2010%2F11%20Only-0078d4.svg)](#1-分钟安装与使用)
[![DeepSeek Harness 0.2.2](https://img.shields.io/badge/DeepSeek%20Harness-0.2.2--rc.5-0969da.svg)](https://github.com/deepseek-ai/deepseek-harness)
[![CI](https://github.com/1shero/dsh-pinocchio/actions/workflows/ci.yml/badge.svg)](https://github.com/1shero/dsh-pinocchio/actions/workflows/ci.yml)

<p>
  <a href="https://1shero.github.io/dsh-pinocchio/demo/"><b>在线交互试玩馆</b></a> ·
  <a href="#五大核心能力">五大核心能力</a> ·
  <a href="#桌面窗口与多格式即时预览">桌面与文件基础</a> ·
  <a href="#1-分钟安装与使用">1 分钟安装</a> ·
  <a href="docs/wiki/Home.md">Wiki 手册</a> ·
  <a href="CONTRIBUTING.md">参与贡献</a>
</p>

</div>

> **DSH Pinocchio (`dsh-pinocchio`)** brings a native desktop shell, multi-workspace AI orchestration, long-session governance, folder-level AI briefings, and read-only evidence tracing directly into [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) — so you can work with AI right where your files live. Currently developed and tested exclusively on **Windows 10/11** against **DeepSeek Harness 0.2.2 (`0.2.2-rc.5`)**; macOS, Linux, and earlier DSH versions have not been adapted or tested. Licensed under the MIT License.

---

### 在鲸鱼腹中长出一套原生桌面与 AI 工作台——在文件所在处直接开始工作

传统 AI 工具要求你「先新建工作区、再描述路径、最后打开对话」。**匹诺曹桌面（DSH Pinocchio）** 把整套熟悉的桌面、多窗文件浏览器与 10 个按需可开关的 AI 增强模块直接种进 DeepSeek Harness 内部：浏览目录时随手发问，插件才按需为当前目录绑定会话。

> **零后端交互式试玩馆（无需安装即可点击体验）**
> - 在线体验（开启 GitHub Pages 后直接访问）：**[https://1shero.github.io/dsh-pinocchio/demo/](https://1shero.github.io/dsh-pinocchio/demo/)**
> - 本地离线体验：克隆仓库后直接用浏览器打开 [`docs/demo/index.html`](docs/demo/index.html)（全部 6 个演示页均为单文件零外链静态 HTML）。

<p align="center">
  <img src="docs/assets/demo-desktop.png" alt="匹诺曹桌面全貌：32px 精简顶栏、桌面叠放、浮动工作区面板、多标签 Finder Pro 与多格式即时预览" width="100%" />
</p>

---

## 五大核心能力

### 1. 工作区总管与 AI 总管 · 全局掌控多项目与嵌套子智能体

**把分散在几十个目录里的会话、审批与子智能体进度，收拢到一块三栏调度台。**

<p align="center">
  <img src="docs/assets/demo-workspace-manager.png" alt="工作区总管三栏视图：左侧 AI 总管简报与待处理队列、中间多工作区卡片与框选调度、右侧会话预览与子智能体脉冲灯阵" width="100%" />
</p>

- **三视图框选调度与会话跨区拖移**：在 **卡片 / 列表 / 网格** 间自由切换，支持全视图框选多选、批量删除/归档与右键菜单；直接将右侧「会话」卡片或列表会话行拖放到任意目标工作区即可迁移（按住 `Ctrl` 为复制），重命名/移动工作区目录时自动联动迁移活跃与归档会话。
- **左栏 AI 总管（对话 / 简报 / 待处理）**：自动汇总跨工作区近期主线、已达成项与待继续事项；所有等待审批、计划确认与提问汇聚至统一收件箱（绝不自动越权批准），支持将工作区、会话、子智能体与文件直接拖入对话作 `@` 引用，配套分层长期记忆、可逆操作审计与清理孤儿会话。
- **右栏态势监控与脉冲灯阵**：上下可折叠 6:4 分栏同时展示「会话 / 最近文件」与多级嵌套子智能体实时硬件脉冲灯阵（宽列表 / 名称灯阵 / 密集灯阵），悬停灯阵节点即看思考与工具调用实时流。

> 体验与文档：[在线试玩工作区总管](https://1shero.github.io/dsh-pinocchio/demo/workspace-manager.html)（本地 [`workspace-manager.html`](docs/demo/workspace-manager.html)） · [工作区总管与 AI 总管手册](docs/wiki/modules/workspace-manager.md)

---

### 2. AI 面板增强 · 让超长对话依然井然有序

**不只是把对话框塞进文件窗口，而是从头解决长会话翻找难、收起跳屏发晕、代码改乱难回看、岔开提问打断主线的痛点。**

<p align="center">
  <img src="docs/assets/demo-ai-panel.png" alt="AI 面板增强：左侧自适应书签抽屉、阶段章节与防晕收起、右侧预览栏跨轮累计净 Diff 与顺便问隔离浮窗" width="100%" />
</p>

- **左侧自适应书签抽屉与阶段章节**：只读隔离智能体自动梳理带交替色条与吸顶章头的阶段章节（含「增量检测」与末尾「进行中」分组）；左侧书签抽屉收起为 18px 书签脊（点刻度直达章节），展开时按窗口宽度自动在 `<660px` 磨玻璃浮层与 `>=660px` 并排抽屉间切换，编辑模式支持磁吸分隔条微移与 WAAPI FLIP 重划。
- **防晕锚点锁定与真实物理动效**：折叠章节或双击精简长回复时执行渲染前同步锚点锁定、动态临时尾垫与 240ms 方向收回幕布，零跳屏、零吸顶透字；跨长距跳转采用预热分段平滑滑行并附带「↩ 回到跳转前」，全面遵循系统减弱动态效果。
- **侧栏跨轮累计 Diff、混合检索与「顺便问」**：点击章节提交胶囊或文件改动卡即可在右侧预览栏审阅整章累计净 Diff 与「涉及轮次」跳转；`Ctrl+Shift+F` 融合本地关键词与「✨ AI 精选」两行检索；「顺便问（Sidechat）」以气泡+隔离浮窗多开追问，支持引用带入主会话或转正为底部新标签页，配合 `QueueDock` 排队插话。

> 体验与文档：[在线试玩 AI 面板](https://1shero.github.io/dsh-pinocchio/demo/ai-panel.html)（本地 [`ai-panel.html`](docs/demo/ai-panel.html)） · [AI 面板手册](docs/wiki/modules/ai.md)

---

### 3. 面包机与文件停放区 · 双向拖拽批处理与文件停放格

**把高频 AI 处理动作做成文件窗口侧栏的圆角卡片，拖放文件即刻并发跑批，或绑定目录实现全自动流水线。**

<p align="center">
  <img src="docs/assets/demo-toaster.png" alt="面包机与文件停放区：顶栏智能 4 槽胶囊、窗内窄侧栏上方圆角面包机卡片与下方纯图标停放格、以及 368px Morph A 实时产出悬浮窗" width="100%" />
</p>

- **双向拖拽批处理与 Shift 武器轮**：文件窗内嵌可调 1/2/3 列（56/98/140px）或 24px 收起态的 `ToasterRail`——既可把文件拖到圆角面包机卡片上执行，也可把卡片反向拖到文件或文件夹上；拖拽文件期间按下 `Shift` 立即唤出 8 扇区纯面包机武器轮，不兼容扩展名自动置灰。
- **智能 4 槽顶栏胶囊与 368px 产出浮窗**：顶栏最多呈现 4 枚智能胶囊（非侧栏活跃/未读任务自动浮现为临时虚线胶囊，支持一键固定或关闭）；点击任意卡片弹出 `368px` Morph A 悬浮窗，实时滚动 3 行思考/工具流、切换并发队列、处理待审批请求，并像迷你文件管理器一样直接预览或拖出产出文件。
- **目录自动监听、5 跳熔断与侧栏底部文件停放格**：将面包机卡片拖到文件夹即可绑定自动监听与定时任务（内置静态环路校验 + 运行时 5 跳熔断器）；侧栏下半部内嵌全局共享的 `34×34px` 纯图标文件停放区（支持拖入固定、拖出默认复制、文件拖到停放目录直接搬运、右键加入 AI 引用及取消停放历史找回）。

> 体验与文档：[在线试玩面包机与停放区](https://1shero.github.io/dsh-pinocchio/demo/toaster.html)（本地 [`toaster.html`](docs/demo/toaster.html)） · [面包机手册](docs/wiki/modules/toaster.md)

---

### 4. 文件夹棱镜 · 一眼读懂整个目录在发生什么

**打开一个陌生项目或积灰资料库，不必逐个点开文件——棱镜把整座目录折射成一本杂志级简报。**

<p align="center">
  <img src="docs/assets/demo-prism.png" alt="文件夹棱镜：莫兰迪社论级目录简报、三栏语义进展、Git 演进时间线、右侧体积光谱与核心文件导览" width="100%" />
</p>

- **目录简报与结构导览**：以莫兰迪社论级无边框版式呈现目录当前阶段、三栏核心脉络、体积与文件类型光谱、核心文件速览及 Git 演进时间线，支持按「项目推进 / 资料文献库 / 通用归档」或自定义语义列切换视角。
- **7 种刊物文风「专属报道（Gazette）」**：内置深度特写、锐评周刊、科学画报、直觉课（3Blue1Brown）、工程深潜、学术通讯（Nature）与学术路演海报 7 种刊型，支持预选 Commit 范围与分片 Git Diff、独立事实核查、KaTeX 公式、安全离线交互图表沙盒，以及纯 WASM SQLite 真实 Token 账本。
- **变更感知与零摩擦联动**：后台实时感知目录变动并在报头亮起「更新报道」按钮，支持 32k Token 预检树预算控制；简报与报道内的任意文件与 Diff 胶囊点击即在右侧预览栏直开，也可直接拖入 AI 协作列引用。

> 体验与文档：[在线试玩文件夹棱镜](https://1shero.github.io/dsh-pinocchio/demo/prism.html)（本地 [`prism.html`](docs/demo/prism.html)） · [文件夹棱镜手册](docs/wiki/modules/prism.md)

---

### 5. 溯流 · 证据墙 · 只读顺藤摸瓜，每句结论都有原文行号

**读长篇小说、论文、架构文档或陌生代码时遇到看不懂的伏笔与调用链，划词右键，让只读智能体替你把上游铁证摆上证据墙。**

<p align="center">
  <img src="docs/assets/demo-upstream.png" alt="溯流证据墙：左向右分层推理图谱、4 类语义贝塞尔连线、SpecGuard 原文行号坐标核验与详情抽屉" width="100%" />
</p>

- **严格只读沙箱跨文件溯源**：在代码、Git Diff、Markdown 预览、AI 回复或棱镜报道中划词触发，后台只读智能体自动跨目录检索上下文，将上游原因拆解为「原文铁证 / 前置概念 / 基础假设 / 语境目的 / 审计红线」卡片。
- **SpecGuard 防幻觉原文核验**：每条证据卡片强制校验磁盘真实文件路径与起止行号（`✓ 原文坐标已核验`），右侧抽屉直展锚定原文切片，杜绝张冠李戴；支持继续向上深挖与「汇聚回原点总结」。
- **证据墙 × 单卡精读双视图**：画布模式支持自由拖拽卡片、缩放与语义连线高亮，双击或切至单卡精读可按因果脉络逐卡阅读；演示页内置 **3 组《白色相簿2》长文本 + 2 组本项目真实代码**共 5 套可切换溯源案例。

> 体验与文档：[在线试玩溯流证据墙](https://1shero.github.io/dsh-pinocchio/demo/upstream.html)（本地 [`upstream.html`](docs/demo/upstream.html)） · [溯流证据墙手册](docs/wiki/modules/upstream.md)

---

## 桌面、窗口与多格式即时预览

除以上 5 大 AI 增强模块外，匹诺曹桌面自带一套轻量、顺手的桌面与文件工作台底座（也可在插件管理器中关闭上述可选组件，仅将其当作轻量文件桌面使用）：

| 能力领域 | 核心特性简述 | 详细手册 |
| :--- | :--- | :--- |
| **原生桌面与多窗口** | 32px 顶栏控制中心、四态外观（深/浅 × 磨玻璃/实体石墨）、自适应壁纸与桌面叠放（Stacks）、自由多窗与半屏/四角磨玻璃贴靠、刷新自动恢复布局。 | [桌面外壳](docs/wiki/modules/desktop.md) · [窗口系统](docs/wiki/modules/windows.md) |
| **Finder Pro 文件管理** | 图标网格 / 行内展开列表 / Miller 多级分栏三视图、窗内多标签跨窗拖合、多选批量重命名、ZIP/7z/tar 免解压预览与安全解压、外部拖入快拷、可取消进度窗与本地回收站。 | [文件工作台](docs/wiki/modules/files.md) · [核心机制](docs/wiki/modules/core.md) |
| **多格式即时预览** | 单击零切换预览纯文本、GFM Markdown（KaTeX 公式 + Shiki 高亮）、图片、压缩包、Git Diff；PDF 采用内置 WASM PDFium 首页渲染与 Range 流式阅读器；Office 复用宿主 LibreOfficeKit。 | [多格式预览](docs/wiki/modules/preview.md) · [Markdown 渲染](docs/wiki/modules/markdown.md) |
| **统一通知中心** | 右上角实时浮窗栈汇总文件进度、面包机/棱镜任务与后台会话 AI 新回复摘要，并归档至右侧通知中心抽屉与本地 SQLite。 | [子系统机制](docs/wiki/subsystems.md) · [UI 基础层](docs/wiki/modules/ui.md) |

> 在线体验桌面与多栏文件工作台：[桌面交互试玩](https://1shero.github.io/dsh-pinocchio/demo/desktop.html)（本地 [`desktop.html`](docs/demo/desktop.html)）

---

## DeepSeek 余额与峰谷记账（可选 `pinocchio-balance`）

> **第三方代码集成声明与致谢**：本可选模块的核心逻辑（双路余额查询、北京时间工作日峰谷与节假日全天谷价规则、定点小数记账、余额校正与近 30 天消费统计）集成并改编自 **[MeteorNOX](https://github.com/MeteorNOX)** 开源的 **[DeepSeek-Balance-Whale-Widget](https://github.com/MeteorNOX/DeepSeek-Balance-Whale-Widget)**（MIT 许可，基准 commit `5247dd6`；移除了桌宠形象、提示音与交互气泡库，改写为顶栏右上角胶囊入口），特此致谢。详细移植文件清单与原许可全文见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

开启 `pinocchio-balance` 后，桌面顶栏右上角会挂载轻量余额胶囊，支持 API Key 与宿主账号双路查询、峰谷优惠实时倒计时、后台按轮次记账、预警/预算提醒与消费明细图表弹窗；如不需要，可在 DSH 插件管理器中随时关闭该组件（详见 [余额模块手册](docs/wiki/modules/balance.md)）。

---

## 1 分钟安装与使用

> **平台与版本兼容性声明（重要）**
> - **仅支持 Windows（尚未适配 macOS / Linux）**：本插件目前**仅在 Windows 10 / Windows 11 上完成开发与测试，尚未针对 macOS 或 Linux 进行适配与验证**（系统与 `.exe` 图标提取、缩略图管线、盘符导航、路径处理与桌面壳交互均基于 Windows 实现）。欢迎熟悉 macOS / Linux 的开发者通过 Issue 或 PR 一起完善跨平台适配。
> - **DeepSeek Harness 版本要求**：本插件基于 **DeepSeek Harness `0.2.2`（具体开发测试环境为桌面版 `0.2.2-rc.5`）** 的插件与宿主契约开发，**未对更早版本的 DSH 进行兼容性测试**；若在旧版 DSH 上遇到加载失败或接口不兼容，请先将 DSH 升级至 `0.2.2-rc.5` 及以上版本。

仓库根目录即完整的 DSH 插件包，**已预构建好 `client.js` 与全部 7 个按需懒加载分块**，普通安装无需手动执行打包。

### 方式一：在线直接安装（推荐）

#### A. DSH 桌面版（Electron）强烈推荐：交给 DSH 内的 AI 助手安装

在 DeepSeek Harness 对话中发送：

> 请用 `plugin_manager` 为我安装插件 `github:1shero/dsh-pinocchio`（或本地克隆后的仓库绝对路径），装好后提醒我重启。

助手完成安装后，**完整退出应用再重新启动**。

#### B. DSH Web 用户：使用 `dsh` 命令行安装

```bash
# 安装到 web profile（独立 @deepseek-ai/dsh CLI 支持的 Web 模式）
dsh plugin --profile web add github:1shero/dsh-pinocchio
```

安装完成后，**重启 DSH Web 实例**。

> **桌面版命令行提示**：独立安装的 `@deepseek-ai/dsh` CLI 会拒绝 `--profile desktop`（提示 `profile "desktop" is managed exclusively by the Electron application`）。桌面版用户请优先使用上方 **方式 A**；若确需使用桌面版内置 CLI，必须先至少启动过一次 DSH Desktop 并将其**完全退出后**再执行命令行。

### 方式二：GitHub Releases 离线压缩包安装（无网络 / 兜底方式）

1. 前往 [GitHub Releases](https://github.com/1shero/dsh-pinocchio/releases) 下载最新压缩包（例如 `dsh-pinocchio-v0.7.3.zip`），将其解压到一个本地父目录（例如 `D:\Plugins\`）——压缩包内已自带顶层目录 `dsh-pinocchio-0.7.3\`，解压后即得到直接包含 `package.json` 的目录 `D:\Plugins\dsh-pinocchio-0.7.3\`（请勿先建同名文件夹再解压，以免出现双层嵌套）。
2. 将**直接包含 `package.json` 的目录路径**交给 DSH 中的 AI 助手，请它调用 `plugin_manager` 的 `install_bundle` 安装该目录；或参照解压目录内附带的 `INSTALL.md` 手动安装。
3. **完整退出并重新启动 DSH**。

### 打开桌面、升级与卸载

- **打开桌面**：重启完成后，点击 DSH 左侧边栏的桌面图标，或按下全局快捷键 `Ctrl + Alt + E`。
- **升级（重要：切勿先装后禁）**：不同副本注册同一套 `/api/pinocchio/*` 路由，**不能同时启用**。请按顺序：① 插件管理器中**禁用**旧版 → ② 安装新版 → ③ **完整退出并重启 DSH** → ④ 确认正常后再删除旧版目录。
- **卸载**：在插件管理器中禁用并移除 `dsh-pinocchio` 后完整重启；如需彻底清理本地运行数据、配置与日志，删除 `%LOCALAPPDATA%\dsh-pinocchio\` 即可。

---

## 技术参考与排查（展开查看）

<details>
<summary><b>可独立开关的 10 个组件（cordis.patch.yml）</b></summary>

`cordis.patch.yml` 在宿主中注册了以下 10 个 Cordis 组件条目，可在 DSH 插件管理器中按需单独启用或禁用：

| 组件 ID | 包导出入口 | 职责说明 | 关闭后的表现 |
| :--- | :--- | :--- | :--- |
| `pinocchio` | `dsh-pinocchio` | 主插件：桌面、多窗口、文件内核、本地回收站与通知中心 | 整个桌面入口与核心面板消失 |
| `pinocchio-selftest` | `dsh-pinocchio/selftest` | UI 自动化自检按钮（在临时目录运行测试夹具并自动清理） | 顶栏不显示「自检」入口 |
| `pinocchio-thumbs` | `dsh-pinocchio/thumbs` | 图片缩略图与系统/EXE 图标提取管线 | 文件与桌面图标回退为内置矢量字形 |
| `pinocchio-preview` | `dsh-pinocchio/preview` | 右侧多格式文件预览栏（文本/代码/Markdown/图片/PDF/Office/归档） | 工具栏隐藏预览切换按钮，Host 拒绝预览请求 |
| `pinocchio-ai` | `dsh-pinocchio/ai` | 窗口内嵌 AI 对话面板、长会话治理、时间线与顺便问浮窗 | 隐藏 AI 面板按钮与输入框，窗口退化为纯文件管理器 |
| `pinocchio-workspace-manager` | `dsh-pinocchio/workspace-manager` | 工作区总管三视图、态势监控预览栏与 AI 总管面板 | 隐藏工作区总管入口，文件/AI/预览功能不受影响 |
| `pinocchio-toaster` | `dsh-pinocchio/toaster` | 面包机批量 AI 处理工作台与文件停放区（Dock） | 隐藏右侧停放区与文件右键面包机投递菜单 |
| `pinocchio-prism` | `dsh-pinocchio/prism` | 文件夹棱镜（目录简报与专属报道）及 SQLite 账本 | 隐藏工具栏棱镜按钮，停用棱镜角标与相关 RPC |
| `pinocchio-upstream` | `dsh-pinocchio/upstream` | 溯流 · 证据墙（只读智能体逻辑溯源图谱与原型诊断台） | 隐藏全表面溯源入口并停用 Upstream RPC 与图谱存储 |
| `pinocchio-balance` | `dsh-pinocchio/balance` | 顶栏 DeepSeek 余额胶囊、峰谷倒计时、预警气泡与消费记账（集成改编自 [DeepSeek-Balance-Whale-Widget](https://github.com/MeteorNOX/DeepSeek-Balance-Whale-Widget)，MIT） | 隐藏右上角余额入口并停用后台余额轮询与消费记录 |

</details>

<details>
<summary><b>仓库结构概览（含交互试玩馆与预构建分块）</b></summary>

```text
dsh-pinocchio/
├── index.js                   # Host 入口：插件生命周期、183 个 RPC 分发与鉴权
├── build.mjs                  # esbuild 客户端构建脚本（主包 + 7 个按需懒加载分块）
├── cordis.patch.yml           # 10 个可开关 Cordis 组件注册清单
├── client.js                  # 预构建客户端主包（与 7 个 client-*.js 分块一并提交以支持免编译直装）
├── client-*.js                # shiki / katex / prism / toaster / workspace-manager / theme-light / ui-overlays
├── lib/                       # Host 模块（文件内核、缓存、依赖解析、PDF/Office、AI 治理、棱镜、溯流等）
├── src/                       # 客户端源码（core / ui / files / windows / preview / markdown / ai / desktop / supervisor / toaster / prism / upstream / chunks）
├── locale/                    # 中英文界面元信息与文案字典（zh.json / en.json）
├── scripts/                   # 架构与清单守卫及 Release 打包脚本
├── test/                      # Node 单元、契约与缓存集成测试（test/run.mjs）
├── docs/wiki/                 # 正式技术文档与 15 篇模块手册
├── docs/demo/                 # 零后端静态交互式试玩馆（支持 GitHub Pages，不打入 npm / Release 包）
├── docs/assets/               # README 双主题 Banner 与高清演示截图（不打入 npm / Release 包）
├── THIRD_PARTY_NOTICES.md     # 上游代码来源登记与完整开源许可文本
├── CONTRIBUTING.md            # 开发者指南、架构守卫与提交流程
├── SECURITY.md                # 本地权限边界说明与漏洞私密报告渠道
└── CHANGELOG.md               # 公开版本变更记录
```

> **开发提示**：修改客户端 `src/` 后，需运行 `npm run build:promote` 更新 `client.js` 与 7 个分块；修改 Host 端 `index.js` 或 `lib/` 后，必须**完整重启 DSH 进程**才会生效。详见 [CONTRIBUTING.md](CONTRIBUTING.md) 与 [Wiki 文档首页](docs/wiki/Home.md)。

</details>

<details>
<summary><b>已知限制与诊断日志排查</b></summary>

- **仅适配 Windows 10/11**：系统与 `.exe` 图标提取（`lib/shell-icon.ps1` 常驻 PowerShell 子进程）、缩略图、盘符导航、Office 路径探测与桌面壳交互均基于 Windows 实现，尚未适配 macOS / Linux。
- **未测试更早的 DSH 版本**：仅在 DeepSeek Harness `0.2.2-rc.5` 上开发与验证，不保证兼容更早版本的宿主 API。
- **Host 改动需完整重启**：受 Node.js ESM 模块缓存机制限制，修改 `index.js` 或 `lib/*.js` 后仅刷新前端页面不会生效。
- **本地缓存明文存放**：图标、图片缩略图、Office 首页快照、转换后的 PDF 与卡片 AI 摘要存放在本地 `cache/` 目录，可在「控制中心」查看体积并一键清理。
- **全局文件搜索界面待补全**：Host 已内置有界索引与搜索 RPC，桌面与文件面板尚未提供独立全盘搜索框（当前输入框支持当前目录即时过滤）。
- **大批量粘贴护栏待增强**：粘贴大量项目或向系统受保护目录操作时建议先核对目标路径。
- **审批边界**：AI 与总管涉及文件修改或会话执行的待审批请求均要求用户手动确认，绝不自动批准。

**诊断日志路径**：`%LOCALAPPDATA%\dsh-pinocchio\log.jsonl`（默认仅记录启动与错误事件；如需完整调试轨迹，可在启动 DSH 前设置 `DSH_FM_DEBUG_LOG=1` 或在数据目录下创建空文件 `debug-log` 后重启复现；提交 Issue 前请参照 [SECURITY.md](SECURITY.md) 脱敏本地路径与凭证）。

</details>

---

## 深入阅读与参与贡献

- [Wiki 文档首页](docs/wiki/Home.md) — 术语表、系统架构、通信边界与 15 篇模块手册
- [参与贡献指南（CONTRIBUTING）](CONTRIBUTING.md) — 本地开发环境联调、4 项架构守卫、格式化规则与提交流程
- [安全声明（SECURITY）](SECURITY.md) — 本地权限边界说明与负责任漏洞披露方式
- [更新日志（CHANGELOG）](CHANGELOG.md) — 公开版本功能与修复记录

---

## 上游致谢与开源许可

本项目的实现与以下开源项目及组件密不可分（完整版权声明、许可全文与逐文件移植清单见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)）：

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（MIT）— 宿主插件架构及对齐的原生对话、工具卡片与 UI Primitives 设计
- [DeepSeek-Balance-Whale-Widget](https://github.com/MeteorNOX/DeepSeek-Balance-Whale-Widget)（MIT，by [MeteorNOX](https://github.com/MeteorNOX)）— 余额模块（`pinocchio-balance`）核心来源：DeepSeek 余额双路查询、峰谷与节假日定价规则及定点小数消费记账逻辑
- [sql.js](https://github.com/sql-js/sql.js)（MIT）— 纯 WebAssembly SQLite 引擎，支撑通知中心、棱镜、溯流证据墙与 AI 会话摘要/用量账本持久化
- [Shiki](https://github.com/shikijs/shiki)（MIT）— 代码预览与 Markdown 代码块语法高亮引擎（捆绑于 `client-shiki.js`）
- [KaTeX](https://github.com/KaTeX/KaTeX)（MIT）— Markdown 与棱镜报道中的 LaTeX 数学公式渲染引擎（捆绑于 `client-katex.js`）
- [micromark](https://github.com/micromark/micromark) & [mdast-util-from-markdown](https://github.com/syntax-tree/mdast-util-from-markdown)（MIT）— CommonMark / GFM Markdown 解析管线（捆绑于 `client.js`）
- [@hyzyla/pdfium](https://github.com/hyzyla/pdfium)（MIT）与 [PDFium](https://pdfium.googlesource.com/pdfium/)（BSD-3-Clause）— 内置 WebAssembly PDF 首页渲染引擎
- `@deepseek-ai/libreoffice-kit`（MPL-2.0）— 复用宿主自带 LibreOffice 引擎实现 Office 文档首页渲染与 PDF 转换

本项目基于 [MIT License](LICENSE) 开源发布，Copyright (c) 2026 [1shero](https://github.com/1shero)。
