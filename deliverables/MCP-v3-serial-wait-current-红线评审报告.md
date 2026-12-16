# serial_wait current 契约修订红线评审报告

- 评审对象：`fix/serial-wait-current` @ `8a0ffa5`（基线 `b17f8d5`，即当前 `main`；merge-base 已核对为 `b17f8d5`）
- 修订内容：`1277b5b`（立即命中返回 `status:"current"`，不再伪造事件时间戳/游标）、`8a0ffa5`（INTERMITTENT-DEVICE §6.5 措辞）
- 评审分支：`review/serial-wait-current`（自 `8a0ffa5` 创建；只在本地，未 push/merge）
- 评审方式：只读代码与文档；变异实验仅在本评审分支临时进行并逐一还原；未改动任何其它工作区/分支
- 约束遵守：未启动/停止/重启桌面端、DeepSeek Harness.exe 或 Host；未运行 `npm start`/`smoke-shell`/`ensure-electron`；未接触真实串口

## 结论：不通过

实现、契约测试、权威文档（技术方案 §3、INTERMITTENT-DEVICE §6.5）与全部变异实验均通过；唯一阻塞是**用户入口 README.md 仍把 `serial_wait` 写成「三种结局」并推荐 `serial_session wait-online` 作为 MCP 流程**，与 owner 冻结契约直接矛盾。属文档阻塞，代码无需返工。

- 阻塞项：1（B-1）
- 非阻塞项：4（N-1 ~ N-4）

## 一、阻塞项

### B-1 README.md:102 仍描述旧契约与错误入口

- 现象：README 的 `serial_wait` 条目同时违反 B.9 的两条判据：
  1. **推荐 `serial_session wait-online` 作为 MCP 流程**：「**从不创建会话**（要等待/创建间歇会话请用 `serial_session wait-online`）」；
  2. **把立即命中写成事件/只列三种结局**：「省略=从当前起，当前 presence 已匹配立即返回」「结局三选一：`ok:true,status:"event"`…、`status:"timeout"`…、或 `session/closed`」。
- file:line：`README.md:102`
- 违约点：
  - `deliverables/MCP-v3-技术方案.md:360`（§3.1）：「`serial_session wait-online` 是 DSH 宿主入口，**不在 MCP 工具面上**」；MCP 客户端应走 `serial_open`（`presencePolicy:"intermittent"` + `stableId`）→ `serial_wait` 两步。
  - `deliverables/MCP-v3-技术方案.md:407-425`（§3.3，冻结）：四种结局，立即命中为 `ok:true,status:"current"` + `observedAt`，**不含 `event`**；`event` 仅用于真实迁移。
  - `host/mcp-face.js:71-87` 的工具描述已改为正确语义，README 与其直接矛盾。
- 最小修法：只改 `README.md:102` 一个 bullet：
  - 删除「要等待/创建间歇会话请用 `serial_session wait-online`」，改为「MCP 客户端要等可能尚无会话的设备，先用 `serial_open`（`presencePolicy:"intermittent"` + `stableId`）建会话，再 `serial_wait`；`serial_session wait-online` 是 DSH 宿主入口，不在 MCP 工具面上」；
  - 「结局三选一」→「结局四选一」，补 `ok:true,status:"current"`（带 `observedAt`、无 `event`，仅省略 `afterCursor` 且当前 presence 已匹配时）并注明 `event.timestamp` 是记录时间、不是调用时间；
  - 其余错误分支文字保持不变。
- 验证：`grep -n "结局三选一\|要等待/创建间歇会话" README.md` 应无输出；人工对照该 bullet 与 `host/mcp-face.js:71-87` 的四结局表述逐项一致。

## 二、非阻塞项

### N-1 docs/DETAIL.md:117 仍写「三种结局」

- `docs/DETAIL.md:117`：「区分 `event`/`timeout`/`session-closed` **三种结局**且从不创建会话」。
- 与 §3.3 四种结局不符（缺少 `current`）。建议改为「区分 `current`/`event`/`timeout`/`session-closed` 四种结局（立即命中带 `observedAt`，不伪造 `event`）」。
- 不阻塞：属功能总览的一句话摘要，非规范章节，且同段「从不创建会话」正确。

### N-2 deliverables/MCP-v3-技术方案.md:17、:898 残留「三种结局」

- `:17`（目标表第 3 行）：「三种结局用 `status` + 错误码区分」；
- `:898`（D2 接口输出）：「`serial.wait` 行为与三种结局」。
- 同文件规范章节已是四种结局（§3.1:360、§3.3:407、§6.2 D2:975），仅摘要行未同步。建议把两处「三种」改为「四种（current/event/timeout/closed）」。

### N-3 deliverables/MCP-v3-技术方案.md:447 事件示例的 `session` 投影与实现不一致

- §3.3 事件结局示例第 447 行：`"session": { "id": "serial-1", "path": "COM19", "state": "connected", "presence": "online" }`。
- 实现 `host/serial-session.js:1161-1168` 的 `#presenceSession()` 用 `publicStateOf('serial', state)`，`connected` 的公开状态是 `open`；§3.3:496 也明确「`session` 投影…状态为公开映射后的值」，同节 current/timeout 示例均为 `"state": "open"`。测试 `test/serial-wait.test.mjs:210` 亦断言 `session.state === 'open'`。
- 建议把该行 `session.state` 改为 `"open"`（`event.state` 仍是内部 `"connected"`，不动）。此为修订前既有示例漂移，非本次改动引入。

### N-4 test/host-contract.test.mjs:721 与 stub 仍是旧返回形状

- `test/host-contract.test.mjs:721`：`'serial.wait': ['status', 'event', 'elapsedMs', 'session']`；对应 stub（约 `:801-812`）只返回旧的事件形状。
- 该表驱动测试用 stub 自己造形状再断言键集合，属自洽检查：修订后 `current`/`timeout` 形状不会被它覆盖，也不会因此变红。
- 建议后续把 `serial.wait` 的三种成功形状（current/event/timeout）分别显式断言，至少更新表项与 stub 注释，避免「冻结返回表」名存实亡。不阻塞：action 层与 MCP 层的真实形状已由 `test/serial-wait.test.mjs:603-664,724-753` 与 `test/mcp-face.test.mjs:646-683` 覆盖。

## 三、逐项核对

| 项 | 结论 | 证据 |
|---|---|---|
| A1 立即命中返回 `current` + `observedAt`，无 `event`/`timeout` | 通过 | `host/serial-session.js:1088-1102`；`test/serial-wait.test.mjs:154-188`（连续两次、各自落在调用窗口）；`test/mcp-face.test.mjs:646-683`（扁平载荷逐键相等） |
| A2 `event`/`timestamp` 只来自真实迁移记录 | 通过 | `host/serial-session.js:1171-1178` + `host/serial-event.js:100-114`（`timestamp = hostIsoTime(record.hostTime)`），记录时 `hostTime: Date.now()` 于 `host/serial-session.js:1188`；`test/serial-wait.test.mjs:190-220`；变异 M2-13d 红 |
| A3 `afterCursor` 语义（严格更大、先扫后等、绝不返回 current） | 通过 | 立即命中门 `host/serial-session.js:1088`；扫描 `:1079-1083`；校验 `:1046-1048`、`:1062-1078`；`test/serial-wait.test.mjs:222-242`；额外变异 X-1 红 |
| A4 timeout/closed/ambiguous/abort 行为不变 | 通过 | 未改动分支：closed `:1053-1060`、ambiguous `:1085-1087`、timeout `:1111-1119`；`test/serial-wait.test.mjs:314-480,506-568`；`wait-online` 回归 5/5 |
| A5 action 层与 MCP 信封 | 通过 | `host/actions.js:1145-1185`（未改）、`host/mcp-face.js:511-524`（扁平 `{ok:true,...value}`）；`test/serial-wait.test.mjs:603-664,724-753,857+` |
| A6 工具描述 | 通过 | `host/mcp-face.js:71-87`：无 `serial_session`，写明 `serial_open`+`presencePolicy`+`stableId`、`status:"current"`/`observedAt`、「never the call time」、四结局；`test/mcp-face.test.mjs:354-366` |
| B7 技术方案 §3 与实现一致 | 通过（残留见 N-2/N-3） | §3.1:360、§3.2:404、§3.3:407-496、§3.4:494-505、§6.2 D2 M2-13:975 均已同步 |
| B8 INTERMITTENT-DEVICE §6.5 | 通过 | `docs/INTERMITTENT-DEVICE.md:160-170`：两步流程 `:162`、afterCursor/current `:166`、四结局 `:168` |
| B9 其它文档残留 | **不通过（B-1）** | `README.md:102` 阻塞；`docs/DETAIL.md:117` 见 N-1；方案摘要见 N-2 |
| C10 测试覆盖 | 通过 | current（两次）、真实迁移时间戳、afterCursor 不给 current、timeout/closed/abort/并发、action 层、MCP 扁平层均有专测 |
| C11 变异实验 | 通过 | M2-13a/d/e 均先红后绿，输出见下 |
| C12 全量 `npm test` | 通过 | 1598/1578/10/10，与声明基线逐项一致，见下 |
| C13 编码与行尾 | 通过 | `test/encoding.test.mjs` 6/6；`git diff --check b17f8d5..HEAD` exit 0；改动文件均 LF |

## 四、变异实验结果

所有变异只在 `review/serial-wait-current` 工作区临时施加，随后 `git checkout -- <file>` 还原；每次还原后聚焦套件 49/49、`git status --short` 为空。

| 变异 | 施加位置 | 期望 | 实际 | 还原后 |
|---|---|---|---|---|
| M2-13a 还原旧「伪造事件」立即命中 | `host/serial-session.js` 立即命中分支 | 红 | 44 pass / 5 fail | 49/49 |
| M2-13d `event.timestamp` 改用 `Date.now()` | `host/serial-event.js:101`（`presenceEventPayload` 的 `hostTime`） | 红 | 48 pass / 1 fail | 49/49 |
| M2-13e 立即命中守卫 `if (true)` | `host/serial-session.js:1090`（`currentPresence === event`） | 红 | 42 pass / 7 fail | 49/49 |
| X-1 去掉 `afterCursor === undefined` 门 | `host/serial-session.js:1088` | 红 | 46 pass / 3 fail | 49/49 |
| X-2 冻结 `observedAt`（额外） | `host/serial-session.js:1095` | 红（本轮） | 48 pass / 1 fail | 49/49 |

### M2-13a（还原旧行为）— 红

```text
ℹ tests 49
ℹ pass 44
ℹ fail 5
✖ results: serial_wait immediate hit flattens to status:current with observedAt and no event
✖ waitForPresence: omitted afterCursor reports status:current with observedAt and no fabricated event
✖ waitForPresence: intermittent offline → online transition and ambiguous target mismatch
✖ serial.wait action: sessionId waits for a presence event and preserves session/closed details
✖ serial.wait action: stableId lookup never creates sessions; ambiguous stableId reports device/ambiguous
```

断言样例（MCP 层）：`'event' !== 'current'`，`test/serial-wait.test.mjs:616`。

### M2-13d（timestamp 取调用时刻）— 红

```text
ℹ tests 49
ℹ pass 48
ℹ fail 1
✖ waitForPresence: real transitions still resolve status:event with the recorded cursor and timestamp
  AssertionError [ERR_ASSERTION]: event.timestamp 只能来自真实迁移记录
  false !== true
      at test/serial-wait.test.mjs:219:10
```

### M2-13e（立即命中守卫恒真）— 红

```text
ℹ tests 49
ℹ pass 42
ℹ fail 7
✖ waitForPresence: real transitions still resolve status:event with the recorded cursor and timestamp
✖ waitForPresence: non-matching current presence waits for the next transition and reports offline reason
✖ waitForPresence: timeout resolves with session snapshot fields
✖ waitForPresence: abort rejects with session/aborted before and during the wait
✖ waitForPresence: concurrent waiters share one transition and settle independently
✖ serial.wait action: sessionId waits for a presence event and preserves session/closed details
✖ serial.wait action: timeout, afterCursor validation and cursor-expired keep details
```

断言样例：`'current' !== 'event'`（非匹配当前态被误报为 current）。

### X-1（去掉 afterCursor 门）— 红

```text
ℹ tests 49
ℹ pass 46
ℹ fail 3
✖ waitForPresence: afterCursor never returns current for an already-matching presence
✖ waitForPresence: suspend/resume records only presence changes and scans retained events by cursor
✖ waitForPresence: closing suppresses presence events while the transport release is still pending
```

断言样例：`'current' !== 'timeout'`（带 afterCursor 的已匹配当前态本应超时等待下一个事件）。证明 `host/serial-session.js:1088` 的门是契约的一部分，不是冗余判断。

### X-2（冻结 observedAt，额外实验）— 红

```text
ℹ tests 49
ℹ pass 48
ℹ fail 1
✖ waitForPresence: omitted afterCursor reports status:current with observedAt and no fabricated event
  AssertionError [ERR_ASSERTION]: observedAt 是本次调用的 Host 观测时刻
  false !== true
      at test/serial-wait.test.mjs:180:12
```

说明：该用例用每次调用的墙钟窗口校验 `observedAt`；若两次连续调用恰好落在同一毫秒，冻结值与合法值不可区分，存在极小概率假绿。本轮被抓红。此为测试稳健性提示，不构成契约问题。

## 五、全量测试与基线对照

命令（WSL 子工作区需显式指定 git 目录，见「评审环境说明」）：

```bash
npm test
```

结果：

```text
ℹ tests 1598
ℹ pass 1578
ℹ fail 10
ℹ skipped 10
ℹ todo 0
ℹ duration_ms 256476.059851
```

与任务声明基线 `1598 / 1578 pass / 10 fail / 10 skipped` **逐项一致**。10 个失败逐一对照：

| # | 测试位置 | 失败测试 | 归类 |
|---|---|---|---|
| 1 | `test/ensure-electron.test.mjs:59` | 版本一致 + 二进制在 → 不调用安装，结果 ok | 环境基线（electron/npm 路径） |
| 2 | `test/ensure-electron.test.mjs:66` | dist/version 缺失但包版本对 → 调一次 install.js，装后复验通过 | 同上 |
| 3 | `test/ensure-electron.test.mjs:75` | 已装 45.7.0 / 固定 44.12.2 → npm install …，旧 dist 不算就绪 | 同上 |
| 4 | `test/ensure-electron.test.mjs:89` | 重装后版本仍不对 → 结果失败，原因含实际版本与固定版本 | 同上 |
| 5 | `test/host-composition.test.mjs:161` | composition: every registered action reaches a real dependency | 环境基线（真实依赖不可用） |
| 6 | `test/host-composition.test.mjs:305` | composition: profiles, guard and log settings are real files | 同上 |
| 7 | `test/serial-cli-launcher.test.mjs:292` | serial-cli unit: TEMP/TMP 还原成稳定目录 | 环境基线（TEMP 路径差异） |
| 8 | `test/serial-cli-launcher.test.mjs:673` | serial-cli host: 传给宿主的 TEMP/TMP 是稳定目录 | 同上 |
| 9 | `test/intermittent-tools.test.mjs:95`（断言 `:110`） | serial_session open forwards presence options … | 环境基线（actual 多出 `agent:'dsh'`、`scope:{...}` 身份字段） |
| 10 | `test/ssh-profile-client.test.mjs:117`（断言 `:125`） | SSH draft card offers managed/external/legacy modes … | 环境基线（actual 多出 `projectKey`） |

无任何 `serial_wait` / `serial-session` / `mcp-face` / `serial-event` 用例失败；失败集合与声明基线完全相同。本分支相对 `b17f8d5` 仅改 6 个文件（技术方案、INTERMITTENT-DEVICE、`host/mcp-face.js`、`host/serial-session.js`、`test/mcp-face.test.mjs`、`test/serial-wait.test.mjs`），未触碰上表失败测试对应的实现路径。

## 六、聚焦套件、编码与回归

- 聚焦套件 `test/serial-wait.test.mjs` + `test/mcp-face.test.mjs`：`tests 49 / pass 49 / fail 0`。
- 编码守卫 `node --test --test-isolation=none test/encoding.test.mjs`：`tests 6 / pass 6 / fail 0`（LF、`.gitattributes`、UTF-8 均通过）。
- `git diff --check b17f8d5..HEAD`：exit 0，无空白/行尾告警；改动文件均为 LF。
- `wait-online` 回归：`test/intermittent-tools.test.mjs` 名称过滤 `wait-online` → `tests 5 / pass 5 / fail 0`（`serial_session wait-online` 契约未受共用等待器影响）。
- `git status --short`：每次变异还原后与最终交付前均为空。

## 七、文档残留扫描

| 位置 | 内容 | 级别 |
|---|---|---|
| `README.md:102` | 「结局三选一」+「要等待/创建间歇会话请用 `serial_session wait-online`」 | **B-1 阻塞** |
| `docs/DETAIL.md:117` | 「区分 `event`/`timeout`/`session-closed` 三种结局」 | N-1 |
| `deliverables/MCP-v3-技术方案.md:17` | 「三种结局用 `status` + 错误码区分」 | N-2 |
| `deliverables/MCP-v3-技术方案.md:898` | 「`serial.wait` 行为与三种结局」 | N-2 |
| `deliverables/MCP-v3-技术方案.md:447` | 事件示例 `session.state:"connected"`，应为公开映射 `"open"` | N-3 |
| `test/host-contract.test.mjs:721` + stub | `serial.wait` 返回键表仍是旧 event-only 形状 | N-4 |
| `deliverables/MCP-v3-技术方案.md:360,404,407-496,975` | 四结局/current/afterCursor 语义 | 正确 |
| `docs/INTERMITTENT-DEVICE.md:160-170` | 两步流程、current、四结局 | 正确 |
| `host/mcp-face.js:71-87` | 工具描述（四结局、`serial_open` 流程、never the call time） | 正确 |

## 评审环境说明

- 评审在 Orca 派发的 WSL 子工作区 `.../orca/workspaces/dsh-io-workbench/blenny` 进行，其 `.git` 文件的 `gitdir:` 是 Windows 绝对路径，WSL git 会误判为相对路径（`fatal: not a git repository`）。因此所有 git/测试命令显式设置：

  ```bash
  export GIT_DIR=/mnt/c/Users/Administrator/Documents/projects/dsh-io-workbench/.git/worktrees/blenny
  export GIT_WORK_TREE=/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/blenny
  ```

  这是评审环境适配，不是仓库缺陷；不设置时 `test/encoding.test.mjs` 的 3 个 git 子进程用例会以 exit 128 失败，设置后 6/6 通过。
- 全量测试与变异测试均为本地 Node 测试进程，未启动应用、未访问真实串口、未触碰 owner 的桌面端/Host 及其它工作区（`fulmar`/`auk`/`kaluga`）。
- 证据日志（评审机 `/tmp/review-logs/`，不随仓库交付）：`focused-green-clean.txt`、`npm-test-clean.txt`、`mut-M2-13a-red.txt`、`mut-M2-13a-restored-green.txt`、`mut-M2-13d-red.txt`、`mut-M2-13d-restored-green.txt`、`mut-M2-13e-red.txt`、`mut-M2-13e-restored-green.txt`、`mut-X1-red.txt`、`mut-X1-restored-green.txt`、`mut-X2-freeze-red-or-green.txt`、`wait-online-regression.txt`。本报告中的数字与失败清单均摘自上述原始输出。
