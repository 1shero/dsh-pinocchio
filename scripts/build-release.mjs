// Builds a self-contained plugin directory under release/ that can be installed
// as-is: the client bundle is already built, so the copy needs no npm install.
//
// Default (`npm run release`): canonical public identity (`dsh-pinocchio`).
// Coexist (`npm run release:coexist` / `--coexist`): renamed (`dsh-pinocchio-release`)
// so it can be installed next to a development copy without colliding on package
// or component ids.
import { execFileSync } from 'node:child_process'
import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const pkgRoot = path.resolve(here, '..')
const repoRoot = pkgRoot

export function resolveReleasePlan(pkg, options = {}) {
  const coexist = Boolean(options.coexist)
  const basePackageName = pkg.name
  const idSuffix = coexist ? '-release' : ''
  const packageName = basePackageName + idSuffix
  const outDirName = `${basePackageName}-${pkg.version}${idSuffix}`
  return {
    coexist,
    basePackageName,
    packageName,
    idSuffix,
    outDirName,
    version: pkg.version,
  }
}

export function rewriteCordisPatch(patchText, plan) {
  const baseName = plan.basePackageName || 'dsh-pinocchio'
  if (!plan.idSuffix && plan.packageName === baseName) {
    return patchText
  }
  return patchText
    .replace(/(\bid:\s*)([a-z0-9-]+)/g, (match, prefix, id) => prefix + id + plan.idSuffix)
    .split(baseName)
    .join(plan.packageName)
}

export function buildReleaseManifest(pkg, plan) {
  const manifest = {
    name: plan.packageName,
    version: pkg.version,
    private: Boolean(plan.coexist),
    type: pkg.type || 'module',
    description: pkg.description,
  }
  if (pkg.license !== undefined) manifest.license = pkg.license
  if (pkg.author !== undefined) manifest.author = pkg.author
  if (pkg.keywords !== undefined) manifest.keywords = pkg.keywords
  if (pkg.repository !== undefined) manifest.repository = pkg.repository
  if (pkg.bugs !== undefined) manifest.bugs = pkg.bugs
  if (pkg.homepage !== undefined) manifest.homepage = pkg.homepage
  if (pkg.engines !== undefined) manifest.engines = pkg.engines
  manifest.exports = pkg.exports
  manifest.dsh = pkg.dsh
  return manifest
}

export function buildInstallDoc(plan) {
  const suffix = plan.idSuffix
  const modeSummary = plan.coexist
    ? `包名：\`${plan.packageName}\`（本地并存测试副本，与开发副本 \`${plan.basePackageName}\` 不同，可以同时存在）。`
    : `包名：\`${plan.packageName}\`（标准发布包）。`
  const conflictTarget = plan.coexist ? plan.basePackageName : `${plan.basePackageName}-release`
  const conflictLead = plan.coexist
    ? `**不要与开发副本同时启用**：两者都会注册主面板 \`pinocchio\`。安装本包前，请先在插件管理器里禁用 \`pinocchio\`。`
    : `**不要与本地并存副本同时启用**：同一时刻只能启用一个 \`pinocchio\` 主面板实例；若已启用并存测试副本，请先禁用 \`pinocchio-release\`。`

  return `# 安装说明 — 匹诺曹桌面（DSH Pinocchio）

这是一个**已构建**的插件包（客户端 \`client.js\` 已打包好），不需要 \`npm install\`、
不需要构建，也不需要本仓库的其他文件。

${modeSummary}

## 前置条件

- 操作系统：**仅支持 Windows 10 / Windows 11**（尚未针对 macOS / Linux 进行适配与测试，特别是系统图标、缩略图、盘符导航与桌面壳交互）
- 已安装 **DeepSeek Harness \`0.2.2\`**（基于桌面版 \`0.2.2-rc.5\` 开发测试，**未对更早版本做兼容性测试**）
- 目标 profile 可写（默认 \`%USERPROFILE%\\.dsh\\profiles\\desktop\`）

## 升级 / 换装（重要）

两个副本**不能同时启用**：它们注册同一个 Host 路由与同一个主面板。正确顺序是：

1. 在插件管理器里**禁用**旧版本（例如 \`${conflictTarget}\`）；
2. 安装本包（\`install_bundle\`）；
3. **完全重启应用**；
4. 确认可用后，再移除旧包。

反过来（先装后禁）会在宿主 apply 时报
\`webserver: duplicate exact route "/api/pinocchio/rpc"\`。

## 安装（推荐：交给 AI 助手执行）

把**本目录**（直接包含 \`package.json\` 的目录）告诉 AI 助手即可。若助手的工作目录是仓库根，相对路径就是：

\`\`\`
release/${plan.outDirName}
\`\`\`

若是从 GitHub Releases 下载离线压缩包安装，请把压缩包直接解压到父目录（例如 \`D:\\Plugins\\\`，压缩包自带顶层目录 \`${plan.outDirName}\`），再把**直接包含 \`package.json\` 的目录**（例如 \`D:\\Plugins\\${plan.outDirName}\`）传给 \`install_bundle\`。

然后让助手执行：

1. 用 \`plugin_manager\` 安装（目标即为上面的相对路径，助手会解析成绝对路径）：

   \`\`\`
   action: install_bundle
   target: release/${plan.outDirName}
   \`\`\`

2. **完全退出应用再启动**（Host 半部改动必须进程级重启；刷新页面不生效）。

3. 启动后打开桌面：侧栏面板里的桌面图标，或按 \`Ctrl+Alt+E\`。

## 手动安装（不使用 AI 助手时）

\`\`\`powershell
# 在仓库根执行；$src 指向本目录
$src  = ".\\release\\${plan.outDirName}"
$dest = "$env:USERPROFILE\\.dsh\\profiles\\desktop\\node_modules\\${plan.packageName}"
New-Item -ItemType Directory -Force -Path $dest | Out-Null
Copy-Item -Recurse -Force "$src\\*" $dest

# 在 profile 的 package.json 里登记依赖与 bundle：
#   dependencies: "${plan.packageName}": "file:<本目录绝对路径>"
#   dsh.profile.bundles: 追加 "${plan.packageName}"

# 完全重启应用
\`\`\`

## 包含的组件

\`cordis.patch.yml\` 会插入十个条目，可在插件管理器里分别开关：

| 条目 | 作用 |
|---|---|
| \`pinocchio${suffix}\` | 主插件：桌面、窗口、文件操作、AI 列 |
| \`pinocchio-selftest${suffix}\` | 顶栏「自检」按钮（10 项 UI 用例，临时目录 + 自动清理） |
| \`pinocchio-thumbs${suffix}\` | 图标与缩略图（关闭后回退为字形） |
| \`pinocchio-preview${suffix}\` | 文件预览列（关闭后没有 ▤ 按钮，宿主拒绝预览请求） |
| \`pinocchio-ai${suffix}\` | AI 面板（关闭后无 AI 按钮/标签/输入框，窗口退化为文件管理器） |
| \`pinocchio-workspace-manager${suffix}\` | 工作区总管：桌面入口与三栏工作区管理器 |
| \`pinocchio-balance${suffix}\` | 顶栏右上角 DeepSeek 余额查询、峰谷时段与记账面板（集成改编自 DeepSeek-Balance-Whale-Widget，MIT） |
| \`pinocchio-toaster${suffix}\` | 面包机：批量 AI 文件处理与右侧停放区 |
| \`pinocchio-prism${suffix}\` | 棱镜视图：多光谱目录简报、预检树与真实 Token 账本 |
| \`pinocchio-upstream${suffix}\` | 溯流证据墙：隐藏只读 Agent 溯源图谱、双视图浮窗与原型诊断台 |

${conflictLead}

## 依赖

- 图片缩略图与预览使用 **sharp**：优先复用 DSH 自带的（\`app.asar\` 内），
  找不到时自动降级为"无缩略图"，不影响其他功能。
- PDF 预览使用 **PDFium 的 WebAssembly 构建**（\`@hyzyla/pdfium\`，MIT；引擎 BSD-3），
  已随包放在 \`vendor/@hyzyla/pdfium\` 下，无需联网、无需安装。
  渲染在**可回收的 worker 线程**里执行（最多 6 页或闲置 60 秒后回收），
  因为 PDFium 的 WASM 堆不会归还操作系统，长期复用会持续占内存。
- SQLite 存储使用纯 WebAssembly 的 **sql.js**（MIT），已随包放在 \`vendor/sql.js\` 下（含原始 \`LICENSE\`）。
- 前端预构建产物内捆绑了 **Shiki**（代码高亮，MIT）、**KaTeX**（LaTeX 公式，MIT）与 **micromark / mdast**（Markdown / GFM 解析，MIT），完整第三方许可文本见随包附带的 \`THIRD_PARTY_NOTICES.md\`。
- 系统图标使用常驻 PowerShell 进程（\`lib/shell-icon.ps1\`），目前仅面向 Windows 10/11 适配与验证。

## 卸载

在插件管理器里移除 \`${plan.packageName}\`，然后重启应用。
用户设置与日志保存在 \`%LOCALAPPDATA%\\dsh-pinocchio\\\`，可一并删除。
`
}

// Host-side modules outside lib/ that index.js/lib/*.js import directly. The
// Host half imports a real source tree now (protocol adapter, assistant
// text/process folding, native row labels, format/settings helpers), so ship
// every .js module under the required subtrees with the same layout. Copying
// only a hand-picked file list makes a release install fail with
// ERR_MODULE_NOT_FOUND and takes the whole Host plugin down.
async function copyHostSourceTree(from, to, keep = /\.js$/) {
  await mkdir(to, { recursive: true })
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name)
    if (entry.isDirectory()) {
      await copyHostSourceTree(source, path.join(to, entry.name), keep)
      continue
    }
    // Only source files: the client bundle is already built and browser-only
    // sources/assets do not belong in the Host artifact.
    if (entry.isFile() && keep.test(entry.name)) await cp(source, path.join(to, entry.name))
  }
}

export async function buildRelease({ coexist = false } = {}) {
  const pkg = JSON.parse(await readFile(path.join(pkgRoot, 'package.json'), 'utf8'))
  const plan = resolveReleasePlan(pkg, { coexist })
  const outDir = path.join(repoRoot, 'release', plan.outDirName)

  console.log('[release] building client bundle for ' + plan.packageName + '…')
  // The client registers a module factory under the package id baked into the
  // bundle. Building with the target id is required: copying a differently
  // keyed bundle would register under the wrong id or collide on boot.
  execFileSync(process.execPath, [path.join(pkgRoot, 'build.mjs')], {
    stdio: 'inherit',
    cwd: pkgRoot,
    env: Object.assign({}, process.env, { FM_PLUGIN_ID: plan.packageName }),
  })

  await rm(outDir, { recursive: true, force: true })
  await mkdir(path.join(outDir, 'lib'), { recursive: true })

  // client.next.js carries the target id; the development client.js is untouched.
  await cp(path.join(pkgRoot, 'client.next.js'), path.join(outDir, 'client.js'))
  for (const entry of await readdir(pkgRoot)) {
    const m = /^client-([a-z0-9-]+)\.next\.js$/.exec(entry)
    if (!m) continue
    await cp(path.join(pkgRoot, entry), path.join(outDir, `client-${m[1]}.js`))
  }
  for (const file of ['index.js', 'icon.svg']) {
    await cp(path.join(pkgRoot, file), path.join(outDir, file))
  }

  for (const docFile of ['README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md']) {
    try {
      await cp(path.join(pkgRoot, docFile), path.join(outDir, docFile))
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error
      console.warn(`[release] ${docFile} not found; skipping`)
    }
  }

  await copyHostSourceTree(path.join(pkgRoot, 'locale'), path.join(outDir, 'locale'), /\.json$/)
  await copyHostSourceTree(path.join(pkgRoot, 'src', 'ai'), path.join(outDir, 'src', 'ai'))
  await copyHostSourceTree(path.join(pkgRoot, 'src', 'core'), path.join(outDir, 'src', 'core'))

  // lib/*.js are the host-side modules; the *.ps1 worker script must travel too,
  // and nested lib/ subtrees (such as lib/prism-lenses/*.js) are imported by the
  // Host, so copy them recursively instead of a flat top-level pass.
  await copyHostSourceTree(path.join(pkgRoot, 'lib'), path.join(outDir, 'lib'), /\.(js|ps1)$/)

  // Runtime dependency: PDFium's WASM build (MIT wrapper, BSD-3 engine). Shipped under
  // vendor/ so `pnpm add` / `install_bundle` preserves it offline without network or npm install.
  try {
    await cp(
      path.join(pkgRoot, 'node_modules', '@hyzyla', 'pdfium'),
      path.join(outDir, 'vendor', '@hyzyla', 'pdfium'),
      {
        recursive: true,
        dereference: true,
      },
    )
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error
    console.warn('[release] @hyzyla/pdfium not installed; PDF previews will be unavailable')
  }

  // Trim the package to what the Node ESM path needs: the base64/browser/cdn/worker
  // builds and type declarations are ~8MB of dead weight in a shipped artifact.
  try {
    const distDir = path.join(outDir, 'vendor', '@hyzyla', 'pdfium', 'dist')
    const dead = /^(pdfium\.wasm\.base64-|index\.(cjs|esm\.base64|esm\.cdn|esm\.browser|esm\.worker)\.)|\.d\.(ts|cts)$/
    for (const name of await readdir(distDir)) {
      if (dead.test(name)) await rm(path.join(distDir, name), { force: true, recursive: true })
    }
    for (const name of await readdir(path.join(distDir, 'vendor'))) {
      if (/\.d\.(ts|cts)$/.test(name)) await rm(path.join(distDir, 'vendor', name), { force: true })
    }
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error
  }

  // Runtime dependency: pure WASM SQLite (`sql.js`) under vendor/ for Prism,
  // AI turn summaries, Notification Center, and Upstream without native `.node` bindings.
  try {
    const sqlSrc = path.join(pkgRoot, 'node_modules', 'sql.js')
    const sqlDst = path.join(outDir, 'vendor', 'sql.js')
    await mkdir(path.join(sqlDst, 'dist'), { recursive: true })
    await cp(path.join(sqlSrc, 'package.json'), path.join(sqlDst, 'package.json'))
    await cp(path.join(sqlSrc, 'LICENSE'), path.join(sqlDst, 'LICENSE'))
    await cp(path.join(sqlSrc, 'dist', 'sql-wasm.js'), path.join(sqlDst, 'dist', 'sql-wasm.js'))
    await cp(path.join(sqlSrc, 'dist', 'sql-wasm.wasm'), path.join(sqlDst, 'dist', 'sql-wasm.wasm'))
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error
    console.warn('[release] sql.js not installed; Prism WASM SQLite will be unavailable')
  }

  // Rewrite the bundle patch when building a coexist copy; canonical releases
  // keep the exact component ids and package name from cordis.patch.yml.
  const patch = await readFile(path.join(pkgRoot, 'cordis.patch.yml'), 'utf8')
  await writeFile(path.join(outDir, 'cordis.patch.yml'), rewriteCordisPatch(patch, plan), 'utf8')

  // The release manifest drops build-time fields: there is nothing to install or
  // compile at the destination.
  const releasePkg = buildReleaseManifest(pkg, plan)
  await writeFile(path.join(outDir, 'package.json'), JSON.stringify(releasePkg, null, 2) + '\n', 'utf8')

  await writeFile(path.join(outDir, 'INSTALL.md'), buildInstallDoc(plan), 'utf8')

  console.log('[release] wrote ' + outDir)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildRelease({ coexist: process.argv.includes('--coexist') })
}
