# U-log-persist-retention · 评审报告（苟德拜）

- 评审对象：工作区 `C:/Users/Administrator/orca/workspaces/dsh-io-workbench/log-persist`，基线 = `main@70933b5`，改动**未提交**
- 评审方式：只读代码 + 复跑用例 + 自己造实验（临时目录，绝不碰真实 `%USERPROFILE%\.dsh\...\logs`）+ 变异回归
- 评审日期：2026-12-12　运行环境：Windows / NTFS 本机盘 / Node v24.15.0

---

## 0. 结论

**退回（不通过）。**

- **阻断 3 条**：① 会话目录 `~n` 后缀的名字规则自相矛盾 —— **重启一次之后保留期清理事实上全失效、`logs/read` 也读不到那条会话**；② 跨进程（第二个窗口）正在写的会话会被 prune **删掉**，且被删的进程`appendLines` 仍返回 `accepted`、`failed=null`、`linesLost=0`，**静默丢数据**；③ 磁盘增长**没有任何上限/压缩/定时清理**，1 Mbaud 单会话实测核算约 **18.6 GB/天、3 天 ≈ 56 GB**（自测记录写的 8.6 GB/天漏掉了 ndjson 信封的放大）。
- **重要 7 条**：fsync 1 秒窗口（崩溃最多丢 1 秒）在 README/设置里**一个字都没有**；开窗期到达的行（恰好是设备 boot log）不落盘也不计入 `droppedLines`；`logs/read` 在同名会话有多次运行时**静默返回最早那一次**的日志；崩溃恢复只认精确目录名（崩溃发生在 `~n` 时永远不修半行）；磁盘卡死时 `close()`/`flush()` 无超时且写队列内存无上限；`logs/prune`/`logs/read` 的 `projectKey` 可来自 payload（可清/可读别人项目的日志）；撕裂写会留下「有换行但 JSON 非法」的坏行并被 `read` 原样返回。
- **一般 9 条**：变异复现与自测记录不符（我实测 13 红 / 2 绿，不是 14/1）、`details` 在 RPC 层被丢掉、`bytesWritten`/`persistedLines`/`dryRun.deleted` 命名误导、队列高水位 256 KiB 大于暂停可吸收容量 68 KiB、`~10` 以上后缀的第二个 bug、TOCTOU 窗口、崩溃丢行不计入任何计数等。

**值得肯定的部分**（下面逐条给了复核数据）：零订阅者 10 万行确实是全量逐字节相等；fsync 吞吐上限（327–387 行/s）我复现了，与自测的 374 行/s 同量级；分页读在 1/3/7/1024/64 KiB 五种页长下与文件逐字节相等（比原用例更严）；保留期/安全防护这两块的**逻辑**在精确目录名这一层是对的（含 junction、`..`、非本模块目录）；15 组变异我复现 13 组红。

---

## 1. 审阅范围与基准哈希（可复核）

被审文件（`sha256` 为评审时实际读到的内容，评审结束后已再次核对一致）：

| 文件 | 行数 | sha256 |
|---|---|---|
| `host/log-archive.js` | 1091 | `5f9ba7eadd4a747dbdfef46d2249dc38ebf8a477d69abbe46a5305ce0d909423` |
| `host/serial-session.js` | 1904 | `5e232a1d46a8f119f5d055491fe4725e367afba22d53df211b1b65e42176cc87` |
| `host/serial-service.js` | 1263 | `65084b03e35879914f5bcbfc7a4657b2307db2885283e6b81d583663eda216bc` |
| `host/rpc.js` | 1318 | `c4981cf81140664daa9764c37b956e1feec65f34c6534a888b6b1647f4af28f7` |
| `index.js` | 149 | `300e63e65a5b65c735c29a7c2e74d921544aa35addd1d35429eeacdf51f9dd05` |
| `test/log-persist.test.mjs` | 804 | `2fef99d33275612eb784f99ad64e7af19322961e44a4551f9d4fe91273690b2b` |
| `test/host-rpc.test.mjs` | — | `9407b3974430e169ce1d65d4eb21e493e71ca0238350cbaca42898fd0864818b` |
| `deliverables/U-log-persist-retention-自测记录.md` | 351 | `6596f0a3c677ac29ccfe03524db032fecae7b8b83cad4406391253b23890fd04` |

- 基线提交：`70933b554a52f51c7b85c4c8aec236f4f2c42b2b`
- **评审没有改产品代码**：`git status --porcelain` 与评审前完全一致（5 个 `M` + `deliverables/`、`host/log-archive.js`、`test/log-persist.test.mjs` 三个未跟踪项），`git diff --stat` 仍是 `348 insertions(+), 13 deletions(-)`。所有变异实验都是「改 → 跑 → 立刻写回原字节」，每条变异后都核了 `sha256`（见 §4 的 `all_restored: true`）。
- 所有实验都在 `%TEMP%` 的临时目录里做；**没有在真实 `%USERPROFILE%\.dsh\storages\io-workbench\logs` 下创建或删除任何东西**；没有碰真实串口设备，没有关桌面端。

---

## 2. 逐点核对（对应「必须核的点」1–9）

### 2.1 「不丢」的判定是否严密 —— 基本严密，但只覆盖「入队」这一层

- 比对方式**不是抽样**：`test/log-persist.test.mjs:334-336` 把整个文件读成字符串、只把 `"t":\d+,` 归一化成 `"t":0,`，再和逐行拼出来的期望串做**整串相等**比较，随后 `split('\n').length - 1 === 100000` 再数一遍行数。多一个字节、少一个字节、换行位置不同都会红。这一点比「抽查首尾」强得多，我复核认可（`raw.toString('utf8')` 若出现坏字节会变成 U+FFFD 从而不等，等价于字节比较）。
- **零订阅者确实绕开了界面**：`#persistLines` 在 `host/serial-session.js:1675`，位置在 `#queueDataFrame` 之前，且函数体内只依赖 `#linePersister`（`host/serial-session.js:1204-1222`），不读订阅者。我把落盘改成「有订阅者才写」（变异 M1）后该用例立刻红（`ℹ fail 1`），证明用例真的守住了这条。
- **但 `persistedLines` 的口径是「已入队」而不是「已落盘/已 fsync」**：
  - `host/serial-session.js:1218` 的 `#persistedLines += accepted`，而 `accepted` 来自 `host/log-archive.js:389` 的 `appendLines()` 返回值，是**同步入队**成功的行数；
  - `host/log-archive.js:517` 的 `#linesPersisted` 是在 `write()` 返回之后加的，**不含 fsync**；
  - 因此「`persistedLines=100000`」只说明「10 万行都进了写队列」，**不说明它们能活过一次断电**。配合 §2.2 的 1 秒窗口，这个字段名会让人误读成「已持久化」。建议改名（`queuedLines`）或另加 `linesFsynced`。
- `droppedLines` 的来源（`host/serial-session.js:1192-1194`）= 环形缓冲挤出 + 读取暂停溢出 + 暂停中关闭 purge + 落盘失败。**崩溃丢的行不在里面**（进程都没了，没人记账），所以它不是「丢行总账」的完整口径，这一点必须写进文档。
- 一个用例口径上的小问题：该用例把 `maxLines` 调到 200000（`test/log-persist.test.mjs:292`）才断言 `droppedLines===0`；默认配置是 `maxLines=100000`，所以这条断言并不能替默认配置背书（它证明的是「落盘与订阅解耦」，不是「默认配置下开 10 万行也不挤掉」）。

### 2.2 fsync 窗口与「不丢任何数据」的差距 —— 取舍可接受，**但必须写进 README/设置，现在完全没写**

- **吞吐上限我复现了**（本机 NTFS，`fsync-bench.mjs`）：

  | 操作 | 每次耗时 | 折算 |
  |---|---|---|
  | 纯 `fsync()`（无新数据） | 0.140 ms | — |
  | 写 32 B 一行 + `fsync` | **3.054 ms/行** | **327 行/s** |
  | 写 69 B 一行 + `fsync` | **2.584 ms/行** | **387 行/s** |
  | 只写不 fsync | 0.035 ms/行 | 28412 行/s |
  | 写 100 行 + 1 次 fsync | 6.776 ms/100 行 | 14758 行/s |
  | 写 2 MiB + 1 次 fsync | 9.90 ms | — |

  → 自测记录写「单次 fsync 1.112 ms、每行 fsync 2.672 ms/行 ≈ 374 行/s」：**结论方向与量级都对**（我 2.58–3.05 ms/行、327–387 行/s）。唯一对不上的是「纯 fsync 1.112 ms」，我实测 0.140 ms —— 差别来自他们那条大概是「刚写完数据后立刻 fsync」，而纯 fsync 在没有脏数据时更快。不影响结论：**每行 fsync ≈ 330–390 行/s，比 1 Mbaud 的约 3125 行/s 低一个数量级**，所以「定时批量 fsync」这个取舍是必要的、合理的。
- **取舍本身可接受**：1 秒窗口在最坏情况下丢的是最近 1 秒的行；按 §2.6 的放大率核算，1 Mbaud 下约 216 KB/秒 ≈ 0.82 个高水位（256 KiB），115200 下约 25 KB/秒。也就是说「窗口 × 速率」确实小于队列能吸收的量。
- **但文档里一个字都没有**：

  ```
  grep -i "fsync" README.md docs/*.md            -> 0 命中
  grep -i "fsync|logRetention|DSH_SERIAL_LOG|lines.ndjson" client-src -> 0 命中
  ```
  全仓库提到 fsync / 保留期 / 这两条配置项的地方**只有**开发者自己的自测记录和代码注释。README 的设置表（`maxLines`/`maxBytes`）没有这两项，也没有「崩溃最多丢最近 1 秒」这句话。**这是验收点 2 明确要求的（「必须在 README/设置里明确写出来」），本条不合格。**
- 另外 `resolveLogFsyncIntervalMs`（`host/log-archive.js:140-145`）对非法值（`0`、`-1`、`abc`）**静默回退 1000**，不报错也不告警；`SessionLogWriter` 构造参数同理（`host/log-archive.js:288-290`）。`0` 很容易被运维理解成「关掉 fsync」，实际是「1 秒」。建议：非法值打一条告警日志，或在 README 里写明「0 无效、会被当成默认值」。

### 2.3 队列高水位与读取闸门 —— 链路成立，但「一行不丢」有物理边界，且队列本身无上限

- 链路真实存在且被用例守住：`host/log-archive.js:380-387` 越过 256 KiB 时调 `onBackpressure(true)` → `host/serial-service.js:184-187` 转成 `session.holdReading('log-persist')` → `host/serial-session.js:466` → `host/read-backpressure.js:133` 真的按串口读；排空到 64 KiB 以下再放开。用例 `test/log-persist.test.mjs:320-325` 断言 `holds === ['log-persist']`、flush 后 `holdCount===0`，我复跑通过。**这条链确实不是「丢行」，是「按住读取」。**
- 但要提醒两点，用例覆盖不到：
  1. **假 transport 暂停不住**：用例里的 `FakeTransport.pauseReading()` 只置一个布尔量，泵入照旧继续，所以那一刻队列字节数远超 256 KiB（自测记录里是 6.7 MB，26 倍）。用例证明的是「队列会攒、闸门会按」，**没有证明「按住之后真的不再进数据」**。真实串口这条链要成立，依赖 `host/read-backpressure.js:31` 的 `PAUSED_READ_CAPACITY_BYTES = 68 KiB`。
  2. **高水位 256 KiB 比暂停可吸收容量 68 KiB 大 3.8 倍**：按 `safeReadPauseMs()` 算，1 Mbaud 最多只能按 **0.68 s**、921600 是 **0.74 s**、115200 是 **5.9 s**。而 1 Mbaud 下攒满 256 KiB 大约要 1.2 s（按 §2.6 的文件字节率）。也就是说：**磁盘卡顿超过约 1.9 s，1 Mbaud 下就会在驱动侧开始丢字节**（好在 `read-backpressure.js:246-269` 会发 `overflow` 告警，不是静默）。结论：高码率下「一行不丢」只在「磁盘卡顿 < ≈1.9 s」时成立，应写进 README，或把高水位降到 68 KiB 以内再配合别的兜底。
- **队列没有上限**（`host/log-archive.js:363-390` 只 push、不拒绝、不封顶）：`appendLines()` 永远返回 `accepted`。我用「写永不返回」的假盘灌 20 MB 实测（`probe-c.mjs`）：`queued_bytes = 20 185 962`、`rejected_lines = 0`、RSS 增长 25.8 MB，**没有任何闸门**。也就是说磁盘卡死时内存随串口字节线性增长，最终是 OOM 而不是「丢行」。（顺带：`stats().queuedBytes` 在批次被取走后立刻清 0，在途字节不算，所以这个数字会低估真实占用。）

### 2.4 崩溃安全 —— 机制成立，但「怎么区分半行」的答案不是 fsync，是「最后一个换行」

- **它不区分「未 fsync 的半行」和「已 fsync 但没写完整行」**，两者在文件里长得一样，所以恢复策略是：**只保留到最后一个 `0x0A`，其后一律 `truncate`**（`host/log-archive.js:220-232` 的 `lastCompleteOffset`、`474-482` 的 `#repairTail`）。这是对的，因为写入是「整行一次 `write()` + 部分写必须写满」（`host/log-archive.js:504-515`），被杀只可能截在某个字节上。**用例里「重开后自动截回 94 B」不是靠 fsync 账本，而是靠这条换行截断**；`closedAt:null` 只决定「接着用哪个目录」。
- 我自己构造了一次「fsync 之后、写下一行写到一半」，并且**故意把切点落在 3 字节 UTF-8 字符中间**（`probe-a.mjs` p1）：

  ```
  durable_bytes = 100        # 已 fsync 的两行
  bytes_before_repair = 141  # 追加了一条 41 B 的半行，尾字节被砍在多字节字符里
  tail_is_valid_utf8_before_repair = false
  bytes_after_repair = 100   # 重新打开后被截回完整行边界
  repaired_back_to_durable = true
  after_is_valid_utf8 = true
  read_ends_with_newline = true / read_contains_half = false / read_records_parse = true
  ```
  → **不会留下半个 UTF-8 坏字符**：截断和读都只走换行边界，而 `JSON.stringify` 已把行内换行转义成 `\n` 两字符，所以文件里的 `0x0A` 只会是记录分隔符。这条我认可。
- **例外（自测没覆盖的形态）**：如果一次写入**前半截没落盘、后半截落了**（不是前缀截断，而是中间有洞），文件里会出现「有换行、内容带 NUL、JSON 非法」的**完整行**，`lastCompleteOffset` 只会看换行、`read()` 原样返回它（`probe-a.mjs` p2）：

  ```
  bytes_after_repair = 91, lines_in_file = 2, json_parse_failures = 1
  read_returns_the_corrupt_line = true, read_bytes_contain_nul = true
  ```
  → 「读接口不含半行」成立，「读接口返回的每一行都是合法 ndjson」**不成立**。前端查看器必须逐行 try/catch 跳过坏行，否则一条坏行会让整页解析崩。建议在 `read()` 里把解析失败的行计数并在响应里给出来（格式冻结，不要改字段含义，只加一个计数）。
- 另外：`#repairTail` 只认**精确目录名**（`host/log-archive.js:989` 只对 `exact` 查 `#unfinishedSessionMeta`）。崩溃发生在 `~2`（第二次重启之后的常态）时，见 §3 P1-4。

### 2.5 保留期安全 —— `realpath` 防护覆盖到了，但「活动会话保护」是**进程内名单**，跨进程会删掉正在写的会话（阻断）

- `realpathSync.native` 的覆盖面（我实跑确认逻辑，并复现 M10 变异红）：项目目录 `realpath` 必须严格位于 `realpath(logs)` 之下（`host/log-archive.js:814-821`），每个候选子目录再算一次真实路径与 `join(parentReal, name)` 比对（`1073-1077`），`lstat` 的链接位不可靠这点也处理对了；`..`/分隔符在进文件系统之前就被 `isSafeLogSegment` 拒（`183-185`）。**这一块写得好。** 残留风险只有 TOCTOU（校验与 `rm` 之间被换 junction），见 §3 P2-8。
- **活动会话保护的判据 = 两个进程内集合的并集**：
  - 归档自己的写入器表（`host/log-archive.js:809-810`，Windows 上无跨进程语义）；
  - 服务给的 `listOpenSessionIds()`（`host/serial-service.js:160`），来自本进程的 `#registry`。
  
  另一个进程完全不知道这些。而「年龄」判据用的是**目录 mtime**（`host/log-archive.js:861`），我实测**会话进行中目录 mtime 不会变**（`probe-a.mjs` p6：灌 500 行前后 `mtimeMs` 完全相同，只有 `lines.ndjson` 自己的 mtime 在走，因为追加写不改变父目录 mtime）。
  → **第二个窗口里、开了超过 `days+1` 天的会话，在两个集合里都不存在，也看不出「最近有写入」，会被当成历史删掉。**
- 我按这个场景真跑了两个进程（`probe-b1.mjs` 持有一条「活着」的会话并把目录 mtime 拨到 10 天前；`probe-b2.mjs` 第二个进程 prune）：

  ```
  进程2: {"scanned":1,"deleted":1,"keptActive":0,"freedBytes":175,"errors":[]}
  进程1（被删之后）: append_result {"accepted":1,"rejected":0}
                    stats {"linesAccepted":2,"linesPersisted":2,"linesLost":0,...,"failed":null}
                    dir_exists false, file_exists false
  ```
  **结果比「被删」更糟**：Windows 上句柄还开着也能把目录删掉（Node 的 `fs.rm` 成功了），而被删的进程**一点异常都没有**——`appendLines` 返回 `accepted:1`、`linesLost:0`、`failed:null`，后续字节写进一个已经没有名字的文件，关句柄后再也找不回来。这是本卡最危险的形态：**没有任何告警的数据丢失**。
- 修法（择一或组合，按成本排序）：
  1. **只清 `meta.closedAt !== null` 的目录**（最省事，也最稳：未收尾的目录本来就要留给「接着用」）；收尾写入 meta 已经做成临时文件 + rename，所以这个标记可靠；
  2. 加一个 `<sessionId>/.lock`（pid + 启动时间 + 心跳 mtime），prune 跳过「心跳新鲜」或「pid 活着」的目录；
  3. 把判据从「目录 mtime」换成 `max(meta.mtime, lines.ndjson.mtime)`，并规定「最近 N 分钟有写入就算活动」——这条只能削弱命中率，不能替代 1/2。
- 另外提醒：`prune` **目前没有任何定时器**（`index.js:54-59` 只构造归档，全仓库没有调用 `prune` 的 `setInterval`），前端要等 item 27 才发。现在这套「保留期」实际上是「一个随时可能被手工触发的 RPC」。

### 2.6 磁盘增长 —— **必须加上限/压缩/更短保留期**，这是本卡最大的可用性风险（阻断）

先纠一处账：自测记录按「1 Mbaud ≈ 100 KB/s 原始字节 → 8.6 GB/天」。**ndjson 有一个固定信封**：`{"t":13 位,"s":"rx","x":"…"}\n` ≈ **37 B/行**（`host/log-archive.js:148-152`，`x` 只做 JSON 转义、不做长度截断）。所以磁盘增长率是「原始字节 × 放大率」：

| 场景（单会话、连续灌） | 行长 | 行/秒 | 记录/行 | 磁盘/秒 | **磁盘/天** | **3 天** | 实际最坏（§2.5 的 days+1 天） |
|---|---|---|---|---|---|---|---|
| 115200 | 32 B | 360 | 69 B | 24.8 KB | **2.15 GB** | 6.4 GB | 8.6 GB |
| 921600 | 32 B | 2880 | 69 B | 199 KB | **17.2 GB** | 51.5 GB | 68.7 GB |
| **1 Mbaud** | 32 B | 3125 | 69 B | 216 KB | **18.6 GB** | **55.9 GB** | 74.5 GB |

- 也就是说：**1 Mbaud 下单会话 3 天 ≈ 56 GB，比自测记录的 26 GB 还要多一倍**；两个会话同时跑就是 112 GB。短行的放大率是 2.2 倍，行越短越糟。
- 而保留期判据是 `floor(age/1天) > days`（`host/log-archive.js:859-862`），`days=3` 实际上**要满 4 天才删**（我实测：3 天 23 小时 59 分仍在、正好 4 天被删），所以「保留 3 天」的真实上限是「接近 4 天」。文档和容量预算都要按 4 天算。
- 结合 §3 P0-1（`~n` 目录永远删不掉）和「没有定时器」，现在的实际形态是：**重启一次之后，磁盘只增不减**。
- **结论：必须做（不是建议）**，至少两条：
  1. **每项目/全局容量上限**：例如每项目 2 GiB，超了按「最旧的**已收尾**会话」整目录淘汰（会话粒度，不能切半行）；配套一个「剩余磁盘 < 1 GiB 就停写并上报」的闸门（现在的 ENOSPC 路径只是诚实上报，不能预防）。
  2. **压缩**：串口文本高度重复，gzip 通常 8–20 倍。收尾时把 `lines.ndjson` 压成 `lines.ndjson.gz` 并更新 meta（前端读接口按扩展名解压）；或按大小滚动 + 压旧段。
  3. 顺带把默认保留期从 3 天改成 1 天并做成**设置里可见可改**（现在只有环境变量），再补一个定时清理（例如每小时/启动后一次）。

### 2.7 两条 RPC

- **分页读「偏移拼接后逐字节相等」是严密的**：`host/log-archive.js:895-939` 每次只返回 `[offset, min(offset+maxBytes, 最后一个换行))` 的字节、base64 编码、`eof` 精确判定；我用 **1 / 3 / 7 / 1024 / 65536** 五种页长（比原用例的 1024 更极端，1 字节页会把多字节字符切碎）各拼一遍（`probe-a.mjs` p3）：

  ```
  page_1/page_3/page_7/page_1024/page_65536 -> 全部 true（与文件逐字节相等）
  ```
- 错误码走既有 `operation-result`：`failure()` 产出 `{ok:false, error:{code,message}}`（`host/operation-result.js:76-81`），码值都在既有 `session/` 词表内（`validation-failed` / `log-not-found` / `log-archive-unavailable` / `prune-failed` / `prune-refused`），我复核认可。
- 但有两处要修：
  1. **`details` 在 RPC 层被丢掉**：`archive.read()` 抛的 `SerialLogArchiveError` 带 `details:{offsetBytes,sizeBytes}`（`host/log-archive.js:917-923`），而 `host/rpc.js:1144` 是 `failure(code, errorMessage(error))`，**没传 details**。实测（`probe-c.mjs` c4）：响应里 `has_details: false`，只有直连归档层才看得到。自测记录 §9 写「`details` 带 `offsetBytes/sizeBytes`」，**与实际不符**。
  2. **`projectKey` 的来源不是只有 Host 侧的 Session 推导**：`host/rpc.js:786-795` 只在能解析出 `dshSessionId` 时才覆盖 `payload.projectKey`；否则 payload 的 key 原样生效，缺省则落到 `io-workbench-default`（`host/project-scope.js:52-63`）。实测（`probe-c.mjs` c3）三次调用落到三个不同项目：`io-workbench-default` / `someone-elses-project` / `derived-project`。→ **`logs/prune` 能清别人项目的日志、`logs/read` 能读别人项目的日志**（自测记录的「前端说了不算」只在 Session 可解析时成立）。建议：两个端点都要求「解析出的 key 才是唯一依据」，或者对 payload 里与派生值不一致的 key 直接 `session/validation-failed`。
- `prune` 汇总字段齐全（`scanned/deleted/keptActive/freedBytes/errors/days/dryRun`，`test/log-persist.test.mjs:746-749` 断言键集），`errors[]` 是**可达**的：我自己的三组实验里就产出了 `logs/unsafe-path`（10 条）和 `logs/delete-failed` 之外的多种错误（§3 P0-1）。但注意 `dryRun:true` 时 `deleted` 记的是「将要删」（`host/log-archive.js:864-867`），字段名会让人以为真删了。

### 2.8 变异（15 组 + 我补的 2 组）

做法：逐条改源码 → 只跑 `node --test --test-isolation=none test/log-persist.test.mjs` → 立刻写回原字节 → 核 `sha256`。**`all_restored: true`**（四个文件的 sha256 与评审前完全一致）。

| 变异 | 去掉什么 | 我实测 | 自测记录 | 备注 |
|---|---|---|---|---|
| BASELINE | 未变异 | 12 pass / 0 fail | — | — |
| M1 | 落盘依赖订阅者 | ✅ 红 | ✅ | |
| M2 | 去掉高水位按读取 | ✅ 红 | ✅ | |
| M3 | 去掉打开时半行修复 | ✅ 红 | ✅ | |
| **M4** | 关闭不等队列写完 | **⬜ 仍绿** | ✅ 红 | **不可复现**：`#syncNow()` 内部又 `await this.#waitForDrain()` 一次（`host/log-archive.js:580-584`），单去掉 `close()` 里那句等于没去掉。要两处都去掉才红 |
| M5 | 关闭不 fsync | ✅ 红 | ✅ | |
| M6 | 只去掉写入器 `onFailure` | ⬜ 仍绿 | ⬜ 仍绿 | 原因确认：会话侧 `rejected > 0` 那条上报兜住了（`host/serial-session.js:1219-1221`） |
| M7 | 去掉活动会话保护 | ✅ 红 | ✅ | |
| M8 | 去掉 `days<=0` 不删 | ✅ 红 | ✅ | |
| M9 | 去掉 `dryRun` 只报不删 | ✅ 红（连 prune RPC 一起红） | ✅ | |
| M10 | 去掉真实路径/链接防护 | ✅ 红（连「外面文件完好」一起红） | ✅ | |
| M11 | 去掉 offset 越界校验 | ✅ 红 | ✅ | |
| M12 | prune 不按调用方项目 | ✅ 红（1 条） | ✅ 红（4 条） | 变异口径不同，结论一致 |
| M13 | 关闭会话不收尾写入器 | ✅ 红 | ✅ | |
| M14 | `x` 不带换行 | ✅ 红（4 条） | ✅ | |
| M15 | 两条上报路径都去掉 | ✅ 红 | ✅ | |
| **N1（我补）** | 先回 ack 再写盘（写完之前就把行算成已落盘） | ✅ **红**（`落盘失败不静默` 的 `linesLost > 0` 断言顶住） | 未做 | 这条守门存在 |
| **N2a（我补）** | `DEFAULT_FSYNC_INTERVAL_MS = 0` | ⬜ **仍绿** | 未做 | **没有用例守门** |
| **N2b（我补）** | `DEFAULT_FSYNC_INTERVAL_MS = 1000000000` | ⬜ **仍绿** | 未做 | **没有用例守门**；唯一守 fsync 的那条用的是显式 60000/20/50，绕过了默认值 |

**结论**：不是「14 必红」，我实测 **13 红 / 2 绿**（M4、M6）。M6 的解释与自测记录一致（双路径）；M4 是自测记录的**证据与代码不符**，需要更正或补一条真正能测出「关闭前必须排空」的用例。N2 说明 **fsync 间隔这个「崩溃安全边界」本身没有任何回归闸门**——结合 §2.2（文档没写），这条边界目前只有注释在守。

### 2.9 全量

| 树 | 命令 | tests | pass | fail | 失败项 |
|---|---|---|---|---|---|
| 本卡（未提交工作树） | `npm test` | **861** | 858 | **3** | `architecture: the documented L0 list…`、`locale metadata…`、`docs/DETAIL.md…` |
| 基线 `70933b5`（`git archive --format=zip` 解出的干净树，`node_modules` 用 junction） | `npm test` | **849** | 843 | **6** | 同上 3 条 + `.gitattributes 对产物与源码文本真实生效`、`每个被跟踪文本文件都被钉住`、`被跟踪的文本文件在仓库里存的就是 LF` |

- 多出来的 3 条是**我这份基线副本没有 `.git`** 造成的环境伪影（这三条在真实工作树里是绿的，本卡 861 那条运行就没红），不是代码差异。按「同名的 3 条文档失败」对比，**与自测记录的 849/3 结论一致**，861 = 849 + 12 也对得上。
- `node scripts/build-client.mjs` → `client.js generated regions already up to date`，`git status --short client.js client-src` 为空：**客户端零 diff，确认。**

---

## 3. 问题清单

> 行号以 UTF-8 原文为准（`read`/`Select-String` 一致；PowerShell `Get-Content` 在含 U+2028 等字符时会数错，不要用它核行号）。每条都给了「怎么自己复核」。

### P0 阻断（3 条）

#### P0-1　`~n` 目录名规则自相矛盾：重启一次之后保留期清理与 `logs/read` 双双失效
- 位置：`host/log-archive.js:68`（`SESSION_SEGMENT` 的字符集 `[A-Za-z0-9._-]` **不含 `~``）、`:183-185`（`isSafeLogSegment`）、`:188-196`（`logSessionBaseName`，第 189 行先 `if (!isSafeLogSegment(name)) return null`）；受害者：`prune` 的 `base = logSessionBaseName(name)`（`:835-839`）、`#findSessionDirectory` 的候选过滤（`:968-973`）；造出这些目录的是 `#allocateSessionDirectory`（`:991-994`）。
- 现象：`logSessionBaseName('serial-log-1~2')` **恒为 `null`**（因为整名含 `~` 就先被第一行毙掉）。于是：
  - `prune` 把**自己创建的** `~2`、`~3`… 当成「不是本模块创建的目录」，每次清扫都记一条 `logs/unsafe-path` 并**跳过不删**；
  - `read` 的候选永远为空，这些目录**永远读不到**。
- 实测（`probe-e.mjs`）：

  ```
  isSafeLogSegment('serial-log-1~2') = false
  logSessionBaseName('serial-log-1~2') = null      // 注意：连 ~2 都是 null
  prune(3 天前, days=3) = {"scanned":3,"deleted":1, errors:[~2 unsafe-path, ~3 unsafe-path]}
  remaining_dirs = ["serial-log-1~2","serial-log-1~3"]
  read 之后再取 -> { code: 'session/log-not-found' }（盘上还躺着 2 个目录）
  ```
- 严重性：会话 id 每次启动都从 `serial-log-1` 重新数（这是模块自己写在头部的断言），所以**第一次重启之后创建的每一个会话目录都是 `~n`**。也就是说：**保留期功能从第二次启动起就完全不生效，磁盘只增不减**；`logs/read` 也只能读到第一次启动那一个会话。这是把 §2.6 的 56 GB 从「有上限」变成「无上限」的那根引线。
- 还有第二个 bug 在同一个函数：`:194` 的 `^[2-9][0-9]{0,8}$` 把 `~10` 及以上判成非法（`~10` 的 `1` 不在 `[2-9]` 里），所以第 11 次重启的那个目录**即使修好 `~` 的字符集也照样漏**。（`probe-d.mjs` 里 11 次重启产生了 `~2`…`~11`，`~10`/`~11` 两个在修好第一个 bug 后仍会漏。）
- 修法：把「完整目录名」的判定和「会话 id + 可选后缀」的判定分开——`logSessionBaseName` 应该用 `^(<合法 sessionId>)(?:~([2-9][0-9]*))?$` 自己匹配，不要先拿整名过 `isSafeLogSegment`；`~n` 的 n 用 `[0-9]+` 且与 `#allocateSessionDirectory` 的上界 999 对齐。**并且补一条用例**：11 次同名 open → 11 个目录 → prune 全部可删、read 能定位到最新那个。

#### P0-2　跨进程活动会话会被 prune 删掉，且写入方静默「成功」
- 位置：`host/log-archive.js:793-883`（`prune`：`active` 集合在 `:809-810` 由**本进程**写入器表 + 调用方传入的 `activeSessionIds` 组成；年龄判据在 `:861` 用**目录 mtime**）；`host/serial-service.js:160`（`listOpenSessionIds()` 只读本进程 `#registry`）；目录 mtime 只在建目录/写 meta 时变（`host/log-archive.js:352/423/595-614`）。
- 实测（`probe-b1.mjs` + `probe-b2.mjs`，两个真实进程）：
  - 进程 1：持有 `serial-log-1` 的写入器、句柄开着、目录 mtime 拨到 10 天前；
  - 进程 2：`prune({days:3, activeSessionIds:[]})` → `{"scanned":1,"deleted":1,"keptActive":0,"freedBytes":175,"errors":[]}`，**目录被删**；
  - 进程 1 继续写 → `append_result {"accepted":1,"rejected":0}`、`stats.failed = null`、`linesLost = 0`、`dir_exists = false`。**数据进了已删除的文件，一句告警都没有。**
- 为什么「活动会话保护」挡不住：判据是进程内名单；第二个窗口（第二个 Orca 进程）不在里面，而「最近有没有写」这件事在目录 mtime 上根本看不出来（`probe-a.mjs` p6 实测：灌 500 行，目录 mtime 一动不动）。
- 修法见 §2.5（首选「只清 `closedAt !== null` 的目录」，再叠一个心跳/锁文件）。**并补一条跨进程用例**（两个子进程即可，参考 `probe-b*.mjs`）。

#### P0-3　磁盘增长没有任何上限/压缩/定时清理（1 Mbaud 单会话 ≈ 18.6 GB/天、3 天 ≈ 56 GB）
- 位置：`host/log-archive.js:35`（默认 3 天）、`:793-883`（唯一的清理入口是 RPC）、`index.js:54-59`（只构造归档，**没有调度**）、`:869`（整目录 `rm`，无压缩）。
- 数据见 §2.6 的表。要点：① 我核算的 18.6 GB/天比自测记录的 8.6 GB/天高 2.2 倍，因为漏了 37 B/行的 ndjson 信封；② `days=3` 实际删到 4 天，预算要按 4 天算；③ 加上 P0-1，重启一次之后连这 3 天都没有了。
- 修法见 §2.6（容量上限 + 收尾压缩 + 更短默认保留期 + 定时清理）。**这条不修，功能上线就是把用户磁盘吃满。**

### P1 重要（7 条）

#### P1-1　fsync 1 秒窗口没有写进 README/设置（验收点 2 明确要求）
- 位置：`host/log-archive.js:37-46`（常量与理由只在注释里）、`:140-145`（配置只认环境变量）；README 与 `client-src` 里 `fsync`/`logRetention` 命中数 **0**。
- 影响：用户看到的是「日志会落盘」，不知道「断电最多丢最近 1 秒」；也没地方改这个值。
- 修法：README 增加「串口日志落盘」一节（路径、格式、保留期、**崩溃最多丢最近 1 秒（1 Mbaud ≈ 216 KB）**、可丢窗口的配置项、以及「`0` 会被当成默认值」）；设置面板把 `logRetentionDays` / `fsyncIntervalMs` 暴露出来（或至少在 README 的配置表里与 `maxLines` 并列）。

#### P1-2　开窗期到达的行不落盘，也不计入 `droppedLines`
- 位置：`host/serial-service.js:543`（`await session.open()`）→ `:547`（才 `#attachLogPersister`）；`host/serial-session.js:1204-1206`（`#linePersister === null` 时直接 return，**不记账**）。
- 实测（`probe-g.mjs`：注入 60 ms 慢盘，端口打开后 10 ms 灌两行「BOOT: …」）：
  ```
  file_lines = ["…after-attach…"]
  boot_lines_in_file = false
  ring_buffer_has_boot_lines = true
  dropped_lines_reported = 0
  ```
- 严重性：这正好是「设备开机日志」——本卡最想留住的那几十行，而且**静默**（`droppedLines` 说 0）。慢盘/杀毒扫描会让窗口从毫秒变成几百毫秒。
- 修法：先 `setLinePersister`（或先建一个「待附着缓冲」）再 `session.open()`；或让 `setLinePersister` 挂上时把 `#pendingPersist` 补写一次。补一条「open 过程中来的行也必须在文件里」的用例。

#### P1-3　`logs/read` 在同名会话有多次运行时，静默返回**最早**那一次
- 位置：`host/log-archive.js:953-981`，`:957-960` 先试精确目录并直接返回。
- 实测（`probe-d.mjs`：11 次重启后 `read('serial-log-1')`）→ 返回 `run-1`（第一次的日志），而最新一次写的是 `~11`。用户点开「刚才那次的日志」，看到的是几周前的内容，**没有任何提示**。
- 修法：优先返回「最新的那个目录」（按 `meta.createdAt` 或后缀数字最大），或让 read 接受 `createdAt`/目录名；修好 P0-1 后 `~n` 至少能被枚举出来。

#### P1-4　崩溃恢复只认精确目录名：崩溃发生在 `~n` 时半行永远不修、目录永远「未收尾」
- 位置：`host/log-archive.js:984-996`（`#allocateSessionDirectory` 只对 `exact` 调 `#unfinishedSessionMeta`，`~n` 只做 `#directoryExists` 判断）。
- 实测（`probe-f.mjs`：run1 正常收尾 → run2 分配到 `~2` → 在 `~2` 里造半行并把 `closedAt` 改回 null → run3）：
  ```
  run3_dir = "serial-log-1~3"            // 没有接着用 ~2
  run3_reused_crashed_dir = false
  ~2 目录：bytes 90 → 90（半行没被截）、still_has_half_line = true、closedAt = null
  read -> 仍是 run-1 的内容
  ```
  → `~2` 永远带着半行、永远显示「未收尾」，而它既不会被修（没被打开）、也不会被清（P0-1），是永久垃圾。
- 修法：`~n` 也纳入 unfinished 判定（按 `logSessionBaseName` 归一到 base 后比对 `meta.sessionId`），修好 P0-1 后顺手即可。

#### P1-5　磁盘卡死时 `close()`/`flush()` 无超时；写队列内存无上限
- 位置：`host/log-archive.js:400-426`（`close()` → `#waitForDrain()` 无超时）、`:393-397`（`flush()` 同）、`:363-390`（`appendLines` 只 push、不拒绝）。
- 实测：`probe-c.mjs` c1 —— `write()` 永不返回时，`closeSession()` 1.5 s 未返回、`flush()` 0.5 s 未返回（代码里没有任何 `Promise.race`/`timeout`）；c2 —— 灌 20 MB 全部 `accepted`、`rejected=0`、队列 19.25 MB。
- 影响：网络盘/坏道/杀毒卡住时，用户点「断开」会**一直转圈**（`host/serial-service.js:935` 的 `await session.close()` 之后就是等这个）；同时内存线性增长到 OOM。
- 修法：`close()` 加一个上限（例如 5 s，超时就把队列丢掉 + `onFailure({code:'logs/close-timeout'})` 并记 `lostLines`）；`appendLines` 加硬上限（例如 16 MiB）并如实 `rejected`，让会话把它记进 `droppedLines`。

#### P1-6　`logs/prune` / `logs/read` 的 `projectKey` 可来自 payload（可清/可读别人项目的日志）
- 位置：`host/rpc.js:786-795`（只有能解析出 `dshSessionId` 时才覆盖）+ `:1100` / `:1129`（`resolveProjectKey(payload?.projectKey)`，缺省落 `io-workbench-default`）。
- 实测（`probe-c.mjs` c3）：三个 payload 实际落到 `io-workbench-default`、`someone-elses-project`、`derived-project`。
- 影响：清/读别人项目的日志（破坏性操作），且「不传 key 就落到默认项目」会在客户端漏传参数时**静默清理默认项目的全部历史**。
- 修法：两个端点都只认派生值；payload 里的 key 与派生值不一致 → `session/validation-failed`；没有 `dshSessionId` 也没有派生值 → 拒绝（不要回落到默认项目）。

#### P1-7　撕裂写会留下「有换行但 JSON 非法」的行，`read` 原样返回
- 位置：`host/log-archive.js:220-232` + `:474-482`（只看换行）、`:895-939`（读侧不校验记录合法性）。
- 实测（`probe-a.mjs` p2）：`json_parse_failures=1`、`read_returns_the_corrupt_line=true`、`read_bytes_contain_nul=true`。
- 影响：前端逐行 `JSON.parse` 会抛，一条坏行可能让整页打不开（「读不到半行」这句是对的，但「读到的都是合法记录」不成立）。
- 修法：格式冻结不要动，在 `read()` 里对每行做一次 `JSON.parse` 试探，把坏行计数放进响应（新增字段即可），并让查看器跳过坏行。

### P2 一般（9 条）

1. **变异证据与代码不符**：M4（关掉 `close()` 里的 `#waitForDrain()`）**仍全绿**，因为 `#syncNow()` 内部又等了一次（`host/log-archive.js:580-584`）。自测记录写「M4 红」不可复现，请更正或补一条能测出「关闭前必须排空」的用例（例如让 `#syncNow` 的等待也失效时才该红）。
2. **fsync 间隔没有守门用例**：`DEFAULT_FSYNC_INTERVAL_MS` 改成 `0` 或 `1e9` 全绿（N2a/N2b）。唯一提到 fsync 的用例用的是显式间隔（`test/log-persist.test.mjs:417` 的 60000、`:358` 的 20、`:779` 的 25）。建议加一条「默认值必须落在 200–5000 ms」的契约断言。
3. **`details` 在 RPC 层被丢**：`host/rpc.js:1144` 没把 `error.details` 传进 `failure()`，与自测记录 §9 的说法不符（`probe-c.mjs` c4）。
4. **命名会误导**：`stats().bytesWritten` 实际是「入队字节」（`host/log-archive.js:379`）；`queuedBytes` 在批次取走后清 0、不含在途（`:496-498`）；`persistedLines` 见 §2.1；`dryRun` 时 `deleted` 是「将要删」（`:864-867`）。
5. **高水位 256 KiB > 暂停容量 68 KiB**：`host/log-archive.js:55` vs `host/read-backpressure.js:31`，1 Mbaud 下只容得下 ≈1.9 s 的磁盘卡顿（有 `overflow` 告警，非静默）。建议按码率动态定高水位，或至少写进 README。
6. **`~10` 及以上的后缀**：`host/log-archive.js:194` 的 `^[2-9][0-9]{0,8}$`。见 P0-1。
7. **TOCTOU**：`#isVerifiedChild()`（`:1073-1077`）与 `#fs.rm()`（`:869`）之间，目录可被换成 junction。同用户下的本地攻击，风险低；要彻底，可在 `rm` 前再核一次 realpath，或删完再核父目录。
8. **崩溃丢的行不计入任何计数**：`droppedLines`（`host/serial-session.js:1192-1194`）只覆盖四类运行时丢弃。文档要写清「崩溃窗口内的行既不在文件里、也不在计数里」。
9. **`#writers` 只按 `sessionId` 建键**（`host/log-archive.js:760`）：同进程内两个同名会话会互相覆盖（`onClosed` 的守卫只保证不误删，被覆盖的那个写入器会**泄漏句柄且不再受 prune 保护**）。目前 `#uniqueSessionId()`（`host/serial-service.js:449`）保证了进程内 id 唯一，所以不可达；但这是个不该靠调用方维持的隐式约定，建议改成 `sessionId + 目录` 建键或断言拒绝重复。

---

## 4. 复现方式（全部在临时目录，安全）

```powershell
# 1) 新用例（12 条）
cd C:/Users/Administrator/orca/workspaces/dsh-io-workbench/log-persist
node --test --test-isolation=none test/log-persist.test.mjs      # 12 pass

# 2) 全量 + 基线对比（基线用 zip 解出干净树，node_modules 用 junction 挂过去）
npm test                                                          # 861 / 858 pass / 3 fail
git archive --format=zip -o $env:TEMP\base.zip 70933b5            # 解压后 npm test → 849 / 843 / 6
                                                                  # （多出的 3 条是副本没有 .git 的伪影）

# 3) 客户端
node scripts/build-client.mjs                                     # already up to date；git status 空

# 4) 我的实验脚本（都在 %TEMP% 的临时目录里跑，读了就删；不碰真实 logs/）
#    fsync-bench.mjs  probe-a.mjs  probe-b1.mjs+b2.mjs  probe-c.mjs
#    probe-d.mjs  probe-e.mjs  probe-f.mjs  probe-g.mjs  mutations.mjs
```

变异实验的完整结果（含每条 `sha256` 与还原校验）在 `mutations.mjs` 的 JSON 输出里，关键三行：

```
"all_restored": true,
M4  {"status":0,"red":[]}                  // 仍绿（与自测记录不符）
N2b {"status":0,"red":[]}                  // fsync 间隔极大，无用例守门
```

---

## 5. 优先修复顺序（建议）

1. **P0-1**（`~n` 名字规则）—— 一行正则 + 一条用例，收益最大：保留期和 read 一起活过来。
2. **P0-2**（跨进程活动会话）—— 「只清 `closedAt !== null`」即可挡住最恶劣的静默丢数据。
3. **P0-3**（容量上限/压缩/定时清理）—— 需要设计，但不做不能上线。
4. **P1-1**（README 写清 1 秒窗口）+ **P1-2**（开窗期落盘）—— 文档与「开机日志」都在这两条上。
5. P1-3/P1-4/P1-5/P1-6/P1-7，然后 P2。
6. 修完请把 §4 的 12 条 + 新增的（`~n` 保留期、跨进程、开窗期、默认 fsync 契约）一起复跑，并更新自测记录里 M4 的证据。
