# U-log-persist-retention · 第三轮（owner 定值 + P1-5/6/7）报告（寇豆码）

- 对应消息：`msg_68effcabdb44`（owner 拍板 fsync 1 秒 / 3 天 + 每项目 2 GB）与
  `msg_c76db26cd721`（2 GiB 默认值、P1-6、P1-5、P1-7）
- 工作区 `C:/Users/Administrator/orca/workspaces/dsh-io-workbench/log-persist`，基线 `70933b5`，改动未提交
- 环境 Windows / NTFS / Node v24.15.0；所有实验都在 `%TEMP%` 临时目录，**没有在真实
  `%USERPROFILE%\.dsh\storages\io-workbench\logs` 下创建或删除任何东西**
- `client-src/**`、合帧、面板节流、回压水位常量：未动（`build-client` 无 diff）

---

## 0. 一句话结论

owner 定的两处默认值已落地（**fsync 1 秒 / 保留 3 天 + 每项目 2 GiB，两层先触发者生效**），
P1-6（作用域）、P1-5（排空超时 + 写队列硬上限）、P1-7（坏行跳过计数）全部实现并有必红用例；
本轮 **33 条变异 33 红**，`npm test` 见 §7。

---

## 1. 默认值落地（原文）

`README.md` 的配置表（「配置与数据 → 串口日志落盘与保留期（Host 侧）」）现在是：

```
| `logRetentionDays` | `DSH_SERIAL_LOG_RETENTION_DAYS` | `3` | 按天保留。**0 或负数 = 不按天删**，但仍受下面的容量上限约束 |
| `logMaxProjectBytes` | `DSH_SERIAL_LOG_MAX_PROJECT_BYTES`（也认 `DSH_SERIAL_LOG_PROJECT_MAX_BYTES`） | `2147483648`（**2 GiB**） | 每项目容量上限。与「3 天」**两层同时生效、谁先触发谁删**；`0` = 关掉容量这一层 |
| `logFsyncIntervalMs` | `DSH_SERIAL_LOG_FSYNC_INTERVAL_MS` | `1000` | fsync 间隔（200..5000 ms）⇒ **崩溃最多丢最近 1 秒**。**0 不是「关掉 fsync」**，会被当成默认值并告警 |
| `logCompressOnClose` | `DSH_SERIAL_LOG_COMPRESS_ON_CLOSE` | `true` | 会话关闭后把 `lines.ndjson` 压成 `lines.ndjson.gz`（实测约 11.8×，容量压力主要靠它降） |
| `logPruneIntervalMs` | `DSH_SERIAL_LOG_PRUNE_INTERVAL_MS` | `3600000` | 定时清理间隔（按小时级；最低 1 分钟）。每次只打一行汇总日志…… |
| `logDrainTimeoutMs` | `DSH_SERIAL_LOG_DRAIN_TIMEOUT_MS` | `5000` | `close()`/`flush()` 等写队列排空的上限；超时**如实报 `logs/drain-timeout`** 并把没写成的行记进丢失数…… |
```

- 代码侧：`DEFAULT_MAX_PROJECT_BYTES = 2 * 1024 * 1024 * 1024`（**2147483648**，不再留 0）、
  `DEFAULT_PRUNE_INTERVAL_MS = 3600000`（1 小时）、`DEFAULT_DRAIN_TIMEOUT_MS = 5000`。
  `resolveLogArchiveSettings({})` 实测输出：

  ```
  {"retentionDays":3,"fsyncIntervalMs":1000,"maxProjectBytes":2147483648,
   "compressOnClose":true,"pruneIntervalMs":3600000,"drainTimeoutMs":5000,"warnings":[]}
  ```
- 名字对齐：owner 写作 `logProjectMaxBytes`，代码/README 一直是 `logMaxProjectBytes`；
  现在**两个环境变量都认**（`DSH_SERIAL_LOG_PROJECT_MAX_BYTES` 优先），实测别名可用
  （`DSH_SERIAL_LOG_PROJECT_MAX_BYTES=1024` → `maxProjectBytes: 1024`）。
- 「会话诊断」里也能看到崩溃窗口：`SerialSession.getPersistenceStats()` 现在返回
  `fsyncIntervalMs` 与 **`crashWindowMs`**（= fsync 间隔，默认 1000），
  另外还有 `maxQueuedBytes` / `drainTimedOut`。
- 定时清理每次**只打一行**汇总（`index.js` 的 `onPrune`）：
  `[serial-log] 日志清理：项目 N 个，按天删 a 个，按容量淘汰 b 个，释放 X 字节，错误 e 条`。

---

## 2. 交付问题 1：2 GiB 如何计量

**只算「本项目目录下、本模块创建的会话目录」里的直接文件**（`lines.ndjson` / `lines.ndjson.gz` /
`lines.ndjson.gz.index.json` / `meta.json` / `.writing`），**按磁盘实际大小**，所以**压缩后就是压缩后大小**。
项目目录下别人放的文件、别人家的目录不计入（也不会被删）。

实测（`_evidence3.mjs` §1，临时目录）：

```
压缩前的体积 = 176890
压缩后的会话目录文件 = [{"name":"lines.ndjson.gz","bytes":10807},
                        {"name":"lines.ndjson.gz.index.json","bytes":77},
                        {"name":"meta.json","bytes":118}]
进行中的会话目录文件 = [{"name":".writing","bytes":89},{"name":"lines.ndjson","bytes":9090},{"name":"meta.json","bytes":107}]
项目目录里的「别人家」目录（不计入、不会被删）= [{"name":"other.bin","bytes":4096}]
prune 统计的 projectBytes = 20288 = 本模块两个会话目录之和 = 20288
```

（20288 = 10807+77+118 + 89+9090+107，4096 的别人家文件没被算进去。）

---

## 3. 交付问题 2：「3 天 && 2 GiB 先触发者」两个场景各删了什么

实测（`_evidence3.mjs` §2，同一个项目目录，`days=3`、`maxBytes=2 GiB`）：

| 场景 | 数据 | 结果 | 删了什么 |
|---|---|---|---|
| A：按天先触发 | 5 天前 1 个 + 1 天前 1 个，总量远小于 2 GiB | `{"deleted":1,"evicted":0,"keptRetained":1}` | **只删 5 天前那个**；1 天前的留着 |
| B：按容量先触发 | 2 天前 1 个 + 1 天前 2 个，都在 3 天内，但总量超上限 | `{"deleted":1,"evicted":1,"projectBytes":785,"capacityBytes":785}` | **按 `closedAt` 最旧的已收尾会话淘汰 1 个**（`b-2d` 没了，更新的 `b-1d` 还在） |
| C：`days=0`（不按天删） | 30 天前 1 个 + 若干，`maxBytes=1` | `按天删 = 0`，`evicted = 3` | **按天一条不删**，但容量上限仍然生效（30 天前那个也被容量淘汰） |

同一轮里保留期与容量是**一次 prune 内两层都跑**：先按 `closedAt` 判天，再按项目总字节淘汰；
容量淘汰只挑「已收尾且不活动」的会话，按 `closedAt` 从最旧开始，降到上限即停；仍超限写
`errors[].code = "logs/capacity-exceeded"` + `overCapacityBytes`（不静默）。

---

## 4. 交付问题 3：「崩溃最多丢最近 1 秒」写在 README 哪一段（原文）

`README.md` 的「串口日志落盘与保留期（Host 侧）」小节，配置表里一行 + 正文一条（原文）：

```
| `logFsyncIntervalMs` | `DSH_SERIAL_LOG_FSYNC_INTERVAL_MS` | `1000` | fsync 间隔（200..5000 ms）⇒
**崩溃最多丢最近 1 秒**。**0 不是「关掉 fsync」**，会被当成默认值并告警 |

- **崩溃最多丢最近 1 秒**：fsync 默认每 1 秒一次，断电/被杀时最坏丢最近 1 秒的行
（115200 约 25 KB、1 Mbaud 约 216 KB）。关闭会话时会先排空写队列、再 fsync、再关文件；
排空有 5 秒上限（`logDrainTimeoutMs`），超时如实报失败。崩溃窗口内丢的行**既不在文件里、
也不在任何计数里**（进程都没了，没人记账）——这一点必须知道。会话诊断里的
`persistence.crashWindowMs`（= fsync 间隔）就是这句话的机器可读版本。
```

同一句也出现在会话诊断（`getPersistenceStats().crashWindowMs`）与设置项说明（上表）里。

---

## 5. P1-6 · prune / read 的 projectKey 只认派生值

### 行为

`serialLog/logs/prune` 与 `serialLog/logs/read` 现在**只认 Host 从 `dshSessionId` 推出的项目**：

| 调用 | 结果 |
|---|---|
| 没带 `dshSessionId`（payload 里带 `projectKey` 也没用） | `session/scope-required`，**一个字节都不读、一个目录都不删** |
| 带了 `dshSessionId` 但推不出项目 | `session/scope-required` |
| 带了 `dshSessionId`，payload 的 `projectKey` 与派生值不一致（伪造） | `session/validation-failed`，`details = {claimedProjectKey, derivedProjectKey}` |
| 一致（或没带 key） | 正常执行 |

实测（`_evidence3.mjs` §5）：

```
没有 dshSessionId -> false session/scope-required null
伪造 projectKey   -> false session/validation-failed {"claimedProjectKey":"someone-elses-project","derivedProjectKey":"ev-real"}
推不出项目        -> false session/scope-required null
目录还在 = true          # 三次拒绝之后，目标目录一个都没被删
```

用例「RPC 作用域（P1-6）：没有 dshSessionId 就拒绝，伪造 projectKey 也拒绝」把四种情况全钉住；
变异 **N15**（把 `strictLogScope()` 换回「payload 说了算」）→ 该用例红。

---

## 6. P1-5 / P1-7

### 6.1 排空超时（`close()` / `flush()`）

- 默认 **5000 ms**（`logDrainTimeoutMs` / `DSH_SERIAL_LOG_DRAIN_TIMEOUT_MS`，合法 1000..30000）。
  依据：1 Mbaud 下满队列（256 KiB 高水位）正常盘约 1.2 s 排空，5 s 是 4 倍余量；超过 5 s 基本是盘卡死。
  写队列排空本身的「等待」从前是无限期，等于把「断开」挂在盘上——这正是评审说的「没有超时的等待就是锁死」。
- 超时行为：`flush()` 抛 `logs/drain-timeout`（带 `drainTimeoutMs` / `queuedLines`）；
  `close()` **不抛**（会话已经断了，不能把断开变失败），但会 `stats().drainTimedOut = true`、
  `failed.code = logs/drain-timeout`、并把没写成的行算进 `linesLost`，然后照样关句柄。
- 实测（`_evidence3.mjs` §4，写永不返回的盘）：

```
flush 超时 = logs/drain-timeout  耗时 = 1015 ms   linesLost = 1
close 结果：drainTimedOut = true  failed.code = logs/drain-timeout  linesLost = 1
```

  用例「排空超时（P1-5）」断言 `flush` 在 1s 量级失败、`close` 标出 `drainTimedOut`；
  变异 **N14**（超时不报失败）→ 红。

### 6.2 写队列硬上限

- **8 MiB / 会话**（`MAX_PERSIST_QUEUE_BYTES`）。正常路径 256 KiB 高水位就按住串口读，
  只有回压按不住（传输层不支持暂停）才会涨到这个数：到顶后新行**明确拒绝**
  （`rejected`）、计入 `linesLost`、发一次 `logs/queue-overflow` 告警，绝不无限涨内存。
- 实测（`_evidence3.mjs` §4，写永不返回的盘）：

```
队列到顶：rejected = 2000  queuedBytes = 8375820 ≤ maxQueuedBytes = 8388608
          linesLost = 78000  溢出告警条数 = 1
```

  用例「写队列硬上限（P1-5）」；变异 **N13**（去掉硬上限）→ 红。

### 6.3 坏行跳过并计数（P1-7）

- `logs/read` 的响应字段变成 `{ bytes, eof, badLines, nextOffsetBytes }`：
  - 一页**只含完整行**（页尾对齐到换行；`maxBytes` 比一行还小时放大到那一行）；
  - 撕裂写留下的「有换行但 JSON 非法」的行**跳过并计入 `badLines`**，前后行照常返回；
  - 下一页起点用 `nextOffsetBytes`（有坏行时它大于 `offset + bytes.length`）。
- 实测（`_evidence3.mjs` §3，40 行里塞一条带 NUL 的坏行）：

```
badLines = 1  页数 = 5  好行 = 20  返回字节 = 910  文件字节 = 944  前后行都在 = true
```

  用例「撕裂写的坏行（P1-7）：跳过并计数，前后行照常分页」；变异 **N16**（不跳过不计数）、
  **N18**（页尾不对齐换行）→ 都红。

---

## 7. 变异与回归

### 7.1 变异：33 条，33 红

在上一轮 27 条基础上新增 6 条（N13 队列硬上限、N14 排空超时不报失败、N15 作用域信 payload、
N16 坏行不跳过、N17 容量默认回 0、N18 页尾不对齐），并因代码结构变化更新了 M4/M5/M11 的注入点。
逐条跑 `node --test --test-isolation=none test/log-persist.test.mjs`，27 条用例 27 条通过为基线；
每条变异都 `exit=1`（至少一条用例红）。

| 变异 | 去掉什么 | 关键红用例 |
|---|---|---|
| M1 / M2 / M3 | 落盘依赖订阅者 / 高水位回压 / 半行修复 | 10 万行、崩溃安全 |
| **M4** | **close 里那句 `await #waitForDrain(...)`** | 会话关闭顺序 |
| M5 / M6 | 关闭不 fsync / writer 单路上报 | 关闭顺序、目录被删 |
| M7 / M8 / M9 | 活动保护 / `days<=0` 不按天删 / dryRun | 保留期、跨进程、dryRun |
| M10 / M11 / M12 | 真实路径防护 / offset 越界 / 只扫本项目 | 安全防护、RPC read、RPC prune |
| M13 / M14 / M15 | 关闭不收尾 / x 不带换行 / 两条上报都去掉 | 端到端、契约、落盘失败 |
| N1 / N2 / N3 / N4 | `~n` 整名白名单 / 租约 / 目标消失 / 崩溃陈旧 | `~n`、跨进程、目录被删、崩溃陈旧 |
| N5 / N6 / N7 | 容量淘汰 / 收尾压缩 / durable 计数 | 容量、压缩、持久化口径 |
| N8 / N9 | 默认 fsync 0 / 1e9 | 契约 |
| N10 / N11 / N12 | 先 open 再挂 / dispose 不停表 / read 取最早 | 端到端、定时清理、`~n` |
| **N13** | 写队列硬上限 | 写队列硬上限（P1-5） |
| **N14** | 排空超时不报失败 | 排空超时（P1-5） |
| **N15** | 作用域信 payload 的 projectKey | 作用域（P1-6） |
| **N16 / N18** | 坏行不跳过 / 页尾不对齐 | 坏行（P1-7） |
| **N17** | 默认容量回 0 | 两层淘汰（owner 决定没落地） |

用例数：22 → **27**（新增作用域、坏行、排空超时、队列硬上限、两层淘汰 5 条）。

### 7.2 `npm test`

见 §8 的实测数字（与基线同名失败项）。

---

## 8. 回归对比

| 树 | 命令 | 用例数 | 失败数 | 失败项 |
|---|---|---|---|---|
| 基线 `70933b5`（干净副本，`node_modules` 用 junction） | `npm test` | 849 | 3 | `architecture: the documented L0 list…`、`locale metadata…`、`docs/DETAIL.md…` |
| 本卡（第三轮） | `npm test` | **876** | 3 | **同上三条，逐条同名** |

- 三条失败都是**既有文档缺失**（`docs/ARCHITECTURE.md`、`docs/DETAIL.md`、`locale/en.json` 的 `meta.detail`），与本卡无关。
- `node scripts/build-client.mjs` → `client.js generated regions already up to date`；`git status --short client.js client-src` 为空。

---

## 9. 边界核对

- 未动 `client-src/**`、`client.js`、WebSocket 帧格式、33ms 合帧、面板节流、回压水位常量（只消费其能力）。
- 未在真实 `%USERPROFILE%\.dsh\...\logs` 下做任何创建/删除；未对真实串口设备读写。
- `logs/read` 的响应体是**加字段**（`badLines` / `nextOffsetBytes`），既有 `bytes` / `eof` 语义不变；
  item 27 的查看器请用 `nextOffsetBytes` 推进（有坏行时与 `bytes.length` 不等）。

## 10. 复跑方式

```powershell
cd C:/Users/Administrator/orca/workspaces/dsh-io-workbench/log-persist
node --test --test-isolation=none test/log-persist.test.mjs     # 27 pass
npm test
node scripts/build-client.mjs
node deliverables/evidence/log-persist-evidence3.mjs <临时目录>   # 默认值 / 计量 / 两层 / 坏行 / 超时 / 作用域
```

---

## 定点确认（苟德拜 · 第三轮只核五件）

- **结论：五件全部闭环。** 实跑数字与开发自述一致（个别数字口径更细，见 §3）；找到 3 处**口径瑕疵（P2，不阻断本轮验收）**，列在每件末尾。
- 方式：只读代码 + 自造实验（卡死盘、撕裂坏行、五种页长、压缩与索引缺失、两个项目的作用域正向/反向对照）。所有删除实验都在 `%TEMP%` 与工作区临时目录里做，跑完即删；**真实 `C:\Users\Administrator\.dsh\storages\io-workbench\logs` 在核对前后都不存在（`Test-Path` 全为 False），一个字节没动**。
- 核对时的源码哈希（变异实验后已复算一致，`all_restored: true`）：`host/log-archive.js 8cd137c4…dbbd7`、`host/rpc.js a9c5eb1c…127bb`、`host/serial-session.js a75ddd07…6d2aa`、`host/serial-service.js 2b5a4193…43e1`、`index.js 6b94f06f…c706`、`README.md 3861dbc7…9c64`、`test/log-persist.test.mjs f466d294…fd65`；基线 `70933b5`。

### 1. 默认值真的落地 + README 与 `crashWindowMs` 一致 —— 闭环

`resolveLogArchiveSettings({})` 实测：

```
{"retentionDays":3,"fsyncIntervalMs":1000,"maxProjectBytes":2147483648,
 "compressOnClose":true,"pruneIntervalMs":3600000,"drainTimeoutMs":5000,"warnings":[]}
```

- 常量一致：`DEFAULT_LOG_RETENTION_DAYS=3`、`DEFAULT_FSYNC_INTERVAL_MS=1000`、`DEFAULT_MAX_PROJECT_BYTES=2147483648`。
- 别名实测：`DSH_SERIAL_LOG_MAX_PROJECT_BYTES=1024 → 1024`；`DSH_SERIAL_LOG_PROJECT_MAX_BYTES=1024 → 1024`；两个都给 → `2048`（短名优先）。
- 非法值不静默：`DSH_SERIAL_LOG_FSYNC_INTERVAL_MS=0 → 1000`，且 `warnings` 非空。
- 定时清理真的是 1 小时且每次一行汇总：`DEFAULT_PRUNE_INTERVAL_MS=3600000`、`index.js` 调 `logArchive.startPruneTimer()`、`archive` 侧 `onPrune` 打一行 `项目 N 个，按天删 a，按容量淘汰 b，释放 X 字节，错误 e 条`。
- **README 原文我逐字读过**（`README.md`「串口日志落盘与保留期（Host 侧）」）：配置表一行 `logFsyncIntervalMs … 1000 … ⇒ **崩溃最多丢最近 1 秒**。**0 不是「关掉 fsync」**…`，正文一条 `**崩溃最多丢最近 1 秒**：fsync 默认每 1 秒一次…（115200 约 25 KB、1 Mbaud 约 216 KB）…崩溃窗口内丢的行**既不在文件里、也不在任何计数里**…会话诊断里的 persistence.crashWindowMs（= fsync 间隔）就是这句话的机器可读版本。`
- **一致性核对**：走 `SerialLogService` 的真实挂载路径实测会话诊断 `crashWindowMs = 1000 = fsyncIntervalMs`、`maxQueuedBytes = 8388608`、`attached = true`；README 里的 25 KB / 216 KB 与我上一轮实测的 24.8 KB/s（115200）与 216 KB/s（1 Mbaud、32 B/行）对得上，**这句话与代码一致，不是只写在纸上**。
- 瑕疵：无。

### 2. P1-6 真的挡住了（而且不是「本来也删不掉」） —— 闭环

用真归档 + 真 RPC handler，两个项目各埋一个 `closedAt = 10 天前` 的会话，然后：

| 调用 | 实测结果 |
|---|---|
| `logs/prune` 不带 `dshSessionId`（payload 带 `projectKey:'p-real'`） | `session/scope-required` |
| `logs/prune` 带推不出项目的 `dshSessionId` | `session/scope-required` |
| `logs/prune` 带合法上下文但 payload 伪造 `projectKey:'p-other'` | `session/validation-failed`，`details = {"claimedProjectKey":"p-other","derivedProjectKey":"p-real"}` |
| `logs/read` 不带上下文 / 伪造 key | `session/scope-required` / `session/validation-failed` |

- 五次拒绝之后：两个项目目录都还在，`lines.ndjson` 内容**逐字节未变**（各 51 B，`p-real payload` / `p-other payload` 原样）。
- **正向对照**（关键，排除「反正也没东西可删」）：仅把上下文换成合法 `dshSessionId`、其余不变 → `{"deleted":1,"scanned":1,"errors":[]}`，`p-real` 目录被真删掉、`p-other` 毫发无损。**「拒绝」与「能删」在同一次实验里都成立。**

### 3. P1-5 的诚实性 —— 闭环（两条失败路径都真进了 `linesLost`），2 处口径瑕疵

**写队列硬上限**（写永不返回的假盘，4000 行 × 4000 B ≈ 16 MB 灌入）：

```
accepted 2077 + rejected 1923 = 4000（一行不差）
queuedBytes 8386926 ≤ cap 8388608（到顶拒绝，不是悄悄丢）
writer.linesLost 4000 = (accepted − persisted 0) + rejected 1923
告警：只有 1 条 dropped 帧，code = logs/queue-overflow，count = 2078
```

**排空超时**（同样的卡死盘，3 行在途）：

```
flush() → 抛 logs/drain-timeout，耗时 1006ms，details {drainTimeoutMs:1000, queuedLines:0}
close()  → 1005ms 就返回（不挂死），drainTimedOut true，failed.code = logs/drain-timeout，
           linesLost 3，会话 droppedLines 3（与写入器一致），dropped 帧 count 3
```

- 两条路径都**真的计进 `linesLost`**（不是只打日志），而且 `close()` 不再被卡死的盘拖住。
- 水位关系没有打架：`LOW 65536 < HIGH 262144 < CAP 8388608`，读闸门高水位 1 MiB 也在 8 MiB 之下；正常路径永远先撞 256 KiB 去按串口读，8 MiB 只在「回压按不住」时兜底。
- **瑕疵 ①（重复计数）**：溢出场景里会话总账 `droppedLines = 4001`，写入器 `linesLost = 4000`，**差 1 = 首批被拒行数**。原因：`appendLines` 的溢出分支**同步**调 `onFailure`（把 `(accepted−persisted)+rejected` 交给会话累加），随后又返回 `{rejected}`，会话侧 `if (#persistFailureAnnounced) #persistRejectedLines += rejected` 再累一次。同一形态在 `logs/target-missing` 也复现（会话 3 / 写入器 2，差 1）。修法：进入 `appendLines` 的同步失败分支时不要重复上报行数，或让会话只在「未由 onFailure 记过的那一批」上累加。
- **瑕疵 ②（超时数字自相矛盾）**：`flush()` 的 `details.queuedLines = 0`，而同一次实测 `linesLost = 3`——超时那一刻在途批次已出队，`this.#queue.length` 为 0。报给调用方的「还有 0 行排着」与「丢了 3 行」冲突。建议改用 `max(0, accepted − persisted)`。
- 顺带口径：cap 只算 `#queuedBytes`（不含在途批次），最坏常驻内存 ≈ cap + 在途批次（理论 ≈16 MiB）。不是缺陷，但 README 的「8 MiB 硬上限」应按此理解。

### 4. P1-7 的分页正确性 —— 闭环（含页边界、整页坏行、压缩、索引缺失回退）

**未压缩**（41 条好行 + 2 条坏行：一条撕裂、一条带 NUL；文件 1959 B）：

| maxBytes | 好行字节与期望逐字节相等 | badLines 合计 | 末页 nextOffsetBytes | 只有坏行的页 |
|---|---|---|---|---|
| 1 / 7 | ✅ | 2 | 1959 = 文件字节 | 0 |
| 64 | ✅ | 2 | 1959 | **2**（每页只有坏行，仍逐页前进） |
| 100 / 256 / 1024 / 65536 | ✅ | 2 | 1959 | 0 |

- **偏移连续性**：每页 `nextOffsetBytes > offset`，无停滞页；最后一页 `nextOffsetBytes == 文件字节数`，即「用 nextOffsetBytes 推进」能严格拼回全文（好行部分）。
- **坏行正好落在页尾**：把 `maxBytes` 调成「到第一条坏行末尾」（965 B）→ 第 1 页 `badLines:1`、`nextOffsetBytes:965`（正好是坏行末尾）、`bytes` 里不含坏行、整段拼接仍逐字节相等。**前后行的字节偏移对得上。**

**压缩路径**（60 好行 + 收尾前手工塞 1 条撕裂坏行 + 1 条手工好行）：

```
收尾后目录 = [lines.ndjson.gz, lines.ndjson.gz.index.json, meta.json]
index.chunks = 1，totalBytes = 2853 = 压缩前原始字节，gz = 244 B（11.69×）
maxBytes 200 / 1024 / 65536 → 好行拼接逐字节相等、badLines 1、
末页 nextOffsetBytes == 2853、坏行后的 after-torn 在、坏行内容不在
删掉 index（走整份解压回退）→ 同样逐字节相等
```

- **瑕疵 ③**：当 `maxBytes` 比一行还短（实测 1 与 7 字节）时，页**不是**「放大到那一行」，而是放大到约 64 KiB（增长分支对 64 KiB 块用了 `lastIndexOf(0x0a)`，取到最后一条换行）。正确性（字节/offset/eof）不受影响，但与 README「`maxBytes` 比一行还小时会自动放大到那一行」的措辞不符；把 `lastIndexOf` 改成 `indexOf` 就能对齐。

### 5. 回归、变异与污染 —— 闭环

| 树 | `npm test` | 通过 | 失败 | 失败项 |
|---|---|---|---|---|
| 本卡（第三轮） | **876** | 873 | **3** | `architecture: the documented L0 list…`、`locale metadata…`、`docs/DETAIL.md…` |
| 基线 `70933b5`（zip 解出的干净树 + `node_modules` junction） | **849** | 845 | **4** | 同上 3 条 + `每个被跟踪文本文件都被钉住`（副本无 `.git` 的环境伪影；该条在本卡树里是绿的） |

- 876 = 849 + 27（新增用例数对得上），三条文档失败逐条同名。
- `node scripts/build-client.mjs` → `client.js generated regions already up to date`；`git status --short client.js client-src` 为空。
- **6 条新变异全部必红，且都打在预期用例上**（每条跑完立刻写回原字节并复算 sha256，`all_restored: true`）：

```
N13 去掉 8 MiB 硬上限        → ✖ 写队列硬上限（P1-5）
N14 排空超时不报失败         → ✖ 排空超时（P1-5）
N15 作用域信 payload 的 key  → ✖ RPC 作用域（P1-6）
N16 坏行不跳过不计数         → ✖ 撕裂写的坏行（P1-7）
N17 默认容量回 0             → ✖ 两层淘汰（3 天 + 2 GiB）
N18 页尾不对齐换行           → ✖ RPC logs/read + ✖ 撕裂写的坏行（2 条）
```

- 污染：核对用完的工作区临时目录已删除，`git status --porcelain` 与核对前完全一致（`README.md/host/rpc.js/host/serial-service.js/host/serial-session.js/index.js/test/host-rpc.test.mjs` 六个 M + `deliverables/`、`host/log-archive.js`、`test/log-persist.test.mjs` 三个未跟踪）；`git diff --stat` 仍是 `468 insertions(+), 13 deletions(-)`；**真实 `logs` 目录不存在**。

### 建议开发顺手改的三处（都不阻断）

1. 溢出 / 目标消失两条**同步**失败路径的重复计数（会话 `droppedLines` 多算「首批被拒行数」）。
2. `flush()` 超时把 `details.queuedLines` 报成 0（应为 `max(0, accepted − persisted)`）。
3. `maxBytes` 小于一行长度时的页放大行为，与 README「放大到那一行」对齐（`lastIndexOf` → `indexOf`）。

> 本轮只按调度要求重跑了新增 6 条变异；上一轮 15 条 + 我补的 3 条的结论见 `U-log-persist-retention-评审报告.md`。