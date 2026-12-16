# U-log-persist-retention · 边收边落盘 + 保留期自动清理（自测记录）

- 卡片：`U-log-persist-retention`（零丢失地基）
- 基线：`70933b5`（本卡分支从它拉出，未改客户端）
- 交付面：`host/**`、`index.js`、`test/**`、本记录
- 运行环境：Windows（DESKTOP-2R8PTOK，Administrator），Node v24.15.0，磁盘为 NTFS 本机盘

---

## 0. 验收对照表

| # | 验收点 | 结论 | 证据 |
|---|---|---|---|
| 1 | 不依赖界面：界面消费置零灌 10 万行，行数与内容完整、`droppedLines` 为 0 | 通过 | §4、用例「落盘不依赖界面」 |
| 2 | 崩溃安全：不出现半行，已 fsync 的行全部可读 | 通过 | §5、用例「崩溃安全」 |
| 3 | 不静默降级：目录不可写要如实报错（cause 明确），行为可预测 | 通过 | §6、用例「落盘失败不静默」「日志目录不可写」 |
| 4 | 保留期：2/3/4 天 + 活动，`days=3` 只删 4 天、`dryRun` 不删、幂等、`days=0` 不删 | 通过 | §7、用例「保留期四场景」「dryRun / 幂等 / days=0」 |
| 5 | 安全：`..`、符号链接、`logs/` 之外一律不动 | 通过 | §8、用例「安全防护」 |
| 6 | 两条 RPC：分页读逐字节相等、越界有明确错误、prune 汇总齐全 | 通过 | §9、用例「RPC logs/read」「RPC logs/prune」 |
| 7 | 新增用例 ≥ 8 条，每条自证变异必红 | 通过（第二轮：22 条用例 / 27 条变异 **27 红**；第一轮的 15 条里当时是 13 红 2 绿，见 §11 更正） | §11、修复报告 §7 |
| 8 | `npm test` 与基线失败项一致；`build-client` 无 diff | 通过（871 条 3 失败，与基线同名；见 §12） | §12 |

---

## 1. 交付内容

| 文件 | 性质 | 说明 |
|---|---|---|
| `host/log-archive.js` | 新增 | 路径/hash 规则、`SessionLogWriter`（同步入队 + 异步顺序写 + 定时 fsync + 写者租约 + 关前先排空 + 收尾压缩）、`SerialLogArchive`（保留期 / 容量淘汰 / 分页读（含 gz）/ 定时清理 / 活动会话） |
| `host/serial-session.js` | 改 | `#appendLines` 在 `#queueDataFrame` **之前**旁路落盘；写队列满时 `holdReading('log-persist')`；落盘失败按 `dropped` 口径上报 `cause: persist-failed`；持久化三口径 |
| `host/serial-service.js` | 改 | **open 之前**挂写入器（开窗期不丢 boot log）、close/dispose 收尾写入器；`setLogArchive` / `listOpenSessionIds` |
| `host/rpc.js` | 改 | 新增 `serialLog/logs/prune`（含一次性 `maxBytes`）、`serialLog/logs/read` 两条路由与校验；错误 `details` 透出 |
| `index.js` | 改 | 装配 `SerialLogArchive` + `resolveLogArchiveSettings()` + 启动定时清理 + 非法配置告警 |
| `README.md` | 改 | 新增「串口日志落盘与保留期（Host 侧）」一节（配置表 + 口径说明） |
| `test/log-persist.test.mjs` | 新增 | **22 条**用例（落盘 / 崩溃 / `~n` / 保留期 / 崩溃陈旧 / 跨进程 / 安全 / 容量 / 压缩 / 定时 / 两条 RPC / 端到端） |
| `test/host-rpc.test.mjs` | 改 | 路由清单加入两条新路由（这是既有守门用例，不改它就会被新增路由判红） |
| `deliverables/U-log-persist-retention-修复报告.md` | 新增 | 第二轮评审退回修复报告（阻断 1/2/3 + 一并必须做） |

未触碰：`client-src/**`、`client.js`、WebSocket 帧格式、33ms 合帧、面板节流、回压水位常量。

---

## 2. 文件格式最终实现（与冻结版的差异）

冻结版：

```
logs/<projectKey hash 前 16 位>/<sessionId>/
  lines.ndjson  {"t":毫秒,"s":"rx|tx|flash|sys","x":"该行完整文本\n"}
  meta.json     {"sessionId","kind","path","baudRate","createdAt","closedAt"}
```

实现与冻结版**逐字段一致**，另外还有两个「评审退回后新增、格式里原本没有」的附属文件（都不改 ndjson 与 meta 的字段含义）：

```
  .writing                   写者租约 {"pid","startedAt","heartbeatAt","sessionId"}，2 秒心跳、收尾即删
  lines.ndjson.gz            收尾压缩后的同一份字节（多段 gzip 成员）
  lines.ndjson.gz.index.json 压缩索引：每段的「解压起点 / 压缩起点 / 压缩长度」
```

下面 6 处需要写清楚的补充/偏差（都是冻结版没有规定、但实现必须有答案的地方）：

1. **`<sessionId>` 目录撞名的处理。** 会话 id 每次启动都从 `serial-log-1` 重新数，跨进程会撞名。撞名时另起 `<sessionId>~2`、`~3`…（`~` 不会出现在合法 id 里），`meta.json` 的 `sessionId` 仍是真实 id。
   **第二轮修正**：`~n` 的解析曾经有一个致命 bug（整名过白名单 ⇒ 恒 null；后缀正则 `^[2-9]` ⇒ `~10` 以上也不认），
   后果是「重启一次之后保留期与 `logs/read` 双双失效」。现在用整名一次匹配 `^(sessionId)(?:~([0-9]{1,3}))?$`，
   `n ∈ [2,999]`；分页读按后缀**倒序**取**最新**那一次运行；分配目录时会**接未收尾（`closedAt` 为 null 且无活租约）的同一个目录**，
   包括 `~n`（崩溃后的半行当场截掉，历史不分叉）。
2. **`x` 的换行符来源。** `x` 一律是「该行文本 + `"\n"`」。原始终止符是 `\r\n` 还是 `\r` 已被装配器（`host/line-assembler.js`）剥离，也不保留原始终止符——这一层不复制装配器的判定。超过 64 KiB 的超长行由装配器切成多条 `truncated` 片段，每片一条记录，**不截断、不丢字**。
3. **`s` 的映射**：`rx`＝串口收到；`tx`＝界面/CLI 写入（`kind/direction === 'tx'`）；`flash`＝esptool 输出；`sys`＝AI 工作流事件（`source === 'agent'`）。
4. **`meta.json` 恰好 6 个键**：`sessionId/kind/path/baudRate/createdAt/closedAt`。未关闭时 `closedAt: null`，关闭时写实际时间并原子替换（临时文件 + rename）。
   **第二轮修正**：保留期**不再用目录 mtime 判断活动与否**（追加写不动父目录 mtime，跨进程会被误删），
   改成「`closedAt` 非空才算已收尾 + 写者租约（pid + 心跳）判活动」；已收尾目录的年龄按 `closedAt` 起算，
   未收尾的只在 mtime 早于 `max(days, 1 天)` 时当崩溃会话清理。
5. **写入用 `r+` / `w+` + 显式偏移，而不是 `a+`。** Windows 的追加句柄不允许 `ftruncate`（实测 `EPERM`），而崩溃恢复必须能截掉半行。对外表现仍是纯追加的 ndjson。不是格式差异，是实现约束，写在这里免得下一位以为可以随手改成 `a+`。
6. **收尾压缩不改变读取语义。** 压缩后 `lines.ndjson` 消失、`lines.ndjson.gz` + 索引出现；`serialLog/logs/read` 对两种文件透明，
   `offsetBytes` 始终是**解压后字节流**的偏移（与未压缩文件逐字节可比）。`.writing` 与索引都是本模块的附属文件，
   别的模块不读它，但清理时必须连着目录一起删。

项目目录名算式（item 27 的查看器必须一致）：`sha256(projectKey 的 UTF-8 字节)` → 小写十六进制 → 取前 16 个字符。默认项目 key 是 `host/project-scope.js` 的 `io-workbench-default`（实测 hash = `a9ddcf91ce0131e2`）。

日志根：`%USERPROFILE%\.dsh\storages\io-workbench\logs`（`$DSH_HOME` 优先），即 `resolveSshDataDirectory()` 的兄弟目录——实现直接复用该函数再取上一级 + `logs`，退化规则与 `ssh/` 完全同款（实测输出 `C:\Users\Administrator\.dsh\storages\io-workbench\logs`）。

---

## 3. 目录与权限实测

```
logs dir = C:\Users\Administrator\AppData\Local\Temp\dsh-uAvN7w\dsh-evidence-logs
logs\4e79522c7a6e9086\evidence-100k\           <- 会话目录
logs\4e79522c7a6e9086\evidence-100k\lines.ndjson
logs\4e79522c7a6e9086\evidence-100k\meta.json
dir_mode(stat.mode)  = 666
file_mode(stat.mode) = 666
```

**Windows 上 POSIX mode 是名义值。** 代码里仍然做 `mkdir(..., {mode: 0o700})` 和 `chmod(0o600)`（POSIX 生效，失败不致命），Windows 实测 `stat().mode` 恒为 `666`，真正生效的是 `%USERPROFILE%` 的 ACL 继承：

```
icacls ...\evidence-100k
  Everyone:(I)(CI)(DENY)(S,DC)
  DESKTOP-2R8PTOK\Administrator:(I)(OI)(CI)(F)
  BUILTIN\Administrators:(I)(OI)(CI)(F)
  NT AUTHORITY\SYSTEM:(I)(OI)(CI)(F)
  DESKTOP-2R8PTOK\CodexSandboxUsers:(I)(OI)(CI)(M)  ...

icacls ...\evidence-100k\lines.ndjson
  DESKTOP-2R8PTOK\Administrator:(I)(F) ...
```

`Get-Acl` 逐条确认 **每一条 ACE 的 `IsInherited` 都是 `True`**：本模块没有给目录或文件加任何显式 ACE，权限完全跟着父目录（`%USERPROFILE%` 子树）走。

> 实测口径说明：owner 指定的真实目录 `C:\Users\Administrator\.dsh\storages\io-workbench\logs` 在本次受沙箱限制的 shell 里 `mkdir` 直接 `EPERM`（文件沙箱策略），所以上表取的是**同一用户 profile 子树**下的目录。权限结论不变：本模块不加 ACL、只依赖继承；换成 `.dsh` 下的目录，继承链完全一样（同一父链，只是少了 Temp 那条沙箱自己的 ACE）。

---

## 4. 10 万行不丢（界面消费置零）

用例「落盘不依赖界面：一行不订阅也把 10 万行写全，`droppedLines` 为 0」：整个过程中**一个订阅者都没有**（`session.subscribe` 从未被调用），数据只从假串口进来。

实测（真实磁盘、含中文，每行 69 B）：

```
--- 10 万行 ---
pumped_ms = 439            # 10 万行全部装配完（同步泵入）
drained_ms = 503           # 含落盘排空
queued_bytes_at_peak_observation = 6762000   backpressured = true
lines_in_file = 100000     file_bytes = 6900000
first = {"t":1797038527331,"s":"rx","x":"row-000000 中文内容 payload\n"}
last  = {"t":1797038527759,"s":"rx","x":"row-099999 中文内容 payload\n"}
session.droppedLines = 0
session.persistedLines = 100000
```

- 行数 100000，`normalised === expected` 做的是**逐行逐字节相等**（只把 `t` 归一化成 0，因为 `t` 本来就是装配时刻），不是抽查首尾；帧格式另外抽样 8 行做 `JSON.parse`。
- `droppedLines = 0`，且 `writer.stats().linesLost = 0`。
- 泵入速度（439ms/10 万行）远高于磁盘落盘速度，队列必然越过高水位：实测 `backpressured = true`、会话读取闸门的按名列表变成 `['log-persist']`——**队列满时按住的是串口读取，不是丢行**。排空后按名归零。
- 泵入期间队列字节数会超过 256 KiB 高水位（上表 6.7 MB 是因为测试用的是同步假串口，`pauseReading` 拦不住它；真实串口暂停后字节停在驱动缓冲里）。

---

## 5. 崩溃安全实验

机制四条，缺一条就不成立：

1. **一行一次顺序写**，且部分写必须写满整个 buffer 才往下走（否则下一条会接在半行后面）。进程被杀只能截断在任意字节上，不会出现「中间少一段、后面还接着」。
2. **定时 fsync**（默认 1s，见 §10）：`fsync` 返回之前的行，崩溃后一定在盘上。
3. **打开时修尾**：扫描文件尾部，找到最后一个 `0x0A`，把后面的残片 `truncate` 掉。
4. **读接口只返回完整行**：`logs/read` 的可读末端就是「最后一个换行之后」，越不过去；所以即使没来得及修尾，也读不到半行。

实测（把「进程被杀」等价替换为「手工追加半行」——见下方口径说明）：

```
durable_bytes = 94      # 已 fsync 的两行
bytes_before_repair = 135   # 手工追加了 41 B 的半行
bytes_after_repair  = 94    # 重新打开时被截回完整行边界
durable_prefix_preserved = true   # 已 fsync 的 94 B 一字不差
read_contains_half = false  read_ends_with_newline = true
reused_same_directory = true      # 未收尾(closedAt=null)的目录被接着用
```

用例还断言重启后可以继续往同一个文件写第 3 行，最终文件恰好是 `kept-1 / kept-2 / after-restart` 三行。

> 口径说明：没有用真实 `kill -9` 做实验（会连测试进程一起杀掉，且崩溃点不可控）。等价性是成立的：每行一次 `write()`，进程在任意时刻死掉，文件只可能被截断在某个字节上（不会出现洞），而截断正是本实验手工制造的状态。这一步写进 §13「未覆盖项」，不假装做过。

---

## 6. 落盘失败：不静默降级，行为可预测

两条失败路径各有用例：

| 失败 | 造法 | 结果 |
|---|---|---|
| 目录不可写（打不开文件） | 注入 `open()` 抛 `EACCES` 的文件系统 | `openSession` 如实 reject（`error.code === 'EACCES'`），服务侧转成 `persist-failed` 上报，会话照常可用 |
| 磁盘满（写不进） | 注入 `write()` 抛 `ENOSPC` 的文件系统 | 会话发出 `{type:'dropped', cause:'persist-failed', code:'logs/write-failed', count, total, message}`，`getPersistenceStats().failure` 有码有原文，`writer.stats().linesLost > 0` |

**行为选择：上报后继续读，不为此暂停串口。** 理由：磁盘满/权限是外部状态，暂停读取只会让设备端堆到驱动溢出，把「没落盘」升级成「连界面也看不到」，正好是本卡要消灭的那种丢法；而且暂停不会让磁盘自己变可写，只会让会话永久卡死。所以按既有 `dropped` 口径**如实报一次**，之后的行数持续累进 `droppedLines` 总账（`snapshot.droppedLines`、`stats.droppedLines` 都会带着走），界面上「已丢弃 N 行」会亮，不会静默降级成内存缓冲继续跑。

上报是**双路径**的（写入器 `onFailure` + 会话侧看到 `rejected > 0`），变异实验里 M6 只去掉一条仍能报出来，M15 两条都去掉才红——这正是想要的双保险，也说明「去掉上报」这个变异必须同时打掉两处才有效。

---

## 7. 保留期四场景（实测）

判定规则（写进代码注释）：**按整天算**，`floor((now - 目录mtime) / 1天) > days` 才删。所以 2 天、3 天、3 天 23 小时都留，满 4 天才删。`days = 0` 或负数 = 不自动删（连目录都不打开，`scanned` 直接为 0）。

```
dryRun = {"scanned":6,"deleted":1,"keptActive":1,"freedBytes":158,"errors":[],"days":3,"dryRun":true}
dryRun_kept_4d = true          # dryRun 只报不删
real   = {"scanned":6,"deleted":1,"keptActive":1,"freedBytes":158,"errors":[],"days":3,"dryRun":false}
ev-2d exists = true
ev-3d exists = true
ev-4d exists = false           # 只删 4 天那个
ev-active exists = true        # 活动会话即使 mtime 是 10 天前也保留
again  = {"scanned":5,"deleted":0,"keptActive":1,"freedBytes":0,"errors":[],"days":3,"dryRun":false}   # 幂等
days=0 = {"scanned":0,"deleted":0,"keptActive":0,"freedBytes":0,"errors":[],"days":0,"dryRun":false}
```

- 活动会话的保护来自两份名单的并集：归档自己记的「还开着写入器的会话」+ 服务给的 `listOpenSessionIds()`。写入器关闭时会主动从活动表退出（`onClosed`），否则「直接 `writer.close()`」的会话会永远被当成还开着、永远删不掉。
- `scanned` 只数本项目目录下**一层**会话目录；`logs/` 根下别的项目目录一个字节都不碰（用例「RPC logs/prune」用两个项目验证）。
- 单个目录删不掉（占用、权限）只进 `errors[]`，不中断；本次实测没有触发，代码路径由 §11 的变异覆盖不到的部分用「非本模块目录」用例间接走过。

---

## 8. 安全防护（逐条实现 + 用例）

| 规则 | 实现 | 用例结果 |
|---|---|---|
| 绝不删活动会话 | 归档写入器表 ∪ 服务 open 会话 id | 10 天前 mtime 的活动会话保留（`keptActive: 1`） |
| 拒绝 `..`、路径分隔符、非法名 | 目录名白名单 `isSafeLogSegment`；RPC 层复用同一个判断（不复制规则） | `read({sessionId:'..'| '../outside'|'a/b'|'a\\b'|''})` 全部 `session/validation-failed` |
| 拒绝符号链接 / junction | 每条候选先算 **真实路径**，必须等于 `realpath(项目目录)/名字` | 一个「内容长得像我们的会话目录」的 junction 被拒（`logs/unsafe-path`），外部文件完好 |
| 只在 `logs/` 根之下删 | 项目目录的 realpath 必须严格位于 `realpath(logs)` 之下 | 把项目目录做成指向外部的 junction → `prune` 直接 `session/prune-refused`，外面毫发无损 |
| 不删非本模块创建的目录 | 必须同时存在 `meta.json` + `lines.ndjson` 且都是普通文件 | 别人家的目录（30 天前）→ `logs/not-our-directory`；普通文件冒充会话目录 → `logs/not-a-session-directory`；两者都还在 |
| 删除失败不中断 | 每条 `try/catch`，错误进 `errors[]` | 同一次 prune 里同时产出 3 类错误、`deleted: 0`，其余条目照常判定 |

> Windows 特别注意：junction 在 `lstat` 里报「普通目录」（`isSymbolicLink()` 为 false，`readlink()` 报 `EINVAL`），只有 `realpathSync.native` 解得出真实目标。所以防护的落点是**真实路径比对**，不是 `lstat` 的链接位——这条实测过，写在这里防回归。

---

## 9. 两条 RPC 实测

路由（都走既有 `operation-result` 响应体 + 既有 `session/` 错误码体系，没有新造一套）：

```
POST /api/serialLog/logs/prune   method=serialLog/logs/prune   endpoint=logs/prune
POST /api/serialLog/logs/read    method=serialLog/logs/read    endpoint=logs/read
```

### `logs/read`

入参 `{ sessionId, offsetBytes?, maxBytes? }`，返回 `{ bytes, eof }`——**只有这两个键**。`bytes` 是 **base64**：ndjson 的字节流按 UTF-8 切页会切坏多字节字符，只有 base64 才能保证「分页拼接后与文件逐字节相等」。

```
pages = 247   assembled_bytes = 23890   file_bytes = 23890   byte_identical = true
```

越界参数逐条有明确错误（都返回 `ok:false`）：

| 入参 | 错误码 | 说明 |
|---|---|---|
| `offsetBytes` 超过可读字节数 | `session/validation-failed` | 消息里带 `past the N readable bytes`；**第二轮修**：`details` 现在真的会经 RPC 层透出（`failure(code, message, {details: error.details})`），实测 `details = {offsetBytes, sizeBytes}`（评审 P2-3 之前这里是丢的） |
| `offsetBytes` 为负 / 非整数 | `session/validation-failed` | |
| `maxBytes = 0` / 超过 4 MiB | `session/validation-failed` | |
| `sessionId` 含分隔符或为空 | `session/validation-failed` | 在进文件系统之前就拒 |
| 未知 sessionId | `session/log-not-found` | |
| 归档未装配 | `session/log-archive-unavailable` | |

`offsetBytes === 可读字节数` 是合法边界：返回空 `bytes` + `eof: true`。

**第二轮补充**：压缩后的会话（`.ndjson.gz`）同样支持分页读，`offsetBytes` 是**解压后**字节流的偏移。
实测 100k 行（9 900 000 B）以 65536 B 一页读完，总长与原文相等；页长 1024 / 4096 / 65536 在用例里都与原文逐字节相等；
索引文件丢失时退化成整份解压，仍然正确。

### `logs/prune`

入参 `{ days?, maxBytes?, dryRun? }`（`maxBytes` 是第二轮新增的**一次性**容量覆盖，不改 Host 配置），返回：

```
{"scanned":4,"deleted":1,"keptActive":1,"keptUnfinished":0,"keptRetained":2,"crashed":0,
 "evicted":0,"freedBytes":158,"projectBytes":0,"capacityBytes":0,"overCapacityBytes":0,
 "errors":[],"days":3,"dryRun":false}
```

- `days` 缺省用 Host 配置 `logRetentionDays`（默认 3）；`0`/负数合法（= 不自动删）；非整数 → `session/validation-failed`。
- `dryRun` 必须是布尔 → 否则 `session/validation-failed`。
- 项目作用域：`projectKey` 由 `resolveCallerScope` 从 DSH Session 推导后写入 payload，前端说了不算；用例验证「清理 proj-a 时 proj-b 毫发无损」。

---

## 10. fsync 间隔与理由

**默认 1000 ms**（`DEFAULT_FSYNC_INTERVAL_MS`，可配 `fsyncIntervalMs` 构造参数或 `DSH_SERIAL_LOG_FSYNC_INTERVAL_MS`；
合法区间 **200..5000 ms**，0/非法值回默认并告警——见第二轮 §14.6）。

实测（本机 NTFS）：

```
fsync_ms_avg          = 1.112 ms      # 写完数据后立刻 fsync
per_line_fsync_ms     = 2.672 ms/行   # 写一行 + fsync 一次
=> 每行一次 fsync 的上限 ≈ 374 行/s
```

> **评审补测更细（我复核认可，作为主口径）**：纯 fsync（无新数据）0.140 ms；写 32 B + fsync **3.054 ms/行（327 行/s）**；
> 写 69 B + fsync **2.584 ms/行（387 行/s）**；只写不 fsync 0.035 ms/行（28412 行/s）；
> 写 100 行 + 1 次 fsync 6.776 ms（14758 行/s）。我之前那条「单次 fsync 1.112 ms」是「刚写完数据立刻 fsync」，
> 与评审的「纯 fsync 0.140 ms」不矛盾；**结论不变：每行 fsync ≈ 330–390 行/s，比 1 Mbaud 的约 3125 行/s 低一个数量级。**

对比：115200 8N1 按 32 B/行约 360 行/s（勉强够）、921600 约 2880 行/s、1 Mbaud 约 3125–3600 行/s（差一个数量级，磁盘会变成收数据的天花板，正好是本卡要拆掉的东西）。

所以取「定时批量 fsync」而不是「每行 fsync」：

- **1 s 而不是更长**：崩溃最坏丢最近 1 s 的行。按 ndjson 信封 69 B/行算，115200 约 **25 KB/s**、1 Mbaud 约 **216 KB/s**，都小于 1 个写队列高水位（256 KiB）——「多攒一点换更少 fsync」没有意义。
- **1 s 的成本**：每秒 1 次 fsync ≈ 0.14–1.1 ms/s ≈ 单核的 0.1% 以内，与「每行 2.6–3.1 ms」相差 3 个数量级。
- 关闭/`flush()` 时**额外强制 fsync 一次**，并把队列排空后再关句柄（顺序有专门用例断言：`write… → sync → close`，`close` 是最后一步）。
- **三个口径分开**：`linesAccepted`（入队）/ `linesPersisted`（已写进文件）/ `linesDurable`（已 fsync）。只有第三个能叫「已持久化」。
  崩溃窗口内丢的行**既不在文件里、也不在任何计数里**（进程都没了，没人记账），README 已写明。

---

## 11. 新增用例与变异结果

> **【第二轮更正】** 本节第一版写「15 个变异 14 红 / 1 绿（M6）」是**错的**。评审实测 **13 红 / 2 绿**：
> **M4 也绿**（`#syncNow()` 内部又排空了一次，只删 `close()` 里那句等于没删证据），M6 绿（会话侧第二条上报兜住）。
> 第二轮已改代码结构让 M4 必红，并新增「目录被外部删掉」用例让 M6 也红；本轮 27 条变异 **27 红**。
> 完整表格与每条变红的用例见 `U-log-persist-retention-修复报告.md` §7。
> 用例数从 12 条增加到 **22 条**（新增 `~n`、durable 口径、fsync 定时器、`~n` 崩溃恢复、目录被删、崩溃陈旧规则、跨进程、容量上限、收尾压缩、定时清理）。

`test/log-persist.test.mjs` 共 **22 条**（≥8 的要求满足）。变异实验的做法：**逐个把保护去掉 → 只跑这个文件 → 看红**，跑完立刻还原。

第一轮（12 条用例）的变异结果——**评审复核后的真实值（13 红 / 2 绿）**：

| 用例 | 变异（去掉什么） | 第一轮实测（评审复核） |
|---|---|---|
| 日志契约（hash/字段/行源/meta） | M14 `x` 不带换行符 | ✅ |
| 10 万行不丢 | M1 落盘依赖订阅者（无订阅不写盘） | ✅ |
| 10 万行不丢（回压段） | M2 去掉队列高水位按读取 | ✅ |
| 崩溃安全 | M3 去掉打开时的半行修复 | ✅ |
| 关闭顺序 + fsync | **M4 只去掉 close 里 `#waitForDrain()`** | **⬜ 绿（不可复现）**：`#syncNow()` 内部又排空一次，等于没去掉 |
| 关闭顺序 + fsync | M5 关闭时不 fsync | ✅ |
| 落盘失败不静默 | M15 两条上报路径都去掉 | ✅ |
| 落盘失败不静默（单路径） | M6 只去掉写入器 `onFailure` | ⬜ 绿（会话侧第二条上报路径兜住） |
| 保留期四场景 | M7 去掉活动会话保护 | ✅ |
| 保留期 dryRun/幂等/days=0 | M8 去掉 `days<=0` 不删 | ✅ |
| 保留期 dryRun/幂等/days=0 | M9 去掉 `dryRun` 只报不删 | ✅ |
| 安全防护 | M10 去掉真实路径/链接防护 | ✅ |
| RPC logs/read | M11 去掉 offset 越界校验 | ✅ |
| RPC logs/prune | M12 去掉「只扫本项目」 | ✅ |
| 服务端到端 | M13 关闭会话时不收尾写入器 | ✅ |
| 目录不可写 | M15 同上（上报路径） | ✅ |

> 第一版记录里写的「M4 红、M6 绿」中 **M4 那条是错的**（证据与代码不符）。第二轮已把 `#syncNow()` 改成
> 「只 fsync、不排空」，让「去掉 close 里的排空」真的会丢队尾行；M4 现在必红。M6 仍然要两条一起去掉才红
> （这是设计意图），但新增的「目录被外部删掉」用例让 M6 单路径变异也红了。

第二轮（22 条用例）的 27 条变异：**27 红**，逐条对照见 `U-log-persist-retention-修复报告.md` §7.2
（M1–M15 + 新增 N1–N12：`~n` 解析、租约活动判定、目标消失、崩溃陈旧规则、容量淘汰、压缩、durable 计数、
默认 fsync 0、默认 fsync 1e9、先 open 再挂落盘、dispose 不停表、read 取最早）。

复现方式（把变异写回源码 → 只跑这一个测试文件 → 立刻还原）：

```
node --test --test-isolation=none test/log-persist.test.mjs
```

---

## 12. 回归对比

### `npm test`

| 树 | 命令 | 用例数 | 失败数 | 失败项 |
|---|---|---|---|---|
| 基线 `70933b5`（`git archive` 解出的干净树） | `npm test` | 849 | 3 | `architecture: the documented L0 list…`、`locale metadata…`、`docs/DETAIL.md…` |
| 本卡（第二轮修复后） | `npm test` | **871** | 3 | **同上三条，逐条同名** |

- 基线本来就红的三条是**文档缺失**（`docs/ARCHITECTURE.md`、`docs/DETAIL.md`、`locale/en.json` 的 `meta.detail` 指向不存在的文档），与本卡无关。
- 新增 22 条用例全部通过（871 = 849 + 22；第一轮是 861 = 849 + 12）。
- 本卡还改了一条既有用例：`test/host-rpc.test.mjs` 的路由清单加了 `logs/prune`、`logs/read` 两条——不改它，新增路由会让这条守门用例红，这正是守门用例该有的行为。
- **一条要老实交代的过程事实**：第一版的「10 万行」用例把整个文件 `JSON.parse` 成 10 万个对象留在堆里，同进程的客户端渲染预算门（`test/log-render-budget.test.mjs` 的 8ms/帧）因此被压红（`worst scroll frame 17.92ms over 180 frames`）。把断言改成「逐行逐字节相等（`t` 归一化）+ 抽样解析」后，同一次全量运行的 `worst 0.238ms`，整套回到 3 条文档失败。也就是说：**这个文件里的用例刻意避免长时间持有大对象**，下一位加用例时请保持这个习惯，否则先红的是别人的门。
- 基线副本跑出过第 4 条失败（`每个被跟踪文本文件都被钉住`），那是「在仓库子目录里跑基线副本、`git ls-files` 指回外层仓库」造成的副本伪影，原仓库里不出现。

### `node scripts/build-client.mjs`

```
client.js generated regions already up to date
git status --short client.js client-src   ->  (空)
```

无 diff，本卡没动客户端。

---

## 13. 未覆盖项 / 已知行为

1. **SSH 会话的 `lines.ndjson` 未落盘。** `meta.kind` 已经支持 `ssh`，冻结格式也是这么设计的，但本卡的核心是串口「每装配出一行就写」；SSH 终端走的是屏幕模型（`SshTerminalSession`），已经有自己的归档机制（`host/ssh-terminal-archive.js`）。所以服务只在串口 open 时挂写入器，SSH 不建日志目录（也就不会被 prune 误删）。
2. **崩溃实验是「截断模拟」，不是真实 `kill -9`。** 等价性论证见 §5；真实进程被杀还涉及 OS 页缓存与 `fsync` 语义，未做端到端复现。
3. **真实 `%USERPROFILE%\.dsh\...\logs` 目录在本次沙箱里不可写**（`EPERM`），权限实测取的是同一 profile 子树，理由见 §3。
4. **关闭会话时若磁盘队列仍按着读取**，既有的「关闭即 purge」口径会记一次估算丢弃（`cause: close-while-paused`，数量可能未知）。这是既有语义（断开就是立刻放手），不是本卡新丢的行；正常情况下队列在毫秒级就排空，不会触发。
5. **前端「页面打开时发一次 prune」在 item 27。** 本卡只做 Host 侧 RPC；配置项 `logRetentionDays` 落在 Host（构造参数 / `DSH_SERIAL_LOG_RETENTION_DAYS`），也支持每次调用用 `days` 覆盖。**第二轮已补低频定时清理**（默认 6 小时，`pruneAllProjects()`），所以长期不开面板也不会只增不减。
6. **多进程现在能「互相看见」，但仍不是并发写同一文件的锁。** 写者租约（`.writing`）让另一个进程的 prune 不会删活着的会话，但两个进程仍然不能同时往同一个会话目录里追加（会话 id 只在单进程内唯一）；`~n` 后缀解决的是「跨重启撞名」。
7. **未做真实设备读写**：串口用假 transport，落盘失败用注入文件系统（不去改真实目录 ACL），符合「不许对真实设备读写」的边界。
8. **prune 只扫传入的项目目录**（卡上明确要求）；定时清理按项目目录逐个扫（`pruneAllProjects`），不会跨项目「顺手多删」。
9. ~~撕裂写留下的坏行被 read 原样返回~~ → **第三轮已修（P1-7）**：坏行跳过并计入 adLines，前后行照常分页，页尾对齐换行。
10. ~~排空无超时、写队列无硬上限~~ → **第三轮已修（P1-5）**：排空 5 秒上限（超时如实报 `logs/drain-timeout`）、写队列 8 MiB 硬上限（到顶拒绝并计入 `linesLost` + 一次 `logs/queue-overflow`）。
11. ~~prune/read 的 projectKey 可信 payload~~ → **第三轮已修（P1-6）**：只认 Host 从 `dshSessionId` 推出的项目，没上下文 → `session/scope-required`，伪造 key → `session/validation-failed`。
12. **崩溃窗口内丢的行不在任何计数里**（`droppedLines` 只覆盖运行时四类 + 落盘失败）。文档已写明，但界面无法区分「崩溃丢的」与「根本没发生」。

---

## 14. 第二轮：评审退回修复（阻断 1/2/3 + 一并必须做）

完整版见 `U-log-persist-retention-修复报告.md`；这里只记「改了什么、怎么验的」。

### 14.1 阻断 1 · `~n` 解析

- 修：`logSessionBaseName` 改整名匹配 `^(sessionId)(?:~([0-9]{1,3}))?$`，`n ∈ [2,999]`；顺带修
  「read 取最新一次」和「崩溃恢复认 `~n`」。
- 验：用例「`~n` 目录名」——11 次重启 → 11 个目录（`~2`…`~11`）→ prune `scanned:11 / deleted:11 / errors:0`，
  read 返回最新一次的日志。变异 N1（把整名白名单加回第一行）→ 红。

### 14.2 阻断 2 · 跨进程活动会话

- 修：写者租约 `.writing`（pid + 2 s 心跳，6 s 失效）+ 只清 `closedAt !== null` +
  崩溃会话陈旧规则（`mtime` 早于 `max(days, 1 天)`）+ 目标消失即 `rejected`/`failed`/`linesLost`。
- 验：**真两个进程**（父进程持写入器、子进程 `node` 跑 prune）→ `keptActive:1 / deleted:0`；
  目录被外部删掉后 → `{"accepted":0,"rejected":1}`、`failed.code = logs/target-missing`、`linesLost = 1`。
  修复前评审实测是 `deleted:1` + `accepted:1 / linesLost:0`（静默丢数据）。
- 变异：N2（去租约）/ N3（不查目标）/ N4（去陈旧规则）→ 各自红。

### 14.3 阻断 3 · 磁盘增长

- 每项目容量上限（`logMaxProjectBytes` / prune 的 `maxBytes`）：按 `closedAt` 最旧的已收尾会话整目录淘汰，
  活动/未收尾不参与；仍超限写 `logs/capacity-exceeded` + `overCapacityBytes`。
  实测：总量 1631 B / 上限 1278 B → `deleted:1 evicted:1 projectBytes:1278`；上限 1 B → `overCapacityBytes:571` + 告警。
- 收尾压缩：1 MiB 分段 gzip + 索引；实测 9 900 000 B → 836 713 B（**11.83×**），分页读逐字节相等。
- 定时清理：默认 6 小时；`pruneAllProjects` 实测扫 6 个项目目录、删 2 个；`startPruneTimer` 重复启动 false，`dispose` 会停。
- 更正账：1 Mbaud 单会话未压缩 **18.6 GB/天**、`days=3` 实际满 4 天 ≈ **74.5 GB**；压缩后 ≈ **1.57 GB/天**（4 天 ≈ 6.3 GB）。
- 默认值：`logRetentionDays=3`（不变）、`logMaxProjectBytes=0`（**等 owner 定，建议 2 GiB**）、压缩开、清理 6 小时。

### 14.4 durableLines 口径

`acceptedLines`（入队）/ `persistedLines`（已写进文件）/ `durableLines`（已 fsync）三个数分开；
`linesLost = (accepted − persisted) + rejected`。`#syncNow()` 先抓 `persisted` 快照，`sync` 成功后才推进 `durable`。
用例：「持久化口径」（60000 ms 间隔下 `2/0` → flush `2/2` → 再写 `3/2` → close `3/3`）。

### 14.5 README 与设置项

README「配置与数据」下新增「串口日志落盘与保留期（Host 侧）」一节：5 行配置表（保留期 / fsync / 容量 / 压缩 / 清理间隔）
+ 崩溃最多丢最近 1 秒 + 保留期「满 4 天才删」+ 活动会话租约 + 容量上限 + 高码率物理边界（68 KiB / 1 Mbaud ≈ 1.9 s）
+ 三个统计口径。配置解析统一走 `resolveLogArchiveSettings(env)`，非法值返回 `warnings[]` 并由 `index.js` 启动时告警。

### 14.6 守门用例（含 M4）

- `DEFAULT_FSYNC_INTERVAL_MS` 必须落在 `MIN..MAX`（200..5000）——变异 N8（=0）/ N9（=1e9）红。
- 定时 fsync 行为：300 ms 间隔、50 行、不 flush，3 s 内 `durable` 必须追上。
- `#syncNow()` 改成「只 fsync、不排空」⇒ 变异 M4（只去掉 `close()` 里那句 `#waitForDrain()`）现在**必红**。

### 14.7 本轮变异总账

27 条变异（M1–M15 + N1–N12）**27 红**；用例 12 → 22；`npm test` 871 条 3 失败（与基线 849 条 3 失败逐条同名）。

---

## 15. 第三轮：owner 定值 + P1-5/6/7

完整版见 `U-log-persist-retention-第三轮报告.md`。要点：

### 15.1 默认值（owner 拍板，已落地）

| 配置 | 旧 | 新 |
|---|---|---|
| `logRetentionDays` | 3 | **3**（不变；0/负 = 不按天删，但仍受容量约束） |
| `logMaxProjectBytes` | 0（未启用） | **2147483648（2 GiB）**，与 3 天**两层同时生效、先触发者删** |
| `logFsyncIntervalMs` | 1000 | **1000**（不变）⇒「崩溃最多丢最近 1 秒」写进 README / 设置项说明 / 会话诊断（`getPersistenceStats().crashWindowMs`） |
| `logPruneIntervalMs` | 6 小时 | **1 小时**，每次只打一行汇总 |
| `logDrainTimeoutMs` | 无（无限等） | **5000 ms**（新增） |

2 GiB 的计量口径：只算「本项目目录下本模块创建的会话目录」里的直接文件，按磁盘实际大小
（压缩后就是压缩后大小）；别人家的文件/目录不计入也不删。实测 `projectBytes = 20288`，
项目目录里 4096 B 的别人家文件没被算进去。

两层淘汰实测：场景 A（5 天前 vs 1 天前、容量没超）→ `deleted:1 / evicted:0`；场景 B（都在 3 天内、
容量不够）→ `deleted:1 / evicted:1`（最旧的已收尾会话）；场景 C（`days=0`）→ 按天删 0、容量仍淘汰 3 个。

### 15.2 P1-6 作用域

`logs/prune` / `logs/read` 只认派生值：无 `dshSessionId` → `session/scope-required`；
payload 的 `projectKey` 与派生值不一致 → `session/validation-failed`（`details` 给出两个值）。
实测三次拒绝之后目标目录一个没删。用例「RPC 作用域（P1-6）」，变异 N15 红。

### 15.3 P1-5 排空超时 + 队列硬上限

排空默认 5 s（依据：1 Mbaud 满队列正常盘约 1.2 s，留 4 倍余量），超时 `flush()` 抛
`logs/drain-timeout`、`close()` 标 `drainTimedOut` 并把没写成的行记进 `linesLost`（实测 1015 ms 触发）。
写队列硬上限 8 MiB：到顶后新行拒绝 + `linesLost` + 一次 `logs/queue-overflow`
（实测 `queuedBytes 8375820 ≤ 8388608`、`rejected 2000`、`linesLost 78000`、告警 1 条）。
用例「排空超时（P1-5）」「写队列硬上限（P1-5）」，变异 N13/N14 红。

### 15.4 P1-7 坏行跳过并计数

`logs/read` 响应变 `{ bytes, eof, badLines, nextOffsetBytes }`：页尾对齐换行（一页只含完整行），
坏行跳过并计数，下一页用 `nextOffsetBytes` 推进。实测 40 行里一条坏行 → `badLines:1`、5 页、
好行 20 条全在、返回 910 B（文件 944 B）。用例「撕裂写的坏行（P1-7）」，变异 N16/N18 红。

### 15.5 变异与回归

33 条变异 **33 红**（新增 N13–N18）；用例 22 → **27 条**；`npm test` **876 条 3 失败**，
与基线 849 条 3 失败逐条同名；`build-client` 无 diff，`client-src` 零改动。

---

## 16. 第四轮：3 处 P2 口径瑕疵（「数字对不上」）

完整版见 `U-log-persist-retention-P2口径修复报告.md`。

### 16.1 P2-1 会话总账 = 写入器总账

首批被拒的行原来算了两遍（写入器 `#linesRejected` + 会话按 `rejected` 再加）。现在
`appendLines()` 返回 `reported`：为 true（目标消失的新写入起点、触发溢出告警的那一批）时
会话不重复加；`notePersistFailure` 的基数也用 `max(当前, 上报值)` 而不是相加。
实测：目标消失 `session.rejectedLines=1 / writer.linesLost=1`（修复前 2 vs 1）；
队列溢出 `78000 / 78000`（修复前 78001 vs 78000）。用例「总账一致（P2-1）」，变异 N19 红。

### 16.2 P2-2 flush 超时 details

`queuedLines` 删除，改报 `{ drainTimeoutMs, pendingLines, linesLost }`：
`pendingLines` = 已收下但没写进文件的行数（含在途批次）= 这次超时会记进 linesLost 的行数。
实测 `{"drainTimeoutMs":1000,"pendingLines":3,"linesLost":3}`、耗时 1009 ms。
用例「flush 超时的 details（P2-2）」，变异 N20 红。

### 16.3 P2-3 小页只返回一行

增长分支 `lastIndexOf(0x0a)` → `indexOf(0x0a)`，`maxBytes` 小于一行时返回**正好一行**。
实测 `maxBytes=16` → 238 B（= 一行长度，不是 ~64 KiB），第二页 238 B、eof。
用例「小页（P2-3）」，变异 N21 红。

### 16.4 变异与回归

变异 33 → **36 条，36 红**（新增 N19/N20/N21，N14 注入点随 flush 改动更新后仍红）；
用例 27 → **30 条**；`npm test` **879 条 3 失败**，与基线 849 条 3 失败逐条同名；
`build-client` 无 diff、`client-src` 零改动。
