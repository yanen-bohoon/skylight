# U-新一代技术 阶段 2B：F6 持久化水位 独立红线评审报告

- **评审对象**：`arch-tech-stage2b` @ `1c438d0fe84fa8b5f82203fde1633bb750d7c7fc`（基点 `main` @ `84fb9be581d8013a4bda78dadaab36ce1fa62b84`），diff 5 文件 `+1025/−31`：
  - 改 `host/log-archive.js`（+255/−31）、`host/serial-session.js`（+19/−0）、`README.md`（+6/−6）；
  - 新增 `test/log-durability.test.mjs`（535 行，9 条）、`deliverables/U-新一代技术-阶段2B-F6-自测记录.md`（241 行）。
- **评审分支**：`review-arch-tech-stage2b`（从 `main` `84fb9be` 检出，仅新增本报告）。`git merge-base main review-arch-tech-stage2b` = `84fb9be581d8013a4bda78dadaab36ce1fa62b84`。
- **评审日期**：2026-12-17。**只审不改**：被审工作区 `trout` 全程未改（HEAD 仍为 `1c438d0`，`git status --porcelain` 为空）；所有变异在 `/tmp/f6-mutation`（`1c438d0` 的临时 worktree，node_modules 软链）注入，逐组按 SHA256 还原；独立探针只放在 `/tmp/f6-review/`。
- **评审方式**：逐 hunk 读 diff 与完整上下文；9 条新测定向复跑；独立慢盘/在途/批次/失败探针；16 组独立变异（含任务指定的 5 类必测变异）；独立全量 `npm test`；编码/架构/既有落盘用例复跑；契约/边界/远端复查。

## 结论

**🔴 不通过（2 项阻断）。**

F6 的主干成立：`configuredFsyncInterval` / `lastDurableAt` / `durabilityLag` 都是实测语义（不是配置推导），慢盘积压下 lag 会真实增长、恢复后回落；`accepted / persisted / durable` 三层计数与旧字段未被破坏；256 KiB 分批与「批次边界消费到点 sync」的实现存在且能在持续积压下把 sync 从无限后推中救出来；关闭顺序仍是「排空 → fsync → 关句柄」；对外动作/MCP/CLI/UI/错误码/数据格式未变；独立全量 `1817/1800/7/10`、7 红名单不变、delta `+9` 复算相符。

但有两处不能放行：

1. **`inFlightBytes` 在批次正在写入时漏计整批字节**（语义与 `stats()` 注释、README、自测记录的定义直接冲突；F6 要暴露的正是慢盘/在途场景，且没有任何用例会红）。
2. **批次预算用例不钉住批次预算**：任务指定的「批次无预算」变异（`#takeBatch` 一次取空队列）下 9/9 全绿；该用例只断言常量值与最终计数，不观察任何一次 write 的大小/次数，无法证明 F6 的批边界 sync 机制。

**对「水位 / 同步 / 关闭哪条写错，哪条用例会红？」的直接回答（独立变异实测）：**

| 若写错 | 会红的用例（实测） |
|---|---|
| `durabilityLag` 恒为 0 | 4 红：水位字段、非配置、慢盘增长、fsync 失败 |
| `durabilityLag` 只报配置周期 | 7 红：字段、非配置、增长、关闭顺序、磁盘满、会话接口、批次预算 |
| sync 进 write 中途（不等批次边界） | 2 红：慢盘增长、持续积压安全串行点（`syncsDuringWrite>0`） |
| 批次边界不消费到点的 sync（等队列空，旧行为） | 1 红：持续积压安全串行点（`syncs<2`） |
| 写循环内不安排定时器（持续积压时饿死 sync） | 1 红：持续积压安全串行点 |
| `close()` 不排空 | 1 红：关闭排空与 sync 顺序（事件序 + 三层计数） |
| durable 计数 +1（三层不一致） | 6 红：字段、增长、安全点、关闭顺序、会话接口、批次预算 |
| `lastDurableAt` 不记 / 在 sync 前就更新 | 3 红 / 1 红：前者字段、关闭顺序、会话接口；后者 fsync 失败 |
| 时间线 sync 后不消费 | 1 红：水位字段（flush 后再接纳，lag 从旧接纳点算） |
| write 失败不标记 | 1 红：磁盘满（`failed` 为空） |
| `inFlightBytes` 漏「已写未 sync」字节 | 2 红：水位字段、fsync 失败 |
| **`inFlightBytes` 漏「正在写的那一批」字节** | **0 红（阻断 1，独立探针复现）** |
| **批次无预算（一次取空队列）** | **0 红（阻断 2，任务指定必红项未达成）** |
| 空闲定时器不再直接 sync | 0 红（非阻断覆盖缺口，本轮新增发现） |
| sync 后从时间线尾部扣行 | 0 红（非阻断覆盖缺口，本轮新增发现） |
| `close()` 在排空前多做一次 sync（保留排空后的 sync） | 0 红，但语义无害（最终顺序仍正确） |

## 一、阻断（可复现）

### 阻断 1：`inFlightBytes` 在写批次在途时漏计整批字节（新字段语义错误）

`stats()` 的定义是「还没确认 durable 的字节 = 写队列里的字节 + 已写进文件但还没 fsync 的字节」（`host/log-archive.js:714-718`，README:445，自测记录:26 同口径）。实际实现 `#inFlightBytes()`（`host/log-archive.js:758-762`）用的是 `#queuedBytes + (#bytesWritten - #bytesDurable)`；而 `#takeBatch()`（`:1065-1089`）在把一批行交给写循环时已经从 `#queuedBytes` 里扣掉了这批字节，`#bytesWritten` 又要等整批 `write()` 全部返回后才增加（`:1108-1122`）。于是**在一批行正在写入（慢盘上可达任意长）的整个窗口里，这批字节既不在 `queuedBytes`，也不在 `bytesWritten`，`inFlightBytes` 会少报整批（正常 ≤256 KiB）**。

独立探针（真实 `SerialLogArchive` + 真 writer，只把句柄 `write` 延迟 500ms；脚本 `/tmp/f6-review/inflight-probe.mjs`）：

```json
{
  "writesInFlight": 1,
  "accepted": 10,
  "persisted": 0,
  "durable": 0,
  "queuedBytes": 0,
  "bytesQueued": 1460,
  "bytesWritten": 0,
  "inFlightBytes": 0,
  "durabilityLag": 109
}
```

此时 10 行 / 1460 字节已接纳、未持久化、未 durable，按定义 `inFlightBytes` 应为 1460，实际为 0。已有用例只断言「`inFlightBytes >= queuedBytes`」（`test/log-durability.test.mjs:292`）与 flush 后归零；在这个窗口里队列已被取空、两者都是 0，下界恰好成立，因此在当前缺陷代码下 9/9 全绿——不会红。

**影响**：F6 的存在理由就是慢盘/在途场景下的真实水位。诊断或 AI 在这段窗口里会读到「在途 0 字节」，把一整批正在写的数据误判成已确认；源码注释、README、自测记录三处对外口径同时失真。

**建议修复**：记录在途批次字节（例如 `#batchInFlightBytes`：`#takeBatch()` 取批时置为 `bytes`，整批写完/失败时归零），计入 `#inFlightBytes()`；失败路径仍按既有语义只保留「已写未 sync」部分。补一条回归用例：假 fs 延迟 write，在 `writesInFlight===1` 且 `persisted===0` 时断言 `inFlightBytes === bytesQueued - bytesDurable`（健康路径，无丢失）。

### 阻断 2：「批次预算」用例没有钉住批次预算，任务指定变异不红

`test/log-durability.test.mjs:503-535` 名为「批次预算：单批不超过 `MAX_PERSIST_BATCH_BYTES`」，实际只做了两件事：断言常量等于 `256*1024`；灌 1000 行（约 1 MiB）后 flush 并断言三层计数。它没有记录任何一次 `write()` 的大小或次数，也没有断言「1 MiB 积压被切成多批」。

独立变异 M6（保留常量，只把 `#takeBatch()` 的循环改成 `end = this.#queue.length`，即一次取空整个队列）：

```
pass=9 fail=0 → 9/9 全绿（无任何用例红）
```

这直接违反任务卡的「至少：……批次无预算 → 必红/恢复绿」。生产代码本身是正确的（独立探针：1000 行约 1 MiB → 4 次 write，最大 262000 B ≤ 262144 B，`writesOverBudget=0`，脚本 `/tmp/f6-review/batch-probe.mjs`），但用例证明不了它；而「批次预算」正是 F6 让 sync 能在积压中落到边界、不被一次超大写推后的关键，不能只靠常量断言。

**建议修复**：在 `faultInjectingFs` 里记录每次 `write` 的 `length`（`state.writeSizes`），用例断言：约 1 MiB 积压至少 2 次 write（正常为 4 次），且除「单行超预算」外的每次 `length <= MAX_PERSIST_BATCH_BYTES`；可再加一条「sync 发生时队列仍非空」的断言（现有第 4 条已覆盖后者）。这样 M6 会立即变红。

## 二、非阻断

1. **空闲后的周期性 fsync 没有用例（覆盖缺口）。** 定时器在「队列已空、没有在写」时直接 `void this.#syncNow()`（`host/log-archive.js:1219-1232`），这是突发写入结束后、没有 flush/close 时唯一的 fsync 路径。独立变异 M12（删掉这一行）后 9/9 仍全绿——现有用例都在写完/等持久化后立刻 flush 或 close，没有一条等一个周期让空闲定时器自己 sync。建议补：`fsyncIntervalMs=200`，接纳几行 → 等 `linesPersisted===accepted` → 不调用 flush，`waitFor(() => stats().lastDurableAt !== null)` 并断言 `durable===accepted`、`lag===0`。
2. **`#consumeUndurable` 的「从队头扣」没有被钉住（覆盖缺口）。** 独立变异 M16（`shift()` 改 `pop()`）后 9/9 全绿。当前实现是对的，但多批积压下「sync 确认的是最老的已持久化行」这一时间线扣除顺序没有用例；写错时 `durabilityLag` 会把已 durable 的旧批次继续算成未确认（拖大落后），而现有用例只在单批/最终全 durable（提前返回 0）场景断言。建议补一条「两批接纳、只 sync 第一批」的 lag 断言（可用可控 sync/写延迟构造）。
3. **设计报告要求的「无法审计时停止接受新的高影响动作」未实现（本卡只报告）。** `docs/architecture/明窗新一代技术架构设计报告-v1.0.md:191` 写明「磁盘满时保留缺口标记，无法审计时停止接受新的高影响动作」；本卡在 `logs/write-failed` / `logs/fsync-failed` 后只标记失败并拒绝后续日志行，串口读取与其它高影响操作继续（`host/serial-session.js` 的 `notePersistFailure` 注释明确选择「继续读」）。按任务卡「本卡至少记录语义/缺口」，这条应作为已知缺口保留；若后续要做「拒绝新控制/人工安全停止」，需要单独定义哪些动作算高影响、失败标记的清除条件与人工恢复入口。
4. **raw 字节的同步水位未实现。** 设计报告同句要求「原始字节另计同步水位」，本卡范围是文本行持久化；`host/raw-log.js` 未改，raw 的 `persistedBytes` 仍不等于「已 fsync」。自测记录 §7-5 已披露。
5. **本卡新字段仍只在内部状态接口。** `SessionLogWriter.stats()` / `SerialSession.getPersistenceStats()` 未被任何公开动作 / MCP 工具 / CLI / UI 读取（全仓 grep 只有测试与证据脚本），符合本卡「内部状态接口只新增」的约束，但也就意味着终端用户/界面目前看不到这些水位；自测记录 §7-4 已披露，需后续卡以新增字段方式接出。
6. **`durabilityLag` / `lastDurableAt` 的时钟回拨未处理。** lag 用 `Math.max(0, ...)` 钳到 0，`lastDurableAt` 直接取 `now()`；系统时钟回拨时 lag 会短暂报 0、`lastDurableAt` 可能后退。自测记录 §7-3 已披露 lag 口径，`lastDurableAt` 的这一面建议后续一并注明。
7. **`#undurable` 时间线的条目数没有独立上限（未测量）。** 字节硬上限是 8 MiB，但每调用一次 `appendLines` 就 push 一个 `{lines, at}`；若生产者按「一行一批」追加、且磁盘长时间卡住不 sync，条目对象的额外内存不受 8 MiB 字节上限约束（数量级约为行数 × 每对象开销）。不是本卡正确性问题，但属于新的内存面，建议后续在慢盘压测里量一下或在代码注释里写明。

## 三、逐项核对

### 1. 语义

| 项 | 实现/证据 | 结论 |
|---|---|---|
| `accepted ≥ persisted ≥ durable` 三层计数 | 计数只在 `appendLines` / 整批 `write` 返回 / `handle.sync()` 成功后推进；改动前后旧字段名与含义未变（diff 只在 sync 成功后新增 durable 推进与时间线） | ✅；独立变异 M5（durable+1）6 红 |
| `durabilityLag` 是真实墙钟落后 | 接纳时 push `{lines, at: now()}`（`:856`），sync 成功按确认行数从队头扣（`:1281-1303`），查询时 `now() - 最老未 durable 行的接纳时刻`（`:751-756`）；不读配置 | ✅；M1（恒 0）4 红、M2（只报配置）7 红、M11（不消费时间线）1 红；M16 为覆盖缺口（非阻断 §2） |
| `lastDurableAt` 准确 | 只在 `handle.sync()` 成功后 `#now()`（`:1277-1281`）；失败不更新 | ✅；M8（不记）3 红、M14（sync 前记）1 红 |
| `inFlightBytes` 准确 | 队列 + 已写未 sync 的部分正确；**正在写的那一批漏计**（阻断 1） | 🔴 阻断 1；M7（漏已写未 sync）2 红，但漏在途批次 0 红 |
| 慢盘/积压时 lag 增长、恢复后回落 | 用例 3：200ms 周期 vs 300ms write，`maxLag>200` 且采样窗口内增长；flush 后 lag/inFlight 归零、三层相等 | ✅ |
| 关闭顺序「排空 → fsync → 关句柄」 | `close()`（`:901-940`）：`waitForDrain` → 清定时器 → `#syncNow` → `#closed` → meta/租约 → `handle.close()`；用例 5 断言事件序 `write:end < sync:start < sync:end < close` | ✅；M4（不排空）1 红；M15（排空前多做一次 sync 且保留排空后的 sync）0 红但无害 |

### 2. 同步点

| 项 | 实现/证据 | 结论 |
|---|---|---|
| 256 KiB 批预算 | `MAX_PERSIST_BATCH_BYTES=256 KiB`（`:146`）；`#takeBatch` 按整行切批，单行超预算也至少取一行、绝不切半行（`:1065-1089`）；队列用头指针，不逐批搬数组 | ✅ 实现；独立探针 4 次 write、最大 262000 B；🔴 用例不钉（阻断 2） |
| 时间预算到点、在批次边界 sync | 定时器到点只置 `#fsyncDue`（`:1225-1229`）；写循环每批写完先 `#scheduleFsync()`，再消费 `#fsyncDue` 并 `await #syncNow()`（`:1125-1136`）；写循环结束再补消费一次（`:1138-1142`） | ✅；M10（不消费）1 红、M13（循环内不安排）1 红 |
| 不在 write 中途 sync（安全串行点） | 写循环每批开始前 `await` 在途 `#syncPromise`（`:1096-1100`）；`#syncNow` 同一时刻只允许一个 sync 在飞（`:1254-1268`）；定时器遇 draining 只记 due，不直接 sync | ✅；M3（定时器直接 sync）2 红，其中用例 4 断言 `syncsDuringWrite=0` |
| 持续写入时 sync 不被饿死 | 每批写完后都重新安排定时器（修掉了「队列一直非空 → 定时器永远安排不上」的根因）；用例 4 在 1.6s 内断言 `syncs>=2` 且至少一次 sync 时队列非空 | ✅；M13 1 红 |
| 不阻塞写入错误 | write 抛出 → drain catch → `#reportFailure('logs/write-failed')` 清队列并上报；sync 抛出 → `#performSync` catch → `logs/fsync-failed`，`dirty` 恢复、durable 不前进 | ✅；M9（write 失败不标记）1 红、M14 1 红 |

### 3. 失败 / 磁盘满

| 项 | 证据 | 结论 |
|---|---|---|
| 磁盘满留标记 | 用例 6：注入 ENOSPC → `failed.code='logs/write-failed'`、`linesLost=4`、`lastDurableAt=null`、`inFlightBytes=0`、`lag=0`（丢失行不再冒充等待 sync） | ✅ |
| fsync 失败留标记 | 用例 7：注入 EIO → `failed.code='logs/fsync-failed'`、`persisted=6` 不回退、`durable=0`、`lastDurableAt=null`、`inFlightBytes>0`、`lag>0`；失败后 close 仍不假装 durable | ✅ |
| 审计无法持久化时的高影响操作策略 | 设计报告:191 要求「无法审计时停止接受新的高影响动作」；当前只标记失败、拒绝后续日志行，串口读取与控制继续 | ⚠️ 未实现，按任务卡记录缺口（非阻断 §3） |

### 4. 契约

- **改动范围**：只有 5 个文件（README、自测记录、`host/log-archive.js`、`host/serial-session.js`、新增测试）；`host/protocol.js` / `host/actions.js` / `host/mcp-face.js` / `client.js` / `client-src/` / 壳 / CLI / raw-log / 数据文件格式全部未动。
- **内部状态接口只新增**：`stats()` 新增 `configuredFsyncInterval` / `lastDurableAt` / `durabilityLag` / `inFlightBytes`；旧字段 `accepted/persisted/durable`、`linesRejected/linesLost`、`bytesQueued/bytesWritten/queuedBytes`、`fsyncIntervalMs`、`crashWindowMs` 全部保留且值同源；`getPersistenceStats()` 只透传新增字段，旧字段与 `attached/failure/drainTimedOut` 未变（用例 8 断言 `fsyncIntervalMs`、`crashWindowMs` 仍在）。
- **未暴露为公开动作/MCP 工具/CLI/UI**：全仓 grep 显示 `getPersistenceStats` 只被测试/证据脚本使用；`logs.settings` 六项形状未变；`architecture` / `host-contract` / `client` 相关守卫 128/128 绿。
- **README 更新准确**：三处更新与实现一致（配置周期不是损失上界、四字段口径、三层计数）；唯一措辞问题继承阻断 1——README 把 `inFlightBytes` 说成「还没确认 durable 的字节」，实现漏在途批次。
- **错误码**：未新增；`logs/write-failed` / `logs/fsync-failed` / `logs/drain-timeout` / `logs/target-missing` 在基点已存在。
- **数据格式**：`lines.ndjson` / `meta.json` / `.writing` / 压缩索引 / raw 文件零改动；测试只读结果计数，不依赖新格式。

### 5. 测试质量（9 条）

9 条都用真实 `SerialLogArchive` / `SerialSession` / `attachLogPersister` 与真实临时文件；假 fs 只包住真实句柄的 `write`/`sync`/`close`，注入延迟、ENOSPC、EIO 并记录 `writesInFlight` / `syncsDuringWrite` / sync 时队列是否非空。不是 mock writer。

| 用例 | 钉住的生产路径 | 评价 |
|---|---|---|
| 水位字段与三层计数 | 字段语义、flush 前后、`lastDurableAt`、`inFlightBytes`（写完后） | ✅；但没有覆盖「批次写入在途」的 inFlightBytes（阻断 1） |
| lag 非配置推导 | 配置 5000 / 实测 125 | ✅ 反「只报配置」 |
| 慢盘持续积压 lag 增长 | 200ms 周期 vs 300ms write，峰值 >200、连续增长、计数单调、flush 回落 | ✅ |
| 持续积压安全串行点 sync | `syncs>=2`、`syncsDuringWrite=0`、至少一次 sync 时队列非空 | ✅；M3/M10/M13 都红 |
| 关闭排空与 sync 顺序 | 慢盘 40ms/write、未排空直接 close，事件序 + 三层计数 | ✅；M4 红 |
| 磁盘满 | ENOSPC → write-failed、lost、lag/inFlight 不撒谎 | ✅；M9 红 |
| fsync 失败 | EIO → fsync-failed、durable 停住、lastDurableAt 不前进 | ✅；M14 红 |
| 会话状态接口 | 新字段穿过 `SerialSession.getPersistenceStats`，旧字段仍在 | ✅ |
| 批次预算 | 只断言常量与最终计数 | 🔴 不钉批次（阻断 2）；M6 0 红 |

**与自测记录 §5 的关系**：自测的 7 组变异（M1 lag 0、M2 只报配置、M3 关闭不排空、M4 不记 lastDurableAt、M5 在途恒 0、M6 sync 等队列空、M7 写失败不标记）本轮全部独立复现，红数与红点基本一致；但任务卡要求的三类「sync 在 write 中」「计数不一致」「批次无预算」没有出现在自测的 7 组里，本轮补做后前两类红、**批次无预算不红**。

### 6. 独立全量

见 §五。

### 7. 边界

- 无 push/PR：`git branch -r --contains 1c438d0` 为空。
- 未碰 1B WIP / 设备 / 安装：diff 仅上述 5 文件；未打开串口设备、未运行安装器。
- 被审工作区 `trout`：HEAD `1c438d0`，`git status --porcelain` 为空；`host/log-archive.js` SHA256=`6a4bb41ba91efc78ab7afabeaf25e1a59851882836d7e50a6c9e81d637071a6f`（与自测记录一致，变异后逐组还原）。
- 编码：`git diff --check 84fb9be..1c438d0` 无输出；新文件无 CRLF；全量 encoding 6/6 绿。

## 四、独立变异（16 组，全部自己动手）

方法：`/tmp/f6-mutation`（从 `1c438d0` 检出的临时 worktree + `trout/node_modules` 软链）逐组注入 → 跑 `node --test --test-isolation=none test/log-durability.test.mjs` → 逐字节还原。注入前/全部结束 SHA256 均为 `6a4bb41ba91efc78ab7afabeaf25e1a59851882836d7e50a6c9e81d637071a6f`。被审工作区未留任何改动。

| # | 变异 | 结果 | 红在哪 |
|---|---|---|---|
| M1 | `#durabilityLag()` 恒返回 0 | 4 红 | 水位字段、非配置、慢盘增长、fsync 失败 |
| M2 | `#durabilityLag()` 返回 `#fsyncIntervalMs` | 7 红 | 字段、非配置、增长、关闭顺序、磁盘满、会话接口、批次预算 |
| M3 | 定时器遇 draining 也直接 `#syncNow()`（sync 进 write） | 2 红 | 慢盘增长、持续积压安全串行点（`syncsDuringWrite>0`） |
| M4 | `close()` 的 `waitForDrain` 改为 `true`（不排空） | 1 红 | 关闭顺序（事件序/三层计数） |
| M5 | `#linesDurable = lineSnapshot + 1` | 6 红 | 字段、增长、安全点、关闭顺序、会话接口、批次预算 |
| **M6** | `#takeBatch()` 一次取空整个队列（保留常量） | **0 红** | **无用例（阻断 2）** |
| M7 | `#inFlightBytes()` 只返回 `#queuedBytes`（漏已写未 sync） | 2 红 | 水位字段、fsync 失败 |
| M8 | sync 成功后不记 `#lastDurableAt` | 3 红 | 水位字段、关闭顺序、会话接口 |
| M9 | write 失败不调 `#reportFailure` | 1 红 | 磁盘满（`failed` 为空） |
| M10 | 批次边界不消费 `#fsyncDue`（等队列空，旧行为） | 1 红 | 持续积压安全串行点（`syncs<2`） |
| M11 | sync 成功不调 `#consumeUndurable` | 1 红 | 水位字段（flush 后再接纳，lag 从旧接纳点算） |
| M12 | 定时器在队列已空时不再直接 `#syncNow()` | 0 红 | 无用例（非阻断 §2-1：空闲周期 fsync 未钉） |
| M13 | 写循环内不调 `#scheduleFsync()` | 1 红 | 持续积压安全串行点（定时器饿死） |
| M14 | `#lastDurableAt = #now()` 提前到 `handle.sync()` 之前 | 1 红 | fsync 失败（失败也前进） |
| M15 | `close()` 在排空前多做一次 `#syncNow()`（保留排空后的 sync） | 0 红 | 语义无害：最终顺序仍是「排空后 sync → 关句柄」；该变异不构成缺陷 |
| M16 | `#consumeUndurable` 用 `pop()` 从尾部扣 | 0 红 | 无用例（非阻断 §2-2：部分 sync 的时间线顺序未钉） |

任务卡指定的 5 类必测变异：lag 只报配置（M2，7 红 ✅）、sync 在 write 中（M3，2 红 ✅）、关闭不排空（M4，1 红 ✅）、计数不一致（M5，6 红 ✅）、**批次无预算（M6，0 红 ❌）**。

## 五、独立全量

命令（WSL worktree，按自测记录 §4 显式指定 git 目录，否则 encoding 的 git 子进程会红）：

```sh
export GIT_DIR=/mnt/c/Users/Administrator/Documents/projects/dsh-io-workbench/.git/worktrees/trout
export GIT_WORK_TREE=/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/trout
export GIT_COMMON_DIR=/mnt/c/Users/Administrator/Documents/projects/dsh-io-workbench/.git
npm test
```

| 口径 | 总数 | 通过 | 失败 | 跳过 |
|---|---:|---:|---:|---:|
| 基线 main `84fb9be`（任务给定） | 1808 | 1791 | 7 | 10 |
| 本卡独立实测 | **1817** | **1800** | **7** | **10** |
| delta | **+9** | **+9** | 0 | 0 |

- 9 条新增用例在全量中逐条绿（`test/log-durability.test.mjs`）。
- 7 条红名单与自测记录、上一阶段基线逐条同名，全部为环境基线（无新增）：
  - ensure-electron ×4：`版本一致 + 二进制在 → 不调用安装，结果 ok`、`dist/version 缺失但包版本对 → 调一次 install.js，装后复验通过`、`已装 45.7.0 / 固定 44.12.2 → npm install --no-save --ignore-scripts electron@44.12.2，旧 dist 不算就绪`、`重装后版本仍不对 → 结果失败，原因含实际版本与固定版本`；
  - host-composition ×2：`composition: every registered action reaches a real dependency (no *-unavailable)`、`composition: profiles, guard and log settings are real files, not placeholders`；
  - intermittent-tools ×1：`serial_session open forwards presence options and permits an intermittent open without portPath`。
- 定向复跑：`log-durability` 9/9、`log-persist` 36/36、`raw-bytes` 28/28、`architecture + architecture-guard-mutations + host-contract + log-viewer` 128/128、`encoding` 6/6，均绿。

## 六、未验证 / 边界

1. **真实慢盘/坏道/杀软/写缓存未验证**：所有慢盘、磁盘满、fsync 失败都是可注入假 fs 句柄造出来的；未在真实 USB/网络盘、Windows Defender/写缓存开启的机器上量墙钟 fsync 行为。目标平台是 Windows，本轮全量跑在 WSL（Node v24.15.0 / Linux）。
2. **真实断电/杀进程未验证，F6 验收判据「重开核对最后确认区间」未做**：`durabilityLag`/`lastDurableAt` 是运行时诊断；进程崩溃后内存里的接纳计数与时间线一起消失（既有边界）。未做「写到一半 kill -9 → 重开 → 核对最后确认区间与文件内容」的验证（自测记录 §7-2 已披露）。
3. **审计失败时的高影响操作策略未实现**：见非阻断 §3；本卡只报告失败，不拒绝新的控制动作。
4. **raw 字节同步水位未实现**：见非阻断 §4。
5. **内部字段未接 UI/MCP**：见非阻断 §5；无法从真实界面核对这些字段的展示口径。
6. **`durabilityLag`/`lastDurableAt` 不处理时钟回拨**：lag 钳 0，`lastDurableAt` 可能后退；未构造时钟回拨用例。
7. **drain 超时后的关闭仍有在途 write**：`close()` 超时后走 `#reportFailure`（不再 sync），随后 `handle.close()` 可能发生在写仍未返回时——注释已声明这是为了「断开不被卡死的盘拖住」，属既有边界；本次未新增/未验证该场景的设备侧行为。
8. **`#undurable` 条目数无独立上限**：见非阻断 §7；未在慢盘下单行追加压测内存。
9. **批次预算的吞吐影响未做基准**：自测记录 §7-6 已披露；本轮未补基准。

## 七、交回摘要

- **做了什么**：逐 hunk 审 `1c438d0` 的 5 文件 diff，独立复跑 9 条新测/4 组定向套件与全量 `npm test`，用假 fs 延迟、内存探针和 16 组独立变异复核 F6 的水位、同步点、关闭顺序与失败语义；目标工作区未改，变异全部在 `/tmp` 临时 worktree 注入并 SHA256 还原。
- **发现什么**：主干正确（lag/lastDurableAt 实测、三类计数不变、批边界 sync 与关闭顺序成立、独立全量 `1817/1800/7/10`、delta `+9`），但有两项阻断——`inFlightBytes` 在批次写入在途时漏计整批字节（独立探针 1460 B 报 0，无用例红）；「批次预算」用例不观察 write 大小/次数，任务指定「批次无预算」变异 9/9 全绿。另有空闲周期 fsync、时间线扣减顺序两处覆盖缺口，以及审计失败高影响策略/raw 同步水位/真实断电重开三项按报告记录的缺口。
- **还剩什么**：修复 `#inFlightBytes` 并补在途窗口断言；给批次用例加 write 大小/次数断言（让 M6 变红）；建议补空闲定时器 sync 与部分 sync 时间线顺序用例；上述完成后再走一轮定向 + 全量复核。

---

## 八、返工后复核（对象 `56255f2`，父 `1c438d0`）

- **复核对象**：`56255f2f40207e343f0dd0a77acb945802de6cac`（父 `1c438d0`，基点仍 `84fb9be`），返工 diff 4 文件 `+299/−26`：`host/log-archive.js`（`#batchInFlightBytes`）、`test/log-durability.test.mjs`（12 条 = 原 9 + 新 3；批次预算与安全点用例加严）、`README.md`、自测记录 §8。累计自 `84fb9be` 仍是原 5 文件集合，未新增对外面。
- **复核方式**：独立重跑首次评审的 B1/B2 探针（同一脚本、同一数据）；在 `/tmp/f6-rework-mutation`（`56255f2` 临时 worktree）注入 10 组变异（B1×2、B2、N1、N2 + 5 组回归），逐组按 SHA256 `c9c67f5b…` 还原；独立全量 `npm test`；定向复跑。被审工作区 `trout` 未改（HEAD `56255f2`，`git status --porcelain` 为空）。
- **复核日期**：2026-12-17。

### 最终结论：🟢 通过

首次评审的两项阻断（B1 `inFlightBytes` 漏在途批次、B2 批次预算用例不钉预算）均已关闭，且各有独立变异锁（删计数 / 取空队列 → 精确 1 红）；我此前提的两条覆盖缺口 N1（空闲周期 fsync）与 N2（时间线队头扣除）已补用例并同样有变异锁；三层计数、旧字段、关闭顺序、失败/磁盘满语义无回归。N3–N5 按任务要求保持为「如实记录、不实现」的缺口；无新增阻断。

### 1. B1 关闭：`inFlightBytes` 计入「正在写的一批」

**实现**（`host/log-archive.js`）：`#batchInFlightBytes`（`:629`）在 `#takeBatch()` 取批时置为 `bytes`（`:1085`），整批 `write()` 返回并记入 `#bytesWritten` 后归零（`:1130`）；失败/清队列（`#clearQueue`，含 `#reportFailure` 与 drain catch）归零（`:1059`）。`#inFlightBytes()` = 队列 + 在途批次 + 已写未 sync（`:765`）。`#bytesWritten +=` 与归零之间没有 await，`stats()` 看不到双计/漏计中间态。

**独立探针**（同一脚本 `/tmp/f6-review/inflight-probe.mjs`，假 fs 延迟 write 500ms，10 行 1460 B；`writesInFlight===1 && persisted===0`）：

| 版本 | `queuedBytes` | `bytesWritten` | `bytesQueued` | `inFlightBytes` |
|---|---:|---:|---:|---:|
| 修复前 `1c438d0` | 0 | 0 | 1460 | **0** |
| 返工后 `56255f2` | 0 | 0 | 1460 | **1460** |

写完（未 sync）时由 `bytesWritten - bytesDurable` 接续，flush 后归零；与定义「还没确认 durable 的字节」一致。磁盘满用例（ENOSPC 时 batch 已在途）仍断言 `inFlightBytes=0`，覆盖失败路径归零。

**用例**：`test/log-durability.test.mjs:262`「在途批次字节：write 在途且尚未 persisted 时，inFlightBytes 不漏整批」——在途时逐项断言 `queuedBytes=0`、`bytesWritten=0`、`inFlight===bytesQueued`；写完后仍相等；flush 后 0。

**变异**：
- B1a：`#inFlightBytes()` 去掉 `#batchInFlightBytes` 项 → **1 红**（正是该用例）。
- B1b：`#takeBatch()` 不记在途批次（置 0）→ **1 红**（同一用例）。

### 2. B2 关闭：批次预算用例记录 write 大小/次数

**实现/用例**：`faultInjectingFs` 记录 `state.writeSizes`（每次 `write(buffer, offset, length, position)` 的 `length`）；`test/log-durability.test.mjs:643` 灌 1000 行（约 1 MiB）后断言行数与最终计数，并断言：`writeSizes.length >= 2`、每次 `<= MAX_PERSIST_BATCH_BYTES`、所有长度之和 `=== stats.bytesQueued`（切批不丢不重）。

**独立探针**（同一脚本 `/tmp/f6-review/batch-probe.mjs`）：

```json
{"budget":262144,"writes":4,"maxWrite":262000,"writesOverBudget":0}
```

**变异**：B2/M6——`#takeBatch()` 的循环改成 `end = this.#queue.length`（一次取空队列、保留常量）→ **1 红**（正是批次预算用例），不再是首次评审的 0 红。

### 3. N1 钉住：空闲周期 fsync

- **用例**（`test/log-durability.test.mjs:558`）：`fsyncIntervalMs=200`，接纳 8 行 → 等 `persisted===8` → **不调用 flush/close**，`waitFor(lastDurableAt !== null)` 后断言 `durable===accepted===8`、`lag===0`、`inFlight===0`。该路径只可能由空闲定时器的 `#syncNow()` 触发。
- **变异**：删除定时器空闲分支的 `void this.#syncNow()` → **2 红**（空闲周期用例 + 时间线用例；后者也靠空闲定时器发起第一次 sync）。
- **残余观察**：用例给了 8s 等待上限，钉的是「会发生空闲 sync」，不是严格的 200ms 周期；这是为全量并发下的稳定性做的取舍，本轮不视为阻断。

### 4. N2 钉住：时间线从队头扣

- **用例**（`test/log-durability.test.mjs:590`）：注入时钟 T1 接纳第一批 → 空闲定时器进入被 `syncGate` 卡住的 sync（快照只含第一批）→ T2 接纳第二批 → 放行 sync → 只确认第一批；把时钟拨到 T3 后断言 `linesDurable===4`、`durabilityLag===T3−T2=400`（而不是 `T3−T1=700`）。
- **变异**：`#consumeUndurable` 的 `shift()` 改为 `pop()` → **1 红**（正是该用例）。

### 5. 无回归

- **三层计数/旧字段**：水位字段与会话状态接口两条用例仍断言 `accepted/persisted/durable`、`fsyncIntervalMs`、`crashWindowMs`、`bytesQueued/bytesWritten/queuedBytes`；`getPersistenceStats()` 与 `SerialSession` 本轮未改，旧字段原样。
- **关闭顺序**：关闭排空与 sync 顺序用例绿（`write:end < sync:start < sync:end < close`）；变异「`close()` 不排空」→ 1 红。
- **失败/磁盘满**：磁盘满与 fsync 失败两条用例绿；变异「write 失败不标记」→ 1 红；fsync 失败仍 `durable` 停住、`lastDurableAt` 不前进、`lag/inFlightBytes` 如实。
- **回归变异（12 条用例下）**：`durabilityLag` 只报配置 → **9 红**；sync 进 write 中途 → **1 红**（安全串行点）；durable 计数 +1 → **9 红**；`close()` 不排空 → **1 红**；write 失败不标记 → **1 红**。没有出现「原红点变绿」。
- **测试卫生**：12 条用例无 `.skip/.only`；夹具改动只新增 `writeSizes`/`writeGate`/`syncGate`，不改真实句柄语义；安全点用例由固定睡眠改为事件等待（最多 8s），避免全量并发下偶发少一次 sync，不删除任何断言。

### 6. 独立全量

命令同首次评审（WSL worktree，显式 `GIT_DIR/GIT_WORK_TREE/GIT_COMMON_DIR`，`npm test`）：

| 口径 | 总数 | 通过 | 失败 | 跳过 |
|---|---:|---:|---:|---:|
| 基线 main `84fb9be`（任务给定） | 1808 | 1791 | 7 | 10 |
| 首次提交 `1c438d0`（首次评审实测） | 1817 | 1800 | 7 | 10 |
| **返工 `56255f2`（本轮实测）** | **1820** | **1803** | **7** | **10** |

- delta 相对基线 **+12 / +12 / 0 / 0**；相对首次 **+3 / +3 / 0 / 0**（正好是 3 条新用例）。
- 7 红名单与首次逐条同名，全部为环境基线：ensure-electron ×4、host-composition ×2、intermittent-tools ×1。
- 12 条 `log-durability` 在全量中逐条绿；定向复跑：`log-durability` 12/12、`log-persist` 36/36、`raw-bytes` 28/28；全量 encoding 6/6 绿。

### 7. 缺口与残余观察

- **N3（无法审计时停止新控制）**：仍未实现；自测记录 §7-9 已如实写明当前只标记失败、拒绝后续日志行，串口读取与其它高影响操作继续，后续需定义高影响动作范围/清除条件/人工恢复入口。
- **N4（raw 同步水位）**：`host/raw-log.js` 未改，raw 的 `persistedBytes` 不等于已 fsync；自测记录 §7-5 已写明。
- **N5（仅内部接口）**：新字段仍只出现在 `SessionLogWriter.stats()` / `SerialSession.getPersistenceStats()`，未接公开动作/MCP/CLI/UI；自测记录 §7-4 已写明。
- 另：§7-3 补记了 `lastDurableAt` 时钟回拨，§7-10 补记了 `#undurable` 条目数无独立上限；均与首次评审的非阻断项一致。
- **文档小疵（不阻断）**：`host/serial-session.js:512` 的 `inFlightBytes` 注释仍是「队列 + 已写未 sync」，未同步补「正在写的一批」；README、`stats()` 注释与自测记录均已更新，行为正确，建议顺手对齐。

### 8. 边界

- 返工 diff 4 文件 `+299/−26`；累计自 `84fb9be` 仍为 5 文件（README、自测记录、`host/log-archive.js`、`host/serial-session.js`、`test/log-durability.test.mjs`），未改动作/MCP/CLI/UI/错误码/数据格式。
- 无 push/PR：`git branch -r --contains 56255f2` 为空。
- 未碰 1B WIP / 设备 / 安装。
- 被审工作区 `trout`：HEAD `56255f2`，`git status --porcelain` 为空；`host/log-archive.js` SHA256=`c9c67f5b3d363c8344f88dd910b3d1b11ef9c06e2dda512fb1852878503fe4e3`；`git diff --check 84fb9be..56255f2` 无输出；新测试无 CRLF、无 `.skip/.only`。
- 真实慢盘/坏道、真实断电后重开核对最后确认区间仍未验证（首次评审 §六 的边界不变）。

### 9. 交回摘要

- **做了什么**：对 `56255f2` 做定点复核，独立重跑 B1/B2 探针、12 条定向用例与全量，在 `/tmp` 临时 worktree 做 10 组变异（含 B1/B2/N1/N2 与 5 组回归），目标工作区未改。
- **发现什么**：B1 修复后同一探针 `inFlightBytes` 从 0 变为 1460；B2 用例现在记录 4 次 write（最大 262000 ≤ 262144）且取空队列变异精确 1 红；N1 删空闲 sync → 2 红、N2 `shift→pop` → 1 红；全量 `1820/1803/7/10`、7 红名单不变；仅剩 N3–N5 记录缺口和一个 `serial-session` 注释小疵（不阻断）。
- **最终结论**：**🟢 通过**；无待返工阻断。
