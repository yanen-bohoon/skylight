# MCP v3 第一批自测记录（serial_flash / serial_read events / serial_wait / 显式 project）

- 工作区：`C:\Users\Administrator\orca\workspaces\dsh-io-workbench\fulmar`（分支 `fulmar`）
- 起点：`ad7d892 docs: MCP v3 技术方案契约冻结草案`
- 依据：`deliverables/MCP-v3-技术方案.md`（§1、§2、§3、§5；原始字节导出留给开发单元 B）
- 结论：本批契约全部落地；红线评审 B-1 已返工修复（MCP 入口拒绝保留名 `uncategorized`）；返工后定向测试 257/257 通过；全量测试除主基线既有 10 条外无新增失败；变异红证明 18 + 4 条全部按预期转红并已还原。
- 返工代码提交：`32240a9`（`fix(mcp): 拒绝 MCP 使用保留项目键 uncategorized (B-1)`）；本记录随返工文档提交更新。

## 1. 变更摘要

### 1.1 L0 契约层

| 文件 | 变更 |
| --- | --- |
| `host/flash-parameters.js`（新增） | `FLASH_PARAMETERS`、`FLASH_ACTION_VALUES = ['probe','plan','flash','erase']`、`FLASH_TOOL_DESCRIPTION`（下载固件、raw `.bin`、`flash to COM19 at 0x10000`、verify/`--no-verify`、复位、共享会话 suspend/resume、`Example:`）。 |
| `host/serial-event.js`（新增） | `PRESENCE_EVENT_TYPES`、`presenceEventOfState`、`isPresenceEventType`、`hostIsoTime`、`lineEventOf`、`presenceEventPayload`；事件字段与 §2.3 归一化表、UTC `Z` 时间戳、绝对 `cursor`、`clock:'host'`、`port/source/text/truncated/detail`。 |
| `host/protocol.js` | `MCP_SERVER_VERSION` 0.2.0 → 0.3.0；协议版本保持 2；动作数 39 → 40（仅新增 `serial.wait`）。 |

### 1.2 宿主动作与会话

| 文件 | 变更 |
| --- | --- |
| `host/actions.js` | `ACTION_NAMES.SERIAL` 追加 `serial.wait`（第 6 项）；`P_SERIAL_WAIT`（sessionId/stableId 二选一、event、afterCursor、timeoutMs，`needsObject:true`）；`ROWS_SERIAL` 第 6 行；`HANDLER_NAMES.runSerialWait`；`runSerialRead` 增加 `maxLines`，`maxBytes` 改为整行预算（换行计费；首行超预算按 UTF-8 边界截断并标 `truncated`；`maxBytes<=0` 不切）；返回 `events` 与绝对 `nextCursor`；mcp 调用强制项目级令牌 + 与绑定一致的 `params.projectKey` 提示。 |
| `host/serial-session.js` | 新增有界 presence 事件日志（256 条，独立游标，仅在 presence 变化时追加）；`waitForPresence({event, afterCursor, timeoutMs, signal})`；`waitForOnline` 复用同一 waiter 原语；游标越界/过期/关闭/ambiguous/abort 的失败语义；并发 waiter、timer `unref`、closing 期间不记事件。 |
| `host/serial-service.js`、`host/session-tool.js` | 透传 `stableId` 查找与会话 presence 快照；`serial.wait` 动作接线，不创建会话。 |
| `host/log-ring-buffer.js` | 保留可选 `eventKind`，保证 agent presence 行进入事件视图后语义不丢。 |
| `host/flash-tool.js` | 参数表改为 re-export `FLASH_PARAMETERS`；`verify:false` 时写 `--no-verify` 并同步 `commandPreview`/`command`；解析出的 esptool 不支持 `--no-verify` 时以 `flash/invalid-plan` 失败。 |
| `host/host-server.js` | `/client/register` 的 `kind:'mcp'` 必须显式合法项目键（缺省/空白/保留名/`uncategorized` 400 `session/validation-failed`，使用 `mcpProjectKeyProblem`）；`kind:'cli'` 保留 `uncategorized` 默认；`/rpc`、`/mcp` 的 mcp 客户端要求项目级令牌与 `params.projectKey` 提示逐字一致。 |

### 1.3 MCP 面与代理

| 文件 | 变更 |
| --- | --- |
| `host/mcp-face.js` | `withProject(schema)`（`project` 置首并进入 `required`）；工具 9 → 11（追加 `serial_flash`、`serial_wait`，无 `serial_raw_read`）；`TOOL_ACTIONS.serial_flash = SERIAL[4]`、`serial_wait = SERIAL[5]`；`serial_read` schema 增加 `maxLines`，参数表 `['project','sessionId','cursor','maxBytes','maxLines','waitMs']`；`serial_flash` 成功信封展开 `{ok:true, ...result}`（无 `value`）；`serial_wait` 交叉字段校验与精确错误文案；`rpcRequest` 将 `project` 映射为 `projectKey` 并剥离 `project/projectKey/agent/scope`；`toolArgumentProblem` 使用并导出 `mcpProjectKeyProblem`（B-1 起拒绝 `uncategorized`）；`INSTRUCTIONS` 更新。 |
| `mcp/proxy.mjs` | `projectOf(args)` 只读显式工具参数（trim、不规范化路径），B-1 起与 `callTool` 前置校验共用 `mcpProjectKeyProblem`（拒绝 `uncategorized`）；移除 `--project`/env/cwd 隐式回退（旧 `--project` 告警一次后忽略）；可选 `--allow-project` / `DSH_IO_WORKBENCH_ALLOWED_PROJECTS` 白名单；按项目换取并缓存 MCP 项目令牌（单飞、LRU 32、401/宿主重启清空并重注册一次）；`/rpc` 绝不用 root token；`callTool` 在触达宿主前校验 project。 |
| `client.js` | 重新生成生成区（`node scripts/build-client.mjs`）：初版为版本、动作数、动作名与注释 4 处语义变化；B-1 因修改生成区来源 `host/project-scope.js`，同步内联 `mcpProjectKeyProblem`（17 行），无手写 UI 行为变化。 |

### 1.4 测试与文档

- 新增 `test/serial-events.test.mjs`（10 条）、`test/serial-wait.test.mjs`（19 条）。
- 扩充 `test/flash-tool.test.mjs`（21 条）、`test/mcp-face.test.mjs`（27 条）、`test/mcp-proxy.test.mjs`（21 条）、`test/host-contract.test.mjs`（42 条）、`test/host-scope.test.mjs`（12 条）及架构/服务映射/审计/SSH 相关测试；既有断言未删除或放宽，按新契约精确改写并补强（例如 `ssh-profile-service` 现在显式断言 mcp 缺 projectKey 提示必须 `session/scope-required`，而 CLI 仍保留默认项目）。
- 文档同步：`README.md`、`docs/ARCHITECTURE.md`、`docs/DETAIL.md`、`docs/INTERMITTENT-DEVICE.md`、`CONTEXT.md`（工具 9 → 11、动作 39 → 40、L0 清单加 `flash-parameters`/`serial-event`、MCP 显式 project 与配置、`serial_flash`/`serial_read.events`/`serial_wait` 口径；未写入原始字节导出内容）。

## 2. 契约映射

| 方案条目 | 落地位置 | 验证 |
| --- | --- | --- |
| §1 `serial_flash` 进入 MCP、raw `.bin`、verify、共享会话 suspend/resume | `flash-parameters.js`、`flash-tool.js`、`mcp-face.js`、`actions.js` | `flash-tool.test.mjs`、`mcp-face.test.mjs` |
| §2 `serial_read.events`、kind 归一化、绝对游标、`maxLines`、整行 `maxBytes` | `serial-event.js`、`actions.js`、`log-ring-buffer.js`、`mcp-face.js` | `serial-events.test.mjs` |
| §3 `serial_wait` / `serial.wait`、presence 日志、`afterCursor`、超时/关闭/ambiguous/abort | `serial-session.js`、`actions.js`、`mcp-face.js` | `serial-wait.test.mjs` |
| §5 显式 `project`、项目级令牌、`/client/register`、proxy 白名单与 token 交换 | `mcp-face.js`、`proxy.mjs`、`host-server.js`、`actions.js` | `mcp-face.test.mjs`、`mcp-proxy.test.mjs`、`host-contract.test.mjs`、`host-scope.test.mjs` |
| 版本与计数 | `protocol.js`、`architecture-guards.mjs` | `architecture.test.mjs`、`architecture-guard-mutations.test.mjs` |

## 3. 与方案的阶段差异

方案总表为 12 个工具 / 41 个动作（含 `serial_raw_read` / `serial.raw.read`）。本批按任务书**不做原始字节导出**，因此交付为 **11 个工具 / 40 个动作**，且 `serial_read` 结果中无 `raw` 字段。该差异为计划内阶段差异，原始字节导出由开发单元 B 承接；其余契约（字段、错误码、游标、项目隔离）均按冻结方案实现。

## 4. 测试结果

### 4.1 定向回归

```
node --test --test-isolation=none test/mcp-face.test.mjs test/mcp-proxy.test.mjs \
  test/host-contract.test.mjs test/host-scope.test.mjs test/serial-events.test.mjs \
  test/serial-wait.test.mjs test/flash-tool.test.mjs test/architecture.test.mjs
→ tests 181 / pass 181 / fail 0
```

B-1 返工定向（14 个文件）：

```
node --test --test-isolation=none test/host-contract.test.mjs test/mcp-face.test.mjs \
  test/mcp-proxy.test.mjs test/host-scope.test.mjs test/serial-events.test.mjs \
  test/serial-wait.test.mjs test/flash-tool.test.mjs test/architecture.test.mjs \
  test/architecture-guard-mutations.test.mjs test/host-entry.test.mjs \
  test/host-audit.test.mjs test/ssh-command-guard-session.test.mjs \
  test/ssh-terminal-rpc.test.mjs test/ssh-terminal-wait-exec.test.mjs
→ tests 257 / pass 257 / fail 0
```

另单独验证：

- `test/client-src-drift.test.mjs` + `test/architecture.test.mjs`（返工重建后）：38/38 通过（`client.js` 生成区与源一致）。
- `test/serial-transport-close.test.mjs`：8/8 通过（RX 洪泛下关闭 1.0 ms 量级；全量运行时曾出现一次负载相关抖动，单跑稳定复现通过）。
- SSH/审计适配文件（`host-audit`、`ssh-command-guard-session`、`ssh-terminal-rpc`、`ssh-terminal-wait-exec`）：随 257 定向通过。

### 4.2 全量

```
npm test
→ tests 1594 / pass 1574 / fail 10 / skipped 10（duration_ms 261165）
```

失败项与主基线完全一致，无新增失败：

- `ensure-electron` 4 条（dist/version 安装相关）
- `host-composition` 2 条（组合依赖占位）
- `serial-cli-launcher` 2 条（TEMP/TMP 稳定目录）
- `intermittent-tools` 1 条（`serial_session open forwards presence options ...`）
- `ssh-profile-client` 1 条（SSH 草稿卡 profile 模式）

## 5. 变异红证明（22 条，全部还原）

做法：备份源文件到 `/tmp/mut-backup`（B-1 返工为 `/tmp/b1-mutations`），逐条做最小变异 → 运行对应测试确认转红 → `cp` 还原 → `cmp` 校验字节一致。最终 `cmp` 全部通过，工作树无变异残留。

| 编号 | 变异 | 文件 | 转红测试 | 关键失败 |
| --- | --- | --- | --- | --- |
| M1-1 | `serial_flash: SERIAL[4]` → `SERIAL[3]` | `host/mcp-face.js` | tools: serial_flash and serial_wait are the only v3 additions | 实际动作列表 `[]` ≠ `['serial_flash']` |
| M1-3 | `isRawFlashSuccess` 强制 `false` | `host/mcp-face.js` | results: serial_flash raw success envelope is expanded without a value wrapper | 结果多出 `value` 包装 |
| M1-4 | 描述 `Download firmware` → `Write firmware` | `host/flash-parameters.js` | tools: the v0 limitation paragraph is gone from every description | `/Download firmware/` 不匹配 |
| M1-7 | `withProject` 的 `required` 去掉 `project` | `host/mcp-face.js` | tools: explicit project is required and validated on every tool | 缺 project 返回 `null` 而非 `missing required argument project` |
| M1-9 | `projectOf` 缺省回退 `'uncategorized'` | `mcp/proxy.mjs` | identity: project comes only from the explicit tool argument | `'uncategorized'` ≠ `null` |
| M1-10 | `/rpc` 使用 `target.token`（root） | `mcp/proxy.mjs` | tokens: one project-scoped token per project, cached across calls | 宿主返回 `host/unauthorized` |
| M1-11 | `/client/register` 关闭 mcp 严格分支 | `host/host-server.js` | clients: /client/register maps project to projectKey... | `200 !== 400`（mcp 缺 project） |
| M1-11a | `/client/register` mcp 分支改回 `projectKeyProblem` | `host/host-server.js` | `host-contract` bad-project 矩阵 | `mcp project="uncategorized" 必须 400`：`200 !== 400` |
| M1-11b | `mcpProjectKeyProblem` 删除 `uncategorized` 判据 | `host/project-scope.js` | `host-contract` / `mcp-face` / `mcp-proxy` 早期拒绝用例 | host-contract `200 !== 400`；mcp-face `null` vs `project: projectKey is not allowed`；mcp-proxy `projectOf` 返回 `'uncategorized'` 且 `callTool` 返回 `ok:true` |
| M1-11c | `mcp-face.toolArgumentProblem` 改回 `projectKeyProblem` | `host/mcp-face.js` | `mcp-face` 全工具 project 校验 + HTTP 参数错用例 | `serial_status uncategorized project`：`null` vs `'project: projectKey is not allowed'` |
| M1-11d | proxy 的 `projectOf`/`callTool` 改回 `projectKeyProblem` | `mcp/proxy.mjs` | `mcp-proxy` identity + validation 用例 | `projectOf({project:'uncategorized'})` 返回 `'uncategorized'`；`callTool` `ok:true` vs `false` |
| M1-12 | 调度器关闭 mcp 令牌/提示校验 | `host/actions.js` | scope 1: an MCP token asking level global gets session/scope-required | `200 !== 400` |
| M2-1 | `start` 归一化为 `event` 而非 `suspended` | `host/serial-event.js` | lineEventOf: agent kind normalization table (§2.3) | 事件 kind 深比较失败 |
| M2-2 | 时间戳去掉 UTC `Z` | `host/serial-event.js` | lineEventOf: rx/tx/flash normalization and event fields | 时间戳深比较失败 |
| M2-3 | 无 `seq` 时 cursor 默认 0 → 1 | `host/serial-event.js` | lineEventOf: fallbackHostTime, truncated, port defaults, no raw | `1 !== 0` |
| M2-5 | 整行预算去掉换行 1 字节 | `host/actions.js` | serial.read: maxLines limits lines before the whole-line maxBytes budget | `maxBytes=6` 时返回 2 行而非 1 行 |
| M2-6 | 超前游标判断放宽 `+1` | `host/serial-session.js` | waitForPresence: validation failures, cursor bounds and cursor-expired... | 超前 `afterCursor` 未拒绝（等待超时） |
| M2-7 | 过期边界改为 `afterCursor < oldestCursor` | `host/serial-session.js` | 同上 | 合法的 `oldestCursor-1` 被误判 `cursor-expired` |
| M2-8 | `flashing` 映射为 `offline` | `host/serial-event.js` | presenceEventOfState / isPresenceEventType / presenceEventPayload | `'offline'` ≠ `'suspended'` |
| M2-9 | 去掉 presence 去重 `#lastPresenceType` | `host/serial-session.js` | waitForPresence: suspend/resume records only presence changes... | 事件游标 `4 !== 3` |
| M2-10 | 关闭时不再拒绝 pending waiter | `host/serial-session.js` | waitForPresence: close rejects pending waiters with session/closed details | 期望 reject，实际超时 resolve |
| M2-11 | abort 监听改为空函数 | `host/serial-session.js` | waitForPresence: abort rejects with session/aborted before and during the wait | 期望 reject，实际超时 resolve |

## 6. 构建与卫生

- `node --check`：`host/mcp-face.js`、`host/flash-parameters.js`、`host/serial-event.js`、`host/serial-session.js`、`host/actions.js`、`host/host-server.js`、`mcp/proxy.mjs`、`test/serial-events.test.mjs` 等改动 JS 全部通过。
- `node scripts/build-client.mjs`：初版 `client.js rebuilt: host/protocol`（生成区仅 4 处语义变化：`MCP_SERVER_VERSION` 0.3.0、动作数 40、`serial.wait`、注释）；B-1 返工因修改生成区来源 `host/project-scope.js`，重建输出 `client.js rebuilt: host/project-scope`，仅内联 `mcpProjectKeyProblem`（17 行），无其它差异。
- `git merge-base main HEAD`：`ad7d892`；工作区分支 `fulmar`，不 push、不合 main。
- 未修改 `.codex/config.toml` 或工作区外文件；未重启/杀死 DSH 桌面端或宿主。

## 7. 遗留与风险

1. **原始字节导出**：按计划留给开发单元 B（`serial_raw_read` / `serial.raw.read` 及 `raw` 字段未实现），因此工具/动作总数为 11/40。
2. **全量基线 10 条失败**：均为工作区起点既有失败（Electron 安装、组合占位、TEMP 目录、SSH profile 客户端等），本批未新增；如需全绿需由对应责任单元处理。
3. **Windows 时序抖动**：`serial-transport-close` 在全量高负载下曾出现一次 RX 吞吐相关失败，单跑稳定通过；属既有测试对时序敏感，未改动其断言。
4. **旧客户端兼容**：`--project` / `DSH_IO_WORKBENCH_PROJECT` / cwd 不再作为 MCP 项目来源，只告警一次；依赖旧隐式行为的脚本需显式传 `project`。
5. **N-3（非阻塞遗留）**：会话关闭时先释放传输再拒绝 waiter 的时序调整不在本批范围，保留给后续批次。
6. **N-4（非阻塞遗留）**：内部测试夹具（`test/host-audit.test.mjs`、`test/ssh-command-guard-session.test.mjs`、`test/ssh-terminal-rpc.test.mjs`、`test/ssh-terminal-wait-exec.test.mjs`）仍直接注册 `uncategorized` 的 mcp 令牌；它们绕过 `/client/register`，不违反端点契约，后续批次迁移。
7. **N-4（2026-12-16 serial_wait current 红线评审，非阻塞遗留）**：`test/host-contract.test.mjs` 的 `serial.wait` 返回键表（约 `:721`）与对应 stub（约 `:801-812`）仍是 event-only 旧形状；表驱动测试用 stub 自造形状，不覆盖 `current`/`timeout`。本批不动，后续批次把 `current`/`event`/`timeout` 三种成功形状分别显式断言。

## 8. 红线评审返工（B-1）

- **问题**：`/client/register` 的 `kind:'mcp'` 分支只调用 `projectKeyProblem`，而全局保留名仅 `__proto__/constructor/prototype`，导致显式 `project:'uncategorized'`（含首尾空白）返回 200 并签发绑定默认桶的项目令牌，可读写 CLI/shell 默认项目。
- **修复（不改变全局 `projectKeyProblem` 语义，保留 `kind:'cli'` 默认 `uncategorized`）**：
  - `host/project-scope.js:58` 新增 `mcpProjectKeyProblem(value)`：先复用 `projectKeyProblem`，再按 `value.trim() === UNCATEGORIZED_PROJECT_KEY` 精确拒绝（大小写变体不拒），返回 `projectKey is not allowed`；
  - `host/host-server.js:465` `/client/register` 的 mcp 分支改用 `mcpProjectKeyProblem`，非法返回 400 `session/validation-failed`；
  - `host/mcp-face.js:13,17,397` 导入/导出 `mcpProjectKeyProblem`，`toolArgumentProblem` 改用同一判据，MCP 工具参数 `uncategorized` 在工具层返回 `tool/invalid-arguments`；
  - `mcp/proxy.mjs:31,117,548` 的 `projectOf` 与 `callTool` 前置校验改用同一判据，在触达宿主前拒绝；
  - `client.js` 由 `node scripts/build-client.mjs` 重建，内联 `mcpProjectKeyProblem`（`host/project-scope.js` 是生成区来源；仅生成物同步，UI 手写代码未改）。
- **先写测试确认修复前转红**：
  - `host-contract`：`mcp project="uncategorized" 必须 400` 实际 `200`；
  - `mcp-face`：`serial_status uncategorized project` 实际 `null`，期望 `project: projectKey is not allowed`；HTTP 参数错用例同样失败；
  - `mcp-proxy`：`projectOf({project:'uncategorized'})` 实际 `'uncategorized'`，期望 `null`；`callTool` 实际 `ok:true`，期望 `false`。
- **新增/加强用例**：
  - `test/host-contract.test.mjs:1572` 非法矩阵加入 `'uncategorized'`、`'  uncategorized  '` 并断言消息 `projectKey is not allowed`；`:1582` 断言 `'UNCategorized'` 仍可注册且绑定该逐字键；`:1594` 保留 `kind:'cli'` 缺 project 落 `uncategorized`；
  - `test/mcp-face.test.mjs:157` 所有工具拒绝 `'uncategorized'`/`'  uncategorized  '`；`:178` 断言 `'UNCategorized'` 合法且 `rpcRequest` 保留大小写；`:850` HTTP `/mcp` 用例加入两种 `uncategorized` 参数并断言 `dispatchCalls === 0`（不触碰主机动作层）；
  - `test/mcp-proxy.test.mjs:573` 断言 `projectOf` 拒绝 `uncategorized`、保留 `'UNCategorized'`；`:898` `callTool` 参数矩阵加入两种 `uncategorized`，并沿用既有断言确认 `host.registers.length === 0`、`host.actions.length === 0`。
- **既有测试夹具影响**：`test/host-audit.test.mjs`、`test/ssh-command-guard-session.test.mjs`、`test/ssh-terminal-rpc.test.mjs`、`test/ssh-terminal-wait-exec.test.mjs` 直接调用 `ClientRegistry.register({kind:'mcp', projectKey:'uncategorized'})`，不经过 `/client/register`；本次判据只加在 MCP 入口（注册端点、工具层、proxy），调度器校验未改，相关测试全部通过。按评审 N-4 列为非阻塞遗留，后续批次迁移夹具。
- **评审裁定执行**：N-1 以冻结方案 §3.4 为准（超前 `afterCursor` 报 `session/validation-failed`，过期窗口外报 `session/cursor-expired`），实现与测试不改；N-2 保持“trim 后逐字一致”文案与实现；N-3/N-4 非阻塞遗留；N-5 本记录已按实际返工结果更新。
- **变异红证明**：见 §5 的 M1-11a~M1-11d（4 条均先红后还原，`cmp` 校验字节一致）。
