# U-log-persist-retention · item 27 界面返工三报告（lead）

- 工作区 `C:/Users/Administrator/orca/workspaces/dsh-io-workbench/log-persist`，基线 `70933b5`，改动**未提交**
- 环境 Windows / NTFS / Node v24.15.0；实验都在 `%TEMP%` / 工作区的临时目录里做，没碰真实 `~/.dsh/.../logs`
- 范围：只做终审的三件小事（边界优先序文档+用例、`0`/负数文案、`dryRun` 口径）。**没有改任何行为判定**（优先序本来就是这个行为，本轮只是写进文档并钉死用例）；`lines.ndjson`/`meta.json` 格式、`logs/read` 既有字段含义、`logs/prune` 既有字段含义、六个默认值都没动。

---

## 0. 结论

| 收尾 | 改了什么 | 实跑断言 | 变异 |
|---|---|---|---|
| **1 · 边界优先序（唯一阻断）** | README 写清三句：① 同时超保留期且在容量顺序里 → `retention`；② 容量只在未超保留期的已收尾会话（存活目录）里挑最旧；③ 崩溃残留清理先于两层判定。`host/log-archive.js` 的 `prune` JSDoc 同步钉死优先序 | 同时命中两层：`removed=[{both-oldest:retention}]`、`evicted=0`、`keep-today` 还在；对照 `days=0` 时同一目录变成 `capacity`（证明它确实在容量顺序里）；4 目录：`crash-old:crash-residue / expired-5d:retention / mid-2d:capacity`、`evicted=1`、`deleted=3=removed.length` | R3-P1 → **RED(10)**，两条优先序用例都红 |
| **2 · `0`/负数文案** | `prune` 提示：`days <= 0` 一律写「不按天删除（仍受容量上限约束）」，不再把配置值拼进「按 N 天保留」 | 界面渲染树：`days=0` 与 `days=-1` 都显示「不按天删除（仍受容量上限约束）」，不含「按 0 天保留」「按 -1 天保留」 | R3-D1 → **RED(1)** |
| **3 · `dryRun` 口径** | README + `prune` JSDoc 写明：dryRun 时 `deleted` 也把容量淘汰候选算进去（只报不删），所以 `deleted === removed.length`；这是相对旧版的**口径变化**，真删口径不变。**行为未改** | dryRun 2 目录：`deleted=2`、`removed=[ret-5d:retention, cap-2d:capacity]`、目录都还在 | 无（只写文档） |

---

## 1. 收尾 1：边界优先序写进文档 + 三条断言

### 1.1 真实行为（终审实测，本轮原样确认）

- **崩溃残留先清**：`closedAt=null` 且目录 mtime 早于 `max(days, 1 天)` → 先记 `crash-residue`，不进入后面两层。
- **retention 赢**：已收尾且 `floor(age/1天) > days` 的目录由保留期删掉；即使它同时是容量顺序里最旧的，也不会被记成 `capacity`。
- **容量只在存活目录里挑**：容量淘汰的候选集是执行完上面两步后**剩下的已收尾会话**（未超保留期），按 `ageMs` 从旧到新整目录淘汰。

### 1.2 文档

`README.md` 保留期/配置章节改成明确的三句优先序（见 §0 表格），并把 `logs/prune` 的 `removed` 字段说明里补上「reason 由 Host 判定」。`host/log-archive.js` 的 `prune()` JSDoc 也把三条优先序和 dryRun 口径写在一起，避免只有 README 有、代码旁的说明没有。

### 1.3 用例（`test/log-persist.test.mjs`）

1. `prune 优先序：同时命中保留期与容量顺序时记 retention，容量不许抢`
   - 两个目录：`both-oldest`（5 天前，既超 3 天又是容量顺序最旧）+ `keep-today`（当天）；`maxBytes = keep-today 的字节数`。
   - 若容量先跑，`both-oldest` 会被当 `capacity` 删掉；实际结果是 `removed=[both-oldest:retention]`、`evicted=0`、`keep-today` 还在。
   - **对照组**：把保留期关掉（`days=0`）后，同一个目录变成 `removed=[both-oldest:capacity]`——证明它确实在容量顺序里，retention 是先手而不是「容量根本没得选」。
2. `prune 优先序：容量只在存活（未超保留期）的已收尾会话里淘汰；崩溃残留先清`
   - 四个目录：崩溃残留（4 天前、closedAt=null）、保留期到期（5 天前）、存活 2 天、存活 1 天；`maxBytes = 存活 1 天的字节数`。
   - 断言逐目录 `crash-old:crash-residue`、`expired-5d:retention`、`mid-2d:capacity`；`evicted === 1`（过期目录没被算成容量候选；崩溃目录也不参与）、`crashed === 1`、`deleted === 3 === removed.length`、最年轻的存活目录留下。

### 1.4 实跑（`deliverables/evidence/log-viewer-item27-rework3-evidence-output.txt`）

```
=== 1. 同时命中保留期与容量顺序：retention 赢 ===
  days=3 maxBytes=227（刚好只容得下 keep-today）
  removed=[{"directoryName":"both-oldest","reason":"retention"}]  evicted=0 deleted=1
  [PASS] 同时命中两层 → retention
  [PASS] 容量没有抢保留期的目录
  [PASS] keep-today 还在
  对照 days=0：removed=[{"directoryName":"both-oldest","reason":"capacity"}]  evicted=1 deleted=1
  [PASS] 保留期关闭后才轮到 capacity
  [PASS] deleted 与 removed.length 自洽

=== 2. 崩溃残留先清；容量只在存活（未超保留期）的已收尾会话里淘汰 ===
  removed=[{"directoryName":"crash-old","reason":"crash-residue"},
           {"directoryName":"expired-5d","reason":"retention"},
           {"directoryName":"mid-2d","reason":"capacity"}]
  evicted=1 crashed=1 deleted=3
  [PASS] 崩溃先清 → 保留期 → 容量，逐目录正确
  [PASS] 容量只淘汰了存活目录里最旧的 mid-2d
  [PASS] deleted 与 removed.length 自洽
  [PASS] 最年轻的存活目录留下
```

### 1.5 变异

| 变异 | 做了什么 | 结果 |
|---|---|---|
| R3-P1 | `if (ageMs <= closedCutoffMs)` → `if (true)`（把 retention 判定后置，所有已收尾都留到容量层） | **RED(10)**，其中包括两条「prune 优先序」用例；`removed` 从 retention 变成 capacity，断言直接红 |

---

## 2. 收尾 2：`0` / 负数的提示文案

### 2.1 修法

- `client-src/ui/sheets.js` 的 `pruneDone`：`days <= 0` 走独立分支，不再进「按 {days} 天保留」。
- `client-src/lib/i18n.js` 新增中/英 `pruneDaysDisabled`：
  - 中：「不按天删除（仍受容量上限约束）。」
  - 英：「Age-based deletion is off (the size cap still applies).」
- `0` 与负数按同一语义（Host 侧也是 `days <= 0` = 不按天删，容量仍生效）；`pruneDaysApplied` / `pruneDaysMismatch` / `pruneDaysUnset` 的既有分支不变。

### 2.2 用例与实跑

`test/log-viewer-ui.test.mjs` 新增：`item27 界面 · 保留天数 0/负数写「不按天删除」，不把配置值拼进句子`。对 `days=0`、`days=-1` 各起一次真实面板渲染，断言：

```
days=0  提示：已清理日志：没有需要删除的目录，释放 0 B。不按天删除（仍受容量上限约束）。
days=-1 提示：已清理日志：没有需要删除的目录，释放 0 B。不按天删除（仍受容量上限约束）。
[PASS] days=0 写清「不按天删除」 / [PASS] days=0 不写「按 0 天保留」
[PASS] days=-1 写清「不按天删除」 / [PASS] days=-1 不写「按 -1 天保留」
```

变异 **R3-D1**（把 `days <= 0` 分支改回 `false`，恢复拼接数字）→ **RED(1)**，正好打红这条。

---

## 3. 收尾 3：`dryRun` 口径

**行为没有改**，只写清：dryRun 下 `deleted` 也把容量淘汰候选算进去（只报不删），因此 `deleted === removed.length`；旧版 dryRun 的 `deleted` 只含保留期到期/崩溃残留、不含容量候选——这是**口径变化**，真删口径不变。

写入两处：
- `README.md` 的「`dryRun` 口径（相对旧版的明确变化）」条目；
- `host/log-archive.js` `prune()` 的 JSDoc（「`dryRun` 口径（相对旧版的变化）」）。

实跑（evidence §3）：

```
dryRun：deleted=2 removed=[{"directoryName":"ret-5d","reason":"retention"},
                            {"directoryName":"cap-2d","reason":"capacity"}] evicted=1 dryRun=true
[PASS] dryRun 的 deleted 含容量候选，且与 removed.length 一致
[PASS] 容量候选也在 dryRun 的 removed 里
[PASS] dryRun 不删保留期目录 / 容量候选
```

---

## 4. 自证

### 4.1 `npm test`：两个口径 + 抖动证明

| 树 / 条件 | tests | pass | fail | 失败项 |
|---|---|---|---|---|
| **工作区，常规跑**（`...-npm-test.txt`） | **917** | **914** | **3** | ① `architecture: the documented L0 list…` ② `locale metadata…` ③ `docs/DETAIL.md…` |
| **工作区，抖动那次**（`...-npm-test-flaked-996.txt`） | **917** | **913** | **4** | 同上 3 条 + ④ `2 万行连续滚动 3 秒…worst scroll frame 9.96ms … exceeds 8ms` |
| **基线 `70933b5` TEMP 副本，同命令同顺序 ×9 次** | 849 | 843 | **6** | 3 条实质（同名：architecture / locale / docs）+ 3 条无 `.git` 伪影（`.gitattributes…` / `被跟踪的文本文件…LF` / `每个被跟踪文本文件都被钉住…`）；**9 次里 2 万行滚动都是绿的** |

> 你给的 `914/910/4` 是**本轮新增 3 条用例之前**的树（914 = 旧数）；本轮加了 2 条 Host 优先序 + 1 条界面文案，所以现在是 917。抖动那次同样落在**第 4 条**，就是同一个 2 万行滚动用例。

**它与本卡产品 diff 无关的证据（同一用例、同一「重文件在前」顺序，两棵树并列）：**

| 顺序 | 工作区 | 基线 `70933b5` TEMP 副本 |
|---|---|---|
| `flash-tool.test.mjs` 然后 `log-render-budget.test.mjs`（同一条 node 命令、同一顺序） ×4 | 4 次里 1 次红：`worst scroll frame 8.27ms`；其余 3 次最坏 0.40/0.55/7.06ms | **4 次里 2 次红：8.87ms、9.93ms**；其余 2 次最坏 0.50/0.74ms |
| `log-render-budget.test.mjs` 单独跑 | **26/26 绿**，worst 3.32ms，median 0.121ms | **26/26 绿**，worst 3.78ms，median 0.271ms |

- 关键点：两棵树的 `median` 都在 **0.1–0.3ms**，只有 180 帧里偶尔一帧飙到 8–10ms——这是单帧 GC/调度尖刺，不是渲染路径变慢（否则 median 会一起涨）。
- **基线自己用「重文件在前」的顺序就能复现同样的断言失败**（`worst scroll frame 8.87ms / 9.93ms … exceeds 8ms`），说明 threshold 本身对前置重文件敏感；工作区整包跑时触发它的前置文件是新增的重测试 `test/log-persist.test.mjs`（字母序正好在 `log-render-budget` 前面），不是产品代码变慢。
- 证据文件：`...-baseline-flash-perf-fail-887.txt`、`...-baseline-flash-perf-fail-993.txt`、`...-baseline-flash-perf-green.txt`、`...-workspace-flash-perf-fail-827.txt`、`...-perf-alone.txt`、`...-baseline-perf-alone.txt`。

### 4.2 `build-client` 连跑两次

```
first  = 80575D90294F14FCA626037DF49A1D6D3EC20887DB53784D7C40B4D3C21A25A7
second = 80575D90294F14FCA626037DF49A1D6D3EC20887DB53784D7C40B4D3C21A25A7
same   = True
```

相对返工二的 `32DC1336…` 变了：本轮改了 `client-src/ui/sheets.js`（`days <= 0` 文案分支）与 `client-src/lib/i18n.js`（`pruneDaysDisabled` 中/英）；`build-client` 已同步（全量 `npm test` 的「client-src 漂移」用例绿）。

### 4.3 变异与 SHA256 还原

`...-rework3-mutations-output.txt`：`BEFORE` / `AFTER RESTORE` 逐文件相同（`ALL_RESTORED = true`）。

| 文件 | SHA256 |
|---|---|
| `host/log-archive.js` | `887567AB13E4F83A1D7AB4FFAD0086BCF0AA155E2E73C41A0AB9FC1F5C40AAAB` |
| `client-src/ui/sheets.js` | `79D8F0AAFF4BC24F189AA4376966DB0D35712E4A272CD67B5F7B2AB102ACD3D5` |
| `client-src/lib/i18n.js` | `B5FFF0D4682BD3604E1EC84227483D7D7DC30471DA81D0A32D619AB30EE170B1` |
| `client.js` | `80575D90294F14FCA626037DF49A1D6D3EC20887DB53784D7C40B4D3C21A25A7` |

用例文件：`test/log-persist.test.mjs` `D8A099148B2456A88AC11045C73748A813255988B8FEB45548FC4DB5185954A5`、
`test/log-viewer-ui.test.mjs` `DFD60F43CC8895004A731317A00F7A199E7B1538ADC80F88E8A1568802381271`。

变异逐条：**R3-P1 RED(10)**（含两条优先序用例）、**R3-D1 RED(1)**（0/负数文案），全部还原。

### 4.4 本轮新增用例

| 用例 | 结果 |
|---|---|
| prune 优先序：同时命中保留期与容量顺序时记 retention，容量不许抢 | ✔ |
| prune 优先序：容量只在存活（未超保留期）的已收尾会话里淘汰；崩溃残留先清 | ✔ |
| item27 界面 · 保留天数 0/负数写「不按天删除」，不把配置值拼进句子 | ✔ |

`test/log-persist.test.mjs` 33/33、`test/log-viewer-ui.test.mjs` 15/15、`test/log-viewer.test.mjs` 20/20（全量 917 条的一部分）。

---

## 5. 剩余 / 边界

1. 行为层面没有未完成项：优先序、0/负数文案、dryRun 口径都已落地/写明；B 段安全与上一轮两条（A/B）都没改松（全量 `npm test` 覆盖）。
2. 基线全量 9 次没抖出 2 万行用例；抖动的复现放在「同一用例 + 同一重文件前置顺序」上（基线 2/4 红），并给了 median/单帧数据说明是尖刺而非渲染变慢。
3. `0` 与负数在界面输入框里 `min=0` 挡负数，但 Host 环境变量/旧数据可能是负数，提示分支对两者都生效。

---

## 6. 复跑方式

```powershell
cd C:/Users/Administrator/orca/workspaces/dsh-io-workbench/log-persist
node --test --test-isolation=none test/log-persist.test.mjs test/log-viewer-ui.test.mjs   # 33 + 15
npm test                                                                                  # 917 / 914 / 3（常规）；抖动时为 917 / 913 / 4（第 4 条是 2 万行滚动）
node deliverables/evidence/log-viewer-item27-rework3-evidence.mjs                         # 优先序 / 0 与负数 / dryRun
node deliverables/evidence/log-viewer-item27-rework3-mutations.mjs                        # R3-P1、R3-D1 全红 + SHA 还原
# 基线副本（仓库外 TEMP，避免 git 向上找到父仓库）：
git archive --format=zip -o "$env:TEMP\base70933b5.zip" 70933b5
Expand-Archive "$env:TEMP\base70933b5.zip" "$env:TEMP\base70933b5"
cmd /c "mklink /J `"$env:TEMP\base70933b5\node_modules`" `"$(Resolve-Path node_modules)`""
Push-Location "$env:TEMP\base70933b5"; npm test; Pop-Location                  # 849 / 843 / 6（3 实质 + 3 伪影）
# 抖动并列复现（两棵树同一顺序）：
node --test --test-isolation=none test/flash-tool.test.mjs test/log-render-budget.test.mjs
```
