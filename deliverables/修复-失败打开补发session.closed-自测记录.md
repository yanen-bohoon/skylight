# 修复：失败打开补发 `session.closed`（E7）自测记录

- 日期：2026-12-16 ｜ 角色：开发工人 ｜ 任务：item 80（诊断见 item 79）
- 分支：`fix/failed-open-e7` ｜ 基点：`git merge-base main HEAD` = `b17f8d5afc8007cfd34e54399e7cce71cd6d61f4`（= `main`）
- 环境：Linux WSL 沙箱，Node `v24.15.0`；未 push / 未 merge / 未删 worktree 或分支；未启动/重启/关闭任何桌面端、Electron、Host 进程，未碰真实串口。

## 0. 结论

失败打开（串口 `serial.open` 的 catch 收尾）现在在 `#registry.remove`、`#closeLogPersister` 之后补发 E7 `session.closed`，形状与正常关闭逐字段相同：`{ id, state: 'closed', closedAt }`。该帧是这条会话在事件面的最后一帧；壳树按 E7 删行，因此失败打开的 error 残影行会随 E7 自动消失，`#publishedStates` 也不再残留该 id。成功打开、正常关闭、校验拒绝、SSH 打开失败等其他路径一行未改。

## 1. 改动点

| 文件 | 位置 | 改动 |
|---|---|---|
| `host/serial-service.js` | `:945-947`（串口 `open()` 的 catch 收尾） | `#closeLogPersister` 之后、`throw` 之前补发 `this.#publish('session.closed', { id: sessionId, state: 'closed', closedAt: this.#now() });`。放在 `#registry.remove` 之后，与正常关闭（`:1395`）同一位置语义；事件形状直接复用正常关闭那一份，不新增字段 |
| `host/serial-service.js` | `:388`、`:912` | 两处描述失败打开事件序列的注释由「T1 → T3 成对」改为「T1 → T3 → E7 收尾」 |
| `test/session-state.test.mjs` | `:431-466`（T3 场景） | 期望序列改为 `['session.opening', 'session.error', 'session.closed']`；断言 E7 的 data 恰为 `{ id, state: 'closed', closedAt: 1765500000000 }`（harness 的 now 是固定值）且 `closedAt` 为合法时间；断言该 id 在事件面的最后一帧是 E7；摘掉 handler 通道后逐条相同 |
| `test/tree-model-unit.test.mjs` | `:274-299` | 新增纯函数用例：`sessions.reset → session.opening → session.error → session.closed` 后列表为空；E7 之前 error 行仍在（复现修复前残影） |

说明：

- 客户端结构未改：`applyTreeFrame` 本来就是导出纯函数、且有现成测试文件（`test/tree-model-unit.test.mjs`），所以按任务卡补了这一条；`client-src/ui/tree.js` 一行未动。
- 文档同步：当前 `docs/`、`CONTEXT.md`、`README.md`、`deliverables/` 下**没有**仍在生效的设计文档描述「失败打开只发 opening+error」；描述该行为的 `deliverables/U13-*`、`deliverables/U37-*`、`deliverables/_worktree-archive/*` 均属历史验收/评审/返工记录，按卡不改历史记录，变化只写在本记录。仍在生效的描述就是上表两处源码注释，已同步。

## 2. 测试清单与结果

| # | 用例 | 结果 |
|---|---|---|
| 1 | `session-state`：T3 打开失败序列 = `opening → error → closed`，E7 形状/合法 closedAt/该 id 末帧 | ✔ |
| 2 | `session-state`：① 成功打开仍是 `opening → opened`（不变） | ✔ |
| 3 | `session-state`：④ T8→T10 正常关闭仍是 `closing → closed`，且 E7 只发一条（不变） | ✔ |
| 4 | `session-state`：⑤ T8b error 态关闭仍以 E7 收尾（不变） | ✔ |
| 5 | `tree-model-unit`：`reset → opening → error → closed` 后列表为空（E7 前 error 行存在） | ✔ |
| 6 | `serial-service`：失败 SSH 打开仍只发 `opening → error`（本卡未改 SSH 路径） | ✔ |

定向运行：

```text
node --test test/session-state.test.mjs test/tree-model-unit.test.mjs
→ tests 47 / pass 47 / fail 0 / skipped 0

node --test test/serial-service.test.mjs test/host-events.test.mjs test/host-contract.test.mjs test/host-rpc.test.mjs
→ tests 126 / pass 126 / fail 0 / skipped 0
```

## 3. 变异记录（先红后还原）

改动前 `host/serial-service.js` sha256 = `d69a872f939d2ca1be98759fbab8997c562a646f6b95fe938b6ea135b817324e`；两条变异都从该版本注入，还原后 `cmp` 与 sha256 均逐字节一致。

| 变异 | 注入 | 预期红 | 实测 |
|---|---|---|---|
| M1 | 删除补发的 E7 那一行 | 序列/末帧用例红 | ✖ `wiring: events come from the service transition points, not from handlers`：`actual ['session.opening','session.error']` ≠ `expected [... 'session.closed']`；36 tests / 35 pass / **1 fail** |
| M2 | 把 E7 移到 `#announceError` 之前（串口 catch 的第一行） | 顺序/末帧用例红 | ✖ 同一条用例：`actual ['session.opening','session.closed','session.error']`；36 tests / 35 pass / **1 fail** |

还原验证：`cp` 回备份后 `cmp host/serial-service.js <备份>` 无输出（identical），sha256 回到 `d69a872f…324e`；再跑 `session-state` → 36/36 通过。

## 4. 全量 `npm test` 对比

命令：`npm test`（= `node --test --test-isolation=none "test/*.test.mjs"`）。基线由同一工作树临时 stash 修复后测得，测完 `stash pop` 还原。

| 项 | 基线 `b17f8d5` | 修复后 | 差值 |
|---|---|---|---|
| tests | 1595 | **1596** | +1（新增 tree 纯函数用例） |
| pass | 1575 | **1576** | +1 |
| fail | 10 | **10** | 0 |
| skipped | 10 | **10** | 0 |

失败名单逐条 `diff` 完全相同（排序去重后无差异），与环境基线一致：

1. `composition: every registered action reaches a real dependency (no *-unavailable)`（host-composition）
2. `composition: profiles, guard and log settings are real files, not placeholders`（host-composition）
3. `dist/version 缺失但包版本对 → 调一次 install.js，装后复验通过`（ensure-electron）
4. `已装 45.7.0 / 固定 44.12.2 → npm install --no-save --ignore-scripts electron@44.12.2，旧 dist 不算就绪`（ensure-electron）
5. `版本一致 + 二进制在 → 不调用安装，结果 ok`（ensure-electron）
6. `重装后版本仍不对 → 结果失败，原因含实际版本与固定版本`（ensure-electron）
7. `serial-cli host: 启动宿主时传给它的 TEMP/TMP 是稳定目录，不是会话私有 temp（评审 F1 另一半）`（serial-cli-launcher）
8. `serial-cli unit: 启动宿主用的环境把 TEMP/TMP 还原成稳定目录`（serial-cli-launcher）
9. `serial_session open forwards presence options and permits an intermittent open without portPath`（intermittent-tools）
10. `the SSH draft card offers managed/external/legacy modes and selecting a profile fills the connection fields`（ssh-profile-client）

跳过 10 条与基线相同：5 条 named-pipe 沙箱限制、2 条 `@real-device`、2 条 `@real-ssh`、1 条「只有 Windows 有可验证的 MainWindowTitle」。

## 5. 对旧行为的兼容说明

- **事件面**：失败打开的序列由 `opening → error` 变为 `opening → error → closed`。E7 与正常关闭同一形状、同一字段，消费方（壳树、乐观关闭引擎）本来就按 `{id}` 删行/清 pending，无需改客户端。
- **RPC 结果不变**：E7 在 `throw` 之前发出，失败仍原样抛给动作层（错误码/消息不变），不新增错误码。
- **`#publishedStates`**：诊断里提到的残留（`:268-269` 只在 E7 时删）随本次补发一并消失，后续不会再有「壳看得到、注册表没有」的旧状态参与 presence/state 去重。
- **作用域过滤**：`host/host-server.js:279-283` 对只带 id 的 E7 现查注册表，项目级订阅者查不到就不发。本修复的 E7 在 `#registry.remove` 之后发，与**正常关闭 E7 的位置完全相同**，因此两者对项目级订阅者的可见性一致（壳用 root token = global，能收到；这是既有设计「宁可项目级少一条关闭帧」）。未改变该语义。
- **未改**：成功打开、正常关闭、校验拒绝、重试、SSH 打开/失败路径、动作层、客户端、协议表与事件数（仍 15 个事件）。

## 6. 给 owner 的实机验证步骤

前置：运行包含本分支的构建（当前正在跑的 Host 是旧代码，按规矩本次未重启任何进程）。

1. 打开壳窗口，确认树里没有历史幽灵行（若旧进程留下的残影还在，重载壳窗口即可用新的 `sessions.reset` 清掉，不必重启 Host）。
2. 触发一次**失败打开**：新建/让 agent 打开一个不存在的串口（如 `COM99`），或打开被占用的口。
3. 预期：树里先短暂出现该会话的 `opening`/红点 `error` 行，**随后自动消失**；`sessions.list` 里没有它；再点它不会出现「打不开也删不掉」的常驻行。
4. 回归：正常打开一个真实串口再关闭——树行先出现、关闭后消失；事件流仍是 `opening → opened → closing → closed`。
5. 可选：`GET /events`（root token）里失败那次应看到 `session.opening → session.error → session.closed`，E7 的 data 为 `{id, state:"closed", closedAt}`。

## 7. 遗留与风险

- **SSH 失败打开未改**：`openSshTerminal` 的 catch（`host/serial-service.js:1086-1091`）仍是 `opening → error` 后移除、不发 E7。按任务卡「只修 Host 一处 / 不改其他路径」本次未动；同样的「error 残影行」症状在 SSH 打开失败时理论上仍存在，建议另开任务确认是否按同一语义补齐。
- **历史记录不改**：`deliverables/U13-*`、`U37-*`、`docs/VERIFICATION-*` 等仍写着旧序列/旧残留结论，按卡保持原样，以本记录为准。
- 无其他风险：改动只在失败收尾多一帧通知，且 `#publish` 内部吞掉总线异常，不会影响打开失败本身的返回。
