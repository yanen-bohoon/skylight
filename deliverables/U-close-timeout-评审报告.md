# U-close-timeout 文案与原因 · 评审（验收）报告

- 工作区：`C:\Users\Administrator\orca\workspaces\dsh-io-workbench\log-persist`（HEAD `9e9db7c`，分支未动；本次只核不改，源码 SHA 已复原）
- 报告与证据：`deliverables/U-close-timeout-评审报告.md`、`deliverables/evidence/U-close-timeout/review/`
- 被测改动：`git status` 的 10 个修改文件 + 1 个新增用例（`test/close-timeout-copy.test.mjs`）
- 环境：Node v24.15.0 / Windows / 会话私有 TEMP；真实 `logs` 目录评审前后 `Test-Path` 均为 False

## 结论先行

**不能收卡。** 文案本身（两套中英字典、host `OPERATION_ERROR_COPY`、面板映射、CLI/agent 出口）逐字一致且程序化核对通过；`details.cause` 三种取值、日志两行、只加不改、C 段全仓映射点、E 段注释与建实例策略、F 段守门与回归也都闭环。**但本卡主诉的那一屏在真实关闭超时路径上根本没有渲染出来**：面板真实渲染的是通用「断开失败，已恢复刷新」，`error-copy` 里新增的「串口关闭超时 / 子进程仍占用串口」标题与正文成了不可达代码；并且英文界面在真实路径里会露出中文正文。开发自报的面板渲染文本来自一个 Host 从不发出的 state 帧（带 `code`），这是本卡最要紧的反例。

---

## A. 文案四处一致（本卡主诉）

### A1 四处逐字比较 + 实跑面板渲染 —— **未闭环**

**程序化逐字比较（`out-probe3.txt`）**，不是肉眼：

```
session/close-timeout
  hostMessage = 驱动仍握有串口句柄，这次断开没有真正完成。请稍后再试一次；仍然失败请重新插拔设备或重启宿主。
  zhTitle=串口关闭超时  zhBody=同上  enTitle=Serial port close timed out  enBody=The driver still holds the serial handle, …
  bodyEqualsHost=true  notDefault=true  action=retry
session/worker-close-timeout
  hostMessage = 负责读写串口的子进程没有退出，串口句柄还没交还，这次断开没有真正完成。请稍后再试一次；仍然失败请重启宿主。
  zhTitle=子进程仍占用串口  enTitle=The serial worker still holds the port
  bodyEqualsHost=true  notDefault=true  action=retry
```

四处（`client-src/lib/i18n.js` zh、`en`、`client-src/lib/error-copy.js`、`host/operation-result.js`）在**有 code 的错误横幅**里确实逐字同一句。

**但实跑真实关闭超时（真 `SerialPortTransport` 挂死 → 真 `SerialSession` → 真 `SerialLogService` → 真 RPC → 真 `client.js` 模型/面板，`out-probe-e2e.txt`、`out-probe2.txt`、`out-probe7-worker.txt`）渲染出来的是：**

```
host 真实状态帧（驱动挂死）：
  {"type":"state","state":"error","message":"Serial port close timed out; the operating system still holds the handle"}
host 真实状态帧（子进程没退出）：
  {"type":"state","state":"error","message":"Serial worker did not exit after close/force-kill; COM handle is still held"}

面板 zh（真实路径）dsl-pane-error=[]（空） retryButtons=0
  dsl-presence-close-failed = 断开失败，已恢复刷新 关闭请求没有完成，日志已恢复接收；冻结期间到达的行由新快照补回，
  任何丢失数字都只认宿主自己的账。 session/close-timeout · 驱动仍握有串口句柄，这次断开没有真正完成。…
面板 en（真实路径）
  Disconnect failed; refresh resumed The close request did not complete and the log is receiving again; …
  session/close-timeout · 驱动仍握有串口句柄，这次断开没有真正完成。…
```

**根因（代码可指认）**：

1. `host/serial-session.js:902` 关闭失败走 `this.#setState('error', normalized.message)` —— **不带 `code`**。全仓只有 `session/write-timeout`（:703）和 `device/*`（:860/:872/:943/:948/:1561/:1657）的 state 帧带 code，`session/close-timeout` 永远不会带。
2. 客户端 `client-src/model/serial-log-model.js:1392-1400`：`state==='error'` 且帧里没有 `code` → 记成 `serialLog/stream-error`。
3. 同一失败还会走 `#resumeAfterCloseFailure`（:2351-2367）：socket 还在时 `record.error = null`，所以错误横幅（`.dsl-pane-error`，`terminal-view.js:398`）不会出现；只剩 `.dsl-presence-close-failed`（`terminal-view.js:512-541`），而它按 `recovery` 选文案，**不按 code**。

于是 `CONNECTION_ERROR_INFO['session/close-timeout']` / `['session/worker-close-timeout']` 这两条新增的 title/body 在真实路径上不可达；只有「会话有 error 且带 code」时才渲染（`out-probe3.txt` 的合成路径：

```
zh: 串口关闭超时 驱动仍握有串口句柄，… session/close-timeout · host raw message 重试
en: Serial port close timed out The driver still holds the serial handle, … session/close-timeout · host raw message Retry
```

）。开发报告第 5 节的面板文本正是这条合成路径产出的。

**反例一句话**：把驱动挂死这件事真跑一遍，面板上没有「串口关闭超时」这个标题，只有通用「断开失败，已恢复刷新」+ 一行 `session/close-timeout · 驱动仍握有…`。

### A2 zh 与 en 各渲染一次 —— **字典闭环，真实渲染未闭环**

- 字典层（程序化）：en 四个键无 CJK（`enDriverTitleChinese/enDriverBodyChinese/enWorkerTitleChinese/enWorkerBodyChinese` 全 false），zh 正文无英文句子（false）。
- 面板层：`out-probe3.txt` 的合成横幅 en 渲染干净；但**真实路径 en 面板里就有一整句中文**（上面 A1 的 en 文本），因为它把 host 的 `message`（只有中文 curated copy）原样拼进 `code · message`。这违反「en 不许出现中文残留」。
- 该中文不是 i18n 字典的，是 `host/operation-result.js` 的 `OPERATION_ERROR_COPY`（只有中文）经 RPC 送到面板；面板在 en 下没有做「只取 code、不拼中文 message」的处理。

### A3 两种原因可分辨 —— **闭环**

`out-probe3.txt` 的 `CROSS` 全 true：`driverVsWorkerTitleZh=true`、`driverVsWorkerBodyZh=true`、`driverVsWorkerBodyEn=true`、`workerBodyHasWorkerWord=true`、`workerBodyHasDriverWord=false`；两者都不等于 `DEFAULT_CONNECTION_ERROR`（`notDefault=true`）。中英四键齐全（`zh/en[title]`、`zh/en[body]` 均为 string）。真实路径里两种原因在 `code · message` 行也能一眼分开（`子进程` vs `驱动`）。

### A4 `retry` 按钮真能重试 —— **半闭环（按钮语义真，真实路径没有按钮）**

- 语义：`CONNECTION_ERROR_INFO` 两个 code 都是 `action: 'retry'`；横幅按钮 `data-dsl-action="retry"` 的 onClick 是 `logModel.retrySession(session.id)`（`terminal-view.js:403-410`）。真点一次（`out-probe3.txt`）：`closeRpcCalls added=1` —— 重新发了一次 `session/close`，然后照实落到 `closeFailure`，不是空动作。
- 缺口：**真实关闭超时路径 `retryButtons=0`**（`out-probe-e2e.txt` / `out-probe2.txt` / `out-probe7-worker.txt` 三处一致），`dsl-presence-close-failed` 节点里没有任何按钮。用户只能用面板主「断开」按钮（= 再关一次），卡片要求的「处置建议 retry 按钮」在真实路径不存在。

---

## B. `details.cause` 与「只加不改」

### B1 三种 cause 的 RPC 原文 —— **闭环**

真实链路（真 transport → 真 session → 真 service → 真 handler）：

```
驱动仍握句柄（SerialPortTransport.close 挂死 40ms）
{"ok":false,"error":{"code":"session/close-timeout","message":"驱动仍握有串口句柄，这次断开没有真正完成。请稍后再试一次；仍然失败请重新插拔设备或重启宿主。","details":{"cause":"SessionClosePending"}}}

读端子进程没退出（ChildProcessSerialTransport 卡住 + forceKill 无效）
{"ok":false,"error":{"code":"session/worker-close-timeout","message":"负责读写串口的子进程没有退出，串口句柄还没交还，这次断开没有真正完成。请稍后再试一次；仍然失败请重启宿主。","details":{"cause":"SerialWorkerUnreleased"}}}

端口打不开（真 transport，驱动回 Access denied/EBUSY）
{"ok":false,"error":{"code":"port/busy","message":"Access denied","details":{"cause":"PortOpenFailed"}}}
```

传输层原文：`TRANSPORT_OPEN_ERROR {"code":"EBUSY","name":"Error","details":{"cause":"PortOpenFailed"},"message":"Access denied"}`；会话层 `SESSION_OPEN_ERROR {"code":"port/busy","details":{"cause":"PortOpenFailed"}}`。三种 cause 取值与自报一致。

### B2 向后兼容（不读 `details` 的既有调用方）—— **闭环，但自报口径需订正**

方法：`git archive 9e9db7c` 导出到仓库外 TEMP，同一 fake service、同一 payload 跑旧 `host/rpc.js` 与新 `host/rpc.js`，比整份 JSON 与「只读 code/message 的调用方视图」（`out-probe4-compat.txt`）：

```
total 8 | identicalJson 4 | callerIdentical 6 | changed [closeTimeoutNoDetails, closeTimeoutWithDetails]

closePlainNoCode        old=new = {"ok":false,"error":{"code":"session/close-failed","message":"close exploded"}}
closeSessionFailed      old=new = 同上
openPlain               old=new = {"ok":false,"error":{"code":"session/open-failed","message":"Opening COM19: Access denied"}}
openPortBusy            old=new = {"ok":false,"error":{"code":"port/busy","message":"Access denied"}}
openWithDetails         old={"code":"port/open-failed","message":"Access denied"}
                        new= 同上 + "details":{"cause":"PortOpenFailed"}   ← 纯新增
closeTimeoutNoDetails   old message = 串口关闭超时：驱动仍握有串口句柄，…
                        new message = 驱动仍握有串口句柄，…                 ← message 变了
closeTimeoutWithDetails 同上 + details{"cause":"SessionClosePending"}
```

结论：对**非** `session/close-timeout` 的 code，整份 JSON 逐字不变；对 `session/close-timeout`，`code` 不变、`message` **少了「串口关闭超时：」前缀**（相对 9e9db7c）。这是本卡有意的文案改动（标题已单独给），但开发报告「既有调用方结果逐字不变」的说法在这一条上不成立，**口径须订正**。

附带发现：`closeWithCauseObject`（`throw Object.assign(new Error('close exploded'), {cause: new Error('inner')})`）新增了 `"details":{"cause":"Error"}`，日志也写成 `cause=Error` —— 只加字段、不改 code/message，但对读日志的人是无信息噪声（`host/serial-session.js` 的 `causeOf` 会刻意跳过 `Error` 这个名字，`host/operation-result.js` 的 `errorDetails` 没有）。

### B3 两种原因的真实日志行 —— **闭环**

```
[serial-log] session/close failed: code=session/close-timeout cause=SessionClosePending
[serial-log] session/close failed: code=session/worker-close-timeout cause=SerialWorkerUnreleased
[serial-log] session/open failed: code=port/busy cause=PortOpenFailed
```

两行一眼可分。丢 cause 只留 name 的路径：`serial-session.js` 的 `normalizeError`（:95-101）与 `normalizeOpenError`（:114）已改成 `causeOf()`（优先 `details.cause`，`Error` 这个空名字宁可不写），实测 close/open 两条链都不再落到 name。**仍在用 name 的只剩写路径** `host/serial-session.js:705-707`（`session/write-*`），它不在本卡两条日志线上，属既有行为。

---

## C. 新增 `session/worker-close-timeout` 不许打穿其他映射

搜法：全仓 `worker-close-timeout` / `close-timeout`、`switch (code)`、`.code ===`、`code.startsWith`、`endsWith('-timeout')`、`[code]` 查表、`errorCode|metrics|telemetry`、`exitCode|process.exit`、`session/…':` 形态的字典字面量（含 `client.js` 产物与 `locale/*.json`）。逐处结论：

| # | 位置 | 类型 | 新 code 的落点 | 结论 |
| --- | --- | --- | --- | --- |
| 1 | `host/operation-result.js:50-53` `OPERATION_ERROR_COPY` | 错误映射表 | 两个 code 都已登记，命中中文正文 | 不落兜底 ✔ |
| 2 | `host/operation-result.js:112-116` `serviceErrorCode` 前缀 `session/` | code 允许表 | `session/` 前缀 → 原样透传 | 保留 ✔（RPC 实测 code 未变） |
| 3 | `host/serial-session.js:95-101` `normalizeError` | code 分支 | `startsWith('session/')` → 保留 | 保留 ✔（实测 `SESSION_ERROR code=session/worker-close-timeout`） |
| 4 | `host/serial-session.js:103-114` `normalizeOpenError`/`mapOpenErrorCode` | code 分支 | 只在 open 用；close 的 worker code 不经过；即便经过 `session/` 也原样 | 不影响 ✔ |
| 5 | `host/serial-transport.js:20-25` `toTransportError` | code 拷贝 | `value.code = error.code` 原样 | 保留 ✔ |
| 6 | `host/rpc.js:891-911 / 1075-1096` open/close | code 透传 | `serviceErrorCode` + `errorDetails` | 透传 ✔ |
| 7 | `host/rpc.js:924 / 948 / 975 / 1021`（`ssh/` 或 `session/` 允许表） | code 分支 | 只用于 SSH 终端端点；且允许 `session/` | 不落兜底 ✔ |
| 8 | `host/serial-cli-bridge.js:481-489` 出口 | 文案/细节 | `operationErrorMessage` + `errorDetails`，无 code 表 | ✔ |
| 9 | `host/session-tool.js:249-252 / 398-400` 出口 | 文案/细节 | 同上 | ✔ |
| 10 | `host/ssh-tool.js:816` `code.endsWith('-timeout') → result.timeout=true` | 按 code 形状分支 | 只在 SSH 的 `operationFailure` 里；串口 close 不经过 | 今日不影响 ✔；**备注**：新 code 也以 `-timeout` 结尾，将来若把串口结果喂进这个函数会被标成 `timeout:true` |
| 11 | `host/terminal-input-arbiter.js:36` `retryable = code==='terminal/busy'` | 重试判定 | 终端输入专用 | 不影响 ✔ |
| 12 | `host/flash-tool.js:189/296/569/688/743-747` | code 分支 | 只认 `device/`、`flash/` | 不影响 ✔ |
| 13 | `host/agent-tool.js:412` `frame.code==='device/timeout'` | 分支 | 只认 device/timeout | 不影响 ✔ |
| 14 | `host/serial-session.js:694` `code==='session/write-timeout'` | 分支 | 写路径 | 不影响 ✔ |
| 15 | `host/serial-session.js` `#lastErrorCode`（:841/859/942/947/973/1313/1393/1426/1538/1559） | 状态机 | 只记 `DEVICE_*` / open 失败码；close 不写 | 不影响 ✔ |
| 16 | `scripts/serial-cli.mjs`（每个动作 `body.ok === true ? 0 : 1`） | CLI 退出码 | **没有按 code 的表**；新 code → 1（与所有失败同一档） | 实测 exit=1，不会落错档 ✔ |
| 17 | `client-src/lib/error-copy.js:20-21` `CONNECTION_ERROR_INFO` | 面板分类 | 两个 code 都已登记 | 不落 `DEFAULT_CONNECTION_ERROR` ✔ |
| 18 | `client-src/ui/log-view.js:450-457` `connectionErrorInfo` | 查找+兜底 | 命中表项 | 不落兜底 ✔（实测标题正确） |
| 19 | `client-src/ui/terminal-view.js:398`（错误横幅）/`:512-541`（断开失败条） | 面板渲染 | 前者按 code、后者按 `recovery` | 不落兜底 ✔，但后者不显示新文案（见 A1） |
| 20 | `client-src/ui/cards.js:62/319/588`、`client-src/ui/panel.js:253` | 面板分类 | 都走 `connectionErrorInfo` | 命中 ✔ |
| 21 | `client-src/lib/errors.js:36-50` `normalizeError`/`errorFromResult` | code 规范化 | 任何非空 code 原样保留 | 保留 ✔（实测 `closeFailure.code=session/worker-close-timeout`） |
| 22 | `client-src/model/serial-log-model.js` 的 code 分支（`device/ambiguous`、`device/offline`、`session/not-found`、`serialLog/ssh-unavailable`、`ssh/auth-failed` 等） | 分支 | 新 code 不命中任何一条 | 不影响 ✔ |
| 23 | 遥测/统计 | — | 全仓没有按 error code 计数/打点的实现（`errorCode|metrics|telemetry` 无命中） | 不存在 ✔ |
| 24 | `host/log-archive.js`（`logs/drain-timeout` 等）、`locale/*.json` | 其他表 | 与串口 close 无关；locale JSON 里没有错误码文案 | 不影响 ✔ |

**C 段结论：闭环。** 24 处逐个确认，没有一处会让 `session/worker-close-timeout` 落进通用兜底或错误分支。唯一「形状风险」是第 10 行 `ssh-tool` 的 `-timeout` 后缀规则（今天不适用），列为备注而非必改。

---

## D. CLI / agent 面 —— **闭环（close 两种），open 失败仍是英文原文（边界）**

真跑 CLI 子进程（`node scripts/serial-cli.mjs close --session serial-log-1`，经 `serial-cli-bridge` 的真实 `/rpc`，`out-probe6-cli.txt`）：

```
CLI driver exit=1 stdout=
{"ok":false,"error":{"code":"session/close-timeout","message":"驱动仍握有串口句柄，这次断开没有真正完成。请稍后再试一次；仍然失败请重新插拔设备或重启宿主。","details":{"cause":"SessionClosePending"}}}
CLI worker exit=1 stdout=
{"ok":false,"error":{"code":"session/worker-close-timeout","message":"负责读写串口的子进程没有退出，串口句柄还没交还，这次断开没有真正完成。请稍后再试一次；仍然失败请重启宿主。","details":{"cause":"SerialWorkerUnreleased"}}}
stderr 均为空
```

真调 agent 工具 `serial_session`（`createSerialSessionTool(...).execute({action:'close'})`）：

```
{"ok":false,"error":{"code":"session/close-timeout","message":"驱动仍握有串口句柄，…","details":{"cause":"SessionClosePending"}}}
{"ok":false,"error":{"code":"session/worker-close-timeout","message":"负责读写串口的子进程没有退出，…","details":{"cause":"SerialWorkerUnreleased"}}}
```

三条都在：中文 message + code + `details.cause`；关闭失败不再只吐英文原文。**边界**：`session/open` 失败仍只给英文原文（`{"code":"port/busy","message":"Access denied","details":{"cause":"PortOpenFailed"}}`）——没有 curated copy，与改前一致；开发报告第 10 节已自述，不算回归，但「D 段全部中文」不成立。

---

## E.「生产不触发」的事实 —— **闭环**

- 注释位置：`host/serial-transport.js:232-237`，就在 `async open()` 的 `if (this.#port !== null)` 守卫**正上方**，6 行中文，写明「只对同一个 transport 实例有意义 / 生产每次 open 都走 transportFactory 新建 / 新实例 `#port` 是 null，这段永远进不来」。
- 说法准确性：`host/serial-session.js:1040-1056` 的 `#createTransport()` 每次调用都新建（`return this.#transportFactory({...})`）；`host/serial-service.js:94-97` 默认 `transportFactory` 是 `new ChildProcessSerialTransport(...)`，`index.js:49` 注入 `new SerialPortTransport(options)`。每次 `session.open()` → `#openStrict()`（:741）→ `#createTransport()` → 新实例，`#port` 为 null。注释与实际一致。
- 建实例策略未被改动：`git diff --stat -- index.js host/serial-service.js` 输出为空；`git diff --numstat` 只有 10 个文件（`client-src/lib/error-copy.js`、`client-src/lib/i18n.js`、`client.js`、`host/operation-result.js`、`host/rpc.js`、`host/serial-cli-bridge.js`、`host/serial-session.js`、`host/serial-transport.js`、`host/session-tool.js`、`test/child-transport.test.mjs`）。

---

## F. 守门与回归

### F1 变异三条（必红 + 还原核 SHA256）

用例集合：`test/close-timeout-copy.test.mjs` + `test/child-transport.test.mjs`（共 23 条）。

| 变异 | 注入 | 结果 | 红在哪 | 还原 SHA256 |
| --- | --- | --- | --- | --- |
| M1 删 `session/close-timeout` 面板映射 | `client-src/lib/error-copy.js` 删那一行 | 23 tests / 17 pass / **6 fail** | 面板标题正文处置、子进程不共句、RPC 两件事、传输层 cause、面板 DOM、CLI 出口 | `CB31BAC984EE3295779F363943E2C67AE5069DB69882AF7F40E0D2F6B86B25EF` = 注入前 ✔ |
| M2 关闭失败再丢 `details` | `host/rpc.js` 关闭 catch 去掉 `{ details }` | 23 / 22 / **1 fail** | `RPC：关闭超时与打不开端口在结果和日志里是两件事` | `B334CF32EE7341209D137893249620EE99B16CF34C8319A59A964679FE97FE2E` = 注入前 ✔ |
| M3 子进程套回主 code | `host/serial-transport.js` worker code 改回 `session/close-timeout` | 23 / 22 / **1 fail** | `ChildProcessSerialTransport: a stuck worker has its own code and never wears the driver copy` | `9D6597CDFE29F4D30BC0F0B1A849FA6ABBA341BACE84080B960F4360D24D4E91` = 注入前 ✔ |

注入后 `git status --porcelain` 只剩本卡原有的 10 改 + 1 新增，无变异残留。

### F2 `npm test`（`node --test --test-isolation=none "test/*.test.mjs"`，与 `npm test` 同一条）

| 口径 | 工作区（本次改动） | 基线 `70933b5`（`git archive` → 仓库外 TEMP） |
| --- | --- | --- |
| 命令 | 同一条、同一顺序 | 同一条、同一顺序（补 `node_modules` junction 后才与工作区可比，见下） |
| tests | **931** | **849** |
| pass | **928** | **843** |
| fail | **3** | **6** |
| 用时 | 96.8 s | 64.7 s |

四类细分：

| 类别 | 数量 | 具体 |
| --- | --- | --- |
| 工作区实质失败（本次改动引起） | **0** | 无 |
| 基线同名（两边都挂） | **3** | `architecture: the documented L0 list…`、`docs/DETAIL.md exists…`、`locale metadata…`：工作区与基线都缺 `docs/`（被 .gitignore），同一原因，非本卡 |
| 无 `.git` 伪影（仅基线） | **3** | `.gitattributes 对产物与源码文本真实生效`、`被跟踪的文本文件在仓库里存的就是 LF`、`每个被跟踪文本文件都被钉住`：`git archive` 目录没有 `.git`，正规 clone 不出现 |
| 时敏抖动 | **0** | 工作区两次全量逐项相同：931 / 928 / 3（96.8 s 与 91.4 s，`workspace-test.log`、`workspace-test-2.log`）；基线两次（无依赖 604/565/39 → 补依赖 849/843/6）差异全部由 `node_modules` 缺失解释，非随机 |

口径说明（与开发自报的差异，必须写清）：开发报的基线 `849/845/4` 只有 4 条红；我实测基线是 **6 条红**（同样 849 条用例）。差在「无 `.git` 伪影」我数到 3 条而不是 1 条——`.gitattributes`/LF 那两条是独立用例，也确实因为副本无 `.git` 而红。总数 849 与自报一致，工作区 931/928/3 与自报一致。另：若基线副本不放 `node_modules`，测试文件大面积 import 失败（604 条、39 红），不可与工作区比，故我用 junction 指向工作区 `node_modules`（只在 TEMP 副本里，未改仓库）。

### F3 `client.js` 连跑两次 `build-client` —— **闭环**

```
before: sha256 5B769DDF0A3F3244C64A94C060A51C2F943ED39075DCE8F9A201AD7DC03DFDF8  size 808968
build#1: client.js generated regions already up to date → 同一 SHA
build#2: client.js generated regions already up to date → 同一 SHA
```

与自报 `5b769ddf…dfdf8` 一致；`test/client-src-drift.test.mjs` 在全量里绿（client.js 与 client-src 同步）。

### F4 回归与前卡内容 —— **闭环**

| 项 | 实测 |
| --- | --- |
| `log-persist` 相关 | `test/log-persist.test.mjs` **33 / 33 pass** |
| 查看器与界面 40 条 | `log-viewer` **24 / 24** + `log-viewer-ui` **16 / 16** = **40 / 40** |
| 视口基准（含 2 万 vs 4 千） | `test/log-render-budget.test.mjs` **26 / 26**；`[viewport-bench] 2 万行滚动 180 帧：median 0.096ms，p95 0.298ms，worst 2.745ms；4000 行 median 0.097ms，p95 0.182ms；中位数比值 1.00`（上限 1.5 倍 + 0.25ms） |
| `source-backpressure` 17 条 | **17 / 17 pass** |
| 冻结契约 | 24 项全 PASS（`out-frozen-contracts.txt`）：`lines.ndjson` 键恰 `t/s/x` 且 `s∈{rx,tx,flash,sys}`、`meta.json` 六键、`logs/read` 字段恰 `{bytes,eof,badLines,nextOffsetBytes}` 且分页逐字节拼回、`logs/prune` 顶层 = 既有 14 项 + `removed`、六个默认值 `3 / 1000 / 2147483648 / true / 3600000 / 5000`、`MAX_LOG_LINES=2000` |

写盘实验只在 `%TEMP%` 与工作区外副本；结束时 `Test-Path` 真实 `logs`（工作区与项目主目录）均 **False**。

---

## 必改 / 建议 / 边界

### 必改

1. **让新增的标题与正文真的出现在关闭超时路径（A1）**。现状：真实关闭超时只渲染 `dsl-presence-close-failed` 的通用文案，`error-copy` 的两条新映射不可达；开发报告的面板证据来自 Host 不会发出的「带 code 的 state error 帧」。可选修法：`client-src/ui/terminal-view.js` 的断开失败节点在 `closeFailure.code` 属于已知 code 时用 `connectionErrorInfo(t, code)` 的 title/body；或让 `host/serial-session.js:902` 的 `#setState('error', …)` 带上 `normalized.code` 并保证客户端不在 `#resumeAfterCloseFailure` 里把它清掉（后者仍有时序风险）。
2. **英文界面不能整句露中文（A2）**。真实 en 面板现在是「英文通用文案 + 中文 `message`」。要么面板在非 zh 语言下不拼 host 的中文 curated message（改为拼本地 en 正文），要么 Host 侧按调用方语言给 message（Host 目前没有语言上下文，前者更现实）。
3. **订正自报口径（B2）**：`session/close-timeout` 的 `message` 相对 `9e9db7c` 变化（去掉「串口关闭超时：」前缀），「既有调用方结果逐字不变」只对其它 code 成立。这是有意的文案改动，写清楚即可，不必回改代码。

### 建议（非阻塞）

- `host/operation-result.js` 的 `errorDetails` 会把 `error.cause` 的 `name` 当 cause，`new Error(msg, {cause})` 这种常见写法会产出 `details:{"cause":"Error"}`、日志 `cause=Error`（无信息）。建议与 `serial-session.js` 的 `causeOf` 对齐，跳过 `Error`。
- `host/rpc.js` 新增 `logger = console` 默认值，任何一次 open/close 失败都会往 Host stdout 写一行 `[serial-log] …`；在全量测试里已经能在输出里看到 `[serial-log] session/close failed: code=session/close-timeout cause=unknown`（来自既有 `host-rpc` 用例）。建议测试里显式注入 logger，或默认静默、由 Host 注入。
- `host/ssh-tool.js:816` 的 `endsWith('-timeout')` 规则与 `session/worker-close-timeout` 形状相冲（今天串口结果不经过它）。若将来复用，会误标 `timeout: true`。

### 已知边界（可接受，但要在卡上写清）

- `session/open` 失败仍是英文原文（`port/busy` 等没有 curated copy），D 段的「不会只吐英文原文」只覆盖 close 的两种原因。
- 面板 `<code>` 行与正文重复一遍（开发报告已说明理由）。

## 证据清单（`deliverables/evidence/U-close-timeout/review/`）

`out-probe-e2e.txt`（真链路面板/帧/RPC）、`out-probe2.txt`（worker 真路径 + 顺序变体 + 重试点）、`out-probe3.txt`（四处逐字比较、zh/en 面板、重试真点）、`out-probe4-compat.txt`（旧/新 rpc 8 场景对照）、`out-probe5-open.txt`（真 open 失败）、`out-probe6-cli.txt`（真 CLI 子进程 + agent 工具）、`out-probe7-worker.txt`（worker 全链面板）、`out-frozen-contracts.txt`（冻结契约 24 项）、`workspace-test.log` / `workspace-test-2.log` / `baseline-test.log`（无依赖）/ `baseline-test-nm.log`（有依赖）、`regression.log` / `r-*.log`（各回归集）、`r-budget.log`（视口基准）、`mutation-m1/m2/m3.log`。
