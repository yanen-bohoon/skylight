# U-log-persist-retention · item 27 界面返工二 —— 终审确认报告（第三轮）

- 终审对象：`deliverables/U-log-persist-retention-item27界面返工二报告.md`（返工二：两条被退回项）
- 对照：`deliverables/U-log-persist-retention-item27评审报告.md`（第一轮）、`deliverables/U-log-persist-retention-item27复核报告.md`（第二轮）
- 工作区：`C:\Users\Administrator\orca\workspaces\dsh-io-workbench\log-persist`（分支 `yanen-bohoon/log-persist`，未提交改动原样保留，**没有新建工作区/分支**）
- 基线：`70933b5`（= 当前 HEAD；`git archive` 导出到仓库**外**的 `%TEMP%\rev3-base-70933b5`，无 `.git`）
- 环境：Windows / NTFS / Node v24.15.0；所有写盘/删盘实验只在 `%TEMP%\rev3\*`、`%TEMP%\rev3-a-*` 等临时目录，localStorage 用内存实现
- 本轮探针与原始输出：`deliverables/evidence/item27-review3/`（**自写，不复用开发脚本**；来源与用法见 §7）

## 0. 结论速览

| 返工项 | 验收点 | 结论 |
|---|---|---|
| **A · 设置未设置时不许前端拍板** | 四态来源、只 `user` 下发 `days`、界面跟随 Host、四种文案 | **闭环**。清空 storage → 请求里**没有 `days`**、Host 收到「没给」、按自己的 30 天执行、5 天前目录保留；键存在且值 3 → 请求里**有 `days:3`** 且 Host 真按 3 删；非法/读不到 → 不下发；四种界面文案互不矛盾，未设置态**不出现「按 3 天保留」**。变异 R2-A1/A2 全红。仅一处**非阻断文案瑕疵**：用户设 0 或负数时 prune 提示写「按 0 天保留。」/「按 -1 天保留。」 |
| **B · 逐目录删除原因由 Host 说** | `removed[{directoryName,reason}]`、逐目录照抄、`deleted===removed.length`、崩溃残留真实性、旧 Host 兼容 | **行为闭环，文档未闭环**。4/5 目录混合场景逐目录原因与 Host 判定完全一致，`deleted===removed.length`，旧 Host 一律 `unknown`，崩溃残留只标真崩溃；**但**「同一目录同时超保留期与超容量淘汰顺序时 `reason` 报哪个」的**优先顺序没有写进任何文档**（README 只有含糊的「谁先触发谁删」），也没有用例钉住它 → 按本轮验收口径（「必须明确且写进文档」）**未闭环**（详见 §2.2） |

**守门**：`npm test` 工作区 **914 / 910 pass / 4 fail**（**不是自报的 911/3**，多出的一条是既有时间敏感用例，见 §3.5）；基线副本 **849 / 843 / 6**（3 条实质 + 3 条 `.git` 伪影，与自报一致）。`build-client` 连跑两次 SHA256 相同 `32DC1336237DAD04B13A37267B86009910B38C24A92538A1BB336AAE3F684846`（与自报一致），`client.js` 与 `client-src` 同步。冻结契约逐项未变（只多 `removed` 一个字段；`dryRun` 下 `deleted` 的**计数口径**有变化，见 §3.4）。B 段安全 10/10 拒绝、跨项目/归属闸/4 MiB 上限/只读设置全部照旧，本轮新增字段与四态**没有引入新的读取面或写入口**。5 条变异全红并逐条还原、`ALL_RESTORED = true`。

**能不能收卡：不能（只差 B 的文档那一条）。** 理由与最小修法见 §5。

---

## 1. 返工 A · 设置缺失语义（上轮阻断 1）

### 1.1 我跑的链路

`内存 localStorage` → 真实 `SerialLogSettingsStore` → 真实 `SerialLogModel.readRetentionDays()` → `HistoryBrowserModel.runPrune()`
→ 真实 `createSerialLogRpcHandler('logs/prune')` → 真实 `SerialLogArchive.prune()`。
**两处抄数**：RPC 边界（`pruneLogs` 包装，记录界面真正发出去的 payload）+ `archive.prune` 入口（包一层记录 Host 真正收到的 `days`，并区分「键不存在」与「值为 undefined」），再核对磁盘目录清单。
基座：真实 `SerialLogArchive({ retentionDays: 30, now: 固定时间 })`（按验收要求的「Host 构造 30 天」）。

**命令**：`node %TEMP%\rev3\p-a.mjs`（输出 `item27-review3/p-a-output.txt`）
**结果**：53 项断言全 PASS。

### 1.2 逐条实跑数字

**① 清空 storage + Host 构造 30 天**（目录：`five-days` 5 天前已收尾、`today` 当天）

```
storage.dump = {}
RPC 边界 payload = {"dryRun":false,"scopeLevel":"project","dshSessionId":"ds-r3a"}      ← 没有 days 键
archive.prune 入口收到 = {dryRun:false, hasDaysKey:false}                                 ← Host 没收到 days
Host 汇总 = deleted=0 days=30 expired=0 evicted=0 crashed=0 freedBytes=0
目录 = {five-days:true, today:true}                                                       ← 5 天前保留
快照 = logRetentionDays=null source=unset draft=null
```
对照上轮反例（同结构、旧实现下发 `days:3` → `deleted=1`、5 天前被删）：**本轮的差别确实来自「不下发」**。
补充：`storage` 里只有别的键（`{"maxLines":100000}`）时同样 `hasDaysKey:false`、`deleted=0`、5 天前保留。

**② 键存在且值 = 3**（Host 仍是 30；目录：5 天前 / 2 天前 / 当天）

```
storage.dump = {"dsh.serial-log.settings.v1":"{\"logRetentionDays\":3}"}
RPC 边界 payload = {"dryRun":false,"days":3,"scopeLevel":"project","dshSessionId":"ds-r3a"}
archive.prune 入口收到 = {days:3, dryRun:false}
Host 汇总 = deleted=1 days=3 expired=1 crashed=0 freedBytes=173
目录 = {five-days:false, two-days:true, today:true}                                       ← 只有 5 天前被删
快照 = logRetentionDays=3 source=user draft=3
```
这一条正是上轮修法最容易连坐打死的地方（把「没设置」和「设了默认值」一起判成没设置）：**没有被打死**，`days:3` 真的发出、真的生效（Host 30 天本身不会删 5 天前的）。

**③ 值非法 / 边界值**（Host 30，目录：5 天前一个）

| 存储里的值 | 来源 | 请求里有 `days` 吗 | Host 行为 | 5 天前目录 |
|---|---|---|---|---|
| `""`（空串） | `unset`（按「清空 = 未设置」处理，不是 invalid） | 无 | 用自己的 30 天 | 保留 |
| `null` | `unset` | 无 | 同上 | 保留 |
| `-1` | **`user`**（负数在实现里是合法值：Host 侧 `days<=0` = 不按天删） | **有，`days:-1`** | 不按天删（容量层仍生效） | 保留 |
| `"abc"` | `invalid` | 无 | 用自己的 30 天 | 保留 |
| `99999999999` | `invalid`（>±36500） | 无 | 同上 | 保留 |
| `3.5` | `invalid`（非整数） | 无 | 同上 | 保留 |
| `true` | `invalid` | 无 | 同上 | 保留 |

语义说明（按实现）：`client-src/model/serial-log-settings-store.js` 把 `logRetentionDays` 的 `null` / `""` 视为「界面清空 = 用户撤销设置」→ 来源 `missing`；负数与 0 是**合法用户值**（`settingsFieldErrorReason`：`Number.isInteger && |v| ≤ 36500`），原样下发；越界/非整数/非数字 → `invalid` 且不下发。

**④ `getItem` 抛异常**（隐私模式/被禁）

```
RPC 边界 payload = {"dryRun":false,"scopeLevel":"project","dshSessionId":"ds-r3a"}        ← 没有 days
archive.prune 入口收到 = {dryRun:false, hasDaysKey:false}
快照 = logRetentionDays=null source=unreadable draft=null；5 天前目录保留
```
同样测了「完全没有 storage」（`new SerialLogSettingsStore(null)`）：`source=unreadable`、不下发、5 天前保留。

### 1.3 界面四种来源各渲染一次（真实 `client.js`）

**命令**：`node %TEMP%\rev3\p-a-ui.mjs`（输出 `p-a-ui-output.txt`）；32 项断言全 PASS。
链路是**产品入口**：`client.js` → 面板 → 真实 `SerialLogModel` → `logs/prune` / `logs/settings` → 真实 handler → 真实归档；文案取自真实渲染树里的 `data-dsl-log-retention-follows-host` / `-effective` / `data-dsl-prune="done"` 节点（逐字符可比对，比截图更强；见 §7 说明）。

| 来源 | 输入框 value / placeholder | 「跟随 Host」提示 | prune 提示 | 请求 days |
|---|---|---|---|---|
| **missing**（storage 清空） | `""` / `未设置` | `未设置（跟随 Host 当前生效值：30 天）` | `已清理日志：没有需要删除的目录，释放 0 B。未设置保留天数（按 Host 当前生效值 30 天）。` | 无 |
| **user**（值=3） | `3` / `未设置` | **不显示**（用户设过） | `已清理日志：保留期到期 1 个，释放 173 B。按 3 天保留。` | `days:3` |
| **invalid**（值 `"abc"`） | `""` / `未设置` | `设置值无效（跟随 Host 当前生效值：30 天）` | `…未设置保留天数（按 Host 当前生效值 30 天）。` | 无 |
| **unavailable**（`getItem` 抛异常） | `""` / `未设置` | `设置读不到（跟随 Host 当前生效值：30 天）` | `…未设置保留天数（按 Host 当前生效值 30 天）。` | 无 |
| 补充：Host 的 `logs/settings` 都读不到 | `""` / `未设置` | `未设置（跟随 Host 当前生效值；当前读不到）` | —（prune 也失败，另有失败提示） | 无 |

**自相矛盾检查**：missing / invalid / unavailable 三种情况下，整块面板文本里**都不出现「按 3 天保留」**，`deleted` 都是 0、5 天前目录都在；`Host 生效值：30 天` 与「未设置保留天数（按 Host 当前生效值 30 天）」是同一口径。
**需要说明的一处**：`user=3` 时代面板会同时出现「Host 生效值：30 天」（设置面板，指 Host 构造/生效配置）与「按 3 天保留」（清理提示，指本次实际执行值）——**这两个数都真、且各有出处**，不是上轮那种「用户没设却按 3 删」的矛盾。若评审要求绝对不出现两个数字，需要另开一条文案需求；本轮验收口径（禁止在未设置时出现默认 3）已满足。

### 1.4 「未设置能回到未设置」+ 0/负数文案（补充）

**命令**：`node %TEMP%\rev3\p-a-extra.mjs`（输出 `p-a-extra-output.txt`），16 项 PASS。

```
① 未设置时只改 maxLines 再保存：
   落盘 = {"defaultBaudRate":115200,"maxLines":120000,…,"sendMode":"composer"}   ← 没有 logRetentionDays
   source 仍是 unset；随后 prune payload 仍无 days
② 用户显式设 3：落盘 logRetentionDays:3；再次打开面板 → payload days:3
③ 清空输入框再保存：落盘对象里该键被删掉；source 回 unset；草稿回 null；再 prune 不带 days
```
即「一次无关保存把默认 3 写成用户设置」这个隐患确实被 `#explicit` 挡住，`未设置 → 设 3 → 未设置` 可往返。

**非阻断文案瑕疵**（0 / 负数）：用户设 0 → prune 提示 `按 0 天保留。`；设 -1 → `按 -1 天保留。`。行为正确（0/负数 = 不按天删，5 天前目录保留），但文案没有像设置面板那样写「0 = 不按天删」，`-1 天` 读起来也不通。**建议**：`pruneDaysApplied` 在 `days <= 0` 时改成「不按天保留（仍受容量上限约束）」。不影响本轮两条验收，不阻断。

### 1.5 变异（亲跑，R2-A1 / R2-A2）

| 变异 | 做了什么 | 结果 |
|---|---|---|
| **R2-A1** | `#readRetentionDays` 删掉「来源必须是 `user`」的闸门 | **RED(2) / 34**：`item27 · A4 真实链路：storage 被清空时不下发 days…`、`item27 · A4 三种情况分开…` |
| **R2-A2** | 设置面板不再渲染「未设置/跟随 Host」提示（改 `null`，重建 `client.js`） | **RED(2) / 14**：`item27 界面 · 保留天数未设置时为「未设置」并跟随 Host…`、`item27 界面 · 清空 storage：请求不带 days…` |

两条都必红；还原后 `serial-log-model.js` / `sheets.js` SHA256 与注入前逐字节相同（见 §3.6）。

---

## 2. 返工 B · 逐目录删除原因（上轮阻断 2）

### 2.1 Host 侧：4/5 目录混合，逐目录原因与真实判定一致

**命令**：`node %TEMP%\rev3\p-b-host.mjs`（输出 `p-b-host-output.txt`），23 项 PASS。
场景：`retentionDays=3`，`maxBytes = survivors − cap-1d`（刚好只淘汰容量候选），`activeSessionIds=['live-1']`。

```
目录字节 = {crash:164, ret:167, cap:167, keep:175, live:167}；maxBytes=342
dryRun removed = [{crash-old,crash-residue},{ret-5d,retention},{cap-1d,capacity}]
real  removed = 同上（逐字节相同）
计数 = deleted=3, crashed=1, evicted=1, keptActive=1, keptRetained=2, freedBytes=498
磁盘 = crash-old/ret-5d/cap-1d 被删；keep-today、live-1 都在
```
- **逐目录原因**：`crash-old→crash-residue`（`closedAt=null` + 目录 mtime 4 天前）、`ret-5d→retention`（`closedAt` 5 天前）、`cap-1d→capacity`（1 天前、未超期、按容量最旧淘汰）——与我在造数据时设定的真实身份逐个一致。
- **`deleted === removed.length`**：dryRun 与真删都是 `3 === 3`；`freedBytes` 498 = 三个目录字节之和。
- **`keptActive`**：`keptActive=1`，且 `live-1` 目录确实还在（活动会话不参与清理）。
- 既有 14 个字段一个不少（`scanned/deleted/keptActive/keptUnfinished/keptRetained/crashed/evicted/freedBytes/projectBytes/capacityBytes/overCapacityBytes/errors/days/dryRun`）+ 新增 `removed`，共 15 个顶层字段，没有别的字段。

### 2.2 边界：同一目录「超保留期」且「在容量淘汰顺序里」——报哪一个

**这是本轮必须钉死的一条，我单独造了场景**（`node %TEMP%\rev3\p-b-boundary.mjs`，11 项 PASS）：

```
目录 = old-a(closed 10 天前, 205 B) / old-b(9 天前, 205 B) / fresh-mid(2 天前, 213 B) / keep-new(当天, 211 B)
maxBytes = 211（= keep-new 大小）→ survivor 里最旧的 fresh-mid 必被淘汰
注意：old-a / old-b 比 fresh-mid 更旧，若「容量先跑」它们才是最该被淘汰的那两个

dryRun removed = [{old-a,retention},{old-b,retention},{fresh-mid,capacity}]
dryRun 计数 = deleted=3 evicted=1 crashed=0 keptRetained=2
real    removed = 与 dryRun 完全一致；磁盘结果一致
容量层关闭（maxBytes=0）：old-only(10 天前) → retention
```

**实测结论（行为确定）**：优先序是 **`crash-residue` → `retention` → `capacity`**；容量淘汰只在**存活者**（已收尾且非活动）里选，所以「同时满足超期与容量淘汰顺序」的目录**一律报 `retention`**，`evicted` 也只算真正被容量删掉的那些（本例 `evicted=1`，不是 3）。崩溃残留同理：未收尾目录根本不进容量候选。

**文档出处核对（未闭环点）**：

- `README.md:313`：「与「3 天」**两层同时生效、谁先触发谁删**」；
- `README.md:321`：「保留期与容量是两层，谁先触发谁删……按 `closedAt` 最旧的**已收尾**会话整目录淘汰……活动会话与未收尾会话永不参与淘汰」；
- `README.md:322`：只说 `reason` 由 Host 判定为 `retention` / `capacity` / `crash-residue`，**没有说同时满足时取哪个**；
- 代码侧只有结构性事实（`#pruneDirectory` 里保留期分支 `continue`，容量阶段从 `survivors` 起算，`host/log-archive.js:1617-1689`），没有任何注释写「同时满足时报 retention」；
- 用例侧：`test/log-persist.test.mjs:1602`「两层淘汰（3 天 + 2 GiB）：取先触发者」只测了「场景 A 按天先触发 / 场景 B 按容量先触发」两个**互斥**场景，**没有**一个目录同时满足两层的用例，也**没有**任何断言检查 `removed[].reason` 的优先序。

**判定：行为闭环，文档/用例未闭环。** 本轮验收明确要求「实现必须有明确且写进文档的优先顺序，不能只接受『跑出来是哪个就是哪个』」，而 README 的「谁先触发谁删」对一个同时满足两层的目录是**歧义**的（它只回答了「谁删」，没回答「标哪个 reason」）。修法很小：README §321 加一句「两层都命中时 `reason` 记 `retention`（容量只在保留期扫描后的存活目录里淘汰；崩溃残留先于两者）」，并补一条我上面这种「更旧的超期目录 + 只够留一个的容量上限」用例逐条断言 `reason`。

### 2.3 崩溃残留必须是真的崩溃残留

**命令**：同上 `p-b-host.mjs` §B3（6 项 PASS）

```
目录 = closed-5d（正常收尾 5 天前）/ unclosed-4d（closedAt=null，mtime 4 天前）/
       unclosed-fresh（closedAt=null，mtime 10 分钟前）/ closed-today（当天收尾）
removed = [{closed-5d,retention},{unclosed-4d,crash-residue}]
crashed=1 keptUnfinished=1 keptRetained=1
```
- 正常收尾的会话**只会**被标 `retention`，没有被标成崩溃；
- 未收尾但新鲜的目录**不删也不标**（`keptUnfinished`），不会「刚崩就清」；
- 只有「未收尾 + mtime 早于 `max(days,1 天)` + 无活租约」那一个被标 `crash-residue`。

### 2.4 界面侧：照抄 Host + 旧 Host 不猜

**命令**：`node %TEMP%\rev3\p-b-client.mjs`（输出 `p-b-client-output.txt`），20 项 PASS。
链路：真实 `client.js` 面板 + 真实 `SerialLogModel` + 真实 handler + 真实归档（`maxProjectBytes` 设成只够淘汰 cap-1d）。

```
prune 请求 = {"dryRun":false,"scopeLevel":"project","projectKey":"proj-r3bc","dshSessionId":"ds-r3bc"}   ← 未设置 → 无 days
Host removed（到前端）= [{crash-old,crash-residue},{ret-5d,retention},{cap-1d,capacity}]
台账（localStorage）= {"cap-1d":{"reason":"capacity",…},"crash-old":{"reason":"crash-residue",…},"ret-5d":{"reason":"retention",…}}
渲染行 = ["崩溃残留已清理 · 原 47 B crash-old",
          "保留期到期已删除 · 原 44 B ret-5d",
          "容量超限被淘汰 · 原 44 B cap-1d",
          "有文件 · 48 B keep-today 查看完整日志"]
```
- 逐目录原因与 Host 完全一致（不是按 `crashed/evicted` 计数顺序猜的——上轮就是这个错，本轮已删掉猜测代码）；
- `deleted === removed.length === 3`；
- 台账落盘（`dsh.serial-log.deleted-log-ledger.v1`），刷新/新窗口仍分得清；旧台账里的 `crash` 读回归一成 `crash-residue`（`old-crash → 「崩溃残留已清理 · 原 100 B」`，没有被降级成「原因未知」）。

**旧 Host 兼容**（响应里没有 `removed`，只有 `deleted:3 evicted:1 crashed:1`）：

```
removedSupported = false；removed = []
台账 = {gone-a:{reason:"unknown"}, gone-b:{reason:"unknown"}}
渲染行 = ["已删除（原因未知） · 原 120 B gone-a", "已删除（原因未知） · 原 140 B gone-b"]
```
**没有任何一个目录被编成具体原因**（即便响应里恰好给了 1 个 evicted、1 个 crashed 这种「诱导」），符合「旧 Host 一律 unknown、不回退到猜测」。

### 2.5 变异（亲跑，R2-B1/B2/B3）

| 变异 | 做了什么 | 结果 |
|---|---|---|
| **R2-B1** | 前端改回按汇总计数猜原因（无视 Host 的 `removed` 映射） | **RED(3) / 20**：逐目录照抄 Host（4 目录混合）、RPC 链路透传、旧 Host 一律 unknown |
| **R2-B2** | Host 把 `crash-residue` 全部压成 `retention` | **RED(1) / 31**：`prune 逐目录原因（removed）：4 目录混合原因由 Host 判定…` |
| **R2-B3** | `logs/prune` 在 RPC 层删掉 `removed` 字段 | **RED(1) / 20**：`item27 · RPC 链路：logs/prune 的 removed 逐目录透传到前端…` |

---

## 3. 回归与守门（不引用开发自报，全部自己跑）

**命令**：`node %TEMP%\rev3\p-regress.mjs`（输出 `p-regress-output.txt`），43 项 PASS。

### 3.1 冻结契约逐项

| 契约 | 实跑数字 | 结论 |
|---|---|---|
| `lines.ndjson` 格式 | 真开一次写入器写 4 行（rx/tx/flash/sys）→ 每行键**恰为 `t/s/x`**，`t` 数字、`s` 为 `rx/tx/flash/sys`、`x` 以 `\n` 结尾 | 未变 |
| `meta.json` 格式 | 键**恰为** `sessionId/kind/path/baudRate/createdAt/closedAt`，`closedAt` 已写入 | 未变 |
| `logs/read` 字段 | 恰为 `{bytes,eof,badLines,nextOffsetBytes}`；`bytes` base64 原始字节，`eof` 到位即 true，`badLines` 计坏行，`nextOffsetBytes` 逐页推进 | 未变 |
| `logs/prune` 既有字段 | 顶层恰 15 项 = 既有 14 项 + **新增 `removed`**；`deleted===removed.length`；`scanned` 把非法目录也算进扫描数（2）；`errors` 是数组且记下 `logs/not-our-directory`；`freedBytes>0` | 既有字段在 **`dryRun:false`** 路径含义未变；`dryRun` 下 `deleted` 计数口径有变化 → 见 §3.4 |
| 六个默认值 | 不传任何配置：`retentionDays 3 / fsyncIntervalMs 1000 / maxProjectBytes 2147483648 / compressOnClose true / pruneIntervalMs 3600000 / drainTimeoutMs 5000`，逐项相等 | 未变 |

### 3.2 A1 / A2 / A5 抽查

```
A1  logs/sessions = ["serial-log-1","serial-log-1~11","serial-log-1~2"]（每个目录一条，meta.sessionId 仍是真实 id）
    分别打开：~11 → eleventh；~2 → second；主目录 → first；三份都 eof=true
A2/A5 文件 5,000,011 B；分页请求 77 次；单页最大 65,530 B（≤ maxBytes 65,536）；累计解码 4,999,994 B
      + 坏行 17 B = 文件字节（坏行按契约跳过并计入 badLines=1）；eof=true；没有一次返回整份
```

### 3.3 B 段安全复跑

```
10 种恶意 directoryName：.. / ../outside / a/b / a\b / "" / . / .hidden / serial-log-1~1 /
                           serial-log-1~1000 / serial-log-1\u0000x  → 10/10 session/validation-failed，零泄漏
归属闸：同一项目里用 other-1 去要 serial-log-1~2 → session/validation-failed
        用真实 sessionId 要 ~2 目录 → ok（界面「查看完整日志」就是这么发的）
跨项目：dsh-a 读 proj-b 的会话 → session/log-not-found；跨项目 + 指定目录名也读不到
伪造 projectKey → session/validation-failed；无 dshSessionId 的 prune → session/scope-required
maxBytes = 4 MiB + 1 → session/validation-failed
logs/settings 只读：塞 retentionDays=999 等 6 个伪造字段 + settings 对象 → 前后六项完全相同
logs/sessions：dsh-a 只看到本项目 3 个目录；dsh-b 只看到自己的 1 个
```

### 3.4 本轮新增的 `removed` 与设置四态有没有引入新读取面 / 写入口

```
日志端点集合 = ["logs/prune","logs/read","logs/sessions","logs/settings"]（仍是四个，没有新增）
塞 removed/reason/keptActive=99 进 prune payload：
   响应 removed = [{serial-log-1, retention}]（Host 自己判的），keptActive=0 → 客户端塞的值既不被写回也不生效
真实面板打开（setDshSessionId → openHistoryBrowser → 打开设置）实际调用：
   serialLog/session/list、serialLog/ssh/guard/get、serialLog/logs/{sessions,prune,settings}
   → 日志侧仍是那三个只读/既有端点，没有新端点
设置四态全部在客户端 localStorage 内判定，没有任何新 RPC
```

**一处需要盯的「既有字段口径变化」**：`dryRun` 下 `deleted` 现在把**容量淘汰**也算进去（我这批实测 `dryRun deleted=3 = 1 crash + 1 retention + 1 capacity`；开发自报 §2.2 也承认「原先只有保留期/崩溃计」）。这不是只加字段，而是**改了既有字段在 `dryRun` 模式下的计数含义**（为了让 `deleted===removed.length` 在 dryRun 下也成立）。`dryRun:false` 的生产路径不算这个变化（`deleted` 一直都含容量与崩溃）。README:322 已写明「dryRun 时两者都是『将要删』」，开发报告也明说了，属于**已披露的口径调整**，但严格按「既有字段一处不许变」应记录在案，建议评审明确接受或要求恢复旧口径（恢复的话 dryRun 下 `deleted ≠ removed.length`，需要另立口径）。

### 3.5 `npm test`（工作区 vs 基线 `70933b5`，基线在仓库外副本）

```powershell
# 基线副本（仓库外，无 .git）
git archive --format=zip -o "$env:TEMP\rev3-base-70933b5.zip" 70933b5
Expand-Archive … -DestinationPath "$env:TEMP\rev3-base-70933b5"
cmd /c mklink /J "$env:TEMP\rev3-base-70933b5\node_modules" "<workspace>\node_modules"
cd $env:TEMP\rev3-base-70933b5; $env:DSH_HOME="$env:TEMP\rev3-dshhome-base"; npm test
# 工作区
cd <workspace>; $env:DSH_HOME="$env:TEMP\rev3-dshhome-ws"; npm test
```

| 树 | tests | pass | fail | 失败项 |
|---|---|---|---|---|
| **工作区（本机实测，连跑 2 次同结果）** | **914** | **910** | **4** | ① `architecture: the documented L0 list matches the real core` ② `locale metadata is complete…` ③ `docs/DETAIL.md exists…` ④ **`2 万行连续滚动 3 秒：单帧 ≤ 8ms…`（`worst scroll frame 8.48ms` / `11.09ms`）** |
| **基线 `70933b5`**（仓库外副本） | **849** | **843** | **6** | ①②③ 同名 **+ 3 条 `.git` 伪影**：`.gitattributes 对产物与源码文本真实生效`、`每个被跟踪文本文件都被钉住`、`被跟踪的文本文件在仓库里存的就是 LF` |

- **实质失败逐条同名**：①②③ 与基线完全一致，本轮没有带出新失败；第 4 条不是本轮功能失败（见下）。
- **与自报不一致（本机口径订正）**：自报「工作区 914/911/3」——本条**在本机复现不出来**，两次全量都是 **910/4**，多出来的就是既有性能用例。它的实测：
  - 单独连跑 5 次：`26/26` 全绿；
  - 但把它排在重文件之后（`--test-isolation=none` 同一进程）就红：`log-persist.test.mjs + log-render-budget.test.mjs` 连跑 3 次全红（worst 8.02 / 8.09 / 8.42ms）；换成**基线就有的**重文件 `serial-log.test.mjs + log-render-budget.test.mjs` 也是 2 次里红 1 次（8.82ms）；
  - 阈值就是 `≤ 8ms`，本机余量约 0，属**机器相关的既有时间敏感用例抖动**；上一轮复核也记过 13.09ms 的偶发。
  - **判断**：不是本卡的功能回归（本卡 diff 没碰视口热路径：`client-src/lib/panel-css.js` +75/−0、`client-src/ui/panel.js` +2/−1 只是多挂一个 sheet），但**「914/911/3」这个口径在本机不成立**，记账要按 **910/4** 并注明这一条是既有敏感用例。
- 开发自报的基线 **849/843/6（3 实质 + 3 伪影）与我的实测完全一致**——即上一轮「基线少算 2 条伪影」那条订正，这一轮改对了。
- 原始输出：`item27-review3/npm-test-workspace.txt`、`npm-test-workspace2.txt`、`npm-test-baseline.txt`。

### 3.6 `build-client` 与产物同步

```
node scripts/build-client.mjs → client.js generated regions already up to date   （连跑两次）
h1 = 32DC1336237DAD04B13A37267B86009910B38C24A92538A1BB336AAE3F684846
h2 = 32DC1336237DAD04B13A37267B86009910B38C24A92538A1BB336AAE3F684846   same = True
```
- 与自报 `32DC1336…F684846` 一致；相对上轮 `E0EB3B85…D419D5` 变化的理由我核过：本轮改了 `i18n.js`（四态文案 + 原因未知）、`sheets.js`（空框/跟随提示/`crash-residue` 文案）、`serial-log-settings-store.js`、`serial-log-model.js`、`history-browser-model.js` —— 都是 A/B 两条的改动，`build-client` 已把它们内联进 `client.js`。
- **产物与源码同步**：`node --test --test-isolation=none test/client-src-drift.test.mjs` → `7/7 pass`，其中 `client.js generated regions match their client-src sources` 绿。

### 3.7 变异 5 条（本轮 R2-* 全跑）

**命令**：`powershell -NoProfile -ExecutionPolicy Bypass -File %TEMP%\rev3\p-mut.ps1`（输出 `p-mut-output.txt`，逐条用例输出 `mut-R2-*.txt`）

| 变异 | 注入文件 | tests | pass | fail | 打红用例 |
|---|---|---|---|---|---|
| R2-A1 | `client-src/model/serial-log-model.js` | 34 | 32 | **2** | A4 清空 storage 不下发 days / A4 三种情况分开 |
| R2-A2 | `client-src/ui/sheets.js`（重建 `client.js`） | 14 | 12 | **2** | 界面·未设置跟随 Host / 界面·清空 storage |
| R2-B1 | `client-src/model/history-browser-model.js` | 20 | 17 | **3** | 逐目录照抄 Host / RPC 链路透传 / 旧 Host unknown |
| R2-B2 | `host/log-archive.js` | 31 | 30 | **1** | prune 逐目录原因（4 目录混合） |
| R2-B3 | `host/rpc.js` | 20 | 19 | **1** | RPC 链路 removed 透传 |

`BEFORE` / `AFTER` 逐文件 SHA256：

| 文件 | SHA256（注入前 = 还原后） |
|---|---|
| `client-src/model/serial-log-model.js` | `1331D5EE1D8AFFA095382CE7F87D46E0CD7ED3CFD27ED64573A9A7D1F53E3194` |
| `client-src/model/history-browser-model.js` | `B657E09137E4E4B31A592471BF64B2C57BFAE78471EA08D55CD40763DEE6DAE7` |
| `client-src/ui/sheets.js` | `4F2836741DE472F4A08C7BCD501EEF2F327C0FD7260BF9A0A6F83275841B58EE` |
| `client-src/model/serial-log-settings-store.js` | `5F80A712FEAD4D978DD74D152E4ABE714CFD9EC2366D56045C446841F73B0662` |
| `host/log-archive.js` | `1CE697D1ADF6A9E078BFE5417DD7897C313D6A21B459CE147EB87873C7611F29` |
| `host/rpc.js` | `D6A75CD64B529C7B17368AA8EA320B2942991464CC4F2D2374509CABC1A2D4D2` |
| `client.js` | `32DC1336237DAD04B13A37267B86009910B38C24A92538A1BB336AAE3F684846` |

`ALL_RESTORED = true`（7 个文件逐个 SAME）；`git status` 与开工时逐项一致（17 个 `M` + 同一批未跟踪文件）。

---

## 4. 环境干净

- 写盘/删盘只发生在 `%TEMP%\rev3\*`（`rev3-a-*` / `rev3-b-*` / `rev3-bc-*` / `rev3-rg-*` / `rev3-e*` / `rev3-base-70933b5`）与内存 localStorage；
- 真实日志目录 `Test-Path` 结束态：`~/.dsh/logs` = **False**、`~/.dsh/storages/io-workbench/logs` = **False**、`%APPDATA%\dsh\logs` = **False**（探针从未指向这些路径）；
- 变异改过的源码/产物逐文件 SHA256 已还原（§3.7），工作区 `git status` 未新增任何文件。

---

## 5. 能不能收卡

**不能**（只差一条，且很小）：

**阻断 1（唯一实质缺口）· B 的边界优先序没有写进文档，也没有用例钉住。**
验收要求「一个目录同时满足超保留期和超容量淘汰顺序时，`reason` 报哪一个，实现必须有明确**且写进文档**的优先顺序」。实测行为是确定且正确的（`retention` 赢，容量只在存活目录里淘汰；崩溃残留先于两者），但：
- `README.md:313/321` 只说「两层同时生效、谁先触发谁删」，对同时命中的目录是歧义句；
- `README.md:322` 只列三种 `reason`，没说优先序；
- `test/log-persist.test.mjs:1602` 只测两个互斥场景，没有任何用例断言「同时命中时报 `retention`」。

**最小修法（不需要改代码）**：README §321 补一句「两层都命中时 `reason` 记 `retention`；容量只在保留期扫描后的存活目录里淘汰；崩溃残留先于两者」；再补一条用例（我 §2.2 的场景可以直接抄：10 天/9 天/2 天/当天四个目录 + `maxBytes` 只够留最新一个，逐条断言 `reason` 与 `evicted` 计数）。补完即可收卡。

**不阻断、但需要订正/记录的两条：**

1. **`npm test` 口径**：自报「工作区 914/911/3」在本机**不成立**，两次全量都是 **914/910/4**，多的是既有性能用例 `2 万行连续滚动 3 秒：单帧 ≤ 8ms`（`worst 8.48 / 11.09ms`；单独跑 5/5 绿，跟在重文件后面跑会红，基线里的重文件也能把它挤红）。不属本卡功能回归，但这条要按 **910/4** 记账并注明是既有敏感用例；建议顺手把这个用例的测量方式改稳（例如取中位数/去掉首帧，或把阈值跟机器基准挂钩），否则每次评审都会再吵一次。
2. **`dryRun` 下 `deleted` 的计数口径变了**（现在把容量淘汰也算进「将要删」，为的是 `deleted===removed.length` 在 dryRun 下也成立）。`dryRun:false` 的生产路径没变，README/开发报告都写明了，但严格按「既有字段一处不许变」应请评审明确接受。
3. **非阻断文案瑕疵**：用户设 0 / 负数时 prune 提示写「按 0 天保留。」/「按 -1 天保留。」，没解释「0 或负数 = 不按天删」（设置面板里那句「0 = 不按天删…」是对的）。建议 `days <= 0` 时改成「不按天保留（仍受容量上限约束）」。

---

## 6. 逐项判定表

| # | 验收点 | 实测 | 判定 |
|---|---|---|---|
| A-1 | 清空 storage + Host 30：请求无 `days`、Host 收到「没给」、`deleted=0`、5 天前保留 | payload 无 `days`；`hasDaysKey=false`；`deleted=0 days=30`；five-days 在 | **闭环** |
| A-2 | 键存在且值 3：请求**必须**有 `days:3` | `{"…,"days":3,…}`；Host 按 3 删 5 天前；2 天前/当天保留 | **闭环** |
| A-3 | 值非法（空串/负数/非数字/超大数） | 空串/null→unset 不下发；负数→user 且下发（Host 不按天删）；abc/超界/小数/布尔→invalid 不下发 | **闭环**（0/负数文案有瑕疵，见 §1.4） |
| A-4 | `getItem` 抛异常 → 不下发 | 无 `days`、`source=unreadable`、5 天前保留 | **闭环** |
| A-5 | 界面四态文案不矛盾 | 四种来源各渲染一次；未设置/非法/读不到都不出现「按 3 天保留」；Host 读不到时明说「当前读不到」 | **闭环** |
| A-6 | 变异 R2-A1/A2 必红 | RED(2)/RED(2) | **闭环** |
| B-1 | 4+ 目录混合：逐目录 `reason` 与 Host 一致、`deleted===removed.length`、`keptActive` 正确 | 5 目录：crash-residue/retention/capacity 逐个正确；3===3；keptActive=1 且活动目录保留 | **闭环** |
| B-2 | 边界（超期且超容量）优先序 + 文档出处 | 实测 `retention`（`evicted` 只算存活者里的淘汰）；README/注释/用例**都没有写优先序** | **未闭环（文档+用例）** |
| B-3 | 崩溃残留必须是真的崩溃残留 | 正常收尾→retention；未收尾+陈旧→crash-residue；未收尾+新鲜→保留；crashed=1 | **闭环** |
| B-4 | 旧 Host 无 `removed` → 逐目录「原因未知」 | `removedSupported=false`，两个目录台账/文案都是 `unknown`，未按计数猜 | **闭环** |
| B-5 | 变异 R2-B1/B2/B3 必红 | RED(3)/RED(1)/RED(1) | **闭环** |
| C-1 | 冻结契约（格式/read 字段/prune 既有字段/六默认值） | 逐项实测未变（prune 顶层 15 项 = 14 + removed） | **闭环**（`dryRun.deleted` 口径变化需记录） |
| C-2 | B 段安全复跑 | 10/10 拒绝、归属闸、跨项目、4 MiB 上限、settings 只读、sessions 作用域全绿 | **闭环** |
| C-3 | `~n` A1/A2/A5 | 三目录分别可读+eof；5 MB 文件 77 页、单页 ≤ 64 KiB、累计字节自洽+eof | **闭环** |
| C-4 | `npm test` 口径 | 工作区 914/910/4；基线 849/843/6（3 实质同名 + 3 伪影） | **口径订正**（多的一条是既有敏感用例） |
| C-5 | `build-client` 两次同 SHA + 与 `client-src` 同步 | `32DC1336…F684846` ×2；漂移用例 7/7 绿 | **闭环** |
| C-6 | 变异 ≥5 条必红 + 还原核 SHA | 5 条全红；7 个文件 SHA256 逐字节还原；`ALL_RESTORED=true` | **闭环** |

---

## 7. 复跑方式与我自己的口径说明

```powershell
cd C:\Users\Administrator\orca\workspaces\dsh-io-workbench\log-persist
$e = "$env:TEMP\rev3"          # 我的探针与输出
node "$e\p-a.mjs"              # A 段真实链路（两处抄数）
node "$e\p-a-ui.mjs"           # A 段四种来源的真实 client.js 渲染
node "$e\p-a-extra.mjs"        # 保存/清空往返 + 0/负数文案
node "$e\p-b-host.mjs"         # B 段 Host：5 目录混合 + 崩溃残留真实性
node "$e\p-b-boundary.mjs"     # B 段边界（超期 + 超容量优先序）
node "$e\p-b-client.mjs"       # B 段界面：照抄 + 旧 Host unknown + 旧台账归一
node "$e\p-regress.mjs"        # 冻结契约 / A1A2A5 / B 段安全 / 新面检查
powershell -NoProfile -ExecutionPolicy Bypass -File "$e\p-mut.ps1"   # 5 条变异
npm test                                                                                # 914/910/4（本机）
git archive --format=zip -o "$env:TEMP\rev3-base.zip" 70933b5                            # 基线在仓库外
```

**关于「四种情况各截一次」**：我用的是真实 `client.js` 渲染树里的文本节点（`data-dsl-log-retention-follows-host` / `-effective` / `data-dsl-prune`），逐字符可比对，比像素截图更能证明「没有出现某个词」；渲染树来自产品入口 `client.js` → 面板，不是手拼字符串。原始输出即证据（`p-a-ui-output.txt`）。

**关于探针独立性**：`p-*.mjs` / `p-mut.ps1` 全部为本轮自写，未复用开发或前轮复核的脚本；唯一借用的仓库件是 `test/client-harness.mjs`（仓库自带的 `client.js` 装载器 + 渲染树辅助，不属于待评审改动）。
