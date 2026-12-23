# U 断开修复遗留：close-timeout 文案 / 原因详情 / 生产守卫注释 · 开发报告（第二轮：评审必改 1-3）

- 工作区：`C:\Users\Administrator\orca\workspaces\dsh-io-workbench\log-persist`（HEAD `9e9db7c`，本轮补在上一轮改动之上）
- 本报告取代同名旧稿：旧稿「message 与 body 同句、既有调用方逐字不变」的说法**不成立**，已订正（见 §7）。
- 冻结契约（`lines.ndjson`/`meta.json`、`logs/read`、`logs/prune`、六个日志默认值）与 `transportFactory` 建实例策略一律未动。

## 0. 一句话结论

第一轮补的标题/正文**在真实路径上确实不可达**：面板的「断开失败」节点按 `recovery` 选文案，从不看 code。本轮把这个节点改成**按 code 取标题/正文/动作**，并在节点里给出**真重试按钮**；Host 关闭失败的状态帧也补上 `code`。英文界面不再贴 Host 的中文 `message`。`session/close-timeout` 的 `message` 恢复前缀，与 `9e9db7c` 逐字相同。

## 1. 必改 1：真实断开失败路径按 code 取文案

**code 从哪来（选「既有字段推导」，并修 Host 帧）**

- 面板渲染的「断开失败」用的是 `closeFailure`，它由这次 `session/close` 的 RPC 结果带出（`code` 本来就在），模型原样存着；节点此前只读 `recovery`，所以永远走不到 code。现在节点读 `session.closeFailure.code`。
- **没有新开协议字段**：`closeFailure` 里的 `code` 是 9e9db7c 就有的（`errorFromResult` 一直保留）。新增只在 Host 侧 `host/serial-session.js:903`——关闭失败的状态帧原来只有 `message`，机器与面板都拿不到原因；现在帧带 `code`（`#setState('error', normalized.message, normalized.code)`）。理由：面板可能先收到帧、后收到 RPC 结果，只有帧也说得出原因，两条来源才不会互相覆盖。
- 文案表里**没有**的 code（客户端兜底超时、旧 Host、未知原因）才回退到 `recovery` 那句；已知 code 一律按 code。

**落点**：`client-src/ui/terminal-view.js:512-570`（`CONNECTION_ERROR_INFO[code]` → `errorInfo.title/body`）、`:553`（重试按钮）、`data-dsl-close-failure-copy="code|fallback"`、`data-dsl-close-failure-code=<code>`。

**重试按钮是真的**：`data-dsl-action="retry-close"` → `logModel.closeSession(session.id)`，端到端用例点了之后 `serialLog/session/close` 计数 +1（见 §5）。

两种 code 的文案（面板正文，不含 title）：

- `session/close-timeout`：标题「串口关闭超时」，正文「驱动仍握有串口句柄，这次断开没有真正完成。请稍后再试一次；仍然失败请重新插拔设备或重启宿主。」
- `session/worker-close-timeout`：标题「子进程仍占用串口」，正文「负责读写串口的子进程没有退出，串口句柄还没交还，这次断开没有真正完成。请稍后再试一次；仍然失败请重启宿主。」

正文与处置不同（一个说重新插拔/重启宿主，一个说重启宿主）；动作都是 `retry`（面板唯一能做的真动作就是重试关闭），按钮文案 `重试 / Retry`。

## 2. 必改 2：en 面板不露中文

- 节点**不再渲染 `message`**。已知 code 用 i18n 的英文 title/body；未知 code 用英文兜底句（`disconnectFailed*` 等仍是英文字典）+ 原样附 `code`。
- 端到端 en 断言：`doesNotMatch(/[\u3400-\u9fff]/)` 覆盖整块「断开失败」节点；测试里 Host 的 `closeFailure.message` 是中文，也证明确实没被贴出来。

## 3. 必改 3：订正口径（message 前缀已恢复）

- 旧稿写 `session/close-timeout` 的 message 等于面板 body、且「既有调用方结果逐字不变」。事实：上一版把 `9e9db7c` 的「串口关闭超时：」前缀删了，所以那句是**自称**，不成立。
- 本轮选「恢复前缀」：`host/operation-result.js` 的 `OPERATION_ERROR_COPY['session/close-timeout']` 与 `9e9db7c` **逐字相同**（证据 `evidence/message-unchanged.txt`：`byte-identical-to-9e9db7c: true`）。`session/worker-close-timeout` 是新 code，message 用同一前缀「串口关闭超时：」。
- 影响面：`message` 只用于展示（面板/CLI JSON/agent 工具渲染），仓库内没有调用方解析它；机器键是 `code`，本轮机器键只增不减。面板「断开失败」节点不再展示 `message`（见必改 2），CLI/agent 仍展示。
- 上一轮报告里「逐字不变」的说法由此**更正为**：`session/close-timeout` 的 `code`/`message` 相对 `9e9db7c` 一字未变，`error` **新增** `details.cause`；没带 cause 的调用方，结果对象与改动前逐字一致。

## 4. 端到端渲染原文（真 Host/真 RPC/真 `client.js`）

`test/close-timeout-end-to-end.test.mjs`（4 条：两种原因 × zh/en），字符取自 `t.diagnostic`：

zh `session/close-timeout`：
```
串口关闭超时 驱动仍握有串口句柄，这次断开没有真正完成。请稍后再试一次；仍然失败请重新插拔设备或重启宿主。 session/close-timeout 重试
```
en `session/close-timeout`：
```
Serial port close timed out The driver still holds the serial handle, so the disconnect did not complete. Try again; if it keeps failing, replug the device or restart the host. session/close-timeout Retry
```
zh `session/worker-close-timeout`：
```
子进程仍占用串口 负责读写串口的子进程没有退出，串口句柄还没交还，这次断开没有真正完成。请稍后再试一次；仍然失败请重启宿主。 session/worker-close-timeout 重试
```
en `session/worker-close-timeout`：
```
The serial worker still holds the port The child process that reads and writes this port has not exited, so the handle was never returned and the disconnect did not complete. Try again; if it keeps failing, restart the host. session/worker-close-timeout Retry
```

链路是真的：真 `SerialLogService` + 真 `SerialSession` + 真 `SerialPortTransport`（只有 OS 句柄是假的：open 成功、CloseHandle 永不回调）/ 真 `ChildProcessSerialTransport`（只有 child 进程是假的：open 成功、close 后不退）→ 真 RPC handler（`host/rpc.js`，`session/close`）→ `client.js` 在 VM 里跑的模型与面板。断言打在面板渲染出的 `[data-dsl-action=retry-close]` 与文字上。

## 5. 自证用例

`test/close-timeout-end-to-end.test.mjs`
1. zh 驱动握句柄：标题/正文/`重试` 出现，`data-dsl-close-failure-code=session/close-timeout`；Host 的 state 帧 `code=session/close-timeout`；点「重试」后 close 请求 +1。
2. en 同上：英文标题/正文/`Retry`，整块无 CJK。
3. zh 子进程：`session/worker-close-timeout`，正文说子进程、不说驱动；帧 code 正确；点重试 close +1。
4. en 子进程：英文，整块无 CJK，有重试按钮。

`test/close-timeout-copy.test.mjs`（7 条，上一轮 + 本轮口径）
- host 文案 = 「串口关闭超时：」+ 面板正文（逐字关系，防再次删前缀）；
- 两种 code 的 title/body 不相等；zh/en 四键齐全；
- `errorDetails` 透出；无 details 时 `failure` 结果不变；
- RPC 两行日志分得开；真 `SerialPortTransport` 关闭超时的 `details.cause`；
- CLI JSON：中文 message（含前缀）+ code + cause。

`test/child-transport.test.mjs`：子进程自己的 code 与 details.cause；两套文案不共句。

## 6. 变异红绿（每条都恢复并核对哈希）

| 变异 | 结果 | 红在哪 |
| --- | --- | --- |
| ① 把 `code` 从关闭失败的状态帧拿掉（回到评审测到的现状） | 红（exit 1） | `E2E 驱动握句柄 zh/en`、`E2E 子进程 zh/en` 全部 4 条（帧 code 断言） |
| ② en 把 Host 的中文 message 又贴回节点 | 红（exit 1） | `E2E 驱动握句柄 en`、`E2E 子进程不退出 en`（CJK 断言） |
| ③ 两种 code 的文案合并（子进程套用驱动那句） | 红（exit 1） | `session/worker-close-timeout：…不共句`、`E2E 子进程 zh/en` |

日志与汇总：`evidence/mutation-1-no-frame-code.log`、`mutation-2-message-in-en.log`、`mutation-3-merge-copy.log`、`mutations-summary.txt`（`file-restored/client-restored=True`）。

注：变异 ① 的 DOM 标题本身仍来自 RPC 的 code（同一次关闭的两个来源），所以红的是「帧必须带 code」这条契约断言——它正是评审实测里缺的那半条数据流（帧先到、面板先有结论）。

## 7. `npm test` 四类口径

命令：`node --test --test-isolation=none "test/*.test.mjs"`（= `npm test`），两次全量 + 基线副本一次：

| 口径 | 工作区（第 1 次） | 工作区（第 2 次） | 基线 70933b5 副本 |
| --- | --- | --- | --- |
| tests | 935 | 935 | 849 |
| pass | 932 | 932 | 845 |
| fail | 3 | 3 | 4 |
| 用时 | 91.70 s | 91.68 s | 63.10 s |

935 = 931（上一轮）+ 4（端到端）。

| 类别 | 数量 | 明细 |
| --- | --- | --- |
| 工作区实质失败（本次改动引起） | 0 | 无 |
| 基线同名 | 3 | `architecture: the documented L0 list…`、`locale metadata…`、`docs/DETAIL.md exists…`：两处都挂，原因是 `docs/*` 被 .gitignore、副本缺 `docs/ARCHITECTURE.md`/`docs/DETAIL.md` |
| 无 `.git` 伪影 | 1（仅基线） | `每个被跟踪文本文件都被钉住（…）`：基线由 `git archive` 解出、没有 `.git` |
| 时敏抖动 | 0 | 两次全量逐项相同 |

证据：`evidence/workspace-test.log`、`workspace-test-2.log`、`baseline-70933b5-test.log`。

## 8. `client.js`

- 本轮 SHA-256：`fd8c97c02fd656b64c96c252aabcf2c870f6519d821626cc82431048ad077307`（810150 B）
- 上一轮：`5b769ddf0a3f3244c64a94c060a51c2f943ed39075dce8f9a201ad7dc03dfdf8`（808968 B）
- `9e9db7c`：`5c16f826932713a7faf368749dfde6084a522584e758c942cc0a41f2a9def900`（807373 B）
- 为什么又变：本轮改了 `client-src/ui/terminal-view.js`（节点文案/重试按钮/`data-*`），生成区必须跟着变；`client.js` 与 `client-src` 同步（`build-client` 输出 `already up to date` 前两次分别重建 `ui/terminal-view`）。
- 连跑两次同一 SHA（`same=True`）。

## 9. 上一轮四处（仍有效，摘要）

1. `session/close-timeout` 三件套进面板表与 host 文案表；`worker-close-timeout` 独立 code。
2. `details.cause` 透出（`SessionClosePending`/`PortOpenFailed`/`SerialWorkerUnreleased`），RPC 只加字段，日志两行分得开。
3. CLI（`serial-cli-bridge` `/rpc`）与 agent（`serial_session`）用 `operationErrorMessage` + cause。
4. `SerialPortTransport.open()` 守卫旁注释写明「只对同实例复用有意义；生产每次新建 transport，不覆盖生产路径」（`transportFactory` 未改）。

## 10. 仍留 / 边界

- 面板「断开失败」节点不再显示原始 `message`（避免中文进 en）；原始 message 仍在 RPC/CLI/agent 的 error 对象里。
- 已知 code 的重试真发关闭请求；它不重启宿主——「重启宿主」只作为正文建议。
- `code` 目前来自 RPC 结果与 Host 的 state 帧两处，本轮让两者同名；将来若新增来源，验收用例是这条契约的护栏。
