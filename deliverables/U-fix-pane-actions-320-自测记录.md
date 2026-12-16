# 自测记录 · dsh-pane 320px 视口下 `pane-actions` 图标按钮越出右边界

- 工程（Orca worktree）：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/fix-pane-actions-320`
- 基线：`main` @ `f12631f`（上一轮「窄宽度收起侧边栏」修复已在此提交里，本次**未改动**它）
- 缺陷来源：`deliverables/evidence/measure-after-v2.json` 的 `sessionHidden-320` / `sessionShown-320`（`outsideRightCount = 8`）
- 版本：v2（评审通过后按建议返工：阈值断言收紧 + 注释按实测精确化 + 删除一次性脚手架 `_selftest/`）
- 自测日期：2026-12-10

## 零之二、评审建议 → 本次处理（返工对照）

评审报告：`deliverables/U-fix-pane-actions-320-评审报告.md`（结论：通过，0 阻断，4 条建议）。

| 编号 | 评审意见 | 处理 |
| --- | --- | --- |
| S1-2 | 用例只保证「存在一个 ≤360 的换行块」，把 359 改成 300/320 仍然绿 | **已改**：改成区间断言「存在一个换行块的阈值落在 **359~360** 之间」，并注释区间来源；四条阈值变异实测见第五节（352/358/362 全红、359 绿）。**没有**采用评审建议的 `≥352`：352 是**内容**宽，阈值比的是**容器**宽（内容 + 两侧 8px 内边距 = 359.33），容器 359 单行差 0.33px 仍会被裁，所以下界必须是 359 而不是 352——否则要求里「359→352 必须红」这条自相矛盾。理由详见第五节末 |
| S2-1 | 容器 360 的余量是 0 | **未抬阈值，但把事实写进注释**：注释明确「360px 是第一个能单行装下的容器，但余量为 0，阈值取 359」。抬到 362 会让 360/361 两档白白换行，与「宁可多占一行也不裁」不冲突但也没必要；风险（字体回退/缩放）已记在第八节 |
| S2-2 | 注释「352px」缺前提、「子项都不收缩」不准确、「41px」不精确 | **已改**：① 补前提「单栏、zh、卡片 ≤560px 的窄度量集」；② 改成「指标、过滤与三个 flex:none 的图标按钮不收缩，搜索框最窄 110px，两个开关被挤窄时只会把文字压成两行」，自然宽约 392px、压到极限 351.33px；③ 41px 改成「`clear` 按钮 `337.33..361.33`，右边界越出**视口**右边界 320 共 41.33px」。最终注释全文见第五节末 |
| S2-3 | `_selftest/` 12MB 未跟踪脚手架应删除，别加 `.gitignore` | **已删**：`Remove-Item -Recurse -Force _selftest`（fixture 1.3MB / out 5.0MB / tmp 5.7MB = 12.0MB）；删前逐个哈希确认 `deliverables/evidence/fix-pane-actions-320/harness/` 里 5 个脚本与工作区副本**逐字节一致**，且证据 78 个文件齐全；`.gitignore` 未改动 |
| S1-1 | 英文语言包的 380–419、split-v 隐藏侧边栏约 780–940 仍裁按钮 | **不动**（按任务卡边界：既有缺陷，改动前后坐标逐像素一致，不在本卡范围）；已在注释里补「窄度量集」前提，并记进第八节未覆盖项 |

## 零、根因（一句话）

`.dsl-pane-actions` 是**单行** flex（`display:flex` + 固定 `height:34px` + `overflow:hidden`）；窄度量集（单栏、zh、卡片 ≤560px）下这一排的自然宽约 392px——指标、过滤与三个 `flex:none` 的图标按钮不收缩，搜索框最窄 110px，两个开关被挤窄时只会把文字压成两行——压到极限仍有 **351.33px 内容宽**（记作 352），加两侧 4px 内边距就是 359.33px，而 320px 视口下面板只有 300px 宽，于是最后两个图标按钮排到行外（`312..336` / `337..361`），`clear` 的右边界 361.33 越出**视口**右边界 320 共 **41.33px**，又被 `overflow:hidden` 裁掉——所以整页**没有**横向滚动条，上一轮的「无横向溢出」检查看不见它。

## 一、修法（两处，都在源码里）

| # | 改动 | 为什么 |
| --- | --- | --- |
| 1 | `client-src/lib/panel-css.js`：新增容器查询 `@container dsl-pane (max-width: 359px) { .dsl-pane-actions { flex-wrap: wrap; height: auto; } }` | 窄度量集（单栏、zh、卡片 ≤560px）下这一排压到极限是 **351.33px 内容宽**（记作 352）+ 两侧 4px 内边距 = **359.33px**，所以容器 ≤359 一定装不下。360px 是第一个能单行装下的容器，但**余量为 0**，阈值取 359 正好盖住 359.33 又不把 360 白白换成两行；宽屏装得下时 `flex-wrap` 不触发，行为完全不变（最终注释全文见第五节末） |
| 2 | `client-src/ui/terminal-view.js`：三个动作按钮（复制/暂停/清空）包进 `<span class="dsl-pane-action-group">`，CSS 给它 `display:flex; align-items:center; gap:inherit; flex:none` | 换行时三个按钮要**整组**落到第二行；不加组会在某些宽度（如 348px 容器）出现「只剩一个按钮单独掉下去」。`gap: inherit` 保证宽窄两套间距与原来逐像素一致 |

`client.js` 由 `node scripts/build-client.mjs` 重建，未手改。

## 二、验收标准逐条自测

量测口径：无头 Edge（`--headless=new`）+ CDP，真实 React 19 + 真实的 `client.js` 工厂渲染面板；宿主只做替身（46px 顶栏 + 剩余高度挂载槽 + 22 个 DSH 设计令牌），RPC 只回放 `ports/list`、`session/list`、`session/current`。字段名与项目既有 `measure-after-v2.json` 对齐（`outsideRight` / `outsideRightCount` / `card` / `logArea` / `horizontalOverflow` / `errors`），另外多给了 `icons` / `controls` / `clickable` / `clippedIcons` / `paneActions`。

| # | 验收标准 | 自测方法 | 结果 | 证据 |
| --- | --- | --- | --- | --- |
| 1 | 320px + 侧边栏**显示**：`pane-actions` 内图标按钮 `right <= 320`，越界数 0 | 逐元素扫 `.dsl-app *` 的 `getBoundingClientRect`，统计 `right > innerWidth \|\| left < 0` | ✅ `8 → 0`；三个按钮 `copy-log 78.047..102.047`、`pause 103.047..127.047`、`clear 128.047..152.047` | `evidence/fix-pane-actions-320/after-session-shown-320.png`、`measure-after.json` → `session-shown-320` |
| 2 | 320px + 侧边栏**隐藏**：同上 | 同上（切 `logModel.setRailCollapsed(true)`，等 `.dsl-sidebar-collapsed` 真的落到 DOM 再量） | ✅ `8 → 0`，坐标与显示态完全一致 | `after-session-hidden-320.png`、`measure-after.json` → `session-hidden-320` |
| 3 | 320px 无横向滚动条 | `document.scrollingElement.scrollWidth <= clientWidth` | ✅ `horizontalOverflow=false`；工具栏自身也补齐了：`scrollWidth/clientWidth` 由 `355/300` 变成 `300/300`（改前没有整页滚动条，但工具栏内部溢出了 55px，被自己的 `overflow:hidden` 裁掉） | 同上（两份 json 的 `horizontalOverflow`、`paneActions.scrollWidth/clientWidth`） |
| 4 | 回归：320/560/677/720/721/1024/1440 × 两态，越界 0、无横向溢出、无运行期报错；677 隐藏态终端区仍顶到顶部 | 14 个组合逐一截图 + 量几何；另加 300/340/346/352/358/360/367/368/372/378/380/388 共 38 个组合 | ✅ 全部 `outsideRightCount = 0`、`horizontalOverflow=false`、`pageErrors + consoleErrors = 0`。**677 隐藏态终端卡片 `107..1032`（高 925），与上一轮修复后逐像素一致，未回退**；560/677/720/721/1024/1440 的按钮坐标与改动前**完全相同**（见第三节「坐标一致」列） | `measure-before.json` / `measure-after.json` 全量，截图 38 张 |
| 5 | 320px 下按钮可点击、视觉不重叠 | `elementFromPoint(按钮中心)` 必须命中按钮自己；同一行内相邻控件两两比较 left/right；截图人工复核 | ✅ 三个按钮 `hitIsSelf=true`、`inViewport=true`；`overlappingControls=0`（换行后按行分组比较，不再跨行误判） | `after-session-shown-320.png`、`measure-after.json` → `clickable` |
| 6 | 构建一致：`node scripts/build-client.mjs` 后 `git status` 无额外改动 | 连跑两次构建 | ✅ 两次都输出 `client.js generated regions already up to date`；`git status --short` 最终为 **4 个 `M`**（`panel-css.js`、`terminal-view.js`、`client.js`、`test/client.test.mjs`），**没有 `??`**（`_selftest/` 已按评审删除） | 见第七节 |
| 7 | 项目现有构建/检查通过，无新增报错；客户端用例全绿 | `npm test`；`node --test test/client.test.mjs test/client-src-isolation.test.mjs test/client-src-drift.test.mjs` | ✅ 客户端 **52/52 绿**（原 51 + 新增 1）；全量 **688 个用例 / 684 过 / 4 失败**，与改前（687/683/4）**是同一组 4 条**，与本改动无关（详见第八节第 4 条） | 第三节末、第八节 |
| 8 | 防回归用例 + 变异验证，断言针对 `client-src` 源码 | 新增 `test/client.test.mjs` → `a very narrow pane lets its action row wrap instead of clipping the icon buttons`；源码变异 6 组实测（含阈值 352/358/362/359 四条） | ✅ 用例读 `client-src/lib/panel-css.js` 的 `PANEL_CSS` 与 `client-src/ui/terminal-view.js` 源码；阈值断言是区间 `[359,360]`，**调小（352/358）与调大（362）都实测变红，保持 359 绿**；删块、改组名也必红（详见第五节） | 第五节 |

## 三、改前 / 改后数字

单位 px。`toolbar 高`、`sw/cw`（`scrollWidth/clientWidth`）、`log` 来自同一份量测脚本；`card` 为 `top..bottom`。

| 场景 | 越界数 改前→改后 | 工具栏内被裁按钮数 改前→改后 | toolbar 高 | sw/cw | log 区高 | 卡片 | 按钮坐标 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 320 · 显示 · 有会话 | **8 → 0** | 3 → 0 | 34 → 53 | 355/300 → **300/300** | 335.2 → 316.2 | 551.797..1032（不变） | 见下 |
| 320 · 隐藏 · 有会话 | **8 → 0** | 3 → 0 | 34 → 53 | 355/300 → **300/300** | 780 → 761 | 107..1032（不变） | 见下 |
| 300 · 显示 / 隐藏 | 12 → 0 | 3 → 0 | 34 → 76.4（三行） | 355/280 → 280/280 | −42.4 | 不变 | 14..88 |
| 340 · 显示 / 隐藏 | 4 → 0 | 2 → 0 | 34 → 53 | → 320/320 | −19 | 不变 | 78..152 |
| 346 / 352 / 358 / 360 · 两态 | 4/4/2/2 → 0 | 2/2/1/1 → 0 | 34 → 53 | → 全部 sw=cw | −19 | 不变 | 82..156 |
| 367 / 368 / 372 / 378 · 两态 | 0 → 0（改前虽然没出窗口，但被工具栏自己裁掉一截：sw 359 > cw 347~358） | 1 → 0 | 34 → 53 | 359/347~358 → **各自 sw=cw** | −19 | 不变 | 82..156 |
| 380 / 388 · 两态 | 0 → 0 | 0 → 0 | **34 → 34** | 360/360、368/368 | 不变 | 不变 | 与改前一致 |
| 560 · 显示 / 隐藏 | 0 → 0 | 0 → 0 | 34 → 34 | 540/540 | 不变 | 不变 | **逐像素一致** |
| 677 · 显示 / 隐藏 | 0 → 0 | 0 → 0 | 34 → 34 | 657/657 | 不变 | 不变 | **逐像素一致** |
| 720 · 显示 / 隐藏 | 0 → 0 | 0 → 0 | 34 → 34 | 700/700 | 不变 | 不变 | **逐像素一致** |
| 721 · 显示 / 隐藏 | 0 → 0 | 0 → 0 | 34 → 34 | 377/377、678/678 | 不变 | 113..1032（不变） | **逐像素一致** |
| 1024 · 显示 / 隐藏 | 0 → 0 | 0 → 0 | 34 → 34 | 680/680、981/981 | 不变 | 113..1032（不变） | **逐像素一致** |
| 1440 · 显示 / 隐藏 | 0 → 0 | 0 → 0 | 34 → 34 | 1096/1096、1398/1398 | 不变 | 113..1032（不变） | **逐像素一致** |

320px、侧边栏显示态的三个动作按钮（改前 → 改后，视口宽 320）：

| 按钮 | 改前 | 改后 |
| --- | --- | --- |
| 复制日志 `copy-log` | `287.328..311.328` | `78.047..102.047` |
| 暂停 `pause` | **`312.328..336.328`（越界）** | `103.047..127.047` |
| 清空 `clear` | **`337.328..361.328`（越界）** | `128.047..152.047` |

改前的 8 个越界元素与 `measure-after-v2.json` 里的 8 条**完全同形**：两个 `.dsl-icon-btn`（`312/336`、`337/361`）+ 各自的 `svg/rect/rect/path/path`；隐藏态坐标与显示态一致（工具栏与侧边栏无关）。

## 四、异常 / 边界场景

| 场景 | 期望 | 结果 |
| --- | --- | --- |
| **比 320 更窄（300px）** | 不越界（任务要求「320 及更窄」） | ✅ 越界 12 → 0；工具栏排成三行（高 76.4），三个按钮在第 3 行 `14..88` |
| 352~378 之间（改前「越界数为 0 但其实被裁」的隐藏区间） | 按钮完整可见 | ✅ 改前：`352` 有 2 个按钮被裁（其中 4 个元素还越出窗口）、`358` 1 个、`367/372/378` 各 1 个（已不出窗口但仍被裁）；改后这些宽度全部 `clippedIcons=0` |
| 359~360 临界（容器查询边界） | 359 换行、360 仍单行且不裁 | ✅ 359px 容器换行；360px 容器单行、`sw=cw=360`、`clippedIcons=0` |
| 721px + 侧边栏显示（面板只有 377px，最紧的桌面场景） | 不能因为这次改动变成两行 | ✅ 工具栏高仍是 **34**、按钮坐标 `627..701` 与改前一致（换行阈值 359 < 377） |
| 677px + 侧边栏隐藏（上一轮修复的关键场景） | 终端卡片 `107..1032`，日志区顶到工具栏下沿 | ✅ 卡片 `107..1032`（高 925）、日志区高 809，与上一轮修复后的数字一致，未回退 |
| 换行后两行之间是否重叠 / 行内是否挤在一起 | 无重叠 | ✅ `overlappingControls=0`；行内间距沿用原 `gap`（宽屏 3px、`dsl-terminal ≤560` 时 1px） |
| 运行期报错 | 0 | ✅ 38 个组合 `pageErrors + consoleErrors = 0` |
| 横向溢出 | `horizontalOverflow=false` | ✅ 38 个组合全部 false，且工具栏自身 `scrollWidth == clientWidth` |
| 图标按钮可用性 | 320px 下仍可点 | ✅ 中心点 `elementFromPoint` 命中自身（`hitIsSelf=true`），`inViewport=true` |

## 五、防回归用例与变异验证

用例位置：`test/client.test.mjs` → `a very narrow pane lets its action row wrap instead of clipping the icon buttons`（`+51` 行，含返工后收紧的区间断言）。断言**全部读 `client-src` 源码**，不读 `client.js` 产物：

1. 在 `PANEL_CSS`（`import { PANEL_CSS } from '../client-src/lib/panel-css.js'`）里收集所有「块内 `.dsl-pane-actions` 同时有 `flex-wrap: wrap;` 与 `height: auto;`」的 `@container dsl-pane (...)` 块，**断言其中至少一个的阈值落在 359~360px 之间**（不是「存在一个 ≤360 的块」）。区间两端的来源写在用例注释里：359px 容器里这一排单行需要 **359.33px**，差 0.33px 被裁；360px 是第一个能单行装下的容器但**余量为 0** → 门槛低于 359 会漏掉那 0.33px（321~359px 重新裁按钮：340px 裁 2 个、358px 裁 1 个），高于 360 只会把「刚好装下」的容器白白换成两行；
2. 读 `client-src/ui/terminal-view.js` 源码，要求 `.dsl-pane-action-group` 这一组里确实包着 `copy-log`、`pause`、`clear` 三个 `actionButton(`；
3. 再用渲染树确认**产物**真的这么渲染：`.dsl-pane-actions` 里只有一个 `.dsl-pane-action-group`，其按钮序列为 `['copy-log','pause','clear']`。

变异验证（本人实际执行，每次变异后都用 `Get-FileHash` 确认还原到原字节；下表全部只改 `client-src` 源码、**不重建** `client.js`，所以证明的是「用例真的读源码」）：

| 编号 | 变异 | 执行 | 结果 |
| --- | --- | --- | --- |
| **M-A（核心）** | 只在 `client-src/lib/panel-css.js` 删掉整段 `@container dsl-pane (max-width: 359px)` 与它的注释，**`client.js` 不动** | `node --test --test-isolation=none test/client.test.mjs` | **✖ 变红**：`the action row must wrap at a 359~360px container (found: no wrapping block); below 359px a 359.33px single line still clips the icon buttons, above 360px panes that already fit get wrapped for nothing`（40 过 / 1 失败） |
| **M-B** | 只在 `client-src/ui/terminal-view.js` 把组名改成 `dsl-pane-action-row`（源码改、产物不动） | 同上 | **✖ 变红**：`the three pane action buttons must render inside one group`（40 过 / 1 失败）→ 证明断言读的是源码，不是产物 |
| **M-C**（评审原样） | A+B 都改，**并且**重建 `client.js` | 跑 `client.test.mjs + client-src-isolation + client-src-drift` | `client-src-drift` / `isolation` 仍全绿（52 个里只挂新增那 1 条）→ 源/产物一致性的既有用例**抓不到**这个缺陷，只有新增用例抓得到 |
| **M-D1（阈值调小到 352）** | 只把源码里的 `max-width: 359px` 改成 `352px`，不重建 | `node --test --test-isolation=none test/client.test.mjs` | **✖ 变红**：`the action row must wrap at a 359~360px container (found: 352); below 359px a 359.33px single line still clips the icon buttons …`（40 过 / 1 失败） |
| **M-D2（阈值调小到 358）** | 改成 `358px`，不重建 | 同上 | **✖ 变红**（40 过 / 1 失败，`found: 358`） |
| **M-D3（阈值保持 359）** | 还原成 `359px`，不重建 | 同上 | **✔ 变绿**（41/41），与交付版一致 |
| **M-D4（阈值调大到 362）** | 改成 `362px`，不重建 | 同上 | **✖ 变红**：`… (found: 362); … above 360px panes that already fit get wrapped for nothing`（40 过 / 1 失败） |
| 还原后 | 两个源码文件 + 构建 | 哈希 + 测试 | `panel-css.js` sha256 `A6A46DAA…64AD`、`terminal-view.js` sha256 `214DB817…6C2E`，与变异前逐字节一致；客户端 52/52 绿 |

**回答「阈值断言现在能不能拦住调小/调大」**：能。用例断言的是「换行块阈值 ∈ [359, 360]」这一区间，而不是「存在一个 ≤360 的块」：

- 调小（300/320/339~358）→ 区间下界不满足 → 红（M-D1 用 352 实测红）；
- 调大（361+）→ 区间上界不满足 → 红（M-D4 用 362 实测红）；
- 删块/改结构 → 红（M-A / M-B / M-C）。

**为什么下界取 359 而不是评审建议的 352**：352 是这一排的**内容**宽（实测 351.33 向上取整），而容器查询比的是**容器**宽 = 内容 + 两侧 4px 内边距；容器 359 时单行需要 359.33px、差 0.33px 仍会被裁，所以「容器 ≤ 阈值就换行」要成立必须阈值 ≥ **359**。若按建议只断言 `≥352`，把阈值调成 352 时用例仍是绿的——而这正是本次要求「352 必须红」要拦的情况。因此区间定为 `[359, 360]`：`[359, …]` 保证盖住实测最坏情况，`[…, 360]` 保证不会把 360px 这种「刚好单行装下」的容器也换成两行。

### 注释最终文字（`client-src/lib/panel-css.js`，`client.js` 内联同一份）

```css
/* 窄度量集（单栏、zh、卡片 ≤560px）下这一排的自然宽约 392px；指标、过滤与三个 flex:none
   的图标按钮不收缩，搜索框最窄 110px，两个开关被挤窄时只会把文字压成两行——压到极限仍是
   351.33px 内容宽 + 两侧 4px 内边距 = 359.33px，所以容器 ≤359 一定装不下（320px 下 clear
   按钮 337.33..361.33，右边界越出视口右边界 320 共 41.33px）。360px 容器是第一个能单行装下
   的宽度，但余量为 0，阈值取 359 正好盖住那 359.33px，又不把 360 白白换成两行。
   到这里就允许换成两行：宁可多占一行，也不让 overflow:hidden 把按钮裁掉。 */
@container dsl-pane (max-width: 359px) {
  .dsl-pane-actions { flex-wrap: wrap; height: auto; }
}
```

## 六、涉及文件清单

### 修改

| 文件 | 说明 |
| --- | --- |
| `client-src/lib/panel-css.js` | `+11/-0`（含返工后按实测精确化的注释）：① `.dsl-pane-action-group` 一条规则（`display:flex; align-items:center; gap:inherit; flex:none`）；② 末尾新增 `@container dsl-pane (max-width: 359px)`，块内只放 `.dsl-pane-actions { flex-wrap: wrap; height: auto; }`；两处都写了中文「为什么」注释 |
| `client-src/ui/terminal-view.js` | `+31/-14`：把 `copy-log` / `pause` / `clear` 三个 `actionButton(...)` 包进 `<span className="dsl-pane-action-group">`（其余为缩进变化，渲染结构只在外面多了一层 span） |
| `client.js` | `node scripts/build-client.mjs` 重新内联生成（`lib/panel-css`、`ui/terminal-view` 两个 region），`+42/-14`；构建幂等 |
| `test/client.test.mjs` | `+51/-0`：新增 1 条防回归用例（含阈值区间断言）+ `readFileSync` 引入 |

### 复用（未新增重复实现）

- 复用既有容器查询机制与命名容器 `dsl-pane`（`.dsl-pane` 上已有的 `container-type: inline-size`），未新增断点体系、未新增 CSS 变量；
- 复用既有 `.dsl-pane-actions`、`.dsl-icon-btn`、`.dsl-pane-search`、`.dsl-filter-summary` 与其响应式规则（`@container dsl-terminal (max-width: 560px)`、`@container dsl-pane (max-width: 320px)`），**没有**改它们的宽度/最小宽/字号；
- 复用既有 `actionButton()` 工厂与三个 glyph 组件，未改任何控件行为、事件、`data-dsl-action`、接口或数据模型；
- 用例复用 `PANEL_CSS` 导出与既有的 `boot/renderPanel/byClass/singleton/findAll/actionButton` 测试脚手架。

### 未改动（明确保护）

`panel-css.js` 里 `@container dsl (max-width: 720px)` 块内的 `.dsl-sidebar-collapsed .dsl-rail { display: none; }` 与 `.dsl-sidebar-collapsed .dsl-terminal-card { min-height: 0; }` 一个字都没动；677 隐藏态实测 `107..1032` 与上一轮一致。

### 自测产物

`deliverables/evidence/fix-pane-actions-320/`：
- `after-session-{shown,hidden}-<width>.png`：改后 19 个宽度 × 2 态（共 38 张）；
- `before-session-{shown,hidden}-<width>.png`：改前同一批 19 个宽度 × 2 态（共 38 张）；
- `measure-before.json`、`measure-after.json`（字段与 `measure-after-v2.json` 同口径）；
- `harness/`：这次用的一次性脚手架 `measure.mjs`（CDP 截图 + 量测）、`app.js`（宿主替身）、`build-fixture.mjs`（把 `client.js` + React 19 打成浏览器 ESM）、`index.html`、`mutate.mjs`（变异脚本）。

## 七、自测环境与复现命令

```powershell
cd C:/Users/Administrator/orca/workspaces/dsh-io-workbench/fix-pane-actions-320

# 1) 改样式/结构后重建产物（幂等）
node scripts/build-client.mjs

# 2) 项目自带测试
npm test
node --test --test-isolation=none test/client.test.mjs test/client-src-isolation.test.mjs test/client-src-drift.test.mjs

# 3) 渲染自测：脚手架已按评审要求从工作区删除（_selftest/ 12MB，不进仓库）。
#    要复现先把它从交付证据里拷回来，跑完再删：
#    Copy-Item deliverables/evidence/fix-pane-actions-320/harness/* _selftest/ -Force
node _selftest/build-fixture.mjs                       # 打包 fixture（client.js + React 19）
node _selftest/measure.mjs --out out --tag after --scenes session `
     --widths 300,320,340,346,352,358,360,367,368,372,378,380,388,560,677,720,721,1024,1440
# 产物：_selftest/out/after-<scene>-<state>-<width>.png 与 after-measure.json
```

> 本轮踩到的三个脚手架坑（写在这里省下一次的时间）：① Node 在沙箱里给子进程开管道会 `spawn EPERM`，起 Edge 必须 `stdio: 'ignore'`；② `Page.setDocumentContent` 换参数时**文档 URL 没有查询串**，`app.js` 要从 `import.meta.url` 取参数，不能读 `location.search`；③ 上一版 fixture 直接取 `factory()` 返回值上的 `SerialLogPanel`——它不在导出里（面板只在 `apply(ctx)` 里 `slots.register`），渲染出来是 `undefined`，于是 React 报 #130、量测全是 0；现在改为用最小 `ctx` 调 `apply()`、从 `slots.register` 回掉里取组件与真实模型。
>
> 还有一个会污染数字的坑：`.dsl-workspace` 的 `grid-template-columns` 带 `.18s` 过渡，收起侧边栏后立刻量会量到动画中间态（721px 隐藏态量到过 `679` 与 `678.09` 两种值）。量测脚本现在用 CDP 的 `Emulation.setEmulatedMedia` 触发面板自带的 `prefers-reduced-motion` 块（把过渡压到 `.001ms`），并等工具栏矩形连拍不变后才量，两次量测因此完全可复现。

## 八、未覆盖项 / 遗留

1. **不在真实 DSH 宿主里截图**：宿主是 Electron 主窗口，本机不便自动化。自测用「最小宿主替身」（46px 顶栏 + 剩余高度槽 + 22 个 DSH 令牌深色取值），在无头 Edge 里用真实 React 19 + 真实 `client.js` 渲染同一个面板；横向几何（工具栏宽度、按钮坐标）与项目既有 `measure-after-v2.json` 的 320px 数据逐像素对齐，纵向可能与真实宿主差 1px（顶栏边框）。
2. **SSH 终端面板未单独量**：SSH 面板的工具栏不渲染搜索框、过滤与两个开关（`.dsl-terminal` 分支），控件最少，320px 下内容约 110px 宽，离 292px 的可视宽很远，`flex-wrap` 不会触发；但本轮**没有**在真实 xterm 面板上截图验证（脚手架只搭了串口日志面板）。
3. **300px 以下未量**：任务要求是「320 及更窄」，实测到 300px；再窄（如 280）会继续换行成三行以上，逻辑上不会越界，但没有逐一截图。
4. **全量测试里 4 条既有失败与本改动无关**：`architecture: the documented L0 list matches the real core`、`client.js embeds an exact copy of host/esp-log.js`、`locale metadata … points at the detail document`、`docs/DETAIL.md exists …` —— 前两条/后两条都指向仓库里缺失的 `docs/ARCHITECTURE.md`、`docs/DETAIL.md`（`docs/` 下只有两张 png）与 `client.js` 里过期的 esp-log 内联块；**改前改后同样 4 条**（`git stash` 到基线跑了一遍对比），未逐条追根因。
5. **`_selftest/` 已删除**：按评审 S2-3，`Remove-Item -Recurse -Force _selftest` 清掉 12.0MB 一次性脚手架（fixture 1.3 / out 5.0 / tmp 5.7），删前逐个哈希确认 `deliverables/evidence/fix-pane-actions-320/harness/` 里 5 个脚本与工作区副本逐字节一致、证据 78 个文件齐全；`.gitignore` **未改动**。现在 `git status` 只有 4 个 `M`，没有 `??`。
6. **换行后工具栏从 34px 变成 53px**（320/340 等极窄宽度）：日志区相应少 19px（320 显示态 335.2 → 316.2，隐藏态 780 → 761）。这是「宁可多占一行也不裁控件」的直接代价，宽度到 380px 就恢复单行 34px。若产品更希望「保持单行、把搜索框压到 47px」，那是另一种取舍（会把搜索框压到几乎不可用），本次没有采用。
7. **英文语言包（视口 380–419）与 split-v 隐藏侧边栏（视口约 780–940）仍会裁按钮**：按任务卡边界**本次不修**（评审 S1-1：属既有缺陷，改前/改后坐标逐像素一致，且不在本卡验收口径内）。原因是阈值按中文窄度量集（351.33px 内容宽）标定，而英文 `Auto-scroll` / `Filter` / `rows` 把自然宽抬到约 392px、宽卡（>560px）还会让 RX 指标与 3px 间距重新出现（单行需要 437.9px）。注释里已补「单栏、zh、卡片 ≤560px 的窄度量集」这个前提；后续修法评审给了两条（收口口径 / 嵌套 `@container`），建议单独立项。
8. **容器 360 的「刚好装下」是零余量**（评审 S2-1）：当前字体度量下不裁，但 125%/150% 缩放、字体回退、Linux 宿主下可能重现「该换行没换、裁 0.3–1px」。要在稳和「不白换行」之间再权衡时，把阈值抬到 360/362 只需改一个数字**并同步用例区间**（`WRAP_THRESHOLD_MIN/MAX`），本次按实测最小可取值 359 交付。

## 九、返工后的最终交付状态（可逐项复核）

```text
$ git status --short
 M client-src/lib/panel-css.js
 M client-src/ui/terminal-view.js
 M client.js
 M test/client.test.mjs          ← 4 个 M，没有 ?? （_selftest/ 已删）

$ git diff --stat
 client-src/lib/panel-css.js    | 11 +++++++++
 client-src/ui/terminal-view.js | 31 +++++++++++++------------
 client.js                      | 42 ++++++++++++++++++++++------------
 test/client.test.mjs           | 51 ++++++++++++++++++++++++++++++++++++++++++
 4 files changed, 107 insertions(+), 28 deletions(-)

$ node scripts/build-client.mjs   # 连跑两次
client.js generated regions already up to date

$ node --test --test-isolation=none test/client.test.mjs test/client-src-isolation.test.mjs test/client-src-drift.test.mjs
tests 52 / pass 52 / fail 0

$ npm test
tests 688 / pass 684 / fail 4     ← 与基线同一组 4 条（docs 缺失 + esp-log 块过期）
```

| 文件 | sha256（v2 交付） |
| --- | --- |
| `client-src/lib/panel-css.js` | `A6A46DAA32674D0AEFBBF8426E8F762547149B5D41B89D102BE84E3D016964AD` |
| `client-src/ui/terminal-view.js` | `214DB8177BC5A64BBA1569BA1466C6F0B7D25239980022E1D7A3C29285276C2E` |
| `client.js` | `31B524251F6C2E31FF477CFE84598DC2B376E6EF5ED9722D242F191603EBB1ED` |
| `test/client.test.mjs` | `7302AF8C44D563BB2C05799182B0A7ECDFB0752DAE52308D1CEE6E6F3AE4DAAF` |

> 与 v1 相比：`panel-css.js`（注释按实测精确化，+11 行）、`client.js`（同上注释内联，+42 行）、`test/client.test.mjs`（阈值区间断言，+51 行）三个文件变了；`terminal-view.js` 与 v1 逐字节相同（未动）。
