# U-log-persist-retention · item 27 后置 —— 查看器驻留「双闸门」报告

- 工作区（**未新建工作区/分支**，原样未提交）：`C:\Users\Administrator\orca\workspaces\dsh-io-workbench\log-persist`，分支 `yanen-bohoon/log-persist`，HEAD `70933b5`
- 来由：`deliverables/U-log-persist-retention-item27终审确认报告.md` 复核量出的风险——查看器驻留上限只有 40000 **行**，没有字节上限；一行 100 KB 时 4 万行 ≈ 3.9 GiB，一个面板就能吃穿渲染进程
- 环境：Windows / NTFS / Node v24.15.0；写盘只在 `%TEMP%\rev4-*`（基线副本与临时目录）与内存 localStorage，从未指向 `~/.dsh`
- 证据与可复跑脚本：`deliverables/evidence/log-viewer-byte-gate/`（脚本、原始输出、变异脚本与结果、两棵树 npm test 输出）
- 本轮只做查看器的内存闸门，没有别的重构；`lines.ndjson` / `meta.json` / `logs/read` 字段语义与 `MAX_LOG_LINES = 2000` 一律未动

## 0. 结论速览

| 验收项 | 结论 |
|---|---|
| ① 100 KB 长行灌入，在字节上限处停下，给出实际/估算对比 | **闭环**。90 页 × 100 KB 文本 → 驻留 **81 行 / 16,588,800 B（15.82 MiB）**；上限 16,777,216 B；再留一行 16,793,600 B > 上限，确实停在边界。记账值与「逐行 2×length」独立复算逐字节相等；V8 heap 实测 8,386,080 B（ASCII 走 one-byte，口径对 ASCII 是保守 2 倍） |
| ② 释放顺序从最旧开始，顺序确定可测 | **闭环**。行闸门逐页行号 `[[1],[1,2],[1,2,3],[1,2,3,4],[2,3,4,5],[3,4,5,6]]`；字节闸门 `[[1],[1,2],[1,2,3],[2,3,4],[3,4,5]]`。换成「从最新释放」必红 |
| ③ 到限提示出现且与 item 27 同一条文案 | **闭环**。两条闸门共用同一 i18n key/同一句模板；真实 `client.js` 渲染：行闸门「仅显示最近 40000 行（已丢弃更早的 50 行）…」、字节闸门「仅显示最近 8 行（已丢弃更早的 4 行）…」，逐字符等于模板替换 |
| ④ 行闸门与字节闸门各单独生效 | **闭环**。只撞行数时字节 100 B 远未到 16 MiB；只撞字节时驻留 5 行远未到 40000 |
| 变异必红（去字节闸门 / 去行闸门 / 改成从最新释放） | **闭环**。RED 4 / RED 4 / RED 1，逐条还原后 `ALL_RESTORED = true` |
| `npm test` 两棵树同顺序对比 | 工作区 **922 / 919 pass / 3 fail**（第二次 922/918/4，多的是一条既有时敏用例）；基线 `70933b5` 副本 **849 / 843 / 6**（3 条同名实质 + 3 条 `.git` 伪影）。实质失败集与基线**逐条同名**，本卡没带出新失败 |
| `build-client` 两次同 SHA、与 `client-src` 同步 | `B0460113…57AF08C` ×2；漂移用例 7/7 绿 |
| 冻结契约 | 本卡 diff 只碰客户端（查看器模型 + 提示的一个数字 + README）；`host/`、`lines.ndjson`、`meta.json`、`logs/read` 一个字节没动 |

## 1. 改了什么

### 1.1 `client-src/model/archive-viewer-model.js`（闸门本体，客户端）

- 新增常量 `MAX_VIEWER_BYTES = 16 * 1024 * 1024`（16 MiB）与 `VIEWER_BYTES_PER_CHAR = 2`；`MAX_VIEWER_LINES = 40000` **原值不动**。
- 新增 `estimateViewerLineBytes(line) = text.length * 2`：一行的驻留字节估算，口径写死在函数注释里（UTF-16、每码元 2 B），误差方向也在注释与 README 里说清。
- 构造函数新增 `maxResidentLines` / `maxResidentBytes`（默认即上两条），非法值回落到默认——两道上限都必须真实存在，验收才能用小上限逼出边界。
- 新增 `#residentBytes` 记账：追加页时累加，释放时扣减，不再每次重算全表。
- 新增 `#trimResident()`：**行数闸门 + 字节闸门**，任一超限就**从最旧的行开始释放**；先算要丢几条、再一次性 `slice`，避免逐条 `shift` 的 O(n²)。顺序是确定的：只按驻留顺序从头丢，不挑「最占内存的那一行」。
- `getSnapshot()` 新增 `residentBytes`（当前驻留估算字节）与 `residentLimitBytes`（字节上限）；`residentLimit` 改为反映可配的行上限；`coverageLimited` 语义扩成「任一闸门撞限」。
- **一个被闸门放大出来的既有缺陷顺手修掉**：行号原先用 `this.#lines.length` 当基数，丢旧行之后新行会跟旧行**重号**（第一次实测序列出现过 `[3,4,5,5]`）。字节闸门让丢旧行比 4 万行早得多，这个错会被大面积放大；改成按「已解析好行总数」`#linesSeen` 递增。行号仍然是文件里的行号，坏行不占号（既有行为）。

### 1.2 `client-src/ui/sheets.js`（提示）

- 覆盖提示 `kept` 从「行数上限」改成**真实驻留行数** `view.loadedLines`：字节闸门先触发时不会拿 40000 冒充实际只显示 8 行；行闸门触发时数值仍是 40000，句子不变。
- 两条闸门共用**同一条**提示（同一个 `data-dsl-log-viewer-coverage`、同一个 i18n key），没有第二句提示、没有静默丢弃。

### 1.3 `README.md`（配置说明）

`### 界面侧消费（item 27）` 的「只读查看器」一条改写：两道闸门的默认值（`MAX_VIEWER_LINES = 40000` / `MAX_VIEWER_BYTES = 16 MiB`，构造参数 `maxResidentLines` / `maxResidentBytes`）、**从最旧释放**、UTF-16 的 `2 × length` 口径、误差三个方向（ASCII one-byte ⇒ 保守 2 倍；非 Latin-1 ⇒ 2 B/码元基本相等；字符串头/行对象固定开销未计）、以及「两条闸门共用一条提示」全部写进文档。

### 1.4 用例与证据

- `test/log-viewer.test.mjs`：+4 条（默认值与 UTF-16 口径、①100 KB 长行停在字节上限、②释放顺序逐页序列、④两条闸门各自单独生效）。
- `test/log-viewer-ui.test.mjs`：+1 条（③字节闸门撞限也必须提示，且与行闸门同一条文案，走真实 `client.js` 渲染树）。
- `client.js` 重新 `build-client`（改动进入生成区）。

## 2. 字节口径与误差

- **口径**：`估算字节 = 2 × text.length`。JS 字符串在 V8 里按 UTF-16 计，每个码元 2 字节；**不拿字符数冒充字节数**，也不拿文件里的 UTF-8 字节数冒充内存占用。
- 实测对照（`gate-evidence.mjs` §0/①b）：同样 10000 个码元的一行，按口径记 20000 B；同一行在文件里 UTF-8 是 10000 B（ASCII）或 30000 B（中文）——两者都不是「内存里的字符数据」。
- 三个方向的误差，全都写在代码注释与 README：
  1. **纯 ASCII**：V8 内部用 one-byte 表示（1 B/码元），按 2 B 记 ⇒ **保守 2 倍**，闸门提前停，安全方向。①那条的 heap 实测 8,386,080 B vs 记账 16,588,800 B 正是这个差距。
  2. **非 Latin-1（中文等）**：真的 2 B/码元，估算与字符数据基本相等。
  3. **未计固定开销**：V8 字符串头（约 16~24 B）+ 行对象与 `index/hostTime/source` 字段（每行几十字节）；4 万行上限时这部分在几 MiB 量级，相对 16 MiB 的闸门小一个数量级，所以不逐字段精算。
- 为什么不用「更精的估法」：逐字段精算要引入每行魔法常数，误差没小到值得，反而更难解释；`2 × length` 的误差方向是保守的，且逐字节可复算（测试里独立再算一遍 `2×length` 和，与记账值相等）。

## 3. 四组用例实跑数字（`gate-evidence.mjs`，`ALL PASS`）

### ① 100 KB 长行连续灌入，停在上限处

```
每行文本 102400 码元 → 记账 204800 B（200.00 KiB）
页数 90 / 90，读页耗时 350.6 ms
驻留行数 = 81（行闸门 40000 远未到 → 这场是字节闸门单独触发）
记账驻留字节 = 16588800 B (15.82 MiB)
独立复算 2×length 和 = 16588800 B (15.82 MiB)     ← 实际 = 估算，逐字节相等
字节上限 = 16777216 B (16.00 MiB)
再留一行 = 16793600 B > 上限                       ← 确实停在上限处，不是提前收手
已丢弃最旧 = 9 行；驻留行号 10..90                 ← 只丢最旧，保留最新尾段
V8 heapUsed 增量 = 8386080 B (8.00 MiB)            ← ASCII one-byte，口径保守 2 倍
```

### ② 释放顺序从最旧开始（逐页行号序列）

```
行闸门（上限 4 行）：[[1],[1,2],[1,2,3],[1,2,3,4],[2,3,4,5],[3,4,5,6]]   丢 2 行
字节闸门（20 B/行，上限 60 B）：[[1],[1,2],[1,2,3],[2,3,4],[3,4,5]]       驻留 60 B，丢 2 行
```

### ③ 提示出现，且文案与 item 27 一致（真实 `client.js` 渲染树）

```
③-a 行闸门：loadedLines=40000 dropped=50 residentBytes=778100
     提示文本 = 仅显示最近 40000 行（已丢弃更早的 50 行）；更早的内容请在文件里查看。
③-b 字节闸门：loadedLines=8 dropped=4 residentBytes=16777216（上限 16777216）
     提示文本 = 仅显示最近 8 行（已丢弃更早的 4 行）；更早的内容请在文件里查看。
```

两段文本都逐字符等于 `zh.logViewerCoverageLimited` 模板替换后的结果——**同一句文案**，只是数字不同；`data-dsl-log-viewer-coverage` 节点各自只出现一次（不会出现两句互相打架的提示）。

### ④ 两道闸门各自单独生效

```
④-a 只撞行闸门（上限 5 行 / 字节上限 16 MiB）：loadedLines=5 residentBytes=100 dropped=3
     → 停在 5 行；只驻留 100 B，字节闸门离上限极远
④-b 只撞字节闸门（上限 40000 行 / 100 B）：loadedLines=5 residentBytes=100 dropped=3
     → 停在 5 行；行闸门（40000）离得很远
```

## 4. 变异必红（亲跑，`mutations.ps1`）

| 变异 | 注入点 | 结果 | 打红的用例 |
|---|---|---|---|
| **M1 去掉字节闸门** | `bytes > this.#maxBytes` → `bytes > Number.MAX_SAFE_INTEGER` | **RED 4 / 40**（36 pass） | 释放顺序·双闸门 / 字节闸门 100 KB 停在 16 MiB / 两闸门各单独生效 / 界面·字节闸门提示 |
| **M2 去掉行闸门** | `Math.max(0, lines.length - this.#maxLines)` → `0` | **RED 4 / 40**（36 pass） | 分页边界 10 万行 / 释放顺序·双闸门 / 两闸门各单独生效 / 界面·撞 40000 行提示 |
| **M3 改成从最新释放** | `this.#lines = lines.slice(dropCount)` → `slice(0, length - dropCount)` | **RED 1 / 40**（39 pass） | 释放顺序：双闸门都从最旧的行开始丢 |

注入前 = 还原后逐文件 SHA256：

```
BEFORE model  = 1FDF6FDDEBBB578FFAF9AE17BAB30852DF2D0794C0B95A98D730E2D2A56B5103
AFTER  model  = 1FDF6FDDEBBB578FFAF9AE17BAB30852DF2D0794C0B95A98D730E2D2A56B5103  SAME=True
BEFORE client = B04601132ADCF10D01C9AAABA70CC51C9ECF80A60D40001D412A30DA957AF08C
AFTER  client = B04601132ADCF10D01C9AAABA70CC51C9ECF80A60D40001D412A30DA957AF08C  SAME=True
ALL_RESTORED = True
```

M3 只有一个用例红是**预期**：它改的是释放方向，只有「释放顺序」这条把行号序列钉死；M1/M2 则同时打红顺序用例（闸门消失后保留集合也变了）。

## 5. `npm test`：两棵树同顺序对比（自己跑，不引用别人数字）

命令（两棵树都相同，`package.json` 的 `node --test --test-isolation=none "test/*.test.mjs"`）：

```powershell
# 基线副本（仓库外、无 .git，node_modules 用 junction 指回工作区）
git archive --format=zip -o "$env:TEMP\rev4-base-70933b5.zip" 70933b5
Expand-Archive … -DestinationPath "$env:TEMP\rev4-base-70933b5"
cmd /c mklink /J "$env:TEMP\rev4-base-70933b5\node_modules" "<workspace>\node_modules"
cd <workspace>;                                   $env:DSH_HOME="$env:TEMP\dsh-ws-full";  npm test
cd "$env:TEMP\rev4-base-70933b5";                 $env:DSH_HOME="$env:TEMP\dsh-rev4-base-home"; npm test
```

| 树 | tests | pass | fail | 失败项 |
|---|---|---|---|---|
| **工作区（第 1 次）** | **922** | **919** | **3** | `architecture: the documented L0 list matches the real core`、`locale metadata is complete…`、`docs/DETAIL.md exists…` |
| **工作区（第 2 次）** | **922** | **918** | **4** | 上面 3 条 **+** `2 万行连续滚动 3 秒：单帧 ≤ 8ms…`（worst **15.08ms**） |
| **基线 `70933b5`（第 1 次）** | **849** | **843** | **6** | 上面 3 条同名 **+** 3 条 `.git` 伪影：`.gitattributes 对产物与源码文本真实生效`、`每个被跟踪文本文件都被钉住`、`被跟踪的文本文件在仓库里存的就是 LF` |
| **基线 `70933b5`（第 2 次）** | **849** | **843** | **6** | 与第 1 次逐条同名 |

- **实质失败集与基线逐条同名**：`docs/ARCHITECTURE.md`、`docs/DETAIL.md` 两份文档在当前仓库里根本不存在（`git ls-files docs` 只有两张 png），两条 locale/manifest 也指向它们——与基线完全一样，不是本卡带出来的。
- 数量对得上：**849（基线）+ 33（`log-persist.test.mjs`）+ 24（`log-viewer.test.mjs`）+ 16（`log-viewer-ui.test.mjs`）= 922**。本卡在这三份文件里新增 5 条（查看器 4 条、界面 1 条）。上一份终审报告记的 914 在本机无法复现，但本次 922 可被上面这条加法逐项核清，且不影响失败集对比结论。
- **那条 8ms 用例的伪影/实质分辨**（`perf-order-compare.txt`，全部本机亲跑）：

```
孤立跑 test/log-render-budget.test.mjs，7 次（WS = 工作区，BASE = 基线副本）
  WS  : 8.382(exit=1) / 4.302 / 5.033 / 4.321 / 5.696 / 4.005 / 3.971   → 7 次里红 1 次
  BASE: 4.216 / 3.620 / 1.987 / 3.872 / 3.992 / 3.426 / 5.257           → 7 次全绿，最大 5.257
同顺序两文件（两棵树都有的重文件）serial-log + render，各 2 次
  WS  : 6.242 / 3.489      BASE: 5.025 / 3.172                          → 都绿，量级相同
工作区真实相邻（全量 glob 里 log-persist 紧挨在 render 前；基线没有这个文件）
  log-persist + render：8.552 / 9.977                                    → 2/2 红
本卡新增重文件在前
  log-viewer + render：0.637 / 1.030                                     → 2/2 绿
```

  结论：这正是上一份报告记过的**既有时间敏感用例**（阈值 8ms、本机余量约 0，重文件在前时 GC 压力把尾帧顶上去；基线自己的重文件也能挤红它）。本卡没有碰视口热路径（`lib/log-viewport.js` / `ui/log-view.js` / `ui/panel.js` 一行未改，`ui/sheets.js` 只改提示里的一个数字，且提示不在每帧渲染路径上），而且在它前面放**本卡新增的**重文件时 2/2 绿。按「两棵树同顺序对比」记账时要注明这一条是既有伪影，不是本卡的新失败。
- 原始输出：`npm-test-workspace.txt`、`npm-test-workspace2.txt`、`npm-test-baseline.txt`、`npm-test-baseline2.txt`、`perf-order-compare.txt`。

## 6. `build-client` 与产物同步

```
node scripts/build-client.mjs → client.js generated regions already up to date
h1 = B04601132ADCF10D01C9AAABA70CC51C9ECF80A60D40001D412A30DA957AF08C
h2 = B04601132ADCF10D01C9AAABA70CC51C9ECF80A60D40001D412A30DA957AF08C   same = True
node --test --test-isolation=none test/client-src-drift.test.mjs → 7 / 7 pass
  （含 client.js generated regions match their client-src sources 绿）
```

相对上一轮 `32DC1336…F684846` 的变化只来自本卡两处客户端改动（`archive-viewer-model.js` 与 `sheets.js` 的一个数字），`build-client` 已把它们内联进 `client.js`。

## 7. 冻结契约逐项核对（本卡没改）

| 契约 | 本卡的处置 |
|---|---|
| `lines.ndjson` 格式（`t/s/x`） | 未改；本卡 diff 不含 `host/` 与写入器 |
| `meta.json` 六键 | 未改 |
| `logs/read` 既有字段 `{bytes,eof,badLines,nextOffsetBytes}` | 未改；分页只按字节切，闸门只作用于**客户端驻留**，不向 Host 多要一个字节 |
| `logs/prune` 既有字段 | 未改 |
| `MAX_LOG_LINES = 2000`（实时滚动缓冲） | 未改（`client-src/lib/model-constants.js:55` 仍是 2000）；本卡只碰落盘日志查看器 |
| 既有 40000 行上限 | 数值不动，只是可被构造参数覆盖（默认仍是 40000） |
| 提示文案 | 句子模板不动；只有 `kept` 从「行数上限」改成「真实驻留行数」（行闸门场景下数值仍是 40000，既有界面用例照旧绿） |

## 8. 环境干净

- 写盘只在 `%TEMP%\rev4-*`（基线副本、临时 DSH_HOME）与内存 localStorage；`~/.dsh/logs`、`~/.dsh/storages/io-workbench/logs`、`%APPDATA%\dsh\logs` 结束态全是 `False`。
- 变异改过的两个文件已按 SHA256 逐字节还原；`git status` 与开工时逐项一致（17 个 `M` + 同一批未跟踪文件，本卡只在未跟踪文件里加内容）。

## 9. 复跑方式

```powershell
cd C:\Users\Administrator\orca\workspaces\dsh-io-workbench\log-persist
node --expose-gc deliverables/evidence/log-viewer-byte-gate/gate-evidence.mjs   # 四组用例 + 口径误差
powershell -NoProfile -ExecutionPolicy Bypass -File deliverables/evidence/log-viewer-byte-gate/mutations.ps1  # 三条变异 + 还原核 SHA
npm test                                                                        # 922 / 919 / 3（本机第一次）
node scripts/build-client.mjs; (Get-FileHash client.js -Algorithm SHA256).Hash   # 两次同 SHA
```

## 10. 剩下什么

1. **没有未完成项**。四条验收、三条变异、两棵树 npm test、两次构建同 SHA、产物与源码同步、冻结契约都已实测。
2. 仍需评审确认的两点（**不阻断**）：
   - 提示里的 `kept` 从「上限」改为「真实驻留行数」：句子没变、行闸门场景数值不变，但这是对既有提示「数字口径」的一处调整，按契约冻结口径应记录在案。
   - 8ms 视口用例仍是机器敏感（本机孤立 7 次里也红过 1 次，worst 8.38ms）。**建议**另开一条把它改稳（取中位数/剔除首帧/阈值跟机器基准挂钩），否则每次验收都会再吵一次。
3. 字节上限取 **16 MiB** 的理由也写进 README：它挡的是「几行超大行」的放大，16 MiB 相当于 8M 个码元；如果以后想把默认值调大，只要改 `MAX_VIEWER_BYTES` 一处（或用构造参数），闸门逻辑与提示都不用动。

---

# 追加（item 28 评审后 · B 的文档口径订正）

- 来由：`deliverables/U-log-persist-retention-item28评审报告.md` §3/§8/§10——A/C/D/E 闭环，**只有 B 未闭环**：原文把 `2×length` 写成「误差方向偏安全」，而实测中文长行就低估 1.5%、4 万行短行低估 5–12 倍、最坏组合实测 22.24 MiB。本轮**只改文字与注释**：闸门逻辑、默认值、用例、变异、提示文案一律没动。
- 未提交的工作区状态与上一轮一致（17 个 `M` + 同一批未跟踪项）；`client-src/model/archive-viewer-model.js` 只动了注释行，`estimateViewerLineBytes` 的函数体仍只有 `text.length * VIEWER_BYTES_PER_CHAR` 一行。

## 11. 四条文字 + 一处注释的改法（逐条对 §8）

| §8 | 位置 | 改前 | 改后 |
|---|---|---|---|
| 1 | README §339 | 「每行几十字节，4 万行上限在几 MiB 量级」 | 「实测 **93–163 B/行**（ASCII 12 码元 92.8 B、中文 6 码元 132.8 B、混合 15 码元 162.5 B）；4 万行约 **5.0–6.5 MiB**，即名义 16 MiB 上限的约 **1/3～1/2**」 |
| 2 | README §339 | 「固定开销那部分没算，占用量级**远小于** 16 MiB 的闸门」+「**保守 2 倍**（闸门会提前停，**安全方向**）」 | 「整体误差方向是**低估，不是偏安全**」；中文长行约低估 1.5%、4 万行短行 5–12 倍（0.08–0.21×）、最坏组合实测 **22.24 MiB**（比名义 16 MiB 高 6.24 MiB）；**不要把 `2×length` 当成精确上界**；有界性建立在**行数闸门**上：`MAX_VIEWER_LINES = 40000` 硬闸门 + 每行开销有上界 ⇒ 真实占用上界 ≈ **22–25 MiB** 量级 |
| 3 | README §339 | 「**两个方向**的误差都写清楚」（后面其实列了三条） | 「误差有**三个方向**」 |
| 4 | `archive-viewer-model.js` | `MAX_VIEWER_BYTES` 文档注释、`estimateViewerLineBytes` 注释、`MAX_VIEWER_LINES` 一行注释里都写「每行几十字节 / 几 MiB 量级」 | 与 README 同口径：字符串内容字节数、实测 93–163 B/行、整体低估（1.5% / 5–12 倍 / 22.24 MiB）、有界性靠行闸门（≈22–25 MiB）、不做逐字段精算 |

### 11.1 README §339「只读查看器」那一条的现文（逐句，逐字）

> - **只读查看器**：分页拉 `serialLog/logs/read`（固定 `maxBytes`，靠 `nextOffsetBytes` 推进），**不把整份文件读进内存**。驻留内存的内容有**两道闸门**，默认值都写死在这里：`MAX_VIEWER_LINES = 40000` 行与 `MAX_VIEWER_BYTES = 16 MiB`（`16777216` B，构造函数参数 `maxResidentLines` / `maxResidentBytes` 可覆盖）。任一超限就**从最旧的行开始释放**（顺序确定：只按驻留顺序从头丢，不挑「最占内存的那一行」；先丢再切一次片，不是逐条 shift）。**字节口径是 UTF-16**：JS 字符串在 V8 里每个码元 2 字节，所以每行按 `2 × text.length` 估算，**不拿字符数冒充字节数**；这个估算**只是字符串内容字节数**，不含每行对象的固定开销（头部/对齐），误差有三个方向：① 纯 ASCII 文本 V8 内部用 one-byte 表示（1 B/码元），按 2 B 计，这一项单独看是**偏保守 2 倍**（相对 ASCII 的字符数据）；② 中文等非 Latin-1 文本才是真的 2 B/码元，估算与字符数据基本相等；③ 每行对象的固定开销**完全没算**，实测 **93–163 B/行**（ASCII 12 码元 92.8 B、中文 6 码元 132.8 B、混合 15 码元 162.5 B；4 万行约 5.0–6.5 MiB，即名义 16 MiB 上限的约 1/3～1/2）。所以**整体误差方向是低估，不是偏安全**：中文长行实测低估约 1.5%（CJK 没有 ASCII 的那 2 倍余量来吸收固定开销），4 万行短行可低估 5–12 倍（估算只有实际的 0.08–0.21×），最坏组合（4 万行 × 200 中文字）实测真实占用 **22.24 MiB**，比名义 16 MiB 高约 6.24 MiB。**不要把 `2×length` 当成精确上界。** 但它仍然**有界**，而且有界性建立在**行数闸门**上、不建立在「估算偏保守」上：`MAX_VIEWER_LINES = 40000` 是硬闸门，每行对象的固定开销有上界（实测 ≤ 163 B/行，ConsString 节点也只有几十字节），所以真实占用上界 ≈ **22–25 MiB** 量级；相对它要挡的「一行 100 KB × 4 万行 ≈ 3.8 GiB（3906 MiB）」小约 155–175 倍，渲染进程不会被吃穿。**为什么必须有字节这道闸**：一行 100 KB 时 4 万行 ≈ 3.8 GiB，只按行数兜底会把渲染进程吃穿。两道闸门触发的是**同一条**界面提示（同一个 i18n key，`kept` 用真实驻留行数）：「仅显示最近 N 行（已丢弃更早的 K 行）；更早的内容请在文件里查看」——**不许静默丢**。按行号区间与按来源（`rx`/`tx`/`flash`/`sys`）过滤都在**客户端**做，只作用于已加载的页（Host 的分页只按字节切，要按行号/来源裁剪就得先知道每行是什么，那等于整份读一遍）；只要过滤生效，界面上就常驻提示「过滤只作用于已加载的 N 行」。行号是文件里的行号，不随过滤重排。长行沿用实时日志的 `nowrap` + 省略号，DOM 里始终是全文，复制取原文。

逐句核对要点：① 不再出现「每行几十字节」「远小于 16 MiB」「安全方向」；②「保守 2 倍」被限定为**ASCII 字符数据这一项**，并紧接一句「整体误差方向是低估，不是偏安全」；③ 有界性明确建立在行闸门上（`MAX_VIEWER_LINES = 40000`），不是建立在「估算偏保守」上；④ 三个方向与 §8 的三条一一对应。

### 11.2 代码注释（三处，全部与 README 同口径）

`client-src/model/archive-viewer-model.js`：

- `MAX_VIEWER_LINES`（第 22 行）：`4 万行 × 约 100 B 的文本 ≈ 4 MB 字符数据（不含每行对象开销）`
- `MAX_VIEWER_BYTES` 文档注释：`驻留内容的字节上限（**按字符串内容估算**，不是精确 heap 占用）` …「这个估算只覆盖字符串内容，不含每行对象的固定开销（头部/对齐，实测 93–163 B/行），所以**整体方向是低估、不是偏安全**：中文长行约低估 1.5%，4 万行短行可低估 5–12 倍，最坏组合（4 万行 × 200 中文字）实测真实占用 22.24 MiB，比名义 16 MiB 高 6.24 MiB。**别把它当精确上界**：真正兜住上界的是 `MAX_VIEWER_LINES` 这道硬闸门 + 每行开销有上界 ≈ 22–25 MiB」
- `estimateViewerLineBytes` 注释：`这只是**字符串内容**的字节数` …「误差方向**整体是低估，不是偏安全**……**不要把它当成精确上界**：真正兜住上界的是 `MAX_VIEWER_LINES` 这道硬闸门 + 每行固定开销有上界（≈ 22–25 MiB）」

全文再搜 `保守|上界|几十字节|远小于|偏安全|安全方向`，代码里只剩这三处**订正后**的表述，没有第二套口径。

## 12. 名义 16 MiB / 实测上界的对照（我自己的复算）

复算脚本：`deliverables/evidence/log-viewer-byte-gate/r2-heap-probe.mjs`（`node --expose-gc`，前后各 `gc()` 一次再取 `heapUsed`；假 Host 现算分页，不落盘），原始输出 `r2-heap-probe-output.txt`。

| 场景 | 驻留 | 名义/估算 | 实测 heapUsed 增量 | 占比 | 方向 |
|---|---|---|---|---|---|
| **W 最坏组合**：4 万行 × 200 中文字（行闸门兜住，字节闸门不触发） | 40000 行 | 16,000,000 B（15.26 MiB） | **23,002,768 B（21.94 MiB）** | 估算/实测 0.70× | **低估，超名义上限 5.94 MiB** |
| S 4 万行 × 12 码元 ASCII | 40000 行 | 960,000 B（0.92 MiB） | 3,398,416 B（3.24 MiB） | 0.28× | 低估 3.54× |
| L 163 行 × 51200 码元中文（字节闸门） | 163 行 | 16,691,200 B（15.92 MiB） | 16,877,520 B（16.10 MiB） | 0.99× | 低估 1.1%（+186,320 B） |

- **与评审报告的数字对得上方向与量级**：评审 B6 实测 **22.24 MiB**、我复算 **21.94 MiB**（差 0.30 MiB，来自分页粒度与 gc 时机）；评审 B2 中文长行低估 1.5%、我复算 1.1%；评审 B3–B5 每行 92.8–162.5 B，我复算折成 **61–175 B/行**（同样随分页粒度浮动）——**方向全部是低估，没有一个是「偏安全」**。
- **上界 22–25 MiB 的推导**（写进 README 的那句）：行闸门硬停在 40000 行；每行固定开销实测上界 ≤ 163 B/行（评审值；我复算最坏 175 B/行）⇒ 最坏组合 22.24 MiB / 21.94 MiB，加余量后 **≈ 22–25 MiB**；与它要挡的 3.8 GiB（3906 MiB）差 **155–175 倍**。所以「有界」来自**行数闸门 + 每行开销有上界**，不来自估算偏保守。
- 对照一句要保留的诚实结论：**名义 16 MiB 不是真实上界**，真实上界是 22–25 MiB 量级；`2×length` 只覆盖字符串内容。

## 13. `npm test`（口径不变，四类分开列）

| 类 | tests | pass | fail | 失败项 |
|---|---|---|---|---|
| 工作区 · 第 1 次（本卡改动后） | 922 | **918** | **4** | 3 条实质同名 + `2 万行连续滚动…8ms`（worst **11.91ms**） |
| 工作区 · 第 2 次（本卡改动后） | 922 | **919** | **3** | 仅 3 条实质同名（perf worst **0.363ms**，绿） |
| 基线 `70933b5` 副本 · 第 1 次 | 849 | **843** | **6** | 3 条实质同名 + 3 条 `.git` 伪影 |
| 基线 `70933b5` 副本 · 第 2 次 | 849 | **843** | **6** | 同上，逐条同名 |

- 3 条实质失败 = `docs/ARCHITECTURE.md` / `locale meta.detail` / `docs/DETAIL.md`（仓库里 `docs/*.md` 本来就不存在），与基线逐条同名。
- 8ms 用例仍按上一轮记的「既有测试卫生问题」处理（本卡不动它，另开卡）：基线两次均绿（worst 0.363ms），工作区两次跑出绿/红各一次。
- 原始输出：`npm-test-workspace-r2.txt`、`npm-test-workspace-r2b.txt`、`npm-test-baseline-r2.txt`。

## 14. `build-client` 与产物同步（本卡有新 SHA）

```
node scripts/build-client.mjs → client.js rebuilt: model/archive-viewer-model    （注释在生成区内）
h1 = 5C16F826932713A7FAF368749DFDE6084A522584E758C942CC0A41F2A9DEF900
h2 = 5C16F826932713A7FAF368749DFDE6084A522584E758C942CC0A41F2A9DEF900   same = True
node --test --test-isolation=none test/client-src-drift.test.mjs → 7 / 7 pass
```

- 与上一轮 `B04601132ADCF10D01C9AAABA70CC51C9ECF80A60D40001D412A30DA957AF08C` 的差异**只来自三处注释文字**（`model/archive-viewer-model` 生成区的注释被内联进 `client.js`），函数体与常量值没有任何变化；两次构建同 SHA，漂移用例绿。

## 15. 本卡明确没动的东西

`estimateViewerLineBytes` 函数体、`MAX_VIEWER_BYTES = 16 * 1024 * 1024` 与 `MAX_VIEWER_LINES = 40000` 的**值**、`#trimResident()` 的释放逻辑、`residentBytes` 记账、快照字段、i18n 提示文案与 `sheets.js`、三条变异脚本、两条用例文件、`host/` 下所有文件、`lines.ndjson` / `meta.json` / `logs/read` 契约——全部零改动；本卡 diff 只有 README 一条、`archive-viewer-model.js` 的注释、重建的 `client.js`、新证据脚本与本报告。

