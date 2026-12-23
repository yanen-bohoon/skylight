# 评审报告 · U-串口传输支路与合帧去重（item 36）

- **结论：🟢 通过**（阻塞项 **0** 条；非阻塞建议 8 条，均不影响合并）
- **评审对象**：分支 `transport-dedupe`，提交 `d65b18a`（父 `5beb343`），15 文件 `+219 / −1584`
- **评审范围（逐文件读过 diff，不只读报告）**：
  - 生产：`host/serial-transport.js`、`host/serial-native-close.js`、`host/serial-service.js`、`index.js`、`host/serial-worker.js`(删)、`host/data-batcher.js`(删)
  - 测试：`test/child-transport.test.mjs`(删)、`test/data-batcher.test.mjs`(删)、`test/serial-worker-read-control.test.mjs`(删)、`test/serial-native-close.test.mjs`(删)、`test/close-timeout-end-to-end.test.mjs`、`test/architecture.test.mjs`
  - 文档：`docs/ARCHITECTURE.md`、`docs/DETAIL.md`；旁证：`CONTEXT.md`、`docs/HARDWARE-ACCEPTANCE.md`、`docs/VERIFICATION-0013.md`
- **参照**：开发自测记录 `deliverables/U-transport-dedupe-自测记录.md`（209 行），逐条复核其证据，未发现与代码不符的陈述（除第二节建议 4 指出的「覆盖不丢」一处说得过满）
- **边界**：只审本提交；未评审打开入参（item 34）、会话视图（item 38）；只读评审，未改一行代码、未提交、未 push。
- **评审人**：严过关（代码评审员）  ·  **报告路径**：`C:\Users\Administrator\orca\workspaces\dsh-io-workbench\transport-dedupe\deliverables\U-transport-dedupe-评审报告.md`

---

## 一、阻塞项（必须修复才能通过）

**无。** 本提交满足四项冻结决定：接缝只剩一个生产适配器 + 一条测试替身入口、合帧只剩 `serial-session` 一处、`SerialPortTransport` 行为未动、错误码未改且未碰 client。

---

## 二、非阻塞建议（可选优化，不影响本次合并）

| # | 位置 | 建议 | 理由 |
|---|---|---|---|
| 1 | `host/serial-open-options.js:2-4` | 把注释「shared by the Host session, **the worker**, and the direct transport」改成「…the Host session and the direct transport」 | 本提交自己就在改注释（`host/serial-native-close.js:1-8` 的头注释跟着删改），说明「注释随删除走」是本卡的做法；这一处没跟上，注释里还留着一个已不存在的角色 |
| 2 | `host/serial-session.js:697-699` | 「The worker stopped answering. Release it so the COM port is not held by a **zombie process**」改成「释放 transport，别让挂起的写一直占着句柄」 | `session/write-timeout` 现在释放的是进程内 `SerialPortTransport`，不存在「僵尸进程」；文件本卡没动，属遗留注释失效 |
| 3 | `host/operation-result.js:54` | 在该条文案上补一行注释：「保留以冻结错误码；item 36 之后无生产者，待后续清理卡连同 client 重建一起收掉」 | 该码已不可达，目前「保留的理由」只写在本卡的自测记录里，代码里没有任何痕迹；后来人 grep 到会当成活码。注释是 host 侧、零行为风险 |
| 4 | `test/serial-session.test.mjs`（建议补 2 行）或新建 `test/serial-open-options.test.mjs` | 把被删用例里 `assert.deepEqual(createSerialOpenOptions({ path: 'COM18' }), { path: 'COM18', baudRate: 115200, autoOpen: false })` 这半条挪过去 | 被删的 `child-transport` 第 3 例有两半：显式 framing（`serial-session.test.mjs:750`、`:779` 确实覆盖了）；**默认 baudRate 115200** 那一半现在全仓无断言。自测记录第 91 行写「覆盖不丢」，严格讲丢了这半条 —— 属表述过满，不是缺陷 |
| 5 | `host/serial-native-close.js`（建议另开小卡补 1 例） | 用 `fake koffi` 单测 `purgeNativeSerialInput`（PurgeComm 参数序、`'uint32'` 标志、abort 分支的 CancelIoEx） | 删掉 `test/serial-native-close.test.mjs` 后，该文件在全仓已无任何直接 import 它的测试；现有测试全是 `nativePurge:` 注入桩（`test/serial-transport-close.test.mjs:184` 起）。**注意：删除前 `purgeNativeSerialInput` 也没有直接单测**（parent 里被单测的只有 `closeNativeSerialHandle`），所以这不是本卡引入的回归，只是「这个文件现在一行测试都没有」变成事实 |
| 6 | `test/close-timeout-end-to-end.test.mjs` | 记一笔：被删的 zh 例里有条面板级断言 `doesNotMatch(/驱动仍握有串口句柄/)`（「两种原因不许共句」），现在只在文案表层由 `test/close-timeout-copy.test.mjs:67` 守着，面板层没了 | 产生第二种原因的代码已删，面板层断言失去对象，删是对的；但若今后再引入「关闭失败」的第二种 code，这条不变式要同时加回面板层 |
| 7 | `host/serial-service.js:95`（登记备查，无需改） | 默认 `closeTimeoutMs` 随默认 transport 由 1000 ms（`ChildProcess`）变为 1800 ms（`SerialPortTransport:174`），写超时默认值亦有差异 | 生产无影响：组合根 `index.js:50` 一直注入 `SerialPortTransport`。若仓外有人直接用 `new SerialLogService()` 的默认工厂，语义变了 —— 属预期内对齐，登记给后续排查用 |
| 8 | `test/architecture.test.mjs:21-35` | 顺手把 `'host/dropped-ledger.js'` 补进 `L0_MODULES` | `docs/ARCHITECTURE.md:17` 的 L0 行已有 `dropped-ledger`，守卫数组里没有 —— 这是 `4f1bab6` 留下的旧漂移、**本卡未引入**；但本次正好改这个数组，补齐能让「L0 只 import L0」的守卫重新对齐文档 |

---

## 三、必查清单核对（7 项 + 任务要求明确回答的 3 问）

| # | 检查项 | 结果 | 证据 |
|---|---|---|---|
| 1 | **删除是否零引用** | ✅ 通过 | 全仓 `git grep`（含 `test/`、`scripts/`、`docs/`、`client-src/`、`client.js`、`cordis.patch.yml`）：`ChildProcessSerialTransport` / `serial-worker` / `data-batcher` / `DataBatcher` / `closeNativeSerialHandle` / `DEFAULT_WORKER_PATH` / `defaultForceKill` 在**代码侧 0 命中**。仅剩历史验收记录 `docs/HARDWARE-ACCEPTANCE.md:115,155`、`docs/VERIFICATION-0013.md:11-12`（该文件开头自述「this record is historical」）与 `deliverables/` 里的说明文字。父提交侧核对「唯一调用方」成立：`closeNativeSerialHandle` 唯一非测试调用方是 `serial-worker.js:105`；`serial-worker.js` 只被 `serial-transport.js:7` 的 `workerPath` **字符串**引用，无 import |
| 2 | **生产路径是否被误伤** | ✅ 通过 | ① `host/serial-transport.js` numstat `0 / 509`，且 diff 只有 3 个 hunk：`@@ -1,12`（imports + `DEFAULT_WORKER_PATH`）、`@@ -35,27`（`defaultForceKill`）、`@@ -570,486`（该 hunk 以类尾 `}` 为上下文，删的是**其后**的 `ChildProcessSerialTransport`）—— 类体内 0 行变动。② `host/serial-native-close.js` 3 增 34 删（净 −31）：增的 3 行全是头注释，删的是 `closeNativeSerialHandle` 整函数，`purgeNativeSerialInput` 逐字未动。③ `host/serial-service.js:95` 默认工厂 = `SerialPortTransport`，与组合根 `index.js:50` 一致 |
| 3 | **测试删除是否交代清楚** | ✅ 通过（带 1 条建议 4） | 27 = 16 + 4 + 2 + 3 + 2，与 numstat 对得上。逐文件读原文：`child-transport` 16 例全部 `new ChildProcessSerialTransport`（唯第 3 例有一半在打活的 `createSerialOpenOptions`，见建议 4）；`data-batcher` 4 例只打 `DataBatcher`；`serial-worker-read-control` 2 例打 `applyReadControl` + `DataBatcher`（两者都已删）；`serial-native-close` 3 例只打 `closeNativeSerialHandle`；`e2e` 2 例打 `FakeChild` + `bootWorkerClose`。**`test/close-timeout-end-to-end.test.mjs` 改 70 行后：断言没有放宽** —— 余下 2 例仍走「真 `SerialLogService` → 真 RPC → 真 `client.js` 面板」，仍断言 `error.code`、state 帧带 code、`data-dsl-close-failure-code`、中文/英文文案、`doesNotMatch(CJK)`、重试按钮真重发一次关闭（`closeCallsOf` +1）；且删除后无残留 helper（`EventEmitter` 仍被 `hangingPort` 用，`CJK`、`closeCallsOf` 仍被用） |
| 4 | **不可达的错误码** | ✅ 处理可接受 | 判断：**保留是对的，不必标废弃标记在 client 侧** —— 删文案要同时改错误码表 + 重建 `client.js`（构建产物），改的是错误码契约面，超出「不新增抽象、不改错误码、不碰 client」的冻结边界。但代码里零痕迹，建议按第二节 #3 加一行 host 侧注释，并在后续清理卡一并收掉 `host/operation-result.js:54` / `client.js:1417` / `client-src/lib/error-copy.js:21` / `test/close-timeout-copy.test.mjs:32` |
| 5 | **文档同步** | ✅ 通过 | `docs/ARCHITECTURE.md:17` 去掉 L0 的 `data-batcher`、`:18` 去掉 L1 的 `serial-worker`；`docs/DETAIL.md:27` 把「batches USB packets into bounded IPC messages when the child-process worker is used」改写为「received lines are then coalesced into 33 ms frames before they reach subscribers」—— 与代码事实一致（`serial-session.js:26`）。全仓 docs 里 `worker`/`batcher` 仅剩上面 3 处历史验收记录，与代码无冲突 |
| 6 | **合帧只剩一处** | ✅ 通过 | `host/serial-session.js:26` `DEFAULT_DATA_FLUSH_INTERVAL_MS = 33` 唯一；`DataBatcher`（16 ms / 64 KiB）已随 `host/data-batcher.js` 删除；`host/` 下无第二个合帧定时器（`host/stream.js` 无合批；`serial-session.js:1900` 的另一个 `setInterval` 是 stats，非帧合流）。`MAX_PENDING_DATA_LINES`/`MAX_PENDING_DATA_BYTES`/大爆发立即 flush 逻辑未动 |
| 7 | **`npm test` 实测** | ✅ 通过 | `tests 961 / pass 961 / fail 0 / duration_ms 94551`，exit code 0（本人实跑，非采信记录）。例数账复核：`^test(` 声明数父提交 979 → 本次 952，差 **27**，与 988 − 27 = 961 自洽（未回退到 `5beb343` 实跑，理由见第六节） |
| 附 | 契约一致性 | ✅ | 无接口/RPC 字段/错误码改动：`git diff --name-only` 无 `client.js`、`client-src/`、`host/operation-result.js`、`host/rpc.js` |
| 附 | 范围合规 | ✅ | 15 文件全部落在冻结的四条内，无夹带；`transportFactory` 注入点保留（`serial-service.js:95`、`serial-session.js:270,332,1044`），测试替身入口不变 |
| 附 | 无重复实现 | ✅ | 唯一新增逻辑是 1 行默认值（`ChildProcessSerialTransport` → `SerialPortTransport`），未新建模块/抽象/设计模式 |
| 附 | 简洁无过度封装 | ✅ | 净删 1365 行；删完无孤儿子类、无空转发函数；被删类的 3 个模块级辅助（`DEFAULT_WORKER_PATH`、`defaultForceKill`、`child_process`/`fileURLToPath` import）同步删净 |
| 附 | 注释规范 | ⚠️ 建议 1、2 | 两处注释仍指向已不存在的 worker（见第二节） |
| 附 | 边界/异常 | ✅ | 关闭超时路径 `close():281` → `#closePort():328` → `#discardReceive():406`（`flush()` 失败回落 `purgeNativeSerialInput`）→ 超时 `#abortPendingIo():443` + `closeTimeoutError():105`（`session/close-timeout` + `details.cause`）；重试语义（`#closeRun`/`#closeError` 保留同一超时错误）未被本次删除触碰 |
| 附 | 安全风险 | ✅ 无新增面 | 只减不增：删掉了 `child_process.fork`/`spawnSync('taskkill')` 一条外部进程面与 `workerPath` 字符串入口；未引入新依赖、新文件读写、新网络面 |

### 任务要求明确回答的三个问题

1. **删掉的东西是否确实零引用？**
   **是。** 五个符号在代码侧（`host/`、`index.js`、`test/`、`scripts/`、`client-src/`、`client.js`、配置）0 命中；`index.js:4` 只剩 `SerialPortTransport` 一个名字，`host/serial-service.js:3,95` 也不再引用子进程传输。仅存的文字出现在**历史验收记录**（`docs/HARDWARE-ACCEPTANCE.md:115,155`、`docs/VERIFICATION-0013.md:11-12`）与 `deliverables/`，两者都不参与运行，且改写历史记录本身是错的做法 —— 保留判断正确。父提交侧也复核了「唯一调用方」的说法，无一例外成立。

2. **生产关闭路径是否完整？**
   **完整，一行未改，且能力没有随删除减少。** 进程内关闭链仍是「`resumeReading()` 放开接收 → `#discardReceive()` 用 binding 的 `flush()` 丢尾巴、失败回落 `purgeNativeSerialInput()`（PurgeComm RXCLEAR）→ 有界等待 `close` 回调 / `close` 事件 → 超时 `#abortPendingIo()`（PURGE_RXABORT + CancelIoEx）、`closeTimeoutError()` 报 `session/close-timeout` 并带 `cause`」。`purgeNativeSerialInput` 逐字未动（本次该文件只改了头注释、删了 `closeNativeSerialHandle`），而 `closeNativeSerialHandle`（CancelIoEx+CloseHandle）本来就只服务子进程 worker 那条路 —— 进程内 `SerialPortTransport` 关句柄一直走 serialport 自己的 `close()`，删它不影响生产。`test/serial-transport-close.test.mjs`、`test/serial-transport-pause.test.mjs`、`test/close-timeout-copy.test.mjs` 与 e2e 余下 2 例全绿，覆盖仍在。

3. **被删测试有没有覆盖共享行为？**
   **有 1.5 处，已核到底，都还能接受。**
   - **真损失（可补）**：`child-transport` 第 3 例的默认 `baudRate 115200` 断言。显式 framing 那半由 `serial-session.test.mjs:750,779` 用活的 `SerialPortTransport` 覆盖，默认值那半现在没人守 → 建议 4，2 行即可补回。
   - **形式损失（可接受）**：e2e 被删 zh 例中的面板级「两种原因不许共句」断言，现由文案表测试 `close-timeout-copy.test.mjs:67` 守着。其余共享行为（`frame.code`、面板标题/正文/重试、英文面板无中文、重试真重发关闭）全部由余下 2 例继续钉住，断言未被放宽。
   - **不是损失**：`serial-native-close.test.mjs` 3 例只测被删的 `closeNativeSerialHandle`；`DataBatcher` 4 例与其语义由 `serial-session` 的 33 ms 合帧用例承接；worker 读控 2 例的顺序语义由 `test/serial-transport-pause.test.mjs` 用真 `Readable` 守着。

---

## 四、复评要求

- 本卡 **0 阻塞，无需复评**，可直接合并。
- 若开发顺手采纳建议 1、2、3、4（均为注释或测试微调，不动行为）：只需重跑 `npm test` 确认仍 `961/961`、`git diff` 仍无 `client.js` / `client-src/` / 错误码文件，把结果贴回即可，走「轻复评」。
- 建议 5、8 与 `session/worker-close-timeout` 的文案收尾，**另开清理卡**（连同 `client.js` 重建），不要夹带回本卡 —— 会破坏本卡「零行为变更」的可核性。
- 合并后请登记两件事：① 真实设备回归未做（本卡不碰 `SerialPortTransport`，`docs/HARDWARE-ACCEPTANCE.md` 的 COM18 三连开合仍是有效证据）；② `session/worker-close-timeout` 进入「不可达码 + 文案」清单。

---

## 五、本次评审实际执行的命令（可复现）

```powershell
git show --stat --numstat d65b18a                       # 15 文件 +219/−1584，serial-transport 0/509
git diff d65b18a^ d65b18a -U0 -- host/serial-transport.js | Select-String '^@@'
git show d65b18a^:host/serial-transport.js              # 类边界 573 行处，确认 SerialPortTransport 未被触碰
git show d65b18a^:test/serial-native-close.test.mjs     # 3 例只测 closeNativeSerialHandle
git show d65b18a^:test/child-transport.test.mjs         # 16 例逐条看
git grep -n "ChildProcessSerialTransport|serial-worker|data-batcher|DataBatcher|closeNativeSerialHandle|DEFAULT_WORKER_PATH|defaultForceKill"
git grep -n "closeNativeSerialHandle" 5beb343 -- host/ index.js test/      # 唯一调用方 = serial-worker.js:105
git grep -n "worker|batcher|合帧" -- CONTEXT.md docs/
npm test                                                # tests 961 / pass 961 / fail 0 / 94.6s / exit 0
```

## 六、评审方法说明与限度

- 例数账 988 一项未通过回退实跑验证：本任务为只读评审，不在工作区做 checkout/stash。改用等价校验 —— `^test(` 声明数父提交 979、本次 952，差值 **27**，与「988 − 27 = 961」及「本次实测 961 全绿」三方自洽；同时本次提交对 `test/` 只有删除与 1 行删条目，无新增用例，故不存在「删 27 加 27」的可能。
- 「`SerialPortTransport` 一行未改」不是采信开发说法，而是按 3 个 diff hunk 的行区间 + 类边界交叉确认。
- 未评审：真实硬件回归、item 34 打开入参、item 38 会话视图。
