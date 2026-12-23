# U-serial-close-rx-abort 补强报告（评审建议 1 / 建议 3 + 预算上限）

- **任务**：评审 0 阻断，但要求在合并前补掉 2 条建议（界面文案、句柄仍被握时的 `open()`）+ 写清最坏耗时上限
- **评审报告**：`deliverables/U-serial-close-rx-abort-评审报告.md`
- **自测记录**：`deliverables/U-serial-close-rx-abort-自测记录.md`（§7.2 与 §10 为本轮新增/更新）
- **环境**：Windows x64，Node v24.15.0，`serialport@13.0.0`
- **边界**：没有碰 COM18（本轮连只读 open 都没再试）、没有关/重启 DSH 桌面端、没有对设备写入；`client.js` / `client-src/**` / `host/serial-session.js` 零改动。

---

## 1. 文案映射落点（建议 1）

**落在 RPC 错误路径上，不动 state 帧、不动客户端。**

| 位置 | 改动 |
| --- | --- |
| `host/operation-result.js:51-63` | 新增 `OPERATION_ERROR_COPY`（唯一一条：`session/close-timeout`）与 `operationErrorMessage(error)`：命中白名单 code 用策划文案，否则原样返回 `errorMessage(error)` |
| `host/rpc.js:3` | 导入 `operationErrorMessage` |
| `host/rpc.js:958` | `session/close` 的 catch：`failure(serviceErrorCode(error, CLOSE_FAILED), operationErrorMessage(error))` |

- **code 不变**：仍是 `session/close-timeout`，`serviceErrorCode` 照常透传；**没有**新 RPC/流字段，**没有**给 state 帧加 `code`，`session/close` 的请求/响应字段未动。
- **文案**：`串口关闭超时：驱动仍握有串口句柄，这次断开没有真正完成。请稍后再试一次；仍然失败请重新插拔设备或重启宿主。`
- **为什么是 RPC 而不是 state 帧**：面板对不认识的 code 会落到通用标题，再把 `code · message` 拼上去（`client-src/lib/error-copy.js:42-46`，评审 §3.3 实测标题就是 `... session/close-timeout · Serial port close timed out ...`），所以 **message 是唯一能写"发生了什么 + 该怎么办"的位置**；按任务要求没有动帧，也没有动 `client-src/lib/error-copy.js`（那是另一张卡的改动面）。
- **影响面**：只改这一条 code 的 message。`device/offline`、`port/*`、`ssh/*` 等仍是宿主原文（单测里钉了 `device/offline` 与普通 Error 保持原样），避免把真实信息藏掉。
- **仍然存在（诚实记录）**：面板标题还是通用的「连接错误 / 无法打开会话」——标题文案在 `client-src/lib/error-copy.js`，本卡没有改。要彻底修好，下一张卡给 `error-copy.js` 加一条 `session/close-timeout`（title/body/action），届时 RPC 这条文案会被替换；现在用户至少能看到准确原因与处置建议。

---

## 2. `open()` 现在报什么错（建议 3）

`host/serial-transport.js:216-231`：`open()` 开头不再一律 `return`。

| 状态 | 行为 |
| --- | --- |
| `#port === null` | 正常打开 |
| `#port !== null` 且 `#handleHeld === false`（已经开着） | 保持原样的幂等 no-op（不破坏既有语义） |
| `#port !== null` 且 `#handleHeld === true`（上次 close 超时、句柄还没交还） | **抛错**：`code = 'session/close-timeout'`，`name = 'SerialPortClosePendingError'`，message = `串口还没有从上一次关闭中释放出来，暂时不能重新打开：请稍后再试一次；仍然失败请重新插拔设备或重启宿主。` |

- 经会话层后，RPC/面板看到的是 **`port/open-failed`**：`normalizeOpenError` → `mapOpenErrorCode` 对非 `port/` 前缀的 code 走既有映射（`host/serial-session.js:83-100`）。标题「无法打开会话」与事实一致，message 说明"上一次关闭还没释放 + 怎么办"。
- 文案**刻意避开** `driver / 驱动 / busy / 被占用 / access denied`：这些词会被 `OPEN_ERROR_PATTERNS`（`host/serial-session.js:50-55`）改写成 `port/busy` / `port/driver-missing`，反而把原因指错（那是"别的程序占了口"的叙述）。
- **为什么不用 `port/busy`**：面板对 `port/busy` 的正文是"请关闭占用该 COM 口的程序（串口助手/烧录工具/IDE）"，会让用户去查一个不存在的占用者；`port/open-failed` + 准确 message 更不容易误导。评审给的两个候选里取了第一个（`session/close-timeout`）。
- 附带修到的老坑：以前这个分支会**谎报 connected**（评审建议 3 的实测：`state after session.open() attempt: connected`、`binding open count: 1`）。现在会话停在 `error`，端口实例数不变。

---

## 3. 新增用例（5 条）

| # | 用例 | 文件 | 钉住什么 |
| --- | --- | --- | --- |
| 1 | `句柄未交还时 open() 显式失败而不是静默成功` | `test/serial-transport-close.test.mjs:336` | 抛 `session/close-timeout`、不新建端口、句柄仍被占、驱动收手后能正常打开 |
| 2 | `Purge 与 close 兜底共用一个预算，最坏耗时不翻倍` | `test/serial-transport-close.test.mjs:367` | Purge 与 close 各挂 200 ms → 总耗时 ≈ 400 ms（独立预算会 ≈ 600 ms） |
| 3 | `reopening after a close timeout fails instead of reporting connected` | `test/serial-session.test.mjs:813` | 会话级：从 `error` 再 `open()` 不再谎报 `connected`，`state` 停在 `error`，端口实例数 1 |
| 4 | `session/close keeps session/close-timeout and gives the panel actionable copy` | `test/host-rpc.test.mjs:366` | RPC 层：code 不变 + message 是可执行文案（并断言不再含英文原文） |
| 5 | `operationErrorMessage: the close timeout carries user-facing copy, other codes stay raw` | `test/operation-result.test.mjs` | 白名单只对 `session/close-timeout` 生效，其它 code/普通 Error 保持原文 |

---

## 4. 变异结果

逐条把修复点改回旧行为 → 跑 `test/serial-transport-close.test.mjs` + `test/serial-session.test.mjs` + `test/host-rpc.test.mjs` + `test/operation-result.test.mjs` → 记录红 → 从 canonical 副本还原并校验哈希相同（还原后 87/87 绿）。

| 变异 | 结果（变红的用例） |
| --- | --- |
| **N1** `open()` 在句柄未交还时恢复静默 no-op | 2 红：transport `open()` 用例、session「error 态再 open」用例 |
| **N2** 删掉 `session/close-timeout` 的文案映射 | 2 红：`operationErrorMessage` 单测、`session/close` 文案用例 |
| **N3** 只把 flush 的等待改成独立预算（共享 deadline 仍在） | **绿**：共享 deadline 仍然卡住兜底，上限没有翻倍 —— 说明真正的约束是"共享截止时间"，单改一处不足以翻倍 |
| **N3b** 兜底也拿一份独立预算 | 1 红：预算用例（实测总耗时 **609 ms** > 断言 550 ms） |

**第一轮 M1–M5 在第二轮改动后全部重跑，结论不变**（M1 4 红 / M2 6 红 / M3 5 红 / M4 1 红 / M5 1 红）。M2、M3 现在会连带打红新的 open/session 用例，因为它们同样依赖"句柄未交还 = 不能谎报"这个状态。

> 过程中有一次变异脚本的还原语句写错（`Copy-Item` 少传 `-Destination`），导致两条 host 文件被连续变异叠加，出现过一批假红。已回滚、从 canonical 副本逐字节校验（哈希一致），上表是修正脚本后重跑的结果。

---

## 5. 最坏耗时上限（评审 §4.4 / 任务"一并补"）

- **默认上限 = 300 + 1800 = 2100 ms**：丢弃阶段与 close 兜底**共用一份** Purge 预算 `min(closeTimeoutMs, 300 ms)`，加 close 兜底 `closeTimeoutMs`（默认 1800）。
- **超时（Abort）之后不额外等任何东西**：`close()` 在超时点就返回错误；迟到的 close 回调只用于放掉 `#port` 引用（`onHandleReleased`），**不参与**耗时。
- 第二轮把丢弃阶段从"两次各 300"（最坏 2400 ms）收紧成**共用一个 deadline**（`host/serial-transport.js:403-415`），并用用例钉住，避免以后有人误以为是笔误。
- 正常 PurgeComm 是微秒级；只有"连 PurgeComm 都不回调"才会走到 2100 ms。

---

## 6. 全量测试与工作区状态

```
ℹ tests 764  ℹ pass 761  ℹ fail 3
```

失败 3 条与基线同名同数（`architecture: the documented L0 list matches the real core`、`locale metadata is complete …`、`docs/DETAIL.md exists …`）——本 worktree 缺 `docs/*.md` 的既有环境失败，与本卡无关。

```
$ git status --short
 M host/operation-result.js
 M host/rpc.js
 M host/serial-native-close.js
 M host/serial-transport.js
 M test/host-rpc.test.mjs
 M test/operation-result.test.mjs
 M test/serial-session.test.mjs
?? test/serial-transport-close.test.mjs

$ git diff --stat
 host/operation-result.js       |  23 +++++
 host/rpc.js                    |   6 +-
 host/serial-native-close.js    |  82 ++++++++++++++++--
 host/serial-transport.js       | 198 ++++++++++++++++++++++++++++++++++++------
 test/host-rpc.test.mjs         |  27 ++++++
 test/operation-result.test.mjs |  16 ++++
 test/serial-session.test.mjs   |  72 +++++++++++-
 7 files changed, 385 insertions(+), 39 deletions(-)

$ git diff --stat client.js     # 空：构建产物零漂移
```

复现：

```bash
node --test --test-isolation=none test/serial-transport-close.test.mjs
node --test --test-isolation=none test/serial-session.test.mjs
node --test --test-isolation=none test/host-rpc.test.mjs test/operation-result.test.mjs
npm test
```
