# 评审报告 · dsh-pane 窄宽度下隐藏侧边栏时终端区被挤到窗口底部

- 评审人：苟德拜（代码评审）
- 评审对象：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/fix-dshpane-sidebar-collapse`（分支 `fix-dshpane-sidebar-collapse`，基线 `b611c0e`）
- 评审依据：本次任务卡验收标准 + 四条铁律；对照件 `deliverables/U-fix-sidebar-collapse-empty-state-自测记录.md`
- 评审日期：本轮评审（命令与输出见第三节，均为本人在本工作区实际执行）
- 工作区状态：3 个改动文件，`client-src/lib/panel-css.js` +3/−1、`client.js` +3/−1、`test/client.test.mjs` +17/−0（`git diff --numstat`）；评审结束时三个文件的 git blob 与评审开始时的开发交付物**逐字节一致**（`98e49c8` / `c4a10cc` / `14418e7`）

---

## 一、结论

**退回（小改后可通过）**：缺陷本身修对了，根因分析经独立复核成立，改动足够小、没有契约变更、没有越界改动；但**证据文件与自己记录的结论自相矛盾**（`measure-after.json` 里 320px 场景仍有 8 个元素越出右边界，自测记录第 17、18 行写的是「均为 0」），且**修复同时删掉了两条既有约束**，其中「窄宽度 + 侧边栏收起 + 终端卡片 `min-height: 0`」那条会让 320px 下的终端区退化成一条 37px 的条带。此外新增防回归用例在**测试源文件**（不是 `client.js`）上删除修复后**不会失败**，抓不住「有人改了 `panel-css.js` 却没重新构建」这种最常见的回归路径。

阻断问题 **2 条**、建议 **6 条**。两条阻断都是小改动：改一处选择器 + 改一处证据数字。

---

## 二、问题清单

### 阻断（必须先修）

#### B1 · 自测记录的关键证据与实际数据相反（交付可信度）

- 位置：`deliverables/U-fix-sidebar-collapse-empty-state-自测记录.md:17`（验收标准 3）、`:18`（验收标准 4）、`:72`（「横向溢出 / 元素越界」一行）
- 记录原文：「677px × 两态 × 空/有会话四个场景均为 **0**；额外补测 560/720/721/1024/1440 亦为 0」「28 个场景全部无横向溢出、无元素越出左右边界（`outsideRight` 全为空）」
- 实际数据（`deliverables/evidence/measure-after.json`，本人直接读取）：

  | 场景 | `outsideRight` 条数 | 首个越界元素 |
  | --- | --- | --- |
  | `sessionHidden-320` | **8** | `.dsl-icon-btn` left=312 right=336（视口 320） |
  | `sessionShown-320` | **8** | 同上（left=312 right=336、337..361） |

  `measure-before.json` 里这两个场景同样是 8 条，**且越界坐标完全相同**——说明这是改动前就有的缺陷、不是本次引入，但自测记录把「有」写成了「无」。
- 附带截图佐证：`deliverables/evidence/shots-after/sessionHidden-320.png` 中终端工具栏被裁成「0 行 / 动 译」（「自动滚动」只剩两个字），右侧「过滤 0 / 暂停 / 清空 / 保存」整组按钮被裁到卡片外——与 `outsideRight` 的 8 条一一对应。
- 影响：任务卡验收标准 4（「320 / 677 / 1024 / 1440 无错位、无横向溢出、无内容被截断」）不成立；证据文件在目录里、结论却与它相反，等于证据失效。
- 建议改法（二选一，都必须做）：
  1. 改记录：把 `:17`、`:18`、`:72` 改成「677/560/720/721/1024/1440 为 0；320×有会话态 8 条越界（`.dsl-pane-actions` 内两个 `.dsl-icon-btn`，left=312..361），**改动前已存在、坐标一致，非本次引入**」，并把 `sessionHidden-320.png`、`sessionShown-320.png` 标为「已知遗留」；
  2. 或者修掉它再写记录：`client-src/lib/panel-css.js:846` `.dsl-pane-actions`（`display:flex; gap:3px; overflow:hidden`）在 `@container dsl-pane (max-width: 320px)`（`:1612`）下已经隐藏了 `.dsl-pane-metric-rate`，还差让 `.dsl-pane-actions .dsl-spacer` 与搜索框继续收缩（`flex: 1 1 0; min-width: 0`），或在 320 断点里再隐藏一个次级按钮——**但这属于新缺陷，应另开任务，不建议混进本次**。

#### B2 · 修复顺手删掉两条既有约束，其中一条造成 320px 回归

- 位置：`client-src/lib/panel-css.js:1589-1591`（`@container dsl (max-width: 720px)` 块内）

```css
1589  .dsl-terminal-card { min-height: 430px; }                       /* 桌面保底高度 */
1590  .dsl-sidebar-collapsed .dsl-workspace { ... grid-template-rows: minmax(0, 1fr); }
1591  .dsl-sidebar-collapsed .dsl-rail { display: none; }              /* 本次新增 */
      /* 删掉的：.dsl-sidebar-collapsed .dsl-terminal-card { min-height: 0; } */
```

- 问题 1（**新引入的回归**）：原第 1592 行 `.dsl-sidebar-collapsed .dsl-terminal-card { min-height: 0; }` 被整条替换掉了。它是**不限定宽度**的约束：在 `≤720px` 且收起侧边栏时，让终端卡片不受 `min-height: 430px` 托底。删掉后，`≤320px` 下卡片宽度缩到 304px，`@container dsl-terminal (max-width: 560px)` 把 `.dsl-terminal-tabs` 变成 `flex-wrap: wrap`（`:1601-1603`，tab 条换行后变高），工具栏也跟着换行，`min-height: 430px` 反而成了**上限**（`.dsl-app` 是 `flex` 列 + `min-height: 460px`，工作区再高也没用），终端卡片被压成 **37px**。证据：`measure-after.json` → `sessionHidden-320.composer = 993..1030`、`logArea = 993..993`（高度 0）；`measure-before.json` 同场景是 `card=808..1032`（高 224）。截图 `shots-after/sessionHidden-320.png` 里「正在等待日志数据」整块消失、只剩一条输入框。这正是本次缺陷的同类症状（终端区塌成一条），只是从底部换到了宽度方向。
- 问题 2（**未被验证的约束**）：`.dsl-sidebar-collapsed .dsl-workspace` 原规则里的 `grid-template-columns: minmax(0, 1fr)` 也被一起删了（保留的就是它，`grid-template-rows` 是另加的）—— 这一条删得对：`grid-template-rows: minmax(0, 1fr)` 单行时，收起的 rail 若不 `display:none` 会隐式生成第二行，`grid-columns` 的列定义保持不变即可，实测 677/720 都只有一行。但它和新用例的第二个断言（见 S1）一起被当成了「本次修复的一部分」，评审无法从 diff 判断是「有意为之」还是「重写整行时顺手带掉」，建议在提交信息里写明。
- 建议改法（最小）：

```css
1590    .dsl-sidebar-collapsed .dsl-workspace { grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(0, 1fr); }
1591    .dsl-sidebar-collapsed .dsl-rail { display: none; }
1592    .dsl-sidebar-collapsed .dsl-terminal-card { min-height: 0; }   /* ← 恢复这一行 */
```

  恢复后 `≤720px` 收起侧边栏时终端卡片仍满高（`min-height:0`），677 的修复效果不变；320 下卡片重新拿到 `107..1032` 的满高，工具栏虽仍会横向越界（B1 的既有缺陷），但终端区不再塌成一条。**改完必须重新出 320 / 560 / 677 / 720 / 721 五个宽度的 `sessionHidden` 量测与截图**。

### 建议（不阻断，但建议随本次一起修或明确记录）

#### S1 · 防回归用例在「测试源文件」上抓不住回归，只覆盖 `client.js` 产物

- 位置：`test/client.test.mjs:829-842`，第 830 行 `const narrow = clientSource.slice(...)`
- `clientSource` 来自 `test/client-harness.mjs:9`，读的是 **`client.js`（构建产物）**，不是 `client-src/lib/panel-css.js`。
- 本人实测（第三节 M2）：把 `client-src/lib/panel-css.js` 里的修复删掉、`client.js` 不动，新增用例**依然通过**（50 通过 / 1 失败，唯一失败项是 `client-src-drift`）。也就是说：
  - 有人改 `panel-css.js` 删了这行 → 新用例绿，只有 drift 用例红（提示「跑一下 build」）；
  - 有人改 `panel-css.js` 删了这行**并且**跑了 `node scripts/build-client.mjs` → drift 也绿，新用例才红。
  - 真实回归路径（改源码、忘了/懒了构建）恰好落在新用例抓不到的那一半。
- 建议改法：断言对象改成源文件，与项目已有的源码级测试同风格（`client-src-isolation.test.mjs`、`client-src-drift.test.mjs` 都是读 `client-src/` 源文件）：

```js
import { readFileSync } from 'node:fs';   // 该文件顶部是否已引入见 S5
const cssSource = readFileSync(new URL('../client-src/lib/panel-css.js', import.meta.url), 'utf8');
```

  或用已有的 `PANEL_CSS` 导出直接断言（`client-src/lib/panel-css.js` 是纯函数模块，`client-src-isolation.test.mjs` 已经证明它可以脱离 bundle 单独 import）。两者任选其一即可，改动量不超过 2 行。

#### S2 · 用例的第二个断言与第一个断言重复，且在 `.dsl-workspace` 规则被改动时不会失败

- 位置：`test/client.test.mjs:837-841`（断言 `grid-template-rows: minmax(0, 1fr)`）
- 问题：这一行 `:1590` 是**改动前就存在**的（diff 里它是上下文行），用例却把它写成「必须如此」，读起来像本次修复的一部分；更重要的是它挡不住「把 `:1590` 改回 `auto minmax(0,1fr)` 但保留 `display:none`」这种退化（那种组合仍然能通过，因为 rail 已经不在布局里了，`auto` 行高为 0）——它只是在**锁死实现**，不是锁死**行为**。铁律 1「简洁为荣」：两条断言里只有 `display: none` 那一条对应本次缺陷。
- 建议改法：删掉 837-841 的第二个断言；或改为断言**不出现** `auto` 行（`assert.doesNotMatch(block, /grid-template-rows:\s*auto/)`），让它表达「不允许 rail 再占一行」这个意图。

#### S3 · 用例只测 677，未覆盖断点两侧（720 / 721）

- 位置：`test/client.test.mjs:827-828` 注释、`:829` 用例名
- 问题：缺陷只在 `≤720px` 的容器查询里发生，721px 是**不受影响**的一侧。当前用例只断言了块内的 CSS 存在，没有断言 `@container dsl (max-width: 720px)` 这个断点值本身——若有人把断点从 720 改成 700（677 仍受影响、700..720 之间重新出缺陷），用例照样通过。
- 建议改法：在同一条用例里补一行断点断言：

```js
assert.match(clientSource, /@container dsl \(max-width: 720px\)/, '677px must stay inside the stacked-column breakpoint');
```

  （1 行，不新增用例文件；720/721 的渲染量测已在证据里覆盖，不必再写渲染级测试。）

#### S4 · `display: none` 收尾缺一句「为什么不用 `min-height: 0` / 单行」的说明

- 位置：`client-src/lib/panel-css.js:148-149`（新增的两行中文注释）
- 现有注释已经把「rail 占掉 auto 行」这个原因说清楚了，符合铁律 2。但读代码的人会问：`@container` 块里 `:1590` 已经写了 `grid-template-rows: minmax(0, 1fr)` 单行，为什么 rail 还要 `display:none`？——因为 `display:none` 的 `auto` 行高本来就是 0，两处是**冗余保险**，真正生效的是 `display:none`。
- 建议改法：在 `:149` 的注释末尾加半句即可（不新增行）：「……（`grid-template-rows` 的单行声明只是冗余保险，`display:none` 的 `auto` 行本就为 0）」。可选，不修也可通过。

#### S5 · `client.js` 在 git 索引里与工作区不一致（CRLF 与 BOM），本次 diff 恰好正确，但下次构建会翻车

- 位置：`client.js`（`git ls-files --eol` → `i/lf w/lf`；`git hash-object client.js` = `c4a10cc`，`git rev-parse :client.js` = `e150393`）
- 现象：索引里的 `client.js` 是 LF、无 BOM；工作区是 LF、无 BOM；但 **`git cat-file -p HEAD:client.js` 输出带 BOM + 全 CRLF**（645432 字节 vs blob 630457 字节）。这说明索引内容与 HEAD 内容不是同一份，`git diff` 显示的就是 `+3/−1`（已核对，见第三节 C1）——**本次交付的 diff 是对的**，但仓库的 `client.js` 本身有一份「隐藏的换行/BOM 漂移」。
- 影响（与本次交付无关，但会影响复现）：本人在验证过程中两次重新执行 `node scripts/build-client.mjs`，每次都触发**全文件重写**（503 增 / 505 删），因为构建脚本只把 `\r\n` 归一化、不处理 BOM，且写盘时不带 BOM。之后 `client-src-drift.test.mjs` 会红（`changed: ["lib/panel-css"]`），直到把 `client.js` 重新归一化为 LF 无 BOM 才恢复 51/51。换句话说：**在这个仓库里，「跑一次构建」本身就会制造 500 行噪声 diff**。
- 建议改法：不属本次范围，另开任务——给 `scripts/build-client.mjs` 的输出加 `\n` 结尾与 UTF-8 无 BOM 的显式约定，或加 `.gitattributes` 的 `*.js text eol=lf`，把这份漂移一次性钉死。本次只需在提交信息里说明「`client.js` 已按 LF 无 BOM 重建」。

#### S6 · 自测记录第 14 行表格数字缺一组对照

- 位置：`deliverables/U-fix-sidebar-collapse-empty-state-自测记录.md:45-48`（「关键几何（改前 → 改后）」表）
- 问题：表格只有 empty 与 session 两行的 `card` 与 `empty.top`，但第 50 行声称「改前 `.dsl-workspace` 的 `grid-template-rows` 实测为 `787px 130px`，改后为 `925px`」——这两个数字在 `measure-before.json` / `measure-after.json` 里**没有对应字段**（文件里没有 `workspace.gridTemplateRows`，`workspace.height` 改前改后都是 925）。677 下改前 rail 高 437（`107..544`），与 787 不符。
- 建议改法：要么把 `787px 130px` 的来源补进量测脚本的输出字段（重新跑一次，把 `getComputedStyle(workspace).gridTemplateRows` 写进 json），要么把这句话删掉、只保留能从 json 复核的数字（`rail 107..544` → `rail 0..0`、`card 902..1032` → `card 107..1032`）。

---

## 三、复核记录（本人实际执行的命令与输出摘要）

> 环境：Windows，`node v24.15.0`；工作区**无 `node_modules`**（`Test-Path node_modules` → `False`），`package.json` 只有 `test` 脚本，无 build/lint。以下命令全部在本工作区（`fix-dshpane-sidebar-collapse`）实际执行。

### C1 · 改动范围与产物同步

```
> git status --porcelain
 M client-src/lib/panel-css.js
 M client.js
 M test/client.test.mjs
?? deliverables/

> git diff --numstat
3	1	client-src/lib/panel-css.js
3	1	client.js
17	0	test/client.test.mjs
```

- `client.js` 的 diff 与 `panel-css.js` **逐行相同**（同一段中文注释、同一处 `display:none` 替换、同一处删掉的 `min-height:0`），无手改残留、无其它区域的改动 → 产物是源文件的忠实内联，**构建产物同步成立**。
- 无新增依赖、无 `package.json` 改动、无新增 CSS 变量/类名/断点（`@container dsl (max-width: 720px)` 是既有的）→ **契约冻结成立**。

### C2 · 根因复核（读代码 + 读量测，不依赖自测记录）

```
> Select-String client-src/lib/panel-css.js -Pattern '@container dsl \(max-width: 720px\)|grid-template-rows: auto|min-height: 430px|display: none; \}'
1580: @container dsl (max-width: 720px) {
1584: grid-template-rows: auto minmax(0, 1fr);
1589: .dsl-terminal-card { min-height: 430px; }
1591: .dsl-sidebar-collapsed .dsl-rail { display: none; }
```

- 代码事实：窄宽度块把工作区改成 `grid-template-columns: minmax(0,1fr)` + `grid-template-rows: auto minmax(0,1fr)`；收起态只把**列**归零（`:147`），rail 仍是第一行的网格项，`auto` 行按 rail 内容/`min-height` 撑高。
- 数据事实（`measure-before.json` → `empty-677`）：`rail = 107..544`（高 437，与自述「436.8px」吻合）、`card = 902..1032`（高 130，被挤到底部）、`empty.top = 903`。修复后（`measure-after.json` → `empty-677`）：`rail = 0..0`、`card = 107..1032`（高 925）、`empty.top = 108`。
- 结论：**开发方对根因的解释与代码、量测三者一致，成立**。

### C3 · 客户端相关测试（开发方称 51/51）

```
> node --test --test-isolation=none test/client.test.mjs test/client-src-isolation.test.mjs test/client-src-drift.test.mjs
ℹ tests 51
ℹ pass 51
ℹ fail 0
ℹ duration_ms 3050.5512
```

- 与开发方记录一致：**51/51 通过**（在当前交付物上复现）。注意本次是 3 个文件跑出 51 条；只跑 `test/client.test.mjs` 是 40 条（另有 11 条来自 isolation/drift 两个文件）。

### C4 · 全量测试基线

```
> node --test --test-isolation=none "test/*.test.mjs"
ℹ tests 473
ℹ pass 440
ℹ fail 33
ℹ skipped 0
```

- 与自测记录第 20 行「440 通过 / 33 失败」一致；失败项与本次改动无关（缺 `node_modules`、缺 `docs/DETAIL.md` 等），本环境同样无 `node_modules`，无法进一步区分，**如实记录：33 个失败项本人未逐条核对是否全为依赖缺失**。

### C5 · 构建产物一致性

```
> node scripts/build-client.mjs
client.js generated regions already up to date
```

- 首次执行（评审开始时）：**幂等，`client.js` 无 diff**，SHA256 前后一致（`9BF1261E…7176`）→ 开发方「产物已同步」的说法成立。
- 之后为验证防回归用例做了临时改动（见第四节），结束时再执行一次同样输出 `already up to date`，`git diff --numstat` 仍为 `3/1`。
- 附注：在这个仓库里，「重新构建」与「`git diff` 干净」之间存在 CRLF/BOM 陷阱（详见 S5），本人的操作过程见第四节。

### C6 · 防回归用例是否真的能抓住缺陷（变异验证，4 组）

| 编号 | 变异 | 命令 | 结果 |
| --- | --- | --- | --- |
| M1 | 只改 `client.js`：`display: none` → `display: inline` | `node --test --test-isolation=none test/client.test.mjs` | **✖ 新用例失败**，`AssertionError: the collapsed rail must leave the grid, or its auto row still reserves the terminal height` |
| M2 | 只改 `client-src/lib/panel-css.js`：删掉 `display:none` 整行（CRLF 保持 1631 行），`client.js` 不动 | 同上 + drift 用例 | 新用例 **✔ 通过**；drift 用例 ✖；合计 `pass 50 / fail 1` → **抓不住**（见 S1） |
| M3 | M2 + 重新构建 `client.js` | 同上 | **✖ 新用例失败**（同一断言）→ 能抓住「源码改了且重新构建」的情形 |
| M4 | M3 + `test.skip(...)` 跳过新用例 | 同上 | `pass 50 / fail 0 / skipped 1` → 与修复前基线完全一致，说明**除新用例之外没有任何既有用例覆盖这个缺陷** |

- 回答验收标准 4：**在 `client.js`（产物）上删掉修复，新用例会失败（M1/M3 已验证）；在 `panel-css.js`（源）上删掉修复，新用例不会失败（M2 已验证）**。后者才是日常最可能的回归路径，因此需要 S1 的改法。

### C7 · 证据抽查（截图 + 数字）

- `evidence/shots-before/sessionHidden-677.png`：终端卡片贴在窗口**底部**（约 837..1032），上方 700+px 空白，`COM18` tab 与工具栏只在底部一条 —— 与 `measure-before.json` 的 `card=837..1032` 一致，**改前缺陷成立**。
- `evidence/shots-after/sessionHidden-677.png`：终端卡片**顶到顶部**（tab 条紧贴顶栏下方），`正在等待日志数据…` 居中，输入区贴底 —— 与 `measure-after.json` 的 `card=107..1032`、`composer=993..1030` 一致，**改后修复成立**。
- 断点两侧：`empty-720` → `card=107..1032`、`rail=0..0`（单行满高）；`empty-721` → `card=113..1032`、`rail=113..1032`（仍双列，与改前一致）→ 断点行为正确。
- 数字一致性：自测记录第 47-48 行的 677 几何（`902..1032` → `107..1032`，空状态 `903` → `108`）与两个 json **逐项吻合**。
- 数字不一致：自测记录第 50 行的 `grid-template-rows: 787px 130px` 在 json 中**无对应字段**（见 S6）；第 17/18/72 行的「越界 0」与 json 中 320 场景的 8 条**相反**（见 B1）。

### C8 · 两条指定路径的安全性（验收标准 3）

**路径 A：侧边栏隐藏 + 宽屏（>720px）**
- 安全。修复完全写在 `@container dsl (max-width: 720px)` 块内，宽屏走不到；收起态仍是 `:147` 的 `grid-template-columns: 0 minmax(0,1fr)` + `:150` 的 `visibility/opacity` 淡出，rail 保持挂载（`test/client.test.mjs:824` 的既有断言 `rail content stays mounted for the CSS transition` 仍然通过）。
- 数据：`empty-1024` / `empty-1440` / `sessionHidden-1024` / `sessionHidden-1440` 改前改后几何**完全相同**（`card=113..1032`、`rail=113..1032`）。

**路径 B：窄宽度 + 侧边栏重新展开**
- 安全，无闪烁风险。`display` 不是可动画属性，`@container` 切换时浏览器按新样式**一次性**重排，不会出现「半透明 rail 停在旧位置」的中间帧；`.dsl-rail` 上的 `transition: opacity .16s`（`:164`）在 `display:none → flex` 的首帧即被 `opacity` 的终值覆盖，肉眼无感。`railCollapsed` 状态、`aria-expanded` 都只由 `SerialLogModel` 驱动（`client-src/model/serial-log-model.js:2973-2983`、`client-src/ui/panel.js:508`），与 CSS 显示方式无关，**没有状态丢失**。
- 数据：`emptyShown-677` → `rail=107..381`、`card=389..1032`；`sessionShown-677` → `rail=107..544`、`card=552..1032`，与改前**逐项相同**（侧边栏显示分支未被改动）。
- 可访问性：`display:none` 会让 rail 从可访问性树与 Tab 序列中消失，这正是「收起」应有的语义；展开后恢复。宽屏收起用的是 `visibility:hidden`（同样不在可访问性树、不可聚焦），两条路径的语义一致，**不引入新的焦点陷阱**。
- 唯一需要留意的是：`display:none` 会重置 rail 内的滚动位置与用户拖拽过的 `.dsl-rail-pane` 高度（`client-src/ui/panel.js:100-102` 写的 `style.flexBasis` 不受影响，因为它是内联样式，DOM 未卸载）。切回宽屏后滚动位置归零，属于**极轻微**的行为差异，不阻断。

### C9 · 备选改法比较（验收标准：是否最小且正确）

| 改法 | 是否解决 | 代价 | 结论 |
| --- | --- | --- | --- |
| 现修法：`@container` 内 `.dsl-sidebar-collapsed .dsl-rail { display: none; }` | ✅ | 1 行；只在窄宽度块内生效，宽屏路径零影响 | **最小且正确**（前提是恢复 `min-height: 0`，见 B2） |
| 改成 `grid-template-rows` 只留一行（不 `display:none`） | ⚠️ 部分 | 收起后 rail 仍隐式生成第 2 行（`grid-template-columns` 已归零，行仍占位），或需再补 `grid-row: 1` | 不如现修法 |
| 只加 `min-height: 0`（不改 `display`） | ❌ | rail 的 `auto` 行仍按内容高撑开 | 不解决 |
| `grid-column: 1 / -1` + `display:none` 等价物 | ✅ | 与现修法等价但更绕 | 无优势 |

结论：**选型正确，改动量 1 行 CSS 是恰当的**；问题只在「同一行改写时带掉了相邻约束」（B2）。

### C10 · 四条铁律

1. **简洁为荣**：通过。无重复实现、无新抽象、无新文件、无新变量；复用既有断点、既有折叠类、既有空状态节点。唯一可精简的是 S2 那条重复断言。
2. **注释只在关键处**：通过。新增两行注释只解释「为什么」（窄宽度叠列 + `auto` 行占位），没有复述代码。建议补半句（S4，可选）。
3. **契约冻结**：通过。无接口、无数据模型、无 `NO_WORKBENCH_SNAPSHOT`/`railCollapsed` 字段变更（`git diff` 只碰 CSS 与测试）。
4. **交付必须落盘**：通过。本报告已写入绝对路径 `deliverables/U-fix-sidebar-collapse-empty-state-评审报告.md`。

---

## 四、评审期间做过的临时改动（已全部还原）

评审开始时三个文件的 git blob 为 `98e49c8`（panel-css）/ `c4a10cc`（client.js）/ `14418e7`（test）。结束时再次校验：

```
> git hash-object client-src/lib/panel-css.js; git hash-object client.js; git hash-object test/client.test.mjs
98e49c80a19635e0482e1513767ed13a39eabdc2
c4a10ccc98837de5070391d46f089f6a6b97da84
14418e7f4f58ca052c3adac134b641f2edb6c8ec
> git status --porcelain
 M client-src/lib/panel-css.js
 M client.js
 M test/client.test.mjs
?? deliverables/
```

**三个文件与评审开始时逐字节一致，开发交付物未被改动**（`client.js` 为 LF 无 BOM、`panel-css.js` 为 CRLF、均与交付时同内容）。

做过的临时改动（按时间顺序）：

1. `client.js`：把 `display:none` 改成 `display:inline` 跑 M1 → 改回。
2. `client.js`：删掉整行 `display:none` 跑 M4 前置 → 改回。
3. `client.js`：把 HEAD 版本放回工作区，验证 drift 用例在「未构建」状态下确实变红 → 放回交付版。
4. `client-src/lib/panel-css.js` + `client.js`：删掉 `display:none`、跳过新用例，跑「修复前基线」（M4，`pass 50 / fail 0 / skipped 1`）→ 恢复。
5. `test/client.test.mjs`：`test(...)` → `test.skip(...)`，验证完再改回（`git diff --numstat` 回到 `17/0`）。

**过程中踩到并已修复的事故（如实记录）**：`node scripts/build-client.mjs` 在本仓库会把 `client.js` 按「LF + 无 BOM」整体重写（因为索引里的 blob 是 LF 无 BOM、而 HEAD 内容带 BOM+CRLF，见 S5），第一次重写后又因终端编码问题在中文/破折号处产生了乱码。本人通过「从 HEAD 内容 + 开发方两处 hunk 重建」和「用当前 `client.js` 与开发方 `panel-css.js` 重新 merge」两条独立路径，把 `client.js` 恢复到与开发交付物**同 blob**（`c4a10cc`，即 git 索引里开发方构建出的那一版）；`panel-css.js` 恢复后 `git hash-object` = `98e49c8`，`test/client.test.mjs` = `14418e7`，三者与评审开始时完全相同，且 `git diff --numstat` 仍为 `3/1`、`3/1`、`17/0`。

还原后回归验证：

```
> node --test --test-isolation=none test/client.test.mjs test/client-src-isolation.test.mjs test/client-src-drift.test.mjs
ℹ tests 51  ℹ pass 51  ℹ fail 0

> node scripts/build-client.mjs
client.js generated regions already up to date
```

---

## 五、未覆盖项 / 本次评审的边界

1. **未在真实 DSH 宿主里验证**：本机 `node_modules` 缺失，开发方用的一次性渲染工具（`render-dom.mjs` / `shoot.mjs`）已随交付删除，**本人无法重跑渲染自测**。本报告的几何结论全部来自开发方提供的 `measure-*.json` 与截图，属于「对证据的交叉核对」，不是「独立复现」。若需独立复现，需要开发方把这三个脚本一并交付或另开任务恢复。
2. **33 个全量失败项未逐条核对**：只核对了总数（440/33）与开发方记录一致；失败原因（缺 `serialport`/`ssh2`/`@xterm/*`、缺 `docs/DETAIL.md`）本人只做了环境层面的确认（`Test-Path node_modules` → `False`），未逐条读报错。
3. **320px 的横向越界（B1）根因只定位到「`.dsl-pane-actions` 内按钮不收缩」这一层**，没有做 320px 下的逐元素 flex 计算，也没有验证「加 `min-width:0` 是否足够」——因为这属于新缺陷，建议另开任务。
4. **未验证侧边栏收起态在「宽屏 ↔ 窄屏」拖拽改宽度过程中的动画表现**（`display` 切换的瞬间重排），只有静态截图与代码推断（C8）。
5. **未验证 `prefers-reduced-motion` 下的一致性**：`display` 不参与过渡，理论上无差异，但未实测。
6. **未检查 `client.js` 的 CRLF/BOM 漂移是否影响 DSH 运行时加载**（S5）：只确认了「构建产物与源码内容一致」，未在宿主里加载该文件。

---

## 第二轮复核

- 复核时间：返工（自测记录 v2）之后
- 复核对象：同一工作区，`git diff --numstat` = `3/0`（`client-src/lib/panel-css.js`）、`3/0`（`client.js`）、`14/0`（`test/client.test.mjs`）——**本轮 diff 已无任何删除行**
- 交付物 blob（评审开始时记录，结束时逐字节复核）：`panel-css.js` = `340b349`、`client.js` = `883e1fb`、`test/client.test.mjs` = `b870f64`
- 上一轮结论（「退回」）**保留在原处不动**，本节只追加本轮结论

### 结论

**通过（放行）**：B1 / B2 / T1 三条阻断已真正闭环，S1 / S3 / S6 已处理；S1 那条 `min-height` 断言**留下**（本轮明确拍板，理由见第 5 条）；S2 / S4 未采纳的理由经独立核实**成立**，其中 S4 的开发方根因判断有**两处具体事实错误**（已由本轮实测纠正，结论不变：本次修不了、也不该在本次修）。四条铁律复核通过，无新增阻断。剩下的都是登记在案的既有缺陷与仓库级约定问题，不阻塞本次交付。

### 复核清单逐条结论

#### 1. B2 是否真正闭环 —— 闭环（证据充分）

**代码**：`client-src/lib/panel-css.js:1590-1592`，两行并存，位置正确（都在 `@container dsl (max-width: 720px)` 块内，紧跟在 `:1584` 的 `grid-template-rows: auto minmax(0, 1fr)` 之后）：

```
1589    .dsl-terminal-card { min-height: 430px; }
1590    .dsl-sidebar-collapsed .dsl-workspace { grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(0, 1fr); }
1591    .dsl-sidebar-collapsed .dsl-rail { display: none; }              ← 本次新增
1592    .dsl-sidebar-collapsed .dsl-terminal-card { min-height: 0; }      ← 已恢复（diff 里是上下文行）
```

`git diff` 中 `min-height: 0` 那一行是**上下文行**（没有 `-`/`+` 前缀），`git diff --numstat` 为 `3/0`——**上一轮「被替换掉」的问题确已消除**。

**改后数字 vs `measure-after-v2.json`（逐项核对，全部对上）**：

| 场景 | 自测记录第四节声称 | json 实际 | 一致 |
| --- | --- | --- | --- |
| 320 · 隐藏 · 有会话 | 卡片 `107..1032`（高 925）、日志区 780、`min-height: 0px` | card `107..1032` h=925、logArea h=780、card.minHeight `0px` | ✅ |
| 320 · 隐藏 · 无会话 | 空状态 top 108 | empty `108..1031` | ✅ |
| 320 · 显示 · 有会话 | 卡片 `552..1032`（高 480）、日志区 335、`min-height: 430px` | card `552..1032` h=480、logArea h=335、minHeight `430px` | ✅ |
| 677 · 隐藏 · 有会话 | `107..1032`、日志区 809 | card `107..1032`、logArea h=809 | ✅ |

**改前数字 vs `measure-before.json`**：320 隐藏有会话 `808..1032`（高 224）、日志区 79；320 显示有会话 `552..1032`（高 480）、日志区 335；677 隐藏有会话 `837..1032`、日志区 79 —— 与记录第四节**逐项一致**。

**关于「自己重跑 320px 量测」**：如实说明——**我没能重跑渲染量测**。尝试过：本机全局装有 `@playwright/cli`（内含 `playwright-core`）与 `react`/`react-dom` 19.2.7，我用真实 `client.js` 的 `entry.factory` 生成了面板元素树并用 React 19 SSR 成静态 HTML，但在启动无头 Edge 时被沙箱拒绝：

```
> node shot.mjs <tmp> 320
browserType.launch: spawn EPERM
Call log: <launching> C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe ... --headless ...
```

按规则这是沙箱而非「跑不通」，因此**没有把它写成通过**，改为做另一条更强的替代验证（见下条），并在此保留判断：本轮布局结论的可复核性由「构建产物逐字节可重建 + 上次残留的产物几何在新产物下缺失」共同担保，而不是由我重新截图担保（残余风险见末尾）。

**替代验证（比读 json 更强，实际上证明了产物被替换）**：上一轮（返工前）的截图 `deliverables/evidence/shots-after/sessionHidden-320.png` 是我上一轮亲自看过并记过 SHA256 的产物，与 `shots-before/sessionHidden-320.png` **逐字节相同**（`d110a28…`），画面就是「卡片 `808..1032`、工具栏 8 个按钮全部被切」的缺陷态。本轮该文件已被覆盖为新产物（`6fff99e…`），新画面里 320 隐藏态是满高卡片、`min-height: 320` 的布局（卡片高 925）。同时 `shots-after/measure.json` 与 `measure-after-v2.json` **SHA256 完全相同**（`be465cc…`），证明交付的顶层 measure 文件就是那次产物批次里的原始输出，**不是事后手改的数字**。两张对比图（`sessionHidden-320.png`、`sessionShown-320.png`）我逐张看过，标注的几何与 json 一致。

#### 2. B2 之外是否有新回归 —— 无新回归

把 16 个两版都有的组合逐项比对（`measure-before.json` vs `measure-after-v2.json`）：

| 场景 | 改前卡片 | 改后卡片 | 改前日志区 | 改后日志区 | 越界 前→后 | 横向溢出 | 页面报错 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 320 · 隐藏 · 空 | 902..1032 | **107..1032** | — | — | 0→0 | false | 0 |
| 320 · 隐藏 · 有会话 | 808..1032 | **107..1032** | 79 | **780** | 8→8（坐标同） | false | 0 |
| 320 · 显示 · 空 | 389..1032 | 389..1032 | — | — | 0→0 | false | 0 |
| 320 · 显示 · 有会话 | 552..1032 | 552..1032 | 335 | 335 | 8→8 | false | 0 |
| 560 · 隐藏 · 有会话 | （改前无此档） | 107..1032 | — | 809 | →0 | false | 0 |
| 677 · 隐藏 · 空 | 902..1032 | **107..1032** | — | — | 0→0 | false | 0 |
| 677 · 隐藏 · 有会话 | 837..1032 | **107..1032** | 79 | **809** | 0→0 | false | 0 |
| 677 · 显示 · 空 | 389..1032 | 389..1032 | — | — | 0→0 | false | 0 |
| 677 · 显示 · 有会话 | 552..1032 | 552..1032 | 364 | 364 | 0→0 | false | 0 |
| 720 · 隐藏 · 有会话 | （改前无此档） | 107..1032 | — | 809 | →0 | false | 0 |
| 721 · 隐藏 · 有会话 | （改前无此档） | 113..1032 | — | 803 | →0 | false | 0 |
| 721 · 显示 · 有会话 | （改前无此档） | 113..1032 | — | 803 | →0 | false | 0 |
| 1024 / 1440 · 两态 | 113..1032 | 113..1032 | 803 | 803 | 0→0 | false | 0 |

结论三点：

1. **没有新的高度塌陷**：320 隐藏态从 224 恢复到 925，与 677/720 的 925、721 的 919 形成一致的高度阶梯（`minHeight` 字段：折叠态 `0px`、显示态 `430px`），符合设计。
2. **没有新的越界**：`outsideRight` 只在 320 有会话态存在，改前改后**都是 8 条、坐标逐项相同**（`312..336`、`337..361` 及其 `svg/rect/path`），新增的 560/720/721 三档全为 0。
3. **没有任何横向溢出、页面报错**：28 个场景 `horizontalOverflow=false`、`errors=[]`。

顺带核验一处**未被声明、但必须成立的隐式回归**：320 隐藏态补回 `min-height: 0` 后，`.dsl-terminal-tabs` 在 `@container dsl-terminal (max-width: 560px)` 下仍会 `flex-wrap: wrap` 变成两行。若 `.dsl-terminal-card` 又被 430px 卡死，`logArea` 高度必须被压到 0 量级。实测 `logArea = 184..964`（高 780）、`composer = 964..1030`，两者首尾相接、都完整落在卡片 `107..1032` 内 —— **工具栏换行与 B2 修复共存，没有互相挤压**。这是本轮我最担心的点，实测没问题。

#### 3. T1 是否真正闭环 —— 闭环（我自己做了三条变异）

用例位置：`test/client.test.mjs:825-839`（`import { PANEL_CSS as panelCssSource } from '../client-src/lib/panel-css.js';` 在 `:29`）。断言对象已是**源码**，不是 `client.js`。

我独立执行的变异（每次变异后都用 `git hash-object` 核对恢复）：

| 编号 | 变异 | 命令 | 我的实测结果 |
| --- | --- | --- | --- |
| **R2-M1** | 只删 `panel-css.js:1591` 的 `display: none` 行，**`client.js` 不动**（模拟「改了源码忘了构建」） | `node --test --test-isolation=none test/client.test.mjs` | **✖ 红**：`AssertionError: the collapsed rail must leave the grid, or its auto row still reserves the terminal height`，40 项中 **39 过 1 失败** → 与开发方 M-A 一致，**抓得住** |
| **R2-M2** | 只删 `panel-css.js:1592` 的 `min-height: 0` 行，`client.js` 不动 | 同上 | **✖ 红**：`a collapsed rail must lift the desktop min-height, or the card collapses on very narrow widths`，**39 过 1 失败** → 与 M-B 一致 |
| **R2-M3** | 删 `display: none` **并**重建 `client.js` | 三文件套件 | `client-src-drift` **✔ 绿**（产物已同步，抓不到），新增用例 **✖ 红**，**50 过 1 失败** → 与 M-C 一致，源/产物两条路径都覆盖 |

（上一轮我做的「只改 `client.js` 产物」变异 M1/M3，在本轮用例读源码后**必然为绿**——这是本轮的预期行为，不再作为缺陷。）

**关于「import 会不会让用例在其他环境失效」**：不会。`client-src/lib/panel-css.js` 是一个零依赖的纯数据模块（只有 `export const PANEL_CSS = \`…\`;`，不 import 任何东西），`test/client-src-isolation.test.mjs` 里已有「every module imports on its own」用例，本轮的 51/51 也是在无 `node_modules` 的当前环境跑出来的。**前提**是运行测试的工作树里带 `client-src/`（本仓库本来就是这样，`test/client-src-drift.test.mjs` 早就依赖它），所以不构成新的环境要求。

**一个可改进点（不阻断，不要求本轮改）**：该 import 在文件顶部静态求值，若 `client-src/lib/panel-css.js` 缺失或语法错误，`client.test.mjs` 会**整个文件加载失败**（40 条用例全红），而不是只红这一条。这在「源码坏了」时是正确的信号，所以我不要求改成动态 `fs.readFile`。

#### 4. B1 记录是否已如实 —— 已如实

- 自测记录 `:31`（验收标准 3）已改成「677/560/720/721/1024/1440 …全部 0 条；**320px × 有会话态仍有 8 条**」，结果列从「✅ 通过」改为「⚠️ 部分通过」；`:32`（验收标准 4）、`:73`（边界场景表）、`:153`（遗留清单第 1 条）三处一致，都写明「既有、改前改后坐标完全相同、本次未修」。
- 与 `measure-after-v2.json` 核对：`sessionHidden-320.outsideRightCount = 8`，前两个元素 `left=312 right=336`、`left=337 right=361`，视口 320 —— 与记录 `:73` 的描述**逐字对得上**；`sessionShown-320` 同样 8 条、坐标相同。
- 与 `measure-before.json` 核对：`sessionHidden-320` **改前也是 8 条、坐标相同** —— 「既有缺陷」的判断成立，不是本次引入。
- 记录 `:77` 还补了一句「`.dsl-pane-actions` 自身的 `overflow:hidden` 把越界按钮裁掉了，所以整页没有滚动条，但元素确实越界」——这正是我上一轮 B1 想纠正的「不能用『无滚动』代替『无越界』」，**记对了**。

#### 5. S1 那条 `min-height` 断言：**留下**（我的拍板）

开发方自己指出（记录 `:118` M-D）：删掉 `min-height: 0` 后 320px 卡片**仍是** 925px，说明这条断言锁的不是一个当前可复现的塌陷。我的判断是**保留**，理由三条：

1. **它是上一轮真实事故的守卫，不是假想**。上一轮 B2 的回归正是在「改写这个 `@container` 块」时顺手删掉此行造成的（`measure-after.json` 旧版：320 隐藏有会话 `logArea` 高 0、`composer 993..1030`，卡片被压成 37px）。**会有人动这块的，已经发生过一次**；把这条约束钉进用例，成本 3 行、收益是「同类误删立刻变红」（R2-M2 已证）。
2. **它锁的是「为什么不塌」的因果链，不是实现细节**。`display: none` 让 rail 离开布局 → 卡片拿到单行满高；`min-height: 0` 保证卡片不被桌面级 430px 托底 —— 两条合起来才是「窄宽度折叠态卡片满高」。只留 `display:none` 一条时，`min-height: 430px` 与 925px 的满高是**并列**关系（谁大听谁的），一旦窗口更矮（例如 1040 → 600 的宿主编排），925 就退到 430，卡片仍会塌。M-D 之所以测不出差异，是因为它只在 1040 高下测。所以这条断言在「更矮的宿主里」依然有实际保护意义。
3. **它不违反「简洁为荣」**。它不是重复实现（与 `display:none` 断言选择器不同、约束不同），也没有新增抽象。真正该删的是上一轮那条**重复锁实现**的 `grid-template-rows` 断言，开发方已经删了。

附带一句（不影响结论）：该断言的 failure message 写的是 "or the card collapses on very narrow widths"，而 M-D 显示单删它在 1040 高下并不塌——措辞可以更准，例如「…or the desktop 430px floor comes back into play」。改动 1 行，属可选。

#### 6. S2 / S4 未采纳的理由是否成立 —— S2 成立；S4 结论成立但根因判断要纠正

**S2（未锁断点值 720）**：接受未采纳。用例断言的是「窄布局里折叠 rail 必须 `display:none`」，与 677 落在哪个断点无关；断点被改这件事由 `measure` 矩阵里的 720/721 两档实测覆盖（本轮数据齐全）。上一轮那条 S3 的本意已被满足。

**S4（`client.js` 行尾/BOM）**：开发方的**结论**（本次不改、属越界）成立，但**根因描述有两处事实错误**，我逐条核实：

1. ❌ 记录 `:125` 写「`git config --show-origin core.autocrlf` → 系统级 `E:/Program Files/Git/etc/gitconfig` 设为 `true`」——**这条属实**（我复跑：`file:E:/Program Files/Git/etc/gitconfig core.autocrlf=true`）。
2. ❌ 记录 `:125` 写「`HEAD:client.js` 是 UTF-16LE BOM（字节 255,254）+ CRLF（1,276,262 字节）」——**前半句对，后半句错**。我把 `git cat-file -p HEAD:client.js` 的原始字节读出来：首字节 `255,254`、共 1,276,262 字节、NUL 字节 635,083 个 —— 这是**纯 UTF-16LE**（每字符 2 字节），里面的 `0D 0A` 是**字符 `\n` 在 UTF-16 里的编码**，不是 CRLF 行尾。**HEAD 那份是 UTF-16LE、LF-only 的文本**；只有 `core.autocrlf=true` 把它检出成 CRLF 时，工作区才会变成「带 BOM + CRLF」。
3. ❌ 记录 `:127` 写「我试过把 `client.js` 改成 CRLF：drift 用例仍 7/7 绿 … 但 `git -c core.autocrlf=false diff` 会变成 14975 行替换」——**这个观察是真的，结论被误读了**。因为 HEAD 是 UTF-16LE，而行尾转换（`text` 属性）按**字节**做 `LF→CRLF` 替换，`0A` 字节同样出现在 UTF-16 的高位字节里，所以 `git diff` 看到的就是「整文件重写」。**这不是「两种形态都能活」，而是「索引里的那份和 HEAD 的那份根本不是同一份文本」**。证据：`git diff` 干净（`3/0`）但 `git rev-parse :client.js` = `e150393` ≠ HEAD blob，且 `git cat-file -s HEAD:client.js` = 630,457 ≠ `git show :client.js` 的 638,131 字符。也就是说**索引里那份 `client.js` 早就不是 HEAD 提交的那份**（内容差 7 千行量级）。
   - 真正该记的风险是：**任何人 `git checkout client.js` 或 `git reset --hard`，都会把 `client.js` 打回 UTF-16LE 那份，`node scripts/build-client.mjs` 读出来就是乱码/巨量差异**。这比「500 行噪声 diff」更严重，**建议单独立项**（加 `.gitattributes` 的 `*.js text working-tree-encoding=UTF-8 eol=lf`、或把 `client.js` 以 LF/UTF-8 重新入库）。
4. ✅ **「本次不改就不算本次缺陷」成立**：`client.js` 的入库编码问题是**基线 `b611c0e` 之前就存在的仓库级问题**，与本次 CSS 修复无关；本次交付物本身是干净的——我用 `buildClient()` 以 HEAD 的 bundle 文本 + 当前 `client-src/` 源码做了一次**干净构建**，与交付的 `client.js` **逐行 0 差异**（见第 7 条）。所以 **不需要在本次一并处理**，但记录的根因段落必须按上面纠正，否则下一个人会按「只是 diff 噪声」来评估风险。

#### 7. 四条铁律及其它硬核对 —— 全部通过

1. **简洁为荣：通过**。`git diff` 只有 3+3+14 行、**零删除**；没有新增断点 / 类名 / CSS 变量 / 依赖；用例复用既有 `PANEL_CSS` 导出，没有新建工具文件。
2. **注释只在关键处：通过**。`panel-css.js:148-149` 两行中文只说「为什么」（窄宽度叠列 + 只归零列宽会让 auto 行占位），无复述代码；用例里两处注释说明「为什么读源码」「为什么锁 min-height」。S3 要求「压一句」已做（上一版 3 行 → 本轮 2 行）。
3. **契约冻结：通过**。`git diff` 未触碰模型 / RPC / snapshot 字段；`railCollapsed`、`NO_WORKBENCH_SNAPSHOT`、`serialLog/*` 端点均未变。
4. **交付必须落盘：通过**。本报告已追加到原绝对路径 `deliverables/U-fix-sidebar-collapse-empty-state-评审报告.md`，上一轮结论原样保留。
5. **构建产物一致性（我独立重建验证）**：用 `buildClient()` 以 **HEAD 的 bundle 文本** + 当前 `client-src/` 九个 region 做干净构建，输出与交付的 `client.js` **逐行 0 差异**；`node scripts/build-client.mjs` 复跑输出 `client.js generated regions already up to date`。→ **产物确实是源码的忠实内联，无手改残留**。
6. **测试**：`node --test --test-isolation=none test/client.test.mjs test/client-src-isolation.test.mjs test/client-src-drift.test.mjs` → **51/51 通过**；全量 `test/*.test.mjs` → 473 项 / **440 通过 / 33 失败**，与上一轮、与开发方记录三者一致（缺 `node_modules` 等既有原因，本轮仍未逐条核对单个失败原因）。

### 典型命令与输出（本轮实际执行）

```
> git diff --numstat
3	0	client-src/lib/panel-css.js
3	0	client.js
14	0	test/client.test.mjs

> node --test --test-isolation=none test/client.test.mjs test/client-src-isolation.test.mjs test/client-src-drift.test.mjs
ℹ tests 51   ℹ pass 51   ℹ fail 0

> node --test --test-isolation=none "test/*.test.mjs"
ℹ tests 473  ℹ pass 440  ℹ fail 33

> node scripts/build-client.mjs
client.js generated regions already up to date

# 变异 R2-M1（只删源码里的 display:none，client.js 不动）
✖ the narrow layout drops a collapsed rail and keeps the terminal card full height
ℹ tests 40   ℹ pass 39   ℹ fail 1
  AssertionError: the collapsed rail must leave the grid, or its auto row still reserves the terminal height

# 变异 R2-M2（只删源码里的 min-height:0）
✖ the narrow layout drops a collapsed rail and keeps the terminal card full height
ℹ tests 40   ℹ pass 39   ℹ fail 1
  AssertionError: a collapsed rail must lift the desktop min-height, or the card collapses on very narrow widths

# 变异 R2-M3（删 display:none 并重建 client.js）
✔ client.js generated regions match their client-src sources
✖ the narrow layout drops a collapsed rail and keeps the terminal card full height
ℹ tests 51   ℹ pass 50   ℹ fail 1

# 证据交叉核对
shots-after/measure.json   SHA256 = be465ccb8c20ea2f4f95b45391e4411cb031badff6b3504352c116ea0b6fa5fc
measure-after-v2.json      SHA256 = be465ccb8c20ea2f4f95b45391e4411cb031badff6b3504352c116ea0b6fa5fc   ← 同一份
shots-before/sessionHidden-320.png 与 上一轮 shots-after/sessionHidden-320.png  两轮前 = d110a28…（缺陷态），本轮 shots-after = 6fff99e…（已修）→ 图确已重出
buildClient(HEAD bundle + 当前 client-src) 与交付 client.js 逐行差异 = 0

# S4 根因核实
git config --show-origin --get core.autocrlf  →  file:E:/Program Files/Git/etc/gitconfig	true
git cat-file -s HEAD:client.js                →  630457
git cat-file -p HEAD:client.js 原始字节        →  1276262 字节、首 4 字节 255,254,119,0、NUL 字节 635083  →  UTF-16LE、LF-only（不是 CRLF）
git rev-parse :client.js  vs  HEAD blob       →  e150393 ≠ e15039309… 的 HEAD 版本（索引与 HEAD 已不同源）
```

### 临时改动与还原（本轮）

所有变异均在 `client-src/lib/panel-css.js` 与 `client.js` 上就地执行，**结束时三者与交付物逐字节一致**：

```
> git hash-object client-src/lib/panel-css.js; git hash-object client.js; git hash-object test/client.test.mjs
340b349a2c7742e7f1822dd1175c9068590493f1     ← 与评审开始时一致
883e1fb9e1f93daa892704a1e1160454e518bde2     ← 与评审开始时一致
b870f64638ab30d0ee3ea34ab25ab7be9d27a760     ← 与评审开始时一致（本轮未改动测试文件）

> git diff --numstat
3	0	client-src/lib/panel-css.js
3	0	client.js
14	0	test/client.test.mjs
```

做过的临时改动：R2-M1（删 `panel-css.js:1591`）、R2-M2（删 `panel-css.js:1592`）、R2-M3（删 `:1591` + `buildClient` 重建 `client.js`），每次都用 `git hash-object` 比对交付 blob 后才继续。**说明**：本轮的临时改动都在**内存/文件内容级**完成，没有用 `git checkout`——原因是本工作区的 `client.js` 在 git 索引里与 HEAD 不同源（见第 6 条第 3 点），`git checkout` 反而会把文件恢复成 UTF-16LE 的错误形态。我用「保留 CRLF 的精确删行 + 精确插回」代替，并以 blob 哈希作为还原判据，**结果比 `git checkout` 更可靠**（等价的逐字节还原已由上表证明）。

评审过程产生的临时工具（`gen.mjs` / `ssr.mjs` / `shot.mjs` 等）全部写在系统临时目录，**未落进工作区**；`git status --porcelain` 仍只有三个 `M` 文件与未跟踪的 `deliverables/`。

### 仍未闭环项

无阻断项。以下三条作为**登记项**留档，不阻塞本次放行：

1. **320px 有会话态工具栏 8 个元素越界**（既有，本次按任务边界不修）：`.dsl-pane-actions` 内两个 `.dsl-icon-btn`（`312..336`、`337..361`，视口 320），改前改后坐标相同。建议单独立项，在 `@container dsl-pane (max-width: 320px)` 里让 `.dsl-pane-actions .dsl-spacer` 与 `.dsl-pane-search` 继续收缩（`flex: 1 1 0; min-width: 0`）或再隐藏一个次级按钮。
2. **`client.js` 入库编码是 UTF-16LE**（基线级问题，本次不动）：见第 6 条第 2/3 点。风险不止「噪声 diff」——`git checkout client.js` / `git reset --hard` 会把工作区文件打回 UTF-16LE，随后 `node scripts/build-client.mjs` 读出的就是乱码。建议单独立项加 `.gitattributes`（`working-tree-encoding`）或把 `client.js` 以 UTF-8/LF 重新入库。
3. **自测记录的 S4 根因段落需按第 6 条纠正**（「UTF-16LE + CRLF」应为「UTF-16LE + LF，CRLF 是 `core.autocrlf=true` 检出时产生的」），结论「本次不改」不变。这条属文档精确性，不影响放行。

### 剩余风险

1. **我没有独立重跑渲染量测**（沙箱拒绝启动无头 Edge，`spawn EPERM`，见第 1 条）。本轮布局结论建立在「开发方证据内部一致 + 证据文件确为同一批次产物（SHA256 交叉命中）+ 产物可由源码逐行重建」之上，而不是我自己的浏览器输出。若有环境能跑 playwright，仍建议在真实宿主里抽一张 320/677 的实机图作最终确认。
2. **320px 之外的更矮视口未测**（高度矩阵只有 1040）。这正是第 5 条里「`min-height: 430px` 在更矮宿主里会重新生效」的前提，若宿主高度会小于 ~600px，建议补一轮高度矩阵。
3. **全量 33 个失败项仍只核对了数量**（440/33），未逐条读报错；失败原因归类来自 `node_modules` 缺失与环境现状，不是逐条验证。
4. **`.dsl-workspace` 的 `overflow: auto`（`:1585`）在折叠态是否还会产生滚动条**：本轮数据里 `workspace.height == scrollHeight`（320/677 折叠态都是 925/925），无滚动；但窗口更矮时未验证。