# 安全政策与权限说明（Security Policy）

## 1. 本地权限模型与设计边界

**匹诺曹桌面（DSH Pinocchio）** 是运行在用户本地 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 宿主进程中的桌面级文件管理与多智能体工作台插件。在设计上，其权限边界如下：

### 本地文件系统访问
- **设计即具备本地文件读写权限**：一旦在用户的 DSH Profile 中安装并启用，Host 半（`index.js` 与 `lib/core.js`）运行在当前操作系统用户的权限上下文中，可通过本地同源鉴权路由对用户本机磁盘及挂载驱动器执行浏览、预览、复制、移动、重命名、归档压缩/解压、回收站迁移及写入操作。
- **同源、Owner-Only 鉴权与传输防护**：全部 7 组 / 13 条本地精确 HTTP 路由（`/api/pinocchio/rpc`、`/api/pinocchio/pdf`、`/api/pinocchio/wallpaper`、`/api/pinocchio/upload`、`/api/pinocchio/held-blob`、`/api/pinocchio/session-upload` 及 7 条 `/api/pinocchio/bundle/<name>.js`）均显式声明 `auth: 'required'`——在 DSH `0.3.0+` 校验 WebServer 准入的 `peer.principal.kind === 'owner'`（非 owner Peer 返回 `403`），在 DSH `0.2.2` 回退 `connection.requestRejection` 同源鉴权；文件上传路由限制单文件上限 `2 GB`、先写 `.part` 临时文件再原子重命名，并拒绝路径穿越；PDF、自定义壁纸（`/api/pinocchio/wallpaper`）、待发附件读取（`/api/pinocchio/held-blob`）与懒加载分块路由均限制 `Sec-Fetch-Dest` 目标类型以防止跨站滥用。

### 只读沙箱与 AI 交互安全
- **溯流 · 证据墙（`pinocchio-upstream`）与 AI 阶段划分 / 棱镜采风**：
  - 隐藏溯源与只读分析智能体强制绑定 **`sandbox: 'read-only'`** 权限预设，并配备 `pendingInput` 熔断器（一旦触发任何待审批写入/交互请求立即自动 `cancel` 终止）。
  - 跨目录补充线索文件严格走安全内联只读上限（`64 KB`）并拦截二进制与越界路径；所有引用路径均经词法与 `realpath` 边界校验。
- **显式确认原则**：AI 面板、工作区总管（AI Supervisor）与待处理收件箱中的任何文件修改、命令行执行或外部工具审批均要求用户**显式手动点击批准**，系统绝不自动批准。
- **专属报道离线交互沙盒**：模型生成的交互卡片经 Host 静态清洗后，仅在 `<iframe sandbox="allow-scripts">` 与严格离线 CSP（`default-src 'none'`）中运行，禁止访问宿主环境或外网。

### 凭证、隐私数据与本地缓存
- **凭证读取与日志脱敏**：余额查询组件（`pinocchio-balance`）仅通过 DSH 宿主 `credentials` 服务读取 `DEEPSEEK_API_KEY`（或降级调用宿主账号接口），并在运行日志中对密钥与敏感载荷脱敏。
- **本地缓存与存储明文说明**：图片缩略图、系统图标、Office 首页快照、转换后的 PDF 与卡片摘要存放在本地 `cache/` 目录，配置、账本与本地 SQLite 数据库存放在用户目录（Windows：`%LOCALAPPDATA%\dsh-pinocchio\`）。上述本地缓存与数据库均按本地文件明文存放，请妥善保护操作系统账户安全；需要清理缓存时可在桌面「控制中心」内一键清除。

---

## 2. 受支持版本

| 版本范围 | 安全修复支持 |
|---|---|
| `0.7.x`（最新发行版与 `main` 分支） | 支持 |
| `< 0.7.3`（历史未公开发行版本） | 不再支持 |

---

## 3. 如何报告安全漏洞（负责任披露）

如果你在 **DSH Pinocchio** 中发现了安全漏洞（例如：HTTP 路由鉴权绕过、路径穿越、归档解压 Slip 漏洞、交互沙盒逃逸、意外凭证泄漏等），**请勿直接提交公开的 GitHub Issue**。

请通过 GitHub 提供的私密报告通道提交：

- 前往本仓库的 **Security** 页签 → 点击 **Report a vulnerability**（或直接访问 [GitHub Private Vulnerability Reporting](https://github.com/1shero/dsh-pinocchio/security/advisories/new)）。

报告时请尽可能提供：
1. 漏洞类型、影响组件与触发路径（Host 路由 / RPC 动作 / 前端组件 / 归档解析等）；
2. 最小可复现步骤或概念验证说明；
3. 影响评估与环境版本（DSH Pinocchio 版本、操作系统、Node.js 版本）。

维护者将在收到私密报告后尽快确认受理、评估修复方案，并在修复发布后通过 Security Advisory 公开致谢（如你愿意署名）。

---

## 4. 提交日志与诊断文件前的脱敏提醒

无论提交公开 Issue 还是私密安全报告，在附带以下文件前，请务必检查并删除敏感信息：

- `%LOCALAPPDATA%\dsh-pinocchio\log.jsonl`（或 `~/.local/share/dsh-pinocchio/log.jsonl`）
- `%LOCALAPPDATA%\dsh-pinocchio\upstream\diagnostics.jsonl`
- 浏览器/Electron DevTools 控制台截图或网络请求头

请特别注意脱敏：**本机用户名与工作目录路径、私有文档正文或代码片段、API Key、内网 IP 地址以及 `dsh-auth-*` 认证 Cookie**。
