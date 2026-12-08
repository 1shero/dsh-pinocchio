# 第三方代码声明

本仓库包含移植自上游开源项目的代码，并在预构建前端产物（`client.js`、`client-shiki.js`、`client-katex.js`，构建时已去除内联注释）及离线发行包（`vendor/`）中捆绑分发了若干 MIT / BSD-3-Clause 开源库。按各许可证要求，本文件保留全部相关项目的原始版权声明、来源登记与许可全文，并随本仓库及每次发行包一并分发。

## 来源

- 项目：DeepSeek Harness
- 仓库：https://github.com/deepseek-ai/deepseek-harness
- 许可：MIT
- 跟踪版本：`master`（每次复制时在下方表格登记当次 commit sha）

## 许可全文

```
MIT License

Copyright (c) DeepSeek

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 运行时依赖：Office 预览

- 组件：@deepseek-ai/libreoffice-kit（DSH 运行时自带的 LibreOffice 引擎）
- 许可：**MPL-2.0**（LibreOffice 官方许可）
- 用途：lib/office.js 通过它把 doc/docx/ppt/pptx/xls/xlsx 的首页渲染为 PNG
- 分发：不在本仓库内，直接复用 DSH 安装目录中的引擎；找不到时 Office 预览不可用

## 运行时依赖：PDF 预览

PDF 预览使用 PDFium 的 WebAssembly 构建，以 npm 依赖形式随发行包一起分发（不打进
`client.js`，只有第一次预览 PDF 时才加载）。

### @hyzyla/pdfium

- 项目：pdfium（TypeScript/JavaScript 封装）
- 仓库：https://github.com/hyzyla/pdfium
- npm：`@hyzyla/pdfium`（版本见 `package.json`）
- 许可：MIT
- 使用范围：`lib/pdf.js` 通过它渲染 PDF 首页；发行包内 `vendor/@hyzyla/pdfium`
  为该包的原始分发内容（已裁掉与本仓库无关的 browser / cdn / worker 变体）

### PDFium

- 项目：PDFium（Chrome 内置的 PDF 引擎，Google 与 Foxit 维护）
- 仓库：https://pdfium.googlesource.com/pdfium/
- 许可：BSD-3-Clause
- 分发形式：编译为 `pdfium.wasm`，随上述 npm 包一起分发（完整 `LICENSE.md` 随 `vendor/@hyzyla/pdfium` 保留）

## 运行时依赖：SQLite 持久化存储（`sql.js`）

- 项目：sql.js（SQLite 的纯 WebAssembly 构建）
- 仓库：https://github.com/sql-js/sql.js
- npm：`sql.js`（版本见 `package.json`）
- 许可：MIT（底层 SQLite 引擎为 Public Domain）
- 使用范围：`lib/ai-turn-summary-store.js`、`lib/notification-store.js`、`lib/prism-store.js`、`lib/upstream-store.js` 经 `lib/vendor-resolve.js` 加载；离线发行包内随 `vendor/sql.js/` 分发（含 `sql-wasm.js`、`sql-wasm.wasm` 与原始 `LICENSE`）

### 许可全文

```
MIT license

Copyright (c) 2017 sql.js authors (see AUTHORS)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 前端捆绑依赖：代码语法高亮（Shiki）

- 项目：Shiki（`shiki`、`@shikijs/engine-javascript`、`@shikijs/engine-oniguruma` 及其内置 TextMate 语言语法与主题）
- 仓库：https://github.com/shikijs/shiki
- npm：`shiki`、`@shikijs/engine-javascript`、`@shikijs/engine-oniguruma`（版本见 `package.json`）
- 许可：MIT
- 分发形式：通过 `build.mjs` 打包进预构建懒加载分块 `client-shiki.js`，用于代码预览与 Markdown 代码块语法高亮

### 许可全文

```
MIT License

Copyright (c) 2021 Pine Wu
Copyright (c) 2023 Anthony Fu <https://github.com/antfu>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 前端捆绑依赖：LaTeX 数学公式渲染（KaTeX）

- 项目：KaTeX
- 仓库：https://github.com/KaTeX/KaTeX
- npm：`katex`（版本见 `package.json`）
- 许可：MIT
- 分发形式：通过 `build.mjs` 打包进预构建懒加载分块 `client-katex.js`，用于 Markdown 与棱镜报道中的 LaTeX 行内/块级公式渲染

### 许可全文

```
The MIT License (MIT)

Copyright (c) 2013-2020 Khan Academy and other contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 前端捆绑依赖：Markdown / GFM 解析（micromark & mdast）

- 项目：`micromark`、`micromark-extension-gfm`、`mdast-util-from-markdown`、`mdast-util-gfm`（及其相关 unified / syntax-tree 子包）
- 仓库：https://github.com/micromark/micromark / https://github.com/syntax-tree/mdast-util-from-markdown
- npm：`micromark`、`micromark-extension-gfm`、`mdast-util-from-markdown`、`mdast-util-gfm`（版本见 `package.json`）
- 许可：MIT
- 分发形式：通过 `build.mjs` 打包进预构建主包 `client.js`，用于对话流、预览栏与卡片视图的 CommonMark / GFM Markdown 解析

### 许可全文

```
(The MIT License)

Copyright (c) Titus Wormer <tituswormer@gmail.com>

Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the
'Software'), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED 'AS IS', WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,
TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

## 来源：DeepSeek-Balance-Whale-Widget

- 项目：`DeepSeek-Balance-Whale-Widget`（`dsh-whale-widget` v0.4.2）
- 仓库：https://github.com/MeteorNOX/DeepSeek-Balance-Whale-Widget
- 许可：MIT
- 移植基准：commit `5247dd6`
- 说明：余额查询、峰谷时段判断、定点小数记账、余额校正与消费记录面板功能参考并移植自该插件（已去除桌宠形象、提示音及交互气泡库，改写为顶栏右上角入口并适配 `dsh-pinocchio` 组件开关）。

### 许可全文

```
MIT License

Copyright (c) 2026 MeteorNOX

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 已移植的文件

| 本仓库路径 | 上游路径 | 上游 commit | 备注 |
|---|---|---|---|
| `lib/balance-accounting.js` | `DeepSeek-Balance-Whale-Widget/lib/accounting.mjs` | `5247dd6` | 定点小数记账与对账逻辑，补充可选 `now` 参数 |
| `lib/balance-service.js` | `DeepSeek-Balance-Whale-Widget/lib/index.js` | `5247dd6` | 改编双路余额查询、峰谷与 2026 节假日规则、`session/event` 记账及 `$DSH_HOME/.dshw-usage*.json` 只读迁移，适配 Host `DATA_DIR` 存储与 `pinocchio-balance` 组件开关 |
| `src/desktop/balance-helpers.js` / `balance-modals.js` / `balance-widget.js` | `DeepSeek-Balance-Whale-Widget/assets/whale-widget.js` | `5247dd6` | 提取并改编峰谷倒计时、提醒评估、消费记录图表/弹窗与记账选项菜单，挂载至桌面顶栏右上角并去除桌宠、提示音及交互气泡库 |
| `src/ai/dsh-primitives.js` | `deepseek-harness/packages/client/ui-primitives/src/icons/index.tsx`、`ui-chat/src/client/chat/ChatGroupSeat.tsx`、`RunningWhaleTail.tsx`、`ui-conversation/src/client/skeleton/InputBar.tsx`、`ui-tool/src/client/tool/models/primitive-labels.ts` | `4b399c39` | 优先复用运行时 `@deepseek-ai/dsh-client-ui-primitives`（含 `CodeBlock`/`DiffBlock`/`TerminalBlock`/`WebBlock`/`ReadBlock`/`SearchBlock`/`ImageLightbox`/`FileTypeIcon`/`LinkIconMedium`）与 `#dsw-icon-*` 文档 sprite，并移植原生图标映射、鲸鱼尾路径与中文卡片标签（TSX → h() 手写转译） |
| `src/ai/group-body.js` | `deepseek-harness/packages/client/ui-chat/src/client/chat/use-process-scroll.ts`、`use-scroll-follow.ts`、`ChatGroupSeat.module.css` | `4b399c39` | 移植限高滚动、24px 边缘淡出与流式吸底跟随状态机（TS → 纯函数 ESM） |
| `src/ai/native-rows.js` | `deepseek-harness/packages/client/ui-tool/src/client/tool/models/tool-call-model.ts`、`terminal-card-model.ts`、`control-details-model.ts`、`detail-model-shared.ts`、`ui-chat/src/client/chat/token-format.ts`、`turn-trigger.ts`、`message-chrome.ts`、`conversation-nodes/turn-tail.ts` | `4b399c39` | 扩展原生工具名分类/标题映射、终端退出码解析、回合 Token 明细与缓存命中率格式化、TurnTrigger 通知归类/时钟与子智能体/协调工具结构化详情模型 |
| `src/ai/queue-dock.js` | `deepseek-harness/packages/client/ui-conversation/src/client/queue/QueueDock.tsx`、`QueueDock.module.css`、`skeleton/InputBar.tsx` | `4b399c39` | 移植输入框上方 QueueDock（单条直显、多条折叠、编辑/撤回/插话）与发送/停止主按钮状态机（TSX → h() 手写转译） |
| `src/ai/rows-view.js` / `conversation.js` | `deepseek-harness/packages/client/ui-chat/src/client/chat/TurnTriggerNodeView.tsx`、`conversation-nodes/message.ts`、`inbox.ts`、`ui-tool/src/client/tool/components/ToolDetails.tsx`、`ui-deliverables/src/present-open.ts`、`ui-attachment/src/MessageImage.tsx` | `4b399c39` | 移植子智能体/外部通知 TurnTrigger 卡片、`ToolDetails` 结构化详情卡、多文件交付卡片与图片画廊/原图灯箱布局（TSX → h() 手写转译并适配磨玻璃主题） |
| `src/markdown/render.js` / `view.js` | `deepseek-harness/packages/client/ui-primitives/src/markdown/file-link.ts`、`LinkIcon.tsx`、`CodeBlock.tsx` | `4b399c39` | 移植本地文件链接解析与前置 SVG 图标、Markdown 图片本地路径映射及原生 `CodeBlock`/`ImageLightbox` 复用包装 |

## 移植时必须遵守

1. 每个复制来的文件头保留上游版权行与来源路径，例如：

   ```js
   // Ported from deepseek-harness packages/client/ui-chat/src/client/conversation-nodes/assistant.ts
   // Copyright (c) DeepSeek — MIT. See THIRD_PARTY_NOTICES.md.
   ```

2. 在上表登记：本仓库路径、上游路径、上游 commit sha。
3. 修改过的文件在备注里写明改动性质（如"TSX → h() 手写转译"）。
4. 不要移除本文件中的许可全文。
