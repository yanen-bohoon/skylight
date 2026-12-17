# U-新一代技术 阶段 1A：F1 身份与权限 + 1A N1/N2/N3 —— 自测记录

- **任务**：新一代技术架构阶段 1A（item 100）：F1（P1）身份裁定统一入口 + 1A 评审 N1/N2/N3 与目标复核。
- **返工第 1 轮**：独立红线评审 `review-arch-tech-stage1a` @ `d576b23`（阻断 B1 + 非阻断 M6/M7/present/观察项）；返工详情与证据见 §5。
- **分支 / 基线**：`arch-tech-stage1a`，从 main `d62caf5`（`merge-base main HEAD` = `d62caf5af96cd79d01db86686a6f7f5527a98031`）切出。
- **执行**：架构开发工程师（Orca 派工 `task_69be768b8984`，dispatch `ctx_487acf69514d`），2026-12-17。
- **边界**：未改公开 41 动作、12 MCP 工具/描述（未触碰 `host/mcp-face.js` 及其 900/1200 观察）、CLI、UI、错误码族、数据格式；未新增 MCP 工具；未装工具、未碰真实设备、未安装/打包、未 push/PR；未改 1B WIP（`seasnake` / `arch-v1-batch1b`）。
- **WSL 环境**：本 worktree 的 `.git` 指针指向 Windows 路径；所有 git 命令与测试运行前设置
  `export GIT_DIR=/mnt/c/Users/Administrator/Documents/projects/dsh-io-workbench/.git/worktrees/waspfish`、
  `export GIT_WORK_TREE=/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/waspfish`。

---

## 1. 改动清单（逐项）

### 1.1 F1：身份裁定统一入口

| 位置 | 改法 |
|---|---|
| `host/client-identity.js`（新增，L0） | 新增 `resolveClientIdentity({scope, record, claimedKind})`：root token（`scope.level==='global'` 且 `record===null`）按其声明的种类得到身份（只有它能得到 `shell`/人类能力）；项目令牌的有效种类**恒等于登记记录 `record.kind`**，请求体 `claimedKind` 只留在 `displayKind` 作展示提示，不能获得 `shell`/人类能力。项目记录 `kind==='shell'` 不是 root，解析返回 `null`（dispatcher 拒绝）。导出能力常量 `HUMAN_CAPABILITIES` / `AGENT_CAPABILITIES` / `MCP_CAPABILITIES` 与内部人类身份 `ROOT_SHELL_IDENTITY`。 |
| `host/actions.js:2036` | 鉴权后调用 `resolveClientIdentity` 得到 `identity`；权限/处理器上下文只接收 `identity` 与 `capabilities`（`context()` 同时保留 `client` 仅作展示字段 `name`/`pid`/`displayKind`）。解析失败回 `host/unauthorized`。 |
| `host/actions.js:2043` | mcp 调用收紧判据从 `client.kind === 'mcp'` 改为验证后的能力 `identity.capabilities.mcpProjectHint === true`；登记为 mcp 的项目令牌即使伪报 shell 仍受“项目级令牌 + 匹配 `params.projectKey` 提示”约束。 |
| `host/actions.js:787` | `host.shutdown` 人机守卫改为 `ctx.capabilities.shutdownHost === true`（只 root shell 有）；绑定调用改为传 `{identity, capability, client(展示), reason}`，不再把 body.client 当权限依据。 |
| `app/main.mjs:194` | `createHostShutdown.request(caller, {reason})` 只认 `caller.capabilities.shutdownHost === true`，不再检查 `caller.kind === 'shell'`；所有内部调用（`installShutdownRunner` 补跑）使用 `ROOT_SHELL_IDENTITY`，组合根绑定 `shutdown: ({identity, reason}) => host.shutdown.request(identity, {reason})`。 |
| `host/actions.js:1413` | `ssh.write` 人工分支判据改为 `ctx.capabilities.humanTerminalInput === true`；人工分支调用 `service.writeTerminalInput(sessionId, bytes, {capabilities})`，agent 分支保持 `session.write(..., {source:'agent', actor:'agent'})`（仲裁租约 + 命令守卫）。 |
| `host/serial-service.js:1198` | `writeTerminalInput` 不再默认把调用方当人类：必须收到验证后的 `capabilities.humanTerminalInput === true` 才以 `source/actor='human'` 写入，否则抛 `host/unauthorized`。 |
| `host/actions.js:1582` | `ssh.interrupt` 的 `source` 由 `capabilities.humanTerminalInput` 决定（人类/agent），不再读 `ctx.client.kind`。 |
| `host/actions.js:1323` | `recordAgentWriteAudit` 跳过审计的判据改为 `ctx.capabilities.agentWriteAudit !== true`（即只有验证后的 root shell 人类不写；项目令牌伪报 shell 仍写审计）。 |
| `host/actions.js:1345`、`host/ssh-guard-audit.js:88`、`host/device-actions.js:152` | 审计行 `client.kind` 一律取验证后的 `ctx.identity.kind`（`actor` 因此来自 verified actor）；`client.pid`/`client.name` 保留为可选展示标签，审计 12 字段与白名单不变。 |
| `host/actions.js:1012`、`:1390` | `serial.open` / `ssh.open` 的 `channel` 只由验证后的 `ctx.identity.kind` 推出（`panel`/`cli`/`tool`），项目令牌伪报 shell 不再得到 `panel`（origin=human）。 |
| 其他 | `host/client-registry.js` 未改；令牌/作用域唯一授权点与现有注册/撤销/轮换语义不变。 |

### 1.2 1A N1（`addEndpoint` 无证据不能 `confirmed`）

- `host/device-service.js:132` `addEndpoint`：若输入 `binding==='confirmed'`，必须满足证据之一：
  1. 与当前端点对齐的 `user-binding` 线索（`value === deviceId`），并同步登记内存 `#userBindings`（generation=当前代次）；或
  2. 线索中唯一的 `device-identity` 值恰好匹配项目中**唯一**一台设备的 `identityEvidence`（`device-identity`/`board-id`）。
- 证据不足时降级：身份线索冲突/多设备同值时降级为 `ambiguous`（`deviceId: null`）；其余降级为 `candidate`（保留 `deviceId`）。`requireControl` 因此拒绝。

### 1.3 1A N2（`device-identity` 线索冲突 → `ambiguous`）

- `host/device-model.js:439` 新增 `durableIdentityValuesOf(clues)` 返回所有不同的 `device-identity` 值；`durableIdentityValueOf` 仅在唯一时返回值（冲突返回 `null`）。
- `host/device-service.js:257` `#resolveEndpointBinding`：
  - 线索里有多个不同 `device-identity` 值 → `{binding:'ambiguous', deviceId:null}`；
  - 唯一身份值匹配到项目内 ≥2 台设备 → `{binding:'ambiguous', deviceId:null}`（不再 `find` 取第一台）；恰好 1 台 → `confirmed`；
  - 冲突判定先于用户绑定，避免冲突线索被旧绑定掩盖。
- `host/device-service.js:299` `bindDevice`：传入证据含多个不同 `device-identity` 值时绑定降级为 `ambiguous`（不登记新用户确认）。
- `host/device-service.js:146-164` `addEndpoint` 的冲突/多设备同值也降级为 `ambiguous`。

### 1.4 1A N3（隐式断连 + 控制前目标/代次复核）

- **会话生命周期接线**：
  - `host/serial-service.js:1638` 新增 `onSessionPresence(listener)`；在 `#onSessionState` 发布 `session.presence` 或 `session.error`（离线）时同步通知；原有 `onSessionEnd`（显式关闭 / dispose）继续通知。
  - `host/device-service.js:463` 新增 `attachSessionService(sessions)`：订阅 `onSessionEnd` 与 `onSessionPresence`，收到会话关闭或 `offline/ambiguous/suspended` 时调用 `handleSessionDisconnected(sessionId, {reason})`。`app/services.mjs` 创建 `devices` 后立即 `devices.attachSessionService(serial)`，并在 `dispose()` 释放。
  - `host/device-service.js:445` `handleSessionDisconnected`：沿 `#sessionEndpoints`（`observeSession` 记录的 sessionId→端点 key）把端点置 `offline`、`present:false`，若端点连着设备则走 `disconnectDevice()`：全部端点 offline、设备投影 `StateProjection.disconnect()`（六轴立即 unknown/disconnected，保留 `lastObservation`）、绑定降级 offline。
  - `host/device-service.js:406` `observeSession`：会话投影 `presence==='offline'` / `state==='closed'|'error'` 时同样隐式断连；会话重现时 `generation+1`、旧用户绑定失效降级 `candidate`；同一端点被新会话重新观察时归属转移给新会话，避免旧会话 id 误触发再次断连。
  - `host/device-service.js:618` `#syncSessions`：仅当调用方真的给了会话名单（数组）时才观察/推断关闭；名单中消失的已观察会话触发 `handleSessionDisconnected`（无事件接线的旧路径也生效）。未提供名单（`undefined`）不推断关闭，避免把“没提供”当成“全关了”。
  - `host/device-actions.js` `sessionsOf(ctx)`：会话服务不可用时返回 `undefined`（而不是 `[]`），防止把“没拿到名单”误判为会话全关。
- **控制前复核**（`host/device-service.js:705` `requireControl`）：
  - 现状重取 `deviceState`，非 confirmed 绑定按 `control.code` 拒绝；
  - 逐端点复核 confirmed 证据仍成立（用户绑定：内存绑定表 deviceId+generation 对齐且线索存在；身份证据：唯一值且唯一匹配本设备）；失败则把端点降级并抛 `device/ambiguous`；
  - 支持 `endpointId` / `generation`（别名 `expectedGeneration`）复核端点代次，不一致抛 `device/stale`（`details.reason='generation-mismatch'`）；
  - `target` 轴必须 `reachable`：`absent` → `device/target-absent`；`unknown`/过期（stale）→ `device/stale`（`details` 带 target/reason）。

### 1.5 既有测试的必要更新（不改变断言意图，只对齐收紧后的语义）

| 文件 | 更新 |
|---|---|
| `test/host-lock.test.mjs` | shutdown 测试改用 `ROOT_SHELL_IDENTITY` 作为验证后的人类调用方；新增“仅自报 `{kind:'shell'}` 也必须 `host/human-only`”断言；`host.runShutdown` 调用同步更新。 |
| `test/host-scope.test.mjs` | `assembly` 里登记 kind=mcp 的项目令牌现在按验证后 kind 收紧，补上匹配的 `projectKey` 提示；`logs.prune` 作用域测试改用 `cli` 令牌以保留“非 mcp 不需提示”的原意图。 |
| `test/device-model.test.mjs` | `requireControl` 成功路径前补 `probe=available` / `target=reachable` 观测（控制前目标复核的新语义）。 |
| `test/ssh-terminal-service.test.mjs`、`ssh-terminal-input-arbiter.test.mjs`、`ssh-terminal-performance.test.mjs`、`ssh-terminal-stream.test.mjs` | 直接调用服务 `writeTerminalInput` 的测试传入 `{capabilities: HUMAN_CAPABILITIES}`（该服务入口现在要求验证后的人类能力）。 |

### 1.6 新增测试

- `test/client-identity.test.mjs`（8 个用例）：身份解析纯函数；项目令牌（cli/mcp）伪报 shell 调 `host.shutdown` / `ssh.write`；`app/main` `createHostShutdown` 仅认能力；人类/Agent 权限矩阵（root shell、root cli、项目 cli 伪报 shell、项目 mcp 伪报 shell、项目 mcp 正常，覆盖 shutdown / ssh.write / ssh.interrupt / serial.open channel / audit）；MCP 收紧用验证后 kind；真实 `HostAuditLog` 验证 verified actor/kind + 可选展示标签；项目 shell 记录不能 dispatch；`SerialLogService.writeTerminalInput` 能力拒绝。
- `test/device-hardening.test.mjs`（6 个用例）：N1 无证据/不匹配/匹配 device-identity/用户绑定；N2 冲突线索/多设备同值/`bindDevice` 冲突；N3 真实会话关闭事件隐式断连、名单消失/presence offline 隐式断连与重现 generation+1、presence offine 事件（会话仍在名单）、`requireControl` 代次与 target 复核（absent/stale/未观测）。

---

## 2. 权限矩阵与伪报 shell 证据

### 2.1 权限矩阵（`test/client-identity.test.mjs`：`F1 permission matrix: human vs agent ...`）

| 调用方（令牌 + body.client.kind） | 验证后 effectiveKind / actor | shutdown | ssh.write 路径 | interrupt source | serial.open channel | agent 审计行 |
|---|---|---|---|---|---|---|
| root token + `shell` | `shell` / human | ✅ accepted | `writeTerminalInput`（带 human 能力） | `human` | `panel` | 0 |
| root token + `cli`（生产 CLI 用法） | `cli` / agent | ❌ `host/human-only` | `session.write(source=agent)` | `agent` | `cli` | 1（`clientKind=cli`） |
| 项目 cli 令牌 + 伪报 `shell` | `cli` / agent | ❌ `host/human-only` | `session.write(source=agent)` | `agent` | `cli` | 1（`clientKind=cli`） |
| 项目 mcp 令牌 + 伪报 `shell` | `mcp` / agent | ❌ `host/human-only` | `session.write(source=agent)` | `agent` | `tool` | 1（`clientKind=mcp`） |
| 项目 mcp 令牌 + `mcp`（正常） | `mcp` / agent | ❌ `host/human-only` | `session.write(source=agent)` | `agent` | `tool` | 1（`clientKind=mcp`） |
| 项目 shell 记录令牌（直接 registry 注册） | 解析 `null` → `host/unauthorized` | — | — | — | — | — |

- 矩阵逐行断言了 `shutdown` 调用与错误码、人工/agent 写入次数与 source/actor、interrupt source、open channel、审计行数/verified kind/展示 name；全部通过。
- 公开面未变：`ACTION_LIST.length===41`、`internalActions()` 仍 4 个、`host/mcp-face.js` 未改（全量 mcp-face/mcp-proxy 用例绿）。

### 2.2 伪报 shell 证据（定向运行）

命令：`node --test test/client-identity.test.mjs` → **8 tests / 8 pass / 0 fail**。其中：

- `F1: project token faking shell cannot shutdown and does not reach human ssh input`：cli/mcp 项目令牌 body `client.kind:'shell'` 调 `host.shutdown` → 均 `{ok:false, error.code:'host/human-only'}` 且 `shutdown.stopping===false`；调 `ssh.write` → `humanWrites.length===0`、`agentWrites` 两次且 `source/actor='agent'`；root shell 对照 `host.shutdown` 受理且 `writeTerminalInput` 收到 `capabilities.humanTerminalInput===true`。
- `F1: host.shutdown human-only guard is capability-based in app/main ...`：`createHostShutdown.request({kind:'shell',pid:1})` 被拒 `host/human-only`；`ROOT_SHELL_IDENTITY` 受理。
- `F1: audit keeps verified actor/kind and optional display label ...`：真实 `HostAuditLog` 落盘行 `actor:'agent'`、`clientKind:'cli'`、`clientName:'claims-shell'`（请求体伪报 shell 的展示标签保留，但 verified actor/kind 来自令牌记录）。
- `F1: SerialLogService.writeTerminalInput rejects callers ...`：无能力/`humanTerminalInput:false` 均抛 `host/unauthorized`；带 `HUMAN_CAPABILITIES` 才写入且 `source/actor='human'`。
- `node --test test/host-lock.test.mjs` 中更新后的 `shutdown: S2 requires verified human capability...` 通过（含自报 shell 拒绝断言）。

---

## 3. N1-N3 变异红证（备份 → 注入 → 跑测 → `cp` 还原 + `cmp`）

备份目录 `/tmp/waspfish-mutations/`；每组注入后仅跑目标测试，再 `cp` 还原并 `cmp` 核对一致。还原后 `git status` 与注入前一致（均已 `git add`）。

| # | 对应项 | 变异（文件/内容） | 跑测命令 | 红证结果 | 还原 |
|---|---|---|---|---|---|
| M1 | N1 | `host/device-service.js` `addEndpoint`：`if (endpoint.binding === 'confirmed')` → `if (false && endpoint.binding === 'confirmed')`（去掉证据校验） | `node --test test/device-hardening.test.mjs` | **1 红**：`✖ N1: addEndpoint confirmed requires evidence...`，`AssertionError: 无证据的 confirmed 必须降级为 candidate`；其余 5 过 | `cmp` 一致 |
| M2 | N2 | `host/device-model.js` `durableIdentityValuesOf`：只保留第一个值（`if (values.length === 0) values.push(clue.value)`） | `node --test test/device-hardening.test.mjs` | **1 红**：`✖ N2: conflicting device-identity clues or multi-device identity match resolve to ambiguous`，`AssertionError: 多个不同 device-identity 值必须 ambiguous`（实际 `confirmed`）；其余 5 过 | `cmp` 一致 |
| M3 | N3（隐式断连） | `host/device-service.js` `observeSession`：注释掉 `tracked.add(key)`（会话→端点关联断开） | `node --test test/device-hardening.test.mjs` | **3 红**：`N3: session close event...`、`N3: session disappearing...`、`N3: serial presence offline event...`，均断言绑定应 `offline` 实际 `confirmed`；其余 3 过 | `cmp` 一致 |
| M4 | N3（target 复核） | `host/device-service.js` `requireControl`：`if (target?.value !== 'reachable')` → `if (false && target?.value !== 'reachable')` | `node --test test/device-hardening.test.mjs` | **1 红**：`N3: requireControl re-checks generation and target reachability...`，`Missing expected exception`；其余 5 过 | `cmp` 一致 |
| M5 | F1（bonus） | `host/actions.js` `runSshWrite`：人工分支判据 `ctx.capabilities?.humanTerminalInput === true` 改回 `ctx.client.kind === 'shell'` | `node --test test/client-identity.test.mjs` | **2 红**：`F1: project token faking shell...`（`cli token 伪报 shell 绝不能进人工 writeTerminalInput 分支`）、`F1 permission matrix...`（`project cli faking shell human path count`）；其余 6 过 | `cmp` 一致 |
| M6 | N3（generation 复核） | `host/device-service.js` `requireControl`：`if (expected !== undefined && endpoint.generation !== expected)` → `if (false && ...)` | `node --test test/device-hardening.test.mjs` | **1 红**：`N3: requireControl re-checks generation and target reachability...`，`Missing expected exception`；其余 5 过 | `cmp` 一致 |

所有变异还原后重跑 `node --test test/device-hardening.test.mjs`（6/6 绿）与 `test/client-identity.test.mjs`（8/8 绿）；最终全量见 §4。

---

## 4. 全量测试数字与 delta

- **命令**（设置 `GIT_DIR` / `GIT_WORK_TREE` 后）：`npm test`（`node --test --test-isolation=none "test/*.test.mjs"`），Node `v24.15.0`，Linux/WSL2。
- **运行前**：新文件已 `git add`；`git status --short` 仅有本批改动；无未还原变异。
- **全量结果**：**1780 tests / 1763 pass / 7 fail / 10 skipped**（耗时约 285s，`EXIT=1` 由既有 7 红导致）。
- **基线**（阶段 0 / 1A 评审记录）：**1766 tests / 1749 pass / 7 fail / 10 skipped**。
- **delta**：总测试 **+14**、通过 **+14**、失败 **0 净增**、跳过 **0 变化**；新增恰为 `test/client-identity.test.mjs` 8 个 + `test/device-hardening.test.mjs` 6 个。
- **7 红名单与基线完全一致**：
  - `test/ensure-electron.test.mjs` 4 个（`版本一致 + 二进制在...`、`dist/version 缺失但包版本对...`、`已装 45.7.0 / 固定 44.12.2...`、`重装后版本仍不对...`）
  - `test/host-composition.test.mjs` 2 个（`composition: every registered action reaches a real dependency (no *-unavailable)`；`composition: profiles, guard and log settings are real files, not placeholders`——后者为 `udevadm ENOENT` 环境红）
  - `test/intermittent-tools.test.mjs` 1 个（`serial_session open forwards presence options and permits an intermittent open without portPath`）
- **说明**：未设置 `GIT_DIR`/`GIT_WORK_TREE` 直接跑全量时，`test/encoding.test.mjs` 的 3 个 git 命令用例会因 worktree `.git` 指针是 Windows 路径而报 `git ... 退出码 128`（环境原因，非本批改动；按任务卡设置这两个变量后全绿）。新增 `host/client-identity.js`、两个测试文件与自测记录均为 LF，无 CRLF/BOM 新增。
- **定向复跑**：`node --test test/device-model.test.mjs test/device-actions.test.mjs test/device-hardening.test.mjs test/client-identity.test.mjs` → **38 tests / 38 pass / 0 fail**（device-model 18 + device-actions 6 + device-hardening 6 + client-identity 8）。
- **编码守卫复跑**：`git add` 后再跑 `node --test test/encoding.test.mjs`（带 `GIT_DIR`/`GIT_WORK_TREE`）→ **6 tests / 6 pass / 0 fail**（含新文件与自测记录的 LF/编码守卫）。

---

## 5. 返工第 1 轮（评审 `d576b23`：B1 + 非阻断）

- **评审输入**：`deliverables/U-新一代技术-阶段1A-评审报告.md`（`review-arch-tech-stage1a` @ `d576b23`），§一 B1 与 §二 非阻断。
- **范围**：同一分支 `arch-tech-stage1a` 追加提交；仅改 `host/device-service.js`、`test/device-hardening.test.mjs` 与本记录（生产代码只改 `device-service.js`；`app/services.mjs` 的 `attachSessionService` 行保持不动，由 M7 用例钉住）。

### 6.1 B1 修复（三条用户绑定路径）

| 路径 | 修复 |
|---|---|
| `addEndpoint`（`host/device-service.js`） | 先算 `#identityStatus(projectKey, bindingEvidence)`：**>1 个不同 `device-identity` 值，或唯一值在项目内匹配 >1 台设备** 即冲突，先于 `user-binding` 线索；冲突 → `binding:'ambiguous'`、`deviceId:null`，不再因为用户线索而跳过。 |
| `bindDevice` | 对每个端点用 `mergeClues(端点既有 bindingEvidence, 本次 evidence)` 合并后再判 `#identityStatus`；冲突/多匹配 → `binding:'ambiguous'`、`deviceId:null`，**不再先写 confirmed**，并清除该端点的旧 `#userBindings`；唯一身份值用 `#identityMatchesDevice`（项目内唯一匹配）判 `confirmed`。 |
| `requireControl` | 用户绑定分支 `userBindingValid` 增加 `!status.conflict` 前置；`valid` 同时要求 `!status.conflict && device`；复核失败时冲突降级为 `ambiguous`、`deviceId:null` 并抛既有 `device/ambiguous`（`details.reason='identity-conflict'`）；非冲突证据失效仍按原逻辑降级 `candidate`（reason `binding-recheck-failed`）。 |
| 额外一致性 | `#resolveEndpointBinding` 的冲突判定也改用 `#identityStatus`（多值 + 多设备同值），先于用户绑定；持久化观察路径与三条绑定路径口径一致。 |

### 6.2 R1/R2/R3 回归（修复前红 → 修复后绿）

新增在 `test/device-hardening.test.mjs`：

| 用例 | 修复前（当前代码上直接跑，红） | 修复后 |
|---|---|---|
| `R1: bindDevice(userConfirmed) cannot override an endpoint device-identity conflict` | `✖`：绑定后仍 `confirmed` / `control.allowed=true` / `requireControl` 放行（评审 B1 R1） | `✔`：绑定即 `ambiguous`、`deviceId:null`、`control.allowed=false`、`requireControl` 抛 `device/ambiguous` |
| `R2: addEndpoint confirmed + user-binding cannot override conflicting device-identity clues` | `✖`：`addEndpoint` 返回 `confirmed` / 控制放行（评审 B1 R2） | `✔`：返回 `ambiguous`、`deviceId:null`、控制拒绝 |
| `R3: bindDevice with a single identity value shared by two devices is ambiguous at bind time` | `✖`：`bindDevice` 返回 `confirmed`，控制前 `control.allowed=true`（评审 B1 R3） | `✔`：绑定即 `ambiguous`、`deviceId:null`、`control.allowed=false`、`requireControl` 拒绝 |

独立复现（修复后）三条输出：

```json
{"case":"R1","bindBinding":"ambiguous","bindDeviceId":null,"stateBinding":"ambiguous","controlAllowed":false,"requireControl":"REJECTED:device/ambiguous/binding-ambiguous"}
{"case":"R2","bindBinding":"ambiguous","bindDeviceId":null,"stateBinding":"ambiguous","controlAllowed":false,"requireControl":"REJECTED:device/ambiguous/binding-ambiguous"}
{"case":"R3","bindReturned":"ambiguous","bindDeviceId":null,"stateBeforeControl":"ambiguous","controlAllowedBeforeControl":false,"requireControl":"REJECTED:device/ambiguous/binding-ambiguous"}
```

修复前红证：加入 R1/R2/R3/M6/present 用例、尚未改代码时 `node --test test/device-hardening.test.mjs` 为 **7 pass / 5 fail**，失败恰为 `R1`、`R2`、`R3`、`M6`、`N3: presence ambiguity...`；修复后同一命令 **12/12 通过**。

### 6.3 M6：`requireControl` 复核绑定证据独立用例

`M6: requireControl rejects and downgrades a confirmed endpoint once its identity evidence stops being unique`：

- `addEndpoint` 以唯一匹配的 `device-identity` 得到 `confirmed`，观测 `probe/target` 后 `requireControl` 放行；
- 之后新增第二台设备共享同一身份值，`requireControl` 必须拒绝（`device/ambiguous`、`details.reason='identity-conflict'`），端点降级为 `ambiguous`、`deviceId:null`，`listDevices().unboundEndpoints` 可见，`deviceState().control.allowed=false`。

变异红/恢复：

| 变异 | 注入 | 结果 | 恢复 |
|---|---|---|---|
| M6 | `requireControl` 的 `if (!valid)` → `if (false && !valid)`（复核分支不进入） | **1 红**：`✖ M6: requireControl rejects and downgrades...`，`Missing expected exception`；其余 11 过 | `cp` 还原后 `cmp` 一致，12/12 绿 |

### 6.4 M7：生产组合根 `attachSessionService` 独立用例

`M7: createHostServices wires session close into devices (composition root attach)`：

- 经真实 `createHostServices({dataDir, logsDir, now, warn})` 组合根装配；仅将 `services.sessions.createSession` 替换为无设备假会话（不碰串口）；
- `services.devices` 添加设备并观察该会话、用户确认、观测 `probe/target`，确认 `confirmed`；
- `services.sessions.close(...)` 后断言设备 `binding:'offline'`、全部端点 offline、控制拒绝、`target` 轴 unknown。

变异红/恢复：

| 变异 | 注入 | 结果 | 恢复 |
|---|---|---|---|
| M7 | 删除 `app/services.mjs` 的 `devices.attachSessionService(serial);` | **1 红**：`✖ M7: createHostServices wires session close into devices...`，`组合根未接 attachSessionService 时这里仍是 confirmed`（实际 `confirmed`，期望 `offline`）；其余 11 过 | `cp` 还原后 `cmp` 一致，12/12 绿 |

### 6.5 present 口径统一（评审非阻断 §2-3）

`host/device-service.js` 新增共享判据：

```js
const DISCONNECTING_PRESENCES = Object.freeze(['offline', 'ambiguous']);
const presenceDisconnects = (presence) => DISCONNECTING_PRESENCES.includes(presence);
const sessionIsPresent = (session) => !presenceDisconnects(session?.presence)
  && session?.state !== 'closed' && session?.state !== 'error';
```

- `observeSession`（名单同步）与 `attachSessionService`（事件接线）都使用同一判据；不再一条路把 `ambiguous|suspended` 都当断连、另一条只认 `offline`。
- 语义理由：`offline` 明确掉线；`ambiguous` 表示端口目录无法唯一匹配，不能据此确认设备身份，控制必须失效；`suspended`（flashing/resuming）只是烧录窗口挂起，设备仍在，不能误报离线。
- 新用例 `N3: presence ambiguity disconnects the device, suspended is still present (list-sync口径)`：`ambiguous` → 端点 offline、六轴 `session-ambiguous` 失效；`suspended` → 端点保持 present、绑定 `confirmed`、`target=reachable`。修复前该用例红（ambiguous 仍 confirmed），修复后绿。

### 6.6 观察项（不改）

- `app/main.mjs:355` `recordAudit` 仍硬编码 `{kind:'shell', pid: process.pid}`（既有代码，本批未触碰）。当前 `host.shutdown` 只可能由验证后的 root shell 触发，故现有路径与人类身份一致；若以后增加非人类关闭入口，需要改为传入 verified identity。**本批仅登记，不修改。**

### 6.7 返工后全量数字与 delta

- **命令**（同前，带 `GIT_DIR` / `GIT_WORK_TREE`）：`npm test`。
- **本次返工后**：**1786 tests / 1769 pass / 7 fail / 10 skipped**（约 306s，`EXIT=1` 由既有 7 红导致）。
- **上一轮返工前（`1f60df9`）**：1780 / 1763 / 7 / 10 → delta **+6 / +6 / 0 / 0**（新增 R1、R2、R3、M6、present、M7 六个用例）。
- **main 基线（阶段 0）**：1766 / 1749 / 7 / 10 → 累计 delta **+20 / +20 / 0 / 0**。
- **7 红名单不变**：`ensure-electron` 4、`host-composition` 2、`intermittent-tools` 1（逐条与 §4 相同）。
- **定向**：`node --test test/device-model.test.mjs test/device-actions.test.mjs test/device-hardening.test.mjs` → **36/36**；`node --test test/device-hardening.test.mjs` → **12/12**；编码守卫在带 `GIT_DIR`/`GIT_WORK_TREE` 的全量中 6/6 绿。
- **工作区**：返工提交前 `git status --short` 仅本返工文件；`git merge-base main HEAD` 仍为 `d62caf5`；未 push/PR。


## 6. 未验证项 / 遗留

- **实机全部未验证**：未接板、未打开探针、未读写真实串口、未安装 OpenOCD、未烧录；N3 的会话关闭/presence offline 用假会话与真 `SerialLogService` / `DeviceService` 验证，真实串口拔插/驱动掉线事件未在物理设备上验证。M7 的 `createHostServices` 组合根用例只替换了 `sessions.createSession` 为假会话，未走真实 `serialport` 传输。
- **真实 Electron 壳关闭链路未端到端验证**：`host.shutdown` 的 root shell 路径通过 dispatcher + `createHostShutdown` + 组合根测试验证；未启动真实 Electron 窗口执行点关闭按钮。`shell/main.mjs` 仍通过 root token + `client.kind:'shell'` 调 `/rpc`，按设计解析为 root shell 人类身份。
- **身份不一致的更强审计策略**：当前项目令牌伪报 shell 被降级为登记 kind（agent 路由/能力）并按 verified actor/kind 审计，不给人类能力；未额外新增“身份冲突”独立审计行（保持 12 字段审计格式与错误码族不变）。项目令牌登记 kind 为 `shell` 的非法记录在 dispatcher 被拒 `host/unauthorized`（`/client/register` 本来就只允许 mcp/cli）。若后续需要“每次 body.kind 与记录不一致都拒绝并落专门审计行”，需先评审审计格式/错误码扩展。
- **目标复核范围**：`requireControl` 复核 `target` 轴 `reachable` 与 confirmed 证据/代次；未强制 `probe`/`interface` 轴（按任务卡“target 可达性”口径）；后续接真实控制动作前可按批次 2 需要扩展。
- **900/1200 MCP 描述预算观察（阶段 0 O1）**：本批未改 `host/mcp-face.js`，留待后续。
- **1B WIP / 安装版**：未触碰 `seasnake`/`arch-v1-batch1b` 与安装版；未打包。
- **变异测试边界**：变异红证针对新增用例与定向文件（B1 修复前红 + M6/M7 返工变异），未对全量 1786 项逐项变异。
