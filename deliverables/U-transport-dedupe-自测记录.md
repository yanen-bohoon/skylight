# 自测记录 · U-串口传输支路与合帧去重（item 36）

- 起点：`main` @ `5beb343`，worktree 分支 `transport-dedupe`
- 性质：**删代码**（不新增抽象、不新建模块、不改错误码）
- 结论：生产只剩一条传输支路（`SerialPortTransport`），合帧只剩一处（`serial-session` 的 33 ms 帧合流）；例数 988 → 961（−27），删掉的 27 例逐条对得上，保留用例全绿。

---

## 一、引用盘点（删除前，全仓 grep 含 `test/`、`scripts/`、`client-src/`、`docs/`）

盘点对象：`ChildProcessSerialTransport`、`serial-worker`、`data-batcher` / `DataBatcher`、`serial-worker-read-control`、`closeNativeSerialHandle`。

| # | 命中位置 | 谁在用 | 判定 | 处置 |
|---|---|---|---|---|
| 1 | `host/serial-transport.js:578–1055` `ChildProcessSerialTransport` 类本体 | 只有测试 | 支路专用：生产没人走 | 删类（−478 行） |
| 2 | `index.js:4` `import { ChildProcessSerialTransport, SerialPortTransport }` | 组合根 | 只 import、不用：`index.js:52` 注入的是 `SerialPortTransport` | 删掉这个 import 名 |
| 3 | `host/serial-service.js:3`、`:95` `transportFactory` 默认值 = 子进程支路 | **唯一的活引用** | 默认值与组合根不一致 | 默认值改 `SerialPortTransport` |
| 4 | `host/serial-transport.js:7` `DEFAULT_WORKER_PATH` | 只给 1 号用 | 支路专用 | 删 |
| 5 | `host/serial-transport.js:38–57` `defaultForceKill`（taskkill / SIGKILL） | 只给 1 号用 | 支路专用 | 删 |
| 6 | `host/serial-transport.js:2,3` `fork`、`spawnSync`、`fileURLToPath` | 只给 1、4、5 号用 | 支路专用 | 删 import |
| 7 | `host/serial-worker.js`（221 行，`DataBatcher` 唯一调用点 `:136`） | 只被 `workerPath` 字符串 fork，无 import | 支路专用 | 删文件 |
| 8 | `host/data-batcher.js`（93 行） | 唯一调用点 `serial-worker.js:136` | 支路专用 | 删文件 |
| 9 | `host/serial-native-close.js:40` `closeNativeSerialHandle` | 唯一调用方 `serial-worker.js:105` | 支路专用 | 删函数（`purgeNativeSerialInput` 生产保留，一行不动） |
| 10 | `test/child-transport.test.mjs` | 16 例，全部 `new ChildProcessSerialTransport` | 支路专用 | 删文件 |
| 11 | `test/serial-worker-read-control.test.mjs` | 2 例，`applyReadControl` + `DataBatcher` | 支路专用 | 删文件 |
| 12 | `test/data-batcher.test.mjs` | 4 例，只打 `DataBatcher` | 支路专用（合帧已有一处） | 删文件 |
| 13 | `test/serial-native-close.test.mjs` | 3 例，全部 `closeNativeSerialHandle` | 支路专用 | 删文件 |
| 14 | `test/close-timeout-end-to-end.test.mjs` 后 2 例 + `FakeChild` + `bootWorkerClose` | 子进程不退出这条失败模式 | 支路专用 | 删 2 例与两个 helper |
| 15 | `test/architecture.test.mjs:30` L0 清单里的 `host/data-batcher.js` | 架构守卫 | 模块已不存在 | 删条目 |
| 16 | `docs/ARCHITECTURE.md:17,18` L0 的 `data-batcher`、L1 的 `serial-worker` | 文档 | 模块已不存在 | 删两个名字 |
| 17 | `docs/DETAIL.md:27`「the transport also batches USB packets into bounded IPC messages when the child-process worker is used」 | 文档 | 此说法删除后不成立 | 改写为 33 ms 帧合流 |
| 18 | `docs/HARDWARE-ACCEPTANCE.md:115,155`、`docs/VERIFICATION-0013.md:11` | 历史验收记录 | 「当时没有残留 serial-worker 进程」是已发生的事实 | **保留**（不改写历史） |
| 19 | `client.js:1417`、`client-src/lib/error-copy.js:21`、`host/operation-result.js:54`、`test/close-timeout-copy.test.mjs:32,67` | `session/worker-close-timeout` 的面板/主机文案 | 纯文案表，错误码冻结、不碰 client | **保留**（见第五节） |
| 20 | `test/close-timeout-end-to-end.test.mjs` 前 2 例、`test/serial-transport-close.test.mjs`、`test/serial-transport-pause.test.mjs`、`test/serial-session.test.mjs:750,779` | 关闭 / 暂停 / 打开参数 | 打的是**活的** `SerialPortTransport`，两种 transport 共有能力 | **保留** |

**删除后复核**：全仓 grep 上述符号（排除第 18 项的 3 处历史验收记录）= **0 命中**。

---

## 二、删除清单与证据

```
docs/ARCHITECTURE.md                     |   4 +-
docs/DETAIL.md                           |   2 +-
host/data-batcher.js                     |  93 ------
host/serial-native-close.js              |  37 +--
host/serial-service.js                   |   4 +-
host/serial-transport.js                 | 509 -------------------------------
host/serial-worker.js                    | 221 --------------
index.js                                 |   2 +-
test/architecture.test.mjs               |   1 -
test/child-transport.test.mjs            | 462 ----------------------------
test/close-timeout-end-to-end.test.mjs   |  70 +----
test/data-batcher.test.mjs               |  55 ----
test/serial-native-close.test.mjs        |  71 -----
test/serial-worker-read-control.test.mjs |  63 ----
```

- `host/serial-transport.js` 的 numstat 是 `0 509`：**509 行全是删除，0 行新增** —— `SerialPortTransport` 一个字符没动。
- 生产代码净删：`serial-transport` −509、`serial-worker` −221、`data-batcher` −93、`serial-native-close` −31、`serial-service`/`index.js` 各 −1/+1（改默认值与 import）。合计生产侧 ≈ −856 行。
- 测试净删：`child-transport` −462、`data-batcher` −55、`read-control` −63、`native-close` −71、`e2e` −69、`architecture` −1。

---

## 三、例数变化（删除前全绿 → 删除后全绿）

| 阶段 | 命令 | tests | pass | fail |
|---|---|---|---|---|
| 删除前 `5beb343` | `npm test` | **988** | 988 | 0 |
| 删除后 | `npm test` | **961** | 961 | 0 |

差 27 例，来源逐条：

| 文件 | 删除例数 |
|---|---|
| `test/child-transport.test.mjs` | 16 |
| `test/data-batcher.test.mjs` | 4 |
| `test/serial-native-close.test.mjs` | 3 |
| `test/serial-worker-read-control.test.mjs` | 2 |
| `test/close-timeout-end-to-end.test.mjs` | 2 |
| 合计 | **27** |

988 − 27 = 961，与实测一致（`test/architecture.test.mjs` 本身 −1 行是 L0 清单条目，不是用例）。

### 27 条被删用例逐条说明（全部为「测的是被删支路」）

`test/child-transport.test.mjs`（16 例，都是子进程 IPC 协议本身）：

1. opens, streams data, forwards signals, and closes —— 子进程消息协议
2. accepts base64 batched data from the worker —— worker 侧 base64 合批传输
3. serial worker open options carry framing and flow control into serialport —— 名为 worker；实为 `createSerialOpenOptions`，**覆盖不丢**：`test/serial-session.test.mjs:750`（dataBits 7/parity even/stopBits 2/rtscts true）与 `:779`（rtscts false）用活的 `SerialPortTransport` 断言同一组打开参数
4. framing options are included in the worker open message —— IPC 消息形状
5. writes a byte array to the worker and resolves write-result —— IPC 写往返
6. write rejects when the worker reports an error —— IPC 写错误
7. write times out without a worker answer —— worker 写超时
8. an explicit closeTimeoutMs also bounds write requests —— worker 超时联动
9. write against a closed transport rejects without sending —— worker 关闭态
10. a pending write rejects when the worker exits —— worker 退出
11. open errors reject with the worker error code —— worker open-error
12. close waits for child exit and uses forceKill if needed —— 子进程退场/强制杀
13. a stuck worker has its own code and never wears the driver copy —— `session/worker-close-timeout` 的产生方
14. remote exit reports error and close without hanging the Host —— 子进程意外退出
15. open timeout kills the child and rejects —— 子进程打开超时
16. 源头回压的 pauseRead/resumeRead 按顺序投给 worker —— 跨进程回压投递

`test/data-batcher.test.mjs`（4 例）：

17. coalesces many small reads into one buffer on the timer —— 16 ms 合批
18. flushes immediately at maxBatchBytes and preserves byte order —— 按字节上限合批
19. close flushes the tail and ignores later pushes —— 合批收尾
20. validates its constructor options —— 合批参数校验

> 17–20 的语义在 `serial-session` 的 33 ms 合帧里仍在，并且由 `test/serial-session.test.mjs` 的合帧/丢行用例覆盖；`DataBatcher` 这一份实现被删，不是这个能力被删。

`test/serial-native-close.test.mjs`（3 例）：

21. CancelIoEx and CloseHandle release the worker fd —— 只给 worker 用的原生关句柄
22. CloseHandle failure falls back to port.close —— 同上
23. non-Windows, missing fd, and unavailable koffi return false —— 同上

`test/serial-worker-read-control.test.mjs`（2 例）：

24. pauseRead 先 flush 已读字节再 pause —— worker 侧「先交字节后停读」的顺序
25. 没有 port 或没有 batcher 时也不炸 —— worker 侧竞态

> `SerialPortTransport` 的暂停/恢复顺序由 `test/serial-transport-pause.test.mjs` 守着（真 `Readable`），没有丢。

`test/close-timeout-end-to-end.test.mjs`（2 例）：

26. E2E 子进程不退出 zh —— 该失败模式随之消失
27. E2E 子进程不退出 en —— 同上

保留的 2 例（驱动握句柄 zh/en）仍走真 `SerialLogService` → 真 RPC → 真 `client.js` 面板，全绿。

---

## 四、行为不变的说明

1. **真实串口读取**：`SerialPortTransport.open()` / `onData` / `write` 一行未动（numstat 0 新增）；`#handleData` → `serial-session` 的路径不变。
2. **合帧**：只剩 `host/serial-session.js` 的 `DEFAULT_DATA_FLUSH_INTERVAL_MS = 33`，帧数/字节上限（`MAX_PENDING_DATA_LINES` / `MAX_PENDING_DATA_BYTES`）与「大爆发立即 flush」逻辑未动；删掉的 `DataBatcher` 是子进程 IPC 边界的第二份合批（16 ms / 64 KiB），生产从不经过它。
3. **关闭语义**：`close` 前 `resumeReading()` → `#discardReceive`（`flush()` 或 `purgeNativeSerialInput`）→ 有界等待 → 超时如实报 `session/close-timeout`，全部原样；`serial-native-close.js` 的 `purgeNativeSerialInput`（PurgeComm/RXABORT+CancelIoEx）未改一行，`test/serial-transport-close.test.mjs`、`test/serial-transport-pause.test.mjs`、`test/close-timeout-end-to-end.test.mjs` 前 2 例、`test/close-timeout-copy.test.mjs` 全绿。
4. **回压**：`SerialTransport` 基类的 `pauseReading()/resumeReading()` 默认实现、`SerialPortTransport` 的 Duplex `pause()/resume()` 未动；会话侧 `holdReading/releaseReading` 与 `test/source-backpressure.test.mjs`、`test/serial-transport-pause.test.mjs` 全绿。
5. **接缝**：`transportFactory` 注入点保留（测试替身入口不变）。`serial-service.js` 默认值由 `ChildProcessSerialTransport` 改为 `SerialPortTransport`，这**正是组合根一直在注入的那一个**（`index.js:52`），所以生产实际走的代码没变，只是把「默认值」和「生产实际」对齐 —— 选这个改动，而不是「改成必填并报错」，因为改动更小、且不给既有调用方新增失败面。
6. **错误码**：一个没改、一个没删（`session/worker-close-timeout` 的文案表原样保留，见第五节）。

---

## 五、未删项及原因

| 未删 | 原因 |
|---|---|
| `transportFactory` 注入点（`serial-session` / `serial-service` / `SshTerminalSession`） | 冻结决定 1：接缝只留一个生产适配器 + 一个测试替身，替身仍从这里进 |
| `serial-native-close.js` 的 `purgeNativeSerialInput` | 生产关闭路径在用（`SerialPortTransport.#discardReceive`），边界明确要求不动 |
| `session/worker-close-timeout` 的文案：`host/operation-result.js:54`、`client.js:1417`、`client-src/lib/error-copy.js:21` | 错误码冻结、不碰 client。现在没有代码再产生这个 code，但删文案会改错误码表与 client 产物（`client.js` 是构建产物），超出本卡边界；要收掉应另开一张卡连同 `client.js` 重建一起做 |
| `test/close-timeout-copy.test.mjs:67`（worker 文案与驱动文案不共句） | 同上：它测的是文案表本身，不是被删支路；保留仍为全绿 |
| `docs/HARDWARE-ACCEPTANCE.md`、`docs/VERIFICATION-0013.md` 里的 `serial-worker` | 历史验收记录，记录的是当时真实发生的事实，不随代码删除改写 |
| `test/serial-transport-close.test.mjs`、`test/serial-transport-pause.test.mjs`、`test/close-timeout-end-to-end.test.mjs` 前 2 例 | 打的是活的 `SerialPortTransport`，不是支路专用 |

---

## 六、一个判断点（请评审复核）

`host/serial-native-close.js` 的 `closeNativeSerialHandle`（CancelIoEx + CloseHandle）：删除后**零引用**（唯一调用方是 `serial-worker.js:105`），按「按实际引用情况判断、别误删生产路径要用的」删掉了，同文件的 `purgeNativeSerialInput` 未动。

判断依据：它不在任何生产路径上（`SerialPortTransport` 关句柄靠 serialport 自身的 `close()`，丢弃靠 `purgeNativeSerialInput`）。若评审认为「原生关句柄」应作为能力保留，恢复它只需还原一个函数与 `test/serial-native-close.test.mjs`（该测试 3 例只测这一个函数），不影响本卡其它删除。

---

## 七、验收标准逐条自测

| # | 验收标准 | 自测方法 | 结果 | 证据 |
|---|---|---|---|---|
| 1 | 引用盘点成表 | 全仓 grep 5 个符号 + 逐个看调用方 | 通过 | 第一节 20 行表 |
| 2 | 支路专用文件/类/测试删除 | `git status` 与 numstat | 通过 | 第二节 |
| 3 | 生产路径不依赖被删支路 | 逐个引用确认调用方均为测试或 `workerPath` 字符串；`serial-service` 默认值改后全绿 | 通过 | 第一节 #1–#9 |
| 4 | `serial-service` 默认 `transportFactory` 与组合根一致 | 读 `serial-service.js:95` 与 `index.js:52` | 通过 | 两处都是 `SerialPortTransport` |
| 5 | 合帧只留一处 | grep `DataBatcher`/`data-batcher` = 0；`serial-session` 33 ms 仍在 | 通过 | 第一节复核、第四节 2 |
| 6 | 保留用例全绿 | `npm test` | 通过 | 961/961，exit 0 |
| 7 | 例数变化对得上 | 988 − 27 = 961 | 通过 | 第三节 |
| 8 | `SerialPortTransport` 生产行为未改 | numstat `0 509` | 通过 | 第二节 |
| 9 | 不改错误码、不碰 client | `git diff --name-only` 无 client/ 与错误码文件 | 通过 | 第二节文件清单 |
| 10 | 依赖环境可用 | `npm ls --depth=0` 与 `package.json` 完全一致（`serialport@13`、`ssh2@1.17`、`koffi@3.4` 等 9 个），全套用例在此依赖上跑通（worktree 建好时已装好 `node_modules`，未重复 `npm ci`） | 通过 | 见报告尾部命令输出 |

### 异常/边界场景

| 场景 | 期望 | 结果 |
|---|---|---|
| 删除未暂存时跑 `npm test` | `encoding.test.mjs` 会用 `git ls-files` 读到已删文件而 2 例报 ENOENT | 已观察到（959 pass / 2 fail），`git add -A` 后 961/961 全绿 —— 记录在此以免被当成删除引入的缺陷 |
| 子进程不退出这条失败模式的帧/文案 | 不再可能发生：产生它的 transport 已删 | 对应 2 例 e2e 一并删除，剩余 2 例仍全绿 |
| 关闭超时仍要「如实上报」 | `session/close-timeout` 文案与重试按钮不变 | `close-timeout-copy.test.mjs`、e2e 前 2 例全绿 |

---

## 八、涉及文件清单

- 删除（生产）：`host/serial-worker.js`、`host/data-batcher.js`
- 删除（类/函数）：`host/serial-transport.js` 的 `ChildProcessSerialTransport` + 只服务它的 3 个模块级符号；`host/serial-native-close.js` 的 `closeNativeSerialHandle`
- 修改（生产）：`host/serial-service.js`（默认 factory）、`index.js`（import 清理）
- 删除（测试）：`test/child-transport.test.mjs`、`test/data-batcher.test.mjs`、`test/serial-worker-read-control.test.mjs`、`test/serial-native-close.test.mjs`
- 修改（测试）：`test/close-timeout-end-to-end.test.mjs`（−2 例、−2 helper、−1 import）、`test/architecture.test.mjs`（L0 清单 −1 条）
- 修改（文档）：`docs/ARCHITECTURE.md`、`docs/DETAIL.md`
- 复用（确认未新增重复实现）：`createSerialOpenOptions`、`serial-session` 的 33 ms 合帧、`purgeNativeSerialInput` 均沿用既有实现，未新增任何模块/抽象

---

## 九、遗留

- `session/worker-close-timeout` 现为「不可达的错误码 + 文案」。按本卡边界保留，建议在后续清理卡里连同 `client.js` 重建一起收掉。
- 真实设备回归未做（本卡不碰 `SerialPortTransport`，`docs/HARDWARE-ACCEPTANCE.md` 的 COM18 三连开合仍是有效证据）；如需现场复核，按该文档步骤跑一次即可。
