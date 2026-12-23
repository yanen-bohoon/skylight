# 新一代技术架构阶段 1B —— F2 取消链与 F3 烧录有界输出 自测记录（item 100）

- 分支：`arch-tech-stage1b`
- 基点：`503d1cd`（阶段 1A 已并入；`git merge-base main HEAD` 应为 `503d1cd`）
- 范围：F2（P1，调用取消贯穿 RPC 与服务）、F3（P1，烧录输出在外围有界）
- 未触碰：`arch-v1-batch1b` / `seasnake` 1B WIP、真实设备、安装包、对外 41 动作 / 12 MCP 工具 / CLI / UI / 错误码族

---

## 1. F2：取消链

### 1.1 链路图（渲染层 → 主机 → 驱动）

```text
渲染层 AbortSignal（transport.js 的 {signal}）
  │
  ├─ preload-kernel.rpc(action, params, {signal})
  │    · 生成/复用 requestId
  │    · signal.abort → ipcRenderer.send('skylight:rpc-cancel', {requestId})
  │    · 已取消 → 直接回统一取消终态（不进 IPC）
  ▼
壳主进程 shell/main.mjs  ipcMain.handle('skylight:rpc')
  · requestId → AbortController + deadline 计时器
  · 取消通道 / sender destroyed / 主 frame 导航 / before-quit → controller.abort()
  · bridge.rpc(action, params, {signal, operationId, deadlineAt})
  ▼
shell/bridge.mjs  POST /rpc
  · 请求体仍是冻结的 {action, params, client}
  · 操作号/期限只走请求头 x-skylight-operation-id / x-skylight-deadline-at
  · fetch(..., {signal})
  ▼
host/host-server.js  handleRpc / handleMcp
  · requestOperationOf()：request 'aborted' 或 response 在未写完时 'close' → signal.abort
  · dispatcher.dispatch(body, {token, operationId, deadlineAt, signal})
  ▼
host/actions.js  runRequest()
  · operationRegistry.begin({id, owner=scope+identity, digest=action+params,
                              deadlineAt, externalSignal, policy})
  · 同号 + 同摘要：进行中 → session/already-active（details.reason=operation-in-progress）
                    已终态 → 原结果重放（绝不重跑）
  · 同号 + 参数/归属变化 → session/validation-failed（details.reason=operation-mismatch）
  · context = {operationId, signal, deadlineAt, cancelRequested(), …}
  ▼
驱动 / 等待原语
  · serial.wait / ssh.wait / ssh.exec / ports.list / serial.read(waitMs) → 读 ctx.signal
  · serial.flash → finish 策略：signal 不中止，工具在安全点用 cancelRequested() 决定
  ▼
单一终态（登记表只 settle 一次）
  · 主动取消：session/aborted + cancelled:true + details.reason=caller
  · 期限到点：session/aborted + timeout:true + details.reason=deadline
  · finish 类：驱动自己的结果（写闪存成功/失败），取消意图只作记录
```

MCP 侧同一套语义：

```text
MCP notifications/cancelled(requestId)
  → mcp/proxy.mjs createMcpServer 的 inflight controller.abort()
  → host.callTool(..., {signal}) → exchange → attempt → host-client.rpc(..., {signal})
  → fetch signal（HTTP 断开）→ host-server requestOperationOf → dispatcher context.signal
MCP / HTTP 每个请求另有 AbortSignal.timeout(deadlineMs) 明确期限
```

### 1.2 逐点改动

| 位置 | 改动 |
|---|---|
| `shell/preload-kernel.mjs:138` | 删除 `signal: options?.signal === undefined ? null : true` 占位；改为生成/复用 `requestId`、在调用方 AbortSignal 上挂 `abort` → `skylight:rpc-cancel`，结算后摘监听；已取消的调用不回 IPC 直接回统一终态 |
| `shell/ipc-channels.mjs`（新增） | `skylight:rpc` / `skylight:rpc-cancel` 的通道名唯一来源 |
| `shell/main.mjs:810` | `skylight:rpc` 改为 async：requestId → `AbortController` + deadline 计时器；转发 `{signal, operationId, deadlineAt}`；catch 按 abortReason 回 `cancelledResult` / `deadlineExceededResult`；finally 清计时器与 sender 监听 |
| `shell/main.mjs:879` | 新增 `skylight:rpc-cancel` 监听：只允许同一 sender 取消自己的请求 |
| `shell/main.mjs:649/689` | `cleanupSender` 先取消该 sender 的在飞 RPC；`before-quit` 取消全部在飞 RPC |
| `shell/bridge.mjs:138` | 操作号/期限只写请求头；`fetch` 的 `signal` 原样透传；请求体仍只有 `{action, params, client}` |
| `host/protocol.js:51` | 新增 `OPERATION_ID_HEADER` / `OPERATION_DEADLINE_HEADER` / `OPERATION_ID_MAX_CHARS`；`TIMEOUTS` 增加 `RPC_DEADLINE_MS=300000`、`RPC_DEADLINE_MAX_MS=900000` |
| `host/host-server.js:127` | `requestOperationOf`：从请求头取操作号/期限；`request 'aborted'` 或 `response` 未写完 `close` → abort `signal`；结束时摘监听 |
| `host/host-server.js:397/498` | `/rpc` 与 `/mcp` 都把 `{operationId, deadlineAt, signal}` 交给 dispatcher；`sendJson` 对已销毁响应安静收尾 |
| `host/operation-registry.js`（新增） | 操作登记表：请求号 → 进行中/已知终态；期限计时器；外部 signal 监听；`abortable`/`finish` 两类策略；`stats()` 暴露 active/retained/timers/listeners |
| `host/actions.js:2043-2063` | context 增加 `operationId` / `signal` / `deadlineAt` / `cancelRequested()`，修复"处理器读 `ctx.signal`、上下文却没有该字段" |
| `host/actions.js:2151-2196` | 鉴权/参数/作用域之后登记操作；进行中/已知结果/参数变化三分支；处理器后统一 `finalResultOf` + 一次 `settle` |
| `host/actions.js:117/151` | `serial.flash` 与 `host.shutdown` 为 `finish` 策略；其余 `abortable`；取消/期限只在处理器没成功时覆盖结果 |
| `host/actions.js:1208` | `serial.read` 的 `waitMs` 等待循环检查 `ctx.signal`，取消不再拖到 waitMs 到点 |
| `host/flash-tool.js:697/746/788/921` | 接收 `operationId`/`cancelRequested`；在进入烧录、probe 前、**写闪存前**三个安全点检查取消；写开始后不中止 |
| `mcp/host-client.mjs:56-125` | `register`/`rpc` 每次请求都有明确 `AbortSignal.timeout`；可选叠加调用方 signal；操作号/期限走请求头；超时/取消分别返回 `deadline`/`cancelled` |
| `mcp/proxy.mjs:501-572` | signal 逐层传给 `client.rpc`；`cancelled`/`deadline` 不再折成 `host-not-running` |
| `mcp/proxy.mjs:619-666` | `createMcpServer` 维护 JSON-RPC requestId → AbortController，处理 `notifications/cancelled` |

`host/serial-session.js`、`host/terminal-wait.js`、`host/device-wait.js`、`host/ssh-terminal-session.js`
本来就有 signal 监听/计时器清理；本卡把它们此前收不到的**真实 signal**接通，未改这些原语的语义。

### 1.3 语义约定

1. **取消不是 interrupt**：取消是"调用方停止等待"，`ssh.interrupt` 仍是独立动作；两者不共用状态。
2. **单一终态**：登记表一条操作只 `settle` 一次。取消/期限到达后，处理器仍算"进行中"，直到驱动返回；
   之后才写入终态。同号重试拿到的永远是同一条结果。
3. **取消后计数归零**：`record.cancel()`/期限回调/`settle()` 立刻清掉期限计时器与外部 signal 监听，
   `operationStats()` 的 `timers/listeners` 回到 0；驱动自己的监听由驱动原语在 abort 时摘除。
4. **烧录安全收尾**：`serial.flash` 的 `signal` 永不中止。取消在写前 → 工具返回统一取消、一次 esptool
   都不启动；取消在写中 → 本次写完，结果按驱动如实记录（`cancelRequested` 只作意图）。
5. **错误码不新增**：复用 `session/aborted`（取消/期限）、`session/already-active`（进行中）、
   `session/validation-failed`（参数变化）、`host/internal`（已知终态过大无法重放）。调用方用顶层
   `cancelled` / `timeout` 与 `details.reason` 区分语义；`host/*` 契约码集合保持 9+internal。

### 1.4 证据（测试）

| 证据 | 用例 |
|---|---|
| 取消到服务、监听/计时器归零、统一取消、单终态、重放不重跑 | `test/operation-lifecycle.test.mjs` 第 1 条 |
| 同号进行中 + 另一项目不能占用同号 | 同上第 2 条 |
| 明确期限 → `timeout:true`，重放不重开等待 | 同上第 3 条 |
| 烧录取消不中止 signal、写完后只有一个成功终态、重试同结果 | 同上第 4 条 |
| 无请求号的调用是瞬时操作（不保留终态） | 同上第 5 条 |
| HTTP 请求头进 dispatch、调用方断连 → `context.signal` 中止 | 同上第 6 条 |
| 正常回包不误触发取消 | 同上第 7 条 |
| preload requestId + 取消通道 + 结算摘监听 | `test/shell-rpc-cancel.test.mjs` 第 1 条 |
| 已取消调用不进 IPC | 同上第 2 条 |
| 主进程取消 → 转发 signal 中止 + 统一终态 | 同上第 3 条 |
| 主进程期限 → `timeout:true` | 同上第 4 条 |
| sender 销毁 → 取消 + 摘监听 | 同上第 5 条 |
| 桥接操作号/期限只进头、请求体不变 | 同上第 6 条 |
| MCP 期限/取消、register 期限 | `test/mcp-cancel-deadline.test.mjs` 前 3 条 |
| `notifications/cancelled` 只取消匹配请求 | 同上第 4 条 |
| 烧录写前安全点不启动 esptool | `test/flash-output-bounds.test.mjs` 最后 1 条 |

### 1.5 变异验证（红/恢复）

所有变异均备份原文件、跑完恢复并核对 md5。

| 变异 | 红证据 | 恢复 |
|---|---|---|
| **去掉 signal 传递**：`host/actions.js` 的 context 改成 `signal: undefined` | `host-rpc.test.mjs`：`ctx.signal 必须是真实的 AbortSignal` 1 红；`operation-lifecycle.test.mjs` 25s 超时（服务收不到 abort，取消永不结算） | 恢复 md5 `a407db2…`；31/31 绿 |
| **去掉 deadline**：`host/operation-registry.js` 不建期限计时器 | `operation-lifecycle.test.mjs`：`operationStats` 期望 1 个 timer 立即红；随后期限用例 25s 超时（无终态） | 恢复 md5 `767f1ac…`；7/7 绿 |
| **烧录取消粗暴中断**：把 `serial.flash` 从 `finish` 策略移除（变成 abortable） | flash 安全收尾用例红：`信号在写闪存期间不能中止（不 kill esptool）` | 恢复 md5 `a407db2…`；7/7 绿 |
| **F3 恢复无界 `+=`**：外围 `streamedStdout/stderr` 改回字符串累加 | `flash-output-bounds.test.mjs` 大红：`外围真正保存的只有 64 KiB 尾巴（无界 += 变异会在这里变成输出总量）` | 恢复 md5 `bf7fae8…`；25/25 绿 |

---

## 2. F3：烧录输出有界

### 2.1 改动

| 位置 | 改动 |
|---|---|
| `host/flash-tool.js:29` | `STREAM_TAIL_CHARS = 64 KiB`，与内层 `defaultProcessRunner` 的裁剪同口径 |
| `host/flash-tool.js:211` | `createBoundedText(limit)`：只留最后 `limit` 字符，记 `total/omitted`；单块超上限直接切片，不做"旧串 + 新块"大拼接 |
| `host/flash-tool.js:378` | `runEsptool` 的 `streamedStdout/streamedStderr` 改为有界尾巴；`onStdout/onStderr` 每块仍原样转发（实时 output 语义不变） |
| `host/flash-tool.js:403` | `:299–300` 的空输出回填语义不变：runner 返回空 stdout/stderr 时用流式尾巴回填（现在尾巴有界） |
| `host/flash-tool.js:247` | `createProbeFieldScanner()`：按行增量提取 `chip/mac/flashSize`；跨 chunk 半行留在 ≤8 KiB 缓冲；首次命中即记，字段不依赖完整缓冲 |
| `host/flash-tool.js:539` | `runProbe` 用扫描器替代"结束后对完整 stdout+stderr 正则"；runner 只回静态输出时补喂扫描器 |
| `host/flash-tool.js:599` | `boundedProcess` 汇总截断：`outputTruncated` + `outputOmittedChars`（相对最终 8 KiB 回包尾巴的总省略）；流式被裁时额外给 `outputStreamRetainedChars`（外围实际保留字符数） |

### 2.2 数值

- 外围每个流保存上限：**65,536 字符（64 KiB）**。
- 最终回包每个流上限：**8,192 字符（8 KiB）**（既有 `MAX_OUTPUT_BYTES`，未改）。
- 省略计数：`outputOmittedChars = 流式外围省略 + 8 KiB 回包尾巴省略`；小输出不出现该字段。
- 例如 246 KiB streamed stdout + 空 runner stdout：回包 `stdout ≤ 8 KiB`，
  `outputStreamRetainedChars = 65,536`，`outputOmittedChars = 总量 − 8,192`。

### 2.3 证据（测试）

| 证据 | 用例 |
|---|---|
| 尾巴上限 64 KiB、省略计数正确、单块超限直接切片 | `test/flash-output-bounds.test.mjs` 第 1 条 |
| 240 KiB+ 流式输出、字段在开头仍解析；回包 ≤8 KiB；截断计数；`outputStreamRetainedChars=64 KiB`；实时 output 每块不丢 | 同上第 2 条 |
| 小输出不截断、跨 chunk 字段拼接、output 块边界不变 | 同上第 3 条 |
| 静态大输出仍按 8 KiB 尾巴 + 省略计数 | 同上第 4 条 |
| 原有 flash-tool 行为（静态输出、实时 output、截断、超时、单飞）不回归 | `test/flash-tool.test.mjs` 全部 |

---

## 3. 全量测试

运行方式（WSL 需要显式 git 目录；否则 `.gitattributes` 三条会因 worktree 的 Windows gitdir 路径报红）：

```sh
GIT_DIR=/mnt/c/Users/Administrator/Documents/projects/dsh-io-workbench/.git/worktrees/thresher \
GIT_WORK_TREE=/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/thresher \
node --test --test-isolation=none "test/*.test.mjs"
```

| 口径 | 总数 | 通过 | 失败 | 跳过 |
|---|---:|---:|---:|---:|
| 基线 `503d1cd`（同命令） | 1786 | 1769 | 7 | 10 |
| 本卡 | 1808 | 1791 | 7 | 10 |
| delta | **+22** | **+22** | 0 | 0 |

新增 22 条：`operation-lifecycle` 7、`shell-rpc-cancel` 6、`mcp-cancel-deadline` 4、
`flash-output-bounds` 5。另有既有用例更新 2 处（`test/host-rpc.test.mjs` 的 `ctx.signal` 断言、
`test/host-contract.test.mjs` 的 flash exec 第二参数键集），不增删用例数。

7 条红名单与基线一致，仍只有：

- ensure-electron 4：`版本一致…`、`dist/version 缺失…`、`已装 45.7.0…`、`重装后版本仍不对…`
- host-composition 2：`every registered action reaches a real dependency`、`profiles, guard and log settings…`
- intermittent-tools 1：`serial_session open forwards presence options…`

`client.js` 因 `host/protocol.js` 是生成区而重新构建（`node scripts/build-client.mjs`，只新增
F2 常量与 TIMEOUTS 两项，无行为变化）；`client-src-drift` 与 `architecture`/`encoding` 守卫均绿。

---

## 4. 对外契约核对

- **41 动作**：`ACTION_LIST` / `ACTION_PARAMS` 未改；`host-contract.test.mjs` 的登记表断言绿。
- **12 MCP 工具/描述**：`host/mcp-face.js` 未改；`tools/list` 与描述预算守卫绿；未新增工具。
- **CLI / UI / client-src**：未改；`client.js` 仅生成区机械重建。
- **错误码族**：未新增前缀或码；沿用 `session/aborted`、`session/already-active`、
  `session/validation-failed`、`host/internal`；`host-contract.test.mjs` 的 9+internal 集合守卫绿。
- **数据格式**：RPC 请求体仍是 `{action, params, client}`；操作号/期限只在可选 HTTP 头。
  结果信封仍是 `{ok,value}` / `{ok:false,error:{code,message,details}}`；新增的
  `cancelled`、`timeout`、`details.reason/operationId/deadlineAt`、`outputOmittedChars`、
  `outputStreamRetainedChars` 只出现在新增语义/截断路径，旧结果逐字节不变。
- **mcp-face 900/1200 观察**：未触碰。

---

## 5. 未验证 / 遗留

1. **真实 Electron 窗口**：取消链用假 `ipcMain`/`ipcRenderer`/bridge 与计数 signal 验证；未启动真实窗口，
   未验证 `ipcRenderer.invoke` 与 `send('skylight:rpc-cancel')` 在真实 IPC 队列中的先后与重载竞态。
2. **真实 AbortSignal.any**：MCP 客户端使用 Node 24 的 `AbortSignal.any`/`timeout`；Electron 44 自带 Node
   未单独跑该路径。
3. **真实设备/esptool/RSS**：未接板、未跑 esptool；F3 的 64 KiB/8 KiB 与省略计数是夹具断言，未测真实
   输出量、峰值 RSS 或 GC；不宣称已定位卡顿主因。
4. **烧录最终结果与立即返回的差别**：调用方在写闪存中途取消时，壳/代理立即回取消/期限终态，而主机登记表
   之后记录的是驱动真实结果；同号重试拿到真实结果。这一"停止等待 ≠ 操作已取消"的界面呈现未做 UI 验收。
5. **忽略 signal 的处理器**：登记表会一直算"进行中"，直到处理器自己返回；没有超时后强制终态或强制释放。
6. **终态保留预算**：按 64 条 / 256 KiB 估算裁剪，超出报 `host/internal`；每条显式请求号结果会做一次
   `JSON.stringify` 估长，未测其 CPU/内存成本。
7. **`host.shutdown` 的 finish 策略**只做代码路径核对，未用阻塞关闭流程做同类时序用例。
8. **探针扫描器的病态输入**：单块本身可达任意大（内存 O(单块)）；超长无换行行只保留最后 8 KiB 等待换行，
   若字段恰好横跨被裁边界可能漏识别，未构造该极端用例。
9. **省略计数的重复口径**：自定义 runner 若既通过 `onStdout` 流式回调、又返回完整 stdout，两段省略计数可能
   把同一内容重复计入（内置 `defaultProcessRunner` 返回的是它自己的 64 KiB 尾巴，不会重复）；未做该极端
   runner 的用例。
10. **1B WIP**：`arch-v1-batch1b` / `seasnake` 未查看、未改动。
