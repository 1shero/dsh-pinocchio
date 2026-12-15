# preview/ 与内容预览管线

> [src/preview/](../../../src/preview/)（3 个模块）、[lib/preview.js](../../../lib/preview.js)、[lib/preview-component.js](../../../lib/preview-component.js)、[lib/pdf.js](../../../lib/pdf.js)、[lib/pdf-worker.js](../../../lib/pdf-worker.js)、[lib/office.js](../../../lib/office.js)、[lib/rtf.js](../../../lib/rtf.js) 与 [lib/archive-ops.js](../../../lib/archive-ops.js) 共同实现窗口右侧预览列、PDF 流式内嵌阅读、Office 转图/转 PDF、归档免解压列表及 Git Diff 审查视图。

---

## 1. 设计目标与上下游关系

- **设计目标**：让文件窗口无需开启 AI 列即可完成单/多选预览、代码局部行窗定位与 Git Diff 审阅；同时把“Host 数据读取/转换上限”（`lib/preview.js`）与“浏览器端切换与展示”（`src/preview/`）彻底隔离；
- **可选组件开关**：由 `pinocchio-preview`（[lib/preview-component.js](../../../lib/preview-component.js)）控制；关闭后隐藏标题栏预览切换钮、右键「预览」项并由 Host 拒绝 `preview` 请求；
- **上下游关系**：
  - 上游：[src/app.js](../../../src/app.js) 装配 `previewActions` 与 `PreviewPanel` 并挂载至 `pinocchio.preview` 子 Slot；`files/selection` 单击变更或按 `Space` 触发 `loadPreview`（带请求序列号防乱序覆盖）；
  - 下游：通过 `rpc` 调用 `preview`、`officeToPdf` 等动作；通过 `markdownProvider` 渲染 Markdown、Shiki 高亮与 `VirtualCode`；通过 `patchWindow` 更新 `previewPdfUrl`、`previewWrap`、`previewDiffData` 等窗口字段；
  - 面板几何：预览列在 [windows/panel-layout.js](../../../src/windows/panel-layout.js) 中的硬下限 `UNIT_MIN_WIDTH.preview = 260px`、舒适目标宽 `PANEL_COMFORT_WIDTH.preview = 610px`（按 79 个等宽字符测算）。

---

## 2. `src/preview/actions.js`（阅读器切换与设置保存）

`createPreviewActions({ getState, patch, patchWindow, rpc, setTip, describeError, windowById, clearPdfUrl })` 返回 `{ toggleRawPdfDefault, togglePdfViewer, toggleOfficeViewer }`：

| 导出方法 | 核心行为与边界 |
| :--- | :--- |
| `toggleRawPdfDefault()` | 切换 `settings.preview.rawPdf`；先调用 `rpc('settings')` 读取完整设置，再以**完整对象**提交 `saveSettings`（避免局部载荷重置主题）；开启后自动为已打开预览、含 `pages` 且尚未打开阅读器的 PDF 窗口静默启用内嵌阅读器 |
| `togglePdfViewer(id, { silent })` | 在「首页缩略图」与「浏览器内置 PDF 阅读器（`iframe`）」间切换；打开时将 `win.previewPdfUrl` 设为相对路径 `api/pinocchio/pdf?path=<encodeURIComponent(path)>`（复用 Host 流式路由，无 base64/32MB 上限且支持 Range 选区），关闭时清空（兼容撤销历史 `blob:` URL） |
| `toggleOfficeViewer(id)` | 调用 `rpc('officeToPdf', { path })` 将 Office 文档整份转换为 PDF，成功后同样以 `api/pinocchio/pdf?path=<pdfPath>` 在 `iframe` 打开全部页面；再次点击通过 `clearPdfUrl` 关闭并清空 `previewPdfUrl` |

---

## 3. `src/preview/panel.js` & `diff-parser.js`（多模态预览面板）

`createPreviewPanel(deps)` 返回 `{ PreviewPanel, isPreviewWrapped }`，另导出 `scrollFileItemIntoView(bodyNode, targetPath, samePathFn)` 供“在文件面板中定位”使用。

### 3.1 按数据类型渲染

| 数据形态 | 触发来源 / 判定条件 | 渲染行为 |
| :--- | :--- | :--- |
| `kind === 'image'` | 普通图片（`1280px / quality 80` JPEG）或 PDF/Office 首页 PNG | 渲染 `<img className="fm-preview-image">`，附带 `data-fm-context-image` / `data-fm-image-kind`（`preview` 或 `document-page`）支持图片右键操作 |
| `kind === 'text'`（Markdown） | `isMarkdownName(data.name)` 且未切至 `mdSourceMode` | 默认调用 `markdownProvider.renderMarkdown(text, { cwd, onOpenFile, onAnchor })` 渲染，支持点击本地路径跳转预览与 `#anchor` 平滑滚动（`scrollPreviewAnchor`）；头部提供「原行号 / 渲染态」按钮切至源码模式 |
| `kind === 'text'`（代码 / 原行号） | `previewLanguage(data.name)` 或 `mdSourceMode === true` | 调用 `markdownProvider.renderCode({ ..., enableLineAttr: true, lineOffset, scrollToLine, highlightRange })`，支持 Shiki 逐行注入 `data-line` 或 `VirtualCode` 大文件跳转 |
| `kind === 'text'`（纯文本） | 无语言识别文本 | ≤500 行渲染带 `data-line` 的 `<pre className="fm-preview-text">`；**>500 行**自动转交 `markdownProvider.renderCode({ lang: 'text', forceVirtual: true, ... })` 进入 `VirtualCode` 虚拟列表 |
| `kind === 'pdf'` | 超出 `PDF_LIMIT`（64 MB）或未生成首页的 PDF | 提示 `reason` 并提供「用阅读器打开」按钮，直连流式 PDF 路由 |
| `office === true` | Office 首页图像（实际 `kind: 'image'` + `office: true`） | 展示首页图，顶部「完整文档 / 首页」按钮可按需调用 `officeToPdf`；若源 `.doc` 实为 RTF 则由 Host 返回 `kind: 'text'` 按纯文本显示 |
| `kind === 'archive'` | `.zip` / `.tar` / `.tar.gz` / `.tgz` / `.7z` | 免解压展示归档前 200 项路径清单（`totalEntries`、`truncated`），底部/头部提供「解压到文件夹」与「解压到当前目录」按钮 |
| `kind === 'dir'` | 单选文件夹预览 | 渲染文件夹 Hero（工作区标识徽章）、直属子文件夹/文件数/大小统计、前 8 项内容概览及「打开此文件夹」「用 AI 分析」按钮 |
| `kind === 'multi'` | 多选（由 `app.js` `buildMultiPreviewData` 构造） | 展示已选项目总数、文件夹数、文件数与总字节大小汇总卡片 |
| `showingDiff`（Git / AI Diff） | `win.previewDiffData` 且 `mode !== 'file'` | 渲染结构化 Diff 审查卡片（见 3.3 节），并在头部提供「Diff 视图 / 文件全文」双 Tab 切换 |

### 3.2 导航胶囊、换行、行窗口定位与溯流入口

- **悬浮导航胶囊**：当指针进入头部标题或舞台左上角 `NAV_PROXIMITY_X = 140`、`NAV_PROXIMITY_Y = 56` 热区时显示 `.fm-preview-nav-float`，提供「返回 / 在文件面板中定位 / 前进」按钮；`previewHistory` 仅在 Host 确认路径存在后记录，若遇 `ENOENT` 自动从历史中剪枝（`pruneHistory`）。
- **换行开关（`isPreviewWrapped`）**：文本预览统一在顶部展示「换行」开关（写入 `win.previewWrap`）；默认规则是**代码与 Markdown 不换行，纯文本换行**（窗口初始 `previewWrap: false`，点击后显式写入 `true`/`false`）。
- **超限文本行窗口定位与高亮**：当被溯流/引用跳转到 >256 KB 文本文件且目标行位于前 256 KB 之外时，Host 返回 `windowed: true`、`lineOffset`、`lineEnd`、`totalLines` 与 `targetLine` 片段，顶部显示提示条（`.fm-preview-window-notice`），定位至 `[data-line]` 或 Markdown 段落并附加 `.is-upstream-line-hit` 高亮（2200ms 后自动移除）。
- **滚动记忆**：按 `preview|<winId>|<path>` 键通过 `scrollMemory` 保存与恢复滚动位置。
- **溯流 · 证据墙入口**：当 `info.upstream` 启用时，预览头部渲染 `🌊` 按钮与弹出气泡，支持输入问题发起当前文件溯流、查看最近 8 条证据墙历史以及进入「🩺 诊断与清零」。

### 3.3 `src/preview/diff-parser.js`（Diff 解析与上下文折叠）

零模块级可变状态，服务于 `PreviewPanel` 的结构化 Diff 展示：

- `parseUnifiedDiff(unifiedDiff, fallbackPath)`：解析单文件或多文件 `git diff` / `git show` 文本，提取文件路径、`isPureAddOrDelete`（新建/删除文件切换为单栏样式）、增删行数及带旧/新行号的 `hunks`；
- `buildSyntheticFileDiff(diffEntry)`：当缺少 unified patch 原文时，从 `{ path, oldText, newText }` 合成单文件 Diff 卡片（通过公共前后缀比对构建上下文行）；
- `foldContextRuns(lines, keepEdges = 3, minFold = 6)`：将连续 ≥ `keepEdges * 2 + minFold`（默认 12 行）未改动上下文折叠为可点击展开的 `{ type: 'fold', id, hiddenLines }` 占位按钮。
- **Manifest 渐进加载与阶段章节横幅**：当 `diffData.manifestMode` 启用时，默认展开前 3 个非生成/非二进制文件，其余保留折叠或未加载状态；点击「全部展开」最多一次批量加载前 `BATCH_EXPAND_MAX = 10` 个手写文件（3 并发，跳过构建产物与二进制）。Hunk 初始截断前 30 行可展开，单文件 Diff 超过 256 KB 安全截断并提供「查看原文件」；若来自 AI 阶段章节，顶部显示 `chapter-cumulative`（整章累计净 Diff）或 `latest-turn-fallback`（回退末次改动轮）横幅及 `#turn` 跳转芯片。

---

## 4. Host 侧分类上限、PDF / Office 引擎与流式路由

### 4.1 `lib/preview.js`（分类真源与文本行窗口流读）

`lib/preview.js` 是预览分类与体积上限的唯一来源（被 `index.js`、`lib/office.js` 与 `lib/thumbs.js` 共同导入）：

| 导出常量 | 数值 | 超限行为（严格按 `size > LIMIT` 判定） |
| :--- | :--- | :--- |
| `TEXT_LIMIT` | **256 KB**（`256 * 1024`） | 返回 `kind: 'text'`，截断读取前 256 KB（`truncated: true`）；若传 `targetLineStart` 超出前缀行数则调用 `readTextLineWindow` |
| `IMAGE_LIMIT` | **64 MB** | 返回 `kind: 'unsupported'`（`图片超过 64MB`） |
| `PDF_LIMIT` | **64 MB** | 返回 `kind: 'pdf', oversized: true`，跳过首页缩略图但仍支持浏览器内嵌阅读器 |
| `OFFICE_LIMIT` | **64 MB** | 返回 `kind: 'unsupported'`（`Office 文件超过 64MB，未生成预览`） |

- `OFFICE_EXTENSIONS`：`doc`, `docx`, `odt`, `ppt`, `pptx`, `odp`, `xls`, `xlsx`, `ods`；
- `ARCHIVE_EXTENSIONS`：`zip`, `tar`, `tgz`, `7z`（外加识别 `.tar.gz`）；
- `TEXT_EXTENSIONS`：覆盖主流源码/脚本/配置/日志（及无扩展名文件）；
- `readTextLineWindow(filePath, targetLineStart, targetLineEnd, { radius = 200 })`：以 `readline` 逐行流式读取大文件，`radius` 钳制在 `[10, 1000]`（默认 200），`maxWindowLines = radius * 2 + 200`（默认最多 600 行），无需把整文件读入内存；若目标行号超过总行数则自动回退到文件尾部窗口。

### 4.2 `lib/pdf.js` & `lib/pdf-worker.js`（PDFium Worker）

- 使用 `@hyzyla/pdfium`（WASM）在独立的 `node:worker_threads` 中渲染 PDF 首页为 PNG，再由 `lib/thumbs.js` 的 `pngFromRaw`（`sharp`）编码为 base64（最大宽 1000px，缩放比限制 `0.5..3`）；
- **内存回收机制**：PDFium WASM 堆只增不减，因此 `lib/pdf.js` 限定每个 worker 最多执行 `MAX_RENDERS_PER_WORKER = 6` 次渲染后立即 `terminate()` 回收，空闲 `IDLE_TIMEOUT_MS = 60000`（60s）释放，单次渲染超时 `REQUEST_TIMEOUT_MS = 15000`（15s）。

### 4.3 `lib/office.js` & `lib/rtf.js`（LibreOfficeKit 与字节嗅探）

- 从 DSH 运行时 `app.asar.unpacked/dsh/node_modules/@deepseek-ai/libreoffice-kit` 加载转换器（`timeoutMs: 60000`，空闲 `IDLE_MS = 90s` 自动 `dispose()`，定期清理临时目录 `fm-office-*`）；
- **字节嗅探与伪装后缀纠正**：`sniffKind` 读取前 512 字节识别 OLE / ZIP(OOXML) / RTF(`{\rtf`) / HTML(`<!doctype`/`<html`)；对 ZIP 伪装的老后缀（`doc/xls/ppt`）重命名为对应 `docx/xlsx/pptx` 临时副本送检，避免引擎拒收；对 RTF/纯文本直接调用 `lib/rtf.js` 的 `rtfToText` 扁平化（跳过页眉/页脚/字体表/图片等非正文目标组，识别 `ansicpg936` GBK 与 `65001` UTF-8 十六进制及 Unicode 转义）并截取前 256 KB 作为 `kind: 'text'` 返回；
- **电子表格特殊路径**：`xls`/`xlsx`/`ods` 先转为 PDF 再交给 `renderPdfPreview` 光栅化首页，防止表格按自然像素渲染过小不可读；
- **双层缓存**：首页图像内存 LRU `CACHE_LIMIT = 8` + 磁盘 `cache/pic/`（上限 50 项）；整份转换 PDF 内存热索引 `PDF_CACHE_LIMIT = 5` + 磁盘 `cache/pdf/`（上限 15 文件）。

### 4.4 `lib/http-routes.js`（`/api/pinocchio/pdf` 流式路由）与 `lib/archive-ops.js`

- **`GET`/`HEAD /api/pinocchio/pdf?path=...`**：显式声明 `auth: 'required'`，在 DSH `0.3.0+` 校验 owner-only `peer`（`0.2.2` 回退同源 `requestRejection`），校验 `sec-fetch-dest` 属于 `iframe/embed/object/document/frame`，由 `resolvePdfPath` 强校验绝对路径 + `.pdf` 后缀 + 常规文件，支持单段 `Range`（206 / 416），响应头强制 `content-disposition: inline`、`x-content-type-options: nosniff`、`cache-control: no-store` 与 `default-src 'none'; object-src 'none'; frame-ancestors 'self'`，通过 `createReadStream` 直接向浏览器推送字节流；
- **`pdfBytes` 兼容动作**：`index.js` 仍保留 32 MB 上限的 base64 `pdfBytes` 动作供兼容回退，生产前端统一走 `/api/pinocchio/pdf` 流式路由；
- **`lib/archive-ops.js`**：预览调用 `archive(target, { op: 'list', maxEntries: 200 })`（`archiveList` RPC 默认 500 项），调用平台原生 `tar` / `bsdtar`（Windows 上为 `%SystemRoot%\System32\tar.exe`，POSIX ZIP 优先 `unzip` 回退 `tar`），每次列举/解压均强制执行 `validateArchiveEntries` 拦截 `..`、绝对路径、盘符前缀与空字节（Zip Slip 防护）。
