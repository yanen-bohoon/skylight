# 新一代技术架构阶段 2B —— F6 持久化水位 自测记录（item 102）

- 分支：`arch-tech-stage2b`
- 基点：main `84fb9be`（`git merge-base main HEAD` 应为 `84fb9be`；本记录随分支首次提交）
- 范围：F6（P2，分离写入与同步水位，报告真实落后、最后成功时间与在途量）
- 未触碰：对外 41 动作 / 12 MCP 工具 / CLI / UI / 错误码族 / 日志文件格式；1B WIP、设备、安装包
- 输入：`docs/architecture/明窗新一代技术架构设计报告-v1.0.md`「对用户说清数据保存到了哪一步」、
  `docs/architecture/evidence/源码架构审计.md` F6（`host/log-archive.js:707/997/1084-1095`）

---

## 1. 字段与语义

### 1.1 报告水位（新增字段，旧字段一律保留）

入口是既有内部状态接口：`SessionLogWriter.stats()`（`host/log-archive.js`）与
`SerialSession.getPersistenceStats()`（`host/serial-session.js`）。两者都只做**新增字段**，
旧字段名/含义/类型不变；`logs.settings` 的 RPC 形状未改（仍为原六项），公开动作结果、
MCP 工具、CLI、UI、错误码与 `lines.ndjson`/`meta.json` 数据格式零改动。

| 字段 | 类型 | 语义 |
|---|---|---|
| `configuredFsyncInterval` | number | Host 实际生效的同步周期（构造时钳位/回退后的值，200..5000ms；非法值→默认 1000）。**只是配置，不是最坏损失上界** |
| `lastDurableAt` | number \| null | 最近一次成功 `handle.sync()` 完成时的 `now()`（毫秒）；从未成功过为 `null`。失败不更新 |
| `durabilityLag` | number | `now() - 最老一条「已接纳但还没 durable」的行的接纳时刻`；全部 durable 时为 0。由真实接纳/sync 时刻算出，**不读配置** |
| `inFlightBytes` | number | 还没确认 durable 的字节 = `queuedBytes`（还在写队列） + `bytesWritten - bytesDurable`（已写进文件但未 fsync）。flush/close 成功后为 0 |
| `linesAccepted` / `linesPersisted` / `linesDurable` | number | 旧三层计数，语义不变：入队 / `write()` 已返回 / `fsync()` 已确认 |
| `fsyncIntervalMs` / `crashWindowMs` | number | 旧字段保留；值仍等于配置周期。注释与 README 明确：`crashWindowMs` 只表示配置，真实落后看 `durabilityLag` |
| `bytesQueued` / `bytesWritten` / `queuedBytes` | number | 旧字节计数保留；`inFlightBytes` 不改变它们的含义 |

### 1.2 不变量

1. `linesDurable <= linesPersisted <= linesAccepted`（成功路径）。flush/close 成功后三者相等。
2. `durabilityLag === 0` ⇔ 没有「已接纳未 durable」的行（失败后被判丢失的行不算）。
3. `inFlightBytes >= queuedBytes`；flush/close 成功后为 0；失败后只保留「已写进文件但未 sync」的部分。
4. `lastDurableAt` 只在 `handle.sync()` 成功后前进；失败（`logs/fsync-failed`）或排空超时都不更新。
5. `durabilityLag` 可以远大于 `configuredFsyncInterval`，这正是 F6 要暴露的事实。

### 1.3 失败语义

- `logs/write-failed`（磁盘满/权限/目录消失）：`#reportFailure` 清空写队列、清掉这些行的
  「等待 sync」时间线（它们已计入 `linesLost`），`inFlightBytes` 只保留已写未 sync 的字节，
  `durabilityLag` 不再为丢失行增长。
- `logs/fsync-failed`：`dirty` 保持、`linesDurable` 不前进、`lastDurableAt` 不更新；
  `inFlightBytes` 与 `durabilityLag` 如实反映已写未确认的那段。
- `logs/drain-timeout`：可能仍有 write 在飞，**绝不并发调用 sync**；没写成的行计进
  `linesLost`，已写未 sync 的区间继续由 `durabilityLag` 报告。

---

## 2. 实现机制（`host/log-archive.js`）

1. **批次预算**：`MAX_PERSIST_BATCH_BYTES = 256 KiB`。排空循环按整行切批（单行超预算也至少
   取一行，绝不切半行），批次边界就是「上一批写完、下一批没开始」的安全串行点。
   队列用头指针推进，取空或头指针积压时才压缩，不逐批 `shift/splice`。
2. **时间预算到点不再无限后推**：定时器到点时若还在写，只置 `#fsyncDue`；写循环在下一个
   批次边界消费并 `await #syncNow()`。旧逻辑「遇 draining/queue 非空就再等一个周期」在持续
   积压下会把 sync 永远推迟，这是 F6 的根因。
3. **定时器在写循环内也安排**：每批写完后调用 `#scheduleFsync()`。否则队列一直非空、写循环
   永不结束时，定时器根本没机会被挂上（本轮开发中实测到，见 §3.4）。
4. **sync 与 write 不并发**：`#syncPromise` 保证同一时刻只有一个 sync 在飞；写循环在每批
   开始前等待在途 sync，定时器也复用同一个 promise。`#performSync` 里才更新
   `linesDurable`/`bytesDurable`/`lastDurableAt` 并消费时间线。
5. **关闭顺序不变**：`close()` 仍是「有界排空 → 清定时器 → fsync → 记 `closedAt` → 删租约 →
   关句柄」；排空超时后不并发 sync。
6. **README 更正**：删除「崩溃最多丢最近 1 秒」的严格上界表述，改为「同步周期只是配置，
   真实落后看 `durabilityLag`/`lastDurableAt`/`inFlightBytes`」。

---

## 3. 假 fs 延迟证据

新用例文件 `test/log-durability.test.mjs`（9 条）。假 fs 只包真实句柄的 `write`/`sync`，
可注入每次 write 的延迟、write 失败（ENOSPC）、sync 失败（EIO），并记录
`writesInFlight` / `syncsDuringWrite` / sync 时队列是否非空。

### 3.1 持续积压：lag 真实增长（200ms 周期 vs 每次 write 300ms）

独立证据脚本（与用例同一夹具）实测，`configured=200`：

```text
t_ms  accepted persisted durable lag_ms inFlightBytes queuedBytes lastDurableAt
 101        90         0       0     91          6800        6800 null
 201       190         0       0    191         15300       15300 null
 301       290         0       0    291         23800       23800 null
 403       380        10       0    393          7650        6800 null
 604       580        10       0    594         24650       23800 null
 705       680       300     300    386          2550        2550 669
 807       780       300     300    488         11050       11050 669
 908       880       300     300    589         19550       19550 669
1011       980       650     300    692         33150        3400 669
1211      1180       650     300    892         50150       20400 669
1413      1370       940     940    438          3400        3400 1361
1614      1570       940     940    639         20400       20400 1361
during-backlog syncs= 2 syncsWithBacklog= 2 syncDuringWrite= 0 configured= 200
after-flush accepted/persisted/durable= 1570 1570 1570 lag= 0 inFlight= 0 lastDurableAt-set= true
```

- `durabilityLag` 从 91→191→291 连续增长，峰值 993ms，**是配置周期 200ms 的约 5 倍**。
- `lastDurableAt` 只在真正 sync 后出现并前移（669 → 1361）。
- 两次 sync 都发生在写队列仍非空时（`syncsWithBacklog=2`），`syncDuringWrite=0`。
- flush 后三层计数相等，lag/inFlight 归零。

### 3.2 水位字段与三层计数（固定时钟）

`configuredFsyncInterval=1000`，接纳 5 行后把注入时钟拨快 750ms：

- sync 前：`lag=750`、`lastDurableAt=null`、`inFlightBytes=bytesQueued`、`durable=0`；
- flush 后：`durable=5`、`lastDurableAt=注入时钟`、`lag=0`、`inFlightBytes=0`；
- 再接纳 2 行并拨快 400ms：`lag=400` 重新开始。

「只报配置」反证：`configuredFsyncInterval=5000` 时接纳 3 行、拨快 125ms，`durabilityLag=125`
（既不是 5000，也不是 0）。

### 3.3 失败标记（假 fs 注入）

```text
write-fail: {"failed":{"code":"logs/write-failed","message":"no space","lostLines":4},
             "accepted":4,"persisted":0,"durable":0,"lost":4,
             "lastDurableAt":null,"lag":0,"inFlight":0}
sync-fail:  {"failed":{"code":"logs/fsync-failed","message":"EIO","lostLines":0},
             "accepted":6,"persisted":6,"durable":0,
             "lastDurableAt":null,"lag":42,"inFlight":492}
```

写失败：队列中的 4 行判丢失，不再冒充「等待 sync」。fsync 失败：6 行已写但 durable 停住，
`lastDurableAt=null`，`durabilityLag=42ms`、`inFlightBytes=492` 如实报告。

### 3.4 关闭顺序（慢盘 40ms/write，周期 5000ms，不等排空直接 close）

```text
events: write:start → write:end → sync:start → sync:end → close
stats:  accepted=120 persisted=120 durable=120 lag=0 inFlight=0 lastDurableAt=set
```

关句柄是最后一步；`write:end < sync:start < sync:end < close`。

### 3.5 用例清单

| 用例 | 覆盖 |
|---|---|
| F6 水位字段：…三层计数一致 | 字段存在、语义、flush 前后、`lastDurableAt`、`inFlightBytes` |
| durabilityLag 是实测落后，不是配置推导 | 配置 5000 / 实测 125，反「只报配置」 |
| 慢盘持续积压：write 延迟超过 fsync 周期… | 200ms 周期 vs 300ms write，lag 峰值 >200、连续增长、计数单调 |
| 持续积压也在安全串行点 sync | sync 不与 write 并发、至少一次 sync 时队列非空 |
| 关闭排空与 sync 顺序 | 慢盘 + 未排空直接 close，顺序与三层计数 |
| 磁盘满：write 失败标记… | ENOSPC → `logs/write-failed`、lost、在途/落后不撒谎 |
| fsync 失败：标记 `logs/fsync-failed`… | durable 停住、`lastDurableAt` 不前进、lag/inFlight 如实 |
| 内部状态接口：`SerialSession.getPersistenceStats` | 新字段穿过会话状态接口，旧字段仍在 |
| 批次预算：单批不超过 `MAX_PERSIST_BATCH_BYTES` | 常量 256 KiB；~1 MiB 积压可分批复用批边界 sync |

---

## 4. 测试与全量

运行方式（WSL worktree 必须显式指定 git 目录，否则 `encoding` 的 git 子进程会红）：

```sh
export GIT_DIR=/mnt/c/Users/Administrator/Documents/projects/dsh-io-workbench/.git/worktrees/trout
export GIT_WORK_TREE=/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/trout
npm test
```

| 口径 | 总数 | 通过 | 失败 | 跳过 |
|---|---:|---:|---:|---:|
| 基线 main `84fb9be`（任务给定） | 1808 | 1791 | 7 | 10 |
| 本卡 | **1817** | **1800** | **7** | **10** |
| delta | **+9** | **+9** | 0 | 0 |

新增 9 条全部来自 `test/log-durability.test.mjs`，无既有用例改动。

定向回归（均绿）：

| 命令 | 结果 |
|---|---|
| `node --test --test-isolation=none test/log-durability.test.mjs` | 9/9 通过 |
| `node --test --test-isolation=none test/log-persist.test.mjs` | 36/36 通过 |
| `node --test --test-isolation=none test/raw-bytes.test.mjs` | 28/28 通过 |
| `node --test --test-isolation=none test/architecture.test.mjs test/architecture-guard-mutations.test.mjs test/host-contract.test.mjs test/log-viewer.test.mjs` | 128/128 通过 |

7 条红名单与基线逐条同名（全部为环境基线，无新增）：

- ensure-electron ×4：`版本一致 + 二进制在…`、`dist/version 缺失但包版本对…`、
  `已装 45.7.0 / 固定 44.12.2…`、`重装后版本仍不对…`
- host-composition ×2：`composition: every registered action reaches a real dependency…`、
  `composition: profiles, guard and log settings are real files, not placeholders`
- intermittent-tools ×1：`serial_session open forwards presence options…`

---

## 5. 变异验证

在 `host/log-archive.js` 上逐条注入、跑 `test/log-durability.test.mjs`、再逐字节恢复。
恢复前后 SHA256 均为 `6a4bb41ba91efc78ab7afabeaf25e1a59851882836d7e50a6c9e81d637071a6f`。

| 变异 | 改动 | 结果 | 红在哪 |
|---|---|---|---|
| M1 lag 不增长 | `#durabilityLag()` 恒返回 0 | **4 红** | 水位字段、非配置、慢盘增长、fsync 失败 |
| M2 只报配置 | `#durabilityLag()` 返回 `#fsyncIntervalMs` | **7 红** | 字段/非配置/增长/关闭顺序/磁盘满/会话接口/批次预算 |
| M3 关闭不排空 | `close()` 的 `waitForDrain` 改为 `true` | **1 红** | 关闭排空与 sync 顺序（事件序列/三层计数） |
| M4 不记最后耐久时间 | 删除 `#lastDurableAt = #now()` | **3 红** | 水位字段、关闭顺序、会话接口 |
| M5 在途恒 0 | `#inFlightBytes()` 恒返回 0 | **3 红** | 水位字段、慢盘增长、fsync 失败 |
| M6 sync 等队列排空 | 定时器到点遇积压直接 return（旧行为） | **1 红** | 持续积压安全串行点（`syncsWithBacklog`/`syncs`） |
| M7 写失败不标记 | 删除 drain catch 里的 `#reportFailure` | **1 红** | 磁盘满（`failed` 为空） |

恢复后重跑新用例 9/9 绿，并再次跑全量得到 §4 的数字。

---

## 6. 对外契约核对

- **41 动作 / 12 MCP 工具**：`host/protocol.js`、`host/actions.js`、`host/mcp-face.js` 未改；
  `architecture.test.mjs` 的登记表/工具面守卫绿；未新增动作或工具。
- **CLI / UI / client-src / client.js**：未改；`client-src-drift`、`encoding` 守卫绿。
- **错误码**：未新增；失败仍复用既有 `logs/write-failed`、`logs/fsync-failed`、
  `logs/drain-timeout`、`logs/target-missing` 等。
- **数据格式**：`lines.ndjson` / `meta.json` / `.writing` / 压缩索引 / raw 文件零改动；
  RPC 信封与 `logs.settings` 的六项形状零改动。
- **入口**：新增字段只出现在内部状态接口 `SessionLogWriter.stats()` /
  `SerialSession.getPersistenceStats()`；旧字段（含 `crashWindowMs`）全部保留。

---

## 7. 未验证 / 遗留

1. **真实慢盘/坏道未测**：所有慢盘、磁盘满、fsync 失败都由可注入假 fs 句柄构造；未在真实
   USB/网络盘、Windows 杀软/写缓存开启的场景下量 fsync 墙钟行为。目标平台是 Windows，
   本轮全量跑在 WSL（Node v24.15.0 / Linux）。
2. **真实断电/杀进程未测**：`durabilityLag`/`lastDurableAt` 是运行时诊断；崩溃瞬间内存里的
   接纳计数与时间线会一起消失（既有边界，未改变）。未做真实断电后重开核对最后确认区间。
3. **`durabilityLag` 的时钟口径**：用注入的 `now()`（生产是 `Date.now`），落后是墙钟毫秒；
   不处理系统时钟回拨（回拨时按 0 钳位）。
4. **`getPersistenceStats` 仍未接到公开动作/UI**：本卡按任务允许的「内部状态接口」交付；
   界面若要展示，需要在后续卡里以**新增字段**方式接出（本卡不改 UI/动作面）。
5. **raw 写入器**：`host/raw-log.js` 的字节水位未改（本卡范围是文本行持久化）；raw 的
   `persistedBytes` 仍不等于「已 fsync」。
6. **批次预算的吞吐影响未做基准**：256 KiB 切批增加了写调用次数（正常盘一次写仍很小），
   未在大流量下端到端对比 CPU/系统调用；`log-persist` 的 10 万行用例仍绿。
7. **失败后的 sync 重试**：`logs/fsync-failed` 后写入器按既有语义永久失败，未实现自动重试；
   本卡只保证水位字段如实报告，不改变失败恢复策略。
8. **1B WIP / 设备 / 安装**：未查看、未改动 `arch-v1-batch1b`、真实串口设备与安装包。
