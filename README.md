<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/banner-light.png" />
  <img alt="匹诺曹桌面（DSH Pinocchio）— 在 DSH 中用熟悉的方式管理桌面文件和会话" src="docs/assets/banner-light.png" width="100%" />
</picture>

<br />

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Version: 0.7.8](https://img.shields.io/badge/version-0.7.8-10b981.svg)](CHANGELOG.md)
[![Windows 10/11](https://img.shields.io/badge/Platform-Windows%2010%2F11%20Only-0078d4.svg)](#1-分钟安装与使用)
[![DeepSeek Harness 0.2.2 / 0.3.0](https://img.shields.io/badge/DeepSeek%20Harness-0.2.2--rc.5%20%7C%200.3.0--rc.4-0969da.svg)](https://github.com/deepseek-ai/deepseek-harness)
[![CI](https://github.com/1shero/dsh-pinocchio/actions/workflows/ci.yml/badge.svg)](https://github.com/1shero/dsh-pinocchio/actions/workflows/ci.yml)
[![Bilibili 宣传视频](https://img.shields.io/badge/Bilibili-%E5%AE%A3%E4%BC%A0%E8%A7%86%E9%A2%91-fb7299?logo=bilibili&logoColor=white)](https://www.bilibili.com/video/BV1jQUvzNEJ5)

<p>
  <a href="https://www.bilibili.com/video/BV1jQUvzNEJ5"><b>B 站宣传视频</b></a> ·
  <a href="https://1shero.github.io/dsh-pinocchio/demo/"><b>在线交互试玩馆</b></a> ·
  <a href="#设计理念">设计理念</a> ·
  <a href="#五大核心能力">五大核心能力</a> ·
  <a href="#桌面窗口与多格式即时预览">桌面与文件基础</a> ·
  <a href="#1-分钟安装与使用">1 分钟安装</a> ·
  <a href="docs/wiki/Home.md">Wiki 手册</a> ·
  <a href="CONTRIBUTING.md">参与贡献</a>
</p>

</div>

> **DSH Pinocchio (`dsh-pinocchio`)** is a native desktop shell and cognitive AI workbench built inside [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness), designed around **bidirectional human–LLM impedance alignment**: compressing high-volume AI state, long sessions, and directories into human reading bandwidth with traceable source links, while turning repeatable prompts into visual desktop primitives right where your files live. Currently developed and tested exclusively on **Windows 10/11** against **DeepSeek Harness `0.2.2-rc.5` & `0.3.0-rc.2`–`rc.4`**; macOS, Linux, and earlier DSH versions have not been adapted or tested. Licensed under the MIT License.

---

### 设计理念

近年来随着大模型技术的日新月异，LLM 已经进化为高达百万 Token 的上下文吞吐能力和强大的推理能力的庞然大物。常言道“模型能力越强，harness会越来越薄”。但是、人脑的认知能力不会随之变强：**舒适并行记忆只有 1–7 项，高信息密度即时阅读上限约 100–300 字，视觉与空间识别远强于面对空白框从零回忆，且每一次组织输入本身都在消耗人脑上下文。** 换言之，人脑性能正在成为LLM使用过程中的瓶颈。

**匹诺曹桌面（DSH Pinocchio）** 在 DeepSeek Harness 内部种入一套原生桌面、多窗文件工作台与 9 个可独立开关的增强模块，从多个角度尝试为「人脑 ↔ LLM」做好**双向匹配**：

- **下行（LLM → 人脑）· 可追溯的降维压缩**：把多项目并发状态、几十轮长对话、整座目录与跨文件依赖，主动压缩并结构化进人脑的舒适带宽内。
- **上行（人脑 → LLM）· 降低使用摩擦**：在目录与文件原地开始工作，并把重复性、确定性的 Prompt，固化为图标、拖拽、语义布局等可见操作。

本项目处于极早期实验性开发阶段，欢迎建议、讨论，共同建设。

<details>
<summary><b>为什么叫「匹诺曹（Pinocchio）」？</b></summary>

在《木偶奇遇记》冒险的尾声，匹诺曹被吞入鱼腹中，与父亲重逢、并最终迎来新生。本插件正是建立于 DeepSeek Harness 内部的一套完整桌面与 AI 工作台——既暗合「身处鲸腹之中构建天地」的形态，也蕴含对AGI之路的美好祝愿。

</details>

> **快速体验：B 站实机宣传视频 & 零后端交互式试玩馆（无需安装即可体验）**
> - **B 站 4 分钟实机演示视频**：**[点击观看完整功能介绍（BV1jQUvzNEJ5）](https://www.bilibili.com/video/BV1jQUvzNEJ5)**
> - **在线交互试玩馆**（开启 GitHub Pages 后直接访问）：**[https://1shero.github.io/dsh-pinocchio/demo/](https://1shero.github.io/dsh-pinocchio/demo/)**
> - **本地离线试玩**：克隆仓库后直接用浏览器打开 [`docs/demo/index.html`](docs/demo/index.html)（全部 7 个演示页均为单文件零外链静态 HTML）。

<p align="center">
  <img src="docs/assets/demo-desktop.png" alt="匹诺曹桌面全貌：原生桌面与叠放、浮动工作区面板、多标签文件浏览器与多格式即时预览" width="100%" />
</p>

---

## 五大核心能力

### 1. 工作区总管与 AI 总管 · 全部工作区和会话在一个界面里一目了然

同时推进十几个目录、每个目录下又挂着多条对话和多层嵌套子智能体时，逐个点开看日志会显式地切换注意力焦点。而研究表明，多任务处理和频繁切换注意力会降低工作表现，并导致疲惫。此外，人脑对单个任务的上下文缓存通常只能保存几分钟，多任务处理时缓存命中率较低；加上跨会话的顶层规划与路由仍需人类把关，这是使用工作过程中“烧心”的原因之一。工作区总管把所有后台活跃进度收拢进一块三栏调度台，通过**自动简化与自动简报**把多项目信息流压缩到「扫一眼就能抓住主线与卡点」的密度，只在需要人类决策时弹出审批。

<p align="center">
  <img src="docs/assets/demo-workspace-manager.png" alt="工作区总管三栏视图：左侧 AI 总管简报与待处理审批、中间多工作区自动简化卡片、右侧会话预览与子智能体脉冲灯阵" width="100%" />
</p>

- **卡片自动简化（单卡 AI 摘要）**：自动把各工作区和主会话的长回复提炼为高密度结论，扫一眼卡片就能掌握十几个项目的最新进展，不必挨个点开长对话。
- **全工作区「工作日程（Workspace Schedule）」**：顶栏一键切至分钟级日 / 三天 / 周时间网格，支持一键切换「**横向转置分栏瀑布流（`⇄`）**」与周视图自定义隐藏星期（如 `5天工作日` 与就地临时展开）；未划章节的会话零 Token 即时还原并按用户消息细分块（自动折叠系统唤醒并保留 `[定时]`/`[Webhook]` 标识），已划章节的连续长会话自动聚合成多章复合时间块；配备 16 色无碰撞矿物色板 + 自定义颜色拾色器（WCAG 对比度自适应）、会话标题/工作区悬浮切换、双粒度日程清单（会话块 / 逐条消息）、筛选对齐迷你月历、Host 级永久排除规则，以及定向详情浮窗（可点击打开/右键引用涉及文件、直达原会话精确轮次并跨原生 Fork 双向同步章节）。
- **自动生成工作区/会话简报与子智能体诊断**：自动抽取最近轮次生成「**近期主线 / 已达成 / 待继续**」简报，并为子智能体提炼 3 行状态（**任务目标 / 已完成步骤 / 当前动作与卡点**），配合实时脉冲灯阵快速定位阻塞、等待与异常。
- **统一审批收件箱与跨区调度**：所有等待审批、计划确认与提问统一汇聚并支持原地确认（绝不越权自动批准）；支持跨工作区拖拽迁移会话、目录移动自动联动与孤儿会话清理，并内置可跨工作区/会话/子智能体引用的 **AI 总管对话（注：Chat 对话与长期记忆部分目前仍处于原型阶段）**。

<p align="center">
  <img src="docs/assets/demo-workspace-schedule.png" alt="全工作区工作日程：左侧迷你月历与跨月滚动清单、右侧日/三天/周分钟级时间网格、多章复合时间块与 Fork 共享定向详情浮窗" width="100%" />
</p>

> 体验与文档：[在线试玩工作区总管](https://1shero.github.io/dsh-pinocchio/demo/workspace-manager.html)（本地 [`workspace-manager.html`](docs/demo/workspace-manager.html)） · [在线试玩工作日程](https://1shero.github.io/dsh-pinocchio/demo/workspace-schedule.html)（本地 [`workspace-schedule.html`](docs/demo/workspace-schedule.html)） · [工作区总管与 AI 总管手册](docs/wiki/modules/workspace-manager.md)

---

### 2. AI 面板增强 · 匹配人脑带宽的长会话治理

对话一旦超过几十轮、单条回复动辄上千字，细节太多，不说人话，而有效信息却不多，需要人脑自行提炼。长期工作时往往 TL;DR（太长不看），直接看结果。审批就通过，决策就继续。旧会话看着头疼。回溯旧结论像大海捞针。增强后的 AI 面板把线性长对话改造成**按人脑舒适长度压缩、分块，并随时可看原文与Diff** 的结构化工作流，并让LLM帮你从众多关键词命中里筛选搜索结果。

<p align="center">
  <img src="docs/assets/demo-ai-panel.png" alt="AI 面板增强：单轮精简与自动阶段章节、书签抽屉大纲、整章累计净 Diff 与顺便问隔离浮窗" width="100%" />
</p>

- **消息精简与自动分章节（双层压缩）**：自动将历史长回复折叠为精简摘要（最新一轮默认保留原文，随时一键穿透回原文，分支会话通过血缘缓存零成本共享）；同时可以用LLM将数十轮扁平消息自动分块聚合成少数**阶段章节**（附精炼章题、章概、分块依据与整章累计净 Diff，支持在书签抽屉与时间线中按需微调边界）。
- **AI 强化搜索与章节上下文注入**：结合「本地毫秒级关键词初筛 + 轻量模型语义精排与兜底」，只记得模糊意思也能找回对应对话（按预算注入轮次摘要与改动文件，并通过轮号白名单防幻觉）；**每条命中结果都会自动带上所属阶段章节标题**，一眼看清它发生在哪个任务阶段，告别断章取义。
- **「顺便问（Sidechat）」隔离旁路**：想追问细节又怕污染主线时，可随时弹出继承当前上下文的独立分支浮窗；问完关窗即自动归档隐身，确认有价值的片段既能原文字块带回主对话，也能一键转正为独立会话标签页。
- **「待发消息（Held Messages）」多条暂存与松耦合提醒**：不想打断工作中的 AI 时，可用输入框上方「待发」胶囊或 `Alt+Enter` 随手暂存多条文本、`@` 引用与图片/文件（输入框非空自动切为「存入待发」，附件上限对齐 DSH 原生 50 MiB 单图 / 20 张 / 200 MiB 总图且通用文件与 0 字节文件不设额外上限）；数据独立持久化于本地目录（清理缓存不会误删），按「当前会话 / 本工作区 / 独立 / 全部」四标签页管理——即便会话或工作区改名、移动或删除，原条目仍自动转入「独立」可双击编辑（`Esc`/点外侧自动保存）并随时一键直发或忙碌时入队，AI 本轮结束后以温和胶囊脉冲轻提醒而不抢焦点。

> 体验与文档：[在线试玩 AI 面板](https://1shero.github.io/dsh-pinocchio/demo/ai-panel.html)（本地 [`ai-panel.html`](docs/demo/ai-panel.html)） · [AI 面板手册](docs/wiki/modules/ai.md)

---

### 3. 面包机 · 将重复性 LLM 调用抽象为「图标 + 拖拽」（原型）

在双向匹配中，面包机是**上行通道**的核心。探索未知前沿问题、开发项目依然属于开放式对话，但普通人日常使用中大量高频、重复、确定性的文件加工，如果每次都进聊天框，不仅要反复粘贴固定 Prompt，还会让上下文越聊越长浪费 Token，产完还得手动归档。面包机的设计想法是**让成熟 Prompt 从前台退居后台，将一次复杂的 LLM 调用抽象成「一个图标 + 一次拖拽」**——借助人脑最擅长的视觉识别与空间手势，最终目标是让普通人无需学写复杂而严谨的 Prompt 也能高效、稳定地调用 AI 能力。

<p align="center">
  <img src="docs/assets/demo-toaster.png" alt="面包机：将高频确定性 Prompt 封装为可拖拽图标卡片、武器轮快速投料与实时产出悬浮窗" width="100%" />
</p>

- **单次隔离执行与直落真实目录**：把已验证的确定性 Prompt 固化成独立卡片，每次投料都在隔离环境中单独执行、任务结束即释放一次性后台会话，产出直接落入真实目录——彻底消除上下文累积污染、Token 滚雪球与侧栏脏会话堆积。
- **双向拖拽投料与「武器轮」快选**：既能把文件拖到卡片上并发跑批，也能把卡片反向拖给文件或目录，或在拖文件时按住 `Shift` 呼出武器轮就地选卡（不兼容的扩展名自动置灰）；点开卡片即可实时观察思考与工具流、处理待审批请求，并直接预览或拖出产出文件。
- **目录自动监听与流水线护栏**：将面包机卡片绑定到任意文件夹，即可从手工批处理升级为无人值守的增量监听或定时自动化流水线；内置有向无环图(DAG)校验与运行时 **5 跳熔断器**，多级卡片串联接力时也绝不会陷入失控死循环。

> 体验与文档：[在线试玩面包机](https://1shero.github.io/dsh-pinocchio/demo/toaster.html)（本地 [`toaster.html`](docs/demo/toaster.html)） · [面包机手册](docs/wiki/modules/toaster.md)

---

### 4. 文件夹棱镜 · 用 LLM 改造传统窗口与文件夹布局（原型）

传统文件窗口几十年来只提供图标、列表、分栏等静态布局，面对陌生代码库或积灰资料夹，依然只能靠人脑逐个点开文件自行拼凑全貌、并通过空间记忆来调取文件。**棱镜的设计理念是用 LLM 直接增强传统文件窗口与文件夹布局本身**，将一个目录中的文件内容折射成一份现状简报或深度报道，并用报刊化的用报刊式的信息层级适配人脑阅读。

<p align="center">
  <img src="docs/assets/demo-prism.png" alt="文件夹棱镜：用多光谱 AI 语义布局增强传统文件夹窗口，提供目录简报与演进报道双视角" width="100%" />
</p>

- **目录简报布局（现状快照透镜）**：根据文件夹内容在文件窗口内一键将静态列表切换为结构化简报，直观呈现当前阶段、核心脉络、文件体积分布、Git 与文件演进时间线及重点文件导览，并支持按「项目推进 / 资料文献库 / 通用归档」或自定义语义列切换视角。
- **专属报道布局（深度演进透镜）**：面向持续迭代的项目或文献库，以新闻编辑部视角把目录变动与提交演进采写成主次分明的深度图文报道（支持多种刊物视角、数学公式与安全离线交互图表）；通过「AI 侦察选题 → 人工定稿台把关与增刊分流 → 采编与独立事实核查」把选题与尺度控制权留在人手。
- **确定性工程护栏与真实坐标穿透**：递归扫描、4 级格式白名单过滤（防模型死读二进制或巨型文件陷入循环）、跨刊期指纹去重（无实质增量拒绝凑数）、Token 预算预检与本地真实账本全由确定性代码兜底，且**不创建工作区、不在用户目录写入任何隐藏标记文件**；文中所有文件、代码块与 Diff 胶囊均经真实磁盘/Git 行号核验，点击即在右侧预览栏直达原文。

> 体验与文档：[在线试玩文件夹棱镜](https://1shero.github.io/dsh-pinocchio/demo/prism.html)（本地 [`prism.html`](docs/demo/prism.html)） · [文件夹棱镜手册](docs/wiki/modules/prism.md)

---

### 5. 溯流 · 用LLM辅助理解文本细节（原型）

阅读复杂代码、论文推导、架构文档或长篇文本时，之所以「10 步推导卡在第 6 步」，往往不是字面难懂，而是**缺少支撑这一步的前置依赖**（前文定义、跨文件调用链、基础假设或伏笔）。当前将选区扔进聊天框，AI 要么复述字面，要么盲猜读者基础、用黑话解释黑话，不得要领。**溯流把“追查前置背景”做成了标准化的流程**：借助智能体的跨文件检索能力，每次提供 **2–5 个紧邻前置节点**，让你只顺着**自己真正卡壳的那 1–2 条支流**逐层向上深挖，直到接通已知概念或原文铁证，最后一键「沿已探索路径重串原点」。

<p align="center">
  <img src="docs/assets/demo-upstream.png" alt="溯流证据墙：二维因果图谱按需向上下钻、SpecGuard 原文行号硬核验与单卡精读双视图" width="100%" />
</p>

- **证据墙与可选红线审计**：提供二维证据墙画布与单卡精读双视图，将上游拆解为「原文铁证 / 前置概念 / 基础假设 / 语境目的」四类清晰边界，每次只展开 2–5 张紧凑节点卡；需要严抠逻辑时，可手动开启「红线严谨审计」专门排查隐含前提、概念漂移与推导跳步。
- **全表面划词触发与严格只读隐身 Agent**：在代码、Git Diff、Markdown、长纯文本、AI 回复或棱镜报道中划词即可零确认建墙；每面墙绑定一个严格只读的隐身智能体自主跨文件顺藤摸瓜，全程不弹审批窗打断阅读、不污染常规会话列表，同墙继续深挖还能热复用上下文。
- **SpecGuard 防幻觉坐标硬核验与零 Token 复盘**：确定性代码强制校验每条本地铁证的真实路径边界、起止行号与原文切片（摘录与原文不符自动替换，未核实节点一律降级，绝不生成假超链接），点击直达原阅读窗精确行号；历史证据墙独立持久化于本地数据库，重开复盘零 Token。

> 体验与文档：[在线试玩溯流证据墙](https://1shero.github.io/dsh-pinocchio/demo/upstream.html)（本地 [`upstream.html`](docs/demo/upstream.html)） · [溯流证据墙手册](docs/wiki/modules/upstream.md)

---

## 桌面、窗口与多格式即时预览

除以上 5 大 AI 增强模块外，匹诺曹桌面自带一套轻量、顺手的桌面与文件工作台底座（也可在插件管理器中关闭上述可选组件，仅将其当作轻量文件桌面使用）：

| 能力领域 | 核心特性简述 | 详细手册 |
| :--- | :--- | :--- |
| **Finder Pro 文件管理** | 图标网格 / 行内展开列表 / Miller 多级分栏三视图、窗内多标签跨窗拖合、多选批量重命名、ZIP/7z/tar 免解压预览与安全解压、外部拖入快拷、可取消进度窗与本地回收站；搭配全局共享的**文件停放区（Dock，随面包机组件提供）**，支持跨窗口暂存、默认复制拖出与历史找回。 | [文件工作台](docs/wiki/modules/files.md) · [核心机制](docs/wiki/modules/core.md) |
| **多格式即时预览** | 单击零切换预览纯文本、GFM Markdown（KaTeX 公式 + Shiki 高亮）、图片、压缩包、Git Diff；PDF 采用内置 WASM PDFium 首页渲染与 Range 流式阅读器；Office 复用宿主 LibreOfficeKit。 | [多格式预览](docs/wiki/modules/preview.md) · [Markdown 渲染](docs/wiki/modules/markdown.md) |
| **统一通知中心** | 实时汇总文件进度、面包机/棱镜任务与后台未打开会话的 AI 新回复；**自动将后台 AI 长回复精简为至多 3 句结构化结论与状态提醒**（短回复直通不耗模型，点卡直达原会话），超时自动归档至通知中心抽屉与本地 SQLite。 | [子系统机制](docs/wiki/subsystems.md) · [UI 基础层](docs/wiki/modules/ui.md) |

> 在线体验桌面与多栏文件工作台：[桌面交互试玩](https://1shero.github.io/dsh-pinocchio/demo/desktop.html)（本地 [`desktop.html`](docs/demo/desktop.html)）

---

## DeepSeek 余额与峰谷记账（可选 `pinocchio-balance`）

> **第三方代码集成声明与致谢**：本可选模块的核心逻辑（双路余额查询、北京时间工作日峰谷与节假日全天谷价规则、定点小数记账、余额校正与近 30 天消费统计）集成并改编自 **[MeteorNOX](https://github.com/MeteorNOX)** 开源的 **[DeepSeek-Balance-Whale-Widget](https://github.com/MeteorNOX/DeepSeek-Balance-Whale-Widget)**（MIT 许可，基准 commit `5247dd6`；移除了桌宠形象、提示音与交互气泡库，改写为顶栏右上角胶囊入口），特此致谢。详细移植文件清单与原许可全文见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

开启 `pinocchio-balance` 后，桌面顶栏右上角会挂载轻量余额胶囊，支持 API Key 与宿主账号双路查询、峰谷优惠实时倒计时、后台按轮次记账、预警/预算提醒与消费明细图表弹窗；如不需要，可在 DSH 插件管理器中随时关闭该组件（详见 [余额模块手册](docs/wiki/modules/balance.md)）。

---

## 1 分钟安装与使用

> **平台与版本兼容性声明（重要）**
> - **仅支持 Windows（尚未适配 macOS / Linux）**：本插件目前**仅在 Windows 10 / Windows 11 上完成开发与测试，尚未针对 macOS 或 Linux 进行适配与验证**（系统与 `.exe` 图标提取、缩略图管线、盘符导航、路径处理与桌面壳交互均基于 Windows 实现）。欢迎熟悉 macOS / Linux 的开发者通过 Issue 或 PR 一起完善跨平台适配。
> - **DeepSeek Harness 版本要求**：本插件双版本兼容并已实机验证于 **DeepSeek Harness `0.2.2-rc.5` 与 `0.3.0-rc.2`～`0.3.0-rc.4`** 的插件与宿主契约，**未对更早版本的 DSH 进行兼容性测试**；若在旧版 DSH 上遇到加载失败或接口不兼容，请先将 DSH 升级至 `0.2.2-rc.5` 及以上版本。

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

1. 前往 [GitHub Releases](https://github.com/1shero/dsh-pinocchio/releases) 下载最新压缩包（例如 `dsh-pinocchio-v0.7.8.zip`），将其解压到一个本地父目录（例如 `D:\Plugins\`）——压缩包内已自带顶层目录 `dsh-pinocchio-0.7.8\`，解压后即得到直接包含 `package.json` 的目录 `D:\Plugins\dsh-pinocchio-0.7.8\`（请勿先建同名文件夹再解压，以免出现双层嵌套）。
2. 将**直接包含 `package.json` 的目录路径**交给 DSH 中的 AI 助手，请它调用 `plugin_manager` 的 `install_bundle` 安装该目录；或参照解压目录内附带的 `INSTALL.md` 手动安装。
3. **完整退出并重新启动 DSH**。

### 打开桌面、升级与卸载

- **打开桌面**：重启完成后，点击 DSH 左侧边栏的桌面图标，或按下全局快捷键 `Ctrl + Alt + E`。
- **升级（重要：切勿先装后禁）**：不同副本注册同一套 `/api/pinocchio/*` 路由，**不能同时启用**。请按顺序：① 插件管理器中**禁用**旧版 → ② 安装新版 → ③ **完整退出并重启 DSH** → ④ 确认正常后再删除旧版目录。
- **卸载**：在插件管理器中禁用并移除 `dsh-pinocchio` 后完整重启；如需彻底清理本地运行数据、配置与日志，删除 `%LOCALAPPDATA%\dsh-pinocchio\` 即可。

---

## 技术参考与排查（展开查看）

<details>
<summary><b>可独立开关的 9 个组件（cordis.patch.yml）</b></summary>

`cordis.patch.yml` 在宿主中注册了以下 9 个 Cordis 组件条目，可在 DSH 插件管理器中按需单独启用或禁用：

| 组件 ID | 包导出入口 | 职责说明 | 关闭后的表现 |
| :--- | :--- | :--- | :--- |
| `pinocchio` | `dsh-pinocchio` | 主插件：桌面、多窗口、文件内核、本地回收站与通知中心 | 整个桌面入口与核心面板消失 |
| `pinocchio-thumbs` | `dsh-pinocchio/thumbs` | 图片缩略图与系统/EXE 图标提取管线 | 文件与桌面图标回退为内置矢量字形 |
| `pinocchio-preview` | `dsh-pinocchio/preview` | 右侧多格式文件预览栏（文本/代码/Markdown/图片/PDF/Office/归档） | 工具栏隐藏预览切换按钮，Host 拒绝预览请求 |
| `pinocchio-ai` | `dsh-pinocchio/ai` | 窗口内嵌 AI 对话面板、长会话治理、时间线、顺便问浮窗与待发消息 | 隐藏 AI 面板按钮与输入框，窗口退化为纯文件管理器 |
| `pinocchio-workspace-manager` | `dsh-pinocchio/workspace-manager` | 工作区总管三视图、全工作区工作日程（时间网格 + 横向转置瀑布流）、态势监控预览栏与 AI 总管面板 | 隐藏工作区总管入口，文件/AI/预览功能不受影响 |
| `pinocchio-toaster` | `dsh-pinocchio/toaster` | 面包机批量 AI 处理工作台与文件停放区（Dock） | 隐藏右侧停放区与文件右键面包机投递菜单 |
| `pinocchio-prism` | `dsh-pinocchio/prism` | 文件夹棱镜（目录简报与专属报道）及 SQLite 账本 | 隐藏工具栏棱镜按钮，停用棱镜角标与相关 RPC |
| `pinocchio-upstream` | `dsh-pinocchio/upstream` | 溯流（只读智能体逻辑溯源图谱与原型诊断台） | 隐藏全表面溯源入口并停用 Upstream RPC 与图谱存储 |
| `pinocchio-balance` | `dsh-pinocchio/balance` | 顶栏 DeepSeek 余额胶囊、峰谷倒计时、预警气泡与消费记账（集成改编自 [DeepSeek-Balance-Whale-Widget](https://github.com/MeteorNOX/DeepSeek-Balance-Whale-Widget)，MIT） | 隐藏右上角余额入口并停用后台余额轮询与消费记录 |

</details>

<details>
<summary><b>仓库结构概览（含交互试玩馆与预构建分块）</b></summary>

```text
dsh-pinocchio/
├── index.js                   # Host 入口：插件生命周期、193 个 RPC 分发与鉴权
├── build.mjs                  # esbuild 客户端构建脚本（主包 + 7 个按需懒加载分块）
├── cordis.patch.yml           # 9 个可开关 Cordis 组件注册清单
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
- **未测试更早的 DSH 版本**：仅在 DeepSeek Harness `0.2.2-rc.5` 与 `0.3.0-rc.2`～`0.3.0-rc.4` 上开发与实机验证，不保证兼容更早版本的宿主 API。
- **Host 改动需完整重启**：受 Node.js ESM 模块缓存机制限制，修改 `index.js` 或 `lib/*.js` 后仅刷新前端页面不会生效。
- **本地缓存明文存放**：图标、图片缩略图、Office 首页快照、转换后的 PDF 与卡片 AI 摘要存放在本地 `cache/` 目录，可在「控制中心」查看体积并一键清理。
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
