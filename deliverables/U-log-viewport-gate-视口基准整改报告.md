# 视口滚动基准整改报告：把「会撒谎的 8ms 判据」换成体量倍数 + 分位数

- 工作区：`C:\Users\Administrator\orca\workspaces\dsh-io-workbench\log-persist`，分支 `yanen-bohoon/log-persist`，HEAD `70933b5`（未新建工作区、未新建分支、未提交）
- 基线副本（同顺序对照用）：`git archive 70933b5` 解到 `%TEMP%\perfgate\base70933b5`（仓库外、无 `.git`、`node_modules` 用 junction 指回工作区）
- 环境：Windows / NTFS / Node v24.15.0 / `node --test --test-isolation=none`（与 `npm test` 同参数）
- 证据目录：`deliverables/evidence/log-perf-gate/`（原始日志、脚本、逐次数值都在里面）
- 只改一条用例、只改测试：产品代码 0 字节改动（§6 有 SHA 与 `client.js` 无 diff 实证）

**一条必须先说的更正**：这张卡写的 `test/client.test.mjs` 里**没有**这条基准（那个文件里连「2 万行」「滚动」「帧」都没有，只有窄屏布局与 8px/27px 的几何断言）。这条「2 万行滚动」用例的真身在 `test/log-render-budget.test.mjs`（原第 405 行）。我按「这条用例」定位、只改它；证据里的路径也都是 `log-render-budget.test.mjs`。

---

## 0. 结论速览

| 验收项 | 结论 | 关键数字 |
|---|---|---|
| 1. 换掉绝对阈值 | **完成** | 判据① `median ≤ 8ms` + `p95 ≤ 8ms`（180 帧的 170 号）；判据② `大缓冲 median ≤ 小缓冲 median × 1.5 + 0.25ms`。`worst` 降级为**只打印不判红**的 GC 探针 |
| 2. 仍守「成本不随行数增长」 | **完成，且真能抓到** | 2 万 vs 4 千（行数 ×5，每帧都画 30 行）中位数比值：常量成本 24 次实测 **0.91~1.10**；线性成本变异 M2 实测 **3.12** → 红。检测下限每行约 20ns（2 万行 +0.4ms） |
| 3. 稳定性（重文件之后 ≥10 次） | **完成** | 12/12 绿；median **0.091 / 0.092 / 0.099**、p95 **0.135 / 0.164 / 0.186**、worst **0.224 / 0.292 / 0.584**、比值 **0.93 / 1.02 / 1.09**（min/median/max）。另 12 次与旧判据交错 A/B 也全绿（合计 24/24） |
| 4. 变异必红 | **完成** | M1 全量渲染 → 红（`20000 行滚动中位数 40.92ms 超过一帧预算 8ms`）；M2 每帧重建整条投影 → 红（`0.678ms 对 0.218ms，比值 3.12`）。还原后 `log-view.js` SHA256 与注入前**逐字节相同** |
| 5. 不削弱其他断言 | **完成** | 逐条比对：视口不缺行、上下 overscan、每帧行数上下界**全部保留**，且行数与 overscan 检查现在对 4 千行与 2 万行**各查一遍**（只增不减） |
| 6. `npm test` 四类对比 | **完成** | 工作区 **922/919/3**（×3）；基线 **849/843/6**（×2）。实质失败 0 条新增；`.git` 伪影 3 条只在基线；**既有 8ms 抖动在 3 次全量里出现 2 次（9.782ms、15.859ms），旧判据必红，新判据两次都绿** |
| 7. `build-client` | **无 diff** | `node scripts/build-client.mjs` → `client.js generated regions already up to date`；`client.js` SHA256 前后同为 `5C16F826…DEF900` |

---

## 1. 改了什么（只有这一条用例 + 一个常量）

```text
test/log-render-budget.test.mjs | 133 +++++++++++++++++++++----------- 
1 file changed, 95 insertions(+), 38 deletions(-)
```

改动集中在一处：原 `test('2 万行连续滚动 3 秒：单帧 ≤ 8ms，且每帧都有 overscan、视口不缺行')` 整段替换为 `test('2 万行连续滚动 3 秒：单帧成本不随缓冲行数增长，且每帧都有 overscan、视口不缺行')`，另在文件里加了一个常量 `TIMING_NOISE_FLOOR_MS = 0.25`（带中文说明）。判据核心：

```js
// 判据①（绝对档，只压中位数与 p95）
assert.ok(large.median <= FRAME_BUDGET_MS, …);   // FRAME_BUDGET_MS = 8（文件里既有常量，未改）
assert.ok(large.p95 <= FRAME_BUDGET_MS, …);

// 判据②（机器无关档：行数 ×5，每帧画的行数不变）
assert.ok(
  large.median <= small.median * 1.5 + TIMING_NOISE_FLOOR_MS,
  `20000 行单帧中位数 …ms、4000 行 …ms（比值 …，上限 1.5 倍 + 0.25ms）：成本随缓冲行数增长`,
);
```

测量本身也只有一个新东西：同一个 `measureScroll(lineCount)` 跑两遍（4000 行、20000 行），每遍 180 帧、每帧 `scrollTop` 从 0 走到 `lineCount*27-600`，与原来那条**同一条滚动轨迹、同一个视口高度（600px → 每帧画 23+8×2 行）**，多出来的只有 4000 行那一遍（该用例耗时 42~56ms → 63ms 量级，全量 922 条里可忽略）。

`worst` 保留在 `console.log` 里（`median / p95 / worst / 4000 行 median / 比值` 一行），只不再参与判红。

---

## 2. 为什么新判据还能抓到真问题（不是「必然通过」的摆设）

**a) 常量成本 vs 线性成本，判据② 直接把两者分开。** 视口渲染的承诺是「每帧只画一屏」，所以 4000 行与 20000 行画的行数一模一样，**成本应当与行数无关**：

| 实现 | 每帧成本 | 中位数比值（2 万 / 4 千） | 判据② |
|---|---|---|---|
| 真实现（视口渲染） | 常量 | 实测 **0.91~1.10**（24 次） | 绿（上限 `1.5×m + 0.25`） |
| 线性成本（变异 M2：每帧重建整条投影） | O(n) 分配 | 实测 **3.12** | **红** |
| 全量渲染（变异 M1） | O(n) DOM | 实测 **6.69** | **红** |

因为分子分母都在同一台机器、同一进程、同一滚动轨迹上测，机器快慢被约掉；系数 5（20000/4000）是题面给的那个对照。检测下限：`20000·t ≥ 0.5·m + 0.25` → 中位数 0.09ms 时 **t ≥ 约 20ns/行**（2 万行 +0.4ms）。比这更便宜的线性成本在一帧 8ms 预算里本来也看不出来，这条用例不为它红——这是刻意的边界，不是放水。

**b) 绝对档仍在，只是改压在抗抖动统计量上，且留出足够裕度。** `median`（180 帧里第 90 慢）与 `p95`（第 171 慢）都按 60Hz 的一帧预算 8ms 判；实测只有 0.094ms / 0.202ms，裕度 40 倍以上。单帧 major GC 停顿打不中中位数，也推不动 p95（一次停顿最多占 1/180 = 0.55%，离 5% 很远）。M1 那种「每帧都慢」的真回归，两条都会红。

**c) 单帧抖动免疫有上界，不是无限豁免。** 用 `criterion-proof.mjs` 对同一批真实帧样本注入停顿实测：

```text
20000 行（无注入）           median 0.112 / p95 0.287 / worst 1.609  → 旧判据 GREEN；新判据 GREEN
+1 帧 20ms（模拟一次 GC）    median 0.112 / p95 0.287 / worst 21.609 → 旧判据 RED；  新判据 GREEN
+3 帧 20ms                   median 0.114 / p95 0.346 / worst 20.109 → 旧判据 RED；  新判据 GREEN
+12 帧 20ms（6.7% 的帧）      median 0.115 / p95 20.105 / worst 20.287 → 旧判据 RED；  新判据 RED
每行 +2µs（线性成本）         median 40.112 / p95 40.287 / worst 41.609 → 旧判据 RED；  新判据 RED
```

即：**偶发停顿不再判红，成片的慢帧照样判红**。

---

## 3. 稳定性自证：重文件之后连跑 12 次，全绿

命令（就是全量里把它排红的那条前置顺序，`--test-isolation=none` 同一进程）：

```powershell
node --test --test-isolation=none test/log-persist.test.mjs test/log-render-budget.test.mjs   # ×12
```

逐次实测（原始输出：`evidence/log-perf-gate/stability-12-per-run.txt`，每个 `stab_N.txt` 是完整测试日志）：

| # | 2 万行 median | 2 万行 p95 | 2 万行 worst | 4 千行 median | 中位数比值 | 判定 |
|---|---|---|---|---|---|---|
| 1 | 0.092 | 0.164 | 0.584 | 0.088 | 1.05 | 绿 |
| 2 | 0.099 | 0.169 | 0.291 | 0.097 | 1.02 | 绿 |
| 3 | 0.091 | 0.147 | 0.256 | 0.089 | 1.02 | 绿 |
| 4 | 0.093 | 0.146 | 0.350 | 0.091 | 1.02 | 绿 |
| 5 | 0.093 | 0.150 | 0.224 | 0.091 | 1.02 | 绿 |
| 6 | 0.091 | 0.186 | 0.323 | 0.091 | 1.00 | 绿 |
| 7 | 0.092 | 0.165 | 0.318 | 0.091 | 1.01 | 绿 |
| 8 | 0.091 | 0.135 | 0.229 | 0.088 | 1.03 | 绿 |
| 9 | 0.091 | 0.159 | 0.292 | 0.088 | 1.03 | 绿 |
| 10 | 0.094 | 0.176 | 0.262 | 0.092 | 1.02 | 绿 |
| 11 | 0.096 | 0.184 | 0.281 | 0.088 | 1.09 | 绿 |
| 12 | 0.095 | 0.170 | 0.311 | 0.102 | 0.93 | 绿 |

| 指标（ms） | min | median | max |
|---|---|---|---|
| 2 万行 median | 0.091 | 0.092 | 0.099 |
| 2 万行 p95 | 0.135 | 0.164 | 0.186 |
| 2 万行 worst | 0.224 | 0.292 | 0.584 |
| 4 千行 median | 0.088 | 0.091 | 0.102 |
| 中位数比值 | 0.93 | 1.02 | 1.09 |

**同一位置、旧判据交错对照（12 对，A/B 交替跑，`ab_OLD_*` / `ab_NEW_*`）**：

| 判据 | 次数 | 判定 | 2 万行 worst | 2 万行 median | 比值 |
|---|---|---|---|---|---|
| 旧（`worst ≤ 8ms`） | 12 | 12 绿 | 1.872 / 2.214 / **3.920** | 0.100 / 0.104 / 0.152 | — |
| 新（本篇） | 12 | 12 绿 | 0.258 / 0.375 / 0.699 | 0.091 / 0.094 / 0.099 | 0.914 / 1.033 / 1.101 |

这 12 对里旧判据没红（本机这半小时 GC 没撞上），但它的 worst 中位是 2.214ms，**是新判据 worst（0.375ms）的 6 倍**——差距就是「一帧被 GC 打中」的尾巴。真正撞上时的结果见 §5：全量跑里出现过 **9.782ms** 与 **15.859ms**，旧判据两次都会红，新判据两次都绿。

> 注：本报告表格用的 12 次 + 3 次全量跑的文件 SHA 是 `80FF1FFD…AAF179`；之后我只改了两处**注释措辞**（把「15ns/0.3ms 越不过底座」这句不准确的表述改成准确的检测下限），改后文件 SHA 是 `7AACA3E1…57CBD5`，判据与测量代码零改动，并在此基础上复跑 3 次全绿 + 一次全量 `npm test`（§5 的 ws #3）。`git diff` 里可以核对：两次改动都在注释行。

---

## 4. 变异必红（注入 → 跑 → 立刻还原 → 核 SHA256）

注入点只有一个：`client-src/ui/log-view.js` 里 `const painted = visible.slice(viewport.start, viewport.end);`。脚本 `evidence/log-perf-gate/mut-scroll.ps1`，原始输出 `mutation-output.txt` 与 4 份完整测试日志。

| 变异 | 改法 | 新判据 | 旧判据 | 新判据红在哪一句 |
|---|---|---|---|---|
| **M1** 全量渲染 | `const painted = visible;`（每帧画整条缓冲） | **RED** | RED（worst 74.57ms） | `20000 行滚动中位数 40.92ms 超过一帧预算 8ms`；结构断言同时红（`viewport rows plus overscan on both sides`、`covered 1095013.6 vs buffer 548000`） |
| **M2** 线性成本 | `const projection = visible.map(line => ({ ...line })); const painted = projection.slice(…)`（画的行数不变，每帧重建整条投影） | **RED** | RED，但只是擦边（worst 8.87ms > 8） | `20000 行单帧中位数 0.678ms、4000 行 0.218ms（比值 3.12，上限 1.5 倍 + 0.25ms）：成本随缓冲行数增长` |

M2 是这条用例最关键的一次：**绝对档（median 0.678ms、p95 1.661ms）都还是绿的**，只有体量倍数档把它拦住——这正是「判据②必须存在」的实证；而旧判据在这一场上只是靠 worst 恰好 8.87ms 擦线才红，换个 GC 时机就会绿着放过（真实回归放过去，就是「比没有测试更糟」）。

还原核验：

```text
BEFORE client-src/ui/log-view.js = 0E232D69B8C9DCCF526B6A0DCE967541A1AF38E83CF8612CD2D82745828B0F40
MUTATED M1 = 8B87317E76F7A0BF2617EED368E2DE8BBD1779CF398000E635CE2D63FD7EC00B
MUTATED M2 = D6EBD241909185237223B304A83420F8722190B2170DF507B3EE2D5930B157CB
AFTER  client-src/ui/log-view.js = 0E232D69B8C9DCCF526B6A0DCE967541A1AF38E83CF8612CD2D82745828B0F40  same=True
```

---

## 5. `npm test` 与基线 `70933b5` 副本同顺序对比（四类分开）

命令（两棵树都用同一条脚本，工作区 3 次、基线 2 次；`DSH_HOME` 各自指向 `%TEMP%\perfgate\dsh-home-*` 以免互踩）：

```powershell
cd <tree>; npm test     # = node --test --test-isolation=none "test/*.test.mjs"
```

| 树 / 次序 | tests | pass | fail | 该用例实测（median / p95 / worst / 比值） | 判定 |
|---|---|---|---|---|---|
| 工作区 #1 | 922 | 919 | 3 | 0.095 / 0.218 / **9.782** / 0.99 | **绿**（旧判据会红） |
| 工作区 #2 | 922 | 919 | 3 | 0.091 / 0.144 / 0.251 / 1.04 | 绿 |
| 工作区 #3（最终文件） | 922 | 919 | 3 | 0.094 / 0.202 / **15.859** / 1.02 | **绿**（旧判据会红） |
| 基线 `70933b5` #1 | 849 | 843 | 6 | 0.115 / 0.178 / 1.039 | 旧判据绿 |
| 基线 `70933b5` #2 | 849 | 843 | 6 | 0.125 / 0.327 / 0.584 | 旧判据绿 |
| **本卡改动前**（同顺序，旧判据） | 922 | — | 1 | 0.104 / 0.191 / **9.549** | **红**（`worst … 9.549ms … exceeds 8ms`，`before-old-gate-red.txt`） |

**四类分开记账：**

1. **工作区实质失败：3 条，三次运行完全同名**
   `architecture: the documented L0 list matches the real core` / `locale metadata is complete in English and Chinese and points at the detail document` / `docs/DETAIL.md exists and states the read-only port-discovery scope and privacy boundary`
2. **基线同名失败：就是这 3 条**（基线 6 条 fail 的前 3 条逐字同名）→ **本卡新增实质失败 0 条**。
3. **无 `.git` 伪影 3 条（只在基线）**
   `.gitattributes 对产物与源码文本真实生效（text + eol=lf）` / `每个被跟踪文本文件都被钉住（text + eol=lf），二进制被标成 binary` / `被跟踪的文本文件在仓库里存的就是 LF（挡住 CRLF 与单 CR 入库）`——基线是 `git archive` 解出来的目录，没有 `.git`，这三条在该副本里天然不可信；工作区（真 worktree）里它们都是绿的。
4. **既有 8ms 抖动：消失了。** 改动前同顺序跑 1 次就红（worst 9.549ms）；改后 3 次全量里 2 次撞到同一类尾帧（**9.782ms、15.859ms**），该用例都绿，且另一条独立性指标（2 万 vs 4 千比值）稳在 0.99~1.04。基线这 2 次没撞上（1.039ms、0.584ms），但它对前置重文件敏感是既成事实（item 27/28 记过 8.02 / 8.09 / 8.42 / 8.82 / 8.87 / 9.93 / 11.09 / 11.91 / 13.09 / 15.08ms 的红）。

用例总数 922 与基线 849 的差（73 条）来自前几张卡新增的测试文件（`log-persist.test.mjs`、`log-viewer*.test.mjs` 等），与本卡无关：本卡**没有增删任何测试**（922 → 922）。

---

## 6. 边界与产品代码冻结

- 产品代码：`client-src/ui/log-view.js` SHA256 前后同为 `0E232D69…8B0F40`（变异后逐字节还原）；其余 `client-src/**`、`host/**`、`client.js` 本卡一行未动。
- `build-client`：`node scripts/build-client.mjs` → **`client.js generated regions already up to date`**；`client.js` SHA256 前后同为 `5C16F826…DEF900` → **无 diff**。
- 只新增：一个测试内常量 `TIMING_NOISE_FLOOR_MS`、一段 `measureScroll(lineCount)`（原用例的循环体原样搬入）、判据三条断言。
- 用例改名：标题从「单帧 ≤ 8ms…」变成「单帧成本不随缓冲行数增长…」。如果别处按旧标题检索/引用，需要按新标题找（本卡范围只允许改这一条，没有同步别处）。
- 一条**残留（不属本卡、未动）**：`test/log-persist.test.mjs:442` 的注释仍写着「否则光这些对象就可能在同进程的渲染基准用例里压出一次 major GC，把那条 8ms 的门弄红」——「那条门」现在已不是 worst 判红，但注释守的习惯（别把 10 万个对象留在堆里）仍然成立，只是不再决定红绿。留给下一张卡顺手改字。

---

## 7. 证据清单（`deliverables/evidence/log-perf-gate/`）

| 文件 | 内容 |
|---|---|
| `before-old-gate-red.txt` | 改动前同顺序运行：`worst scroll frame 9.549ms … exceeds 8ms`（红） |
| `stability-summary.txt` | 12 次稳定性 + 12 对 A/B 的逐次表与 min/median/max（由 `summarize.ps1` 生成） |
| `stability-12-per-run.txt` | 12 次稳定性逐行原始 `[viewport-bench]` |
| `stab_1.txt … stab_12.txt` | 12 次完整测试日志（含 `# pass/# fail`） |
| `ab_OLD_1.txt … ab_OLD_12.txt` / `ab_NEW_1.txt … ab_NEW_12.txt` | 旧判据 / 新判据交错 A/B 的完整日志 |
| `oldgate-scroll.test.mjs.txt` | 旧判据用例的独立副本（供 A/B 用，未留在仓库里） |
| `mutation-output.txt`、`mut-M1-*.txt`、`mut-M2-*.txt`、`mut-scroll.ps1` | 变异摘要 + 4 份完整日志 + 注入/还原脚本（含 SHA256） |
| `criterion-proof.mjs`、`criterion-proof.out.txt` | 判据性质证明：单帧停顿 vs 成片停顿 vs 线性成本 |
| `npm-test-workspace-1/2/3.txt`、`npm-test-baseline-1/2.txt` | 两棵树全量原始日志（同顺序） |
| `conf_1/2/3.txt` | 改注释后 3 次「重文件在前」确认运行 |
| `diff-test.txt` | `git diff test/log-render-budget.test.mjs` 全文 |
| `summarize.ps1` | 上面那张分布表的生成脚本 |
