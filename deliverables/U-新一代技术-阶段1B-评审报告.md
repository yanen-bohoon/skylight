# U-新一代技术 阶段 1B：F2 取消链贯穿 + F3 烧录输出有界 独立红线评审报告

- **评审对象**：`arch-tech-stage1b` @ `4e1d8d2467e7beff597044932b55b170b78b6a78`（基点 `main` @ `503d1cdee3d98267e2938c242baa91e81d6179eb`），diff 21 文件 `+2270/−108`：
  - 新增 `host/operation-registry.js`（255）、`test/operation-lifecycle.test.mjs`（326）、`test/shell-rpc-cancel.test.mjs`（298）、`test/mcp-cancel-deadline.test.mjs`（134）、`test/flash-output-bounds.test.mjs`（176）、`shell/ipc-channels.mjs`；
  - 改 `host/actions.js`、`host/host-server.js`、`host/flash-tool.js`、`host/operation-result.js`、`host/protocol.js`、`mcp/host-client.mjs`、`mcp/proxy.mjs`、`shell/main.mjs`、`shell/preload-kernel.mjs`、`shell/bridge.mjs`、`client.js`（机械重建）、`docs/ARCHITECTURE.md`、自测记录、`test/host-contract.test.mjs`、`test/host-rpc.test.mjs`。
- **评审分支**：`review-arch-tech-stage1b`（从 `main` `503d1cd` 检出，仅新增本报告）。`git merge-base main review-arch-tech-stage1b` = `503d1cdee3d98267e2938c242baa91e81d6179eb`。
- **评审日期**：2026-12-17。**只审不改**：业务代码全程未改；变异在被审工作区 `thresher` 上注入后逐组还原（md5 对齐），`git status --porcelain` 为空、HEAD 仍为 `4e1d8d2`；独立探针脚本只放在 `/tmp`。
- **评审方式**：逐 hunk 读 diff 与完整上下文；4 个新测定向复跑；独立注册表/链路/竞态/F3 探针；9 组独立变异（8 组注入 + 1 个覆盖探针）；独立全量 `npm test` 与基线 `503d1cd` 复算；契约/重建/编码/边界复查。

## 结论

**🟢 通过（无阻断）。**

F2 的「渲染层 AbortSignal → preload requestId + `skylight:rpc-cancel` → 壳主进程 AbortController/期限 → HTTP `x-skylight-operation-id`/`x-skylight-deadline-at` → dispatcher `context.signal` → 驱动」每一段都有真实现 + 用例；操作登记表的进行中/已知终态/参数摘要/归属校验、统一 `session/aborted`、单一终态、`finish` 安全收尾（烧录不 kill、关机不打断）、MCP deadline 与 `notifications/cancelled` 均按声明工作。F3 外围 64 KiB 有界尾巴与内层 `defaultProcessRunner` 同口径，探针字段增量提取不丢，`outputOmittedChars`/`outputStreamRetainedChars` 语义与测试一致（独立 16 MiB 探针复算精确）。公开 41 动作、12 MCP 工具、CLI/UI、错误码族、数据格式未变；`client.js` 重建零漂移；既有测试改动无放软；独立全量 `1808/1791/7/10`，7 红名单与基线逐条一致，delta `+22` 复算相符。

**对「取消/终态/有界输出哪条写错，哪条用例会红？」的直接回答（独立变异实测）：**

| 若写错 | 会红的用例（实测） |
|---|---|
| 去掉 `context.signal` 传递 | `test/host-rpc.test.mjs`「`ctx.signal 必须是真实的 AbortSignal`」立即红；`operation-lifecycle` 取消/期限 3 条 8s 超时红 |
| 去掉期限计时器 | `operation-lifecycle`「abort reaches the service…」红（`stats.timers` 期望 1 实际 0）；「explicit deadline …」8s 超时红 |
| 烧录取消改为粗暴中断（把 `serial.flash` 移出 `finish` 策略） | `operation-lifecycle`「serial.flash cancellation is a safe finish…」红：`信号在写闪存期间不能中止（不 kill esptool）` |
| F3 恢复无界 `+=` | `flash-output-bounds` 第 1 条（`保存上限就是 64 KiB`）与第 2 条（真实 `tool.execute` 240 KiB：`外围真正保存的只有 64 KiB 尾巴（无界 += 变异会在这里变成输出总量）`）红 |
| 登记表去掉参数摘要校验 | `operation-lifecycle` 第 1 条「参数变化 → `session/validation-failed`」红（变成重放） |
| 终态不落最终结果（先 settle 原始结果再 settle 归一结果） | `operation-lifecycle` 第 1、3 条重放 `deepEqual` 红（保留的是覆盖前的 raw 失败） |
| 去掉 MCP `notifications/cancelled` 传播 | `mcp-cancel-deadline` 第 4 条 4s 超时红 |
| 去掉壳主进程期限 | `shell-rpc-cancel`「the RPC deadline aborts a hung call…」4s 超时红 |
| 去掉 registry `settle` 的 `settled` 幂等守卫（单独去守卫、不引入第二次 settle） | **仓库定向 7/7 仍绿**——见非阻断 §3（独立探针红） |

## 一、阻断（可复现）

无。

## 二、非阻断

1. **忽略 `signal` 的处理器：dispatcher 层不做强制终态/强制释放（设计口径一致，调用方侧有终态兜底）。**
   独立探针（`/tmp/verify-1b.mjs`）：服务 `list()` 永不 resolve 且不看 `signal`，带 `deadlineAt=+40ms` 的 dispatch 在 150ms 后仍未结算；`operationStats()` = `{active:1, retained:0, timers:0, listeners:0}`（期限计时器与外部监听已归零），同号重试回 `session/already-active`。这与 `host/operation-registry.js` 头注释「取消要等驱动确认…仍算进行中，直到处理器自己返回」及设计报告「取消请求中，驱动确认后才为已取消」一致，且满足「不得提前放锁」；调用方不会挂死：壳主进程自己有期限计时器（`shell/main.mjs` `deadlineTimer`）回 `timeout:true`，MCP `host-client` 有 `AbortSignal.timeout`。**残留风险**：不走壳/代理、也不带期限头的直接 HTTP 调用（CLI 从不带）遇到忽略 signal 的处理器时，HTTP 连接与 `active` 登记会一直留着。自测记录 §5-5 已披露；建议后续为 registry 增加「期限后 active 强制回收/标记未知」策略时再评估是否与「驱动确认」冲突。
2. **期限与断连的竞态：主机侧保留终态可能记成 `cancelled/caller` 而非 `timeout/deadline`（低概率、可复现）。**
   壳主进程按 `deadlineAt` 到点 abort 自己的 fetch；同刻主机 registry 期限计时器也到点。真实 HTTP 链探针（真 `createHostServer` + 真分派器 + 真 `bridge.rpc`，期限头 `now+60ms`、调用方同刻 abort）5 次中 1 次主机保留结果为 `cancelled:true, reason:'caller'`，其余为 `timeout:true, reason:'deadline'`。调用方（壳）本身由 `entry.abortReason` 决定，仍稳定拿到 `deadlineExceededResult`；受影响的是「按操作号查询/同号重放」看到的主机侧终态语义。建议 `host-server.js` 的断连回调在 `Date.now() >= deadlineAt` 时记 `deadline`，或在壳侧先让主机到点。
3. **registry 的「单次 settle」幂等守卫没有直接用例（覆盖缺口）。**
   变异 M6b（只删 `record.settle` 的 `if (record.settled) return;`、不引入第二次 settle）后 `test/operation-lifecycle.test.mjs` **7/7 仍绿**；能红的 M6a 是「终态落错结果」类变异。当前单次终态由「唯一 settle 调用点」保证，守卫是防御性的。建议补一条 registry 单元用例：`settle(first)` 后再 `settle(second)` 保留 `first`；`cancel()` 在 settle 后不复活状态（独立探针已按此断言，仓库无对应用例）。
4. **`outputOmittedChars` 的双计数边界。** 自定义 runner 同时通过 `onStdout` 流式回调、又返回非空静态 stdout 时，`streamedOmittedChars` 与 `responseOmitted` 可能把同一内容重复计入（自测记录 §5-9 已披露）。内置 `defaultProcessRunner` 返回的是自己的 64 KiB 尾巴，不会触发；未构造该极端 runner 用例。
5. **`outputStreamRetainedChars` 是两个流之和（每流 64 KiB，上限 128 KiB），字段名/文档未标注「per-stream」。** 独立 16 MiB 探针（stdout/stderr 各 8 MiB 流式、runner 返回空）：`outputStreamRetainedChars=131072`、`outputOmittedChars=forwarded−2×8192`（精确相等）、`chip/mac/flashSize` 仍从开头命中、回包 stdout/stderr 各 8 KiB、实时转发 16,777,273 字符一块不丢、耗时 29ms。建议在文档补一句「两流合计」。
6. **操作号没有暴露给渲染层，「按操作号查询」目前只有直接 HTTP 调用方可用。** preload 生成的 `requestId` 不回传给渲染层（`shell/preload-kernel.mjs`），`client-src/lib/transport.js` 只透传 `signal`（不透传 `requestId`/`deadlineMs`）；MCP 代理也不传 `operationId`。dispatcher 层的重放/查询机制与测试是完备的（`operation-lifecycle` #1/#2/#3/#6），但壳/MCP 端到端没有把它接出去（设计报告「查询超时 → 按操作号查询」目前只落到主机内部）。
7. **默认期限改变了旧客户端的长操作行为（文档口径需收窄）。** 无操作号/期限头的请求也会得到 `RPC_DEADLINE_MS=300s` 的主机期限；CLI（`scripts/serial-cli.mjs` 不发送新头）的 `ssh-exec --timeout` 上限 10 分钟（`SSH_EXEC_MAX_TIMEOUT_MS=600000`），超过 5 分钟会被主机以 `session/aborted + details.reason='deadline'` 终止（此前等自带 timeout）。请求/回包信封与正常路径确实不变，但 `host/protocol.js` 注释「缺省时行为与旧客户端逐字节相同」宜限定为「信封与正常路径不变」。
8. **零散观察**：① `client-src/lib/transport.js` 丢弃顶层 `cancelled`/`timeout` 标记（保留 `details.reason`），渲染层仍可按 `details.reason` 区分，未改契约；② `host.shutdown` 的 `finish` 策略只有代码路径、无阻塞关闭用例（自测 §5-7 已披露）；③ `/mcp` HTTP 的 `notifications/cancelled` 被静默吸收、不路由到在飞调用（stdio 代理才支持，HTTP 只能靠断连取消）；④ preload 的 `requestId` 形如 `rpc-<base36 时间>-<模块内序号>`，两个渲染进程同毫秒内的同序号请求可能撞号（壳主进程会回 `session/already-active`，主机侧可能报 `operation-mismatch`；单窗口/重载场景概率很低）。

## 三、逐项核对

### 1. F2 链路完整性

| 段 | 实现 | 证据 |
|---|---|---|
| preload `requestId`/取消通道 | `shell/preload-kernel.mjs:138-166` 生成/复用 `requestId`，AbortSignal → `skylight:rpc-cancel {requestId}`，结算/同步抛时摘监听；已取消调用不进 IPC 直接回 `cancelledResult` | `test/shell-rpc-cancel.test.mjs` #1/#2 绿（监听数 1→0、通道名与载荷精确） |
| 壳主进程 AbortController/期限 | `shell/main.mjs:810-894` 按 `requestId` 建 controller + `deadlineTimer`，取消通道只许同 sender，`sender destroyed`/`did-start-navigation`/`before-quit`/`cleanupSender` 统一 abort；catch 按 `abortReason` 回 `cancelledResult`/`deadlineExceededResult`；finally 清计时器/监听/表项 | `shell-rpc-cancel` #3/#4/#5 绿；`sender.listenerCount('destroyed')===0` |
| HTTP 头 | `shell/bridge.mjs:138-153` 只加 `x-skylight-operation-id`/`x-skylight-deadline-at`，body 仍是 `{action,params,client:{kind:'shell'}}`，`signal` 原样给 fetch | `shell-rpc-cancel` #6 绿（body 三键、头值、signal 引用） |
| host-server | `host/host-server.js:106-165` 读头、`request 'aborted'`/`response` 未写完 `close` → abort signal，结束 `dispose()`；`/rpc` 与 `/mcp` 都把 `{operationId, deadlineAt, signal}` 给 dispatcher；`sendJson` 对已销毁响应安静收尾 | `operation-lifecycle` #6/#7 绿（头进 dispatch、断连中止、正常回包不误触发） |
| dispatcher `context.signal` | `host/actions.js:2043-2063` 每动作都拿 `operationId/signal/deadlineAt/cancelRequested()`；登记在鉴权/参数/作用域之后 | `host-rpc.test.mjs` `ctx.signal instanceof AbortSignal`；`operation-lifecycle` #1 绿 |
| 驱动消费 | `serial.read` waitMs 轮询、`serial.wait`、`ssh.exec`、`ssh.wait`、`ports.list` 用真 signal；`serial.flash` 安全点；写类动作不消费 signal（不误停硬件） | 既有 `serial-wait`/`ssh-tool` abort 用例 + 新 `operation-lifecycle` 用例 |
| 窗口关闭/取消不误停硬件 | `finish` 策略（`serial.flash`、`host.shutdown`）不 abort signal；`serial.open/close/write`、`ssh.open/write` 等不消费 signal；只有等待/读取/枚举/exec 可中止 | `operation-lifecycle` #4（烧录）、独立注册表探针（finish 不 abort） |
| 单一终态 | dispatcher 唯一 `settle` 调用点；取消/期限只在处理器未成功时覆盖结果（成功不被谎报取消） | `operation-lifecycle` #1/#3/#4；独立探针「settle 两次保留第一次」 |
| MCP deadline | `mcp/host-client.mjs` 每请求 `AbortSignal.timeout(deadlineMs)`（与调用方 signal `AbortSignal.any`），操作号/期限走头，超时/取消分别 `deadline`/`cancelled`，不折成 `host-not-running` | `mcp-cancel-deadline` #1/#2/#3 绿 |
| MCP `notifications/cancelled` | `mcp/proxy.mjs:619-666` requestId → AbortController → `host.callTool(...,{signal})` → fetch 断连；只 abort 匹配请求号 | `mcp-cancel-deadline` #4 绿（另一请求不受影响），变异 M7 红 |
| 取消后 listener/timer 归零 | registry 在 `cancel()` 立即 `cleanupDeadline()`+`cleanupExternal()` 并减计数；service 侧监听由驱动内建 cleanup 摘除 | `operation-lifecycle` #1/#2/#3 断言 `timers/listeners 0`；独立探针 `before {1,1}→after {0,0}`；`blockingCatalog` 监听 0 |
| 烧录/关机 finish 安全收尾 | `serial.flash` 写前三个安全点（进入烧录、建计划前、写前），写开始后 signal 永不中止；`host.shutdown` 不消费 signal | 烧录 `operation-lifecycle` #4 + `flash-output-bounds` #5；关机仅代码路径核对（无用例） |

### 2. 操作登记表语义

- **进行中/已知终态/参数摘要/归属**：`host/operation-registry.js` 以 `id + owner(scope+identity) + digest(action+params)` 登记；进行中 → `session/already-active`（`details.reason='operation-in-progress'`）、已终态 → 原结果重放、owner/摘要变化 → `session/validation-failed`（`details.reason='operation-mismatch'`），未知不透露。`operation-lifecycle` #1/#2 绿；独立探针：键序无关、值变化拒绝、跨项目拒绝。
- **单一 settle（无双重终态）**：`record.settle` 早返回守卫 + dispatcher 唯一调用点；重放不重跑（`catalog.state.calls===1`）。M6a（终态落错）会红；幂等守卫本身无用例（非阻断 §3）。
- **统一 `session/aborted` 与既有错误码族**：新增代码只出现 `session/aborted`、`session/already-active`、`session/validation-failed`、`host/internal`（基线均已有；`session/already-active` 基线见 `host/serial-service.js:806`），无新前缀/新码；顶层 `cancelled`/`timeout` 与 `details.reason` 区分取消/期限。
- **超时/取消/失败/成功互斥**：`finalResultOf` 决定唯一终态——成功恒成功；取消意图 + 失败 → 取消/期限之一（先到原因）；`finish` 恒按驱动结果。期限与断连同刻的归属竞态见非阻断 §2（仍是单一枚举，只是 caller/deadline 二选一）。
- **保留预算**：64 条 / 256 KiB 字符，超限 `oversize` → 重放回 `host/internal`；LRU 触顶淘汰。独立探针验证 oversize 标记、LRU=3。
- **归属键**：`operationOwnerOf = scope.level + projectKey + identity.kind + identity.actor`；同项目不同身份被拒，跨项目拿同号被拒（`operation-lifecycle` #2 绿）。

### 3. 忽略 signal 的处理器

- **调用方终态**：壳主进程有独立期限计时器（`shell-rpc-cancel` #4 绿）；MCP host-client 有 `AbortSignal.timeout`（`mcp-cancel-deadline` #1 绿）。即使处理器永不返回，调用方也会拿到 `timeout:true` 终态。
- **主机侧**（独立探针）：期限到点后 registry 的 `timers/listeners` 归零，但 `active` 保持 1、dispatcher Promise 不结算、同号重试回进行中——按「取消要等驱动确认」设计口径，不强制 settle、不提前放锁；待处理器返回后按取消/期限归一终态。直接 HTTP（无调用方期限）遇到忽略 signal 的处理器会一直挂着（非阻断 §1）。
- **资源释放**：registry 侧无残留计时器/监听；服务侧监听由驱动 abort 时自行摘除（`blockingCatalog` 断言 0）。

### 4. F3 有界性

- **外围不再无界**：`runEsptool` 的 `streamedStdout/streamedStderr` 改用 `createBoundedText(64 KiB)`，`onStdout/onStderr` 每块照常转发；空输出回填语义不变（runner 空 stdout/stderr 时用尾巴补）。
- **同口径**：`STREAM_TAIL_CHARS=64*1024` 与内层 `defaultProcessRunner` 的 `append`（`flash-tool.js:1003` 的 `slice(-64*1024)`）一致（测试断言 `STREAM_TAIL_CHARS===64*1024`）。
- **探针增量提取**：`createProbeFieldScanner` 按行推进、跨 chunk 半行留 ≤8 KiB、首命中即记；`runProbe` 改为边流边喂，runner 只回静态输出时补喂；字段在输出开头也不丢（`flash-output-bounds` #2 用 240 KiB 噪声在前、字段在头；独立 16 MiB 探针仍命中）。
- **计数语义**：`outputOmittedChars = 外围尾巴省略 + 回包 8 KiB 尾巴省略`；`outputStreamRetainedChars` 仅在流式被外围裁掉时给出（两流合计）。`flash-output-bounds` #1–#4 + 独立 16 MiB 探针（`forwarded−2×8192` 精确相等、每流 8 KiB、两流合计 131072）。
- **测试真实性**：大输出（240 KiB 流式、空 stdout）走真 `createSerialFlashTool.execute`；小输出/跨 chunk 字段走真 tool；静态大输出也走真 tool；空 stdout 回填与实时 output 块边界均断言。仅第 1 条是辅助函数单测，其余 4 条为真实调用路径。

### 5. 契约与兼容

- **41 公开动作**：`host/protocol.js` 仅新增常量/两个 `TIMEOUTS`，`ACTION_LIST`/`ACTION_NAMES` 未改；`host/mcp-face.js` 未改；`host-contract`/`mcp-face`/`client` 相关测试全绿。
- **12 MCP 工具/描述/schema**：`host/mcp-face.js` diff 0 行；全量中 mcp-face 测试全绿。
- **CLI/UI**：`scripts/`、`client-src/` 未改；`client.js` 仅 `host/protocol.js` 生成区机械重建（22 行常量），`node scripts/build-client.mjs` 输出「already up to date」且 `git diff --exit-code client.js` 零漂移；`client-src: client.js generated regions match…` 绿。
- **错误码族**：未新增码/前缀（见 §2）；`host-contract` 的码集合守卫绿。
- **数据格式**：RPC 请求体仍 `{action, params, client}`（`shell-rpc-cancel` #6 断言三键）；新头缺省时旧调用方正常；结果信封不变，新增字段只在取消/截断路径。
- **既有测试改动无放软**：仅 `test/host-contract.test.mjs`（flash `exec` 第二参数键集更新为 `{cancelRequested, operationId, scope, signal}` 并新增 `cancelRequested()` 断言）与 `test/host-rpc.test.mjs`（`ctx.signal` 从「undefined 占位」改为「必须是真 AbortSignal」并断言未中止）——均为加严/适配，无删除用例、无跳过、无 `.skip/.only`；157→161 个测试文件（+4 新文件），修改文件内 `test()` 增删为 0。

### 6. 独立变异（≥3 组，全部自己动手）

见下节。

### 7. 独立全量

见下节。

### 8. 边界

- 无 push/PR：`git branch -r --contains 4e1d8d2` 为空。
- 未动 1B WIP（`arch-v1-batch1b`/`seasnake`）/设备/安装/真实目录：diff 仅上述 21 文件。
- 编码守卫：全量中 `encoding` 6 条绿（新文件无 BOM、被跟踪文本 LF、`build-client` 显式 utf8）；新文件逐个 `grep CRLF` 无命中；`git diff --check 503d1cd..4e1d8d2` 无输出。
- 被审工作区 `thresher`：HEAD `4e1d8d2`，`git status --porcelain` 为空。

## 四、独立变异（9 组，含 1 个覆盖探针，全部自己动手）

方法：在 `thresher` 工作区逐组注入 → 跑对应定向用例（超时类用 `--test-timeout` 防挂死）→ `git checkout -- <file>` 还原 → md5 对齐 → 还原后复跑绿。被审工作区未留改动。

| # | 变异点 | 注入 | 红证（实测） | 还原 |
|---|---|---|---|---|
| M1 | 去掉 signal 传递 | `host/actions.js` context `signal: operation.signal` → `signal: undefined` | `host-rpc.test.mjs`：`ports.list returns…` 红（`AssertionError: ctx.signal 必须是真实的 AbortSignal`）；`operation-lifecycle` 前 3 条 8s 超时红（取消/期限到不了服务） | md5 `a407db2…`；31/31 绿 |
| M2 | 去掉 deadline | `host/operation-registry.js` 期限计时器分支 `deadlineAt !== null` → `… && false` | `operation-lifecycle` #1 立即红（stats `timers` 期望 1 实际 0）；#3 期限用例 8s 超时红 | md5 `767f1ac…`；7/7 绿 |
| M3 | 烧录取消粗暴中断 | `host/actions.js` `FINISH_OPERATION_ACTIONS` 去掉 `ACTION_NAMES.SERIAL[4]`（`serial.flash` 变 abortable） | `operation-lifecycle` #4 红：`信号在写闪存期间不能中止（不 kill esptool）` | md5 `a407db2…`；7/7 绿 |
| M4 | F3 恢复无界 `+=` | `host/flash-tool.js` `createBoundedText.push` 去掉截断/省略逻辑（纯追加） | `flash-output-bounds` #1 红（`保存上限就是 64 KiB`）、#2 红（真实 `tool.execute`：`外围真正保存的只有 64 KiB 尾巴（无界 += 变异会在这里变成输出总量）`） | md5 `bf7fae8…`；5/5 绿 |
| M5 | 登记表去掉参数摘要校验 | `host/operation-registry.js` 两处 `live/known.owner !== owner \|\| …digest !== digest` 去掉 digest 条件 | `operation-lifecycle` #1 红（同号改参被重放，期望 `session/validation-failed`） | md5 `767f1ac…`；7/7 绿 |
| M6a | 终态不落最终结果（单次终态落错） | `host/actions.js` 在 `finalResultOf` 前后各 settle 一次（raw → final） | `operation-lifecycle` #1、#3 重放 `deepEqual` 红（保留的是覆盖前 raw 失败，与调用方拿到的取消/期限信封不一致） | md5 `a407db2…`；7/7 绿 |
| M6b | 去掉单次 settle 幂等守卫（覆盖探针） | `host/operation-registry.js` `settle` 去掉 `if (record.settled) return;` | **仓库定向 7/7 仍绿**（未锁住，见非阻断 §3）；独立探针 `/tmp/verify-1b.mjs` 该项红（第二次 settle 覆盖了第一次终态） | md5 `767f1ac…`；7/7 绿、探针 17/17 |
| M7 | 去掉 MCP cancel 传播 | `mcp/proxy.mjs` `notifications/cancelled` 不再 `controller.abort()` | `mcp-cancel-deadline` #4 4s 超时红（取消到不了在飞调用） | md5 `cf51076…`；4/4 绿 |
| M8 | 去掉壳主进程期限 | `shell/main.mjs` 不创建 `deadlineTimer` | `shell-rpc-cancel`「the RPC deadline aborts a hung call…」4s 超时红 | md5 `69e9126…`；6/6 绿 |

独立探针另覆盖（`/tmp/verify-1b.mjs`，17/17）：settle 两次保留第一次、`operationDigest` 键序无关/值敏感、owner 不同拒绝、cancel 后 timer/listener 立即回零、settle 后 cancel 不复活、finish 不 abort、oversize 标记、LRU=3、忽略 signal 处理器行为、预取消外部信号、`createBoundedText` 数学、`STREAM_TAIL_CHARS=64 KiB`。

## 五、独立全量

- **命令**（WSL，`thresher` worktree；与 `npm test` 脚本同一命令行）：
  ```sh
  export GIT_DIR=/mnt/c/Users/Administrator/Documents/projects/dsh-io-workbench/.git/worktrees/thresher
  export GIT_WORK_TREE=/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/thresher
  cd "$GIT_WORK_TREE" && node --test --test-isolation=none "test/*.test.mjs"
  ```
- **结果**：`tests 1808 / pass 1791 / fail 7 / skipped 10`，`EXIT=1`，耗时约 5:45。
- **7 红名单（与基线/自测逐条一致，无新增红）**：
  1–4. `test/ensure-electron.test.mjs` 4 条：`版本一致 + 二进制在 → 不调用安装，结果 ok`、`dist/version 缺失但包版本对 → 调一次 install.js，装后复验通过`、`已装 45.7.0 / 固定 44.12.2 → npm install --no-save --ignore-scripts electron@44.12.2，旧 dist 不算就绪`、`重装后版本仍不对 → 结果失败，原因含实际版本与固定版本`；
  5–6. `test/host-composition.test.mjs`：`composition: every registered action reaches a real dependency (no *-unavailable)`、`composition: profiles, guard and log settings are real files, not placeholders`；
  7. `test/intermittent-tools.test.mjs`：`serial_session open forwards presence options and permits an intermittent open without portPath`。
- **delta 复算**：基线 `main` @ `503d1cd`（独立 worktree `review-1b-baseline`，同命令）`tests 1786 / pass 1769 / fail 7 / skipped 10`；本批 `1808/1791/7/10` ⇒ **delta +22 / +22 / 0 / 0**。新增恰为 4 个新文件：`operation-lifecycle` 7 + `shell-rpc-cancel` 6 + `mcp-cancel-deadline` 4 + `flash-output-bounds` 5 = 22（修改的两个既有测试文件只改断言，`test()` 增删为 0）。
- **定向**：`flash-output-bounds` 5/5；`operation-lifecycle + shell-rpc-cancel + mcp-cancel-deadline` 17/17；合计 22/22 绿。
- **编码/契约守卫**：`encoding` 6 条绿、`architecture` 全绿、`client.js generated regions match their client-src sources` 绿。

## 六、未验证 / 边界

1. **真实设备/esptool**：未接板、未跑 esptool；F3 的 64 KiB/8 KiB/省略计数是夹具与独立探针（240 KiB 与 16 MiB 流式）结论，未测真实输出量/峰值 RSS/GC。
2. **真实 Electron 窗口/IPC 时序**：取消链用假 `ipcMain`/`ipcRenderer`/bridge 与计数 signal 验证；未验证真实 IPC 队列中 `invoke` 与 `send('skylight:rpc-cancel')` 的先后、窗口重载竞态，也未启动真实窗口看 UI 呈现。
3. **Electron 44 内 Node 的 `AbortSignal.any`/`timeout`**：MCP 侧在 Node 24 验证；壳内未单跑该路径。
4. **忽略 signal 的强制终态**：未实现（设计口径为等待驱动确认），见非阻断 §1；直接 HTTP 无期限调用方会残留等待。
5. **期限/断连竞态**：真实链 5 次中 1 次 `caller`，未做逐毫秒压测；非阻断 §2。
6. **端到端操作号查询**：渲染层拿不到 operationId，未验证「按操作号查询」的 UI 路径（机制在 dispatcher 层有测）。
7. **MCP `/mcp` HTTP 取消**：只吸收 `notifications/cancelled`，不支持跨请求取消在飞调用；未测该场景（stdio 代理已测）。
8. **host.shutdown finish**：无阻塞关闭用例（自测 §5-7 已披露）。
9. **变异范围**：只做列明的 8 组注入 + 1 个覆盖探针（共 9 组），未对全量 1808 项逐项变异。

## 七、交回摘要

独立复核确认 F2 取消链四段（preload → 壳主进程 → HTTP 头 → dispatcher/驱动）与 MCP deadline/`notifications/cancelled` 均有真实现与用例，操作登记表（进行中/已知终态/参数摘要/归属、统一 `session/aborted`、单次终态、`finish` 安全收尾）与 F3 有界输出（64 KiB 尾巴、增量探针、`outputOmittedChars`/`outputStreamRetainedChars`）按声明工作；9 组独立变异（含 1 个覆盖探针）中 8 组按预期红、M6b 为已披露的覆盖缺口，还原后全绿；独立全量 `1808/1791/7/10`，基线 `503d1cd` 复算 `1786/1769/7/10`，delta `+22`，7 红名单不变。**结论 🟢 通过**；非阻断项集中在「忽略 signal 处理器无强制终态（调用方侧有期限兜底）」「期限/断连同刻的终态归属竞态」「single-settle 守卫无直接用例」及若干文档/端到端接线观察，建议后续卡处理，不影响本轮放行。报告仅新增于 `review-arch-tech-stage1b`（从 `main 503d1cd` 检出），被审 `arch-tech-stage1b @ 4e1d8d2` 工作区干净、未改动。
