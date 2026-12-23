# U-log-persist-retention · item 27 界面消费返工 —— 第二轮复核报告

- 复核对象：`deliverables/U-log-persist-retention-item27界面返工报告.md`（开发自报三条必改闭环）
- 对照：`deliverables/U-log-persist-retention-item27评审报告.md`（第一轮退回的三条）
- 工作区：`C:\Users\Administrator\orca\workspaces\dsh-io-workbench\log-persist`（分支不动、未提交改动保持原样）
- 基线：`70933b5`（`git archive` 导出副本跑，与第一轮同法）
- 环境：Windows / NTFS / Node v24.15.0；所有写盘/删盘实验只在 `%TEMP%`（`dsh-…\rev2*`）
- 本轮自写探针与原始输出：`deliverables/evidence/item27-review2/`（**不复用开发脚本**）

**结论速览**

| 必改 | 验收点 | 结论 |
|---|---|---|
| 1 · A4 保留天数链路 | 界面 → payload `days` → Host 生效 | **未闭环**：主链路（场景 1、2）真通了，但**场景 3「设置读不到时不下发 days」不成立**——存储被清空/不可读/值非法时下发的是**前端默认 3**，把 Host 的 30 天策略覆盖掉，5 天前的目录照样被删，界面还出现「Host 生效值：30 天」与「按 3 天保留」自相矛盾且无任何交代 |
| 2 · 两条范围提示可见 | 过滤范围 / 驻留上限 | **闭环**：两条都在真实 `client.js` 渲染树里各 1 条、文案正确、N 与已加载行数一致、CSS 可见；变异 R4/R5/R4b/R5b 全红 |
| 3 · 删除原因不许混淆 | 四态 / 三原因 / 跨进程 | **部分闭环**：四态、汇总口径、跨进程台账都真做对了；但**逐目录显示的原因会错**（配额顺序分配，实测 4 个目录里 3 个标错、另一组两个原因直接互换）——这仍是「删除原因混淆」 |

守门：`npm test` 工作区 **908 / 905 / 3**，基线副本 **849 / 843 / 6**，实质失败**逐条同名**（开发自报基线 845/4 少算 2 条 `.git` 伪影）；`build-client` 两次 SHA256 相同 `E0EB3B85…D419D5`；冻结契约逐项未变；回归 A1/A2/A5/B 全绿且安全校验没有放松；「2 万行滚动」性能用例单独 3 次 + 全量 1 次全绿，**未复现**。

**建议：暂不收盘。** 两条必改见 §6。

---

## 1. 必改 1（第一轮阻断项）· 保留天数是否真的接通

### 1.1 我跑的链路（不新建第二个 Host、不手造请求）

`localStorage` 设置 → `SerialLogSettingsStore` → 真实 `SerialLogModel.readRetentionDays` → `runPrune()`
→ 真实 `createSerialLogRpcHandler('logs/prune')` → 真实 `SerialLogArchive.prune()`。

探针在**两处**抄数：RPC 边界抄「界面真正发出去的 payload」，`archive.prune` 入口抄「Host 真正收到的 days」，再核对磁盘目录清单。

**命令**：`node %TEMP%\rev2\rev-a4.mjs`（原始输出 `rev-a4-output.txt`）

### 1.2 场景 1：界面设 0、Host 构造值 3

```
清理前目录 = ["five-days","today","two-days"]     （5 天前 / 2 天前 / 当天，都已收尾）
1A 下发的 payload = {"dryRun":false,"days":0,"scopeLevel":"project","dshSessionId":"ds-rev"}
1A Host 收到的 days = 0
1A Host 汇总 = {"ok":true,"deleted":0,"expired":0,"evicted":0,"crashed":0,"freedBytes":0,"keptActive":0,"scanned":3,"requestedDays":0,"days":0,"errors":0}
1A 清理后目录 = ["five-days","today","two-days"]
   five-days 还在 = true；two-days 还在 = true；today 还在 = true
```

**对照（同一份磁盘、同一个 Host 构造值 3，只有 payload 有无 `days` 不同）**

```
对照 A · 不下发 days（把 readRetentionDays 置成「读不到」）：payload = {"dryRun":false}
     payload 里有 days 键 = false；Host 收到的 days = undefined
     Host 汇总 deleted = 1；5 天前目录还在 = false
对照 B · 真实链路里存储被清空：payload = {"dryRun":false,"days":3,...}；deleted = 1；目录消失
```

**结论：闭环**（`days=0` 真的下发并真的生效；同样的磁盘、同样的 Host 配置，不发 `days` 时按 3 天删掉 5 天前的目录，「差别来自下发」成立）。
**与自报一致**（自报 §1.3 的 `days=0 / deleted=0 / 5 天前保留` 与我的 1A 完全对上）。
**但注意**：真实链路里根本跑不出「不带 days」这一形态——存储清空时下发的是前端默认 `days:3`（下条）。

### 1.3 场景 2：界面设 1

```
清理前目录 = ["three-days","today","two-days"]
下发的 payload = {"dryRun":false,"days":1,...}；Host 收到的 days = 1
Host 汇总 = {"deleted":2,"expired":2,"evicted":0,"crashed":0,"freedBytes":340,"scanned":3,"days":1}
清理后目录 = ["today"]
实际消失的目录 = ["three-days","two-days"]
[对账] deleted=2 与实际消失 2 个逐个一致 = true；当天目录还在 = true
```

**结论：闭环**（Host 构造 30 天被界面下发的 1 天覆盖；删的目录与 `deleted` 逐个对得上；`expired=2 / crashed=0` 分类也对）。

### 1.4 场景 3：设置项读不到 —— **未闭环**

**命令**：`node %TEMP%\rev2\rev-a4.mjs`（场景 3 段）+ `node %TEMP%\rev2\rev-empty.mjs`

| 情形 | 界面读出的值 | 下发的 payload | Host 收到 | 5 天前目录（Host 构造 30 天） |
|---|---|---|---|---|
| 3a 存储被清空（从没存过这项） | 3 | `{"dryRun":false,"days":3,…}` | 3 | **被删** |
| 3b 存储只剩别的键 | 3 | `{"dryRun":false,"days":3,…}` | 3 | **被删** |
| 3c `localStorage.getItem` 抛异常（隐私模式/被禁） | 3 | `{"dryRun":false,"days":3,…}` | 3 | **被删** |
| 3d 存的值非法（`"abc"`） | 3 | `{"dryRun":false,"days":3,…}` | 3 | **被删** |

界面侧（`rev-empty.mjs`，真实 `client.js` 面板渲染）：

```
下发的 payload = {"dryRun":false,"days":3,"scopeLevel":"project","dshSessionId":"ds-rev"}
Host 汇总 = {"deleted":1,"expired":1,...,"days":3}
设置框显示的值 = 3
生效值提示 = 「Host 生效值：30 天（0 = 不按天删，仍受容量上限约束）」
prune 提示   = 「已清理日志：保留期到期 1 个，释放 167 B。按 3 天保留。」
界面上是否交代「这是默认值 / 读不到你的设置」= false
```

**反例（最小复现）**：绕过 Host 用环境变量配了 30 天保留 → 用户清了浏览器站点数据（或换了浏览器配置、隐私模式）→ 打开历史面板 → 3 天以上的日志当场被删；同一屏上一边写「Host 生效值：30 天」，一边写「按 3 天保留」，**没有任何一句解释这两个数为什么不一致**。

**根因**（代码位置）：`SETTINGS_DEFAULTS.logRetentionDays = 3`（`client-src/lib/settings-constants.js`）→ `SerialLogSettingsStore.load()` 用默认值合并，**存储里没有这个键时返回 3** → `SerialLogModel` 的 `readRetentionDays()` 拿到整数 3 → `runPrune()` 必然下发 `days:3`。也就是说 `HistoryBrowserModel.#readRetentionDays()` 里「读不到就返回 null」这一支在真实产品里**永远走不到**（只有测试里手工把 source 置空才走得到）。

**与自报是否一致**：自报 §1.1「读不到用户设置时不下发 `days`（不是猜默认值）」、README「读不到就不带 `days`」**与实测不符**。开发用例 `item27 · 客户端没有猜天数`（`test/log-viewer.test.mjs:594`）构造的是「没有设置源」的模型，**没有走真实 `SerialLogModel` + 真实 settings store**，所以测不到这一支；我的变异 R3 打红它只能说明那条结构性用例本身有效，不能说明产品行为。

### 1.5 必改 1 的变异（亲跑）

| 变异 | 做法 | 结果（打红的用例） |
|---|---|---|
| R1 | `runPrune` 不再下发 `days`（恒 `{dryRun:false}`） | **RED(3)**：A4 设 0 / A4 设 1 / 用户设置优先 7 |
| R2 | `readRetentionDays` 恒返回 3 | **RED(2)**：A4 设 0 / A4 设 1 |
| R3 | 没有设置源时猜默认 3 | **RED(1)**：客户端没有猜天数 |

命令：`node %TEMP%\rev2\mut-runner.mjs`（输出 `mut-output.txt`）。

---

## 2. 必改 2 · 两条范围提示必须可见

**命令**：`node %TEMP%\rev2\rev-ui.mjs`（A 段；真实 `client.js` + `renderPanel`，数据侧接真实归档）

```
big 文件字节 = 1911294；行数 = 40050
分页请求数 pagesLoaded = 8；已加载行数 loadedLines = 40000；丢弃最旧 droppedOldest = 50；单页最大原始字节 = 262140；eof = true

无过滤时：过滤提示 0 条 / 覆盖提示 1 条        （条件渲染，不是常驻噪声）
过滤 source=rx 后：
  节点 p.dsl-log-viewer-warning 文本 =「过滤只作用于已加载的 40000 行，更早的内容还没读进来；继续往下翻会自动按同一条件筛。」
  节点 p.dsl-log-viewer-warning 文本 =「仅显示最近 40000 行（已丢弃更早的 50 行）；更早的内容请在文件里查看。」
[校验] 两条都出现在整块面板文本里 = true / true
[校验] 过滤提示里的 N 与 loadedLines 一致 = true
[校验] 类 .dsl-log-viewer-warning 在面板 CSS 里 = true；未被 display:none 藏起 = true
CSS 片段：.dsl-log-viewer-warning { margin:2px 0 4px; padding:3px 8px; border-left:3px solid var(--dsl-warn); background:var(--dsl-warn-soft); color:var(--dsl-warn-ink); font-size:11px; line-height:1.5; }
```

- 两条都是渲染树里的 `<p class="dsl-log-viewer-warning">`，带 `data-dsl-log-viewer-filter-scope` / `data-dsl-log-viewer-coverage`，**不是控制台/日志**；文案来自 i18n（中/英各一份）。
- **结论：闭环。**

**变异（亲跑）**

| 变异 | 做法 | 结果 |
|---|---|---|
| R4 | 过滤提示不渲染（`false && view.filterActive`） | **RED(1)**：查看器：过滤生效时必须提示 |
| R5 | 覆盖提示不渲染（`false && view.coverageLimited`） | **RED(1)**：撞到 40000 行上限时必须提示 |
| R4b | 过滤提示改成只在控制台输出（`console.log` 后返回 null） | **RED(1)**：同 R4 那条 |
| R5b | 覆盖提示改成只在控制台输出 | **RED(1)**：同 R5 那条 |

> 诚实记录：R5b 第一次跑是我自己的脚本块定位串写错（替换后 `sheets.js` 语法坏掉），导致 13 条 UI 用例全红——那是**无效证据**；改成整块精确替换后重跑，红的是 1 条目标用例（`mut-r5b-output.txt`）。

---

## 3. 必改 3 · 删除原因不许混淆

### 3.1 四态（真实 Host，`node %TEMP%\rev2\rev-ledger.mjs states …`）

```
with-file  state=archived   「有文件 · 220 B with-file 查看完整日志」
empty      state=none       「无文件 empty」
gone-1     state=deleted    「保留期到期已删除 · 原 4.0 KB gone-1」
never-seen state=unrecorded 「无记录 never-seen」
出现的状态集合 = ["archived","deleted","none","unrecorded"]
```

**结论：四种状态互不顶替，闭环。**

### 3.2 `pruneDone` 的口径（崩溃残留不再算「过期」）

真实 prune（保留期 1 个 + 容量 2 个 + 崩溃 1 个）：

```
Host 汇总 = {"deleted":4,"expired":1,"evicted":2,"crashed":1,"freedBytes":1087,...}
prune 提示 = 「已清理日志：保留期到期 1 个 · 容量超限淘汰 2 个 · 崩溃残留清理 1 个，释放 1.1 KB。按 3 天保留。」
是否还出现「过期日志目录 4」这类合并口径 = false
```

**结论：闭环**（`deleted = expired + evicted + crashed` 恒等；崩溃残留不再被算成过期）。

### 3.3 跨进程（两个独立 node 进程，共享同一份 storage 文件）

**命令**：`node rev-ledger.mjs write <storage.json> <root>` → `node rev-ledger.mjs read <同一个 storage.json> <root>`

```
[进程] pid=18476 mode=write        seed 后 lines.ndjson = 2060 B
       Host 汇总 = {"deleted":1,"expired":1,"evicted":0,"crashed":0,"days":3}
       目录还在？= false
       storage 文件里的台账 = {"serial-log-1":{"reason":"retention","bytes":2060,"sessionId":"serial-log-1","at":…}}
[进程] pid=47236 mode=read         （全新 boot，真实 client.js 面板渲染；logs/sessions = {}）
       台账（本进程从 storage 读回）= {"serial-log-1":{"reason":"retention","bytes":2060,…}}
       渲染行 state=deleted 文本=「保留期到期已删除 · 原 2.0 KB serial-log-1」
```

台账**不落盘**时（同一份 storage 去掉台账键，pid=57144）：

```
台账 = {}；渲染行 state=unrecorded 文本=「无记录 serial-log-1」     ← 退化成「无记录」，没有错标成「无文件」
```

**结论：闭环**，且与自报的「保留期到期已删除 · 原 2.0 KB」逐字一致。

### 3.4 **逐目录的原因会标错 —— 未闭环**

原因只能来自 Host 汇总的三个数（`deleted/evicted/crashed` 是**计数**，不带目录名），界面按「崩溃 → 容量 → 保留期」的剩余额度、照 `logs/sessions` 的列表顺序（`createdAt` 倒序）逐个分配。顺序一变就错。

**实测 A**（`rev-ui.mjs` B 段，真实 prune：保留期 1 + 容量 2 + 崩溃 1）：

| 目录 | 磁盘上的真实原因 | 界面逐目录显示 |
|---|---|---|
| `ret-old`（`closedAt` 5 天前） | **保留期到期** | 「崩溃残留已清理 · 原 100 B」❌ |
| `crash-old`（未收尾 + mtime 5 天前） | **崩溃残留** | 「容量超限被淘汰 · 原 100 B」❌ |
| `keep-a`（容量淘汰） | 容量淘汰 | 「容量超限被淘汰 · 原 200 B」✅ |
| `keep-b`（容量淘汰） | 容量淘汰 | 「保留期到期已删除 · 原 200 B」❌ |

**实测 B**（`rev-ui.mjs` C 段，只有两个原因，直接互换）：

```
Host 汇总 = {"deleted":2,"expired":1,"evicted":0,"crashed":1}
台账 = {"a-ret":{"reason":"crash"},"z-crash":{"reason":"retention"}}
    a-ret   「崩溃残留已清理 · 原 120 B a-ret」        ← 真实是保留期到期
    z-crash 「保留期到期已删除 · 原 120 B z-crash」    ← 真实是崩溃残留清理
```

**结论：未闭环。** 汇总那一行（`pruneDone`）是对的，但用户点开的是**某一个目录**——那一行写着「崩溃残留已清理」，实际是按保留期删的，和第一轮点名的「无文件/已删除互相顶替」是同一类错：界面在替 Host 编一个它并不知道的原因。开发自报只展示了「三类原因都出现」（多重集正确），没有验证「每个目录的原因对不对」。

**修法（不动既有契约，只加字段）**：`logs/prune` 汇总里新增 `removed: [{directoryName, reason}]`（Host 在 `#pruneDirectory` 里删哪个就知道哪个），界面直接照抄；在拿到这个字段之前，逐目录只许显示「已删除（原因见本次清理汇总）」，不许编原因。

### 3.5 必改 3 的变异（亲跑）

| 变异 | 做法 | 结果 |
|---|---|---|
| R6 | `expired = deleted - evicted`（崩溃算进过期） | **RED(1)**：prune 提示按删除原因分开报 |
| R6b | `expired = deleted - crashed`（容量算进过期） | **RED(1)**：同上 |
| R7 | 台账不再优先记 `crash`（`if (false)`） | **RED(1)**：删除原因分三类 |
| R8 | 台账不落盘（`#deletedLedger = null`） | **RED(3)**：跨刷新仍分得清 / 删除原因分三类 / 台账无原因 |
| R9 | 「无记录」写成「无文件」（`unrecorded`→`none`） | **RED(4)**：两条「无记录」用例 + 四态 + 三类原因 |
| R10 | 「已删除」写成「无文件」（`deleted`→`none`） | **RED(3)**：跨刷新 / 删除原因分三类 / 台账无原因 |

**注意**：R6/R6b/R7 只能打红**汇总**那条用例；**逐目录标错**没有任何用例守着（用例只断言原因的多重集），这正对应 §3.4 的缺口。

---

## 4. 守门与回归

### 4.1 `npm test`：工作区 vs 基线 `70933b5`

```powershell
# 基线副本（只读导出，不建工作区/分支）
git archive --format=zip -o "$env:TEMP\rev2-base.zip" 70933b5
Expand-Archive … -DestinationPath "$env:TEMP\rev2-baseline-70933b5"
New-Item -ItemType Junction -Path "$env:TEMP\rev2-baseline-70933b5\node_modules" -Target "$PWD\node_modules"
cd "$env:TEMP\rev2-baseline-70933b5"; $env:DSH_HOME="$env:TEMP\rev2-dshhome-baseline"; npm test
# 工作区
cd <workspace>; $env:DSH_HOME="$env:TEMP\rev2-dshhome-ws"; npm test
```

| 树 | tests | pass | fail | 失败项 |
|---|---|---|---|---|
| **工作区** | **908** | **905** | **3** | `architecture: the documented L0 list…` / `locale metadata…` / `docs/DETAIL.md…` |
| **基线副本** | **849** | **843** | **6** | 同上 3 条 **+ 3 条 `.git` 伪影** |

基线副本具体的 3 条伪影（归档副本没有 `.git`）：

```
✖ .gitattributes 对产物与源码文本真实生效（text + eol=lf）
✖ 每个被跟踪文本文件都被钉住（text + eol=lf），二进制被标成 binary
✖ 被跟踪的文本文件在仓库里存的就是 LF（挡住 CRLF 与单 CR 入库）
```

- 这三条在**真实工作区**是绿的（工作区只有 3 条失败，就是那三条文档/架构缺失）；基线副本里它们依赖 `git ls-files`，没有 `.git` 必然失败。
- **实质失败逐条同名**：`architecture:` / `locale metadata` / `docs/DETAIL.md` 完全一致，本轮没有带出新失败。
- 数差对账：908 − 849 = **59** = `test/log-persist.test.mjs` 30 + `test/log-viewer.test.mjs` 16 + `test/log-viewer-ui.test.mjs` 13（实测 `^test(` 计数 30 / 16 / 13；测试文件 87 → 90）。
- **与自报不一致（订正项）**：开发自报基线 **845 / 4**（「只多一条伪影」），我实测 **843 / 6**——伪影是 3 条不是 1 条。结论方向不变，但那一行的数字要改。
- 原始输出：`item27-review2/npm-test-workspace.txt`、`item27-review2/npm-test-baseline.txt`。

### 4.2 `build-client` 可重复 + 产物与源码一致

```
node scripts/build-client.mjs  → client.js generated regions already up to date
node scripts/build-client.mjs  → client.js generated regions already up to date
h1 = E0EB3B856A8965B603B0CCC1427B39CFD8B1E796169D08992066BCDBE2D419D5
h2 = E0EB3B856A8965B603B0CCC1427B39CFD8B1E796169D08992066BCDBE2D419D5  same = True
```

- 与自报 `E0EB3B85…D419D5` **一致**；两次「already up to date」说明工作区 `client.js` 与 `client-src` 本来就同步。
- 另：全量里 `client.js generated regions match their client-src sources` **绿**；13 次变异每次都重建、还原后 `client.js` SHA256 精确回到 `E0EB…`。

### 4.3 回归抽查（A1 / A2 / A5 / B）

**命令**：`node %TEMP%\rev2\rev-regress.mjs`

```
A1  logs/sessions = ["serial-log-1(ndjson,43B)","serial-log-1~11(ndjson,46B)","serial-log-1~2(ndjson,44B)"]
    历史行拆成 = ["serial-log-1~11=archived","serial-log-1~2=archived","serial-log-1=archived"]
    打开 ~11 → {"x":"eleventh\n"}；打开 ~2 → {"x":"second\n"}；打开主目录 → {"x":"first\n"}
A2/A5 文件 4788895 B；分页请求 19；单页最大 262140 B（= 5.47%）；累计解码 = 文件字节 = true；eof = true；badLines = 0
B1  10 种恶意 directoryName：全部 session/validation-failed，拒绝 10/10，零泄漏
    directoryName 属于别的 sessionId（拿 sess-b 身份要 sess-a~2）→ session/validation-failed
    ~2 目录用真实 sessionId 读 → ok（界面「查看完整日志」就是这么发的）
    alpha 读 beta 的会话 → session/log-not-found；beta 读自己 → ok
    maxBytes = 4 MiB + 1 → session/validation-failed
B2  logs/settings 六种伪造写字段后值不变 = true；六项 = retentionDays 3 / fsyncIntervalMs 1000 /
    maxProjectBytes 2147483648 / compressOnClose true / pruneIntervalMs 3600000 / drainTimeoutMs 5000
B3  dsh-a 只看到 ["serial-log-a"]；dsh-b 只看到 ["serial-log-b"]；无 dshSessionId → session/scope-required；
    伪造 projectKey → session/validation-failed
```

- **安全校验没有被改松**：新增的 `directoryName` 参数受三道闸（形状闸 `isSafeLogSegment` + `logSessionBaseName(directoryName) === sessionId` 归属闸 + `#isVerifiedChild` 真实路径闸 + `meta.sessionId` 复核），实测 10/10 恶意输入与跨会话、跨项目全部拒绝。
- **台账没有引入新的读取面**：`SerialLogDeletedLedger` 只写 `localStorage`（`dsh.serial-log.deleted-log-ledger.v1`），RPC 端点仍是 `logs/sessions|read|prune|settings` 四个，没有新增端点。
- **结论：闭环。**

> 过程中我自己的一个假阴性：第一次 `rev-regress.mjs` 里给 `~n` 目录写 `meta.json` 时把 `sessionId` 写成了带 `~11` 的目录名，导致「打开 ~11 → session/log-not-found」。核对 `host/log-archive.js` 的注释（「`meta.json` 里的 `sessionId` 仍是真实 id」）后改成真实 id，三条目录都能读——**这是我探针的数据构造错误，不是产品缺陷**，已订正并重跑。

### 4.4 冻结契约逐项

| 契约 | 核对方式 | 结果 |
|---|---|---|
| `lines.ndjson` 行格式 | 真开一次 writer、写 4 行后 dump | 每行恰 `t/s/x` 三个键；`x` 以 `\n` 结尾 ✔ |
| `meta.json` 格式 | 同上 | 键恰为 `sessionId/kind/path/baudRate/createdAt/closedAt` ✔ |
| `logs/read` 返回字段含义 | 10 万行分页 | 字段恰为 `{bytes,eof,badLines,nextOffsetBytes}`；`bytes` base64 原始字节、`eof` 到位即 true、`badLines` 计坏行、`nextOffsetBytes` 逐页推进 ✔ |
| `logs/prune` 返回字段 | 真实调用后 dump 键集 | 既有 13 项一个不少，**新增 `crashed` 一项**（崩溃会话分项），既有字段语义不变（`deleted` 仍含容量淘汰与崩溃清理） ✔ |
| 六个默认值 | 无环境变量/无入参实例的 `logs/settings` | 3 / 1000 / 2147483648 / true / 3600000 / 5000，逐项相等 ✔ |
| 「只允许加字段」 | 客户端 `prune` 快照多出 `expired/requestedDays`，Host 汇总多出 `crashed`，客户端设置对象多出 `logRetentionDays` | 都是新增，没有改既有键的含义 ✔（但 `logRetentionDays` 默认 3 **正是 §1.4 缺陷的来源**） |

### 4.5 「既有滚动性能用例偶发」

```powershell
node --test --test-isolation=none test/log-render-budget.test.mjs   # 连跑 3 次
```

| 次数 | tests/pass/fail | 「2 万行连续滚动 3 秒：单帧 ≤ 8ms」 |
|---|---|---|
| 1 | 26 / 26 / 0 | ✔ 54.1 ms |
| 2 | 26 / 26 / 0 | ✔ 49.6 ms |
| 3 | 26 / 26 / 0 | ✔ 52.5 ms |
| 全量 `npm test` 1 次 | 908 / 905 / 3 | ✔（不在 3 条失败里） |

- 本卡 diff **没有触碰**视口/渲染热路径：`client-src/lib/panel-css.js` 只**新增**规则（`git diff` 无删除行），`client-src/ui/panel.js` 只多挂一个 `renderLogViewer` sheet。
- **判断：既有时间敏感用例的抖动，不是本卡引入。**（1 次 13.09 ms 的偶发我没复现到，4 次全绿。）

---

## 5. 本轮没动源码、环境干净

- 变异脚本 13 条逐条「注入 → 重建 → 跑用例 → 写回 → 再重建」，末尾核对 `ALL_RESTORED = true`，`client.js` 回到 `E0EB3B85…D419D5`；`git status` 与开工时**逐项一致**（仍只有开发者的改动 + 未跟踪文件）。
- 真实日志目录前后都是 False：`~/.dsh/storages/io-workbench/logs` = False、`~/.dsh/logs` = False、隔离 `DSH_HOME/logs` = False。
- 全部写盘/删盘只发生在 `%TEMP%`（`rev2*` 与 `rev2-a4-* / rev2-ui-* / rev2-rg-* / rev2-fmt-* / rev2-empty-* / rev2-logs-root`），结束都已删掉。

---

## 6. 必改清单（本轮）

| # | 问题 | 证据 | 建议修法 |
|---|---|---|---|
| 1 | **场景 3 未闭环**：设置项读不到（存储清空/不可读/值非法）时下发**前端默认 3**，覆盖 Host 的配置；界面同时显示「Host 生效值 30 天」和「按 3 天保留」却不解释 | `rev-a4-output.txt` 场景 3a–3d；`rev-empty-output.txt` | `readRetentionDays` 改读**原始存储键**：键不存在/值非法 → `null`（不下发 days），设置框留空并写「未设置，按 Host 生效值」；补一条**真实链路**用例（清空 storage → payload 无 `days`，Host 构造 30 → 5 天前目录保留）；同步修 README 那两句 |
| 2 | **逐目录删除原因会标错**：Host 只回计数，界面按配额顺序猜，实测 4 个里 3 个错、另一组两原因互换 | `rev-ui-output.txt` B/C 段 | `logs/prune` 汇总**新增** `removed: [{directoryName, reason}]`（只加字段），界面照抄；未拿到前逐目录只显示「已删除（原因见本次清理汇总）」，不许编原因；补一条「同一批里三种原因各一个目录、逐个断言原因」的用例 |
| 3 | 自报基线数字 `845 / 4` 与实测 `843 / 6` 不符（少算 2 条 `.git` 伪影） | §4.1 | 报告数字订正；结论仍成立 |

---

## 附录 · 复跑方式

```powershell
cd C:\Users\Administrator\orca\workspaces\dsh-io-workbench\log-persist
$e = Join-Path $env:TEMP 'rev2'
# 必改 1（含场景 3 反例与三种对照）
node "$e\rev-a4.mjs"; node "$e\rev-empty.mjs"; node "$e\rev-control.mjs"
# 必改 2 + 必改 3（提示可见性 / 三原因 / 逐目录归属）
node "$e\rev-ui.mjs"
# 必改 3 跨进程（三个独立进程，共享同一 storage 文件）
node "$e\rev-ledger.mjs" write "$env:TEMP\st.json" "$env:TEMP\logsroot"
node "$e\rev-ledger.mjs" read  "$env:TEMP\st.json" "$env:TEMP\logsroot"
node "$e\rev-ledger.mjs" read-no-ledger "$env:TEMP\st2.json" "$env:TEMP\logsroot"
node "$e\rev-ledger.mjs" states "$env:TEMP\st2.json" "$env:TEMP\logsroot"
# 回归 + 冻结契约
node "$e\rev-regress.mjs"; node "$e\rev-format.mjs"
# 变异（13 条，自动还原并核对 SHA256）
node "$e\mut-runner.mjs"; node "$e\mut-r5b.mjs"
# 守门
npm test
node --test --test-isolation=none test/log-render-budget.test.mjs   # ×3
node scripts/build-client.mjs; node scripts/build-client.mjs
```
