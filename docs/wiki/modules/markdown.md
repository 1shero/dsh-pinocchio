# markdown/ 与代码高亮、数学公式渲染

> [src/markdown/](../../../src/markdown/)（共 **12** 个模块）与 [src/chunks/shiki.js](../../../src/chunks/shiki.js)、[src/chunks/katex.js](../../../src/chunks/katex.js) 归属架构 Layer 0，为全应用（`ai`、`preview`、`supervisor`、`toaster`、`ui`）提供统一的 Markdown 流式修复、GFM + KaTeX 解析渲染、代码高亮、大文件虚拟化滚动与本地文件链接导航。

---

## 1. 模块组成与双端垫片设计

### 1.1 12 个 `src/markdown/` 模块 + 2 个引擎分块

| 模块 | 核心职责 |
| :--- | :--- |
| [stream-repair.js](../../../src/markdown/stream-repair.js) | 无 DOM、纯函数：按空行分块（`splitMarkdownBlocks`）、仅闭合尾部未完成语法（`repairStreamingMarkdown`）及已完成块缓存（`createMarkdownBlockCache`） |
| [pipeline.js](../../../src/markdown/pipeline.js) | 集成 `mdast-util-from-markdown` + GFM + `math.js` 公式保护/还原，提供 `parseMarkdown`、`parseMarkdownStreaming`、`createStreamingMarkdownParser` 与 `firstCodeLanguage` |
| [math.js](../../../src/markdown/math.js) | 共享 KaTeX MathML 引擎工厂 `createMathEngine`、文本数学切分 `splitTextWithMath`、AST 保护/还原与 `<math>` 渲染原语 |
| [katex-runtime.js](../../../src/markdown/katex-runtime.js) / [katex-runtime.browser.js](../../../src/markdown/katex-runtime.browser.js) | 双端垫片：Node 测试直接 `import katex`；浏览器打包通过 `build.mjs` alias 切换至 `.browser.js`，仅从 `globalThis.__fmMathRuntime__` 读取异步装载的 `client-katex.js` |
| [highlight.js](../../../src/markdown/highlight.js) | `createHighlighter({ chunkLoader })` 与 `normalizeLanguage(lang)`，支持 18 种语言高亮与自动明暗主题 |
| [shiki-runtime.js](../../../src/markdown/shiki-runtime.js) / [shiki-runtime.browser.js](../../../src/markdown/shiki-runtime.browser.js) | 双端垫片：Node 测试直接加载 `shiki/core` + `@shikijs/engine-oniguruma`；浏览器构建 alias 至 `.browser.js`，完全委派 `chunkLoader.loadChunk('shiki')` |
| [render.js](../../../src/markdown/render.js) | `renderTree(tree, h, options)` 把 mdast 转为 React 节点；含本地文件链接/行号解析（`parseFileLink`）、链接图标分类、宽表标记与图片 URL 解析 |
| [virtual-code-layout.js](../../../src/markdown/virtual-code-layout.js) | 无 DOM 纯算术层：`VirtualCode` 的 CJK/Emoji/Tab 列宽与行高估算、O(N) 实测偏移合并、二分可视窗口计算与缩放锚点保持 |
| [view.js](../../../src/markdown/view.js) | `createMarkdownView`：绑定流键 LRU 解析缓存、复用宿主 `uiPrimitives.CodeBlock`/`ImageLightbox`、提供 `VirtualCode` 与 `quickLineHtml` 及兜底渲染器 |
| [provider.js](../../../src/markdown/provider.js) | `createMarkdownProvider({ h, view, trace })`：上层唯一消费端口，屏蔽引擎缺失/抛错风险，安全退化为 `<pre>` 纯文本 |
| [src/chunks/shiki.js](../../../src/chunks/shiki.js) / [src/chunks/katex.js](../../../src/chunks/katex.js) | 独立 ESBuild 引擎分块入口（`isEngine: true`），产出 `client-shiki.js` 与 `client-katex.js` 并由 `/api/pinocchio/bundle/<name>.js` 按需拉取 |

---

## 2. 流式修复、解析与数学公式（KaTeX MathML）

### 2.1 `stream-repair.js` & `pipeline.js`

- **`splitMarkdownBlocks(text)`**：按空行切分段落级块，遇到围栏代码块（```` ``` ```` / `~~~`）内部或紧随缩进续行/列表项时不切分；除最后一块外其余均标记 `complete: true`；
- **`repairStreamingMarkdown(text)`**：只修补最后一个未完成块的尾部语法：
  1. **未闭合代码栅栏**：补全对应数量与字符的闭合栅栏，并返回 `fence: { marker, length, lang, hasBody }` 供 `CodeBlock` 在尚无内容行时显示「代码生成中…」占位；
  2. **未闭合行内加粗 `**` / 链接 `[text](url`**：在跳过反引号代码片段与转义字符后补齐 `**` 或 `]` / `)`；
  3. **未完整 GFM 表格**：对仅有表头行或半输入分隔行的末尾表格自动合成匹配列数与对齐方向的分隔行（不碰已完成表格）；
- **`createStreamingMarkdownParser()`**：结合 `createMarkdownBlockCache` 复用所有已完结块的 `mdast` 子树，只重新解析最后一个开放块，返回 `stats: { blocks, completedBlocks, reusedBlocks, parsedBlocks }`。

### 2.2 `math.js`（零字体静态体积的原生 MathML）

- **设计要点**：统一以 `KATEX_BASE_OPTIONS = { output: 'mathml', throwOnError: false, strict: 'ignore', trust: false }` 输出原生 MathML，由 Chromium/Electron 直接排版并自动继承 `currentColor` 明暗色，**不发射任何 `.woff2` 字体资产**；
- **LaTeX 保护与防误伤货币**：
  - `protectMarkdownMath(source)` 在进入 CommonMark 解析前扫描围栏/行内代码之外的 `$$...$$` 与 `$...$`，暂存为私用区哨兵（`\uE000FMMATH...`），防止 `\ `、`\{`、`*`、`_` 被 Markdown 吃掉，随后由 `restoreMathInMdast(tree, stash)` 还原为 `math` / `inlineMath` 节点；
  - `splitTextWithMath(text)` 遵守货币安全边界（保留 `$100 to $200`、`\$` 等普通价格表达式不被误判为公式）；
- **异步水合通知**：`createMathEngine({ chunkLoader })` 在首次遇到公式时触发 `chunkLoader.loadChunk('katex')`（未就绪前显示 `.fm-math-pending` 原文占位），加载完或热更新失效时通知 [src/app.js](../../../src/app.js) 触发重渲染水合。

---

## 3. 树渲染、本地文件链接与语法高亮

### 3.1 `render.js`（mdast → React）

- **节点覆盖**：标题（限 3 级 `fm-ai-h1..h3`，附带 `data-md-heading` slug 供 `#anchor` 跳转）、段落（独占 `$$...$$` 段落升级为块级公式）、有序/无序/任务列表、引用、分隔线、GFM 表格、行内加粗/斜体/删除线/代码、换行、链接与图片；原始 `html` 节点直接丢弃；
- **宽表与行内文件引用**：
  - ≥4 列宽表自动附加 `.fm-ai-table-wide`、`data-table-columns` 与 `--fm-table-columns` CSS 变量允许在气泡内独立横向滚动；
  - 当传入 `options.resolveFileMention` 时，匹配本地路径的 `inlineCode` 可渲染为带图标的可点击按钮（`.fm-ai-file-mention`）；
- **本地文件链接解析（`parseFileLink` & `classifyLinkPath`）**：
  - 识别相对路径、根路径、Windows 盘符与 `file://` URL，并提取 `#L12`、`#L12-L20` 或 `:12` 行号后缀；
  - 依据 `CODE_LINK_EXTS` / `IMAGE_LINK_EXTS` / `DOC_LINK_EXTS` / 目录尾斜杠分类为 `code` / `image` / `document` / `folder` / `other`，优先使用宿主 `uiPrimitives.LinkIconMedium`（兜底 `renderLinkIconFallback`）；点击时强制 `preventDefault()` 并回调 `onOpenFile(path, line)`，防止 Electron/WebView 发生黑屏整页跳转；
- **图片解析（`resolveMarkdownImageUrl`）**：放行 `http/https/data/blob`；本地路径转为 `api/file?path=...`，且 `view.js` 的 `MarkdownImage` 在加载失败或缺失 `baseURI` 时会自动降级调用 `rpc('preview', { path })` 取回 base64 展示，点击通过宿主 `uiPrimitives.ImageLightbox`（或带独立事件隔离的兜底灯箱）查看大图。

### 3.2 `highlight.js`（Shiki 懒加载引擎）

- **支持语言（18 种）**：`javascript`、`typescript`、`json`、`bash`、`python`、`markdown`、`html`、`css`、`yaml`、`diff`、`powershell`、`ini`、`java`、`c`、`cpp`、`csharp`、`go`、`rust`；`normalizeLanguage` 映射常见别名（如 `js/jsx/mjs/cjs`、`ts/tsx`、`sh/zsh`、`py`、`md`、`yml`、`patch`、`ps1/ps/pwsh`、`cfg/conf/properties`、`cs`、`c++/cc/cxx/hpp/hxx`、`rs`、`golang`）；不在列表内返回 `''` 并回退纯文本；
- **主题跟随、实例级 LRU 缓存与浏览器帧预算调度**：默认根据 `.fm-root[data-fm-appearance]` / `prefers-color-scheme: dark` 在 `github-light` / `github-dark` 间选择，支持显式覆写；每个 `createHighlighter` 实例内置有界 HTML LRU 缓存（默认 `HIGHLIGHT_CACHE_LIMIT = 200` 条、单块上限 `32768` 字符，零模块级可变状态），在 `shiki` 分块热更新失效回调与 `dispose()` 时同步清空；浏览器端（`window.requestAnimationFrame` 可用时）将冷块高亮纳入协同帧预算队列（`HIGHLIGHT_FRAME_BUDGET_MS = 6ms`，每帧至少处理 1 块并对并发同键去重），避免长会话跨章节跳转一次性挂载 12+ 代码块时在同一微任务批次阻塞主线程；Node 单测环境无 `requestAnimationFrame` 时保持同步直跑；订阅 `chunkLoader.subscribeInvalidation('shiki', ...)` 在分块热更新后重置高亮器 promise。

---

## 4. `view.js`、`VirtualCode` 与 `provider.js` 契约

### 4.1 `createMarkdownView` 缓存与三级降级链

- **流键 LRU 缓存**：默认最多缓存 `MARKDOWN_CACHE_LIMIT = 24` 个流（[src/app.js](../../../src/app.js) 在真实应用中注入 `markdownCacheLimit: 96` 以覆盖长会话跨章节回访）；超过 `MARKDOWN_CACHE_MAX_TEXT = 128 KiB` 的大文档直接跳过缓存走无状态渲染。传入 `{ sessionId, messageId, blockIndex, streaming }`（`messageKey`/`index` 为别名）按会话消息块复用增量解析器；无身份调用（如预览面板）按精确文本或“前一次文本是新文本前缀”复用。若检测到文本回退/替换，自动重置解析器并记 `resyncs += 1`；
- **三级异常兜底**：流式块缓存失败 → 无状态 `parseMarkdownStreaming` → 内置 CommonMark 子集渲染器 `renderMarkdownLegacy`，确保畸形输入绝不打断 React 渲染树；
- `resetMarkdownCache(sessionId?)` 支持按切换/删除的会话局部清理或全局清空；`markdownCacheStats()` 输出 `{ entries, limit, disposed, sessions }`。

### 4.2 `CodeBlock` 与 `VirtualCode` 大文件虚拟化

| 代码规模 / 条件 | 渲染通道 | 说明 |
| :--- | :--- | :--- |
| 普通代码块（`<= 20,000` 字符、非 `forceVirtual`、无 `enableLineAttr`/未闭合空代码占位） | 优先 `uiPrimitives.CodeBlock` | 与 DSH 原生一致的标题栏、换行与复制按钮 |
| 需精确 `data-line` / 溯流行高亮且 `<= 20,000` 字符 | Shiki HTML + `injectDataLinesIntoShikiHtml` | 为 Shiki `<span class="line">` 注入 `data-line` 与 `.is-upstream-line-hit` |
| 大文件（`> 20,000` 字符）或 `forceVirtual: true` | `VirtualCode` 虚拟滚动列表 | 标题附加 `· 大文件`；不依赖异步 Shiki，复制按钮仍复制完整原始 `props.code` |

**`VirtualCode` 与 `markdown/virtual-code-layout.js` 核心算法**：

| 常量 | 数值 | 用途 |
| :--- | :--- | :--- |
| `CODE_ROW` | **20px** | 单行默认行高（有 DOM 时优先读取计算样式 `lineHeight`） |
| `CODE_OVERSCAN` | **10 行** | 可见视口上下额外挂载缓冲行数 |
| `CODE_MAX_LINE` | **600 字符** | 不换行模式下单行展示截断上限（`title` 提示，复制仍完整） |
| `CODE_CHAR_WIDTH` / `CODE_WIDE_CHAR_WIDTH` | **7px / 14px** | 半角/全角字宽回退基准（有 DOM 时用 `canvas.measureText` 实测 `M` 与 `中` 字宽） |
| `CODE_PAD_X` | **20px** | 虚拟代码容器水平内边距扣除基准 |
| `CODE_MAX_WRAP_ROWS` / `CODE_MIN_WRAP_CHARS` | **200 行 / 4000 字符** | 自动换行模式下单逻辑行估算上限与截断下限 |

- **不换行模式**：按 `splitVirtualLines` 剥离 CRLF 后逐行绝对定位，横向画布总宽由 `displayColumns`（CJK/全角/代理对 Emoji 计 2 列、Tab 计 4 列）与实测半角字宽决定；
- **换行模式（自然流 + 实测高合并）**：挂载行置于上下 `.fm-code-virtual-spacer` 之间走正常文档流，由浏览器行断算法处理 CJK、标点与英文词边界（杜绝垂直裁切或重叠）；`useLayoutEffect` 测量已挂行真实高度并经 `rebuildVirtualCodeOffsets` O(N) 回填前缀偏移表，若视口上方已滚过行高度变化则同步补偿 `scrollTop`；宽度变化通过 `ResizeObserver` + `requestAnimationFrame` 合并重算并用 `captureScrollAnchor` / `resolveAnchorScrollTop` 锁住阅读锚点；
- **行级同步高亮 `quickLineHtml`**：在虚拟滚动中同步匹配注释（按 `HASH_COMMENT_LANGS` 区分 `#` 与 `//`）、字符串、数字与关键字；`lang === 'text'` 跳过正则着色；`scrollToLine` 通过 `jumpKey` 去重居中跳转一次。

### 4.3 `createMarkdownProvider` 端口约束

[provider.js](../../../src/markdown/provider.js) 对上层暴露 `{ available, codeAvailable, renderMarkdown, renderCode, stats, reset, dispose }`。当底层 `view` 未装配或内部抛错时，自动降级为 `<pre class="fm-md-fallback">`（带 `data-markdown-fallback="true"`）与 `<pre class="fm-code-fallback"><code>...</code></pre>`（带 `data-code-fallback="true"`），消费侧无需自行判断引擎可用性。
