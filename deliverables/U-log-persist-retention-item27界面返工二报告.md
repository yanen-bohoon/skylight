# U-log-persist-retention · item 27 界面返工二报告（lead）

> 终审三件小事（边界优先序文档+用例、0/负数文案、dryRun 口径）见
> `U-log-persist-retention-item27界面返工三报告.md`；本文件的测试数/SHA/`client.js` 哈希已被返工三取代。

- 工作区 `C:/Users/Administrator/orca/workspaces/dsh-io-workbench/log-persist`，基线 `70933b5`，改动**未提交**
- 环境 Windows / NTFS / Node v24.15.0；实验全部在 `%TEMP%` 的临时目录里做，没碰真实 `~/.dsh/.../logs`
- 范围：只处理第二轮复核退回的两条（必改 A / 必改 B）。`lines.ndjson`/`meta.json` 格式、`logs/read` 既有字段含义、`logs/prune` **既有**字段含义、六个默认值一律没改（`logs/prune` 只**新增** `removed`）
- 上一轮（第一条阻断 + 两条覆盖提示）的报告仍可参考 `U-log-persist-retention-item27界面返工报告.md`；**本报告的数字与 SHA 是当前树的权威值**（源码改过，`client.js` 的 SHA 也随之变化，原因见 §4.2）

---

## 0. 结论

| 必改 | 修法 | 关键实跑数字 | 变异 |
|---|---|---|---|
| **A · 设置读不到时不许前端拍板** | 设置存储增加「来源」（`user / missing / invalid / unavailable`）；只有 `user` 才下发 `days`；界面未设置时写「未设置（跟随 Host 当前生效值：N 天）」，N 来自 `logs/settings`；输入框未设置时为空 | 清空 storage + Host 30：请求 `{dryRun:false, scopeLevel:"project", dshSessionId:"ds-r2"}`（**无 `days`**），`deleted=0`、`days=30`、5 天前目录保留；`键存在且值=3` → `days:3`；`值非法`/`getItem 抛异常` → 无 `days`。界面提示「未设置保留天数（按 Host 当前生效值 30 天）」，不出现「按 3 天保留」 | R2-A1、R2-A2 全红 |
| **B · 逐目录原因不许猜** | `logs/prune` 新增 `removed: [{directoryName, reason}]`，Host 判定 `retention / capacity / crash-residue`；前端逐目录照抄；旧 Host 无此字段 → `unknown` | 4 目录混合：`removed = crash-old:crash-residue, ret-5d:retention, cap-1d:capacity`（保留的 keep-today 不在内），`deleted=3 = removed.length`；前端逐目录原因与 Host **完全一致**；旧 Host → 两个目录都 `unknown` | R2-B1/B2/B3 全红 |

自证：`npm test` **914 / 911 pass / 3 fail**；基线 `70933b5`（`git archive` 导出到仓库**外**的 TEMP 副本）**849 / 843 / 6**：其中 **3 条实质失败与工作区逐条同名**，另 **3 条是副本没有 `.git` 的伪影**。`build-client` 连跑两次 SHA256 相同。

---

## 1. 必改 A：设置「没设置」不等于「设了 3」

### 1.1 根因

`SerialLogSettingsStore.load()` 把缺省的键填成 `SETTINGS_DEFAULTS`，而 `SerialLogModel.readRetentionDays()` 只判断 `Number.isInteger(value)`——于是「键不存在 / 读异常 / 值非法」全都变成 `3`。清空 storage 后 prune 就带着前端默认 `days:3` 覆盖掉 Host 的 30 天，5 天前的目录被删；界面一边写「Host 生效值：30 天」、一边写「按 3 天保留」。

### 1.2 修法

- `client-src/model/serial-log-settings-store.js`
  - 新增 `getSources()`：每个键的来源 `user`（用户显式写过且合法）/ `missing`（键不存在或 storage 被清空）/ `invalid`（键在、值非法）/ `unavailable`（storage 缺失、`getItem` 抛异常、JSON 坏掉）。
  - **只把用户显式设过的键落盘**（`payload` 只含显式键）。否则一次无关的保存会把默认值写成「用户设置」，`未设置` 永远回不去。
  - 保留天数传 `null` / 空串 = 明确清除 = 回到「未设置」（不会误触发 0 = 不删）。
- `client-src/model/serial-log-model.js`
  - 记住来源；`readRetentionDays()` **只有来源是 `user` 才返回数字**，其余返回 `null` → `HistoryBrowserModel.runPrune()` 不带 `days`。
  - `snapshot.logRetentionDays` 在非 `user` 时是 `null`，另给 `logRetentionDaysSource`；草稿（输入框）非 `user` 时是 `null`。
  - 打开设置面板时读一次 `logs/settings`（`viewer.refreshSettings()`），保证「跟随 Host N 天」的 N 不写死。
- `client-src/ui/sheets.js` + `lib/i18n.js`
  - 输入框：未设置 → 空值 + placeholder「未设置」；下方新增 `data-dsl-log-retention-follows-host` 提示：
    - `missing` →「未设置（跟随 Host 当前生效值：N 天）」
    - `invalid` →「设置值无效（跟随 Host 当前生效值：N 天）」
    - `unavailable` →「设置读不到（跟随 Host 当前生效值：N 天）」
    - N 读不到时明说「当前读不到」，不显示 3。
  - `pruneDone`：`requestedDays === null` 时写「未设置保留天数（按 Host 当前生效值 {days} 天）」，不再出现「按 3 天保留」。
- `README.md`：写清「默认 3 天只是 Host 的出厂默认；界面未设置时跟随 Host 生效值，不会替用户下发」，并把三种情况（键不存在 / 键存在且值 3 / 值非法）分开写明。

### 1.3 用例

`test/log-viewer.test.mjs`
- `item27 · A4 真实链路：storage 被清空时不下发 days，Host 的 30 天生效，5 天前保留`：空 storage + 真实 `SerialLogModel` + 真实 `createSerialLogRpcHandler` + 真实 `SerialLogArchive({retentionDays:30})`。断言请求里 `'days' in payload === false`、`deleted===0`、`prune.days===30`、5 天前目录仍在、`logRetentionDays===null` 且 `source==='unset'`。
- `item27 · A4 三种情况分开：键不存在 / 键存在且值=3 / 值非法`（另加 `getItem 抛异常` 一档）：分别断言 `days` 是否出现、`source`、快照值。
- 显式设 3 的真实链路：请求里 `days === 3`（上面那条用例的 `键存在且值=3` 分支就是真实请求）。

`test/log-viewer-ui.test.mjs`
- `item27 界面 · 保留天数未设置时为「未设置」并跟随 Host，不显示用户没设过的 3`：输入框值 `''`、placeholder「未设置」、提示含「未设置」+「3 天」；保存 0 后 `source==='user'`、提示消失、`localStorage.logRetentionDays===0`。
- `item27 界面 · 清空 storage：请求不带 days，提示「未设置跟随 Host 30 天」，不出现「按 3 天保留」`：真实面板渲染树里读提示文本。

### 1.4 实跑数字（`deliverables/evidence/log-viewer-item27-rework2-evidence-output.txt`）

```
=== A1. 清空 storage + Host 构造 30 天 ===
  storage：只有空对象（没有 logRetentionDays 键）
  Host 构造值：retentionDays=30
  下发请求：{"dryRun":false,"scopeLevel":"project","dshSessionId":"ds-r2"}
  快照：logRetentionDays=null source=unset
  Host 汇总：{"deleted":0,"days":30}
  5 天前目录还在=true；当天=true
  [PASS] 请求里没有 days / 一个都没删 / Host 按自己的 30 天生效 / 5 天前与当天目录都在 / 快照不说成前端默认 3

=== A2. 键不存在 / 键存在且值=3 / 值非法 / getItem 抛异常 ===
  键不存在：请求 days=（无），source=unset
  键存在且值=3：请求 days=3，source=user
  值非法：请求 days=（无），source=invalid
  getItem 抛异常：请求 days=（无），source=unreadable

=== A3. 界面：未设置跟随 Host，不出现「按 3 天保留」 ===
  prune 请求：{"dryRun":false,"scopeLevel":"project","projectKey":"io-workbench-default"}
  清理提示：已清理日志：没有需要删除的目录，释放 0 B。未设置保留天数（按 Host 当前生效值 30 天）。
  设置框值：""；提示：未设置（跟随 Host 当前生效值：30 天）
```

### 1.5 变异

| 变异 | 做了什么 | 结果 |
|---|---|---|
| R2-A1 | `readRetentionDays` 去掉「来源必须是 user」的闸门（缺失 → 下发前端默认 3） | **RED(2)**：清空 storage 用例 + 三种情况用例 |
| R2-A2 | 设置框不再渲染「未设置/跟随 Host」提示 | **RED(2)**：两条界面用例 |

---

## 2. 必改 B：逐目录原因由 Host 说，前端照抄

### 2.1 根因

前端 `#recordPruneReasons` 按「`crashed` → `evicted` → `expired`」的剩余额度**顺序**给消失的目录分配原因。目录与原因没有对应关系，评审实测 4 个目录里 3 个标错、还出现过「保留期」和「崩溃残留」互换。

### 2.2 修法（只加字段）

- `host/log-archive.js`
  - 每个被删目录在删之前把 `{ directoryName, reason }` 推进 `summary.removed`，`reason` 由 Host 判定：保留期到期 `retention`、容量淘汰 `capacity`、崩溃残留清理 `crash-residue`。
  - `emptyPruneSummary()` 新增 `removed: []`；既有字段（`deleted` / `keptActive` / `scanned` / `freedBytes` / `errors` / `crashed` / `evicted` / `days` / `dryRun`）含义一个都没动。
  - `deleted` 与 `removed.length` 自洽：`dryRun` 下容量淘汰也计入 `deleted`（原先只有保留期/崩溃计，口径不一致），两处都是「将要删」。
- `host/rpc.js`：`logs/prune` 原样透传 `summary`（含新字段），不裁剪。
- `client-src/model/history-browser-model.js`
  - 删除原因取值改为 `retention / capacity / crash-residue / unknown`；旧台账里的 `crash` 读回时归一到 `crash-residue`。
  - `runPrune` 保留 Host 的 `removed`（`removedSupported` 表示旧 Host 没有该字段）。
  - `#recordPruneReasons` **只查 `removed` 的映射**：查不到就 `unknown`，配额顺序猜测的代码已删除。
- `client-src/ui/sheets.js`：逐目录状态文案支持 `crash-residue`；`unknown` 显示「已删除（原因未知）」。

### 2.3 用例

- `test/log-persist.test.mjs`（Host 侧）
  - `prune 逐目录原因（removed）：4 目录混合原因由 Host 判定，deleted 与 removed.length 自洽`：
    崩溃残留（4 天前、closedAt=null）+ 保留期到期（5 天前）+ 容量淘汰候选（1 天前）+ 保留（当天），容量上限 = 保留目录大小。
    断言 dryRun 与真删两轮的 `removed` 都逐目录等于 `{crash-old:crash-residue, ret-5d:retention, cap-1d:capacity}`、
    `deleted === removed.length === 3`、三类目录真被删、保留目录还在且不在 `removed` 里、既有字段仍在。
  - `RPC logs/prune：汇总字段齐全…` 的键集断言加入 `removed`。
- `test/log-viewer.test.mjs`
  - `item27 · 逐目录删除原因照抄 Host：4 目录混合…`：Host 的 `removed` 顺序故意打乱，前端逐目录原因必须仍等于 Host；换一个模型实例（刷新）原因仍在。
  - `item27 · RPC 链路：logs/prune 的 removed 逐目录透传到前端（真实 handler + 真实归档）`：真实归档产生 removed，经真实 RPC 到达前端，`deleted === removed.length`。
  - `item27 · 旧 Host 没有 removed 字段：逐目录写「原因未知」，不按顺序猜`：`removedSupported === false`、两个目录都 `unknown`。
- `test/log-viewer-ui.test.mjs`：跨刷新用例的 prune 响应补上 `removed`，继续断言「保留期到期」文案。

### 2.4 实跑数字（4 目录混合逐目录对照）

```
=== B1. Host：4 目录混合原因（保留 / 容量 / 崩溃残留 / 保留不动） ===
  dryRun removed：[{"directoryName":"crash-old","reason":"crash-residue"},
                  {"directoryName":"ret-5d","reason":"retention"},
                  {"directoryName":"cap-1d","reason":"capacity"}]
  real  removed：同上
  deleted=3 removed.length=3 crashed=1 evicted=1
  [PASS] deleted 与 removed.length 自洽（3）
  [PASS] 三类原因逐目录正确
  [PASS] 三种原因对应的目录都被删
  [PASS] 保留不动的目录还在，也不在 removed 里

=== B2. 客户端逐目录照抄 Host，不按顺序猜 ===
  Host removed：同上
  前端逐目录：{"crash-old":"crash-residue","ret-5d":"retention","cap-1d":"capacity"}
  [PASS] 逐目录原因 = Host（不是按顺序猜）
  旧 Host（无 removed）逐目录：["unknown","unknown"]
  [PASS] 旧 Host 逐目录一律 unknown，不猜
```

### 2.5 变异

| 变异 | 做了什么 | 结果 |
|---|---|---|
| R2-B1 | 前端改回按汇总顺序猜原因 | **RED(3)**：4 目录混合、RPC 链路、旧 Host 三条 |
| R2-B2 | Host 把 `crash-residue` 全部压成 `retention`（三类→一类） | **RED(1)**：Host 4 目录混合用例 |
| R2-B3 | `logs/prune` 在 RPC 层删掉 `removed` 字段 | **RED(1)**：RPC 链路用例 |

---

## 3. 不许动 / 已闭环项复跑

- **格式与字段**：`lines.ndjson` / `meta.json` 没动；`logs/read` 的 `{bytes,eof,badLines,nextOffsetBytes}` 含义没动；`logs/prune` 既有字段含义没动（**只加 `removed`**）；六个默认值没动（`SETTINGS_DEFAULTS.logRetentionDays=3` 仍只是 Host 出厂默认/界面草稿的兜底，不再被当成用户设置下发）。
- **B 段安全复跑**（`deliverables/evidence/log-viewer-item27-rework2-evidence-output.txt` §C）：

```
  [PASS] 10 种恶意 directoryName 全拒（.. / ../outside / a/b / a\b / "" / . / .hidden /
         serial-log-1~1 / serial-log-1~1000 / serial-log-1\u0000x）
  [PASS] logs/settings 只读（攻击 payload 前后 retentionDays 相同）
  [PASS] logs/sessions 只列本项目（A） / （B）
```

- `test/log-persist.test.mjs` 复跑：31 / 31 pass（含归属闸、maxBytes、坏行、跨进程、容量、压缩、定时清理等）；
  `test/project-isolation.test.mjs` 11 / 11 pass（随全量 `npm test` 一起跑）。

---

## 4. 自证

### 4.1 `npm test` 与基线（**口径分开列清**）

| 树 | tests | pass | fail | 失败项 |
|---|---|---|---|---|
| **工作区（当前树）** | **914** | **911** | **3 实质** | ① `architecture: the documented L0 list matches the real core` ② `locale metadata is complete…` ③ `docs/DETAIL.md exists…` |
| **基线 `70933b5`**（`git archive` 导出到**仓库外**的 `%TEMP%` 副本；`node_modules` 用 junction） | 849 | 843 | **6 = 3 实质 + 3 伪影** | 实质同上 3 条；伪影 3 条：④ `.gitattributes 对产物与源码文本真实生效（text + eol=lf）` ⑤ `被跟踪的文本文件在仓库里存的就是 LF（挡住 CRLF 与单 CR 入库）` ⑥ `每个被跟踪文本文件都被钉住（text + eol=lf），二进制被标成 binary` |

- **实质失败逐条同名**：工作区与基线的 3 条实质失败完全一致，没有新增失败。
- **伪影为什么是 3 条**：基线副本里没有 `.git`，这三条 `git ls-files / check-attr` 类断言拿不到仓库；上一轮把副本放在**工作区内部**，`git` 向上找到了父仓库，所以只红 1 条（845/4）——**上一轮少算的 2 条就是这两条**。本轮改为导出到仓库外，复现复核的 849/843/6。
- 914 − 849 = **65** = 项 27 既有 29 条 + Host 侧 `log-persist` 30 条 + 本轮新增 6 条（A 清空 storage、A 四情况、Host 4 目录、RPC 链路、旧 Host unknown、界面清空 storage）。
- 原始输出：`deliverables/evidence/log-viewer-item27-rework2-npm-test.txt`、`...-baseline-test.txt`。

### 4.2 `build-client` 连跑两次

```
first  = 32DC1336237DAD04B13A37267B86009910B38C24A92538A1BB336AAE3F684846
second = 32DC1336237DAD04B13A37267B86009910B38C24A92538A1BB336AAE3F684846
same   = True
```

**SHA 变了的解释**：上一轮 `E0EB3B85…D419D5` 之后，本轮改了 `client-src/lib/i18n.js`（新增未设置/跟随 Host 文案、原因未知文案）、`client-src/ui/sheets.js`（空输入框与提示、pruneDaysUnset、crash-residue 文案）、`client-src/model/serial-log-settings-store.js`（来源与显式键落盘）、`client-src/model/serial-log-model.js`（来源、只 user 才下发、设置面板刷新）、`client-src/model/history-browser-model.js`（照抄 removed）——都是本轮 A/B 改动，`build-client` 已同步（`git status` 中 `client.js` 与 `client-src` 一致；`npm test` 的 `client-src` 漂移用例绿）。

### 4.3 源码与 `client.js` SHA256 还原

`deliverables/evidence/log-viewer-item27-rework2-mutations-output.txt` 的 `BEFORE` / `AFTER RESTORE` 逐文件相同（`ALL_RESTORED = true`）：

| 文件 | SHA256 |
|---|---|
| `client-src/model/serial-log-settings-store.js` | `5F80A712FEAD4D978DD74D152E4ABE714CFD9EC2366D56045C446841F73B0662` |
| `client-src/model/serial-log-model.js` | `1331D5EE1D8AFFA095382CE7F87D46E0CD7ED3CFD27ED64573A9A7D1F53E3194` |
| `client-src/model/history-browser-model.js` | `B657E09137E4E4B31A592471BF64B2C57BFAE78471EA08D55CD40763DEE6DAE7` |
| `client-src/ui/sheets.js` | `4F2836741DE472F4A08C7BCD501EEF2F327C0FD7260BF9A0A6F83275841B58EE` |
| `client-src/lib/i18n.js` | `D5F038AF29A65D0FAC8D99689AAD044D6588016082E70F7DEFFE4F3EF4960BC5` |
| `host/log-archive.js` | `1CE697D1ADF6A9E078BFE5417DD7897C313D6A21B459CE147EB87873C7611F29` |
| `host/rpc.js` | `D6A75CD64B529C7B17368AA8EA320B2942991464CC4F2D2374509CABC1A2D4D2` |
| `client.js` | `32DC1336237DAD04B13A37267B86009910B38C24A92538A1BB336AAE3F684846` |

用例文件：`test/log-viewer.test.mjs` `EA668401C6D69FB56EF05FCB65F0849740AF33AE3AAE6DC614013BAB7286EA9B`、
`test/log-viewer-ui.test.mjs` `000AA7160C056A1A10018317D0CAB38ACC2FF7F7C0ED401DCFA775BF50F8850A`、
`test/log-persist.test.mjs` `1B81964B893FC34E5EE690E6935AD3FB607749CED8C6D11E28D15588900B41C7`。

变异逐条：R2-A1 **RED(2)**、R2-A2 **RED(2)**、R2-B1 **RED(3)**、R2-B2 **RED(1)**、R2-B3 **RED(1)**；`ALL_RESTORED = true`。

### 4.4 新增用例逐条（全绿）

`test/log-viewer.test.mjs` 20/20、`test/log-viewer-ui.test.mjs` 14/14、`test/log-persist.test.mjs` 31/31。
与本轮两条直接相关的新增/修改用例：

| 用例 | 结果 |
|---|---|
| item27 · A4 真实链路：storage 被清空时不下发 days，Host 的 30 天生效，5 天前保留 | ✔ |
| item27 · A4 三种情况分开：键不存在 / 键存在且值=3 / 值非法（含 getItem 抛异常） | ✔ |
| item27 界面 · 保留天数未设置时为「未设置」并跟随 Host，不显示用户没设过的 3 | ✔ |
| item27 界面 · 清空 storage：请求不带 days，提示「未设置跟随 Host 30 天」，不出现「按 3 天保留」 | ✔ |
| prune 逐目录原因（removed）：4 目录混合原因由 Host 判定，deleted 与 removed.length 自洽 | ✔ |
| item27 · 逐目录删除原因照抄 Host：4 目录混合（保留 + 容量 + 崩溃残留 + 保留不动） | ✔ |
| item27 · RPC 链路：logs/prune 的 removed 逐目录透传到前端 | ✔ |
| item27 · 旧 Host 没有 removed 字段：逐目录写「原因未知」，不按顺序猜 | ✔ |

---

## 5. 剩余 / 边界

1. 基线本来就有的 3 条文档/架构失败（`architecture` / `locale metadata` / `docs/DETAIL.md`）与基线副本的 3 条 `.git` 伪影，均不属本卡范围；已按实质/伪影分开列清。
2. 旧版本 localStorage 里被写成 `logRetentionDays: 3` 的值无法区分「用户真设了 3」与「旧代码把默认值写进去」，现在按「键存在且值合法 = 用户设置」处理并下发 `days:3`（符合本轮「键存在且值=3 必须区分」的要求）；要纠正只能让用户清空一次。
3. `removed` 与 `deleted` 的自洽覆盖了 dryRun 与真删；但 `pruneAllProjects()` 的逐项目汇总仍按项目返回数组（定时清理日志只用聚合数），本卡没改它的形态。
4. 本轮没有改既有的 10 种恶意 `directoryName` 判据、归属闸、`maxBytes` 上限、`logs/settings` 只读、`logs/sessions` 只列本项目；复跑证据见 §3。

---

## 6. 复跑方式

```powershell
cd C:/Users/Administrator/orca/workspaces/dsh-io-workbench/log-persist
node --test --test-isolation=none test/log-viewer.test.mjs test/log-viewer-ui.test.mjs   # 20 + 14
node --test --test-isolation=none test/log-persist.test.mjs                             # 31
npm test                                                                                # 914 / 911 / 3（实质失败同基线）
node scripts/build-client.mjs                                                           # up to date；两次 SHA 相同
node deliverables/evidence/log-viewer-item27-rework2-evidence.mjs                       # A/B 实跑 + B 段安全
node deliverables/evidence/log-viewer-item27-rework2-mutations.mjs                      # 5 条变异全红 + SHA 还原
# 基线（导出到仓库外，避免 git 向上找到父仓库）：
$base="$env:TEMP\dsh-base-70933b5"; git archive --format=zip -o "$base.zip" 70933b5
Expand-Archive "$base.zip" $base; cmd /c "mklink /J `"$base\node_modules`" `"$(Resolve-Path node_modules)`""
Push-Location $base; npm test; Pop-Location   # 849 / 843 / 6（3 实质 + 3 伪影）
```
