# U-serial-close-rx-abort 评审报告

- **评审对象**：worktree `C:/Users/Administrator/orca/workspaces/dsh-io-workbench/serial-close-fix`（分支 `yanen-bohoon/serial-close-fix`），**未提交改动** +274/−36
- **基线**：任务指定 `main` 的 `4dad5c8`；该 worktree 的 `HEAD` 是 `cb2e371`（`main` 已前进两个提交：`c6acdcd` 洪水卡顿修复、`cb2e371` dispose 时清重绘定时器）。**未提交改动是相对 `cb2e371` 的**，所以两条基线我都量了（见 §3.8）
- **评审人**：苟德拜（只审不改）
- **环境**：Windows x64，Node v24.15.0，PowerShell 5.1，`serialport@13.0.0` / `@serialport/bindings-cpp@13.0.0`
- **边界**：**没有**碰 COM18（本轮连只读 open 都没做）、**没有**关/重启 DSH 桌面端、**没有**对真实设备写一个字节；所有实验都是假驱动/测试替身。临时文件已删除，产品代码已还原并逐个给 sha256（§3.9）

---

## 1. 结论

**通过。0 条阻断，7 条建议。**

四条验收都成立且可复核：RX 洪水下 close 到返回 1.1 ms、close 后同一串口立刻能重开、驱动永不返回时如实抛 `session/close-timeout` 且 `destroy` 0 次、空闲 close 0.16 ms 无退化；删掉 `port.destroy()` 的假释放是这次改动的核心价值，方向正确。会话层契约未变（无新字段、无 `force`），`client.js` 构建零 diff，全量用例与基线同名同数（759/756/3 vs 752/749/3，外加任务指定的 `4dad5c8` 621 条对照）。

以下两点是评审重点的结论，先给在这里：

- **第 2 点（`isOpen` 中间态）**：`SerialPortTransport.isOpen` 在**生产代码里没有任何消费点**（全仓 28 处 `isOpen`，扣掉测试、扣掉 `ChildProcessSerialTransport` 的同名 getter、扣掉客户端历史浏览面板的同名属性，为 0）。会话状态来自 state 帧而不是 `isOpen`，`getInfo()`/`getSnapshot()` 也不含 `isOpen`，所以「会话已报断开、transport 还 isOpen」**不会**让 service/RPC/面板误判。真正的中间态风险不在这个 getter，而在 `#port !== null` 被故意保留后 `open()` 会**静默 no-op**（建议 3，实测复现，但今天没有生产调用方）。
- **第 3 点（超时改真失败）**：界面能正确收尾。用**真实构建产物 `client.js`** 实测：`session/close-timeout` → 面板状态 `error`（不是 `disconnecting`），日志与 socket 都保留，会话留在列表里，没有卡在「正在断开…」；第二次点击 0.50 ms 就回同一个错。缺点是**文案与状态码不准**（`session/close-timeout` 不在 `client-src/lib/error-copy.js` 的表里，面板落到通用的「连接错误／无法打开会话」；推给面板的 state 帧还不带 `code`），且**句柄真的交还时没有任何事件通知面板**，必须用户再点一次（建议 1、2）。

---

## 2. 问题清单

### 阻断

无。

### 建议 1（界面文案与状态码对不上，非阻断）

**证据**

- `client-src/lib/error-copy.js:7-40` 的错误码表里**没有** `session/close-timeout`（只有 `session/close-failed`、`serialLog/session-close-failed`），`DEFAULT_CONNECTION_ERROR`（`:42-46`）落到 `connectionError` / `connectionFailed` / `action: 'retry'`。
- 实测面板文案（`.review-item3-client.mjs`，渲染真实 `client.js`）：

  ```
  连接错误 无法打开会话。 session/close-timeout · Serial port close timed out; the operating system still holds the handle
  ```

  「无法打开会话」对「关不掉、句柄还被 OS 握着」是错的叙述。
- 更细一条：`host/serial-session.js:729` 是 `this.#setState('error', normalized.message)`，**没传 code**；而 `#setState` 只有第三个参数存在时才写 `frame.code`（`:1492-1494`），于是推给面板的 state 帧不带码，客户端在 `client-src/model/serial-log-model.js:1140-1148` 只能回退成 `serialLog/stream-error`。实测：收到 state 帧后客户端的 `error.code` 从 `session/close-timeout` 变成 `serialLog/stream-error`。

**建议**：会话层把**已有的** `code` 字段传上去（`#setState('error', msg, normalized.code)`，不加新字段，契约不变）；`error-copy` 补一条 `session/close-timeout`（属客户端改动，不在本卡范围，留给下一卡）。

### 建议 2（句柄真的交还时，没人通知上层，非阻断）

**证据**

- 超时后 `close()` 的 `finally` 已经 `this.#detachPortListeners(port)`（`host/serial-transport.js:292-294`），`#closePort` 里临时挂的 close 监听也在 `finish()` 里被摘掉（`:332`）。
- 唯一能把引用放掉的是 `onHandleReleased()`，它只由 `finish()` 在 `error` 为假时调用（`:327-328`），也就是说**只有 serialport 的 close 回调**能触发它。驱动若只 `emit('close')` 而不回调，引用永远放不掉。
- 我实测了「驱动收手 → 迟到回调」这条路，结论：`transport.isOpen` 转 false、再 close 0.2 ms 成功、状态转 `disconnected`（见 §3.4）。但**这一步没有任何事件/sate 帧通知会话或面板**，面板会一直停在错误态，直到用户再点一次。

**建议**：`onHandleReleased` 里发一次事件（或保留一个 close 监听），让 session 能如实收尾；这是「不加字段」就能做的。

### 建议 3（`open()` 在句柄仍被握时静默 no-op，潜在，非阻断）

**证据**

- `host/serial-transport.js:216-217`：`open()` 开头 `if (this.#port !== null) return;`。而 `#port` 在超时后被**故意**保留（`:295-298` 只在成功路径置空）。
- `host/serial-session.js:13` 的 `OPEN_STATES` 不含 `'error'`，`:548-551` 的守卫因此**放行**：同一个 session 在 error 态再 `open()` 会走 `#openStrict`，而 `#openStrict:579` 直接 `this.#transport = transport` 覆盖旧 transport。
- 实测（`.review-item4-session.mjs`，固定 transport 注入）：

  ```
  session.open() from error state error code: null
  state after session.open() attempt: connected        ← 谎报已连接
  transport.isOpen after session.open() attempt: true
  binding open count (ports created): 1               ← 一个新端口都没开
  ```

  即：面板会显示已连接，而端口根本没重开、旧句柄还卡在驱动里。生产用 `transportFactory` 时表现为新 transport 打开失败（`Access denied`），同时旧 transport 引用被覆盖掉（句柄泄漏到驱动收手为止）。
- **可达性**：今天没有生产调用方对已存在会话调 `open()` —— `service.open` 每次都建新会话（`host/serial-service.js:462-477`），CLI/agent 工具只用 `getSession` 读/写/查（`host/serial-cli-bridge.js:432`、`host/session-tool.js:377-390`）。属潜在风险，不是现实 bug。

**建议**：`open()` 在 `#handleHeld === true` 时抛 `session/close-timeout`（或 `port/busy`），别静默成功。

### 建议 4（同名两种含义：`isOpen` 与 `write()` 的守卫，非阻断）

- `get isOpen`（`host/serial-transport.js:209-214`）语义是「OS 还握着句柄」。
- `write()` 的守卫读的是**原始端口**的 `port.isOpen`（`:467-471`），不是这个 getter。真实 serialport 在 close 一开始就把 `isOpen` 置 false，于是会出现 `transport.isOpen === true` 与 `write()` 抛 `port/not-open` **同时成立**。
- 今天没有消费点（见 §3.2），但一个 getter 两种含义很容易在下一次改动里被误用。**建议**：守卫改用一个明确的方法名（如 `#bindingWritable()`），或给 getter 换个更窄的名字（`handleHeld`）。

### 建议 5（主路径与兜底路径清的东西不一样，非阻断）

- 主路径 = binding 的 `flush()` = `PurgeComm(PURGE_RXCLEAR|PURGE_TXABORT|PURGE_TXCLEAR)`（`node_modules/@serialport/bindings-cpp/src/serialport_win.cpp:950-952`），**连 TX 一起清并中止在途写**；POSIX 上是 `tcflush(fd, TCIOFLUSH)`（`serialport_unix.cpp:466-470`），同样连 TX。
- 兜底/超时路径 = `purgeNativeSerialInput`，只清 RX（`host/serial-native-close.js:98`：`abort ? RXCLEAR|RXABORT : RXCLEAR`）。
- **判断**：在「手动断开 = 现在就放手」的语义下，连带清 TX 可接受（排队未发的最后一包会被丢，这正是「放手」；代码注释 `host/serial-transport.js:382-385` 已写明）。**不建议**改成只清 RX：binding 不暴露只清 RX 的入口，为此改用 koffi 直调会丢掉跨平台一致性和绑定内实现，收益不抵成本。
- 但「同名的 `#discardReceive` 走了两条清法不同的路」应写进注释（现在只在注释里写了主路径的三个 flag，没写兜底只清 RX）。

### 建议 6（新增的 82 行原生模块零单测，非阻断）

- `host/serial-native-close.js:79-103` 新增 `purgeNativeSerialInput`，但 `test/serial-native-close.test.mjs:1-71` 仍然只测 `closeNativeSerialHandle`；transport 的所有用例都注入假 `nativePurge`（`test/serial-transport-close.test.mjs:184-198`）。
- 因此四条逻辑没有用例：flags 选择（`:98`）、`abort` 分支的 `CancelIoEx`（`:89-96`）、非 win32 早退（`:80`）、句柄号解析（`:30-34`）。
- **建议**：照 `closeNativeSerialHandle` 的 `createKoffi` 写法补 4 条假 koffi 单测，成本很低。

### 建议 7（会话级恢复用例与真实传输不一致，非阻断）

- `test/serial-session.test.mjs:800-812` 的 `TimeoutOnceTransport` **第二次 close 就成功**，注释也写「once the driver let go」；但真实 transport 在驱动没交还前，第二次点击是**立刻再抛同一个超时**（我实测 0.2 ms、`closeCalls` 仍为 1，见 §3.4）。真实顺序只在 `test/serial-transport-close.test.mjs:247-282` 钉住，会话层没有覆盖「先失败 → 驱动收手 → 再点成功」这条完整链条。
- **建议**：把会话层的假 transport 改成「直到显式 `release()` 才成功」，否则这条用例会给后续维护者一个错误印象。

---

## 3. 复核记录

### 3.1 第 1 点：RX 丢弃作用在哪、TX 会不会被连带清

**三个 flag 各清什么（Windows 语义，对应代码 `host/serial-native-close.js:98`）**

| flag | 值 | 作用 |
| --- | --- | --- |
| `PURGE_RXABORT` | 0x0002 | 中止并立即返回所有未完成的**重叠读**（挂起读） |
| `PURGE_RXCLEAR` | 0x0008 | 清**驱动输入缓冲**（已收未交出队列） |
| `PURGE_TXABORT` | 0x0001 | 中止所有未完成的**重叠写** |
| `PURGE_TXCLEAR` | 0x0004 | 清驱动输出缓冲 |

代码里只出现 `RXCLEAR` 与 `RXCLEAR|RXABORT`，没碰 TXABORT/TXCLEAR —— 与开发自述一致。

**「已收到但未交付」的准确边界（这一点开发自述说得比代码注释粗，值得 owner 知道）**：`PurgeComm(PURGE_RXCLEAR)` 清的是**驱动输入队列里还没被 ReadFileEx 取走**的字节；已经被 libuv ReadThread 读进 I/O 请求缓冲、只等完成通知的那部分**不在队列里，PurgeComm 清不到**（只有 `PURGE_RXABORT` 能中止那些挂起读）。所以「丢积压让 CloseHandle 不再等」在原理上只覆盖「队列里还有字节」的那一段，真机 USB CDC 是否因此立刻交还句柄**仍是推断**（开发自测记录 §7.1 已承认，本轮 COM18 我也没有去碰）。

**TX 会不会被连带清**：会。binding 源码 `serialport_win.cpp:950-952` 写死了 `PURGE_RXCLEAR|PURGE_TXABORT|PURGE_TXCLEAR`；POSIX `tcflush(TCIOFLUSH)` 同样。**在「现在放手」语义下可接受**；**不建议**改成只清 RX（理由见建议 5）。

### 3.2 第 2 点：`isOpen` 的每一个消费点

全仓 `*.{js,mjs}` 命中 `isOpen` 28 处，逐条归类：

| 位置 | 读的是哪个 `isOpen` | 结论 |
| --- | --- | --- |
| `host/serial-transport.js:209-214` | `SerialPortTransport` 新 getter（本卡改动） | 定义处；**生产代码零引用** |
| `host/serial-transport.js:467-471` | **原始端口** `port.isOpen`，不是新 getter | `write()` 守卫；与 getter 语义不同（建议 4） |
| `host/serial-transport.js:605-607` | `ChildProcessSerialTransport` 自己的 getter（`#opened && #child !== null`） | 另一套语义，未受本卡影响 |
| `host/serial-session.js` | 全文 0 处 | 会话不读 `isOpen` |
| `host/serial-service.js` / `host/rpc.js` / `index.js` / `host/agent-tool.js` / `host/session-tool.js` / `host/flash-tool.js` / `host/serial-worker.js` | 0 处 | service / RPC / 工具 / worker 都不读 |
| `client-src/model/history-browser-model.js:33`、`client.js:3325` | 历史浏览面板同名属性 | 同名不同物，无关 |
| `test/*.mjs`（`serial-session`、`child-transport`、`serial-transport-close`、`history-browser-model-unit`） | 断言用 | 只有测试 |

再看状态从哪来，确认没有旁路：

- 会话状态由 `#setState()` 的 state 帧驱动（`host/serial-session.js:1483-1505`），不读 transport。
- `getInfo()`（`:292-330`）字段是 id/path/baudRate/…/state（仅 intermittent），**没有** `isOpen`；RPC `session/list`、`session/current` 用的是 `getInfo()`（`host/rpc.js:960-975`、`host/operation-result.js:82-84`）。
- 客户端 `record.state` 只由 WS 帧与 RPC 结果写（`client-src/model/serial-log-model.js:1110-1155`、`1882-1932`）。

**结论**：「会话已报断开、transport 还 isOpen」这个中间态**不会**让任何上层误判，因为根本没人读它。重复 open/状态机错乱/面板不一致这三个担心，只有「重复 open」这一条在 `#port !== null` 保留时有个洞（建议 3），且今天不可达。

### 3.3 第 3 点：超时从「假成功」改成「真失败」的影响面（实测）

**服务端链路**

1. `host/serial-transport.js:352-361`：超时 → `#abortPendingIo()` → `finish(closeTimeoutError())`（code `session/close-timeout`，message `Serial port close timed out; the operating system still holds the handle`）。
2. `host/serial-session.js:724-731`：catch → `normalizeError(error, CLOSE_FAILED)`；`normalizeError` 只保留 `session/` 前缀的 code → `session/close-timeout` **被保留**；`#setState('error', ...)`（不是 `disconnected`）；transport 保住（`#releaseTransport:856-858` 只在 `transport.close()` 不抛时才置空）。
3. `host/rpc.js:955-957`：`failure(serviceErrorCode(error, CLOSE_FAILED), ...)`；`SERVICE_ERROR_PREFIXES` 含 `session/`（`host/operation-result.js:24-32`、`70-74`）→ RPC 回 `{ ok: false, error: { code: 'session/close-timeout', message } }`。
4. agent 面 `host/session-tool.js:388-395` 同样透传（`serviceErrorCode`）。
5. `serialLog/session/close` 的 payload 校验没改（`host/rpc.js:600-608`）→ 契约未变。

**客户端链路 + 实测**（`.review-item3-client.mjs`，跑的是**已构建的 `client.js`**，与生产同字节）

```
close result code: session/close-timeout
client session state: error
client error code: session/close-timeout
session still in list: true
lines kept: 1
socket closed: false
panel mentions disconnecting: false          ← 没有卡在「正在断开…」
panel error pane count: 1
state frame without code -> client error code: serialLog/stream-error
second close elapsed ms: 0.50
second close code: session/close-timeout
state after second click: error
title copy: "... 连接错误 无法打开会话。 session/close-timeout · Serial port close timed out; ..."
retry ok: true                               ← 驱动收手后 retrySession 关掉并重开成功
state after retry: connected
close attempts: 3
```

代码侧对应 `client-src/model/serial-log-model.js:1907-1918`（非 `session/not-found` 的失败 → `record.state = 'error'`）、`:1925-1928`（`#closing` 在 finally 清掉，所以重试不会被去重成空操作）。

**结论**：面板**能正确收尾**（进 error、保留日志、会话留列表），不会永久停在「正在断开…」。恢复路径存在但要等驱动交还后再点一次；文案与码不准（建议 1）。

### 3.4 第 4 点：「再点一次断开」到底通不通（实测）

代码：`host/serial-transport.js:272-280` —— `#closeRun` 非空时，`#closeError` 非空就**直接抛同一个错误**（`await this.#closeRun` 只是并发去重），既不重发 binding close，也不是静默成功。

实测（`.review-item4-session.mjs`，真实 `SerialPortTransport` + 永不回调的假驱动，`closeTimeoutMs=120`）：

```
first close elapsed ms: 129.0
first error code: session/close-timeout
state after first close: error  "Serial port close timed out; the operating system still holds the handle"
transport.isOpen after first close: true
binding closeCalls: 1
second close elapsed ms: 0.2                 ← 不再挂 120 ms
second error code: session/close-timeout
binding closeCalls after second: 1           ← 没有重发 close
transport.isOpen after driver lets go: false ← 迟到回调把引用放掉了
third close elapsed ms: 0.2
state after third close: disconnected
```

**结论**：通。语义是「第二次立刻再报同一个错」，真正的成功要等驱动交还；这与开发自测记录 §7.6 一致。注意开发自述里「第二次 session/close 成功」只在**假 transport** 上成立（建议 7）。

### 3.5 第 5 点：跨平台

| 路径 | Windows | POSIX |
| --- | --- | --- |
| 主路径 binding `flush()` | `PurgeComm(RXCLEAR\|TXABORT\|TXCLEAR)` | `tcflush(TCIOFLUSH)`（`serialport_unix.cpp:466-470`）—— 同样丢 RX+TX |
| 兜底 `purgeNativeSerialInput` | `PurgeComm` | `platform !== 'win32'` → 直接 `false`（`host/serial-native-close.js:80`） |
| 超时 `#abortPendingIo` | `CancelIoEx` + `PurgeComm(RXCLEAR\|RXABORT)` | 空操作（返回 false） |

- **没有**「静默降级成不做任何事」的隐患：POSIX 上 binding 的 `flush()` 本来就有，主路径照常清接收积压；只有在「binding 没有 flush 或 flush 失败」的边角上兜底才变空操作，随后照旧 close（行为回到改动前）。
- **没有**把丢弃变成等待：`drain()`/`tcdrain` 才是等 TX 发完，代码没走它，注释 `host/serial-transport.js:384-385` 明确写了「方向相反不能用」。
- 差异写在代码注释（`host/serial-native-close.js:66-78`、`host/serial-transport.js:376-386`、`:397-400`）与开发自测记录 §3.4；但**没有任何 POSIX 分支用例**（测试全在 Windows 语义下跑）。

### 3.6 第 6 点：依赖与分层

- 新增原生调用落在**既有**的 kernel32 适配器 `host/serial-native-close.js` 里，和原来的 `closeNativeSerialHandle` 同文件同层（该文件本来就是 `host/serial-worker.js:2` 的 close 逃生口）。**没有新文件、没有新依赖**，`koffi` 仍懒加载（`:19-24`），非 Windows/测试环境不需要 addon。
- 分层硬规则（`README.md:249`：`host/` 不得 import `client-src/`；L0 不得 import npm/内置/适配器）未被触碰：改动全在 `host/`，没有从内层反向外依赖。**注意**：`docs/ARCHITECTURE.md` 在本 worktree 不存在（被 gitignore），所以「L1」这个层号无法对照文档复核，只能确认「与既有原生适配器同层同文件」，结论是合适的。
- **没有绕开错误模型**：`purgeNativeSerialInput` 只回布尔（内部适配器，与既有 `closeNativeSerialHandle` 同一约定）；close 超时仍是 code 化的 `Error`，能被 `SERVICE_ERROR_PREFIXES` 透传到 RPC/工具面。没有新增 RPC/流字段。
- **注释质量**：新增注释基本都在讲「为什么」（`:10-12` 为什么懒加载、`:282-284` 为什么先抓 fd、`:316-318` 为什么迟到回调也算释放、`:354-359` 为什么不再 destroy、`:376-386` 为什么丢 RX 而不是 drain、`:415-419` 为什么不再二次 CloseHandle），而不是复述代码。唯一可补的是 `host/serial-transport.js:388` 的 `Math.min(closeTimeoutMs, PURGE_TIMEOUT_MS)` 没解释为什么取较小值。

### 3.7 第 7 点：测试质量 + 变异（自己重跑）

**用例形态**：6 条新用例全部走 `portFactory` 假驱动（`test/serial-transport-close.test.mjs:184-198`），只用 `COM30`，**没有开真端口**；会话用例也是假 transport（`test/serial-session.test.mjs:800-812`）。文件是 UTF-8 无 BOM、0 个 CR（字节 12338，CR=0），与 `.gitattributes` 一致；但它在**未被 `git ls-files` 收录**前不受行尾/编码锁的用例保护（提交后自动覆盖）。

**变异结果**（每组都自己制造红，跑 `test/serial-transport-close.test.mjs` + `test/serial-session.test.mjs`；红后逐字节还原，sha256 = `a8ff7e9e…`）

| 组 | 变异 | 结果 | 变红的用例 |
| --- | --- | --- | --- |
| M0 | 无（原样） | **全绿** | — |
| M1 | 去掉 close 前的 RX 丢弃 | 4 红 | 洪水、重开、无 flush 降级、空闲 |
| M2 | 超时分支改回 `destroy()` + 静默 resolve | 3 红 | 永不返回、能力全无、改写后的 destroy 用例 |
| M3 | close 开头就把 `#port = null` | 3 红 | 同上 3 条 |
| M4 | 去掉 `#closeRun` 去重 | 1 红 | 永不返回（`closeCalls` 1→2） |
| M5 | 删掉无 `flush` 时的底层 PurgeComm 降级 | 1 红 | 无 flush 降级 |
| **X1** | 把 RX 丢弃移到 close **之后** | 3 红 | 洪水、空闲（事件序断言 `['flush','close']` 反了）、永不返回 |
| **X2** | 把 `flush` 换成空操作、保留降级 | 3 红 | 洪水、重开、空闲；**降级用例仍绿** → 证明它只信 `nativePurge` |
| **X3** | 超时分支改回静默 `destroy()` | 3 红 | 与 M2 完全一致（题目要求的三组里这一条与 M2 等价，我独立重跑确认） |

M1–M5 与开发自测记录 §5 完全一致（M1 都是 4 条红）。

**用例本身的问题**：见建议 7（会话级第二次 close 假成功）与建议 6（原生模块零单测）。

### 3.8 第 8 点：全量测试与基线对比

| 状态 | tests | pass | fail | 失败项 |
| --- | --- | --- | --- | --- |
| **`4dad5c8`**（任务指定基线，导出树） | 621 | 617 | 4 | ①`architecture: the documented L0 list matches the real core` ②`每个被跟踪文本文件都被钉住（text + eol=lf）` ③`locale metadata is complete …` ④`docs/DETAIL.md exists …` |
| **`cb2e371`**（= `HEAD` = 未提交改动的直接基线，工作树内实测） | 752 | 749 | 3 | ①`architecture: the documented L0 list matches the real core` ②`locale metadata is complete …` ③`docs/DETAIL.md exists …` |
| **改动后**（工作树，`npm test`） | 759 | 756 | 3 | **完全同名的同 3 条** |

- `4dad5c8` 那一行多出来的 `每个被跟踪文本文件都被钉住` 是**导出树没有 `.git` 的伪失败**（报 `git check-attr 退出码 129`，`test/encoding.test.mjs:41-47` 走的是 `spawnSync('git')`）。扣掉它，`4dad5c8` 实质是 **621 tests / 618 pass / 3 fail**，与另两条基线**同名同数**的那 3 条完全一致。这 3 条是本 worktree 里 `docs/*.md` 不在（`git ls-files docs` 只有两张 png）造成的既有环境失败，与本卡无关。
- 新增 7 条 = 6（新文件）+ 1（新会话用例）；改写的 1 条（`close reports the timeout instead of faking a release`）仍是绿。
- **`node scripts/build-client.mjs`**：输出 `client.js generated regions already up to date`；`git diff --stat client.js` **为空**（本卡只动 host，没有产生 client.js 变化）。

### 3.9 第 9 点：四条铁律

- **最小改动**：只改 2 个 host 文件 + 2 个测试文件；`git diff --stat` = `serial-native-close.js +82`、`serial-transport.js +181`、`serial-session.test.mjs +47`、`serial-transport-close.test.mjs` 新增，与开发自述逐项一致。
- **无范围外改动**：`client.js` / `client-src/**` / `index.js` / 烧录代码**零改动**（diff 里没有，build 零 diff）。**但要说清联动**：闪录前会走 `suspendForFlash()`（`host/serial-session.js:350-375`）→ 同一个 `#releaseTransport()`，所以「超时从假成功改成真失败」也会落到烧录路径上：以前超时会被 `destroy` 假成功、静默进 `flashing`，现在会抛 `session/close-timeout` 并把会话打成 `error`。这是正确方向的必然结果，代码没改烧录路径；生产 `index.js:44` 走 in-process 传输，目前会走这条路，owner 需要知道。
- **契约无变更**：`host/serial-session.js` 不在 diff 里；`session/close` 的 payload 校验未改（`host/rpc.js:600-608`）；没有 `force` 字段、没有新 RPC/流字段；错误码复用既有的 `session/close-timeout`（`host/serial-transport.js:122`）。
- **临时改动与还原**：改动/还原前后逐字节校验，未提交改动的 4 个文件 sha256 与 `git hash-object` 如下（还原后重新计算，与原值一致）：

  | 文件 | sha256 | git blob |
  | --- | --- | --- |
  | `host/serial-transport.js` | `a8ff7e9ef3d2f0fc771f6c6ae6d065433dc1c1473ebf1d8a6f1ab2e288737cc2` | `d770706b5c0e2a903760261f820d0f909968fdad` |
  | `host/serial-native-close.js` | `c0a80b7400911cac9d3146a8fa1f3ea689ae7c4608b3910b6e0d8296ae8777eb` | `27746be4f6edb93f21c3582094091487ec16b4de` |
  | `test/serial-session.test.mjs` | `d1a6e0add498e4c007ad9f1385c494c88d8bcef9ec860b9ff0e6ffe8fc543d6f` | `fdbd71ffe46f2238183f378d74e97ac374fd6852` |
  | `test/serial-transport-close.test.mjs` | `8b4c8ff1f2393a03fd4392adc9e87903463ee0f35af58fcd9f2e8e0b481d552a` | `9dff2f92197ad40fc737aae68a917317bf9fcefc` |

  基线对比用「临时把三个文件换成 `git show HEAD:…` + 暂时移走新用例 → 跑 `npm test` → 从备份还原」完成，还原后 `git status --short` 仍是 `M host/serial-native-close.js`、`M host/serial-transport.js`、`M test/serial-session.test.mjs`、`?? test/serial-transport-close.test.mjs`，`git diff --stat` 仍是 `+274/−36`。评审用的 `.review-*` 临时脚本/日志跑完已删除。

### 3.10 复现命令

```bash
# 本卡新旧用例
node --test --test-isolation=none test/serial-transport-close.test.mjs
node --test --test-isolation=none test/serial-session.test.mjs
# 全量
npm test
# 构建产物无漂移
node scripts/build-client.mjs && git diff --stat client.js
# 我另写的两个探针（已删除，结论见 §3.3 / §3.4）
node --test --test-isolation=none .review-item3-client.mjs   # 面板收尾
node .review-item4-session.mjs                               # 会话层第二次点击
```

---

## 4. 未覆盖项与剩余风险（明确不写成「已通过」）

1. **真机一次没测（最大风险）**：COM18 被 DSH 桌面端占着，按边界我**连只读 open 都没做**。所以「真实 USB CDC 驱动面对 `PurgeComm` 会不会立刻交还句柄」「真实洪水下 CloseHandle 卡多久」仍是**推断**，本轮所有数字都来自假驱动。待端口空闲时按定位报告 §7 的只读脚本补一次。
2. **超时后的 abort 依赖一个未防护的前提**：`#abortPendingIo` 在超时触发后对**捕获下来的句柄号**调 `PurgeComm/CancelIoEx`，前提是 binding 自己的 `CloseHandle` 还没返回、句柄仍然有效。若出现「CloseHandle 已完成但 close 回调丢了」的情形，这两个调用作用在可能已被复用的句柄号上，理论上会误伤别的句柄。概率极低，但没有防护，值得记一条。
3. **迟到释放只认 close 回调，不认 `'close'` 事件**（建议 2），且面板不会自动恢复。
4. **最坏总耗时上限变长了**：Purge 上限（`min(closeTimeoutMs, 300)`）+ close 兜底（1800）≈ 最坏 2100 ms（改动前 1800 ms）。只有「连 PurgeComm 都不回」才会走到；正常 PurgeComm 是微秒级（实测空闲 close 0.16 ms、无 flush 降级 0.7 ms）。
5. **面板文案与错误码**（建议 1）在本卡范围内**无法修**（需要动 `client-src`），只记录了。
6. **POSIX 分支零用例**（§3.5），只做了源码比对。
7. **`ChildProcessSerialTransport.#waitForExit` 那个既有 bug**（定位报告 §5）本卡没碰，我也没有复核它；生产走 in-process 传输，暂不发作。
8. **DSH 桌面端 `connection.fetch` 传输层**对 `session/close` 有没有排队/超时不在本仓库，未查（与定位报告 §7.3 同）。

---

## 定点确认

- **补强对象**：`deliverables/U-serial-close-rx-abort-补强报告.md`（对应本报告建议 1、建议 3、§4.4 的耗时上限）
- **当前工作区**：`git status` 7 个 `M` + 1 个 `??`，`git diff --stat` = 385 增 / 39 删，与补强报告 §6 逐行一致
- **本轮边界**：没改产品代码、没碰 COM18、没关/重启桌面端；实验全是假驱动；临时脚本跑完已删（§定点-5 给了还原后的哈希）

### 定点结论一览

| # | 待核 | 结论 | 一句话 |
| --- | --- | --- | --- |
| 1 | close-timeout 文案是否到得了用户眼前 | **闭环（标题仍缺，如实保留）** | RPC 层确实把这条 code 的 message 换成了可执行中文，实测面板能读到；但面板标题仍是通用「连接错误／无法打开会话。」，因为 `client-src/lib/error-copy.js` 本卡不许动 |
| 2 | `open()` 抛的错被改写后是否仍可诊断 | **部分闭环** | 同实例复用场景：中文 message 可读、code 落到 `port/open-failed`（合理），但 `details.cause` 被 RPC 投影丢光，机器/日志分不出「句柄未交还」与「端口真打不开」；生产 factory 路径下这个新错误根本不会出现 |
| 3 | 共享 deadline 的算术 | **闭环** | 300 + 1800 = 2100 成立，没有别的路径抬回 2400；N3 绿可接受（它能逃逸的唯一情形恰好不改变上限） |
| 4 | 变异与回归 | **闭环** | 9 组变异逐条复现开发自述的红集；`npm test` 764/761/3 与直接基线同名同数；`build-client` 零 diff |
| 5 | 那次还原事故的影响 | **闭环（但无法逐字节对账）** | 当前两文件没有叠加变异残留（结构扫描 + 9 组变异 + 全量绿三重证据）；开发没发布 canonical 哈希，所以「哈希一致」这句只能由我给出现值、由下轮对账 |

### 定点-1：文案（闭环，标题仍缺一句）

**只对 `session/close-timeout` 生效，其它 code 不被污染** —— 实测（`.review2-copy.mjs`，直接调用生产函数）：

```
session/close-timeout -> 串口关闭超时：驱动仍握有串口句柄，这次断开没有真正完成。请稍后再试一次；仍然失败请重新插拔设备或重启宿主。
session/close-failed -> port held by another process          ← 原文
device/offline        -> 设备的 USB 连接断开                   ← 原文
port/busy             -> Opening COM3: Access denied          ← 原文
port/open-failed      -> Opening COM3: Access denied          ← 原文
undefined code        -> plain error text                     ← 原文
string input          -> boom                                 ← 原文
```

- 白名单只有一条（`host/operation-result.js:51-53`），`operationErrorMessage` 命中才替换、否则原样走 `errorMessage(error)`（`:56-60`）。
- **调用点唯一**：全仓 `operationErrorMessage` 只出现 3 处 —— 定义、`host/rpc.js:3` 的 import、`host/rpc.js:958` 的 `session/close` catch；没有第二个端点顺手改文案。RPC 的 `session/open` catch（`host/rpc.js:776`）仍然用 `errorMessage`，没有被波及。
- code 未变（`serviceErrorCode` 照常透传 `session/`），没有新字段、没有给 state 帧加 `code`、`host/serial-session.js` 不在 diff 里。

**用户现在看到的是哪一句（实测渲染真实 `client.js` 构建产物，`session/close` 返回 `session/close-timeout` + 新文案）**：

```
连接错误 无法打开会话。 session/close-timeout · 串口关闭超时：驱动仍握有串口句柄，这次断开没有真正完成。请稍后再试一次；仍然失败请重新插拔设备或重启宿主。  [重试]
```

- ✅ 已到眼前：`session/close-timeout · ` 后面那整句中文文案（含「发生了什么」+「怎么办」）。
- ❌ 还差一句：**标题与正文仍是通用的「连接错误／无法打开会话。」**（`client-src/lib/error-copy.js:42-46` 的 `DEFAULT_CONNECTION_ERROR`），因为这张卡不许动客户端。用户先读到一个不准确的标题，再读一行准确的原因 —— 信息在，但主次是反的。
- 结论照开发自述保持一致：**面板标题仍是通用的，需要下一张卡给 `error-copy.js` 加一条 `session/close-timeout`（title/body/action）**，届时这行 message 会被替换或被并列显示。

**两条开发没写的边界（不影响本卡结论，记录以免以后误判）**：

1. `session/close-timeout` 有**两个生产者**：`host/serial-transport.js:122`（`SerialPortTransport`，本意）和 `host/serial-transport.js:703`（`ChildProcessSerialTransport` 的「Serial worker did not exit after close/force-kill」）。后者也会被换成「驱动仍握有串口句柄…请重新插拔设备」，但它真实原因是「子进程没退出」。生产 `index.js:44` 走 in-process，暂不发作；一旦回退子进程当兜底，这句文案会指错处置动作。
2. agent / CLI 面（`host/session-tool.js:394`、`host/serial-cli-bridge.js` 的 close 分支）仍然拿宿主英文原文 —— 对 agent 反而更有诊断价值，不算缺陷，但与面板不一致，写在这里以免被当成漏改。

### 定点-2：`open()` 的错被改写后还认不认得出来（部分闭环）

**code 映射是对的**：`host/serial-session.js:4` 的 `OPEN_FAILED = 'port/open-failed'`；`mapOpenErrorCode`（`:83-93`）对非 `port/` 前缀的 code 走 `OPEN_ERROR_PATTERNS`（`:50-55`：access denied / busy / 被占用 / driver / 驱动 / not found / unsupported），新文案刻意不含这些词，所以落到 `port/open-failed` —— 与开发自述一致。`port/open-failed` 在 `error-copy.js:12` 有专属标题「无法打开会话」，标题与事实相符。

**实测（`.review2-open.mjs`，真实 `SerialPortTransport` + 永不回调的假驱动）**：

```
[same instance] reopen error.code: port/open-failed
[same instance] reopen error.message: 串口还没有从上一次关闭中释放出来，暂时不能重新打开：请稍后再试一次；仍然失败请重新插拔设备或重启宿主。
[same instance] reopen error.details: {"cause":"SerialPortClosePendingError"}
[same instance] new ports opened: 0
[same instance] rpc projection: {"ok":false,"error":{"code":"port/open-failed","message":"串口还没有…重启宿主。"}}
[same instance] rpc error.details present: false          ← details 在 RPC 边界被丢掉
```

- **人能分辨**：中文 message 明确说了「上一次关闭还没释放」，还给了处置动作。✅
- **机器/日志分辨不了**：`cause: 'SerialPortClosePendingError'` 只活在会话层 `SerialSessionError.details`，`host/rpc.js:776` 的 `failure(code, message)` 没有传 details，**投影后 `details` 不存在**（实测 `present: false`），code 又是通用的 `port/open-failed` —— 与「驱动坏了 / 端口真的打不开」共用同一 code，日志里无法用 code 区分。
- **更要紧的一条：生产路径根本走不到这个新分支**。`host/serial-service.js:94` + `index.js:44` 是 `transportFactory`，每次会话新建一个 `SerialPortTransport`（`#port === null`），所以 `open()` 的新守卫不触发；实测 factory 形态：

  ```
  [factory] reopen error.code: port/busy
  [factory] reopen error.message: Opening COM89: Access denied
  [factory] new ports opened: 1
  [factory] registry holder still the old port: true
  ```

  即生产上用户看到的是「端口被占用 · Opening COMxx: Access denied」，而且**旧 transport 仍被弃置**（`#openStrict` 的 `this.#transport = transport` 覆盖了它）。补强报告 §2「经会话层后 RPC/面板看到的是 `port/open-failed`」在**同实例复用**时成立，在生产 factory 路径不成立 —— 这条差异开发没写。

**要补什么（按成本从低到高）**：

1. `host/rpc.js:776` 把 `details` 透出（`failure(code, msg, { details: error.details })`），日志/agent 就能按 `cause: SerialPortClosePendingError` 分辨；或者至少在会话层 `console`/宿主日志里记一条带 `cause` 的警告。**这是最小补法，不动契约字段（`details` 本来就在 `failure` 的既有选项里）。**
2. 想让生产也可辨：`service.open()` 在打开前先查 `session/list` 里同路径是否处于「句柄未交还」的 error 态，命中就直接报同一句中文文案，而不是让 OS 抛 `Access denied`。这属于新逻辑，本卡不做。
3. 若要机器可判又不改契约，可让 message 带上 `[serial-handle-held]` 之类的前缀（纯文本，不加字段）。

**判断**：不会误导到「用户完全不知道为什么」，但**可诊断性只到人类可读层**；对「日志/agent 排查」这一层，现状与「端口真的打不开」不可分。这一条我记 **部分闭环**。

### 定点-3：共享 deadline 的算术（闭环）

`host/serial-transport.js:400-415`：

```
const deadline = Date.now() + Math.min(this.closeTimeoutMs, PURGE_TIMEOUT_MS);   // ≤ 300
flush:    raceTimeout(..., Math.max(0, deadline - Date.now()), false)            // 共用
fallback: raceTimeout(..., Math.max(0, deadline - Date.now()), false)            // 共用
#closePort 的 close 定时器：this.closeTimeoutMs                                 // 1800
```

- **2100 = 300 + 1800 成立**：丢弃阶段整段被一个 deadline 卡住（不是两次各 300），close 计时器在丢弃之后才起。
- **没有别的路径抬回 2400**：`#abortPendingIo`（`:441-450`）是 fire-and-forget，不 await；超时点立刻 `finish(closeTimeoutError())`；`close()` 的第二次调用走 `#closeRun` 去重，0 ms 返回；`onHandleReleased` 只放引用不计时。`session.close()` 在 transport 之前只有同步的 `#flush()`/`#stopStats()`（毫秒级）。
- 唯一另一处会跑满 `closeTimeoutMs` 的是 **open 失败后的清理**（`open()` 的 catch 里 `#closePort`，`:269-272`），最坏也是 2100 ms，但它属于「打开失败」这条路径，不是断开路径 —— 开发没写，记一句免得以后被当成 2400 的复发。
- **N3 保持绿是否可接受**：可接受。能让上限翻倍的只有「兜底再拿一份独立预算」（N3b，实测 1 红、614 ms vs 断言 550 ms）；N3 那种「只给 flush 一个独立窗口」在 `closeTimeoutMs ≥ 300`（含生产默认 1800）时窗口大小等于 deadline 本身，**上限仍是 2100**，所以它逃逸不掉真正的约束。若有人把 flush 窗口写到比 300 更大，预算用例（`closeTimeoutMs=200`，flush 挂住）会立刻超过 550 ms 而变红 —— 现有断言已覆盖，**不需要再补用例**。

### 定点-4：变异与回归（闭环）

我重跑的是「运输/会话/RPC/结果」四个文件（87 条），每组变异后从 `.review2-save` 逐字节还原：

| 组 | 结果 | 变红的用例 |
| --- | --- | --- |
| N1 `open()` 恢复静默 no-op | 2 红 | `句柄未交还时 open() 显式失败`、`reopening after a close timeout…` |
| N2 删掉文案映射 | 2 红 | `operationErrorMessage…`、`session/close … actionable copy` |
| N3 只给 flush 独立预算 | **87/87 绿** | —（与开发自述一致） |
| N3b 兜底也独立预算 | 1 红 | 预算用例，实测 **614 ms** > 550（开发自述 609 ms，同一量级） |
| M1 去掉 close 前丢弃 | 4 红 | 洪水、重开、无 flush 降级、空闲 |
| M2 超时改回 `destroy()` 假成功 | 6 红 | 含新增的 open/session 两条（与开发自述 6 条一致） |
| M3 close 开头就置空 `#port` | 5 红 | 同上族 |
| M4 去掉 close 去重 | 1 红 | 永不返回 |
| M5 去掉无 flush 时的降级 | 1 红 | 无 flush 降级 |

- **`npm test`：764 / 761 / 3**，失败 3 条与直接基线 `cb2e371`（752 / 749 / 3）**同名同数**：`architecture: the documented L0 list matches the real core`、`locale metadata is complete …`、`docs/DETAIL.md exists …`（本 worktree 缺 `docs/*.md` 的既有环境失败）。
- 761 − 3 全绿；新增 5 条（759 → 764）都跑在真实代码路径上，不是空断言。
- **`node scripts/build-client.mjs`**：输出 `client.js generated regions already up to date`，`git status --short client.js` 与 `git diff --stat client.js` 皆空。

### 定点-5：还原事故的影响（闭环，但无法逐字节对账）

开发自述「变异脚本 `Copy-Item` 少传 `-Destination`，两条 host 文件短时间被叠加变异，出现过假红，已用 canonical 副本逐字节还原」。我能确认与不能确认的分开写：

**能确认的（当前两文件没有叠加残留）**

1. **结构扫描**（`host/serial-transport.js`，32843 字节）：`port.destroy` 出现 **0** 次（旧的假释放没有残留）；`#discardReceive` 2 次（定义 + 调用）、`#closePort` 3 次（定义 + 两处调用）、`SerialPortClosePendingError` 1 次、`deadline` 3 次（声明 + 两处使用）、`finish(closeTimeoutError` 1 次；类内私有声明**没有重复的方法**（只有 `#dataListeners`/`#errorListeners`/`#closeListeners` 各 2 次，那是文件里两个类各一份，正常）。
2. **行为证据**：9 组变异各自复现出开发自述的红集；叠加残留会让至少一组数字对不上（例如多红/少红）。全量 764/761/3 也说明产品代码是完整的一份。
3. **字节证据**：两个文件都是 UTF-8 无 BOM、`CR=0`（LF），与 `.gitattributes` 一致；当前值：

   | 文件 | sha256 | git blob（`git hash-object`） |
   | --- | --- | --- |
   | `host/serial-transport.js` | `2770e900537dc513253c83dea8fe3c3dc5cc9743fbeb0cc74cd7ce815d4b034a` | `dd0a948031f67b2a2df307f7f1e4d6bed5621dd7` |
   | `host/operation-result.js` | `b49ea2df67a0ff34e7327849279db25b3a301a0bb32877eb0d76101c5c5caaff` | `a577550a047495f026b946a29fcc9b981586e10c` |

   （本轮我自己的 9 组变异从这里备份/还原，逐步核对哈希一致，没有被我这个评审过程污染。）

**不能确认的**

- **开发没有发布 canonical 哈希**：补强报告与自测记录里都没有 sha256 / blob（我 grep 过 `sha256`、`hash-object`、40/64 位十六进制，零命中）。所以「还原后哈希一致」这句**无法逐字节对账**，只能由我给出现值供下一轮比对。建议以后把 canonical 副本的 sha256 写进补强报告，这类事故才可外部验证。

**最终结论没有被那次假红带偏** —— 三条理由：① 我重跑的 9 组数字与补强报告 §4 逐条吻合（含 M2 的 6 红、M3 的 5 红这种被事故影响过的组合）；② 新增的 5 条用例都是真断言（见 §定点-4 的红集）；③ 全量 764/761/3 与基线同名同数。若结论建立在叠加变异的假红上，这三项不可能同时对上。

### 定点确认的结论

- **本卡补强的三件事（文案、`open()` 显式失败、预算上限）都真实落地，各有用例钉住，方向正确**；建议 1 与建议 3 从「未处理」变为「已处理但有残留」，建议 5（§4.4 耗时上限）从「估算」变为「有边界用例」。
- **仍未闭环的两处（都不阻断，留给下一张卡）**：
  1. 面板标题/正文仍是通用的「连接错误／无法打开会话。」（`client-src/lib/error-copy.js`，本卡不许动）；
  2. 可诊断性只到中文 message：`details.cause` 在 `host/rpc.js:776` 被丢掉，code 是通用的 `port/open-failed`；生产 factory 路径下这个新错误根本不会出现（旧 transport 还会被弃置）。
- **综合结论：通过（闭环 4 / 部分闭环 1）**，不新增阻断项。
