# U-log-persist-retention · item 27 界面消费落盘日志 —— 评审报告

- 评审对象：`deliverables/U-log-persist-retention-item27界面消费报告.md`（开发自报）
- 工作区：`C:\Users\Administrator\orca\workspaces\dsh-io-workbench\log-persist`，分支 `yanen-bohoon/log-persist`，基线 `70933b5`
- 环境：Windows / NTFS / Node v24.15.0 / npm 11.12.1
- 证据目录：`deliverables/evidence/item27-review/`（本轮全部脚本与原始输出，命令可复跑）

**结论速览**：B 段（安全）**闭环**；A 段 4/5 条闭环，**A4「设置项改动生效」未闭环**（面板打开时下发的 `days` 只取 Host 生效值，界面存的那份设置从未进入 prune 链路）；C 段闭环但口径需订正；E 段 `npm test` 与基线**逐条同名**、构建可重复、变异 5/5 红且源码还原。

---

## 0. 总表

| 段 | 验收项 | 结论 | 一句话 |
|---|---|---|---|
| A1 | 历史浏览器三态 + `~n` 分别显示 | **闭环** | 3 个目录 3 行，三态可复现；`已删除` 的边界见 D2 |
| A2 | 只读查看器（分页/过滤/对齐/长行） | **闭环** | 分页、区间与来源过滤、行号对齐、4000 字长行 DOM 全文均实测 |
| A3 | 打开时 prune 一次、数字一致、失败不静默 | **闭环（有缺口）** | 只清一次、`deleted` 与实际删除相等；失败如实上屏；但 prune 早于 `logs/settings` 返回（见必改 1） |
| A4 | 设置项「日志保留天数」改动后下次打开生效 | **未闭环** | 反例：界面设 0、Host 构造 3，面板打开仍删了 5 天前的目录 |
| A5 | 不整份加载 | **闭环** | RPC 19 页、模型 19 次请求、单页 ≤ 262 137 B |
| B1 | `logs/read.directoryName` 恶意输入 | **闭环** | 10 种输入全部拒绝或规约，零泄漏；junction 被真实路径校验拦住 |
| B2 | `logs/settings` 只读、六项生效值一致 | **闭环** | 伪造 6 种写字段后值不变；六项与构造生效值逐项相等 |
| B3 | `logs/sessions` 只列本项目 + 200 目录规模 | **闭环（性能有风险）** | 跨项目读全部 `session/log-not-found`；200 目录 37 KB / 345–385 ms |
| C | 10 万行翻到 eof + 内存上限量化 | **闭环（数字需订正）** | 生产口径 19 页而非自报 74 页；100 KB×40000 行 = 3906 MiB（UTF-16 约 7.6 GiB） |
| D1 | 过滤只覆盖已加载页的判断 | **需改界面措辞** | 需要标「仅已加载页」；按来源过滤建议自动翻页到 eof |
| D2 | 「已删除」刷新后退回「无文件」 | **可接受但需改文案** | 现状文案在刷新后会说谎，建议改「无文件（或已被清理）」 |
| E1 | `npm test` 对基线 | **闭环** | 工作区 900/897/3，基线复跑 900/897/3，三条失败**同名** |
| E2 | `build-client` 可重复 | **闭环** | 连续两次构建 SHA256 相同；源码还原后一次构建即回到同一产物 |
| E3 | 变异 13 条（亲跑 5 条） | **闭环** | M1 RED(4)、M2/M3/M4/M5 各 RED(1)；`ALL_RESTORED = true` |
| E4 | 21 条用例抽查 5 条 | **闭环** | 5 条都有真实断言，且能被变异打红 |
| F | 四条已知风险复核 | **见 §6** | 1 条已消除、1 条另开卡、1 条必须修、1 条可接受 |

**必改清单（3 条）**：① A4 设置链路断开；② 过滤界面未标「仅已加载页」（含 2000 行后的滚动分页缺口）；③ 「已删除」文案在刷新后会说谎。
**另开卡（2 条）**：④ 内存上限按行不按字节（3906 MiB 量级）；⑤ `logs/sessions` 200 目录 345–385 ms。

---

## 1. A 段：五条范围逐条实跑

### A1 历史浏览器：每个会话目录显示落盘状态

**命令**：`node deliverables/evidence/log-viewer-evidence.mjs`（原脚本是被 GBK 转码过的乱码源文件，直接跑会语法错；本轮先按 UTF-8 复原到 `%TEMP%` 再跑，逻辑一字未改，见附录 1）
**原始输出**（节选 §3）：

```
logs/sessions 返回：serial-log-1(ndjson,43B) serial-log-1~11(ndjson,46B) serial-log-1~2(ndjson,44B)
历史行拆成：serial-log-1~11=archived serial-log-1~2=archived serial-log-1=archived
[PASS] 三个目录分别显示（含 ~11）
  打开 serial-log-1~11 → eleventh
  打开 serial-log-1~2  → second
  打开 serial-log-1    → first
```

**本轮另跑**（`probe-d3-prune.mjs`，自写）：

```
打开前目录 = keep-one,old-one,old-one~2
prune 汇总 = {"ok":true,"deleted":2,"evicted":0,"freedBytes":264,"keptActive":0,"scanned":3,"days":3,"errors":0}
剩余目录 = keep-one
rows = [{"entryKey":"serial:old-one","sessionId":"old-one","directoryName":"old-one",
         "status":{"state":"deleted","bytes":41,"fileKind":null,"directoryName":"old-one","closedAt":null}}]
```

- 三态判定顺序（`HistoryBrowserModel.archiveStatusOf`）正确：Host 有文件 → `archived`；Host 报了目录但无文件 → `none`；Host 没报但界面记过字节 → `deleted`；都没有 → `none`。
- `~n` 按 `directoryIndex` 数字倒序（`~11` > `~2`），与自报一致。
- **与自报一致。结论：闭环。**（`已删除` 的生命周期问题单列 D2。）

### A2 只读查看器

**命令**：`node deliverables/evidence/log-viewer-evidence.mjs` §2，及 `probe-c-paging.mjs` C3/C4

```
全部行：1:boot 2:AT 3:writing 4:agent 5:ok
按来源 rx：1:boot 5:ok
按行号 2-3：2:AT 3:writing
过滤前后的 Host 请求数：1 → 1（客户端过滤，不额外请求）
```

长行（自写 C4）：

```
文件 20489090 B，200 行，每行约 100 KB
第一页原始字节=204888（>maxBytes? false）行数=2 eof=false next=204888
```

UI 侧用例「查看器：行号 + 时间 + 来源 + 全文，长行不截断原文」实测 4000 字长行在 DOM 里 `textOf(cells[1]).length === 4000`；CSS `.dsl-log-msg.dsl-log-clip { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }` —— **看得见截断、复制取原文**，与自报一致。

- 行号与时间戳是独立两列（`grid-template-columns: 56px 88px 42px minmax(0,1fr)`），行号来自文件顺序、不随过滤重排（用例断言 `[2, 3]` 并写明「行号是文件里的，不随过滤重排」）。
- **结论：闭环。**

### A3 面板打开调一次 prune、提示数字与实际删除一致、失败不静默

**命令**：`probe-d3-prune.mjs`（自写，不依赖开发脚本）

```
第 1 次打开：prune 请求 = 1  settings 请求 = 0  sessions 请求 = 2
  prune 汇总 = {"ok":true,"deleted":2,...,"days":3,"errors":0}
  剩余目录 = keep-one
第 2 次打开：prune 请求 = 2  剩余目录 = keep-one
```

- **只清一次**：`HistoryBrowserModel.open()` 里只有一处 `void this.runPrune()`，`runPrune` 有 `#pruneRunning` 防重入；实测打开两次 → 请求 2 次（每次打开一次），符合「面板打开时调一次」。
- **`dryRun=false`**：`{ dryRun: false, days }`（`history-browser-model.js:326`）。
- **提示数字 == 实际删除**：`deleted=2`，磁盘上 `old-one`、`old-one~2` 确实消失，`keep-one` 仍在。
- **失败不静默**：开发脚本 §4 的 `ok=false code=session/scope-required` 原样进快照；UI 侧 `renderPruneNotice` 失败分支输出 `data-dsl-prune="failed"` + `dsl-sheet-error`。本轮变异 M4/M5 均能打红这两条。
- **缺口（并入必改 1）**：`open()` 并发发 `logs/sessions` + `logs/prune`，而 `logs/settings` 只在 `openLogViewer()` 里才读 —— 实测面板打开时 `settings 请求 = 0`，prune 请求里**不带 `days`**，Host 回落到构造值 3。所谓「用配置的 `days`」实际是「用 Host 构造值」，不是「用界面设置值」。
- **结论：闭环（有缺口）。**

### A4 设置项「日志保留天数」改动后下次打开生效 —— **未闭环**

**证据 1：开发自己的 §5 脚本，读源码确认它跑的是什么**

```
生效 1 天：deleted=1，两天前的目录还在？false
[PASS] 改 1 天后下次打开真的删
生效 0 天：deleted=0，五天前的目录还在？true
[PASS] 改 0 后不按天删
```

源码里这两步是：

```js
const one  = new SerialLogArchive({ ..., retentionDays: 1, ... });   // 「1 天」= 新建一个 Host 实例
const r1 = await browser1.runPrune();
const zero = new SerialLogArchive({ ..., retentionDays: 0, ... });   // 「0 天」= 再新建一个 Host 实例
const r2 = await browser2.runPrune();
```

**它验证的是 Host 构造参数，不是「设置项改动后下次打开生效」。** 界面存的 `logRetentionDays` 在这一步完全没有参与。

**证据 2：自写端到端 `probe-a4-setting.mjs`**

场景：Host 构造 `retentionDays=3`，界面设置保存为 `0`，磁盘上有一个 5 天前关闭的会话目录。

```
① 界面设置=0、不读 logs/settings（即 dev 证据脚本 §5 的跑法）：
   下发 payload = {"dshSessionId":"ds-e2e","dryRun":false,"projectKey":"proj-e2e"}
   Host 汇总 deleted = 1 ；目录还在？ false
② 若 days 取「界面设置值 0」：
   下发 payload = {"dshSessionId":"ds-e2e","dryRun":false,"days":0,"projectKey":"proj-e2e"}
   Host 汇总 deleted = 0 ；目录还在？ true
```

**代码层定位**（`client.js` 是构建产物，与 `client-src` 同源，已逐行核对）：

- `client-src/model/history-browser-model.js:322-326`：`days` 只来自 `this.#viewer.getSettings()?.retentionDays`，拿不到就**不带 `days`**（Host 回落到构造值）。
- `client-src/model/serial-log-model.js`：`logRetentionDays` 只出现在 ① 设置草稿校验 ② 保存进 `localStorage` ③ 快照给设置页显示；**没有任何一处把它送进 prune**。
- `client.js:4474-4478` 与源码一致。
- 交叉验证：`git show 70933b5:client-src/lib/settings-helpers.js` 的校验表里没有 `logRetentionDays`，保存后的值在本卡代码里是纯存储、无读者。

**反例（最小复现）**：用户把「日志保留天数」改成 0（想不删）→ 保存成功 → 下次打开历史面板 → 5 天前的目录仍被删掉；界面提示「已清理 1 个过期日志目录（保留 3 天）」，设置页显示「Host 生效值：3 天」，两个数互相矛盾。

**与自报是否一致**：自报 §2.5 记为「通过」，**不一致**。**结论：未闭环。**

### A5 不整份加载

**命令**：`probe-c-paging.mjs`（走 RPC，不经模型）+ 开发脚本 §1（经模型）

```
=== C1. RPC 直读：10 万行翻到 eof（默认页 256 KiB）===
  文件 4788890 B (4.57 MB)
  分页请求数=19 单页最大原始字节=262137 单页最大 base64 字符=349516
  累计解码字节=4788890（等于文件？true） eof=true 末端 offset=4788890 badLines=0
  耗时=223.1 ms RSS=84 → 90.1 MB

=== C3. 模型侧（ArchiveViewerModel 默认 256 KiB 页）===
  请求数=19 pagesLoaded=19 驻留行数=40000 丢弃最旧=60000 maxPageBytes=262137 eof=true
```

三条证据成立：① 每次请求 `maxBytes` 恒定（模型 `#pageBytes` 不可变）；② 单页最大 262 137 B = 整份的 5.5%；③ `nextOffsetBytes` 逐页推进到文件末尾，累计解码字节 = 文件字节。**结论：闭环。**

---

## 2. B 段：三处接口改动的安全实测（本卡最关键）

### B1 `logs/read` 的 `directoryName` 由客户端传入

**命令**：`node probe-b-security.mjs`（自写；真实 `SerialLogArchive` + `createSerialLogRpcHandler`，projectKey 由 Host 侧 `resolveCallerScope` 推导）

| # | 恶意输入 | 返回码 | 读到内容 | 泄漏 |
|---|---|---|---|---|
| 1 | `../sess-b` | `session/validation-failed` | 0 B | 无 |
| 2 | `..\sess-b` | `session/validation-failed` | 0 B | 无 |
| 3 | 绝对路径 `C:\...\outside` | `session/validation-failed` | 0 B | 无 |
| 4 | 盘符前缀 `C:\...\outside` | `session/validation-failed` | 0 B | 无 |
| 5 | UNC `\\localhost\C$\Windows` | `session/validation-failed` | 0 B | 无 |
| 6 | junction `sess-a~3` → 项目外 | `session/log-not-found` | 0 B | 无 |
| 7 | 他项目目录名 `sess-b`（配合 `sessionId: 'sess-a'`） | `session/validation-failed` | 0 B | 无 |
| 8 | 空串 `''` | `session/validation-failed` | 0 B | 无 |
| 9 | 超长 300 字符 | `session/validation-failed` | 0 B | 无 |
| 10 | `sess-a\u0000~2` | `session/validation-failed` | 0 B | 无 |

补充（`probe-b3-sid.mjs`）：`sess-a~2..` / `..sess-a` / `sess-a..` / `sess-a~` / `sess-a~1` / `sess-a~0` / `sess-a~1000` 全部 `session/validation-failed`；`sess-a~002` 是 `session/log-not-found`（形状合法但不存在，不越界）。

**junction 深测**（`probe-b6-junction.mjs`，把 junction 做成下标最大的 `sess-a~999`，让它排在「最新优先」第一位）：

```
sess-a~999 → 拒绝 code= session/log-not-found
sess-a     → ok 内容= "{\"t\":1,\"s\":\"rx\",\"x\":\"IN\\n\"}"
undefined  → ok 内容= "{\"t\":1,\"s\":\"rx\",\"x\":\"IN\\n\"}"
listSessions = sess-a
```

两道闸都成立：形状闸 `logSessionBaseName()` 整名一次匹配（`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?:~[0-9]{1,3})?$`，`~n` 的 n 必须在 2..999）；真实路径闸 `#isVerifiedChild()`（`realpath(target) === join(realpath(projectDir), name)`）——junction 在 Windows 上 `lstat` 是普通目录，只有比真实路径才露馅，实测露馅了。

**跨项目**（`probe-b5-crossproject.mjs`，payload 不带 projectKey）：

```
alpha 看到的目录： sess-a,sess-a~2
alpha 尝试读 sess-b（beta 的会话）：ok= false  code= session/log-not-found  内容= ""
alpha 以 directoryName=sess-b 读 sess-a：ok= false  code= session/validation-failed
beta 读自己的 sess-b：ok= true  内容= "{\"t\":1741593600000,\"s\":\"rx\",\"x\":\"BETA\\n\"}"
sessions 里是否有绝对路径/.. 目录名： false
```

作用域伪造（B4）：payload 声称别的 `projectKey` → `session/validation-failed`（带 `details.claimedProjectKey/derivedProjectKey`）；无 `dshSessionId` 但自带 `projectKey` → `session/scope-required`；未知 `dshSessionId` → `session/scope-required`。

> 口径说明：第 7 行要分两种——`directoryName` 与本会话 `sessionId` 不一致时确实 `validation-failed`（新增参数带来的真实保护）；而同一项目树里别的 sessionId 的目录只要 `sessionId` 传对了本来就能读，这是 `logs/read` 既有语义（按 sessionId 读本项目），不是本卡引入的越权。

**结论：闭环。** 七种恶意输入 + 3 种补充全部拒绝或规约，**零泄漏**；junction 与跨项目都拦住了。

### B2 `logs/settings` 必须只读

**命令**：`probe-b-security.mjs` B2 + `probe-b2-defaults.mjs`

```
返回值：{"retentionDays":3,"fsyncIntervalMs":1000,"maxProjectBytes":2147483648,"compressOnClose":false,"pruneIntervalMs":3600000,"drainTimeoutMs":5000}
伪造后是否变化：否（只读）
与期望值逐项：retentionDays=true maxProjectBytes=true fsyncIntervalMs=true compressOnClose=false pruneIntervalMs=true drainTimeoutMs=true
非默认入参实例（drainTimeoutMs=500 应被退回 5000）：{"retentionDays":7,"fsyncIntervalMs":250,"maxProjectBytes":12345,"compressOnClose":false,"pruneIntervalMs":60000,"drainTimeoutMs":5000}
```

- **只读**：payload 里塞 `logRetentionDays / retentionDays / days / settings{} / patch{} / __proto__{}` 六种伪造写字段，返回值与实例状态都不变（`before === after`）。实现上 `logs/settings` 只读 `archive.settings` 这个 `Object.freeze` 快照，不接任何入参。
- **六项完整**、类型与范围正确。
- **与 Host 实际在用值一致**：无任何入参的实例实测 `{"retentionDays":3,"fsyncIntervalMs":1000,"maxProjectBytes":2147483648,"compressOnClose":true,"pruneIntervalMs":3600000,"drainTimeoutMs":5000}`，与要求逐项相等。B2 输出里 `compressOnClose=false` 是因为我的探针为了读明文传了 `compressOnClose: false`，**不是默认值漂移**。
- 被钳位/回退的值如实反映：`drainTimeoutMs: 500` 构造 → 读到 `5000`（整段退回默认，不是钳到 1000），与自报口径一致。
- **结论：闭环。**

### B3 `logs/sessions` 只列本项目 + 200 目录规模

**只列本项目**：alpha 只看到 `sess-a, sess-a~2`，beta 的 `sess-b` 不在；junction 目录被跳过；无 `dshSessionId` → `session/scope-required`。**不泄漏他项目。**

**200 个目录**（`probe-b-sessions200.mjs`，本地 NTFS）：

```
第 1 轮：条数=200 耗时=385.4 ms JSON 字节=37014
第 2 轮：条数=200 耗时=385.1 ms JSON 字节=37014
第 3 轮：条数=200 耗时=345.1 ms JSON 字节=37014
```

- 响应规模：200 条 / **37 014 B**（单条约 185 B），可接受。
- 耗时：**345–385 ms**。每个目录要 `realpath + lstat(目录) + readFile(meta.json) + lstat(lines.ndjson) + lstat(.gz)`，完全串行，面板打开时是一段 0.35 s 的同步等待，HDD / 杀软实时扫描下会更久。当前真实规模（几十个会话）可接受，**不构成本卡阻塞**。
- **结论：闭环（性能留作另开卡）。**

---

## 3. C 段：分页与内存

**命令**：`probe-c-paging.mjs`（自写，RPC 直读 + 模型侧各一遍）

### C1 10 万行从第一页翻到 eof

| 指标 | 本轮实测（生产默认页 256 KiB） | 开发自报（证据脚本显式 64 KiB 页） |
|---|---|---|
| 文件 | 4 788 890 B | 4 788 890 B |
| 分页请求数 | **19** | 74 |
| 单页最大原始字节 | **262 137** | 65 536 |
| 单页最大 base64 字符 | 349 516 | — |
| 累计解码字节 | 4 788 890（= 文件） | — |
| 峰值驻留行数 | 40 000（丢最旧 60 000） | 40 000 |
| RSS | 84 → 90.1 MB（模型侧 117.8 → 127.4 MB） | 90.9 → 112.4 MB |
| eof / badLines | true / 0 | true / 0 |

**口径订正**：自报的 74 次 / 65 536 B 是证据脚本**自己传了 `pageBytes: 64 KiB`** 的结果；生产代码里 `DEFAULT_VIEWER_PAGE_BYTES = 256 * 1024`、Host `DEFAULT_LOG_READ_MAX_BYTES = 256 * 1024`。真实用户看到的是 **19 页 / 单页 ≤ 262 137 B**。两者都不整份加载，但「74 次」不能当成产品行为写进验收。

### C2 单页上限

```
maxBytes=4194305 → ok=false code=session/validation-failed
maxBytes=4194304 → ok=true 单页=4194266 B
```

`MAX_LOG_READ_BYTES = 4 MiB` 硬上限生效，客户端无法用一个大 `maxBytes` 把整份文件一次拖走。

### C3 「内存上限是 40000 行而不是字节」的量化

```
风险算式：100 KiB 长行 × 40000 行 = 3906 MiB 原始文本
换算：3.81 GiB（JS 字符串按 UTF-16 约再 ×2 → 7.63 GiB）
```

自报 §6.4 举的是「4 KB × 40000 = 160 MB」，**口径偏乐观**：按题面给的 100 KB 长行算是 **3906 MiB**，再按 JS 字符串 UTF-16（每字符 2 B）算是 **7.63 GiB**，浏览器标签页必崩。

但真实可达性受页大小二次封顶：`MAX_PAGE_GROW_BYTES = 4 MiB`、装配器把单行压到 64 KiB 以内，实测 100 KB 长行时一页只放得下 2 行（`第一页原始字节=204888，行数=2`），5 页 12 行 —— 要攒到 40000 行 × 100 KB 得翻 20000 页。所以：**风险真实存在但被 256 KiB 页预算二次压住**，不是「随便就能撑爆」；仍应给 `ArchiveViewerModel` 加累计字节记账（例如 32 MiB 与 40000 行取小），成本约 10 行。**定级：另开卡。**

### C4 坏行计数

```
badLines=1 返回行数=2 内容="...ok-1...\n...ok-2...\n"
```

撕裂写留下的半行被跳过并计数，前后行不受影响，与自报一致。

---

## 4. D 段：两处产品取舍的判断（不改，只给结论）

### D1 过滤只覆盖已加载的页 —— **需要标「仅已加载页」**

1. 用户选「来源 = tx」看到 0 行时，无法区分「整份没有 tx」和「还没翻到」——这两个结论对排障完全相反。
2. 更具体的坑：`MAX_VIEWER_LINES = 40000` 且超出丢最旧。**8 万行的会话翻到 eof 后内存里只剩后 4 万行；此时选「来源 = tx」的结果里，前 4 万行的 tx 已经不在内存，永远不会出现**——这不是「只覆盖已加载页」，而是「只覆盖最后 4 万行」。界面上只有 `dsl-log-viewer-meta` 那行「内存中丢弃最旧 60000 行」暗示。
3. 现状文案：查看器头部只有 `{pages} 页 · {lines} 行`（`logViewerProgress`），**没有一句说「过滤只作用于已加载行」**。自报 §2.2 把代价写进了报告和 README，**没写进界面**。

**建议**：① 必做——过滤生效时在 meta 行加「仅过滤已加载的 N 行」；② 建议——`eof=false` 时选来源过滤自动续拉剩余页（受 40000 行上限约束并提示）；③ 不做——Host 侧按来源裁剪（要改 `logs/read` 契约，冻结范围内）。

### D2 「已按保留期删除」只在同一浏览器会话见过它之后成立 —— **机制可接受，文案必须改**

- 机制没问题：文件已不存在，Host 无从知道它「曾有多大」，界面记 `knownBytes` 是唯一线索；要持久化就得写 `localStorage`，那是另一件事。
- **问题在文案**：`logStatusNone = '无文件'`。刷新后，一个**昨天刚被保留期删掉**的目录会显示成「无文件」——而「无文件」在三态定义里意味着「目录在、但没有日志文件」，两者语义相反，用户会以为日志从来没写成功。
- 同类误导：`pruneDone = '已清理 {deleted} 个过期日志目录'`，而 `deleted` 里包含 `crashed`（崩溃会话按陈旧期清理），说成「过期」不准确。
- **建议**：把 `none` 与「不确定是否曾存在」拆开——刷新后仍未知时显示「无文件（或已被清理）」，只有 Host 明确报了目录才显示「无文件」。纯文案改动，不动契约。

---

## 5. E 段：守门复测（全部本轮自跑，不引用上一轮记录）

### E1 `npm test` 对基线 `70933b5`

**基线副本**（绕开 worktree 限制）：

```powershell
git archive --format=zip -o "$env:TEMP\base70933b5.zip" 70933b5
Expand-Archive "$env:TEMP\base70933b5.zip" -DestinationPath "$env:TEMP\item27-baseline-70933b5"
New-Item -ItemType Junction -Path "$env:TEMP\item27-baseline-70933b5\node_modules" -Target "$PWD\node_modules"
cd "$env:TEMP\item27-baseline-70933b5"
$env:DSH_HOME = "$env:TEMP\item27-dshhome"     # 隔离，不碰真实 ~/.dsh
node --test --test-isolation=none "test/*.test.mjs"
```

**基线副本真实性核对**（防止「基线跑的是工作区代码」这种假证）：

```
87 个 *.test.mjs；host/ 里没有 log-archive.js
基线 host/rpc.js 收到 logs/sessions → {"ok":false,"error":{"code":"serialLog/unknown-endpoint"}}
基线 host/rpc.js 收到 logs/read    → {"ok":false,"error":{"code":"serialLog/unknown-endpoint"}}
基线 host 目录有 log-archive.js 吗： false
基线 rpc.js / serial-service.js 里 logArchive / logs/* 出现次数：0 / 0
```

**结果对比**：

| | 工作区 | 基线 `70933b5` 副本 |
|---|---|---|
| tests | **900** | **900** |
| pass | **897** | **897** |
| fail | **3** | **3** |
| 失败 1 | `architecture: the documented L0 list matches the real core` | 同名 |
| 失败 2 | `locale metadata is complete in English and Chinese and points at the detail document` | 同名 |
| 失败 3 | `docs/DETAIL.md exists and states the read-only port-discovery scope and privacy boundary` | 同名 |

三条失败**逐条同名**，都是既有文档缺失，本卡未触碰。原始输出见证据目录 `npm-test-worktree.txt`、`npm-test-baseline-70933b5.txt`。

**与自报一致**（自报 900/897/3，但坦白「基线数字是引用的」——本轮补上了实测）。数量口径：`900 = 849(基线) + 30(item 26) + 21(item 27)`，30 条来自 `test/log-persist.test.mjs`（实测 30 个 `test(` 声明）。**结论：闭环。**

### E2 `build-client` 可重复 + 产物与源码一致

```
node scripts/build-client.mjs → client.js rebuilt: ui/sheets          （build1）
node scripts/build-client.mjs → client.js generated regions already up to date（build2）

h1 = 4A05DF97859DDB61D8413DD8BB1BB1396C142373A5C95844262376CAF5668221
h2 = 4A05DF97859DDB61D8413DD8BB1BB1396C142373A5C95844262376CAF5668221
stable12 = True
git diff --stat -- client.js → 1077 insertions(+), 4 deletions(-)
```

- 连续两次构建**稳定无 diff**。
- **产物与源码一致**：本轮 5 条变异 + 1 次手工变异，每次改 `client-src/**` 后都重建；全部还原源码后再构建一次，`client.js` SHA256 精确回到变异前的 `4A05DF97…`（变异中一度变成 `B03F3B9F…`），说明构建对源码是**确定性映射**、没有残留。
- `test/client-src-drift.test.mjs`、`test/esp-log-drift.test.mjs` 在全量里通过。**结论：闭环。**

### E3 变异 13 条：本轮亲跑 5 条

**命令**：`node review-mutations.mjs`（**自写**，不复用开发脚本；注入点必须恰好出现一次，跑完 `finally` 写回并复算 SHA256）

```
=== BEFORE SHA256 ===
  client-src/model/archive-viewer-model.js   = 5BCD44D2…92E
  client-src/model/history-browser-model.js  = 957F9E75…3C5
  host/log-archive.js                        = 11180D66…48A
  host/rpc.js                                = D6A75CD6…D2
  client-src/ui/sheets.js                    = BC185493…F67
  client.js                                  = 4A05DF97…221

[M1-分页边界]      变异后 SHA=03A41AED… → RED(4)
    打红: 分页边界 / 拒绝整份加载 / 坏行跳过 / ~n 目录
[M2-坏行]          变异后 SHA=A75D0976… → RED(1)   打红: 坏行跳过
[M3-来源过滤]      变异后 SHA=DCEBF40B… → RED(1)   打红: 过滤：按行号区间与按来源
[M4-prune失败优先] 变异后 SHA=919F7220… → RED(1)   打红: prune 失败（无会话上下文）
[M5-UI失败提示]    变异后 SHA=6C0BD10B… → RED(1)   打红: 界面 · prune 失败如实显示错误

=== AFTER SHA256（还原核对）===
  archive-viewer-model.js same=true   history-browser-model.js same=true
  host/log-archive.js     same=true   host/rpc.js              same=true
  client-src/ui/sheets.js same=true   client.js                same=true
ALL_RESTORED = true
```

- **5/5 全红**，与自报「13/13 全红」中我亲跑的这 5 条一致。其中 V4 我改写成「把 `ok:false` 改成 `ok:true`」，比开发版「`if (false)`」更贴近真实误写。
- **还原核对**：6 个文件 SHA256 全部回到变异前（含构建产物 `client.js`）。
- **诚实声明**：M5 第一次跑判定为 `GREEN(未打红)`，原因是**我的脚本 `expect` 串写成「prune 失败提示」而用例名是「prune 失败如实显示错误」**（子串不匹配），用例本身是红的；订正判定串后 RED(1)。这是评审脚本的一次假阴性，已订正，不构成对开发的指控。

### E4 21 条新增用例抽查 5 条（是否真在跑）

**命令**：`node --test --test-isolation=none test/log-viewer.test.mjs test/log-viewer-ui.test.mjs` → `tests 21 / pass 21`

| 抽查 | 断言实质 | 能否被打红 |
|---|---|---|
| `分页边界：10 万行…` | 真建 10 万行文件（前置断言 `totalBytes > 4 MiB`），逐页断言 `maxBytes <= pageBytes`、`maxPageBytes <= pageBytes + longestLine`、`nextOffsetBytes === totalBytes`、`peakResidentLines <= 40000`、`droppedOldest > 0` | M1 → 红 |
| `坏行跳过` | 文件里真放 2 条坏行，断言 `lines.length === 2`、`badLines === 2`、`index === [1,2]` | M2 → 红 |
| `过滤：按行号区间与按来源` | 5 行 4 种来源，逐次断言过滤结果数组与行号，最后 `host.calls.length === 1`（不额外请求） | M3 → 红 |
| `prune 失败（无会话上下文）` | 真跑 `createSerialLogRpcHandler` + `resolveCallerScope: () => null`，断言 `ok === false`、`code === 'session/scope-required'`、快照同步 | M4 → 红 |
| `界面 · prune 失败如实显示错误` | 走完整 `boot → openHistoryBrowser → renderPanel`，断言 `data-dsl-prune="failed"` 数量为 1、文案含错误码、带 `dsl-sheet-error` 类 | M5 → 红 |

5 条都有真实副作用（建文件、跑 RPC、渲染 DOM 树）与可观测结果，**没有空断言**。唯一提醒：`分页边界` 用的是 64 KiB 页（生产 256 KiB），断言是 `maxBytes <= pageBytes`，**对页大小本身不敏感**；M1 能红是因为请求值与构造值不符。不影响它作为「不整份加载」的守卫。**结论：闭环。**

---

## 6. F 段：已知风险逐条复核

| # | 开发自报 | 复核结论 | 定级 |
|---|---|---|---|
| 1 | 基线数字是引用的（849/3） | 本轮已用 `git archive` 导出基线副本**实测 900/897/3**，三条失败同名；自报的坦白是对的，数字也正确 | **已消除** |
| 2 | 40000 行是按行数的上限 | 属实。量化：100 KiB × 40000 = 3906 MiB（UTF-16 约 7.63 GiB）；但 256 KiB 页预算二次封顶，实测 100 KB 长行一页只放 2 行，攒到 40000 行需 20000 页。自报 §6.4 举的「4 KB × 40000 = 160 MB」口径偏乐观 | **另开卡** |
| 3 | 「已删除」状态不持久，刷新后退回「无文件」 | 机制可接受，但**文案会主动说谎**；且 `pruneDone` 把「崩溃会话清理」也算进「过期日志」 | **必须修（文案）** |
| 4 | 全量连跑时「2 万行滚动 3 秒」偶发失败一次 | 本轮全量两次（基线、工作区）都只有 3 条失败，未复现；该用例是墙钟基准，本卡未触碰 `log-viewport` | **可接受** |
| 5 | （本轮新增）`logs/sessions` 200 目录 345–385 ms | 串行 `realpath + lstat + readFile` × 200，面板打开时同步等待 0.35 s | **另开卡** |
| 6 | （本轮新增）面板打开时 prune 早于 `logs/settings` | 实测 `settings 请求 = 0`，prune 的 `days` 走 Host 构造值；与 A4 缺陷叠加会真删 | **必须修（并入必改 1）** |

---

## 7. 必改清单

| # | 问题 | 证据 | 建议修法 |
|---|---|---|---|
| 1 | **A4 未闭环**：设置项「日志保留天数」存进 `localStorage` 后**没有任何读者**；面板打开时的 prune 只取 Host 生效值，取不到就不带 `days`（Host 回落构造值） | `probe-a4-setting.mjs`：界面设 0、Host 3，5 天前目录仍被删（`deleted=1`）；`git show 70933b5:client-src/lib/settings-helpers.js` 无此键 | 二选一并写清语义：① 让 `runPrune()` 的 `days` 取 `settings.logRetentionDays`（界面值），Host 值只用于显示；② 或把该设置做成真正下发到 Host 的配置（需新 RPC，超出本卡冻结范围）。另需**补一条端到端用例**：改设置 → 重开面板 → 断言 prune 收到该值 |
| 2 | 过滤只覆盖已加载页，界面无任何提示；丢最旧后过滤只覆盖最后 4 万行 | §D1 | 查看器 meta 加「仅过滤已加载 N 行」；`eof=false` 时选来源过滤自动续拉 |
| 3 | 「无文件」与「已删除」刷新后混淆；`pruneDone` 把崩溃清理算作「过期」 | §D2 | 文案拆三态：`无文件（或已被清理）` / `无文件` / `已删除 · 原 X`；`pruneDone` 区分「过期」与「崩溃会话」 |

## 8. 另开卡

| # | 问题 | 数据 |
|---|---|---|
| 4 | `ArchiveViewerModel` 内存上限按行不按字节 | 100 KiB × 40000 = 3906 MiB（UTF-16 7.63 GiB）；建议加 32 MiB 累计字节上限 |
| 5 | `logs/sessions` 200 目录串行扫盘 345–385 ms | 37 KB 响应可接受；建议 ≤8 并发，顺带把 `realpath` 提到项目级只算一次 |

---

## 附录：本轮复跑方式

```powershell
cd C:\Users\Administrator\orca\workspaces\dsh-io-workbench\log-persist
$e = "C:\Users\Administrator\AppData\Local\Temp\dsh-SeRRNO\item27-review-evidence"

# 0) 基线副本（只读 70933b5，不建工作区/分支）
git archive --format=zip -o "$env:TEMP\base70933b5.zip" 70933b5
Expand-Archive "$env:TEMP\base70933b5.zip" -DestinationPath "$env:TEMP\item27-baseline-70933b5"
New-Item -ItemType Junction -Path "$env:TEMP\item27-baseline-70933b5\node_modules" -Target "$PWD\node_modules"
cd "$env:TEMP\item27-baseline-70933b5"; $env:DSH_HOME="$env:TEMP\item27-dshhome"
node --test --test-isolation=none "test/*.test.mjs"      # 900 / 897 / 3

# 1) 工作区全量
cd C:\Users\Administrator\orca\workspaces\dsh-io-workbench\log-persist
node --test --test-isolation=none "test/*.test.mjs"      # 900 / 897 / 3

# 2) 新增 21 条
node --test --test-isolation=none test/log-viewer.test.mjs test/log-viewer-ui.test.mjs   # 21 / 21

# 3) 构建可重复
node scripts/build-client.mjs; node scripts/build-client.mjs

# 4) 本轮自写探针（全部只写 %TEMP%）
node "$e\probe-b-security.mjs"            # B1/B2/B3/B4
node "$e\probe-b5-crossproject.mjs"       # 跨项目隔离
node "$e\probe-b6-junction.mjs" $PWD      # junction 越界
node "$e\probe-b-sessions200.mjs"         # 200 目录规模
node "$e\probe-b2-defaults.mjs"           # 六项默认生效值
node "$e\probe-c-paging.mjs"              # C1–C5
node "$e\probe-a4-setting.mjs"            # A4 反例
node "$e\probe-d3-prune.mjs"              # A3 面板打开只清一次
node "$e\review-mutations.mjs"            # 5 条变异 + SHA256 还原

# 5) 真实日志目录前后核对（必须都是 False）
Test-Path "$env:USERPROFILE\.dsh\logs"                     # False
Test-Path "$env:TEMP\item27-dshhome\logs"                  # False
```

**本轮全程没有新建工作区或分支**；所有写盘/删盘实验只在 `%TEMP%`（`dsh-SeRRNO\item27-*`）里做；结束时 `Test-Path` 对真实 `~/.dsh/logs` 与隔离 `DSH_HOME/logs` **均为 False**；工作区 `git status` 与评审开始时一致（只有开发者的改动，评审未改任何源码；变异脚本已把 6 个文件还原并核对 SHA256）。

### 附录 1：开发证据脚本本身的一个小问题

`deliverables/evidence/log-viewer-evidence.mjs` 在仓库里是**被 GBK 转码过的乱码**（直接 `node` 跑会语法错 / 输出乱码）。本轮把源文件按 UTF-8 复原后跑通（`%TEMP%` 副本，逻辑一字未改）。建议开发者提交前确认文件编码，否则别人复跑拿到的是一堆问号。
