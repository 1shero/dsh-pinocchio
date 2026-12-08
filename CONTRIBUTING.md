# 参与贡献指南（Contributing to DSH Pinocchio）

感谢你关注并准备参与 **匹诺曹桌面（DSH Pinocchio）** 的开发！无论是修复一个小 Bug、优化桌面动效、完善预览支持，还是补充测试用例与文档，都非常欢迎。

---

## 1. 环境准备与本地克隆

- **操作系统**：主要验证平台为 **Windows 10 / 11**（Host 测试与构建可在 Node.js 环境下运行，完整桌面端验证建议在 Windows 上联调）。
- **Node.js**：推荐 **Node.js 22 LTS**（本项目使用原生 ESM，无 TypeScript 编译步骤）。

```bash
git clone https://github.com/1shero/dsh-pinocchio.git
cd dsh-pinocchio
npm install
```

运行一次快速自检确认本地环境就绪：

```bash
npm test
```

---

## 2. 将开发副本联调挂载到 DeepSeek Harness

开发模式下无需每次打包，直接把当前仓库软链进 DSH profile 即可持续改代码：

1. 在 DSH 中关闭/禁用此前安装的发行版副本（若有）。
2. 将当前克隆仓库接入目标 profile（以桌面端默认 profile `%USERPROFILE%\.dsh\profiles\desktop\` 为例）：
   - 可让 DSH 内 AI 助手执行 `plugin_manager` 的 `install_bundle`，目标指向你本地克隆仓库的绝对路径；
   - 或手动将 profile `package.json` 的 `dependencies["dsh-pinocchio"]` 设为 `"link:<仓库路径>"` 并在 `dsh.profile.bundles` 中启用 `"dsh-pinocchio"`，同时确保 `node_modules\dsh-pinocchio` 指向本仓库。
3. **重启前务必检查 JSON 零 BOM**：

```bash
npm run check:profile
```

> **重要**：DSH 宿主启动时使用裸 `JSON.parse` 读取 profile 与插件的 `package.json`。在 Windows PowerShell 5.1 中使用 `Out-File -Encoding utf8` 或 `Set-Content` 写入 JSON 会带入 UTF-8 BOM（`EF BB BF`），导致应用启动即白屏致命错误。如遇 BOM，可运行 `npm run fix:bom` 原地剥除。

### 并存测试构建（Coexist Release）

如需在本机同时验证打包产物而不污染已链接的开发副本，可运行：

```bash
npm run release:coexist
```

它会生成独立包名 `dsh-pinocchio-release`（组件 ID 带 `-release` 后缀）至 `release/dsh-pinocchio-<version>-release/`。**注意：开发副本与并存发行副本注册相同的 `/api/pinocchio/*` 路由，切勿同时启用；切换前必须先禁用旧副本。**

---

## 3. 开发修改如何生效（Host 重启 vs Client 重建）

插件分为运行在 DSH 主进程的 **Host 半** 与运行在浏览器/Electron 渲染进程的 **Client 半**：

| 修改范围 | 生效方式 | 原因说明 |
|---|---|---|
| `index.js`、`lib/**/*.js`、`lib/**/*.ps1`、`cordis.patch.yml`、`locale/*.json`、`package.json` | **完整退出并重启 DSH** | Node.js ESM 模块缓存与路由/组件注册只在进程启动时加载，刷新页面不生效 |
| `src/**/*.js` | 运行 `npm run build:promote`，然后**刷新页面** | 客户端由 `esbuild` 打包为 `client.js` 与 7 个懒加载分块（`client-*.js`），宿主直接加载预构建产物 |

> **切勿手动编辑 `client.js`、`client-*.js` 或 `*.next.js`**：它们全部是 `build.mjs` 生成的构建产物。
>
> - `npm run build`：仅输出 `client.next.js` 与 `client-*.next.js`（不覆盖当前正在加载的文件，可用于预览体积或做新鲜度比对）。
> - `npm run build:promote`：构建并直接覆写 `client.js` 与全部 7 个 `client-*.js`（`shiki`、`katex`、`prism`、`toaster`、`workspace-manager`、`theme-light`、`ui-overlays`）。

---

## 4. 四项架构与代码守卫

每次运行 `npm test` 或 `npm run test:full` 时，测试入口会自动优先执行以下 4 项静态守卫：

1. **分层与零循环依赖守卫（`npm run check:imports`）**
   - 检查 `src/` 下所有 `import` 与 `export ... from` 边，禁止循环依赖，且严格禁止下层引用上层：
     - Layer 0：`core/`（不依赖其它业务层）
     - Layer 1：`ui/`（共享展示原语与样式模块）
     - Layer 2：`windows/`、`files/`、`preview/`、`ai/`、`desktop/`、`supervisor/`、`toaster/`、`prism/`、`upstream/`
     - Layer 3：`app.js`、`index.js`、`chunks/`（装配根与分块入口）
2. **零模块级可变状态守卫（`npm run check:state`）**
   - 除 `src/app.js`、`src/index.js` 与只减不增的 `scripts/state-allowlist.json`（仅测试专用 `ai/test-mux.js`）外，禁止在模块顶层声明 `let`/`var` 或顶层 `new Map/Set/WeakMap/WeakSet`。请通过工厂函数参数注入或挂载在实例闭包内，保证可多实例装配与测试隔离。
3. **零 BOM 清单守卫（`npm run check:manifests`）**
   - 校验仓库根目录 `package.json`、`cordis.patch.yml` 与 `release/*/` 下所有清单均无 UTF-8 BOM 且 JSON 解析无误。
4. **Host 动作词表一致性守卫（`node scripts/check-action-catalog.mjs`）**
   - 双向核对 `index.js` 中唯一的 `switch (action)` 与 `lib/action-catalog.js` 的 `ACTION_NAMES`（当前 183 个动作），确保无漏登记、无冗余与无重复 case；新增 RPC 动作时必须同时在 `lib/action-catalog.js` 补充日志脱敏摘要与缓存失效范围分类。

---

## 5. 代码格式化规范

项目使用 `prettier@3.10.1`（配置文件 `.prettierrc.json`）：单引号、无分号、全尾逗号、行宽 120、2 空格缩进、LF 换行。

- 运行 `npm run format` 自动格式化源码、脚本与测试；
- 运行 `npm run format:check` 仅作检查。
- **范围边界（`.prettierignore`）**：`*.md` Markdown 文档、预构建产物 `client.js` / `client-*.js` / `*.next.js`、`LICENSE`、`package-lock.json`、`.github/`、`docs/` 等**不参与 Prettier 格式化**，避免中文长文整页重排或产生巨大二进制差异。

---

## 6. 常用命令速查

```bash
npm test                  # 快速测试（4 项结构守卫 + 110 项核心单元/契约套件，共 114 项）
npm run test:full         # 全量测试（4 项结构守卫 + legacy + AI + 磁盘缓存集成，共 142 项）
npm run test:ai           # 仅运行 AI 面板相关测试套件
npm run test:legacy       # 仅运行桌面/文件/窗口/预览/棱镜/溯流套件
npm run test:integration  # 仅运行缓存磁盘层级集成测试
npm run format:check      # Prettier 格式检查
npm run build             # 试构建 *.next.js（不覆写线上产物）
npm run build:promote     # 构建并更新 client.js 与 7 个 client-*.js 分块
npm run check:size        # 对比 client.js 与基线体积
npm run release           # 构建标准离线发行包到 release/dsh-pinocchio-<ver>/
npm run release:coexist   # 构建并存测试发行包到 release/dsh-pinocchio-<ver>-release/
```

---

## 7. 提交 PR 前检查清单与版本纪律

### PR 提交前自检

1. 如修改了 `src/` 下的任意客户端代码，务必运行 **`npm run build:promote`**，并在提交中一并包含更新后的 `client.js` / `client-*.js`（CI 会执行字节级新鲜度比对，产物过期将直接失败）。
2. 确保 **`npm run format:check`** 100% 通过。
3. 确保 **`npm run test:full`** 全部通过（如新增特性或修复边界 Bug，请补充对应单测并在 `test/run.mjs` 注册）。
4. 检查变更是否触及 Host 端（`index.js`、`lib/` 等），并在 PR 说明中明确勾选「是否需要完整重启 DSH」。
5. 确保未引入本机绝对路径、个人邮箱、内网 IP、密钥或 UTF-8 BOM。

### 版本号保守原则（Version Conservation）

本项目当前处于早期 `0.x` 演进阶段。**日常 Bug 修复与功能 PR 请勿自行递增 `package.json` 的 `version` 或修改 `CHANGELOG.md` 发行头部**——版本号与公开 `CHANGELOG.md` 仅由维护者在正式发版切 Tag 时统一更新。

### 提交流程

1. Fork 本仓库并从 `main` 创建专注单一主题的分支（例如 `fix/preview-scroll-anchor` 或 `feat/finder-quicklook`）；
2. 参考 [Wiki 架构手册](docs/wiki/Home.md) 遵循模块分层与边界约束完成开发与自测；
3. 提交清晰、原子化的 Commit，并在 GitHub 创建 Pull Request 时完整填写 PR 模板；
4. 保持 CI（`ci.yml`）全绿，配合 Reviewer 意见完成微调与合并。
