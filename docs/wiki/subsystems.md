# 子系统机制：文件操作、图标、指针交互与运行时配置

> 本页总结跨模块协作的四项核心运行机制；具体导出函数与内部实现见 [模块手册总览](modules/README.md)。

---

## 1. 文件操作、安全护栏与磁盘布局

### 核心文件系统动作与语义

| 动作 / 管线 | 实现要点与边界 |
| :--- | :--- |
| `info` / `list` / `dirWatchPoll` | 返回平台目录基线（桌面按 `%USERPROFILE%\Desktop` → `%USERPROFILE%\桌面` → 家目录回退）、盘符状态与 9 个组件能力开关；`list` 一次返回直接子项并跳过系统隐藏噪声项（如 `$RECYCLE.BIN`、`System Volume Information`、`pagefile.sys`、`hiberfil.sys`、`swapfile.sys`）；`dirWatchPoll` 向桌面与已打开窗口提供 1.8s 节流轻量级修订轮询 |
| `rename` / `batchRename` | 就地改名拒绝空名、`.`/`..` 与 `\ / : * ? " < > \|` 等非法字符；批量重命名经 `lib/core.js` 的 `batchRenamePairs` 两阶段改名支持循环互换（如 `A→B, B→A`），并支持单步撤销还原 |
| `copy` / `paste` / `fileOpStart` | 支持 `copy` 与 `move`（`cut` 同 `move`），冲突策略 `skip / rename / overwrite`；优先同卷原生 `rename`，遇跨卷 `EXDEV` 自动退化为复制后删源；Windows 同盘/同 UNC 移动跳过耗时的递归预扫描，配合 `files/file-op-runner.js` 首轮自适应轮询（`25ms → 60ms → 120ms`）消除小操作弹窗延迟 |
| `archive` / `archiveList` / `archiveInspect` | 委派 `lib/archive-ops.js` 调用系统原生 `bsdtar`（Windows 上为 `%SystemRoot%\System32\tar.exe`，POSIX 为 `tar`），支持 `.zip` 压缩及 `.zip`/`.tar`/`.tar.gz`/`.tgz`/`.7z` 免解压清单浏览与解压；解压全程执行路径遍历 Zip Slip 校验并在临时目录 staging 后原子落盘 |
| `search` / `folderStatsStart` | `search` 经 `lib/core.js` `index()` 执行有界递归检索（`maxDepth=8`, `maxEntries=20000`），窗口内接入 `Ctrl+F` 局部筛选与递归搜索切换；「显示简介 Pro」使用 `lib/folder-stats.js` 后台 `AbortController` 扫描（默认上限 25s / 500,000 项），关闭弹窗即刻中止 |
| `trash` / `undo` / `redo` | 所有文件删除移入 `%LOCALAPPDATA%\dsh-pinocchio\trash\<uuid>\` 并写入 `origin.json`，默认**不提供绕过回收站的单文件静默硬删**；内存撤销/重做栈上限 50 步，移动/重命名返回值携带 `moved` 路径对驱动工作区联动迁移 |

> **Electron `.asar` 防拦截**：Host 通过 `lib/raw-fs.js` 在 Electron 环境加载 `original-fs`，使列表、复制、移动、回收站与压缩等操作把 `.asar` 视为普通二进制文件，避免误触发虚拟档案只读报错而不影响其他插件读取自身资源包。

### 运行时数据目录与缓存目录布局

运行时持久化目录位于 Windows `%LOCALAPPDATA%\dsh-pinocchio\`（环境变量回退 `APPDATA`；非 Windows 为 `~/.local/share/dsh-pinocchio/`）：

```text
%LOCALAPPDATA%\dsh-pinocchio\
  log.jsonl / log.jsonl.1          审计与诊断日志（默认仅记 host-apply 与 error/rejected/failed/crash；
                                   置 DSH_FM_DEBUG_LOG=1 或建 debug-log 标记开启全量记录，16 MB 轮转）
  settings.json                    经 settings-schema.js 校验并串行原子落盘的用户设置
  trash\<uuid>\                    文件回收站内容与原始路径记录 origin.json
  wallpapers\                      自定义导入壁纸原图及 index.json 索引
  workspace-file-index.json        工作区有界文件索引持久化缓存
  ai-usage-ledger.db               Wave 1 真实 Token 用量账本 SQLite（sql.js WASM）
  balance-usage.json               DeepSeek 余额记账与预算设置（损坏时自动 .corrupt-*.bak 备份恢复）
  balance-usage-archive.json       超 90 天明细事件 / 超 365 天历史归档汇总
  supervisor\                      M9.5-S2 AI 总管状态（state.json）、不可变消息与操作日志、分层记忆及回退检查点
  toaster\                         面包机 v5 配置库（toasters/<cardDir>/toaster.json）、runtime-state.json、
                                   placements.json、dock.json、ledger.json、batches.json
  prism\prism.db                   M9.8 文件夹棱镜持久化配置、预设、Gazette 历史（最多保留 10 期）与用量账本
  upstream\                        Mainline B1 溯流 · 证据墙（upstream.db、启动同步读取的 hidden-sessions.json、
                                   隔离全量诊断 diagnostics.jsonl 与 20 MB 轮转 diagnostics.1.jsonl）
  notifications\notifications.db   通知中心设置、未打开 AI 会话结构化未读回复与审批/提问历史
  internal-workspace\              插件内部工作区树（写有 `.pinocchio-internal-workspace.json` 标记；默认由 settings.ai.showInternalWorkspaces=false 隐藏）
    supervisor\                    AI 总管 Chat 对话目录
    toaster\runs\<jobId>\          面包机隔离运行目录
    prism\runs\<runId>\            棱镜只读代理采编目录
    temp\runs\<jobId>\             试运行与未转正 Sidechat 临时工作区
  ai-panel\sidechat-sessions.json  Wave 2 顺便提问（Sidechat）注册表与隐身索引
  session-trash.json               一级会话回收站账本（支持无损还原及关联子智能体隐藏）
  purged-sessions.json             永久删除会话墓碑表（宿主无原生物理删除时隐藏屏蔽，有原生删除则同步调用）
  workspace-relocate-lineage.json  方案 A 文件夹迁徙会话血缘与 SHA-256 树指纹（上限 500 条）
  web-url.txt                      仅当存在 <DATA_DIR>/debug-web-url 标记时写出的调试地址

<包根目录>\cache\（可用 settings.cache.dir 或环境变量 FM_CACHE_DIR 重定向；属可随时清理的衍生缓存）
  ico\                             exe / shell 系统图标磁盘缓存（上限 200 项）
  thumb\                           64px 图片缩略图磁盘缓存（上限 200 项）
  pic\                             Office 文档首页渲染 PNG 缓存（上限 50 项）
  pdf\                             Office 转 PDF 磁盘缓存（上限 15 个文件）
  summary\turn-summaries.db        Wave 1 单轮摘要、Fork 血缘（最大深度 32）、搜索历史、Wave 1.5 v2 session_phases 及工作日程 Schema v3 派生缓存表（schedule_session_meta / schedule_turn_index，支持安全独立重置）
  briefing\                        M9.5-S1 工作区 3 轮简报与子智能体 3 行诊断缓存
  prism\prism-cache.db             M9.8 棱镜一次性简报 SQLite 缓存
```

> 此外，Host 为兼容平滑升级仍可读回早期遗留的 `supervisor-router\` 与 `toaster-runs\` 目录。

---

## 2. 图标与缩略图三条管线

图标与缩略图整体受可选组件 `pinocchio-thumbs`（[lib/thumbs-component.js](../../lib/thumbs-component.js) + 熔断开关 [lib/thumbs-switch.js](../../lib/thumbs-switch.js)）控制；关闭后 `info.thumbs` 与 `info.shellIcons` 均为 `false`，桌面与文件视图全部回退字形（`📁` / `📄`）：

1. **图片缩略图（`lib/thumbs.js`）**：按优先级加载 `sharp`（本包依赖或复用宿主 `app.asar` 内置模块），关闭 sharp 内存缓存，按 `limitInputPixels: 64MP` 与 `64MB` 文件上限生成 64px JPEG 缩略图；`.ico` 无法解码时原样回传（≤512 KB）。客户端缩略图请求上限 2 并发排队。
2. **`.exe` PE 资源图标（`lib/exe-icon.js`）**：纯 JS 解析前 64 KB PE 头并只读 `.rsrc` 节区（≤16 MB），挑选最接近 48px 的 `RT_GROUP_ICON` 条目直出 PNG 或转码旧式 DIB。
3. **通用文件类型系统图标（`lib/shell-icon.js` + `lib/shell-icon.ps1`）**：按需启动单一常驻 PowerShell UTF-8 worker 调用 Win32 `SHGetFileInfo`；单请求 4s 超时、崩溃最多重启 50 次、同路径连崩两次拉黑、空闲 **120s** 自动回收。客户端按 **16ms** 批合并为 `iconBatch`（Host 上限 120 项/批），目录加载后自动预取前 40 个 `.exe` 图标。

| 缓存层级 | 索引键 | 存储介质与容量上限 | 行为特点 |
| :--- | :--- | :--- | :--- |
| 扩展名类型图标 | 文件扩展名 | 浏览器 `localStorage`（120 项） | 首帧秒开复用，初次加载后预热 35 个常用扩展名；排除 `.exe`/`.lnk`/`.url` |
| 图片缩略图 | 路径 + mtime + size + quality | Host `cache/thumb`（200 项） | 避免在 Node 常驻大块位图内存 |
| 系统与程序图标 | `exe\|路径\|size\|mtime` / `shell\|路径` | Host `cache/ico`（200 项）+ 进程 LRU（20 项） | 逐文件独立缓存 |
| 页面内存路径缓存 | 规范化文件路径 | 客户端闭包缓存（约 80 项） | 同目录刷新不重复发 RPC |

---

## 3. 指针交互、拖拽、框选、快捷键与通知浮窗栈

拖拽、框选、剪贴板协调与快捷入口分别收敛在 `src/files/{drag,marquee,clipboard,menus,external-drop}.js` 与 `src/ui/{notification-center,file-op-toast,context-menu,dialogs}.js`：

### 拖拽、OS 外部上传与框选

- **内部拖拽**：起拖写选中集快照（按住 `Ctrl` 切换为复制），拖向自身或同目录忽略，多选时禁止拖入同批选中的目标文件夹；松手经 `clipboard.dropPathsOn → pasteInto` 复用冲突对话与撤销栈。整个 `dragover` 高亮链路**直接操作目标元素 class 与提示位置，绝不高频写入 React state**，并在窗口内调用 `stopPropagation` 防止冒泡穿透到桌面画布。
- **OS 外部文件流式降级**：拖入本地文件且可解析磁盘路径时直接复用本机复制；纯浏览器场景由 `files/external-drop.js` 调用 `POST /api/pinocchio/upload` 流式落盘；拖入或 `Ctrl+V` 进 AI 输入栏则按 ≤8 MB 图片附件 / 本地 `@` 引用 / ≤8 MB 非图片文件附件自动分流。
- **空白处框选（Marquee）**：窗口内与回收站均采用内容坐标（含 `scrollTop/scrollLeft`）计算命中并渲染裁边 `position:fixed` 选框（桌面画布位于窗口下层），松手后通过一次性抑制标记吃掉随后的 `click`；遇重渲染时通过 `viewState.bodyNodes` 获取最新活 DOM，边缘自动滚动以 `requestAnimationFrame` 实现。

### 统一通知中心协调与键盘焦点规范

- **右上角实时通知栈（`.fm-file-ops`）**：`ui/notification-center.js` 与 `ui/file-op-toast.js` 共同驱动，对文件操作进度、常规 toast（含重复计数与可选点击跳转）、余额预算常驻告警、棱镜进度与未打开会话的 AI 结构化回复实行**分层队列与单一顶层卡倒计时**（普通 toast 2600ms / 错误警告 4500ms / 完成 2400ms / Markdown 通知 6500ms，悬浮超 300ms 暂停、移出保留至少 900ms 尾窗）；常驻卡不阻塞其下方的定时卡倒计时。通知中心抽屉打开时，自动只保留运行中任务卡并隐藏其余卡片，由 `ui/notif-motion.js` 通过 WAAPI 完成离场克隆与 FLIP 平移。
- **键盘隔离与可读文本复制**：快捷键监听器在输入聚焦（`input`、`textarea`、`contenteditable`、`role="textbox"`）时自动让出；在 `ui/context-menu.js` 定义的 `READABLE_TEXT_SELECTOR` 只读区域选中文字按 `Ctrl+C` 时优先走 `clipboardWrite`，右键仅显示文本操作菜单而不篡改当前选中文件。

---

## 4. 运行时自定义、`settings.json` 与兼容边界

### 运行时外观与排版接口：`window.__FM_THEME__`

桌面与面板正文字号、行高与工作区总管背景支持通过全局对象即时调整（CSS 变量动态更新，无需刷新页面或重构）：

```js
window.__FM_THEME__.set({
  textSize: 13,                  // --fm-text-size（正文、AI 与 Markdown 默认 13px）
  lineHeight: 20,                // --fm-line-height（默认 20px）
  codeSize: 13,                  // --fm-code-size（代码块与源码预览默认 13px）
  codeLineHeight: 20,            // --fm-code-line（默认 20px）
  managerBackground: '#151517',  // 工作区总管不透明底色（仅接受 Hex）
})
window.__FM_THEME__.get()
window.__FM_THEME__.reset()
```

### 持久化配置结构：`settings.json`（6 个严格校验段）

`src/core/settings-schema.js` 定义了 Host（`lib/settings.js`）与 Client 共同使用的 6 个白名单字段组（原子 `.tmp` + `rename` 写盘，未知段或非法数值自动清理/回退）：

```json
{
  "theme": {
    "textSize": "13px",
    "lineHeight": "20px",
    "codeSize": "13px",
    "codeLineHeight": "20px",
    "managerBackground": "#151517"
  },
  "preview": { "rawPdf": false },
  "cache": { "dir": "" },
  "ai": {
    "maxConcurrentUnits": 4,
    "summaryEnabled": true,
    "summaryModel": "",
    "summaryEffort": "",
    "summaryMaxTokens": 400,
    "summaryPrompt": "",
    "phaseModel": "",
    "previewMaxLiveStreams": 10,
    "showInternalWorkspaces": false,
    "panelCompactDefault": true,
    "panelAutoPrecompress": true,
    "panelPhaseChaptersEnabled": true,
    "panelTimelineBookmarkDrawer": true,
    "panelAiSearchEnabled": true,
    "panelFoldLongUserMessages": true,
    "panelCompressLongUserMessages": false,
    "panelDoubleClickCompact": true
  },
  "wallpaper": {
    "kind": "preset",
    "preset": 0,
    "customId": "",
    "dim": 0
  },
  "schedule": {
    "hiddenWorkspaceIds": [],
    "hiddenPathPrefixes": [],
    "hiddenTitleKeywords": [],
    "hideInternalByDefault": true
  }
}
```

### 四态表面外观与刻意保留的内部兼容边界

- **四态表面与按需浅色主题**：界面同时响应 `appearance`（`dark | light | system`）与材质 `wmTheme`（`solid` 实体石墨 / `glass` 磨玻璃），同步映射为 `.fm-root[data-fm-theme][data-fm-appearance]` 与 `.fm-wm[data-fm-wm-theme]`；仅当 `effectiveAppearance === 'light'` 时经 `chunkLoader` 挂载 `theme-light` 分块样式。
- **刻意保留的内部兼容性标识符（历史升级平滑与 UI 测试契约）**：在仓库完成更名与开源迁移为 `dsh-pinocchio` 后，以下**内部浏览器/测试/构建兼容边界刻意保持不变**，以确保老用户的桌面布局与调试脚本无感继承：
  - **环境变量**：`FM_CACHE_DIR`（重定向缓存目录）、`FM_MINIFY`（`build.mjs` 是否压缩产物）、`FM_PLUGIN_ID`（并存测试版覆写注册 ID）、`DSH_FM_DEBUG_LOG`（Host 全量调试日志开关）；
  - **浏览器 Globals 与 CSS 契约**：`__FM_THEME__`、`__FM_TEST__`（供自动化与单元测试读取只读面板快照及 Slot 注入）、`__fmChunks__`（懒加载分块全局注册表），以及前端 DOM 类名与属性前缀 `.fm-*` / `data-fm-*`；
  - **`localStorage` 键空间**：所有 `fm.*` 前缀键（如 `fm.appearance.v1`、`fm.reduced-motion.v1`、`fm.persist-windows.v1`、`fm.grid-zoom.desktop.v1`、`fm.grid-zoom.window.v1`、`fm.desktop-cache.v1`、`fm.desktop-layout.v1`、`fm.wallpaper.v1`、`fm.workspace-dock.v1`、`fm.workspace-manager.theme.v1`、`fm.workspace-manager.schedule-ui.v1`）、`dsh-fm-sidebar-prefs-v1`、`dsh.fm.toaster.popoverView`，及历史升级沿用原作用域前缀后缀为 `{debug, debugLog, probe, ext-icons-v3, wallpaper, deleted-workspaces, notif-center-seen.v1, ai-draft.*, ai-interaction-history.v1}` 的浏览器存储键。
