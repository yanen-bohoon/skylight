# U-log-persist-retention · item 27 界面侧消费落盘日志（开发报告）

- 工作区（沿用当前分支，未新建工作区/分支）：`C:\Users\Administrator\orca\workspaces\dsh-io-workbench\log-persist`
- 分支：`yanen-bohoon/log-persist`（与 item 26 同分支）；基线 `70933b5`
- 环境：Windows / NTFS / Node v24.15.0
- 参考：`deliverables/U-log-persist-retention-P2定点确认报告.md`、`deliverables/U-log-persist-retention-P2口径修复报告.md`

本报告所有数字均为本轮自跑，命令都在 §7，可直接复跑。

---

## 0. 结论速览

| 验收项 | 结论 | 关键数字 |
|---|---|---|
| 10 万行翻到 eof 不整份加载 | **通过** | 4 788 890 B → **74 次**分页，单页最大 **65 536 B**，峰值驻留 **40 000 行**（上限） |
| 过滤（行号区间 / 来源） | **通过** | 客户端过滤，Host 请求数 1 → 1（**0 次额外**） |
| `~n` 多目录分别显示、都能打开 | **通过** | 3 个目录 3 行；内容分别是 first / second / eleventh |
| 面板打开触发一次 prune | **通过** | `dryRun=false`、`days=1`；汇总 `deleted=2`，实际删 2 |
| prune 失败如实显示 | **通过** | `session/scope-required` 原样进快照与界面 |
| 设置改 1 天 / 改 0 生效 | **通过** | 1 天删 1 个；0 天删 0 个且目录还在 |
| 新增用例 + 变异必红 | **通过** | 新增 **21** 条；变异 **13/13 全红**，源码哈希全部还原 |
| `npm test` | **通过** | **900 条 / 897 通过 / 3 失败**，与基线 849 条 3 失败**逐条同名** |
| `build-client` | **通过** | 生成区已是最新，seam 检查 0 违规 |

---

## 1. 做了什么（逐条对范围）

### 1.1 硬约束一：补一条只读的「生效设置」通道

上一轮定点确认的问题：`SerialLogArchive` 既没有 `settings`/`getSettings`，也没有 `drainTimeoutMs` getter，界面只能间接推断，等于要自己猜默认值。

- `host/log-archive.js`：新增 `get settings()`（一次给出 `retentionDays / fsyncIntervalMs / maxProjectBytes / compressOnClose / pruneIntervalMs / drainTimeoutMs` 六项）与 `get drainTimeoutMs()`。返回的是**构造时生效的那份**，所以被回退/钳位过的值在这里也是真值。
- `host/rpc.js`：新增 `serialLog/logs/settings`（**只读**，无参数）。归档不可用时返回 `session/log-archive-unavailable`，**不回落到前端默认值**。
- 界面：`ArchiveViewerModel.refreshSettings()` 只在打开查看器/面板时调一次；读不到就是 `settings = null` + `settingsError`，设置页写「读不到 Host 的生效设置」，不显示 3。

### 1.2 硬约束二：`queue-overflow` 的 `lostLines` 不当总数

- 代码层面：界面的「删了多少」只取 `logs/prune` 的返回汇总（`deleted` / `freedBytes` / `keptActive` / `scanned`），从不读任何告警里的 `lostLines`。
- 文档层面：README 新增一条，把「告警里 80000、最终 160000」这个实测写进去，并规定「任何『一共丢了多少』的展示都必须取最终汇总」。

### 1.3 三条记账

- **`MIN_DRAIN_TIMEOUT_MS=1000` 是静默钳位** → README 写明。另外实测到一个更精确的口径并写进了文档：传 500 不是钳到 1000，而是**整段退回默认 5000**（`drainTimeoutMs` 只有落在 `[1000, 30000]` 才被接受）。用例 `item27 · 生效设置` 用 `drainTimeoutMs: 500` 实测读到 `5000`。
- **压缩只在 `closeSession` 触发、`writer.close` 不压缩** → README 写明「容量展示在会话关闭前看到的是未压缩大小」。
- **`MAX_LOG_LINES=2000` 不动** → 查看器是独立的只读模型，实时缓冲一行未改。

### 1.4 本卡五条范围

1. **历史浏览器的落盘状态**：新增 `serialLog/logs/sessions`（只读），列出本项目目录下**每个**会话目录（`sessionId` / `directoryName` / `directoryIndex` / `fileKind` / `bytes` / `createdAt` / `closedAt`）。历史行上每个目录一行，三态：`有文件 · 1.2 KB` / `无文件` / `已按保留期删除 · 原 4.0 KB`；有文件的那一行带「查看完整日志」按钮。
2. **只读查看器**（`client-src/model/archive-viewer-model.js` + `sheets.js: renderLogViewer`）：分页拉 `offsetBytes/maxBytes`，滚动到底部拉下一页，`eof` 后不再请求；行号区间 + 来源（`rx/tx/flash/sys`）过滤；行号与时间戳两列对齐；长行 `nowrap` + 省略号，DOM 里是全文。
3. **面板打开清一次**：`HistoryBrowserModel.open()` 并发发三件事（`logs/sessions`、`logs/prune`、`logs/settings`）；prune 结果只渲染成**一条** `dsl-prune-notice`；失败渲染成带错误码的红色一行。
4. **设置项「日志保留天数」**：`logRetentionDays`（默认 3，0 = 不按天删），存 `dsh.serial-log.settings.v1`，与 `SETTINGS_KEYS` 一并校验；设置页同时显示 Host 生效值，并注明「下次打开生效」。
5. **不整份加载**：唯一的读取入口是 `fetchPage`，一次一页；内存里最多 `MAX_VIEWER_LINES = 40000` 行，超出丢最旧的并在界面提示丢了多少。

### 1.5 顺带补的一个真缺陷（本卡范围内）

历史列表把 `~2`/`~11` 分别列出来了，但 `logs/read` 只接受 `sessionId`，Host 侧 `#findSessionDirectory` 按「最新优先」挑——**点开哪个 `~n` 都读到最新那份**。证据脚本第一次跑就抓到了：

```
打开 serial-log-1~11 → eleventh
打开 serial-log-1~2  → eleventh      ← 错
打开 serial-log-1    → eleventh      ← 错
```

修法（契约只加不改）：

- `read()` 新增**可选** `directoryName`；给了就只认这一个目录，且必须属于同一个 `sessionId`（`~n` 能无歧义剥掉），对不上抛 `session/validation-failed`。不给则保持原来的「最新优先」，旧调用方行为不变。
- `logs/read` 的 RPC 校验同样接受可选的 `directoryName`。
- 修后：

```
打开 serial-log-1~11 → eleventh
打开 serial-log-1~2  → second
打开 serial-log-1    → first
```

---

## 2. 逐条验收（实跑数字）

命令：`node deliverables/evidence/log-viewer-evidence.mjs`（完整输出见 `deliverables/evidence/log-viewer-evidence-output.txt`）。

### 2.1 10 万行从第一页翻到 eof

```
总字节：4788890（4.57 MB），行数 100000
分页请求数：74
每次 maxBytes：65536
单页最大字节：65536（<= 65536 + 一行）
峰值驻留行数：40000（上限 40000）
进程 RSS：89.6 MB → 111.1 MB
eof=true nextOffsetBytes=4788890 badLines=0
[PASS] 分页发生（74 次）
[PASS] 每次请求都按固定页大小
[PASS] 单页 65536 B 未超过 maxBytes + 一行
[PASS] 单页 65536 B 远小于整份 4788890 B
[PASS] 峰值驻留 40000 行不超过上限
[PASS] 翻到底等于文件末尾
```

**未整份加载的三条证据**：① 74 次请求、每次 `maxBytes` 恒为 65 536；② 单页最大 65 536 B = 整份的 1.4%；③ 峰值驻留行数被 40 000 封顶（100 000 行的 40%），并且 `nextOffsetBytes` 逐页推进到文件末尾。

> 关于 `maxBytes` 与单页字节的关系（口径澄清）：`#readPage` 的窗口就是 `maxBytes`，正常路径页尾对齐换行只会**变短**；只有「一整行比一页还长」时才会向后找第一个换行，那时一页 = 一整行。本样本行长 43–48 B，所以 74 页里有 73 页正好 65 536 B。用例断言的上界是 `maxBytes + 最长一行`，不是凭空给的宽容值。

### 2.2 过滤

```
全部行：1:boot 2:AT 3:writing 4:agent 5:ok
按来源 rx：1:boot 5:ok
按行号 2-3：2:AT 3:writing
过滤前后的 Host 请求数：1 → 1（客户端过滤，不额外请求）
```

**过滤在客户端做**。代价说清楚：Host 的分页只按字节切，要按行号或来源裁剪，必须先知道每行是什么——那等于整份读一遍，正是本卡禁止的。所以过滤只作用于**已加载的页**，翻页继续按同一条件筛；「还没翻到的行」不在过滤结果里，界面用 `{pages} 页 · {lines} 行` 如实显示已加载了多少。

行号是**文件里的行号**（加载顺序），不随过滤重排——否则「按行号定位」就失去意义。

### 2.3 `~n` 多目录

```
logs/sessions 返回：serial-log-1(ndjson,43B) serial-log-1~11(ndjson,46B) serial-log-1~2(ndjson,44B)
历史行拆成：serial-log-1~11=archived serial-log-1~2=archived serial-log-1=archived
[PASS] 三个目录分别显示（含 ~11）
  打开 serial-log-1~11 → eleventh
  打开 serial-log-1~2  → second
  打开 serial-log-1    → first
```

`~11` 也在（`SESSION_DIRECTORY` 的 `[0-9]{1,3}` 覆盖到 999）。

### 2.4 面板打开触发一次 prune

```
Host 生效设置：retentionDays=1
下发的请求：{"dryRun":false,"days":1}
Host 汇总：{"deleted":2,"freedBytes":332,"days":1}
实际剩余目录：fresh
[PASS] 打开面板只清一次
[PASS] dryRun=false
[PASS] 提示里的删除数 2 == 实际删除 2
[PASS] 保留期内的会话没被删
失败场景：ok=false code=session/scope-required
[PASS] 失败如实带出错误码（不静默）
```

### 2.5 设置改动后下次打开生效

```
生效 1 天：deleted=1，两天前的目录还在？false
[PASS] 改 1 天后下次打开真的删
生效 0 天：deleted=0，五天前的目录还在？true
[PASS] 改 0 后不按天删
```

界面层另有两条用例：`设置里有「日志保留天数」，显示 Host 生效值；改动后下次打开生效`（改 0 → 草稿 0 → 保存后 `logRetentionDays=0` 且落盘到 localStorage）、`生效设置读不到时写「读不到」，不显示前端默认值`。

### 2.6 新增用例与变异必红

新增 **21** 条：

| 文件 | 条数 | 覆盖 |
|---|---|---|
| `test/log-viewer.test.mjs` | 13 | 生效设置、设置生效（1 天/0）、prune 失败、分页边界、拒绝整份加载、坏行跳过、来源+行号过滤、`~n` 多目录、状态三态、删除后变「已删除」、不猜天数、UTF-8 base64、模型接线 |
| `test/log-viewer-ui.test.mjs` | 8 | 历史行落盘状态、无文件、prune 成功提示、prune 失败提示、设置项+生效值、读不到、长行不截断、过滤改变渲染 |

变异（`node deliverables/evidence/log-viewer-mutations.mjs`，完整输出见 `deliverables/evidence/log-viewer-mutations-output.txt`）：

| 变异 | 改法 | 结果 | 打红的用例 |
|---|---|---|---|
| V1 | 页大小改成 1 GiB | **RED(4)** | 分页边界 / 拒绝整份加载 / 坏行跳过 / `~n` 目录 |
| V2 | 坏行不再计数 | **RED(1)** | 坏行跳过 |
| V3 | 来源过滤失效 | **RED(1)** | 过滤：按行号区间与按来源 |
| V4 | prune 失败被吞成成功 | **RED(1)** | prune 失败 |
| V5 | 天数回落到前端默认 3 | **RED(1)** | 客户端没有猜天数 |
| V6 | eof 之后继续请求 | **RED(2)** | 拒绝整份加载 / 模型接线 |
| V7 | `~n` 目录合并成一行 | **RED(1)** | `~n` 目录 |
| V8 | 保留天数不再落盘 | **RED(1)** | 界面 · 设置里有「日志保留天数」 |
| V9 | `logs/settings` 失效 | **RED(2)** | 生效设置 / 设置生效 |
| V10 | 目录列表只认精确名 | **RED(1)** | `~n` 目录 |
| V11 | UI 不显示落盘状态 | **RED(2)** | 界面 · 历史列表 / 无文件 |
| V12 | 查看器长行截成 80 字 | **RED(1)** | 界面 · 长行不截断原文 |
| V13 | 查看器不带 `directoryName` | **RED(1)** | `~n` 目录 |

`ALL_RESTORED = true`（6 个源文件 SHA256 逐项还原一致）。V8/V11/V12 一开始是绿的——原因是界面用例跑的是构建产物 `client.js`，改 `client-src/**` 后必须重新构建；变异脚本已改成每次先 `build-client` 再跑、跑完再还原构建。

---

## 3. `npm test` 与基线对比

```
npm test  →  ℹ tests 900   ℹ pass 897   ℹ fail 3
```

失败逐条同名对比（基线数字来自 `U-log-persist-retention-P2定点确认报告.md` §4.1，本轮工作区数字为本轮自跑）：

| 失败用例 | 本轮工作区 | 基线 `70933b5` |
|---|---|---|
| `architecture: the documented L0 list matches the real core` | ✖ | ✖ |
| `locale metadata is complete in English and Chinese and points at the detail document` | ✖ | ✖ |
| `docs/DETAIL.md exists and states the read-only port-discovery scope and privacy boundary` | ✖ | ✖ |

- 三条都是既有的**文档缺失**（`docs/DETAIL.md` 与 `locale meta.detail` 指向），本卡未触碰。
- 数量：`900 = 849 + 51`。其中本卡新增 21 条（13 + 8），item 26 及之前已有 30 条（879 − 849）。
- **一次偶发（已排除）**：全量连跑中有一次多出第 4 条失败 `2 万行连续滚动 3 秒：单帧 ≤ 8ms…`。该用例是**墙钟基准**，单文件隔离连跑 3 次全绿（worst 2.083 / 3.357 / 4.655 ms，阈值 8 ms），随后两次全量也恢复为 3 失败，且本卡没有触碰 `lib/log-viewport.js` / `renderLogViewport`。结论：全量并行下的调度抖动，**不是本卡引入的回归**。
- **诚实声明**：本轮**没有**重新跑基线树。`git worktree add` 被沙箱拒绝（`could not create directory ... .git/worktrees/baseline70933b5: Permission denied`），`git archive | tar -x` 也失败（`Damaged tar archive`）。所以「基线 849 / 3 失败」这一行引用的是上一轮定点确认工人的实测记录，不是本轮复测。本轮能独立确认的是**失败名称集合与基线记录逐条相同**、且没有新增失败。

---

## 4. `build-client`

```
node scripts/build-client.mjs
→ client.js generated regions already up to date
```

- `client.js` 已构建（`git diff --stat -- client.js` = `1074 insertions(+), 4 deletions(-)`），seam 检查 0 违规。
- 新增生成区 `model/archive-viewer-model`（在 `scripts/build-client.mjs` 的 `CLIENT_REGIONS` 里按依赖顺序插在 `model/history-browser-model` 之前）。
- `client.js` 手写半区新增四条 RPC 接线：`logs/sessions`、`logs/prune`、`logs/read`、`logs/settings`。

---

## 5. 契约核对（一条没改）

| 冻结项 | 状态 |
|---|---|
| `logs/<projectHash>/<sessionId>/`、`~n` 后缀、`lines.ndjson` + `meta.json`、`.ndjson.gz` + 索引 | 未改 |
| `serialLog/logs/read` 的 `{offsetBytes, maxBytes}` → `{bytes, eof, badLines, nextOffsetBytes}` | **只加不改**：新增可选入参 `directoryName`，出参一字未动 |
| `serialLog/logs/prune` 的 `days` / `dryRun` → `{deleted, keptActive, scanned, freedBytes, errors}` | 未改 |
| `session/scope-required` / `session/validation-failed` 作用域规则 | 未改；新端点 `logs/sessions` 走同一个 `strictLogScope()`，`logs/settings` 只读无作用域需求（不含任何项目数据） |
| 六个默认值（3 / 2 GiB / 1000ms / true / 3600000 / 5000） | 未改 |
| 新增字段只加：`logs/sessions`、`logs/settings`、`read().directoryName`、`Archive.settings` / `.drainTimeoutMs` | 全部为新增 |
| 不改 `MAX_LOG_LINES=2000` | 未改 |
| 不碰 SSH 会话行流 | 未碰 |

---

## 6. 剩余风险（不圆）

1. **基线数字未本轮复测**（见 §3）。三条失败的名称集合相同，但「849 / 3」这个数是引用上一轮的。
2. **「已按保留期删除」依赖界面记忆**。文件已经不在了，Host 无从得知它原来多大；这个状态只在「同一个浏览器会话里见过它」之后才成立，刷新页面或换设备会退回「无文件」。这是信息本身的边界，不是实现偷懒——但如果验收要求「永远记得」，就得把 `knownBytes` 持久化到 localStorage，那是另一件事，本卡没做。
3. **过滤只覆盖已加载的页**（§2.2）。要覆盖整份就得让 Host 按行号/来源裁剪，那要改 `logs/read` 的契约，本卡冻结范围内不做。
4. **内存上限是行数不是字节数**。`MAX_VIEWER_LINES = 40000` 行；如果每行都很长（比如 4 KB），峰值会到 160 MB。真实串口日志每行几十字节，实测 10 万行样本峰值 111 MB RSS（含 Node 基线 89.6 MB）。要按字节封顶得给 `ArchiveViewerModel` 加累计字节记账，本卡没做。
5. **`~n` 的排序口径**：历史行按 `directoryIndex` 倒序（最新的在上）。`~11` 与 `~2` 按数字比（11 > 2），不是按字符串。
6. **`logs/settings` 没有项目作用域**。它返回的是 Host 全局归档配置，不含任何项目数据，所以没套 `strictLogScope()`；如果以后要按项目分设置，这条得跟着改。
7. **变异 V1 一次打红 4 条**，不是「只打红一条」。原因是页大小被放大后，所有依赖分页行为的用例都会受影响（这是正确行为，不是用例互相顶替）；其余 12 条各只打红 1–2 条。
8. **沙箱下 `spawnSync` 抓不到管道输出**（`EPERM`），变异脚本改用 `.bat` + `cmd.exe /c` 重定向到文件。这意味着变异脚本依赖 Windows；换平台要改 runner。
9. **`~n` 目录在界面上的「打开」仍按 `sessionId + directoryName` 两个参数**。`sessionId` 是 `meta.json` 里的真实 id，`directoryName` 是磁盘名——两者必须成对传，单独传 `directoryName` 不生效。

---

## 7. 复跑方式

```powershell
cd C:\Users\Administrator\orca\workspaces\dsh-io-workbench\log-persist

# 1) 新增用例
node --test --test-isolation=none test/log-viewer.test.mjs        # 13 / 13
node --test --test-isolation=none test/log-viewer-ui.test.mjs     # 8 / 8

# 2) 全量
npm test                                                          # 900 / 897 / 3（与基线同名）

# 3) 构建
node scripts/build-client.mjs                                     # generated regions already up to date

# 4) 验收数字（五组）
node deliverables/evidence/log-viewer-evidence.mjs                # 全部 PASS

# 5) 变异（13 条，必须全红且源码还原）
node deliverables/evidence/log-viewer-mutations.mjs               # 13/13 RED, ALL_RESTORED = true
```

---

## 8. 改动的文件

**新增**
- `client-src/model/archive-viewer-model.js` — 分页查看器模型（过滤、内存上限、生效设置）
- `test/log-viewer.test.mjs` — 13 条
- `test/log-viewer-ui.test.mjs` — 8 条
- `deliverables/evidence/log-viewer-evidence.mjs` / `-output.txt`
- `deliverables/evidence/log-viewer-mutations.mjs` / `-output.txt`
- `deliverables/evidence/log-viewer-npm-test.txt`
- `deliverables/U-log-persist-retention-item27界面消费报告.md`（本文件）

**修改**
- `host/log-archive.js` — `settings` / `drainTimeoutMs` getter、`listSessions()`、`read({directoryName})`
- `host/rpc.js` — `logs/sessions`、`logs/settings` 两个端点；`logs/read` 接受可选 `directoryName`
- `client-src/model/history-browser-model.js` — 落盘状态索引、prune、查看器接线
- `client-src/model/serial-log-model.js` — 四条 RPC 接线、查看器快照、`logRetentionDays`
- `client-src/lib/settings-constants.js` / `settings-helpers.js` — `logRetentionDays` 默认值与校验
- `client-src/lib/i18n.js` / `panel-css.js` — 新文案与样式
- `client-src/ui/sheets.js` — 落盘状态行、prune 提示、设置项、`renderLogViewer`
- `client-src/ui/panel.js` — 挂载查看器
- `scripts/build-client.mjs` — 注册新生成区
- `client.js` — 重新构建
- `test/host-rpc.test.mjs` — 路由清单加两条新路由
- `README.md` — 新增「界面侧消费（item 27）」一节 + 三条口径（快照 lostLines / MIN_DRAIN 钳位 / 压缩时机）
