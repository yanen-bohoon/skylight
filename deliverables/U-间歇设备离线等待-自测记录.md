# 间歇设备离线等待被误报为数据流卡死 —— 排查与自测记录

- **结论：🟢 已修**（只改客户端投影一处；Host 代码零改动；协议/错误码/事件零变更；严格会话的 3 秒静默横幅保持原样）。
- **分支**：`intermittent-stall-fix`（本 worktree 唯一新增提交）
- **父提交**：`2dd0bb6`（docs(delivery): 交付汇总更新——U40/U41/U57/U58 收尾与 DSH 0.3 桌面端实测通过）
- **merge-base(main, HEAD)**：`2dd0bb6`（开工先 `git log -1` / `git merge-base main HEAD` 核对；本 worktree 初始落在旧基线 `0331efc`，已快进到 main 后再动手）
- **交付提交 SHA**：本记录与代码在同一提交里；其完整 SHA 由 worker_done 报告给出（`git log -1` 可核对）。

---

## 一、现场事实（改前）

owner 原话：顶部「数据流已中断 215 秒（收不到 Host 任何帧）」，日志、状态与速率都停在最后一帧，等待不会自己恢复。

宿主机实测（pid 57752，`C:\Users\Administrator\AppData\Local\dsh-serial-log\cli-57752-e8a177f4.json`，`POST http://127.0.0.1:57599/rpc`，`{"action":"status","dshSessionId":"session-e25c17cc-f2dc-4bb1-8aef-0857172002f3"}`）关键字段：

```json
{ "id": "serial-log-1", "name": "COM20 #1", "state": "open", "presence": "offline",
  "presencePolicy": "intermittent", "openedBy": "human", "reconnectAttempt": 0 }
```

即 Host 认为「会话开着（open）」但「设备离线（offline）」，这正是间歇等设备的正常形态。

## 二、根因（客户端投影丢掉 presence，两端逐行确认）

Host 侧（只读核对，未改动）：

- `host/session-state.js` §3.4 把公开状态拆成两轴：`waiting-device` / `reconnecting → { state: 'open', presence: 'offline' }`；`ambiguous → { open, ambiguous }`。
- `host/serial-service.js#serialEndpointFields` / `#projectSession` 把 `state` 与 `presence` 原样放进 `session/list`、`session/current`、`session/open` 的投影。
- 间歇会话进入 `waiting-device` 时 `host/serial-session.js` 会 `#stopStats()`（见 `#handleTransportLoss` / `#enterWaitingDevice`），所以流上不再有每秒一帧的 stats 心跳；设备不发数据时整条流只剩缓存快照。

客户端侧（真正的误报点）：

- `client-src/lib/model-normalizers.js#normalizeSessionInfo` 的串口分支只取 `value.state`（`open → connected`），**把 `presence` 整个丢掉**。
- `client-src/model/serial-log-model.js#mergeRecordInfo` 在每 2 秒一次的 `session/list` 轮询里按这个归一值写回 `record.state`；`#drop`/`#streamSilentMs` 只认 `state === 'connected'`。
- 于是链路是：掉线时迁移 `state` 帧可能到达（短暂 waiting-device）→ 下一次 list 轮询（≤2 s）又写回 connected → Host 在 waiting-device 已停 stats → 3 秒后 `#streamSilentMs` 判定「数据流已中断」→ 秒数一路涨（owner 的 215 秒）。

**复现（改前）**：用 client harness 按 Host 真实形状（`state:'open', presence:'offline', presencePolicy:'intermittent'`）喂 `serialLog/session/list`，一帧快照后静默 3.4 s，得到 `record.state=connected`、`streamSilentMs=3015`、`dsl-presence-stream-silent` 1 条；与 owner 截图语义一致。

结论：不是「open 响应/首帧迟到」，也不是「device/offline 状态事件丢失需要 Host 补发」；是**客户端把 Host 的两轴投影压成一轴**，且每次低权威轮询都会把等待设备覆盖回已连接。因此不需要动 Host，也不需要新协议帧。

## 三、修法（最小，客户端）

`client-src/lib/model-normalizers.js`：

- `normalizeSessionInfo` 串口分支先算出 `presencePolicy`，再把 `state` 交给 `serialStateOf(value, presencePolicy)`。
- 新增 `serialStateOf`：
  - 仅 `presencePolicy === 'intermittent'` 生效（严格会话一律原样，行为不变）；
  - `presence === 'offline'` 且 state 为 `connected`/`reconnecting` → `waiting-device`；
  - `presence === 'ambiguous'` 同上 → `ambiguous`；
  - `error`（离线超时/终态）等真实结论优先，稀疏轮询不带 state/presence 时也不改。
- 未新增/修改协议字段、错误码、事件名；未改 `host/serial-session.js`、`host/serial-service.js`（另一张卡在改的 close/重连路径一行未动）。
- 未新增文案键：等待态直接复用既有 `waiting-device` 文案与顶部黄条；`streamSilentTitle/Body` 仅严格会话仍会用到，保持原文。

## 四、新增测试（`test/intermittent-device.test.mjs`）

1. **ⅰ + ⅱ 同场对照**：`session/list` 同时报一条 intermittent `open+offline` 与一条 strict `open+online`；两条流各先到一帧，静默 3.4 s。
   - 间歇：`state=waiting-device`、`streamSilentMs=0`、无 `dsl-presence-stream-silent`、无 `dsl-pane-error`，文案含「等待设备唤醒」「已离线」，不含「数据流已中断 / 不会自己恢复 / 卡死」。
   - 严格：`streamSilentMs ≥ 3000`、`dsl-presence-stream-silent` 恰好 1 条、文案「数据流已中断 N 秒」——红线照旧。
2. **ⅲ 状态对齐与恢复**：`open+offline → waiting-device`；稀疏轮询不回退；`presence: online → connected` 且 `restoredAt` 非空；再离线 → waiting-device；同一份回答里的 strict `open+offline` 保持 `connected`（presence 映射只对 intermittent 生效）。

## 五、变异红证（每条都跑到红）

| 变异 | 操作 | 结果 |
|---|---|---|
| M1 把修复删掉 | `state: serialStateOf(...)` 改回 `state: normalizeSessionState(value.state)` | `intermittent-device.test.mjs`：10 tests，**8 pass / 2 fail**，红的正好是两条新用例（期望 `waiting-device` 实得 `connected`） |
| M2 把 intermittent 闸去掉 | 删 `if (presencePolicy !== 'intermittent') return state;`，presence 对所有会话生效 | 10 tests，**9 pass / 1 fail**，红在「严格会话不受 presence 影响」（strict `open+offline` 被误读成 waiting-device） |
| 恢复修复 | 还原后 `node scripts/build-client.mjs` | 10 tests，**10 pass / 0 fail** |

## 六、全量测试

- 沙箱内直接 `npm test` 时，真子进程用例 `spawn EPERM`、且缺 `jsdom`（本 worktree 的 node_modules 未装 dev 依赖）——均为文件沙箱/环境边界，不是被测代码。按边界以完整权限复跑。
- 环境补齐：只读地从主仓 `node_modules` 复制 `jsdom` 及其缺失依赖到本 worktree 的 `node_modules`（未改 `package.json` / `package-lock.json`，不进版本库）。
- **全量（含 real-device）**：1507 tests / **1502 pass / 2 fail / 3 skipped**。2 条红全是 `@real-device` 的 COM20 用例，失败原因是现场宿主（pid 57752，serial-log-1）正占用 COM20：`port/busy: Opening COM20: Access denied`——与本次改动无关，也反证宿主仍在跑。
- **全量（排除 `test/real-device.test.mjs`）**：1505 tests / **1502 pass / 0 fail / 3 skipped**，`EXITCODE=0`。3 条 skip = 1 条 POSIX 权限位用例（Windows）+ 2 条 `@real-ssh`（无凭据）；electron 冒烟本机未装也按既有逻辑 skip。
- **已知计时 flake（单跑复跑注明）**：复跑过程中 `test/u36-shell-fixes.test.mjs` 的挂载用例偶发 `eventSockets[0]` 未就绪（`Cannot read properties of undefined (reading 'emit')`）；单裸跑 3 次为 1 fail / 2 fail / **0 fail（17/17）**，属既有壳挂载计时抖动，本卡改动不涉及挂载层。最终完整复跑 1502/0 全绿。
- 本卡相关文件单跑：`intermittent-device.test.mjs` 10/10 绿；`stream-gap-client.test.mjs`、`disconnect-freeze.test.mjs` 均绿（严格横幅用例在内）。

## 七、构建产物

- `node scripts/build-client.mjs` → `client.js rebuilt: lib/model-normalizers`；
- 紧接着再跑一次 → `client.js generated regions already up to date`（幂等、零额外 diff）；
- `test/client-src-drift.test.mjs` / `test/client-src-isolation.test.mjs` 在全量里绿。

## 八、红线核对

- 间歇设备掉线/重连逻辑：`host/serial-session.js`、`host/serial-service.js`、发现循环、`#handleClose` 的 intermittent 分支、`#retryOnce` 一行未改。
- 严格会话 3 秒静默横幅：新用例与既有 `stream-gap-client.test.mjs` 用例同时为绿，文案未改。
- 契约冻结：无新协议字段/错误码/事件；presence 语义沿用 Host §3.4 两轴。
- 主仓另一张卡的未提交 UI 改动（`client-src/lib/panel-css.js`、`client-src/ui/sheets.js`、`client.js`、`test/log-viewer-ui.test.mjs`）：本 worktree 内不存在这些改动，未修改、未提交、未恢复它们。

## 九、文件清单

| 文件 | 变化 |
|---|---|
| `client-src/lib/model-normalizers.js` | +18 / -2（唯一逻辑改动） |
| `client.js` | +18 / -2（生成区 `lib/model-normalizers`，由构建脚本产出） |
| `test/intermittent-device.test.mjs` | +149（两条新用例与契约形状夹具） |
| `deliverables/U-间歇设备离线等待-自测记录.md` | 本记录 |

临时复现脚本与备份已删除，未入库。

## 十、评审 B1 返工（测试计时，不加代码改动）

评审（`deliverables/评审-间歇离线误报-799fd99.md`，🟡 有条件通过）指出：新用例在 `sleeps(3400)` 后断言
`streamSilentMs >= 3000`，而该值只由 1 s ticker 采样；慢机上第 3 次采样算出 2999.x ms 会返回 0，
下一次采样要到 4 s，于是全量下偶发红。修复代码本身已通过评审，本返工**不动**
`client-src/lib/model-normalizers.js` 与 `client.js`（`git diff` 对这两个文件为空）。

- 新增 `test/client-harness.mjs#waitForStreamSilent`：每 50 ms 采样一次，直到某会话 `streamSilentMs`
  越过阈值，最多等 6 s；超时返回最后读数，调用方断言照常红（不会假绿）。
- 三处同型固定睡眠改为条件等待：`test/intermittent-device.test.mjs`（B1 本体）、
  `test/stream-gap-client.test.mjs:201`（评审点名的既有同型断言）、`test/disconnect-freeze.test.mjs:590`
  （同一模式的「判据没有被整体关掉」断言）。断言的语义词不变：仍然是「越过 3 秒阈值」。
- 不掩盖行为：`waitForStreamSilent` 只读模型快照、从不触发状态写；阈值达不到时超过 6 s 就返回最后读数（多为 0），
  调用方断言照常红，不会变成假绿。
- 复跑：三个文件连跑 4 次均 42/42 绿；全量（排除 `test/real-device.test.mjs`，COM20 被现场宿主占用）
  **连续两次均为 1505 tests / 1502 pass / 0 fail / 3 skipped，EXITCODE=0**。构建产物再次
  `already up to date`（零 diff）。
