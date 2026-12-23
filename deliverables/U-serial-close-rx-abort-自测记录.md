# U-serial-close-rx-abort 自测记录（手动断开：close 前丢 RX + 超时不再假释放）

- **任务**：修串口「手动断开」——关闭时立即放弃接收积压，并修掉超时后的句柄泄漏
- **改动的产品代码**：`host/serial-transport.js`（`SerialPortTransport`）、`host/serial-native-close.js`（新增底层 PurgeComm 能力）
- **新增/改写用例**：`test/serial-transport-close.test.mjs`（新文件 6 条）、`test/serial-session.test.mjs`（改写 1 条 + 新增 1 条）
- **环境**：Windows x64，Node v24.15.0，`serialport@13.0.0` / `@serialport/bindings-cpp@13.0.0` / `koffi@3.4.0`
- **上位结论来源**：`deliverables/U-serial-close-drain-定位报告.md`（v2）
- **契约**：`session/close` 字段与语义**未改**；**没有** `force` 字段；未新增 RPC / 流字段；未动 `client.js`、烧录路径、写入侧「立即返回」。

---

## 0. 结论速览

| 验收 | 要求 | 实测（假驱动） | 旧代码同用例 |
| --- | --- | --- | --- |
| 1. RX 洪水下 close | ≤ 500 ms | **1.1 ms**（4.00 MB/s 洪水） | **811.6 ms**（撞 800 ms 兜底；生产默认 1800 → 1800 ms 量级） |
| 2. 句柄真释放 | close 返回后立刻重开必须成功 | **成功**（同一路径、同一 registry） | **失败**：端口仍被占（重开即 `Access denied`） |
| 3. 永不返回的超时 | 如实上报"未释放"，不假报已断开 | **`session/close-timeout`，`isOpen` 仍 true，`destroy` 调用 0 次** | **Missing expected rejection**（resolve 假成功） |
| 4. 空闲关闭不退化 | 与现在一致 | **0.42 ms**，仍先 Purge 再 close | 同为亚毫秒（无回归） |
| 5. 全量用例 | 与基线失败项一致 | 759 / 756 pass / 3 fail（**同一组 3 条**） | 752 / 749 pass / 3 fail |
| 6. 新增用例 ≥ 4 + 变异必红 | ≥4 条 | **12 条新增 + 1 条改写**（第一轮 8 条，第二轮 4 条），8 条变异全部变红 | — |

> 所有耗时都是假驱动（测试替身）上的数字；真机本节无法测（COM18 仍被 DSH 桌面端占用，见 §1）。

---

## 1. 边界与真机只读验证

- **没有抢端口、没有关/重启 DSH 桌面端、没有对设备写入一个字节**。
- 真机只读尝试一次（本轮唯一真机动作）：

  ```
  node -e "new SerialPort({path:'COM18',baudRate:115200,autoOpen:false}).open(cb)"
  → OPEN FAILED (expected while DSH owns it): Opening COM18: Access denied
  ```

  `SerialPort.list()` 也只有一个口：`COM18 = USB\VID_303A&PID_1001&MI_00`（ESP32-S3 USB Serial/JTAG）。所以真机侧"洪水态 CloseHandle 卡多久""close 后能否重开"本轮**仍然无法实测**，全部验收都在假驱动上完成（任务允许：实验一律用虚拟串口 / 假驱动 / 测试替身）。
- 假驱动的模型直接抄自上一轮实测事实（定位报告 §1、§4、附录 A）：
  1. 设备持续灌数据时，驱动手里始终有"已收未交出"的字节，`close` 在积压清掉前不交还句柄；
  2. `flush()`（PurgeComm）清掉积压后，`close` 立刻返回；
  3. `destroy()` 只销毁 JS 对象，**不释放 COM 句柄**（重开 `Access denied`）；
  4. `close` 可以永不回调。

---

## 2. 查到的绑定 API 能力（先查再写，不硬造）

查了三条来源：`@serialport/bindings-cpp` 的类型声明 / `dist/*.js` / 随包发布的 C++ 源码，以及运行期探测。

| 能力 | 真实实现 | 用途判断 |
| --- | --- | --- |
| `port.flush(cb)`（SerialPort 流） | → `port.port.flush()` → `asyncFlush(fd)` → `FlushBaton::Execute()` = `PurgeComm(handle, PURGE_RXCLEAR\|PURGE_TXABORT\|PURGE_TXCLEAR)`（`bindings-cpp/src/serialport_win.cpp:949-956`） | **本卡用的主路径**：丢接收积压 |
| `port.drain(cb)` | → `DrainBaton::Execute()` = `FlushFileBuffers`（`serialport_win.cpp:958-964`），等 TX 发完 | **不用**：方向相反 |
| `port.close(cb)` | `CloseBaton::Execute()` = `CancelIoEx(handle, NULL)` + `CloseHandle(handle)`（`serialport_win.cpp:622-639`），跑在 libuv 线程池 | 保持不变 |
| `port.destroy()` | 来自 Node `Duplex.destroy`，`@serialport/stream` 里**没有**对应的绑定实现 | **废弃不用**：它正是"假释放 + 句柄泄漏"的来源 |
| 打开时 | binding 在 open 里已经有 `PurgeComm(PURGE_RXCLEAR)` / `PURGE_TXCLEAR`（`serialport_win.cpp:223-224`） | 说明"清积压"是这条路本来就认的操作 |
| 底层直调 | `koffi@3.4.0` 可加载 `kernel32.dll` 的 `PurgeComm` / `CancelIoEx` / `CloseHandle`（本机实测：传无效句柄 0 返回 false，签名有效） | 仅在 binding 不提供 `flush` 或已超时时兜底 |

**关键细节（决定实现方式）**：

1. binding 的 `flush` 只带 `PURGE_RXCLEAR`，**不带 `PURGE_RXABORT`**——它丢弃缓冲但**不中止挂起读**；中止挂起读是 `close` 里的 `CancelIoEx` 干的。所以顺序必须是"先 flush 再 close"，两者各干一半。
2. `flush()` 只在 serialport 仍认为端口打开时可用（`isOpen` 含 `!closing`）；一旦 `close` 开始，binding 还会**同步把 `fd` 置空**（`WindowsPortBinding.close()` 先 `this.fd = null` 再 `await asyncClose(fd)`）。⇒ 底层句柄号必须在 close **之前**记下来，否则超时后连句柄号都没了。代码里为此加了 `#nativeFdOf(port)` 并在 `close()` 开头捕获。

运行期探测证据：

```
typeof SerialPort.prototype.flush   → function
typeof SerialPort.prototype.drain   → function
typeof SerialPort.prototype.destroy → function（Duplex 自带，非 binding）
koffi PurgeComm(0, 0x0008) → false ; CancelIoEx(0, null) → false   （无效句柄，预期）
```

---

## 3. 两处改动

### 3.1 close 之前先丢弃接收积压（`host/serial-transport.js:387` `#discardReceive`）

- `#closePort(port, nativeFd)` 现在第一步 `await #discardReceive(port, nativeFd)`，之后才发 `port.close()`。
- 主路径 `port.flush()`；`flush` 不存在 / 失败 / 超时（有界 300 ms，且不超过 `closeTimeoutMs`）时才退到 `purgeNativeSerialInput({ fd, abort:false })` = 直调 `PurgeComm(handle, PURGE_RXCLEAR)`。
- 注释写明了"为什么要丢 RX"：**断开语义是"现在就放手"，不是"把已经收到的都显示完"；丢掉的尾巴是故意的，正是它让 `CloseHandle` 不再等驱动交完队列**（不是为了省时间）。同时注明 `drain` 方向相反不能用。
- 丢弃失败也不拦 close：退回老路（等驱动），只是慢。

### 3.2 超时不再假释放，句柄引用保留到真的交还（`host/serial-transport.js:309-436`）

- **删掉 `port.destroy()`**。超时分支改为：`#abortPendingIo()`（`CancelIoEx` + `PurgeComm(PURGE_RXCLEAR|PURGE_RXABORT)`，尽力而为）→ `reject(closeTimeoutError())`。
  - 错误 message 改成 `Serial port close timed out; the operating system still holds the handle`（**code 仍是 `session/close-timeout`**，只是文案不再像"已断开"）。
  - 为什么超时分支**不**直调 `CloseHandle`：此时 binding 自己的 `CloseHandle` 已经在 libuv 线程里跑着，同一个句柄二次 `CloseHandle` 是 double-close（可能误关被复用的句柄）。所以强制释放只做到"放弃挂起读"为止，也**没有引入杀进程**。
- `close()` 不再在开始就把 `#port = null`：`#port`、`#closeRun`、`#closeError` 保留到 `close` 真的回来（正常回调、`close` 事件，或**超时之后迟到的回调**都算）。迟到的成功回调会通过 `onHandleReleased()` 把引用放掉，于是"驱动稍后收手"也能被如实反映。
- `get isOpen()`：`#handleHeld || #port.isOpen` —— 句柄还握着就报 `true`，不再谎报已关闭。
- 再点一次「断开」（同一个 `session/close` 端点）：不会重发 binding close（fd 已置空），立刻如实回报同一个超时；若驱动已经收手，则直接成功。彻底避免"再挂 1800 ms"。

### 3.3 会话层：用既有状态语义，不加字段

- 超时 → `session.close()` 抛 `session/close-timeout`，会话进 `error` 状态（**不是** `disconnected`），正对"如实反映未释放"。
- `SerialSession.#releaseTransport()` 本来就只在 close 成功后才清 `#transport`（`host/serial-session.js:850-865`），所以超时后 transport 被保住，**恢复路径 = 再调一次 `session/close`（既有端点、无 force 字段）**。这一点在 `test/serial-session.test.mjs:813` 里钉住。
- 没有新增 RPC / 流字段，`state`/`message`/`code` 用的是既有字段。

### 3.4 底层能力（`host/serial-native-close.js:79` `purgeNativeSerialInput`）

- 复用原有 koffi 懒加载；`abort:false` 只 `PurgeComm(PURGE_RXCLEAR)`（丢积压），`abort:true` 追加 `CancelIoEx` + `PURGE_RXABORT`（放弃挂起读）。
- 非 Windows / 拿不到 fd / koffi 不可用 → 返回 `false`，调用方继续走既有 close（降级）。
- 可在构造时注入（`nativePurge`），便于测试替身；生产默认就是上面这个真实实现。

---

## 4. 四条验收的实测数字（`node --test test/serial-transport-close.test.mjs`）

```
✔ RX 洪水下 close 先丢弃积压并在 500 ms 内返回
  ℹ RX 洪水 4.00 MB/s，close 到返回 1.1 ms
✔ close 返回后同一串口立刻能重新打开
  ℹ close 返回后句柄已交还，同一串口立刻重开成功
✔ 驱动永不返回时如实上报未释放而不是谎报已断开
  ℹ 驱动永不返回：close 以 session/close-timeout 如实失败，句柄仍归本会话
✔ 空闲端口关闭不退化，仍先丢弃再关闭
  ℹ 空闲 close 0.42 ms
✔ 端口没有 flush 能力时退到底层 PurgeComm
  ℹ 无 flush 时改走 PurgeComm（fd=33），close 到返回 2.8 ms
✔ 丢弃能力都不可用时降级为如实报告超时
  ℹ 丢弃能力不可用时 110 ms 后如实报超时（兜底 100 ms）
ℹ tests 6  ℹ pass 6  ℹ fail 0
```

**验收 1（RX 洪水 ≤500 ms）**：假驱动 4.00 MB/s（按实际经过时间折算字节，不受定时器粒度影响）持续灌数据，80 ms 后立刻 close → **1.1 ms** 返回。同一用例在旧代码上 **811.6 ms**（`closeTimeoutMs=800` 撞兜底；生产默认 1800 → 1800 ms 量级，即 owner 看到的"正在断开…久等"）。
**验收 2（句柄真释放）**：close 返回后**立刻**用同一个 registry（= 同一个 COM 口）新建 transport 并 `open()` → **成功**；旧代码同一步失败（registry 里端口仍被旧实例占着，重开就是 `Access denied`）。
**验收 3（永不返回的超时）**：假驱动 `close` 永不回调 → `session/close-timeout`；`transport.isOpen` **仍为 true**；`port.destroy` 调用 **0 次**；第二次 close **立刻**同错且 binding close 只发过 1 次；随后驱动"收手"（迟到回调）→ `isOpen=false` → 再 close 成功。旧代码此用例是 **Missing expected rejection**（超时后 resolve，假报已断开）。
**验收 4（空闲不退化）**：空闲假驱动 close **0.42 ms**，事件序仍是 `flush → close`；旧代码同一路径也是亚毫秒，说明只多了一次同步 PurgeComm，没有引入新等待。真机空闲基线（上一轮 3.0–3.8 ms）本轮因端口被占无法复测。
**验收 4 的降级**：驱动连 `flush` 都不给 / 都不理 → 仍走 close，超时后**如实报错**（`110 ms` vs 兜底 100 ms），不假报成功。

---

## 5. 新增 / 改写用例

| # | 用例 | 文件:行 | 钉住什么 |
| --- | --- | --- | --- |
| 1 | RX 洪水下 close 先丢弃积压并在 500 ms 内返回 | `test/serial-transport-close.test.mjs:200` | ≤500 ms + 先 flush 后 close（事件序） |
| 2 | close 返回后同一串口立刻能重新打开 | `:230` | 句柄真释放（能重开） |
| 3 | 驱动永不返回时如实上报未释放而不是谎报已断开 | `:247` | 超时语义 + 不 destroy + 句柄仍占 + 不重发 close + 迟到回收 |
| 4 | 空闲端口关闭不退化，仍先丢弃再关闭 | `:284` | 不退化 + 仍先 Purge |
| 5 | 端口没有 flush 能力时退到底层 PurgeComm | `:306` | 降级路径真的落到 PurgeComm（含 fd、abort=false） |
| 6 | 丢弃能力都不可用时降级为如实报告超时 | `:336` | 能力全无时也不能假报成功 |
| 7 | close 超时不再用 destroy 假释放（改写原 `close resolves via destroy fallback`） | `test/serial-session.test.mjs:778` | 旧断言（destroyed=true、isOpen=false、resolve）被反向钉死 |
| 8 | 会话级：close 超时报 error 且 transport 保留可重试 | `test/serial-session.test.mjs:813` | 不报 `disconnected`；第二次 `session/close` 成功 |

### 变异验证（每条都自己制造红）

驱动方式：`node .tmp/apply-mutation.mjs <i>` 把修复点改回旧行为 → 跑 `test/serial-transport-close.test.mjs` + `test/serial-session.test.mjs` → 记录红 → 还原（还原后 43 条全绿）。

| 变异 | 结果 |
| --- | --- |
| **M1** 去掉 close 前的 RX 丢弃 | 红：洪水用例、重开用例、空闲用例、无 flush 降级用例（4 条） |
| **M2** timeout 分支改回 `destroy()` + `finish()` 假报成功 | 红：永不返回用例、能力全无用例、改写后的 destroy 假释放用例（3 条） |
| **M3** close 开头就把 `#port = null`（谎报已释放） | 红：永不返回用例、能力全无用例、改写后的 destroy 假释放用例（3 条） |
| **M4** 去掉超时后的 close 去重（重复发 binding close） | 红：永不返回用例（`closeCalls` 由 1 变 2） |
| **M5** 删掉无 `flush` 时的底层 PurgeComm 降级 | 红：无 flush 降级用例（1 条） |

---

## 6. 全量测试对比

|  | tests | pass | fail | 失败项 |
| --- | --- | --- | --- | --- |
| 基线（改动前，`npm test`） | 752 | 749 | 3 | ①`architecture: the documented L0 list matches the real core` ②`locale metadata is complete … detail document` ③`docs/DETAIL.md exists and states …` |
| 改动后（第一轮） | 759 | 756 | 3 | **完全相同、同名同数量的 3 条** |
| 改动后（第二轮补强，当前） | 764 | 761 | 3 | **完全相同、同名同数量的 3 条** |

那 3 条与本卡无关：本 worktree 里 `docs/*.md` 不在（`git ls-files docs` 只有两张 png），是环境缺文件导致的既有失败；第一轮新增 7 条（6 + 1），第二轮再新增 5 条（transport 2、session 1、rpc 1、operation-result 1），合计新增 12 条 + 改写 1 条，改写的仍绿。

---

## 7. 未覆盖与风险

1. **真机未实测（最大风险）**：COM18 一直被 `DeepSeek Harness.exe` 占着（本轮只读 open → `Access denied`）。所以"真实 USB CDC 驱动面对 PurgeComm 会不会立刻交还句柄"仍是推断：假驱动模型来自上一轮真机实测（destroy 后重开 Access denied、1800 ms 准点兜底），但不是本轮真机数字。**待端口空闲时用 §8 的只读脚本补一次。**
2. **驱动可能连"丢弃积压"都不理**：那就退回现在的表现——撞兜底后**如实报超时**，端口仍被本会话占着（界面显示错误，不会假装已断开）。句柄要等驱动彻底收手或重启宿主才回来。
   **最坏总耗时 2100 ms 是怎么来的（第二轮写清，别当笔误）**：丢弃阶段与 close 兜底**共用同一份** Purge 预算 `min(closeTimeoutMs, 300 ms)`，再加 close 兜底 `closeTimeoutMs`（默认 1800），默认上限 = **300 + 1800 = 2100 ms**（改动前只有 1800 ms）。
   - **超时（Abort）之后不额外等任何东西**：`close()` 在超时那一刻就返回错误；迟到的 close 回调只用来把 `#port` 引用放掉（`onHandleReleased`），**不参与** close 的耗时。
   - 如果 Purge 与兜底各拿一份独立预算，上限会变成 300 + 300 + 1800 = **2400 ms**；第二轮已把丢弃阶段改成共享 `deadline`（`#discardReceive`），并用用例钉住：Purge 与 close 都挂 200 ms 时总耗时 ≈ 400 ms（独立预算会是 ≈ 600 ms，变异即红）。
   - 正常一次 PurgeComm 是微秒级，只有"连 PurgeComm 都不回调"才会走到 2100 ms。
3. **不引入杀进程 / 不二次 CloseHandle**：超时点上游已经有一个 `CloseHandle` 卡在驱动里，再从 JS 调一次是 double-close 风险，收益不确定；杀进程又会影响其它会话。按任务要求保留为"明确的强制释放路径"未采用的说明——本卡只做到 `CancelIoEx + PurgeComm(PURGE_RXABORT)`。
4. **binding `flush` 会连带清 TX**（`PURGE_TXABORT|PURGE_TXCLEAR`）：手动断开时排队未发的字节会被丢弃。这与"断开 = 立刻放手"一致，且写入侧"立即返回"的语义没变；但**如果将来有人想在断开前确保最后一包发完，这条路径做不到**。
5. **`destroy()` 不再被调用**：仓库内除本文件外没有别的代码依赖串口 transport 的 `destroy`（已 grep），但外部若有工具伸手进 transport 拿 `port.destroy`，行为会变。
6. **超时后的第二次 `session/close` 立即再报同一个超时**（不再挂一个 1800 ms）：这是有意的——第二次不该再等，用户需要知道"端口还被占"。真正恢复靠驱动收手后的迟到回收。
7. **未覆盖（不在本卡范围）**：界面"正在断开…"文案与二次点击入口、客户端 `client.js`、`ChildProcessSerialTransport.#waitForExit` 的那个 bug（生产 `index.js:44` 走 in-process，不发作）。
8. 只有 `flush` 的成功/失败会被用上；**PurgeComm 的具体错误码不对外上报**（避免新增字段），需要时看宿主日志。

---

## 8. 复现命令

```bash
# 1) 本卡新用例（含上面所有耗时/诊断数字）
node --test --test-isolation=none test/serial-transport-close.test.mjs
# 2) 会话层两条（含超时如实上报 + 可重试）
node --test --test-isolation=none test/serial-session.test.mjs
# 3) 全量
npm test
# 4) 只读真机验证（端口空闲时；零写入、不发一个字节、不改 DTR/RTS 以外的东西）
node -e "const {SerialPort}=require('serialport');const p=new SerialPort({path:'COM18',baudRate:115200,autoOpen:false});p.open(e=>{console.log(e?('OPEN FAILED: '+e.message):'OPEN OK');});"
```

---

## 9. 改动清单

```
 host/operation-result.js       |  23 +++++
 host/rpc.js                    |   6 +-
 host/serial-native-close.js    |  82 ++++++++++++++++--
 host/serial-transport.js       | 198 ++++++++++++++++++++++++++++++++++++------
 test/host-rpc.test.mjs         |  27 ++++++
 test/operation-result.test.mjs |  16 ++++
 test/serial-session.test.mjs   |  72 +++++++++++-
 test/serial-transport-close.test.mjs | 新增（8 条用例 + 假驱动模型）
```

- 未改：`index.js`、`host/serial-session.js`、`host/serial-service.js`、`client.js`、`client-src/**`、烧录相关代码。（第二轮新增了 `host/rpc.js` 的错误文案映射与 `host/operation-result.js` 的文案表，仍然不碰 `client-src/`。）
- 改动全部为 LF + UTF-8 无 BOM（与仓库 `.gitattributes` 一致，`test/encoding.test.mjs` 通过）。
- 工作区 `.tmp/` 是变异/测时用的临时脚本与原始日志，交付前删除。
---

## 10. 第二轮补强（评审建议 1 / 建议 3 + 预算上限）

评审报告：`deliverables/U-serial-close-rx-abort-评审报告.md`（0 阻断；本轮只补两条"必须"建议 + 一条记录要求）。

### 10.1 `session/close-timeout` 的界面文案（建议 1）

- **落点**：`host/operation-result.js` 新增 `OPERATION_ERROR_COPY` 与 `operationErrorMessage(error)`；`host/rpc.js` 的 `session/close` catch 分支把 `failure(code, errorMessage(error))` 改成 `failure(code, operationErrorMessage(error))`。
  - **code 不变**（仍是 `session/close-timeout`，`serviceErrorCode` 照常透传），**没有给 state 帧加字段**，**没有改 `session/close` 的请求/响应字段**，**没有动 `client-src/`**。
  - 为什么落在 RPC 而不是帧：面板对不认识的 code 会回退到通用标题，再把 `code · message` 拼上去（`client-src/lib/error-copy.js` + 评审 §3.3 实测），所以 message 是唯一能写"发生了什么 + 该怎么办"的位置；补 `error-copy` 属客户端改动，留给下一张卡。
- **文案**：`串口关闭超时：驱动仍握有串口句柄，这次断开没有真正完成。请稍后再试一次；仍然失败请重新插拔设备或重启宿主。`
- **范围**：只对 `session/close-timeout` 生效；其它 code（`device/offline`、`port/*` …）原样保留宿主原文，避免把真实信息藏掉。
- 已知残留：面板标题仍是通用的「连接错误 / 无法打开会话」，因为标题文案在 `client-src/lib/error-copy.js`（本轮不可改）。用户能读到的关键信息在 message 里。
- 用例：`test/host-rpc.test.mjs`（`session/close keeps session/close-timeout and gives the panel actionable copy`）+ `test/operation-result.test.mjs`（`operationErrorMessage` 只对白名单 code 生效）。

### 10.2 句柄仍被握时的 `open()`（建议 3）

- `SerialPortTransport.open()`：`#port !== null` 且 `#handleHeld` 为真时**显式抛错**（`code = session/close-timeout`，`name = SerialPortClosePendingError`），不再静默 `return`；`#handleHeld` 为假时保持原来的幂等 no-op。
  - 错误文案特意**避开** `driver / busy / 被占用 / access denied` 这些词：`host/serial-session.js` 的 `OPEN_ERROR_PATTERNS` 会按文本把它们改成别的 code（如 `port/busy` / `port/driver-missing`），那样会把原因指错。
  - 经过会话层后 RPC/面板看到的是 `port/open-failed`（`normalizeOpenError` 对非 `port/` code 的既有映射），标题「无法打开会话」与事实一致，message 说明"上一次关闭还没释放、请重试 / 拔插 / 重启宿主"。
- 用例：`test/serial-transport-close.test.mjs`（transport 级：`open()` 拒绝、没有新建端口、句柄仍被占、驱动收手后能正常打开）+ `test/serial-session.test.mjs`（会话级：从 `error` 态再 `open()` 不再谎报 `connected`，state 停在 `error`，端口实例数不变——正是评审 §3.3 复现的那个假 connected）。

### 10.3 最坏耗时上限（记录要求）

见 §7.2：默认 **300（共享 Purge 预算）+ 1800（close 兜底）= 2100 ms**；超时那一刻 `close()` 就返回，**迟到的 close 回调只用来放掉 `#port` 引用，不参与计时**。第二轮把丢弃阶段从"两次各 300"收紧成"共用一个 deadline"，否则上限会是 2400 ms；并加了用例钉住（Purge 挂 200 ms + close 挂 200 ms → 总耗时 ≈ 400 ms）。

### 10.4 第二轮变异（逐条制造红，跑完逐字节还原并校验哈希相同）

| 变异 | 结果 |
| --- | --- |
| **N1** `open()` 在句柄未交还时恢复静默 no-op | 红：transport `open()` 用例、session「error 态再 open」用例（2 条） |
| **N2** 删掉 `session/close-timeout` 的文案映射 | 红：`operationErrorMessage` 单测、`session/close` 文案用例（2 条） |
| **N3** 只把 flush 的等待改成独立预算（共享 deadline 仍在） | **绿**：共享 deadline 仍然卡住兜底，上限没有翻倍——说明"共享截止时间"才是真正的约束 |
| **N3b** 兜底也拿一份独立预算 | 红：预算用例（总耗时 609 ms > 断言上限 550 ms） |

第一轮的 M1–M5 在第二轮改动后**全部重跑**，结论不变：M1 4 红、M2 6 红、M3 5 红、M4 1 红、M5 1 红（M2/M3 现在还会连带打红新的 open/session 用例，因为它们同样依赖"句柄未交还"这个诚实状态）。

### 10.5 第二轮边界

- 没有碰 COM18、没有关/重启 DSH 桌面端、没有对设备写入；本轮**连只读 open 都没再试**（上一轮已记录 `Access denied`）。
- 没有改 `session/close` 契约、没有给 state 帧加字段、没有动 `client-src/` 与 `client.js`（`git diff --stat client.js` 为空）。
- `host/serial-session.js` 仍未改：会话层把 `session/close-timeout` 归一化后打进 `error` 状态帧（不带 code）是既有行为，本轮按任务要求不去动帧。
