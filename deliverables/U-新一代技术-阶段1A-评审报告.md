# U-新一代技术 阶段 1A：F1 身份与权限 + 1A N1/N2/N3 独立红线评审报告

- **评审对象**：`arch-tech-stage1a` @ `1f60df93b653da8c325b8fda8c68c9330db87ee7`（父/基线 `main` @ `d62caf5af96cd79d01db86686a6f7f5527a98031`），diff 19 文件 `+1645/−103`（新增 `host/client-identity.js`、`test/client-identity.test.mjs`、`test/device-hardening.test.mjs` 与 1A 自测记录；改 9 个源码文件与 7 个既有测试）。
- **评审分支**：`review-arch-tech-stage1a`（从 `main` `d62caf5` 检出，仅新增本报告）。`git merge-base main review-arch-tech-stage1a` = `d62caf5af96cd79d01db86686a6f7f5527a98031`。
- **评审日期**：2026-12-17。**只审不改**：未改业务代码；变异均在 `/tmp/mut-waspfish`（由 `git archive 1f60df9` 生成）执行并还原，被审工作区 `waspfish` 全程 `git status` 干净。
- **评审方式**：逐 hunk 读 diff 与完整上下文；定向新测；独立复现边界脚本；隔离副本变异；独立全量 `npm test`。

## 结论

**🔴 不通过（阻断 1 组，可稳定复现）。**

F1 身份裁定（root 才能 `shell`、项目令牌取登记 kind、body `client.kind` 仅展示、能力驱动的 `shutdown`/`ssh.write`/`ssh.interrupt`/审计/`writeTerminalInput`）未发现绕过；公开 41 动作、12 MCP 工具/描述、CLI/UI、错误码族、数据格式均未变；全量测试 1780/1763/7/10 与自测一致。**阻断集中在 1A N2/N1 的设备绑定/控制权限裁定**：`device-identity` 多值冲突或多台同值在用户绑定路径（`addEndpoint` 的 `user-binding` 线索、`bindDevice(userConfirmed:true)`）可绕过冲突判定，得到 `confirmed` + `deviceState().control.allowed===true`，且前两种复现中 `requireControl()` 直接放行控制。

**对「权限裁定哪处写错，哪条用例会红？」的直接回答：**

- **写错处**：`host/device-service.js:144-150`（`addEndpoint` 只要命中 `user-binding` 就跳过冲突检查）、`host/device-service.js:310-341`（`bindDevice` 的 `identityConflict` 只看本次传入 `evidence`，不看端点既有 `bindingEvidence`；`durableMatch` 不检查多设备唯一匹配）、`host/device-service.js:720-725`（`requireControl` 的 `valid` 用 `userBindingValid` 短路，未检查线索冲突）。这与同文件 `#resolveEndpointBinding` `:261-266` 自己写死的「冲突判定先于用户绑定」以及自测记录 §1.2「冲突判定先于用户绑定，避免冲突线索被旧绑定掩盖」相矛盾。
- **哪条用例会红**：**当前 `1f60df9` 的新增 14 条用例不会红**——`test/device-hardening.test.mjs` 的 N2 用例只覆盖了 `observeEndpoint` 冲突与「`bindDevice` 本次传入冲突证据」；它没有覆盖「端点已有冲突线索 + `bindDevice(userConfirmed:true)`」「`addEndpoint` 的 user-binding 线索 + 双 `device-identity`」「`bindDevice` 传入被两台设备共享的单个身份值」。把下方 R1/R2/R3 的负向断言补进 `N2` 用例（或新增同类用例）在 `1f60df9` **必红**：期望 `ambiguous`/`device/ambiguous`/`control.allowed===false`，实际分别为 `confirmed`/`ALLOWED:confirmed`/`control.allowed===true`。

## 一、阻断（可复现）

### 阻断 B1（高）：N2 的 `device-identity` 冲突/多匹配在 `addEndpoint` / `bindDevice` / `requireControl` 的用户绑定路径被绕过

**影响**：N1/N2 的核心承诺是「证据冲突或多台同值不能得到 `confirmed`，不能放行依赖确定身份的控制」。当前以下三条路径可得到 `confirmed`，其中 R1/R2 连控制前复核 `requireControl()` 也放行（返回 `ALLOWED:confirmed`）；R3 在 `bindDevice` 后、`requireControl` 前 `deviceState().control.allowed===true`（`requireControl` 才把它降级并拒绝）。批次 2 一旦把控制接到 `deviceState`/`requireControl`，会按错误身份状态放行。

**涉及代码**：

- `host/device-service.js:144-150`：`valid = device !== undefined && (hasUserBindingEvidence(...) || #identityMatchesDevice(...))`；命中用户线索时 `if (!valid)` 的冲突判定根本不会执行。
- `host/device-service.js:310-341`：`identityConflict` 只从本次 `clues` 计算；端点既有 `bindingEvidence` 中的两个不同 `device-identity` 被 `mergeClues` 原样保留；`userConfirmed===true && !identityConflict` 写入 `#userBindings` 并把 `binding` 置 `confirmed`。此外 `durableMatch` 只检查目标设备是否含该身份值，不检查项目内是否有多台设备同值。
- `host/device-service.js:720-725`：`valid = device !== undefined && (userBindingValid || #identityMatchesDevice(...))`；`userBindingValid` 为真时直接跳过冲突/多匹配复核。
- 对照：`host/device-service.js:261-266` 的 `#resolveEndpointBinding` 明确先判 `identityValues.length > 1 → ambiguous`，再判用户绑定，证明上述绕过是路径不一致而非设计口径。

**独立复现（在 `arch-tech-stage1a` @ `1f60df9` 上直接运行；脚本未改仓库）**：

```js
// 公共夹具：projectKey='project-a'，T=1760000000000，S=project scope，probe=available、target=reachable。
// R1：先让端点带两条不同 device-identity 线索（observeEndpoint 会判 ambiguous），再 bindDevice(userConfirmed:true)
const r1 = s.bindDevice({ scope: S, deviceId: 'board-1', endpointIds: ['serial:X'], userConfirmed: true, at: T });
// R2：addEndpoint 直接给 confirmed，同时带 user-binding 线索与 ID-1/ID-2 两条 device-identity
const r2 = s.addEndpoint({ projectKey: P, endpointId: 'serial:Y', kind: 'serial', locator: 'COM2',
  binding: 'confirmed', deviceId: 'board-1',
  bindingEvidence: [
    { kind: 'user-binding', value: 'board-1', source: 'user' },
    { kind: 'device-identity', value: 'ID-1' },
    { kind: 'device-identity', value: 'ID-2' },
  ], present: true, observedAt: T });
// R3：两台设备共享 ID-DUP，bindDevice 传入匹配的单个 device-identity 证据
const r3 = s.bindDevice({ scope: S, deviceId: 'board-1', endpointIds: ['serial:Z'],
  evidence: [{ kind: 'device-identity', value: 'ID-DUP' }], at: T });
```

实测输出（结构化结果见评审过程日志）：

```json
{"case":"R1.bindDevice_userConfirmed_over_conflicting_clues","bindBinding":"confirmed","stateBinding":"confirmed","controlAllowed":true,"requireControl":"ALLOWED:confirmed","evidence":["device-identity:ID-1","device-identity:ID-2","user-binding:board-1"]}
{"case":"R2.addEndpoint_user_clue_over_conflicting_identity","bindBinding":"confirmed","stateBinding":"confirmed","controlAllowed":true,"requireControl":"ALLOWED:confirmed","evidence":["user-binding:board-1","device-identity:ID-1","device-identity:ID-2"]}
{"case":"R3.bindDevice_duplicate_identity_value","bindReturned":"confirmed","stateBeforeControl":"confirmed","controlAllowedBeforeControl":true,"requireControl":"REJECTED:device/ambiguous","stateAfterControl":"candidate","evidence":["session-port:COM3","device-identity:ID-DUP"]}
```

**期望**：R1/R2 在绑定完成时就应为 `ambiguous`（`deviceId:null`）、`control.allowed===false`，`requireControl` 抛 `device/ambiguous`；R3 `bindDevice` 不应返回/写入 `confirmed`（多台同值应直接 `ambiguous`；不应只在后续 `requireControl` 才降级）。

**修复方向（供返工参考）**：把「线索中存在 >1 个不同 `device-identity`」作为 `addEndpoint`/`bindDevice`/`requireControl` 的先决拒绝条件（先判冲突再判用户绑定，与 `#resolveEndpointBinding` 一致）；`bindDevice` 对唯一身份值用 `#identityMatchCount`/`#identityMatchesDevice` 检查项目内唯一匹配；`requireControl` 复核用户绑定分支时同样检查端点 `bindingEvidence` 无冲突。并补 R1/R2/R3 三条回归断言。

## 二、非阻断

1. **测试覆盖缺口（N3 复核绑定证据）**：隔离副本中把 `requireControl` 的确认证据复核分支 `host/device-service.js:726-739` 的 `if (!valid)` 改为恒不进入后，`test/client-identity.test.mjs` + `test/device-hardening.test.mjs` + `test/device-model.test.mjs` 仍 **32/32 全绿**（`M6`）。说明现有用例没有独立锁住「`requireControl` 复核绑定证据」这条新语义；请随阻断修复补一条「确认端点证据失效/冲突时 `requireControl` 拒绝并降级」的用例（R1/R2 修复后正好可作为其前置）。
2. **测试覆盖缺口（N3 组合根接线）**：删除 `app/services.mjs:199` 的 `devices.attachSessionService(serial)` 后，`test/device-hardening.test.mjs` + `test/device-model.test.mjs` + `test/device-actions.test.mjs` 仍 **30/30 全绿**（`M7`）——N3 测试是手动调用 `devices.attachSessionService(serial)`，没有验证生产组合根真的接上。建议加一条经 `createHostServices` 的会话关闭/断开联动断言。
3. **名单同步与事件接线的 presence 口径不一致（低）**：`host/device-service.js:376` 的 `present` 只把 `presence==='offline'`、`state==='closed'|'error'` 当作离线；`attachSessionService` `:478` 把 `presence==='ambiguous'|'suspended'` 也视为断开。若事件丢失、仅靠 `listSessions` 名单同步遇到 `ambiguous`/`suspended`，端点仍会被当 `present:true`（可能保留旧确认）；建议统一两者的 presence 判据或在文档明确名单路径只依据 `offline`/`closed`/`error`。
4. **既有未改观察（非本批引入）**：`app/main.mjs:355` 的 `recordAudit` 仍硬编码 `{ kind:'shell', pid: process.pid }`。当前 `host.shutdown` 只可能由验证后 root shell 触发，故现有路径与人类身份一致；但若以后增加非人类关闭入口，该行会把 actor 记成 human。本批 diff 未触碰此行，列为后续观察项。

## 三、逐项核对

### 1. F1 身份裁定

| 项 | 结论 | 证据 |
|---|---|---|
| `effectiveKind` 只来自验证后的 token record/能力 | ✅ | `host/client-identity.js:60-93`：root 分支需 `scope.level==='global' && record==null`；项目分支 `kind = record.kind`；`claimedKind` 只进 `displayKind`。dispatcher `host/actions.js:2036-2038` 只在 `authorize()` 之后调用，`null` 一律 `host/unauthorized`。 |
| root 才能认 `shell` | ✅ | root 分支：`claimedKind==='shell'` → `HUMAN_CAPABILITIES`；项目记录：`record.kind==='shell'` 直接返回 `null`（`:83`）；`capabilitiesForKind('shell',{root:false})` 也只回 `AGENT_CAPABILITIES`（`:51-53`）。`ROOT_SHELL_IDENTITY` 仅主机内部 `app/main.mjs:883` 使用，无请求路径可注入。 |
| 项目 token 取登记 kind 而非 body；body kind 仅展示 | ✅ | `:84-92`；全仓 grep `client.kind` 仅剩 `actions.js:2006` 形状校验、`:2036` 作为 `claimedKind` 传入展示、`host-audit` 读已验证 kind、CLI/壳请求侧构造与注释；无权限/守卫读取 body kind。 |
| `host.shutdown` | ✅ | `host/actions.js:787-798` 只认 `ctx.capabilities?.shutdownHost===true`；`app/main.mjs:194-200` 同一能力判据；`app/main.mjs:690` 绑定只传 `identity`；`host-lock`/`client-identity` 覆盖自报 `{kind:'shell'}` 被拒与 root shell 正常受理。 |
| `ssh.write` | ✅ | `host/actions.js:1424-1428` 人工分支只认 `humanTerminalInput`，agent 分支保持 `session.write(...,{source:'agent',actor:'agent'})`；项目 cli/mcp 伪报 shell 进 agent 分支有矩阵断言。 |
| `ssh.interrupt` | ✅ | `host/actions.js:1586-1591` 以 `humanTerminalInput` 判 `agentSide`，不再看 body kind。 |
| Agent 写入审计 | ✅ | `host/actions.js:1323-1353`：`recordAgentWriteAudit` 只认 `capabilities.agentWriteAudit===true`（root shell 有 `agentWriteAudit:false`，不写；项目伪报 shell 仍写）；`auditClient` 的 `kind` 取 `identity.kind`，`name`/`pid` 只作展示标签。 |
| `SerialLogService.writeTerminalInput` | ✅ | `host/serial-service.js:1198-1213` 必须收到 `capabilities.humanTerminalInput===true`，否则抛既有域码 `host/unauthorized`（`serviceErrorCode` 认 `host/` 族，无新码）；通过后强制 `source/actor='human'`；额外 options 不再能覆盖 `source/actor`。 |
| `ssh-guard-audit` 审计 | ✅ | `host/ssh-guard-audit.js:84-95` `kind: ctx.identity.kind`，展示 `name/pid` 仍来自请求体且仅展示；审计字段/`details` 白名单未变。 |
| `device-actions` 审计 | ✅ | `host/device-actions.js:149-159,217` 同一张字段表，`kind: ctx.identity.kind`；其余 3 个内部动作无客户端身份权限读取。 |
| 通道/来源元数据 | ✅ | `runSerialOpen` `:1012`、`runSshOpen` `:1390` 的 `channel` 改为 `channelOf(ctx.identity.kind)`；root shell→panel，项目伪报 shell→cli/tool。 |
| 错误码族/审计形状 | ✅ | 未新增码/字段：用到既有 `host/human-only`、`host/unauthorized`、`device/ambiguous`、`device/stale`、`device/target-absent`；`host/host-audit.js` 12 字段与 `HOST_AUDIT_DETAIL_KEYS` 未改。 |

### 2. 伪报 shell 与权限矩阵

- `test/client-identity.test.mjs` 独立单跑 **8/8 通过**，`test/device-hardening.test.mjs` 独立单跑 **6/6 通过**。
- 项目 cli/mcp 令牌伪报 `client.kind:'shell'`：`host.shutdown` → `host/human-only` 且不推进 `stopping`；`ssh.write` 不进人工 `writeTerminalInput`（`humanWrites.length===0`），走 agent 守卫/审计；`ssh.interrupt` source=`agent`；`serial.open` channel=`cli`/`tool`；`ssh.open` 同源；审计 `clientKind` 为登记 kind `cli`/`mcp`、`actor='agent'`、展示 `name` 保留。
- root shell 正常路径：`host.shutdown` 受理、`ssh.write` 带 `capabilities` 进人工分支、审计不写，无回归。
- 伪造/未知/已撤销/缺失 token、参数形状错误、mcp 项目提示收紧：既有 `client-registry`/`host-scope` 测试全绿；`test/host-scope.test.mjs` 全绿。

### 3. N1 / N2 / N3

- **N1**：`addEndpoint` 对无证据 `confirmed` 降级 `candidate`、不匹配身份证据降级 `candidate`、唯一匹配 `device-identity` 或用户绑定线索可 `confirmed` (`device-service.js:132-168`)；`device-hardening` N1 通过。**⚠️ 带 `user-binding` 线索同时含多条冲突 `device-identity` 时跳过冲突检查 → 阻断 B1(R2)**。
- **N2**：`durableIdentityValuesOf` (`host/device-model.js:439-448`) 返回多个不同值；`#resolveEndpointBinding` 多值→`ambiguous`、唯一值匹配多台→`ambiguous` (`:261-292`)；`bindDevice` 传入证据自身多值→`ambiguous` (`:310-341`)；对应 N2 用例通过。**⚠️ `bindDevice(userConfirmed)`/`addEndpoint(user clue)`/`requireControl(userBindingValid)` 绕过冲突与多台同值 → 阻断 B1(R1/R2/R3)**。
- **N3**：
  - 接线：`host/serial-service.js:330-345,1632-1676` 发 `onSessionEnd`/`onSessionPresence`；`host/device-service.js:463-500` `attachSessionService` 订阅并在离线/错误/ambiguous/suspended 时调用 `handleSessionDisconnected`；`host/device-service.js:406-443` `observeSession` 识别离线投影并沿 `#sessionEndpoints` 置端点 offline；`app/services.mjs:199` 生产组合根已接 `devices.attachSessionService(serial)`，`dispose` 调用 `devices.dispose()`；`#syncSessions` (`:617-640`) 仅在给了数组名单时推断消失会话（`sessionsOf` 拿不到名单返回 `undefined`，不会误判全关）。`disconnectDevice` (`:579-597`) 置全部端点 offline、`binding:'offline'` 并调用 `StateProjection.disconnect()` 保留 `lastObservation`；重现时代次 `generation+1`、旧用户绑定因 generation 不符降级 `candidate`。三条 N3 用例通过。
  - `requireControl` (`:705-780`)：现状重取、非 confirmed 按 `control.code` 拒绝；逐 confirmed 端点复核证据、失败降级并抛 `device/ambiguous`；`generation`/`expectedGeneration` 不符抛 `device/stale`；`target` 非 `reachable` 时 `absent`→`device/target-absent`、unknown/stale→`device/stale`。代码路径符合任务口径。**⚠️ 用户绑定短路冲突检查 → 阻断 B1**；复核证据分支无独立测试锁（M6）；存在 `presence` 口径不一致（非阻断 §2-3）。

### 4. 兼容性、范围与既有测试改动

- diff 仅 19 文件、`+1645/−103`；`git diff d62caf5 1f60df9 -- host/mcp-face.js host/protocol.js shell client-src client.js mcp scripts package.json build` 为 **0 行**；未改 `host/mcp-face.js`、41 公开动作表、12 MCP 工具/描述、CLI、UI、协议版本、错误码族、审计字段、数据格式；未触碰 1B WIP（`seasnake`/`arch-v1-batch1b`）与安装版/打包产物。
- 既有测试改动逐条审过，均为适配新身份/断连语义，**未发现放软**：
  - `test/host-lock.test.mjs`：shutdown 调用改用 `ROOT_SHELL_IDENTITY`，并**新增**自报 `{kind:'shell'}` 被拒断言（加强）。
  - `test/host-scope.test.mjs`：项目 mcp 令牌的 `host.status`/`sessions.list` 请求补匹配的 `projectKey` 提示；`logs.prune` 作用域用例把令牌登记 kind 改为 `cli` 以保留「非 mcp 不需提示」的原测试意图（越权提示仍由 `authorize` 拒绝，mcp 策略另有新用例覆盖）。
  - `test/device-model.test.mjs`：在 `requireControl` 成功断言前补 `probe=available`/`target=reachable` 观测（新增的 target 可达前置）。
  - `ssh-terminal-{input-arbiter,performance,service,stream}.test.mjs`：直接调服务 `writeTerminalInput` 的用例显式传 `{capabilities: HUMAN_CAPABILITIES}`，对应该服务新的人机能力门槛；无断言删除/跳过。
- 无删除用例、无改跳过、无新增 `test.skip`。

## 四、独立变异（≥3 组，全部自己动手）

方法：`git archive 1f60df9` 解到 `/tmp/mut-waspfish`（node_modules 软链），逐组改源码 → 跑 `test/client-identity.test.mjs` + `test/device-hardening.test.mjs`（共 14 用例）→ `cp` 备份还原 → `sha256sum` 对齐（`RESTORE_MATCH`）→ 还原后 14/14 绿。被审 `waspfish` 未改、`git status --short` 为空。

| # | 变异点 | 注入 | 结果（红证） | 还原 |
|---|---|---|---|---|
| M1 | 改回 body kind 决定 effectiveKind | `host/client-identity.js` 项目分支 `kind = claimedKind`、`root/capabilities` 按 claimedKind shell 给人类能力 | **红 5/14**：`identity: verified token record...`、`F1: project token faking shell...`、`F1 permission matrix...`、`F1: MCP policy uses verified kind...`、`F1: audit keeps verified actor/kind...` | 还原后 14/14 绿 |
| M2a | 项目令牌伪报 shell 放行（ssh 人工分支） | `host/actions.js` `runSshWrite` 判据改回 `ctx.client.kind === 'shell'` | **红 2/14**：`F1: project token faking shell...`、`F1 permission matrix...` | 还原 |
| M2b | 项目令牌伪报 shell 放行（shutdown） | `app/main.mjs` `createHostShutdown.request` 判据改回 `caller?.kind !== 'shell'` | **红 1/14**：`F1: host.shutdown human-only guard is capability-based...` | 还原 |
| M3 | 去掉 confirmed 证据检查（N1） | `host/device-service.js` `addEndpoint` `if (endpoint.binding === 'confirmed')` → `if (false && ...)` | **红 1/14**：`N1: addEndpoint confirmed requires evidence...` | 还原 |
| M4 | 去掉断连接线（N3） | `host/device-service.js` `observeSession` `tracked.add(key)` → `void key` | **红 3/14**：`N3: session close event...`、`N3: session disappearing...`、`N3: serial presence offline event...` | 还原 |
| M5 | 去掉 requireControl target 复核（N3） | `host/device-service.js` `if (target?.value !== 'reachable')` → `if (false && ...)` | **红 1/14**：`N3: requireControl re-checks generation and target reachability...` | 还原 |
| M6（覆盖探针） | 去掉 requireControl 确认证据复核 | `host/device-service.js` `if (!valid)`（`:726`）→ `if (false && !valid)` | **绿 32/32（未锁住，见非阻断 §2-1）** | 还原 |
| M7（覆盖探针） | 去掉组合根 N3 接线 | `app/services.mjs:199` 删除 `devices.attachSessionService(serial)` | **绿 30/30（未锁住，见非阻断 §2-2）** | 还原 |

说明：M6/M7 是覆盖探针，不计入「对应测试必须红」的红证；M1–M5 覆盖任务卡列出的五类要求且全部按预期红、还原后绿。

## 五、独立全量

- **命令**（WSL，worktree 专用 gitdir）：
  ```sh
  export GIT_DIR=/mnt/c/Users/Administrator/Documents/projects/dsh-io-workbench/.git/worktrees/waspfish
  export GIT_WORK_TREE=/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/waspfish
  cd "$GIT_WORK_TREE" && npm test
  ```
- **结果**：`tests 1780 / pass 1763 / fail 7 / skipped 10`，`EXIT=1`，耗时约 4 分多钟，与自测记录一致。
- **7 红名单**（与自测记录/阶段 0 基线一致，无新增红）：
  1–4. `test/ensure-electron.test.mjs` 4 条：`版本一致 + 二进制在 → 不调用安装，结果 ok`、`dist/version 缺失但包版本对 → 调一次 install.js，装后复验通过`、`已装 45.7.0 / 固定 44.12.2 → npm install --no-save --ignore-scripts electron@44.12.2，旧 dist 不算就绪`、`重装后版本仍不对 → 结果失败，原因含实际版本与固定版本`（环境 `npm.cmd ... ENOENT`）。
  5. `test/host-composition.test.mjs`：`composition: every registered action reaches a real dependency (no *-unavailable)`（既有行 `test/host-composition.test.mjs:221` 的项目 mcp 请求缺 `projectKey` 提示，基线即红）。
  6. `test/host-composition.test.mjs`：`composition: profiles, guard and log settings are real files, not placeholders`（`spawn udevadm ENOENT` 环境红）。
  7. `test/intermittent-tools.test.mjs`：`serial_session open forwards presence options and permits an intermittent open without portPath`（既有参数漂移基线红）。
- **delta 复算**：基线（阶段 0 / main `d62caf5`，测试文件未变）`1766/1749/7/10` → 本批 `1780/1763/7/10`，总数 **+14**、通过 **+14**、失败 **+0**、跳过 **+0**；新增恰为 `client-identity` 8 + `device-hardening` 6 = 14。
- **定向**：`node --test test/client-identity.test.mjs` → 8/8；`node --test test/device-hardening.test.mjs` → 6/6；`client-identity + device-hardening + device-model + device-actions` 合并 → 38/38。
- **编码守卫**：全量中 `test/encoding.test.mjs` 6/6 全绿（含新文件无 BOM、全部被跟踪文本 LF、`build-client.mjs` 显式 utf8）；`git diff d62caf5 1f60df9 --check` 无输出。

## 六、未验证 / 边界

- **未触碰实机**：未接板、未开关真实串口/SSH、未探针枚举、未安装 OpenOCD、未烧录、未启动真实 Electron 窗口；N3 的断连/状态轴均为假会话 + 真 `SerialLogService`/`DeviceService` 单测结论。
- **未验证安装版与远程状态**：未构建/替换安装包，未 push/开 PR；本地 `refs/remotes` 不含 `1f60df9`，任务卡声明的安装版/1B WIP 未在本次操作中触碰。
- **变异范围**：仅做列明组与探针（M1–M7），未对全量 1780 项逐项变异；阻断 B1 的复现脚本直接运行于 `1f60df9`，非推测。
- **评审边界**：本报告仅新增于 `review-arch-tech-stage1a`，未改被审或任何业务代码；被审 `waspfish` 仍指向 `1f60df9` 且工作区干净。

## 七、交回摘要

独立复核确认 F1 身份裁定、公开契约/冻结面、自测记录数字（全量 1780/1763/7/10、新增 14 用例）与 5 类要求的变异红证均属实；但 1A N2 的「`device-identity` 多值/多台同值 → `ambiguous`」在用户绑定路径有可复现缺口（`bindDevice(userConfirmed)`、`addEndpoint` 带 user-binding 线索、`requireControl` 的 `userBindingValid` 短路），R1/R2 甚至放行 `requireControl`，属阻断。请先修 `host/device-service.js` 并补 R1/R2/R3 回归用例及 `requireControl` 复核/N3 组合根接线测试，再复评放行；连同报告分支 `review-arch-tech-stage1a` 一并交回。

## 八、返工后复核（对象 `e40275e`，2026-12-17）

- **复核对象**：`arch-tech-stage1a` @ `e40275e06cd9062c3d59238ef41296137d170f04`（父 `1f60df9`，基点 `main` @ `d62caf5`），diff 3 文件 `+421/−35`：`host/device-service.js`（+69/−32）、`test/device-hardening.test.mjs`（+257/−0）、自测记录。被审工作区 `waspfish` 干净，`git merge-base main e40275e` = `d62caf5`。
- **复核方式**：独立复跑 R1/R2/R3、M6/M7 及 present 场景；用 `git archive e40275e` 在 `/tmp/mut-rework` 做旧代码回放与变异；独立全量 `npm test`；diff/冻结面/远程引用/编码复查。

### 8.1 最终结论

**🟢 通过（B1 关闭，无新增阻断）。**

B1 的三条用户绑定路径已收口：R1/R2/R3 独立复现均为 `ambiguous`、`deviceId:null`、`control.allowed=false`、`requireControl` 抛 `device/ambiguous`，且**绑定/端点返回时已是 ambiguous**（不是先写 `confirmed` 再由 `requireControl` 降级）。R1/R2/R3/M6/present 五个新增回归在旧实现 `1f60df9` 上为红（7 pass / 5 fail，失败名逐条对应），在 `e40275e` 上 12/12 绿；M6、M7 对应实现被禁用/删除时各自必红，恢复后绿。present 口径已统一：`offline|ambiguous` 断连、`suspended` 保持 present。独立全量 `1786/1769/7/10`，7 红名单与基线逐条相同。

### 8.2 B1 关闭依据（独立复现）

代码入口：`#identityStatus`（`host/device-service.js:185-190`）统一判定「>1 个不同 `device-identity` 值，或唯一值在项目内匹配 >1 台设备」；`addEndpoint`（`:157-166`）先判冲突再看 user-binding；`bindDevice`（`:343-371`）用「端点既有 `bindingEvidence` + 本次证据」的合并结果判定，冲突时直接 `ambiguous`/`deviceId:null` 并清除旧 `#userBindings`；`requireControl`（`:748-773`）的 `userBindingValid` 与最终 `valid` 均先要求 `!status.conflict`；`#resolveEndpointBinding`（`:283-294`）同一判据先于用户绑定。

在 `e40275e` 上直接跑前次评审的 R1/R2/R3（未改仓库）：

```json
{"case":"R1","bindBinding":"ambiguous","bindDeviceId":null,"stateBinding":"ambiguous","controlAllowed":false,"requireControl":"REJECTED:device/ambiguous/binding-ambiguous"}
{"case":"R2","bindBinding":"ambiguous","bindDeviceId":null,"stateBinding":"ambiguous","controlAllowed":false,"requireControl":"REJECTED:device/ambiguous/binding-ambiguous"}
{"case":"R3","bindReturned":"ambiguous","bindDeviceId":null,"stateBeforeControl":"ambiguous","controlAllowedBeforeControl":false,"requireControl":"REJECTED:device/ambiguous/binding-ambiguous"}
```

补充变体也通过：`addEndpoint` 带 user-binding + 单个 `DUP-ID`（两台同值）→ `ambiguous`/`deviceId:null`/控制 false；`bindDevice` 合并既有 `ID-1` 与本次 `ID-2` → `ambiguous`/`deviceId:null`/控制 false。正向对照：单台唯一 `device-identity` 的 `bindDevice` 仍为 `confirmed`、`requireControl` 仍放行，未过度收紧。结论：R1/R2/R3 均不再存在「先 confirmed 再降级」路径。

### 8.3 R1/R2/R3 与 M6/M7 的红绿

- 新增用例：`R1` `test/device-hardening.test.mjs:208`、`R2:242`、`R3:269`、`M6:301`、present `:618`、`M7:667`；`node --test test/device-hardening.test.mjs` → **12/12 通过**。
- 旧实现回放：保留新用例、将 `host/device-service.js` 换回 `1f60df9` 版本 → **7 pass / 5 fail**，失败恰为 `R1`、`R2`、`R3`、`M6`、`N3: presence ambiguity disconnects the device, suspended is still present (list-sync口径)`；说明三条 B1 路径与 M6/present 语义确实由新实现钉住（旧代码的 `M7` 通过，因为 `app/services.mjs` 的接线在 `1f60df9` 已存在，M7 由删除接线变异证明）。
- M6 变异：隔离副本把 `requireControl` 的复核分支 `if (!valid)` 改为 `if (false && !valid)` → **11 pass / 1 fail**，`✖ M6: requireControl rejects and downgrades...`（`Missing expected exception`）；`cp` 还原后 12/12 绿。
- M7 变异：隔离副本删除 `app/services.mjs:199` 的 `devices.attachSessionService(serial);` → **11 pass / 1 fail**，`✖ M7: createHostServices wires session close into devices (composition root attach)`（实际仍 `confirmed`，期望 `offline`）；还原后 12/12 绿。
- 两次还原后 `sha256sum` 与 `git show e40275e:host/device-service.js` / `app/services.mjs` 完全一致；被审 `waspfish` 未注入变异。

### 8.4 present 口径

- 统一判据：`host/device-service.js:47-57` 的 `DISCONNECTING_PRESENCES = ['offline','ambiguous']` / `presenceDisconnects()` / `sessionIsPresent()`；`observeSession`（`:402,429-432`）与 `attachSessionService`（`:501-511`）共用，`suspended` 不再触发断连。
- 新增名单同步用例（`:618`）：`presence:'ambiguous'` → 端点 `offline`、`present:false`、六轴 `target=unknown`、原因 `session-ambiguous`；`presence:'suspended'` → 端点保持 `present`、绑定 `confirmed`、`target=reachable`。
- 事件接线独立脚本复验：`attachSessionService` 收到 `ambiguous` → 绑定 `offline`/控制 false/原因 `session-ambiguous`；`suspended` → 保持 `confirmed`/控制 true；`offline` → `offline`/原因 `session-offline`。既有 `N3: serial presence offline event...` 仍绿。
- 非阻断观察：`ambiguous`/`suspended` 的事件接线没有单独测试用例（新增用例只覆盖名单同步）；两者共用同一 `presenceDisconnects` 判据，且上述独立脚本已验证事件路径行为，建议后续补一条事件级用例作为双保险，不影响本轮放行。

### 8.5 无回归、全量与边界

- **F1 无回归**：`test/client-identity.test.mjs` 独立 **8/8**；`test/device-model.test.mjs` + `test/device-actions.test.mjs` + `test/device-hardening.test.mjs` → **36/36**。F1 的 shutdown/ssh.write/interrupt/审计/writeTerminalInput 文件本返工未改（diff 仅 3 文件）。
- **全量独立复跑**：`npm test` → **1786 tests / 1769 pass / 7 fail / 10 skipped**（`EXIT=1`）；新增 6 条（R1/R2/R3/M6/present/M7），相对 `1f60df9` 的 `1780/1763/7/10` delta **+6/+6/0/0**；相对 main 基线 `1766/1749/7/10` 累计 **+20/+20/0/0**。7 红名单逐条不变：`ensure-electron` 4、`host-composition` 2（含既有 `test/host-composition.test.mjs:221` 项目 mcp 缺 `projectKey` 提示与 `udevadm ENOENT`）、`intermittent-tools` 1。
- **公开面/范围**：`git diff 1f60df9 e40275e -- host/mcp-face.js host/protocol.js shell client-src client.js mcp scripts package.json build` 为 0；41 动作、12 MCP 工具/描述、CLI/UI、错误码族与数据格式未变；`test/device-hardening.test.mjs` 为 `+257/−0`，无既有测试删改/放软。
- **recordAudit 观察项**：`app/main.mjs:355` 仍硬编码 `{ kind:'shell', pid: process.pid }`；`git diff 1f60df9 e40275e -- app/main.mjs` 为空，按“只登记为观察、未改”处理。当前 shutdown 仍只能由验证后 root shell 进入，现有路径与人类身份一致。
- **边界**：`waspfish` HEAD `e40275e` 且 `git status` 干净；`git diff 1f60df9 e40275e --check` 无输出；新/改文件均 UTF-8、无 BOM、LF；本地 `refs/remotes` 不含 `e40275e`，未 push/PR，未触碰实机/安装版/1B WIP。本报告分支仅追加本节，未改业务代码或设计文档。

### 8.6 交回摘要

返工后复核通过：**最终结论 🟢**。B1 关闭（R1/R2/R3 均 `ambiguous`/`deviceId:null`/`control.allowed=false`/`requireControl` `device/ambiguous`，且绑定即降级、无先 confirmed 后降级）；M6/M7 已由新增用例在旧实现/删除接线时钉红、恢复后 12/12 绿；present 口径已统一；全量独立 `1786/1769/7/10`，7 红名单不变，无新增回归。剩余仅非阻断观察：事件接线的 ambiguous/suspended 无独立用例（共用判据且已脚本验证）、`recordAudit` 硬编码未改；建议后续补事件级用例并保留该观察项。报告已追加到 `review-arch-tech-stage1a`，可交回协调方放行。
