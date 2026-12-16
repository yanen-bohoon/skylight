# U-log-persist-retention · item 28 评审报告（查看器驻留「双闸门」）

- 评审对象：工作区 `C:\Users\Administrator\orca\workspaces\dsh-io-workbench\log-persist`，分支 `yanen-bohoon/log-persist`，HEAD `70933b5`（未新建工作区/分支）
- 开发报告：`deliverables/U-log-persist-retention-item27查看器双闸门报告.md`
- 上一张卡的终审确认报告：`deliverables/U-log-persist-retention-item27终审确认报告.md`
- 环境：Windows / NTFS / Node v24.15.0；写盘只在 `%TEMP%\rev28\*`（本机实际路径 `C:\Users\Administrator\AppData\Local\Temp\dsh-SKWpoP\rev28`）与项目 `deliverables\evidence\item28-review\`
- 评审脚本与原始输出：`deliverables\evidence\item28-review\`（`gate28.mjs` / `ui28.mjs` / `d28.mjs` / `e28.mjs` / `a1b.mjs` / `b6.mjs` / `mut28.ps1` / `perf28.ps1` + `out\*.txt`）
- 我只核不改：源码一个字节没改（见 §7 的 SHA256 与 `git status` 前后一致）

---

## 0. 结论速览

| 验收项 | 结论 | 关键数字 |
|---|---|---|
| A1 行闸门单独生效 | **闭环** | 第 40000 行：`loadedLines=40000 dropped=0` 行号 1..40000；第 40001 行：`loadedLines=40000 dropped=1` 行号 2..40001，`residentBytes=560000`（字节闸门 16 MiB 差 30 倍） |
| A2 字节闸门单独生效 | **闭环** | 90 页 100 KB 长行 → **81 行 / 16,588,800 B**；独立复算 Σ`2×length` = 16,588,800（逐字节相等）；再留一行 16,793,600 > 16,777,216 |
| A3 释放顺序 | **闭环** | 行闸门 `[[1],[1,2],[1,2,3],[1,2,3,4],[2,3,4,5],[3,4,5,6]]`；字节闸门 `[[1],[1,2],[1,2,3],[2,3,4],[3,4,5]]`；无「从最新丢」、无「一次清空」 |
| A4 两闸门互不掩盖 | **闭环** | 只撞字节：5 行/100 B（行上限 10000）；只撞行：5 行/100 B（字节只用 0.0006%）；两闸同时撞：`dropped=5`、行号 6..10，没有多丢 |
| **B 字节口径与误差方向** | **未闭环** | 「估算 ≥ 实际」在 4/5 场景**不成立**：CJK 长行低估 +1.5%；4 万行短行低估 5–12 倍；最坏组合实测 **22.24 MiB**（名义 16 MiB）。README 的「每行几十字节」「占用远小于 16 MiB」两处数字失准（详见 §3） |
| C1 提示在真实渲染树 | **闭环** | 真实 `client.js`：`仅显示最近 40000 行（已丢弃更早的 50 行）；更早的内容请在文件里查看。` — 逐字符等于模板替换 |
| C2 提示里的 N = 真实驻留行数 | **闭环** | 字节闸门场景 N=**8**（不是 40000）；行闸门场景 N=40000；DOM 行数与 `loadedLines` 相等 |
| C3「已丢弃 K 行」是真数 | **闭环** | 行闸门 K=50 = 40050−40000；字节闸门 K=4 = 12−8 |
| D 行号重号缺陷真修 | **闭环** | 修前：字节闸门尾部 `[82,82,82,82,82,82,82,82]`（唯 73/81）、行闸门重复 40001..41000 共 1000 个值；修后：10..90 / 2001..42000，唯一、严格递增、且等于文件真实行号 |
| E 回归与守门 | **闭环** | 契约哈希 4 个文件 SAME；自写探针 24/24；`log-persist` 33/33；`log-viewer`+界面 40/40；变异 M1/M2/M3 红 4/4/1，`ALL_RESTORED=True` |
| `npm test` 四类口径 | 工作区 **922/919/3**、**922/918/4**；基线 **849/843/6 ×2** | 实质失败 0 条新增（3 条与基线同名）；`.git` 伪影 3 条只在基线；8ms 抖动 1/2 且**与 item 28 的 diff 无关**（新重文件在前 2/2 绿），但可被 item 27 的 `log-persist.test.mjs` 挤红（2/3） |
| `build-client` 两次同 SHA | **闭环** | `B04601132ADCF10D01C9AAABA70CC51C9ECF80A60D40001D412A30DA957AF08C` ×2；漂移用例 7/7 |

**能不能收卡：不能，只差 B 这一条（纯文档/口径，代码不用改）。** A/C/D/E 全部实测闭环，唯一不成立的是「误差方向永远偏安全」——见 §3 的 4 个反例与最坏上界。若协调者认可「文档如实披露即可、数字精度不追究」，则其余全部达标；但按现文，`README` 里有两处数与方向要改（§8 给了逐字改法）。

---

## 1. 我跑的命令与样本

```powershell
# 基线副本（仓库外、无 .git、node_modules 用 junction 指回工作区）
git archive --format=zip -o "$env:TEMP\rev28\base70933b5.zip" 70933b5      # SHA256( zip ) = 0726E366…7FA
Expand-Archive … -DestinationPath "$env:TEMP\rev28\base"
cmd /c mklink /J "$env:TEMP\rev28\base\node_modules" "<workspace>\node_modules"

# 双闸门 / 口径 / 行号
node --expose-gc gate28.mjs      # A1-A4 + B（真 V8 heap）
node --expose-gc b6.mjs          # B 最坏组合上界
node a1b.mjs                     # A1 第 40000/40001 行的精确点
node ui28.mjs                    # C（真实 client.js 渲染树）
node d28.mjs                     # D（修前/修后对照，修前用 TEMP 副本）
node e28.mjs                     # E（10 种恶意目录名、归属闸、契约、默认值）

# 全量
cd <workspace>;  $env:DSH_HOME="…\dsh-home-ws1"; npm test   # ×2
cd <baseline>;   $env:DSH_HOME="…\dsh-home-base1"; npm test # ×2
powershell -File mut28.ps1       # 三条变异 + 还原核 SHA256
powershell -File perf28.ps1      # 8ms 用例两棵树同顺序对比
```

所有实验的写盘目标都在 `%TEMP%\rev28\*`；真实日志目录开工与收工都是 `False`（§9）。

---

## 2. A · 双闸门真在起作用

### A1 行闸门单独生效

`a1b.mjs`（两页：1..40000，然后第 40001 行；字节闸门放到 `Number.MAX_SAFE_INTEGER`）：

```
第 40000 行后：loadedLines=40000 dropped=0 行号=1..40000 coverage=false
第 40001 行后：loadedLines=40000 dropped=1 行号=2..40001 coverage=true
字节闸门上限 16777216 远未到（residentBytes=560000，每行 14 码元 ×2 = 28 B）
```

`gate28.mjs` A1（每页 1000 行、灌到 40010 行）同样停在 40000：

```
loadedLines=40000 droppedOldest=10 residentBytes=960000 pagesLoaded=41
行号 = 11 .. 40010；唯一=true
字节上限 16777216 vs 驻留 960000 → 差 17.5 倍（这一场只可能是行闸门触发）
```

**结论：闭环。** 第 40000 行时驻留 40000 行、`dropped=0`；第 40001 行时仍 40000 行、丢最旧 1 行（行号 2..40001），字节闸门离上限 30 倍以上，排除「是字节闸门顺手压住的」。

### A2 字节闸门单独生效（自报数字复现）

`gate28.mjs` A2（每页 1 行、每行 102400 码元 ×90 页、全部用默认上限）：

```
每行文本 102400 码元 → 记账 204800 B (200.00 KiB)
页数=90（Host 收到 90 次请求） loadedLines=81 droppedOldest=9
记账 residentBytes=16588800 B (15.8203 MiB)
独立复算 Σ2×length=16588800 B，字符总数=8294400（记账 == 复算: true）
上限 residentLimitBytes=16777216 B；residentLimit(行)=40000
边界：再多留一行 = 16793600 B > 上限？ true
  上限 - 驻留 = 188416 B，每行 204800 B → 余量不足一行
行号 = 10 .. 90；唯一=true；升序=true
独立模拟（按「从最旧丢到不超限」重算）：kept=81 dropped=9 bytes=16588800（与实测一致）
```

- **不是拿字符数冒充字节数**：驻留字符总数 8,294,400，记账字节 16,588,800，恰好 2 倍；我把 `snapshot.lines` 逐行 `text.length * 2` 独立加了一遍，与模型记账**逐字节相等**。
- **确实停在边界处**：余量 188,416 B 装不下一行（204,800 B），再多留一行就是 16,793,600 B > 16,777,216 B。
- 与自报数字（81 行 / 16,588,800 B）**完全一致**。

### A3 释放顺序（两个闸门各一次）

```
行闸门（上限 4 行）：[[1],[1,2],[1,2,3],[1,2,3,4],[2,3,4,5],[3,4,5,6]]  dropped=2
字节闸门（20 B/行，上限 60 B）：[[1],[1,2],[1,2,3],[2,3,4],[3,4,5]]  dropped=2 residentBytes=60
是否「从最新丢」：否    是否「一次清空」：无清空
```

**结论：闭环。** 两个闸门都是「每次只丢序列头、保留最新连续尾段」；换成「从最新释放」时末态会是 `[1,2,3]` / `[1,2]`（我的 M3 变异实测被打红，见 §7）。没有「一超限就整批清空」的行为（任何一次快照都不是空集）。

### A4 两条闸门不会互相掩盖

```
a) 行上限 10000 / 字节上限 100：loadedLines=5 residentBytes=100 dropped=3 → 行数远未到，字节闸门单独压住
b) 行上限 5 / 字节上限 16 MiB：loadedLines=5 residentBytes=100 dropped=3 → 字节只用掉 0.0006%，行闸门单独生效
c) 行上限 5 / 字节上限 100（正好 5 行 × 20 B 同时撞）：loadedLines=5 residentBytes=100 dropped=5 行号=[6,7,8,9,10]
```

**结论：闭环。** a/b 分别证「行数没到上限但字节已超」与「字节没超但行数到限」两条路径各自独立生效；c 证两闸同时命中时 `dropped=5`（10 条只丢 5 条）、没有叠加误丢。

---

## 3. B · 字节口径与误差方向 —— **未闭环**

### 3.1 口径本身是对的

- 代码：`estimateViewerLineBytes(line) = line.text.length * 2`（`VIEWER_BYTES_PER_CHAR = 2`），`MAX_VIEWER_BYTES = 16 * 1024 * 1024`。
- 实测：`'中'` → 2 B（不是 UTF-8 的 3 B）；`'中文ab'` → 8 B，等于 UTF-16 真值 8 B；`'😀'`（surrogate pair，`.length === 2`）→ 4 B = V8 里 2 个码元的双字节串，**surrogate pair 不会低估**。
- 记账与逐行 `2×length` 独立复算逐字节相等（A2 已给数）。

### 3.2 误差方向**不是**永远偏安全（真 V8 heap 实测，`--expose-gc`，前后各两次 gc）

| 场景 | 驻留 | 记账（估算） | V8 heapUsed 增量（实际） | 估算/实际 | 方向 |
|---|---|---|---|---|---|
| B1 纯 ASCII 100 KB 长行（字节闸门） | 81 行 | 16,588,800 B | **8,309,512 B** (7.92 MiB) | 2.00× | 保守（自报 8,386,080 与我同量级） |
| B2 纯中文 51200 码元长行（字节闸门） | 163 行 | 16,691,200 B | **16,942,840 B** (16.16 MiB) | **0.99×** | **低估 +251,640 B** |
| B3 行闸门 40000 行 × 12 码元 ASCII | 40000 行 | 960,000 B | **4,673,808 B** (4.46 MiB) | **0.21×** | **低估 3,713,808 B** |
| B4 行闸门 40000 行 × 6 码元中文 | 40000 行 | 480,000 B | **5,791,368 B** (5.52 MiB) | **0.08×** | **低估 5,311,368 B** |
| B5 行闸门 40000 行 × 15 混合码元 | 40000 行 | 1,200,000 B | **7,698,984 B** (7.34 MiB) | **0.16×** | **低估 6,498,984 B** |
| **B6 最坏组合**（40000 行 × 200 中文字，估算 16,000,000 ≤ 16 MiB，恰好由行闸门兜住） | 40000 行 | 16,000,000 B (15.26 MiB) | **23,322,712 B (22.24 MiB)** | **1.46×** | **低估 6.24 MiB** |

逐行固定开销可反算：ASCII 12 码元 `92.8 B/行`、CJK 6 码元 `132.8 B/行`、混合 15 码元 `162.5 B/行`。

**四个反例（不是理论推测）**：

1. 中文长行（真实主目标：100 KB 级长行）就已经**低估 1.5%**——`2×length` 只覆盖字符数据，字符串头与行对象没算，CJK 又是真的 2 B/码元，没有 ASCII 那 2 倍保守余量来吸收这部分。
2. 行闸门场景（短行灌到 4 万行）低估 5–12 倍：估算 0.46 MiB、实际 5.52 MiB。
3. 最坏组合：估算 15.26 MiB（闸门认为还安全），实际 **22.24 MiB**，比名义 16 MiB 超 6.24 MiB。
4. 单行本身超上限时（9 MiB 码元，估算 18,874,368 > 16,777,216）模型会把它整体丢掉：`loadedLines=0 dropped=1 coverageLimited=true`——行为诚实（提示会写「最近 0 行」），但也说明「门在、内容为 0」这种态必须靠提示兜住。

### 3.3 上限的实用安全性仍然成立（这也是我不把它算成功能缺陷的原因）

- 最坏实测峰值 **22.24 MiB**，相对 item 28 要挡的风险（100 KB × 40000 = 3906 MiB）小 **175 倍**；渲染进程不会被吃穿。
- 但「估算 ≥ 实际」这句**不成立**，`README` 的「4 万行上限在几 MiB 量级」勉强对（实测 5.0–6.5 MiB），而「每行几十字节」**偏小**（实测 93–163 B/行）、「固定开销那部分…占用**远小于** 16 MiB 的闸门」**不对**（实测是 1/3～1/2，且与估算同向叠加成低估）。
- rope / 拼接串：`2×length` 看不到 ConsString 节点开销（每个 ~16–32 B），这一项也只会**低估**；在本管线里 `x` 来自 `JSON.parse` 后再 `slice(0,-1)`（SlicedString 或平串），实测的 93–163 B/行已经把这类开销包含在内，所以量级可控，但方向仍是低估。
- 因此：**§3 的判定是「口径方向被写错」，不是「闸门失效」。**

### 3.4 README 是否写清「这是估算、不是精确 heap 占用」

写了一半：句子里有「估算」「只算字符数据」「不含 V8 字符串头与行对象的固定开销」，但**没有**写「误差方向可能低估」「最坏实际上界约 22 MiB」，而且「两个方向的误差都写清楚」后面其实列了三条。这一条我判**未闭环（文档）**，改法见 §8。

---

## 4. C · 提示与记账（真实 `client.js` 渲染树，不是直接调模型）

### C1 行闸门提示

```
loadedLines=40000 droppedOldest=50 residentBytes=778106 residentLimit=40000
提示节点数=1  提示文本=「仅显示最近 40000 行（已丢弃更早的 50 行）；更早的内容请在文件里查看。」
期望模板（zh.logViewerCoverageLimited 替换）逐字符相等=true
DOM 行数=40000（= loadedLines）  行号 51..40050 唯一=true 升序=true
提示里的 N=40000 == 真实驻留行数 40000 → true
丢弃计数 K=50，独立计数（40050 − 40000）= 50
```

### C2 字节闸门提示（与 item 27 同一条文案）

```
每行 1024×1024 码元 → 每行估算 2097152 B；上限 16777216 B
loadedLines=8 droppedOldest=4 residentBytes=16777216 pagesLoaded=12
提示节点数=1  提示文本=「仅显示最近 8 行（已丢弃更早的 4 行）；更早的内容请在文件里查看。」
逐字符等于该句 = true
DOM 行数=8 行号=[5,6,7,8,9,10,11,12] 唯一=true 升序=true
提示里的 N=8 == 真实驻留 8 → true（residentLimit 仍是 40000，没有拿上限冒充）
丢弃计数 K=4；独立计数 12 页 − 驻留 8 行 = 4 → true
查看器里 warning 节点数=1（本场无过滤，所以只有覆盖提示这一条，无第二句打架）
```

- 提示走的是**同一个** `data-dsl-log-viewer-coverage`、同一个 i18n key（`client-src/lib/i18n.js:477`），行闸门/字节闸门只是数字不同；与 item 27 终审报告记的模板逐字相同。
- `kept` 用的是 `view.loadedLines`（`client-src/ui/sheets.js:1008`），不是 `view.residentLimit`：**这是自报那处改动的实证**——字节闸门场景 N=8 而 `residentLimit=40000`。

### C3 行号与文件行号对齐（也是 D 的前半）

```
90 行 × 100 KB：loadedLines=81 dropped=9
DOM 行号 = [10,11,…,90]（文件真实行号是 1..90 里的最后 81 行）→ 等于 10..90 = true
```

**C 全部闭环。**

---

## 5. D · 「丢旧行后行号重号」是否真修

修前不用改工作区源码：把 `client-src/model/archive-viewer-model.js` 复制到 `%TEMP%`，只把 `const baseIndex = this.#linesSeen;` 改回 `const baseIndex = this.#lines.length;`（自报说的旧写法），两边跑同一批数据对比。工作区文件全程 SHA256 = `1FDF6FDDEBBB578FFAF9AE17BAB30852DF2D0794C0B95A98D730E2D2A56B5103`（开工=收工）。

### D2 长行丢弃场景（题面要求的那一场）

```
90 行 × 100 KB（每行 100 KB，字节闸门把丢旧行提前到 81 行）

修后（工作区源码）：驻留 81 行 dropped=9 行号 10..90
  唯一=true（81/81）  严格递增=true
  行号 == 文件真实行号 10..90：true

修前（TEMP 副本）：驻留 81 行 dropped=9 行号首=10 尾=82
  唯一=false（去重 73/81）  严格递增=false
  重号值 = 82（一个值重复了 9 次）
  尾部行号序列 = [82,82,82,82,82,82,82,82]
```

### D1 行闸门路径也验了一次（42000 行，每行唯一文本 `L000011` 形式，可反查文件行号）

```
修后：驻留 40000 行 行号 2001..42000，唯一、严格递增、行号==文本里的真实文件行号 → true
修前：驻留 40000 行 行号 2001..41000，唯一=false（39000/40000）
      重号值 40001..41000 共 1000 个值重复
```

**结论：闭环。** 这是一条**真实存在过**的缺陷（不是开发臆造）：修前会重号，且重号让「按行号定位」指到另一行；修后行号唯一、严格递增，并且**仍是文件里的行号**（10..90 / 2001..42000），不是重新从 1 编号。修前也不是「从 1 重编」，是从中间某处接着编——同样指错地方。

---

## 6. E · 回归与守门（item 27 已闭环的东西不许改坏）

### 6.1 契约级证据：与 item 27 终审报告记录的 SHA256 逐文件对比

| 文件 | item 27 终审记录 | 现在 | 判定 |
|---|---|---|---|
| `client-src/model/serial-log-model.js` | `1331D5EE…E3194` | 同 | **SAME** |
| `client-src/model/serial-log-settings-store.js` | `5F80A712…B0662` | 同 | **SAME** |
| `client-src/model/history-browser-model.js` | `B657E091…6DAE7` | 同 | **SAME** |
| `host/rpc.js` | `D6A75CD6…2D4D2` | 同 | **SAME** |
| `client-src/ui/sheets.js` | `4F283674…1B58EE` | `D5E07644…AF3B21` | CHANGED（本卡：`kept` 一个数字，§4 已证） |
| `client.js` | `32DC1336…F684846` | `B0460113…57AF08C` | CHANGED（重建，§6.6） |
| `host/log-archive.js` | `1CE697D1…611F29` | `887567AB…40AAAB` | CHANGED（**不是本卡**，见下） |

`host/log-archive.js` 的差异我专门查了：文件 mtime `13:11:56`，早于本卡任何客户端改动（`sheets.js` 13:46:48、`archive-viewer-model.js` 13:54:42），晚于 item 27 终审报告（13:08）。差异内容是 `#pruneDirectory` 文档注释里新增的三条**优先序**（`host/log-archive.js:1446-1450`：崩溃残留先于两层、保留期先于容量、容量只在存活目录里淘汰）以及 `dryRun` 口径说明——**这正是 item 27 终审报告 §5「阻断 1」要求补的那段文档**，逐行看是纯注释，没有代码改动；行为由 `test/log-persist.test.mjs` 的 `prune 优先序` 两条用例（1090、1134 行，均绿）钉住。所以：**本卡没有改 `host/`** 这句可以采信，但这个文件的 SHA 确实与 item 27 报告记录的不同，记账要按「item 27 阻断项补注释」记。

### 6.2 自写探针 `e28.mjs`（真实 `SerialLogArchive` + `createSerialLogRpcHandler`，24/24 PASS）

```
1. 10 种恶意 directoryName（logs/read）：.. / ../outside / a/b / a\b / "" / . / .hidden
   / s1~1 / s1~1000 / s1\u0000x → 10/10 session/validation-failed，零泄漏
2. 归属闸：other-1 要 s1~2 → session/validation-failed；真实 sessionId + ~2 目录 → ok
3. 跨项目 dsh-a 读 proj-b → session/log-not-found
   伪造 projectKey=proj-b → session/validation-failed
   logs/prune 无 dshSessionId → session/scope-required
   maxBytes = 4194305（上限+1）→ session/validation-failed
4. logs/settings 只读：塞 retentionDays=999 等 6 个伪造字段 + settings 对象 → 六项完全不变
5. logs/sessions：dsh-a 只看到 ["s1","s1~2"]；dsh-b 只看到 ["b1"]
6. 冻结契约：
   lines.ndjson 每行键恰为 t/s/x；s ∈ {rx,tx,flash,sys}；x 以 \n 结尾
   meta.json 键恰为六项，closedAt 已写
   logs/read 响应字段恰为 {bytes,eof,badLines,nextOffsetBytes}；97 B 小页 3 页拼回 = 文件逐字节（198/198）
   logs/prune 顶层 15 项 = 既有 14 + removed；deleted === removed.length；dryRun 真没删
   六个默认值 = 3 / 1000 / 2147483648 / true / 3600000 / 5000
   MAX_LOG_LINES 仍是 2000
```

### 6.3 既有用例（逐条对应 item 27 闭环项，全绿）

```
node --test --test-isolation=none test/log-viewer.test.mjs test/log-viewer-ui.test.mjs → 40/40 pass
node --test --test-isolation=none test/log-persist.test.mjs                              → 33/33 pass
```

逐项对应用例（都在上面两个文件里）：

- 四态（有文件/无文件/已删除/无记录）：`落盘状态四态…`、`没有落盘记录时显示「无记录」…`、`目录在但没有日志文件时才是「无文件」`、`跨刷新…`、`没有台账记录时如实写「无记录」`
- `removed` 逐目录原因：`逐目录删除原因照抄 Host：4 目录混合…`、`RPC 链路：logs/prune 的 removed 逐目录透传…`、`旧 Host 没有 removed 字段…`、`台账里没有原因时写「无记录原因」`
- 设置四态：`A4 真实链路：storage 被清空时不下发 days…`、`A4 三种情况分开…`、`客户端没有猜天数…`、`用户设置里的天数优先…`；界面 `保留天数未设置时为「未设置」并跟随 Host`、`清空 storage…`、`保留天数 0/负数…`、`生效设置读不到时写「读不到」`
- 两条范围提示：`过滤生效时必须提示「只过滤已加载的页」`、`撞到 40000 行上限时必须提示…`、`字节闸门撞限也要提示…`
- B 段安全：`安全防护：链接、非本模块目录、普通文件、越界参数一律不动`、`RPC 作用域（P1-6）…`、`生效设置：logs/settings 只读给出…` + §6.2 的 10 种恶意名
- item 27 阻断项：`prune 优先序：同时命中保留期与容量顺序时记 retention`、`prune 优先序：容量只在存活…` —— 都绿，说明那张卡闭环的东西没被改坏

### 6.4 `npm test` 四类分开记（两棵树各两遍，`--test-isolation=none`，同顺序）

| 轮次 | tests | pass | fail | 说明 |
|---|---|---|---|---|
| 工作区 #1 | **922** | **919** | **3** | 8ms 用例绿（worst 0.374ms） |
| 工作区 #2 | **922** | **918** | **4** | 8ms 用例红（median 0.098ms / p95 0.146ms / **worst 8.616ms**） |
| 基线 `70933b5` #1 | **849** | **843** | **6** | 8ms 绿（worst 0.279ms） |
| 基线 `70933b5` #2 | **849** | **843** | **6** | 逐条同名，8ms 绿 |

数量自洽：**849 + 33（log-persist）+ 24（log-viewer）+ 16（log-viewer-ui）= 922**。

**(1) 工作区实质失败：0 条新增。** 3 条失败全部与基线同名：

```
architecture: the documented L0 list matches the real core
docs/DETAIL.md exists and states the read-only port-discovery scope and privacy boundary
locale metadata is complete in English and Chinese and points at the detail document
```

`git ls-files docs` 只有两张 png，`docs/ARCHITECTURE.md`、`docs/DETAIL.md` 在仓库里根本不存在——与本卡无关。

**(2) 基线同名失败：3 条**（就是上面三条），两棵树逐条同名。

**(3) 无 `.git` 伪影：3 条，只在基线出现**：

```
.gitattributes 对产物与源码文本真实生效（text + eol=lf）
每个被跟踪文本文件都被钉住（text + eol=lf），二进制被标成 binary
被跟踪的文本文件在仓库里存的就是 LF（挡住 CRLF 与单 CR 入库）
```

工作区有 `.git` 所以这 3 条绿——这是副本形态差异，不是失败。

**(4) 8ms 敏感用例抖动：1/2 出现在工作区，基线 2/2 绿。**

`perf28.ps1` 两棵树同顺序对比（每行一条独立进程，串行跑，期间不叠别的重活）：

```
WS render alone #1/#2/#3            GREEN ×3   worst 3.670 / 0.328 / 3.312
WS log-persist+render #1/#2/#3      RED, RED, GREEN   worst 8.565 / 8.146 / 0.282
WS log-viewer+render #1/#2          GREEN ×2   worst 0.561 / 3.927
BASE render alone #1/#2/#3          GREEN ×3   worst 5.445 / 4.710 / 4.266
BASE serial-log+render #1/#2/#3     GREEN ×3   worst 3.646 / 4.600 / 3.511
BASE line-assembler+render #1/#2    GREEN ×2   worst 2.658 / 2.694
```

读法：

- **与 item 28 的 diff 无关**：本卡新增的重文件 `log-viewer.test.mjs` 排在它前面时 **2/2 绿**；本卡没碰视口热路径（`lib/log-viewport.js` / `ui/log-view.js` / `ui/panel.js` 零改动，`ui/sheets.js` 只改提示里的一个数字，且提示不在每帧路径上）。
- 但**不能简单记成「基线一样的纯机器伪影」**：基线 8 次全绿（最高 5.445ms，离 8ms 阈值只有 1.47 倍余量），而工作区把 `log-persist.test.mjs`（item 27 新增的那份重文件，全量 glob 里正好排在 `log-render-budget.test.mjs` 前一个）放在前面时 **2/3 红**（8.565 / 8.146ms）。
- 结论：抖动是「**阈值卡在单帧最坏值 + 同进程前一个重文件的 GC 压力**」造成的，来源是 item 27 的测试文件顺序，**不是 item 28 的代码**；它不构成功能回归，但开发报告里「基线自己也能挤红」这句在我这台机器上没复现（基线 3 次 `serial-log+render` 全绿），记账应按「item 27 引入的测试卫生问题」记，且要另开一条把该用例改稳（取 p95/中位数、剔首帧、或阈值随机器基准浮动）。

### 6.5 冻结契约（另见 §6.2 的 6 条实跑）

- `lines.ndjson` 的 `t/s/x`、`meta.json` 六键、`logs/read` 的 `{bytes,eof,badLines,nextOffsetBytes}`、`logs/prune` 的既有 14 字段——全部实跑未变；`logs/prune` 只是多了 `removed`。
- 六个默认值未变；`MAX_LOG_LINES = 2000` 未变（`client-src/lib/model-constants.js:55`）。
- **item 28 新增的两个上限值**（`MAX_VIEWER_LINES = 40000` 原值 + `MAX_VIEWER_BYTES = 16 MiB`）都写进了 README「界面侧消费（item 27）」那条，并写明构造参数 `maxResidentLines` / `maxResidentBytes` 可覆盖——按题面口径这不算改默认值，文档里确实写清了。
- 一处**口径变化**（非本卡引入，item 27 已披露）：`logs/prune` 在 `dryRun:true` 时 `deleted` 现在含容量淘汰候选。本卡没碰 Host，本次实测 `deleted === removed.length` 成立。

### 6.6 `build-client` 与产物同步

```
node scripts/build-client.mjs → client.js generated regions already up to date   （连跑两次）
h1 = B04601132ADCF10D01C9AAABA70CC51C9ECF80A60D40001D412A30DA957AF08C
h2 = B04601132ADCF10D01C9AAABA70CC51C9ECF80A60D40001D412A30DA957AF08C   same = True
node --test --test-isolation=none test/client-src-drift.test.mjs → 7/7 pass（含 generated regions match their client-src sources）
```

与自报 `B0460113…AF08C` 一致；相对 item 27 的 `32DC1336…F684846` 的变化只来自 `archive-viewer-model.js`（新增字节闸门/行号基数）与 `sheets.js`（`kept` 一个数字）——`build-client` 已把它们内联。`scripts/build-client.mjs` 本身 +8 行是 `CLIENT_REGIONS` 里登记了两个新模块（`serial-log-deleted-ledger`、`archive-viewer-model`），不含行为改动。

---

## 7. 变异必红（自写 `mut28.ps1`，in-place 注入 → 跑 → 立刻还原 → 核 SHA256）

| 变异 | 注入点 | 结果 | 打红的用例 |
|---|---|---|---|
| **M1 去掉字节闸门** | `bytes > this.#maxBytes` → `bytes > Number.MAX_SAFE_INTEGER` | **RED 4 / 40**（pass 36） | 字节闸门 100 KB 停在 16 MiB / 释放顺序·双闸门 / 两闸门各单独生效 / 界面·字节闸门提示 |
| **M2 去掉行闸门** | `Math.max(0, lines.length - this.#maxLines)` → `0` | **RED 4 / 40**（pass 36） | 界面·撞 40000 行提示 / 分页边界 10 万行 / 释放顺序·双闸门 / 两闸门各单独生效 |
| **M3 从最新释放** | `this.#lines = lines.slice(dropCount)` → `slice(0, lines.length - dropCount)` | **RED 1 / 40**（pass 39） | 释放顺序：双闸门都从最旧的行开始丢 |

```
BEFORE model  = 1FDF6FDDEBBB578FFAF9AE17BAB30852DF2D0794C0B95A98D730E2D2A56B5103
BEFORE client = B04601132ADCF10D01C9AAABA70CC51C9ECF80A60D40001D412A30DA957AF08C
AFTER  model  = 1FDF6FDDEBBB578FFAF9AE17BAB30852DF2D0794C0B95A98D730E2D2A56B5103  SAME=True
AFTER  client = B04601132ADCF10D01C9AAABA70CC51C9ECF80A60D40001D412A30DA957AF08C  SAME=True
AFTER  test/log-viewer.test.mjs    SAME=True
AFTER  test/log-viewer-ui.test.mjs SAME=True
ALL_RESTORED=True
```

M3 只有 1 条红是**符合预期**的：它只改释放方向，只有「释放顺序」那条把行号序列钉死；M1/M2 会连坐顺序用例（闸门消失后保留集合也变）。

---

## 8. 需要改的两处文字（B 的闭环条件，不动代码）

`README.md` 「界面侧消费（item 27）」→「只读查看器」那条，逐字建议：

1. `每行几十字节，4 万行上限在几 MiB 量级` → **「每行固定开销实测约 93–163 B（ASCII 12 码元 92.8 B、中文 6 码元 132.8 B、混合 15 码元 162.5 B），4 万行约 5.0–6.5 MiB」**。
2. `固定开销那部分没算，占用量级远小于 16 MiB 的闸门` → **「固定开销那部分没算，所以这里存在**低估**：中文长行实测低估约 1.5%；4 万行短行可低估 5–12 倍；最坏组合（4 万行 × 200 中文字）实测实际占用 22.24 MiB，比名义 16 MiB 高约 6.24 MiB。闸门挡的是 3.9 GiB 级放大，这个量级仍然安全，但**不要把 `2×length` 当精确上界**」**。
3. 顺带：`两个方向的误差都写清楚` → 后面实际列了三条，改成「三个方向」。
4. 代码注释 `estimateViewerLineBytes` 的上方注释（`client-src/model/archive-viewer-model.js:172-179`）也建议同步这两句，避免代码与文档两套口径。

（这四条是**文档**订正；闸门逻辑、上限值、提示文案都不用动。）

---

## 9. 环境干净

- 真实日志目录开工 / 收工：

```
C:\Users\Administrator\.dsh\logs                                  = False
C:\Users\Administrator\.dsh\storages\io-workbench\logs             = False
C:\Users\Administrator\AppData\Roaming\dsh\logs                    = False
```

- 写盘/删盘只发生在 `%TEMP%\rev28\*`（基线副本、4 份 npm test 输出、heat 探针的临时目录 `rev28-e-*`，收尾已 `rm`）与项目 `deliverables\evidence\item28-review\`；`e28.mjs` 结束打印「临时目录已删：true」。
- 工作区 `git status --porcelain` 25 项 = 17 个 `M` + 8 个未跟踪项，与开工时**逐项一致**；`client-src/model/archive-viewer-model.js`、`client.js`、两份用例的 SHA256 在变异前后相同（§7）。

---

## 10. 逐项判定表

| 编号 | 判定 | 依据 |
|---|---|---|
| A-1 行闸门单独生效 | **闭环** | 40000 行停住；第 40001 行 `dropped=1`、行号 2..40001、字节差 30 倍 |
| A-2 字节闸门单独生效 | **闭环** | 81 行 / 16,588,800 B；独立复算相等；余量 188,416 < 204,800 |
| A-3 释放顺序从最旧 | **闭环** | 两个闸门的逐页行号序列；M3 变异必红 |
| A-4 两闸门互不掩盖 | **闭环** | 只撞字节 / 只撞行 / 同时撞 三个场景 |
| B-1 口径不是字符数冒充字节 | **闭环** | 字符 8,294,400 → 记账 16,588,800；`2×length` 逐行复算相等 |
| B-2 误差方向永远偏安全 | **未闭环** | 4 个反例（B2/B3/B4/B5/B6）；最坏 22.24 MiB |
| B-3 README 写清估算与误差 | **未闭环（数字）** | 「几十字节」「远小于 16 MiB」失准；未写低估方向与上界 |
| C-1 提示在真实渲染树 | **闭环** | 真实 `client.js` 两场，各 1 个节点，逐字符等于模板 |
| C-2 提示 N = 真实驻留行数 | **闭环** | 字节闸门 N=8（不是 40000）；行闸门 N=40000 |
| C-3 丢弃计数为真 | **闭环** | K=50 / K=4，与独立计数相等 |
| D 行号唯一递增且对得上文件 | **闭环** | 修前重号（82×9 / 40001..41000 共 1000 个），修后 10..90、2001..42000 |
| E-1 item 27 四态 / removed / 设置四态 / 两条提示 / B 段安全 | **闭环** | 40/40 + 33/33 + 自写探针 24/24 |
| E-2 冻结契约 | **闭环** | 六条实跑 + 4 文件 SHA SAME + `MAX_LOG_LINES=2000` |
| E-3 npm test 四类 | **闭环（带一条测试卫生问题）** | 922/919/3、922/918/4；基线 849/843/6 ×2；8ms 抖动归因为 item 27 测试文件顺序 |
| E-4 build-client 同 SHA + 同步 | **闭环** | `B0460113…AF08C` ×2；drift 7/7 |
| E-5 三条变异必红 + 还原 | **闭环** | RED 4 / 4 / 1；`ALL_RESTORED=True` |

---

## 11. 能不能收卡

**不能（只差 B 这一条，且是文档/口径，不动代码）。**

- A（双闸门真的各自生效、从最旧释放、互不掩盖）、C（真实渲染树的提示与记账）、D（行号重号真修，有前后对照）、E（item 27 闭环项逐项抽查 + 冻结契约 + 两棵树 npm test + 两次构建同 SHA + 三条变异必红）**全部实测闭环**，自报的数字我逐条复现到了（81 行 / 16,588,800 B、`B0460113…`、922/919/3、变异 4/4/1）。
- **唯一不成立的是 B 的核心断言「误差方向永远偏安全」**：中文长行就开始低估（+1.5%），4 万行短行低估 5–12 倍，最坏组合实测 22.24 MiB。README 现有文字把这块写成「每行几十字节、远小于 16 MiB」，方向与量级都不对——这是**对不上的一句话**，不是精度瑕疵。
- 处理建议：按 §8 改四条文字（README 两条数 + 一句方向/上界 + 代码注释同步），改完这一条即可收卡；另外把 8ms 用例改稳（取 p95/中位数或阈值随机器基准）单独开一条，别混在本卡里。
