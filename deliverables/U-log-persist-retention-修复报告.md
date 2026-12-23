# U-log-persist-retention · 评审退回修复报告（寇豆码）

- 修复对象：`U-log-persist-retention` 的 3 条阻断 + 「一并必须做」的四项
- 基线：`70933b5`，改动未提交；工作区 `C:/Users/Administrator/orca/workspaces/dsh-io-workbench/log-persist`
- 环境：Windows / NTFS 本机盘 / Node v24.15.0；所有实验都在 `%TEMP%` 的临时目录，
  **没有在真实 `%USERPROFILE%\.dsh\storages\io-workbench\logs` 下创建或删除任何东西**
- 客户端：`node scripts/build-client.mjs` 无 diff，`client-src/**` 未动

---

## 0. 结论速览

| 退回项 | 处置 | 证据 |
|---|---|---|
| 阻断 1：`~n` 目录名解析恒为 null | **已修**：整名一次匹配 `^(sessionId)(?:~n)?$`，`n ∈ [2,999]`（`~10`/`~11` 也认） | §1、新用例「`~n` 目录名」、变异 N1 红 |
| 阻断 2：跨进程活动会话被删且静默丢数据 | **已修**：写者租约（pid + 2 s 心跳）+ 只清 `closedAt !== null` + 崩溃会话陈旧规则 + 目标消失即如实失败 | §2、新用例「跨进程」「目录被外部删掉」「崩溃会话的陈旧规则」、变异 N2/N3/N4 红 |
| 阻断 3：磁盘无上限/无压缩/无定时清理 | **三项能力全部实现**（默认值待 owner 定） | §3、新用例「容量上限」「收尾压缩」「定时清理」、变异 N5/N6/N11 红 |
| `persistedLines` 口径误导 | **已拆成 accepted / persisted / durable 三个数**，`linesLost` 也改了定义 | §4、新用例「持久化口径」、变异 N7 红 |
| README/设置里搜不到 fsync 与保留期 | **已写**（含配置表原文） | §5 |
| fsync 间隔无守门、M4 复现仍绿 | **已补**：默认区间契约 + 定时器行为 + close 顺序（`#syncNow` 不再内部排空） | §6、变异 N8/N9/M4 红 |
| 自测记录 13 红/2 绿写错 | **已更正**（M4、M6 在当时确实绿），并给出本轮 27/27 的新结果 | §7 |

本轮变异复跑：**27 条变异，27 条红**（上一轮 15 条里 13 红 2 绿，新增 12 条全部红）。

---

## 1. 阻断 1 · `~n` 目录名解析

### 根因（两个 bug 叠在一起）

1. `logSessionBaseName()` 第一行先拿**整名**过 `isSafeLogSegment()`，而会话 id 的字符集
   `[A-Za-z0-9._-]` 不含 `~` ⇒ 所有 `<sessionId>~n` 恒返回 null。
   后果：`prune` 把它们记成 `logs/unsafe-path` 跳过、`read` 的候选列表永远为空。
2. 同一个函数里的后缀正则是 `^[2-9][0-9]{0,8}$` ⇒ `~10` 及以上永远非法（第 11 次重启的那个目录即使修好第 1 条也会漏）。

### 修法

```js
/** 会话 id 段：不含 `~`，所以 `~n` 后缀能被无歧义地剥掉。 */
const SESSION_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** 完整目录名 = 合法 sessionId + 可选 `~n`（n ≥ 2，与分配上界 999 对齐）。 */
const SESSION_DIRECTORY = /^([A-Za-z0-9][A-Za-z0-9._-]{0,127})(?:~([0-9]{1,3}))?$/;

export function logSessionBaseName(name) {
  if (typeof name !== 'string') return null;
  const match = SESSION_DIRECTORY.exec(name);   // 整名一次匹配，不先过整名白名单
  if (match === null) return null;
  if (match[2] !== undefined) {
    const index = Number(match[2]);
    if (!Number.isInteger(index) || index < 2 || index > 999) return null;
  }
  return match[1];
}
```

顺手一起修的两条（都属同一个「重启多次」场景，不修就是新的永久垃圾）：

- **`read` 取最新一次运行**：候选按后缀数字**倒序**挑第一个（原先是「精确目录优先」⇒ 永远读到第一次的日志）。
- **崩溃恢复认 `~n`**：分配目录时先枚举同 base 的所有目录，挑「`closedAt` 为 null 且没有活租约」的那个接着用
  （原先把 `~2` 里的半行永远留在那里——不会被修，也不会被清）。

### 实测（本次真实运行，`%TEMP%` 临时目录）

```
logSessionBaseName("serial-log-1")    = "serial-log-1"
logSessionBaseName("serial-log-1~2")  = "serial-log-1"
logSessionBaseName("serial-log-1~10") = "serial-log-1"
logSessionBaseName("serial-log-1~11") = "serial-log-1"
logSessionBaseName("serial-log-1~1")  = null        # ~1 不是本模块的后缀
logSessionBaseName("..")              = null

11 次重启产生的目录 = serial-log-1, ~2, ~3, ~4, ~5, ~6, ~7, ~8, ~9, ~10, ~11
read(最新) 首行      = {"t":1797041022635,"s":"rx","x":"serial-log-1-0\n"}
prune(11 个 10 天前的目录, days=3) = {"scanned":11,"deleted":11,"errors":0}
```

用例「`~n` 目录名：11 次同名重启产生的 ~2..~11 都能被解析、清理和读取」把这些全钉住，
变异 **N1**（把整名白名单加回第一行）→ 该用例红。

---

## 2. 阻断 2 · 跨进程活动会话被删 + 静默丢数据

### 三层修法（评审建议的三条里选了两条，并补了第三条的「崩溃清理」出口）

1. **写者租约 `<sessionId>/.writing`**：`{pid, startedAt, heartbeatAt, sessionId}`，
   打开时写、**每 2 秒刷新**、收尾即删。活动判据 = `pid 存活` **且** `heartbeatAt` 在 6 秒内。
   - 为什么不用「只判 pid」：pid 会被复用；为什么不用「只判心跳」：分不清「刚崩 2 秒」和「还活着」。
     两者一起才既挡得住跨进程误删、又能在崩溃后 6 秒内让目录可清。
   - 附带效果：租约的原子替换会刷新**目录 mtime**，所以「会话进行中目录 mtime 一动不动」这条也一起没了
     （实测 `mtime` 2.5 秒内从 `1797041022923` 走到 `1797041024940`）。
2. **只清 `meta.closedAt !== null` 的目录**。收尾写 `closedAt` 用「临时文件 + rename」，
   所以这个标记可靠。
3. **崩溃会话的出口（陈旧规则）**：`closedAt` 为空且**没有活租约**时，只有目录 mtime 早于
   `max(days, 1 天)` 才当崩溃会话清理。依据：`closedAt` 为空的目录有两种——(a) 正开着（有活租约，
   走第 1 条保护）；(b) 崩溃留下的（没租约）。给 (b) 留 `max(days, 1 天)` 是为了不把「刚崩、可能还能
   接着用」的目录立刻删掉；1 天是下限，避免 `days=0`（不自动删）时留一个永远清不掉的角落。
4. **写入失败必须如实**：每段新写入开始前同步核一次目标文件在不在；在途批次每 100 ms 核一次。
   目标没了 ⇒ 该行 `rejected`、`failed.code = logs/target-missing`、`linesLost` 真涨、
   会话按 `persist-failed` 发一帧。

### 修复前后对比（同一个场景：目录 mtime 拨到 10 天前 / 目录被外部删掉）

| | 评审实测（修复前） | 本次实测（修复后） |
|---|---|---|
| 第二个进程 prune 结果 | `{"scanned":1,"deleted":1,"keptActive":0,...}`，**活动目录被删** | `{"scanned":1,"deleted":0,"keptActive":1,...}`，**目录还在** |
| 被删进程之后再写 | `{"accepted":1,"rejected":0}`，`failed:null`，`linesLost:0`（数据进无名的 inode） | `{"accepted":1,"rejected":0}`（因为目录还在，写本来就该成功） |
| 目录被外部删掉后的写入 | `accepted:1` / `linesLost:0` / 无告警 | `{"accepted":0,"rejected":1}`，`failed = {"code":"logs/target-missing","message":"log file ... is gone","lostLines":1}`，`linesLost = 1` |
| 会话发出去的帧 | 无 | `{type:'dropped', cause:'persist-failed', code:'logs/target-missing', count:1}` |

跨进程那条是**真·两个进程**：父进程持有写入器，子进程 `node` 跑 `prune({days:3, activeSessionIds:[]})`
（`stdio: 'ignore'`，结果写文件），实测 `keptActive:1 / deleted:0`；随后把目录 uctimes 拨到 4 天前、
父进程 `dispose()`（等 30 ms 让租约删掉）再看，才 `deleted:1 / crashed:1`。

用例：「跨进程：另一个进程的 prune 不许删正在写的会话」「目录被外部删掉：写入不许再报 accepted」
「崩溃会话的陈旧规则」。变异 **N2**（去掉租约判定）/ **N3**（不查目标是否存在）/ **N4**（去掉陈旧规则）→ 分别红。

---

## 3. 阻断 3 · 磁盘增长（能力已做出来，默认值等 owner 定）

### 3.1 先把账更正

评审的重算是对的，我原来的 8.6 GB/天漏了 ndjson 的固定信封（`{"t":13 位,"s":"rx","x":"…"}\n` ≈ 37 B/行）：

| 场景（1 Mbaud、32 B 正文/行） | 行/秒 | 记录/行 | 磁盘/天 | `days=3`（实际满 4 天才删） |
|---|---|---|---|---|
| 未压缩 | 3125 | 69 B | **18.6 GB** | **≈ 74.5 GB** |
| 收尾压缩（本轮实测压缩比 **11.83×**） | 3125 | 69/11.83 B | **≈ 1.57 GB** | **≈ 6.3 GB** |

压缩比实测：100k 行 ESP-IDF 风格日志，ndjson **9 900 000 B → 836 713 B = 11.83×**
（用例与实测脚本都在临时目录跑；同一份文件 gz 解压后与原文逐字节相等）。

### 3.2 每项目容量上限

- 配置：`logMaxProjectBytes` / `DSH_SERIAL_LOG_MAX_PROJECT_BYTES`，`0` = 不启用；
  `logs/prune` 也可传一次性的 `maxBytes` 覆盖（`0` = 本次不淘汰）。
- 行为：保留期跑完后统计本项目所有会话目录的字节；超限按 **`closedAt` 最旧 → 次旧** 整目录淘汰，
  **活动会话与未收尾会话永不参与**；淘汰到降回上限即停；仍不够就写一条
  `errors[].code = "logs/capacity-exceeded"` + `overCapacityBytes`（不静默）。

实测（3 个已收尾 + 1 个活动，总量 1631 B，上限 1278 B）：

```
prune(days=30, maxBytes=1278) = {"scanned":4,"deleted":1,"evicted":1,"projectBytes":1278,"overCapacityBytes":0}
最旧的被淘汰 = true   次旧还在 = true   活动还在 = true
prune(days=30, maxBytes=1)    = {"evicted":2,"overCapacityBytes":571,"errors":["logs/capacity-exceeded"]}
```

### 3.3 收尾压缩

- 会话关闭时（`archive.closeSession`）把 `lines.ndjson` 按 **1 MiB（按行对齐）** 切成多段 gzip 成员，
  追加成 `lines.ndjson.gz`，并写 `lines.ndjson.gz.index.json`（每段的解压起点 / 压缩起点 / 压缩长度）。
- 分页读透明支持：按 `offsetBytes` 只解命中那一段（1 字节页也逐字节相等，只是每页要解一段；索引
  丢了会退化成整份解压，仍正确）。
- 顺序：`.tmp → rename(gz) → rename(index) → 删原文`；任一步失败都保留原文，只报
  `logs/compress-failed`（不删任何东西）。

实测：`100k 行 ndjson = 9900000 B → 压缩后 836713 B`；`分页读总字节 = 9900000`，与原文相等。

### 3.4 更短保留期 + 定时清理

- 保留期本来就由 `DSH_SERIAL_LOG_RETENTION_DAYS` 配（0/负数=不自动删），本轮把「按整天、满 N+1 天才删」写进 README。
- 新增 **定时清理**：`SerialLogArchive.startPruneTimer({ intervalMs })`（默认 **6 小时**，
  `DSH_SERIAL_LOG_PRUNE_INTERVAL_MS`，最低 1 分钟，`unref()`），每次 `pruneAllProjects()` 扫
  `logs/<16 位 hex>/` 下每个项目目录各清一次；`dispose()` 会停表。

实测：

```
pruneAllProjects 项目数 = 6   合计删除 = 2
startPruneTimer = true   重复启动 = false   dispose 之后可以重新启动 = true
```

### 3.5 默认值状态（明确等 owner）

| 配置 | 当前默认 | 说明 |
|---|---|---|
| `logRetentionDays` | **3**（不变） | owner 原定 3 天；评审建议「更短」也能配（`1` 即可），但默认值我不擅自改 |
| `logMaxProjectBytes` | **0 = 未启用** | **等 owner 定**；建议 `2147483648`（2 GiB），1 Mbaud 单会话压缩后约 1.57 GB/天，2 GiB 约等于「一天多一点」 |
| `logCompressOnClose` | `true` | 压缩是纯收益（11.83×），默认开 |
| `logPruneIntervalMs` | `21600000`（6 h） | 低频兜底 |

> 也就是说：**能力都在，默认值不替 owner 拍板**。`logMaxProjectBytes` 不设值时，磁盘增长仍只由保留期 + 压缩兜着。

---

## 4. `durableLines` 口径（评审 §2.1）

写入器现在报三个数，含义互不重叠：

| 字段 | 含义 | 能不能说「已持久化」 |
|---|---|---|
| `linesAccepted` | 已同步入队（会话侧 `acceptedLines` 同义） | 不能 |
| `linesPersisted` | `write()` 已返回（进了 OS 页缓存） | 不能（断电会丢） |
| `linesDurable` | 已 `fsync` 返回过的行数 | **能** |

`linesLost` 重新定义为「**这一会话里没能进文件的行数**」= `(accepted − persisted) + rejected`：
目录被删、磁盘满之后被拒的行也真的算进去（上一版只算前者，评审看到的 `linesLost:0` 就是这么来的）。

实现要点：`#syncNow()` 在 `sync()` 之前先抓一个 `#linesPersisted` 快照，`sync` 成功后才把
`#linesDurable` 推进到快照值 —— 所以 `durableLines` 永远是「fsync 覆盖到的行」，不会把在途批次算进来。
`close()` 里强制 fsync 一次，收尾后三个数相等（用例断言 100000/100000/100000）。

---

## 5. README 与设置项原文

`README.md` 「配置与数据」下新增一节（原文摘录）：

> ### 串口日志落盘与保留期（Host 侧）
>
> 串口收到的行**每装配出一行就落盘**，与界面订不订阅无关：界面卡住、关掉面板都不影响文件。Host 侧配置（环境变量，非法值会在启动时打一条告警并按默认值处理）：
>
> | 配置 | 环境变量 | 默认 | 含义 |
> |---|---|---|---|
> | `logRetentionDays` | `DSH_SERIAL_LOG_RETENTION_DAYS` | `3` | 保留天数。**0 或负数 = 不自动删** |
> | `logFsyncIntervalMs` | `DSH_SERIAL_LOG_FSYNC_INTERVAL_MS` | `1000` | fsync 间隔（200..5000 ms）。**0 不是「关掉 fsync」**，会被当成默认值并告警 |
> | `logMaxProjectBytes` | `DSH_SERIAL_LOG_MAX_PROJECT_BYTES` | `0` | 每项目容量上限（字节）。`0` = 未启用；超限按「最旧的已收尾会话」整目录淘汰 |
> | `logCompressOnClose` | `DSH_SERIAL_LOG_COMPRESS_ON_CLOSE` | `true` | 会话关闭后把 `lines.ndjson` 压成 `lines.ndjson.gz` |
> | `logPruneIntervalMs` | `DSH_SERIAL_LOG_PRUNE_INTERVAL_MS` | `21600000` | 定时清理间隔（6 小时，最低 1 分钟） |
>
> - **位置与格式**：`~/.dsh/storages/io-workbench/logs/<项目 key 的 sha256 前 16 位>/<sessionId>/`……
> - **崩溃最多丢最近 1 秒**：fsync 默认每 1 秒一次……崩溃窗口内丢的行**既不在文件里、也不在任何计数里**……
> - **保留期口径**：按整天算，`floor((now - closedAt) / 1 天) > days` 才删，所以 `days=3` 实际是**满 4 天才删**……
> - **容量上限**……**高码率下的物理边界**（68 KiB 驱动缓冲 / 1 Mbaud 约 1.9 秒）……**统计口径**（accepted / persisted / durable）。

完整原文见 `README.md` 的「串口日志落盘与保留期（Host 侧）」小节（表格 + 6 条说明）。
「设置项」这一面：Host 侧配置统一由 `resolveLogArchiveSettings(env)` 解析，非法值返回
`warnings[]`，组合根 `index.js` 在启动时逐条 `console.warn` —— 所以「0 被当成默认值」这件事
不会变成一个没人知道的坑。

---

## 6. 守门用例（评审 N2 / M4）

### 6.1 fsync 间隔

- **契约断言**：`DEFAULT_FSYNC_INTERVAL_MS` 必须是整数且落在 `MIN_FSYNC_INTERVAL_MS..MAX_FSYNC_INTERVAL_MS`（200..5000）。
  变异 **N8**（默认值改 0）、**N9**（改 1e9）→ 红。
- **行为断言**：`fsyncIntervalMs: 300` 的写入器，50 行之后**不调 flush**，3 秒内 `linesDurable` 必须追上
  `linesPersisted`。把定时器拆掉 / 间隔改成极大 → 红。
- **口径断言**：`fsyncIntervalMs: 60000` 时，写完 2 行后 `persisted=2 / durable=0`，`flush()` 后 `durable=2`；
  再写 1 行 `persisted=3 / durable=2`，`close()` 后 `durable=3`。变异 **N7**（不更新 durable）→ 红。

### 6.2 M4（关闭前必须排空）

评审复现「只去掉 `close()` 里的 `#waitForDrain()` 仍全绿」的原因是：`#syncNow()` 内部又
`await this.#waitForDrain()` 了一次，等于没去掉。

修法：**`#syncNow()` 不再排空队列**，只做 fsync；排空是 `flush()` / `close()` 的显式责任
（定时器路径发现队列非空会重排下一次 tick，不会在途中 sync）。现在：

- 变异 **M4**（只去掉 `close()` 里那句 `await this.#waitForDrain()`）→
  用例「会话关闭：先把队列写完，再 fsync，最后才关文件、记 closedAt」**红**（60 行只剩 0 行）。
- 变异 **M5**（关闭时不 fsync）→ 同一用例红（`events` 里最后一次写之后没有 `sync`）。

### 6.3 其他评审点顺手补的守门

- **P1-2 开窗期落盘**：用例用「`open()` 里就吐 BOOT 行」的假端口，断言文件里 `BOOT: first / BOOT: second`
  在最前面。变异 **N10**（把挂载顺序改回 open 之后）→ 红。
- **P1-3 读最新**：用法把 11 次运行的目录全都留着，断言 `read` 返回 `run-11`。变异 **N12**（排序反向）→ 红。
- **P2-3 `details` 被丢**：`logs/read` 的越界错误现在把 `error.details` 带进 `failure()`，用例断言
  `details = {offsetBytes, sizeBytes}`。

---

## 7. 变异复跑结果（含 M4）

做法：逐条改源码 → 只跑 `node --test --test-isolation=none test/log-persist.test.mjs` → 立刻写回原字节。

### 7.1 上一轮（评审时）的真实结果是 13 红 / 2 绿

自测记录里写「15 个变异 14 个必红」是错的，评审实测 **13 红 / 2 绿**：

- **M4 绿**（不可复现）：`#syncNow()` 内部又排空了一次，只删 `close()` 里那句等于没删。**本轮已改代码结构并让它红**。
- **M6 绿**：只去掉写入器的 `onFailure`，会话侧 `rejected > 0` 的第二条上报路径兜住了。
  本轮新增「目录被外部删掉」用例后，M6 也红了（那条路径只剩 writer 上报能覆盖 `target-missing` 的 lostLines）。

### 7.2 本轮 27 条变异：27 红

| 变异 | 去掉什么 | 变红的用例 |
|---|---|---|
| M1 | 落盘依赖订阅者 | 10 万行不丢 / 服务端到端 |
| M2 | 写队列高水位回压 | 10 万行不丢 |
| M3 | 打开时半行修复 | 崩溃安全 / `~n` 崩溃恢复 |
| **M4** | **关闭时不等队列写完** | **会话关闭顺序** |
| M5 | 关闭时不 fsync | 会话关闭顺序 |
| M6 | writer 单路径上报 | 目录被外部删掉 |
| M7 | 活动会话保护 | 保留期四场景 / 跨进程 |
| M8 | `days<=0` 不自动删 | dryRun/幂等/days=0（新增的 `days=0 + maxBytes` 分支） |
| M9 | dryRun 只报不删 | dryRun / RPC prune |
| M10 | 真实路径/链接防护 | 安全防护 |
| M11 | 分页读 offset 越界校验 | 收尾压缩 / RPC read |
| M12 | 只扫本项目 | 8 条 |
| M13 | 关闭会话不收尾写入器 | 服务端到端 |
| M14 | `x` 不带换行 | 契约 / 10 万行 / 崩溃 / 端到端 |
| M15 | 两条失败上报都去掉 | 落盘失败不静默 / 目录被删 |
| **N1** | **`~n` 先过整名白名单（阻断 1 原形）** | **`~n` 目录名** |
| **N2** | **去掉写者租约活动判定** | **跨进程** |
| **N3** | **目标消失不检查（继续 accepted）** | **目录被外部删掉** |
| **N4** | **去掉崩溃陈旧规则** | 崩溃陈旧 / 跨进程 |
| **N5** | 去掉容量淘汰 | 容量上限 |
| **N6** | 去掉收尾压缩 | 收尾压缩 / 端到端 |
| **N7** | durable 计数不更新 | 持久化口径 / fsync 定时器 / 10 万行 / 关闭顺序 |
| **N8** | 默认 fsync 0（评审 N2a） | 契约 |
| **N9** | 默认 fsync 1e9（评审 N2b） | 契约 |
| **N10** | 先 open 再挂落盘（P1-2） | 服务端到端 |
| **N11** | dispose 不停定时清理 | 定时清理 |
| **N12** | read 返回最早那一次（P1-3） | `~n` 目录名 |

（原始记录：每条都是 `exit=1` + 至少一条 `✖`，见下方「复跑方式」里的脚本输出 `_mutation_results.txt`。）

用例总数：12 → **22**（新增 10 条：`~n`、durable 口径、fsync 定时器、`~n` 崩溃恢复、目录被删、崩溃陈旧规则、跨进程、容量上限、收尾压缩、定时清理）。

---

## 8. 「不要做」的边界核对

- `client-src/**`、`client.js`：**零 diff**（`node scripts/build-client.mjs` → `already up to date`，`git status --short client.js client-src` 空）。
- 合帧 33 ms、面板节流、`read-backpressure.js` 的回压水位常量：**未改**（只消费其能力）。
- 真实 `%USERPROFILE%\.dsh\...\logs` 下**没有做任何删除/创建实验**（所有实验都在 `%TEMP%`）。
- 没有对真实串口设备读写（用假 transport / 注入文件系统）。

---

## 9. 仍未做（明确留给下一轮，不是遗漏）

评审的 P1 / P2 里本轮没有动的：

- **P1-5**：磁盘卡死时 `close()`/`flush()` 无超时、写队列内存无硬上限（本轮只保证「失败如实上报」，没加超时与 16 MiB 硬闸）。
- **P1-6**：`logs/prune` / `logs/read` 的 `projectKey` 仍可在没有 `dshSessionId` 时来自 payload（会把「不传 key」落到默认项目）。破坏性操作，建议下一轮改成「只认派生值」。
- **P1-7**：撕裂写留下的「有换行但 JSON 非法」的行，`read` 仍原样返回，没有坏行计数。
- **P2-4/5/8/9**：`bytesWritten` 命名（本轮已把入队/写入分开成 `bytesQueued` / `bytesWritten`）、`dryRun.deleted` 语义（= 将要删）、TOCTOU、`#writers` 键（本轮改成「同 sessionId 重复 open 直接报错」，不再静默覆盖）。
- **SSH 会话的 `lines.ndjson` 落盘**（`meta.kind` 支持，但本轮仍未做 SSH 行流）。

其中 **P1-6** 我认为值得优先：`logs/prune` 是删除接口，payload 的 key 不该有这么大的权力。本轮没动是为了不改变 item 27 已约定的调用形态，等 owner/评审定「必须带 dshSessionId」再改。

---

## 10. 复跑方式

```powershell
cd C:/Users/Administrator/orca/workspaces/dsh-io-workbench/log-persist
node --test --test-isolation=none test/log-persist.test.mjs     # 22 pass
npm test                                                        # 见 §7 与自测记录
node scripts/build-client.mjs                                   # already up to date
```

实测脚本（本轮用，已放在 `deliverables/evidence/`，可直接复跑）：

- `log-persist-evidence2.mjs`：`node log-persist-evidence2.mjs <临时目录>`（`~n` / 跨进程 / 压缩比 / 容量 / 定时 / 租约心跳）。
- `log-persist-mutations.ps1`：27 条变异，逐条「改源码 → 跑 `node --test --test-isolation=none test/log-persist.test.mjs` → 写回原字节」，
  PowerShell 里用 `Invoke-Expression ([IO.File]::ReadAllText(...))` 跑（脚本文件默认执行策略可能禁止直接执行）。
