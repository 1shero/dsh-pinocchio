# balance（余额监控、峰谷倒计时与消费记账）

> [src/desktop/balance-helpers.js](../../../src/desktop/balance-helpers.js)、[src/desktop/balance-modals.js](../../../src/desktop/balance-modals.js)、[src/desktop/balance-widget.js](../../../src/desktop/balance-widget.js) 与 Host 侧 [lib/balance-component.js](../../../lib/balance-component.js)、[lib/balance.js](../../../lib/balance.js)、[lib/balance-accounting.js](../../../lib/balance-accounting.js)、[lib/balance-service.js](../../../lib/balance-service.js) 共同实现桌面顶栏 DeepSeek 余额查询、北京时间峰谷倒计时、本地固定点精确记账与预算预警。

作为可选组件 `pinocchio-balance`（包导出 `dsh-pinocchio/balance`，入口 [lib/balance-component.js](../../../lib/balance-component.js)）交付，由 Host `info.balance` 能力门控制；禁用后全部 `balance*` RPC 统一返回 `{ ok: false, disabled: true }`，顶栏不渲染胶囊，后台 `session/event` 记账监听与定时轮询均不启动。

---

## 1. 设计目标与组件懒加载机制

- **设计目标**：在 `.fm-topbar` 右侧提供常驻轻量的余额状态点、北京时间峰谷时段切换倒计时、独立账本对账校正（把“余额观测差额”与“Token 估算花费”彻底隔离）以及低余额/日预算提醒；
- **按需装载边界**：`createBalanceWidget` 打包于 [src/chunks/ui-overlays.js](../../../src/chunks/ui-overlays.js)（`client-ui-overlays.js`）；当 `info.balance === true` 时由 [src/app.js](../../../src/app.js) 经 `lazyChunkShell` 挂载到 [src/desktop/desktop.js](../../../src/desktop/desktop.js) 顶栏，切离桌面标签页（`active === false`）自动暂停轮询，停留桌面内即便窗口最小化也保持 60s 自调度轮询以确保预警不断档。

---

## 2. Host 模块（`lib/balance-*.js`）

### 2.1 `lib/balance-component.js` & `lib/balance.js`

- `balanceActive()` / `setBalanceActive(boolean)`：由 Cordis 插件 `apply(ctx)` 生命周期开关管理，决定 RPC 能力门与事件监听是否激活。

### 2.2 `lib/balance-accounting.js`（定点数会计与对账纯函数）

严格分离“余额观测快照”与“Token 估算花费”，防止把充值或跨设备消费误算为本机花费：

- **定点数算术**：使用 `SCALE = 100000000`（`moneyUnits`、`preciseMoney`、`addMoney`、`sumMoney`），消除 IEEE-754 浮点精度漂移；
- **北京时间自然日**：`beijingDay(time)`、`dayOffset(day, offset)`、`partialDayInfo(day, row, now)`（观测首末距北京午夜缺口 `> PARTIAL_GAP_MS = 10 分钟` 标记为 `partialDay`，界面显式提示局部观测）；
- **观测、多账户拆分与校正**：`observeBalance`（拒绝乱序/重复样本并按 `scope-currency` 区分账户账簿）、`balanceSummary`、`bookBreakdown`、`accountingDays`、`reconcileBalance`（支持带 `revision` 并发乐观锁 409 校验的充值/他端扣费手工核对校正）。

### 2.3 `lib/balance-service.js`（双路查询、峰谷定价与损坏恢复）

`createBalanceService({ dataDir, dshHome, getHostService, onHostEvent, fetchImpl, isActive, now, onLog })`：

- **双路查余额**（缓存 `BALANCE_TTL_MS = 25000`，强制 `dns.setDefaultResultOrder('ipv4first')` 防 IPv6 断流）：
  1. 优先读取宿主 `credentials` 服务中的 `DEEPSEEK_API_KEY` 请求 `https://api.deepseek.com/user/balance`；
  2. 失败或未配置 Key 时回退宿主 `deepseekAccount.getBalance`（超时 `ACCOUNT_FALLBACK_MS = 5000`）。
- **峰谷时段与定价表**：
  - 北京时间工作日高峰：`PEAK_HOURS = [[9, 12], [14, 18]]`；`WEEKEND_VALLEY_FROM_SEC` 起周末全天谷价，`HOLIDAY_VALLEY_FROM_SEC` 起命中 `HOLIDAY_VALLEY` 法定节假日全天谷价；
  - 区分基础模型 `BASE_PRICE`（`deepseek-flash` / `deepseek-v4-flash`：`hit [0.02, 0.04]` / `miss [1, 2]` / `out [4, 8]` 元/百万 Token）与 Pro 模型 `PRO_PRICE`（`deepseek-v4-pro`：`hit [0.15, 0.3]` / `miss [4.5, 9.0]` / `out [13.5, 27.0]`）。
- **实时事件记账与落盘布局**：
  - 监听宿主 `session/event` 在 `turn/end` 提取本轮精确 Token 用量按当刻峰谷单价记账（内存 `turnAggs` 上限 500 条、24h TTL）；
  - 持久化位于 `%LOCALAPPDATA%\dsh-pinocchio\balance-usage.json`（及超 90 天明细 / 超 365 天归档文件 `balance-usage-archive.json`），文件损坏时自动改名为 `.corrupt-<ts>.bak` 备份重建；首次启动支持从旧版 `$DSH_HOME/.dshw-usage.json` 单次只读迁移。
- **7 个 Host RPC 动作（[lib/action-catalog.js](../../../lib/action-catalog.js)）**：
  `balanceGet`、`balanceRecords`、`balanceSettingsGet`、`balanceSettingsSave`、`balanceAdjustmentsGet`、`balanceAdjustmentsSave`、`balanceKeySave`（保存/清除 `DEEPSEEK_API_KEY`，审计日志严格脱敏）。

---

## 3. Client 模块（`src/desktop/balance-*.js`）

| 文件 | 公开入口与核心逻辑 |
| :--- | :--- |
| [balance-helpers.js](../../../src/desktop/balance-helpers.js) | 无状态纯函数：`DEFAULT_ALERT_MSG`、`DEFAULT_BUDGET_MSG`、`DEFAULT_TOP_UP_URL`、`beijingTodayKey`、`computePeakInfo`（实时峰谷状态与距下次切换秒数）、`evaluateReminders`（预算 `rank 1` 优先于余额预警 `rank 2`，支持阈值回升复位与同键去重）、`formatMoney` / `formatCountdown` / `formatBeijingDateTime` / `formatDayLabel` / `formatEventTime` / `usageModelLabel` / `aggregateModels` / `filterUsageRecords` |
| [balance-modals.js](../../../src/desktop/balance-modals.js) | `createBalanceModals({ h, React, rpc })` → `{ MoreRecordsModal, ReconcileModal, ReminderSettingsModal, ApiKeyModal }`：提供 30 天 SVG 柱状图与模型花费占比及按天检索弹窗、带 `revision` 校验的余额对账校正弹窗、预警/日预算阈值与模板设置弹窗、`DEEPSEEK_API_KEY` 配置弹窗 |
| [balance-widget.js](../../../src/desktop/balance-widget.js) | `createBalanceWidget({ h, React, rpc, closeDesktopMenu, onNotify, now })` → `{ BalanceWidget }`：顶栏胶囊、`POLL_INTERVAL_MS = 60000` 自调度轮询；左键打开状态浮窗并立即 `balanceGet({ force: true })` 与 1s 倒计时刷新；右键打开菜单拉取 `balanceRecords` 并展示今日/7 天与弹窗入口；触发预警时经 `onNotify` 推送 `balanceBudget` / `balanceAlert` 常驻或自动定时气泡到通知中心浮窗栈 |

---

## 4. 约束与回退

- **凭据脱敏**：`balanceKeySave` 在 `<DATA_DIR>/log.jsonl` 中严禁打印明文 Key；
- **网络故障降级**：余额 API 超时或账号未登录时保留上一次成功快照并在浮窗中展示错误信息，不抛出未捕获异常；
- **组件关闭回退**：`enabled === false` 时 `BalanceWidget` 直接返回 `null`，清理全部定时器并关闭浮窗。
