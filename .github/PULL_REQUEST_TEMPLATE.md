## 变更摘要 / Summary

<!-- 简明说明本次 PR 解决了什么问题或新增了什么能力（What & Why） -->

- 关联 Issue（如有）：Closes #

## 变更范围与宿主重启影响 / Scope & Restart Impact

- [ ] 仅修改客户端源码（`src/`），已同步重建 `client.js` 与对应 `client-*.js`（用户刷新页面即可生效）
- [ ] 修改了 Host 端或清单（`index.js`、`lib/`、`cordis.patch.yml`、`locale/`、`package.json`），**需要完整重启 DSH 生效**
- [ ] 文档、测试或 CI/模板调整

## 验证与自检清单 / Verification Checklist

- [ ] 已运行 `npm run format:check` 并通过
- [ ] 已运行 `npm run test:full`（含 4 项结构守卫）并全部通过
- [ ] 如修改了 `src/`，已运行 `npm run build:promote` 并提交最新生成的 `client.js` 与全部 `client-*.js`
- [ ] 已确认未提交本机用户名路径、个人邮箱、内网 IP、密钥或 UTF-8 BOM
- [ ] 未在日常 PR 中擅自修改 `package.json` 版本号或公开 `CHANGELOG.md` 发行头部
