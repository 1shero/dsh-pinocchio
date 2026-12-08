# 文件夹棱镜（Prism · M9.8 & M9.9 多光谱视角）

## 1. 设计目的

把普通文件夹窗口切换为可插拔、多光谱 AI 视角，当前内置两道相邻可调取透镜模块：

1. **目录简报（`briefing`，光谱槽位 1 `#fb7185` `[0.0, 0.2]`）**：按 **Layout B**（报刊化无框莫兰迪双栏工作台：语义概览 + 时间演化脉冲带 + 核心文件导览）快速把握目录内容与演进状态；
2. **专属报道（`gazette`，光谱槽位 2 `#fb923c` `[0.2, 0.4]`）**：AI 以资深调查记者与多角色新闻编辑部流程自主挖掘目录进展，经「阶段 1 编辑侦察 → 阶段 1.5 人工定稿台 → 阶段 2 宽幅报纸采写与可选增刊印制」出版图文并茂的目录报刊。

核心硬性原则：

- **零用户目录污染**：不在用户目录内写入 `.prism` 或任何隐藏标记文件；所有持久化配置与缓存全部收口于 `%LOCALAPPDATA%\dsh-pinocchio\prism\prism.db` 与可清理的 `<cacheRoot>/prism/prism-cache.db`；
- **共享扫描与多透镜独立存储**：目录扫描排除项（`excludedPaths`、`includeGit`）共享，各透镜状态、模型覆盖与重置完全独立；相邻透镜（红 `#fb7185` + 橙 `#fb923c`）在图标上无缝合并为 `[0.0, 0.4]` 连续色散光谱；
- **可选组件开关与独立分块**：通过 [cordis.patch.yml](../../../cordis.patch.yml) 的 `pinocchio-prism`（`dsh-pinocchio/prism`）与 [src/chunks/prism.js](../../../src/chunks/prism.js)（`/api/pinocchio/bundle/prism.js`）双重按需装载；关闭时零 SQLite 初始化、零按钮与菜单展示；
- **脏活进代码、语义给模型**：递归扫描、4 级 Default-Deny 白名单、全文体积上限（Tier 1 ≤ 128 KB、Tier 2 ≤ 15 MB、Tier 3 ≤ 10 MB）、跨期去重、防凑数动态篇数配额（`0 / 1 / 1..3 / 1..4`）、Token 预算与输出 Spec Guard 全在 Host 确定性代码完成；
- **真实 Token 记账**：只记录模型运行时返回的真实 usage（带 `lens_id` 标记），缺失字段在 SQLite 严格存为 `NULL`（前端渲染 `'—'`），绝不估算或伪造。

---

## 2. 上下游与模块关系

| 角色 | 依赖 / 调用方 | 说明 |
| :--- | :--- | :--- |
| Host 组件声明 | [cordis.patch.yml](../../../cordis.patch.yml)（`pinocchio-prism`）、[package.json](../../../package.json)（`./prism` → `./lib/prism-component.js`） | Cordis 启停控制 `setPrismActive(true/false)`；停用时 Host 5 个 `prism*` RPC 返回 `{ ok: false, disabled: true }` |
| Host 服务与透镜引擎 | [lib/prism.js](../../../lib/prism.js)、[lib/prism-component.js](../../../lib/prism-component.js)、[lib/prism-service.js](../../../lib/prism-service.js)、[lib/prism-store.js](../../../lib/prism-store.js)、[lib/prism-scanner.js](../../../lib/prism-scanner.js)、[lib/prism-spec-guard.js](../../../lib/prism-spec-guard.js)、[lib/prism-lenses/briefing.js](../../../lib/prism-lenses/briefing.js)、[lib/prism-lenses/gazette.js](../../../lib/prism-lenses/gazette.js)、[lib/prism-lenses/gazette-guard.js](../../../lib/prism-lenses/gazette-guard.js)、[lib/prism-lenses/gazette-styles.js](../../../lib/prism-lenses/gazette-styles.js)、[lib/prism-lenses/gazette-exemplars.js](../../../lib/prism-lenses/gazette-exemplars.js) | 保持 5 个 `prism*` RPC 不变，按 `lensId`（默认 `'briefing'`）分发至独立 Host 透镜；管理 WASM SQLite 双库、4 级白名单、Git 只读分页与流式 diff、Spec Guard、V3 4 步编辑部 + V4 源码原文水合与独立只读事实核查、V4.1 `async: true` 后台运行与并发素材准备 |
| Host 基础设施 | [lib/cache.js](../../../lib/cache.js)（`prismCacheDir`）、[lib/internal-workspaces.js](../../../lib/internal-workspaces.js)（`internalPrismRunDir`）、[lib/action-catalog.js](../../../lib/action-catalog.js)、[lib/thumbs.js](../../../lib/thumbs.js)（`cropAndTrimPng`）、[index.js](../../../index.js) | `index.js` 暴露 `info.prism`、转发 5 个 `prism*` RPC、注入 `officeToPdf`/`renderPdfPreview`/`thumb` 回调并挂载文件变更回调 |
| Client 分块与纯模型 | [src/chunks/prism.js](../../../src/chunks/prism.js)、[src/prism/state.js](../../../src/prism/state.js)、[src/prism/client.js](../../../src/prism/client.js)、[src/prism/prism-icon-cache.js](../../../src/prism/prism-icon-cache.js)、[src/prism/icons.js](../../../src/prism/icons.js) | `client-prism.js` 懒分块按需下载；`state.js` 持有对称透镜注册表、预检树勾选与预算数学模型、账本导出；`prism-icon-cache.js` 离屏绘制 60° 正三角形棱镜 PNG 位图 |
| Client 画布与弹窗 | [src/prism/canvas.js](../../../src/prism/canvas.js)、[src/prism/lenses/briefing.js](../../../src/prism/lenses/briefing.js)、[src/prism/lenses/gazette.js](../../../src/prism/lenses/gazette.js)、[src/prism/lenses/gazette-layouts.js](../../../src/prism/lenses/gazette-layouts.js)、[src/prism/lenses/gazette-rich.js](../../../src/prism/lenses/gazette-rich.js)、[src/prism/lenses/gazette-widget.js](../../../src/prism/lenses/gazette-widget.js)、[src/prism/lenses/gazette-infographics.js](../../../src/prism/lenses/gazette-infographics.js)、[src/prism/lenses/gazette-pitch-modal.js](../../../src/prism/lenses/gazette-pitch-modal.js)、[src/prism/preflight-modal.js](../../../src/prism/preflight-modal.js)、[src/prism/progress-modal.js](../../../src/prism/progress-modal.js)、[src/prism/settings-modal.js](../../../src/prism/settings-modal.js) | 苹果智能五层流光边缘、Layout B 双栏简报、7 大刊物定制排版、共享 [src/markdown/math.js](../../../src/markdown/math.js) KaTeX MathML、Shiki 代码高亮、`WIDGET_OFFLINE_CSP` 沙箱 `<iframe>`、定稿台、双模式进度卡与 4 标签设置弹窗 |
| Client 宿主集成 | [src/windows/frame.js](../../../src/windows/frame.js)、[src/toaster/folder-badges.js](../../../src/toaster/folder-badges.js)、[src/files/entry-item.js](../../../src/files/entry-item.js)、[src/toaster/rail.js](../../../src/toaster/rail.js)、[src/desktop/desktop.js](../../../src/desktop/desktop.js)、[src/preview/panel.js](../../../src/preview/panel.js)、[src/preview/diff-parser.js](../../../src/preview/diff-parser.js)、[src/files/menus.js](../../../src/files/menus.js)、[src/app.js](../../../src/app.js)、[src/ui/styles-prism.js](../../../src/ui/styles-prism.js) | 工具栏磨玻璃光谱页签与开关、文件夹透明多光谱角标、Diff 行范围跳转联动预览面板、`app.js` 启动与导航保持 |

---

## 3. Host 模块

### 3.1 组件开关与 WASM SQLite 双库

- **`lib/prism.js` & `lib/prism-component.js`**：通过 `setPrismActive` / `prismActive` 控制 Host 棱镜状态，挂载于 `cordis.patch.yml` 的 `pinocchio-prism`（`dsh-pinocchio/prism`）；停用时跳过数据库加载。
- **`lib/prism-store.js`**：基于纯 WASM SQLite（`sql.js@^1.17.0`），零原生 `.node` 依赖；懒加载初始化，落盘采用“临时文件 → 原子 `rename`”，损坏数据库 fail-closed 自动移走备份并重建空库：
  1. **主配置与账本库 `<dataDir>/prism/prism.db`（Windows 默认 `%LOCALAPPDATA%\dsh-pinocchio\prism\prism.db`）**：
     - `folder_configs`：按 `normalizePrismPathKey(path)` 存目录排除项、`anchor_paths_json`、`include_git`、`recent_sample_count`、`auto_refresh`、`cooldown_sec`、`preset_id`、`model_spec`（支持 `provider::model@effort`）、`custom_columns_json`、`refresh_on_open` / `auto_enter_prism` 三态覆盖、`lens_models_json` 与 `active_lens_id`（旧表幂等 `ALTER TABLE` 迁移）；
     - `prism_global_settings`：全局默认模型/思考强度与默认开启行为；
     - `prism_history`：最近打开过棱镜视图的目录记录（按 `last_opened_at DESC` 返回最近 10 条，随工作区重命名/移动联动更新）；
     - `semantic_presets`：内置 3 组语义预设 `BUILTIN_PRISM_PRESETS`（`project` 项目推进、`collection` 资料文献库、`general` 通用归档，含 6～12 字 `focusNote` 并对未修改旧版内置预设自动平滑升级）与用户自定义预设；
     - `token_usage_logs`：记录每次生成的真实消耗（含 `lens_id`、`channel`、`provider`、`model`、`uncached_input_tokens`、`cache_read_tokens`、`output_tokens`、`total_tokens`、`duration_ms`、`status`、`error_code`），缺失字段严格存为 SQL `NULL`；
     - `gazette_editorial_configs`、`gazette_issues`、`gazette_reported_sources`：Gazette 编辑部配置（`masthead_title`、`narrative_stance`、`tone_style`、`auto_publish`、`allow_interactive_widgets`、`editorial_depth`、`custom_editorial_notes`、`wishlist_json`、`blocklist_json`、`tracked_paths_json`）、滚动保留最近 **10 期**（`GAZETTE_MAX_RETAINED_ISSUES = 10`）报道，以及按 `(path_key, source_kind, source_key)` 跨期去重的已报文件/提交记录；
  2. **可清理简报缓存库 `<cacheRoot>/prism/prism-cache.db`（由 `lib/cache.js` 的 `prismCacheDir()` 解析）**：
     - `folder_base_cache`：按 `path_key` 缓存与预设无关的基础层（`fingerprint`、`selection_hash`、`timeline_annotations_json`、`file_groups_json`）；
     - `folder_semantic_cache`：按 `(path_key, preset_key)` 缓存语义概览层（`headline`、`stage_label`、`sections_json`），切换预设时实现零 Token 回放或仅重算语义层；
     - `folder_briefings`：存储完整合成的 `briefing v1` JSON 快照。
  3. **多光谱映射与移除**：`listAppliedLensesByPathKey()` 汇总 `folder_configs`、`folder_briefings` 与 `gazette_issues` 输出目录透镜 ID 列表；`resetFolderState(targetPath)` 清空该目录配置、历史与缓存表，**完整保留 `token_usage_logs` 账本**。

### 3.2 确定性扫描、4 级白名单与 Git 只读嗅探：`lib/prism-scanner.js`

- **`DEFAULT_SCAN_LIMITS` 与 `GAZETTE_FULL_READ_LIMITS`**：
  - 遍历上限：`maxDepth = 64`、`softWarnEntries = 1200`（触发提醒后仍递归完成目录统计）、`maxEntries = 200000`、`maxLeafFilesPerDir = 200`（超限自动保留锚点/近期/富文档/图片并将余下文件折叠为 `omittedFileCount` / `omittedFileBytes` 摘要行）；
  - Git 上限：`maxGitTimelineCommits = 100`（未初始化目录首次打开）、`maxGitTimelineCommitsInitialized = 20`（已初始化目录后续打开）、`maxGitTimelineCommitsHard = 200`（按需分页硬上限）、`maxGitPromptCommits = 3`；
  - 预算与 Diff 上限：`recentSampleCount = 5`、`maxImages = 3`、`maxRichDocBytes = 32 MB`、`maxImageBytes = 10 MB`、`maxTextWarnBytes = 64 KB`、`maxTextReadBytes = 128 KB`、`tokenBudgetLimit = 32000`、`maxDiffFiles = 200`、`maxDiffBytes = 256 KB`；Gazette 全文门控 `isFullReadEligible` 采用 Tier 1 ≤ 128 KB、Tier 2 ≤ 15 MB、Tier 3 ≤ 10 MB，`isPressPhotoCandidate` 要求图片 ≥ `4 KB`（`minPressPhotoBytes`）以过滤小图标。
- **4 级 Default-Deny 白名单（`classifyPrismFile`）**：
  - `NOISE_DIR_NAMES`（`.git`、`node_modules`、`cache`、`.venv`、`venv`、`.next`、`__pycache__` 等）与锁文件/sourcemap 自动标为 `isNoise: true` 默认不选；
  - Tier 1（纯文本/代码/配置）、Tier 2（Office/RTF/PDF 富文档）、Tier 3（图片）、Tier 4（音视频/字幕等归入 `media` 仅读元数据，其余二进制归入 `other` fail-closed 拒读正文）。
- **只读 Git 探测与流式 Diff**：自动向上查找 `.git`（含 worktree `gitdir:`）并附纯 Node `.git/HEAD` 兜底；Windows 下自动定位 `git.exe` 并加 `-c safe.directory=* -c core.quotepath=false` 执行；`fetchGitCommitPage` 支持 `--skip` 精准分页（`+20` 直至 200 上限）；`extractGitDiff` 对补丁读取采用流式 `spawn` 达 `256 KB` 即 UTF-8 安全截断关闭子进程，并支持 `mode: 'manifest'` 仅返回 `--numstat` + `--name-status` 文件清单（手写源码置顶、锁/构建产物置底）及 `readSourceLineRange` 1-based 原文行切片。

### 3.3 简报 Spec Guard：`lib/prism-spec-guard.js`

- `extractJsonObjectFromModelText` 遍历多种围栏并容错修复尾逗号、未转义控制字符、注释与轻微截断 JSON，按简报字段相关性打分择优；
- `validateAndRepairBriefingSpec` 按 `PRISM_SPEC_LIMITS`（`schemaVersion: 1`、`maxHeadlineChars: 80`、`maxStageLabelChars: 12`、`maxSections: 4`、`maxItemsPerSection: 6`、`maxItemTextChars: 120`、`maxEvidencePathsPerItem: 4`、`maxTimelineAnnotationChars: 60`、`maxFileGroups: 4`、`maxFilesPerGroup: 10`、`maxFileRoleChars: 56`）项级自愈裁剪，并对照当次扫描的真实相对路径反幻觉过滤 `evidencePaths` 与 `fileGroups`。

### 3.4 编排、双通道 LLM 与运行控制：`lib/prism-service.js`

- **实例级状态与缓存控制**：维护 `activeRuns`、`completedRuns`（`MAX_COMPLETED_RUNS = 24`、`COMPLETED_RUN_TTL_MS = 15m`）、`gitCommitCache`（`MAX_GIT_COMMIT_CACHE = 32` 按 `${pathKey}::${headSha}` 复用跳过 `git log`）、生成冷却 `GEN_COOLDOWN_TTL_MS = 24h`（上限 `500`）与最近 **30** 次运行追踪 `diagRuns`（`MAX_DIAG_RUNS = 30`）。
- **分层简报复用**：目录指纹与选区未变且当前预设已缓存时，`generate()` 在读文件前直接零 Token 返回（`channel: 'cache'`、`cacheHit: true`）；仅预设改变且命中 `canReuseBase` 时仅重算语义层并拼接基础缓存。
- **双通道执行**：
  - **Channel 1（纯 Tier 1）**：走宿主 `llm.stream`（`STREAM_TIMEOUT_MS = 45000`、`DEFAULT_MAX_OUTPUT_TOKENS = 2600`），兼容 `text-delta`、`output_text`、`content_block_delta` 与完成帧 fallback；
  - **Channel 2（含 Tier 2/3 富文档或图片）**：在 `<DATA_DIR>/internal-workspace/prism/runs/<runId>/` 搭建临时目录并入站目标文件，优先绑定 `sandbox: 'read-only'`，超时 `AGENT_TIMEOUT_MS = 90000`；轮询 `sessionController.state()` 鉴别真实 `pendingInput`（非空立即中止并报审批拦截）；通过 `internalWorkspaces.archiveAndTrimSessions('prism', sessionId, { keepArchived: 3, ... })` 在 `prism` 内部工作区仅保留最近 **3** 个已归档只读会话。
- **可见窗口门控监听与环境自检**：只在客户端上报的可见路径集合维持最多 `MAX_VISIBLE_WATCHERS = 16` 个 `fs.watch` 句柄（防抖 `WATCH_DEBOUNCE_MS = 250`）；支持 `prepareFileMutation` / `onFilesMutated` 释放 Windows 句柄；`probeDiagnostics` 执行零 Token 全栈自检。

### 3.5 Gazette Host 引擎：`lib/prism-lenses/gazette*.js`

- **`gazette-guard.js`**：
  - 3 种叙事立场（`independent`、`communicative`、`commentary`）、3+7+1 刊物文风、6 种叙事弧光；
  - **`GAZETTE_SPEC_LIMITS`**（`schemaVersion: 2`、`maxTopicsPerIssue: 4`、`maxBriefs: 8`、`maxParagraphsLead: 14`、`maxParagraphsColumn: 9`、`maxParagraphChars: 1400`、`maxFiguresPerIssue: 5`、`maxRealFiguresPerIssue: 5`、`maxCodeLines: 18`、`maxWidgetChars: 6144`、`maxWidgetsPerStory: 1`、`maxWidgetsPerIssue: 2`、`tokenBudgetLimit: 32000`）；
  - 跨期去重按 `(relPath, sizeBytes, Math.round(mtimeMs))` 与 `commitHash` 阻断零增量空转（除非用户显式选定 Commit 或点击重排当前期）；超过 4 篇或 32,000 Token 时由 `partitionTopicsIntoEditions` 自动切分为正刊 + `NO.XX · 增刊`；
  - `detectAiStyleWarnings` 检测破折号过量及常见 AI 套话模式；`DANGEROUS_WIDGET_PATTERNS` 静态拦截 `<iframe>` / `fetch` / `XMLHttpRequest` / `WebSocket` / `eval` / `Function` / `localStorage` / `window.open` / `parent` 等危险脚本；`hydrateAndVerifyCodeBlocks` 无条件按真实磁盘或 `git show` 1-based 行切片覆盖代码块 `snippet` 并标记 `verifiedSource: true`。
- **`gazette-styles.js` & `gazette-exemplars.js`**：为 `feature`（深度特写 / NYT）、`economist`（锐评周刊）、`sciam`（科学画报）、`3b1b`（直觉课）、`engblog`（工程深潜）、`nature`（学术通讯）、`poster`（学术路演海报）7 大流派提供跨领域 1,000+ 字标杆样文与记者采访清单。
- **`gazette.js`**：
  - **V3/V4 多角色异步新闻编辑部**（`MAX_CHIEF_EDITOR_ROUNDS = 2` 退稿上限、`PREP_IO_CONCURRENCY = 6` 并发素材读取、Scout `120s` / Reporter `180s` / Writer `150s` / Review `90s` / FactCheck `120s` 独立超时）；
  - **Commit 专刊与背景文档**：选中 Git 提交时自动注入手写改动清单、逐文件 Diff、带行号源码及 `CHANGELOG.md` / `docs/wiki/*.md` / 设计方案与踩坑文档背景上下文；
  - **双轨终审与渐进发行（V4.1）**：Writer 与 Fact-Checker 独立只读审计并行校验数值单位、代码行号与 `[[diff:...]]` 忠实度；`prismGenerate` 支持 `async: true` 立即受理返回 `runId` 避免 5 分钟 RPC 超时，每篇完稿即增量 upsert 同 `editionIssueId`（未就绪槽位呈现实时占位），整期全部完成后才提交 `gazette_reported_sources`。

---

## 4. 5 个 Host RPC（[lib/action-catalog.js](../../../lib/action-catalog.js) & [index.js](../../../index.js)）

全宿主 **183** 个注册动作中 Prism 独占 **5** 个顶层 RPC（`!prismActive()` 时 `index.js` 直接拒绝并隐藏前端入口）：

1. **`prismState`**：读取目录简报分层缓存 / Gazette 近期期数、Git 提交与树采样状态、配置覆盖，以及全量 `appliedLensesByPathKey`、`autoEnterPathKeys`、`autoEnterDisabledPathKeys` 与 `gazette.activeRun`；
2. **`prismPreflight`**：执行有界目录扫描与 4 级白名单分类，计算推荐勾选集合与估算 Token 预算；
3. **`prismGenerate`**：按 `lensId` 执行简报生成、Gazette 编辑侦察（`mode: 'pitch'`）或采编发行（`mode: 'publish' | 'fast-publish'`，支持 `async: true` 后台立即返回 `runId`）及增刊拆分；
4. **`prismConfig`**：聚合读写目录配置、语义预设（`savePreset` 支持 `bindPath` 绑定自定义栏）、Token 账本查询/导出/清空、`generateStatus` / `cancelGenerate`（联动 `cancelSessionSafe` 与 `AbortController`）、`loadMoreGitCommits`（`+20` 增量拉取）、`renderFigure`（本地 ≥ 4 KB 压图/PDF/Office 任意页渲染与 `cropAndTrimPng` 裁剪）以及 `diagnostics` / `probeDiagnostics` / `clearDiagnostics`；
5. **`prismGitDiff`**：读取只读 Git Diff（整条 Commit / 提交范围支持 `mode: 'manifest'`，单文件支持流式 `extractGitDiff` + `pathScope: 'repo'` 跨子目录精确定位），配合 [preview.md](preview.md) 右侧预览栏高亮跳转。

`summarizeAction` 在 [index.js](../../../index.js) 内对 `prismConfig` 与 `prismGenerate` 日志参数做摘要脱敏，防止泄露自定义 prompt。

---

## 5. Client 模块

### 5.1 状态模型与折射图标缓存

- **`src/prism/state.js`**：
  - 定义 `DEFAULT_SPECTRUM_SLOTS`（5 段物理色散区间）与内置透镜描述子 `DEFAULT_BRIEFING_LENS` / `DEFAULT_GAZETTE_LENS`，经 `createLensRegistry()` 对称注册；
  - `computeClientTreeSelection` 与 Host `resolveEffectiveSelection` 保持完全一致的勾选与 Token 预算语义；`partitionTimelineBuckets` 将 `全部` 标签严格限定为新建/修改文件变动（不混入 Git 提交）；
  - 提供模型规格解析 `parsePrismModelSpec` / `describePrismModelSpec`、导航保持判定 `shouldStayInPrismOnNavigate`、三态布尔覆盖 `resolveEffectivePrismBool` 与真实 Token 账本排序/CSV/Markdown 导出（`null` → `'—'`）。
- **`src/prism/prism-icon-cache.js` & `src/prism/icons.js`**：实例作用域 HiDPI 离屏 `<canvas>` 位图 LRU 缓存（零模块级可变状态）；绘制 60° 圆角正三角形水晶棱镜（`PRISM_TRIANGLE_PTS`）与向右下偏折的连续色散楔形（`prismDispersionPointAt`），无 `<canvas>` 环境自动退化为同几何确定性 `<svg>`；`variant: 'badge'` 将高对比阴影预烘焙进位图以零运行时滤镜代价叠放于文件夹图标。

### 5.2 客户端协调器：`src/prism/client.js`

- 维护 `store.prism` 分片、per-window 加载状态与 `activeGazetteRuns`：
  - Briefing 模式每 450ms 轮询进度；Gazette 异步任务（`async: true`）以自调度 `setTimeout`（默认 `gazettePollMs = 750`，最多容忍 `maxGazettePollErrors = 8` 次连续瞬断）同步 `generateStatus` 并在完成后由 `progressDoneHoldMs = 5000` 自动收起；
  - 单篇出稿触发 **5 秒**轻量先读气泡（`persistInCenter: false`），整期发行触发 **12 秒**显著通知并留存 1 条合并记录至通知中心；关闭重开窗口可通过 `gazette.activeRun` 自动 `reattachActiveGazetteRun` 续接；
  - 未初始化目录首次进入时以 `recordHistory: 'if-configured'` 弹出无痕预检（直接取消不写入配置和历史并自动退出 `prismOpen`）；支持从 Diff 胶囊 / 证据栏 / 快讯点击联动右侧预览栏局部行高亮滚屏。

### 5.3 画布与双透镜视图

- **`src/prism/canvas.js`**：薄画布外壳，实现苹果智能风格五层圆角边缘流光（`.prism-edge-glow`：`5px` 内收 `1.75px` 锐利圆角边线 + 三层内散光晕 + `5px` 外晕，双层异速旋转；`loading && !data` 时配合 Layout B 呼吸骨架展示全光谱；`idle` 稳态直接卸载 DOM 节点实现零 GPU 占用）。
- **`src/prism/lenses/briefing.js`**：渲染 Layout B 无框莫兰迪双栏工作台（`is-left` 刊眉行 `.prism-masthead-row` + `splitEditorialHeadline` 组合主标题 + 2～4 莫兰迪语义栏 + 时间线 4 桶；`is-right` 关键指标 + 核心文件导览），内联纯 filenames 胶囊直达预览或打开文件。
- **`src/prism/lenses/gazette*.js`**：
  - `gazette-layouts.js` 实现 7 大刊物定制网格骨架（NYT 特写、经济学人猩红顶线、科学画报、3b1b 黑板剧场、工程深潜、Nature 学术通讯双栏、BetterPoster 2.0 横向展板）；
  - `gazette-rich.js` 实现双轨行内强调（`**...**` 流派强调色 `.gazette-inline-strong` 与 `==...==` 荧光下划线 `<mark class="gazette-inline-under">`，避开带空格代码的 `==` 运算符）、`[[diff:path@sha#L10-L25|说明]]` 内联胶囊、共享 [src/markdown/math.js](../../../src/markdown/math.js) KaTeX MathML（支持 `$E=mc^2$`）与 Shiki 源码块（真实 1-based 行号 + 「⎇ 查看 Diff」）、中文首段 `.is-lead-opening` 与纯英文字母 Drop-Cap 分治；
  - `gazette-infographics.js` 纯 SVG 确定性渲染 9 种矢量图解与数据图（`concept-flow` 依节点/标签长度自动切横向/竖向/双行网格、`before-after`、`evolution-timeline`、`stat-strip`、`economist-chart`、`commit-pulse`、`diff-balance`、`category-mix`、`code-excerpt`），其中竖向小图在后续正文 ≥ 220 字时自动浮动环绕排版；
  - `gazette-widget.js` 严格使用 `<iframe sandbox="allow-scripts" referrerPolicy="no-referrer" srcDoc={...}>`（禁止 `allow-same-origin`），注入 `WIDGET_OFFLINE_CSP`（`default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:;`），经 nonce 校验 `postMessage` 自动把高度钳制于 `[180, 520]px` 并在异常时安全降级；
  - `gazette-pitch-modal.js` 提供阶段 1.5 双栏编辑定稿台（左侧选题编辑/叙事弧光/删改，右侧强制检查全文上限的文件树与 📌 持久跟踪开关，底部实时计算 Token 预算与增刊拆分）。

### 5.4 预检、进度、设置与宿主集成

- **`src/prism/preflight-modal.js`**：统一单树预检确认弹窗（默认折叠、仅自动展开含超限选中文件的父链，支持多选与框选批量勾选、目录文件数 `<50 / 50~199 / ≥200` 分级着色、超 200 文件折叠摘要与驱动器根目录保护）。
- **`src/prism/progress-modal.js`**：右上角非侵入式进度卡片；Briefing 可最小化为工具栏圆环、完成后保留 5 秒；Gazette 采编模式移除关闭按钮（仅保留 `⏹ 停止`、最小化与文件列表展开），默认展开每篇四阶段微进度条（`采风 / 撰稿 / 终审 / 成稿`），最小化后转入右侧通知中心抽屉顶部实时卡片并点亮顶栏脉冲指示点。
- **`src/prism/settings-modal.js`**：4 标签设置弹窗（`目录与刷新 / 全局默认`、`语义/编辑部设置`、`Token 消耗记录`、`诊断与调试`），单目录模式含危险操作区重置配置与缓存（保留账本），支持级联菜单选择 `model@effort` 与 Markdown/CSV 导出。
- **宿主挂载**：[src/windows/frame.js](../../../src/windows/frame.js) 在开启棱镜态时隐藏排序/布局控件并在工具栏左侧渲染雾白磨玻璃光谱页签 `.prism-spectrum-tab`（`[ 目录简报 | 专属报道 ]`）；[src/toaster/folder-badges.js](../../../src/toaster/folder-badges.js)、[src/files/entry-item.js](../../../src/files/entry-item.js)、[src/toaster/rail.js](../../../src/toaster/rail.js) 与 [src/desktop/desktop.js](../../../src/desktop/desktop.js) 统一为有状态文件夹叠加透明棱镜多光谱角标。

---

## 6. 关键不变量与回退

1. **磨玻璃不嵌套与纸面全高约束（[src/ui/styles-prism.js](../../../src/ui/styles-prism.js)）**：在 `data-fm-theme="glass"` 下 `.prism-canvas` 与 `.gazette-*` 滚动容器内严禁嵌套 `backdrop-filter` 与 `content-visibility: auto`（`.prism-spectrum-tab` 位于工具栏而非滚动画布内）；在 `.prism-scroll`（`flex-direction: column`）内 `.gazette-scroll` 保持 `background: transparent`、`.gazette-sheet` 显式声明 `flex: 1 0 auto; min-height: 100%`，保证长文滚屏与纸感浅色/暗夜切换无半屏色差；
2. **只读沙箱与 3 条归档上限**：Channel 2 与新闻编辑部代理全部限定为临时 `internal-workspace/prism` 只读会话，严格禁止读取 `.env`、私钥与用户排除目录；收尾执行 `flush → 提取真实 usage → archiveAndTrimSessions(..., { keepArchived: 3 })`；
3. **停用平滑退化**：当 [cordis.patch.yml](../../../cordis.patch.yml) 中 `pinocchio-prism` 停用或禁用时，Host 不加载 `sql.js`、不建 `fs.watch` 句柄，`info.prism = false`，前端零下载 `client-prism.js` 且隐藏一切按钮、角标与右键菜单，窗口完全回退标准文件浏览体验。
