# U-serial-log-render-budget · 自测记录（第 2 轮：评审退回后的修复）

评审报告：`deliverables/U-serial-log-render-budget-评审报告.md`（2 条阻断、9 条建议）
本卡范围：日志渲染层 `client-src/**` + 重建的 `client.js`；未动 `host/`，未改 RPC/WebSocket 帧格式，未新增字段，未碰真实设备。

## 0. 本轮结论速览

| 项 | 结论 |
| --- | --- |
| 阻断 1（拖选/Ctrl+A 只有 320 字符） | **选甲**：DOM 保留全文，只由 CSS 做视觉裁剪。实测绘制节点文本 = 原文长度（长行 4985/4985，洪水行 1000/1000；改前 323） |
| 阻断 2（窗口无条件跟随尾部） | 已修：滚离底部即把窗口**锚定在当前首行**，新数据只增加「下方还有 N 行」，并提供「跳到底部」。实测再来 2 行 / 100 行后首行仍是 `#700`，下方计数 2 → 102 |
| 性能是否退化 | **没有**。洪水单次重绘 1.371 / 1.480 / 1.487 ms（第 1 轮 1.38–1.44 ms），p95 2.35–2.63 ms，占空比 3.42–3.69 % |
| 正常速率 | 150 行 × 80 字符 平均 0.955 / 1.035 / 1.267 ms（第 1 轮 1.16–1.23 ms，任务基线 1.64–2.05 ms） |
| 展开态（评审 S1） | 2000 行展开单次重绘 **8.62 / 9.13 / 9.25 ms**（评审测得 9.56 ms）——第 1 轮文档写的「2–5 ms」是错的，已更正；洪水下展开占空比 8.1–8.5 % |
| 用例 | 7 条（新增 1 条、重写 3 条、删掉 1 条假 selection 用例）；逐条变异自证 10/10 红 |
| 回归 | `npm test` 759 条 / 失败 3 条，与基线 752 / 3 **同名同项**；`node scripts/build-client.mjs` → already up to date |

## 1. 阻断 1：选了「甲」，以及为什么

**选择：甲 —— DOM 保留完整行文本，只用 CSS 做视觉截断。**（不是乙的 copy 事件拦截）

理由：

1. **甲让"选中拿到的文本"与"复制出去"之间没有我们自己的代码可漏**。乙必须把「选区 → 行 id → 模型全文」映射一次，而选区可以跨行、可以是多段、可以落在折叠提示行上；这段映射一旦写错，丢失是静默的，而且再次无法用无头环境证明。甲把这件事交回浏览器：DOM 里是什么，复制就是什么。
2. **甲可以被无头用例证明。** 用例 3 断言的是**绘制节点的文本**（`textOf(row)`，即浏览器选中该行时 `selection.toString()` 的来源）等于原文，并要求消息单元只有一个文本子节点（没有多塞一个「 … 」）。只要有人把数据截断放回来，这条立刻红（见 §8 的 MB1）。第 1 轮那条"假 selection"用例已经删除，harness 里伪造的 `window.getSelection` 也一并回退，没有留下自证循环。
3. **甲顺带修掉 S2**。hex 视图原本也被 320 截断，现在渲染的是完整文本（`formatHexBytes` 自己的 2048 字节上限不变），并额外规定 hex 视图不套视觉裁剪（用例 3 断言）。
4. 代价：DOM 文本从 200 行 × 322 字符变成 200 行 × 1000 字符，实测单次重绘 1.38–1.44 ms → 1.37–1.49 ms，**没有可见退化**（§5）。

实现要点：

- `client-src/ui/log-view.js`：`displayText = rawText`（不再 `slice`），长行（> 320 字符或 Host 标记 `truncated`）给消息单元加 `dsl-log-clip` 类，**不再追加「 … 」文本节点**（那会污染复制内容）。
- `client-src/lib/panel-css.js`：`.dsl-log-msg.dsl-log-clip { display:block; white-space:nowrap; overflow:hidden; text-overflow:ellipsis }` —— 一行高度、视觉省略号由 `text-overflow` 画；`.dsl-log-log` 容器本来就 `user-select:text`，所以选中拿全文。
- 折叠提示行加 `user-select:none`：它们是 UI 提示不是日志内容，Ctrl+A 不该把它们复制进去。

**实测「拖选得到的字符数 vs 原文长度」**（无头渲染，取绘制节点文本 = 浏览器选区的文本来源）：

| 场景 | 原文长度 | 绘制节点文本长度 | 改前（第 1 轮） |
| --- | --- | --- | --- |
| 单条超长行（`T: AAAA…-tail-marker`） | 4985 | **4985** | 323（320 + 「 … 」） |
| 洪水行（`T: #700 AAAA…`，第 1 轮 997 字符那种形状） | 1000 | **1000** | 322 |

局限（照实写）：本环境没有真实浏览器/Electron，无法跑「构造 Range → 原生 copy → 读剪贴板」。甲方案下这条链**没有我们的代码**，能失效的唯一地方就是 DOM 文本被截断——这正是用例 3 守住的东西。评审报告里"选区来自 DOM、DOM 里只有 320 字符"的证据链，现在被"DOM 里有全部字符 + CSS 只裁剪"直接否掉。

## 2. 阻断 2：滚动锚定 + 下方计数 + 跳到底部

规则（`client-src/ui/log-view.js` + `client-src/model/serial-log-model.js`）：

- 记录的 `logFollow`（默认 true）表示"绘制窗口跟随最新行"；`logAnchorId` 记"滚离底部那一刻，窗口首行的行 id"。
- 滚动处理（`onScroll`，浏览器真实调用点）：`distance = scrollHeight - scrollTop - clientHeight`；`distance <= 24` 视为在底部 → `setLogFollow(true)`；否则 `setLogFollow(false, sessionId, 当前窗口首行 id)`。
- 窗口计算：跟随态取尾部 200 行；锚定态用 `visibleLines.findIndex(id === logAnchorId)` 定位首行，**窗口固定在这 200 行上**，新到的行只增加 `hiddenBelow`。锚定行被 2000 行环形缓冲淘汰时回落到尾部窗口（这一条写进未覆盖项）。
- 折叠提示：上方 `… 前 {N} 行已折叠 · 点击展开`（**吸顶**，`position: sticky`，跟随态下也在视野里，S5）；下方 `… 下方还有 {M} 行 · 跳到底部`（点击 `setLogFollow(true)`，并把容器的 `data-dsl-follow` 置回 `true`，让面板既有的自动滚动 effect 在下一帧把滚动条带到底）。
- `clear()` 一并复位 `renderAllLines=false / logFollow=true / logAnchorId=null`（S1）。

**实测「向上滚动时窗口是否被拽回」**（用例 4，走 `onScroll` 同一个处理函数，输入是真实滚动几何）：

| 步骤 | 首行 | 上方折叠 | 下方还有 | 跟随 |
| --- | --- | --- | --- | --- |
| 900 行、在底部 | `#700` | 700 | — | true |
| 滚到 `scrollTop=3000`（离底 2600 px） | `#700` | 700 | 0 | false，锚点=首行 id |
| 再来 2 行 | `#700`（不动） | 700 | **2** | false |
| 再来 100 行 | `#700`（不动） | 700 | **102** | false |
| 点「跳到底部」 | `#802` | 802 | — | true |

## 3. 评审 9 条建议：逐条处理

| 编号 | 处理 | 说明 |
| --- | --- | --- |
| S1 展开成本被低估 + `clear()` 不复位 | **采纳** | `clear()` 复位三态（用例 5，变异 MC1 红）；展开态成本实测重写为 2000 行 **8.62–9.25 ms**（p95 11.38–11.83、最坏 11.59–12.10），洪水下展开占空比 **8.1–8.5 %**（不是 77 %：8 次/秒 × 7 ms ≈ 56 ms/s）。结论：展开不是"又卡死"，但单次重绘吃掉半帧；洪水期间读历史建议先暂停或别展开，写进未覆盖项。 |
| S2 hex 长行被截 320 字节 | **采纳** | 甲之后 hex 用完整文本；另外 hex 视图不套视觉裁剪（用例 3 断言 `dsl-log-msg` 无 `dsl-log-clip`）。harness 无 `TextEncoder`，量到的是回退分支，这点照实写。 |
| S3 注释数字与自测记录不一致 | **采纳** | 注释改为「70–85 ms 平均、166–246 ms 最坏（可复核数字见自测记录 §5）」，不再写一个孤立数。 |
| S4 死代码/无用属性 | **采纳** | 删 `toggleRenderAllLines`、`data-dsl-folded-session`、`data-dsl-expanded-session`。折叠行只留 `data-dsl-folded-lines` / `data-dsl-follow-lines` / `data-dsl-action`。 |
| S5 折叠入口在 7 屏之外、无提示 | **采纳（换实现）** | 折叠/展开行 **吸顶**（`position: sticky; top: 0`），跟随态下也一直可见；锚定态额外有底部「跳到底部」行。没有加工具栏按钮：工具栏已显示总行数，再加一个"绘制开关"会与「面板只读观察」的控制预算冲突。 |
| S6 bench 依赖 `test/`、没 npm 入口 | **部分采纳** | 加 `npm run bench:log-render`（`package.json`）；**不移到 `test/`**：任务书与评审都用 `scripts/bench-log-render.mjs` 指路，移走会让两次复核的命令失效。`package.json` 是 `"private": true`，不会发布，所以"装出来的包缺 harness"实际不发生；若将来要发布，把 `test` 加进 `files` 即可（已写在这里备查）。 |
| S7 预算用例门槛依赖机器 | **采纳（弱化绝对门槛）** | 用例 7 现在双轨：①**同一次运行内的比值**——展开 900 行的中位耗时 ≥ 窗口 200 行中位的 2 倍（机器无关，专防"窗口规则被拿掉"）；②绝对门槛放宽到 平均 ≤ 8 ms（一帧）、p90 ≤ 16 ms（两帧）。理由：这台机器会被别的卡占住，实测同一份代码单次重绘在 1.4→4.2 ms 之间漂移，把 4 ms 钉死会随机红；而"没有窗口"的变异是 70–160 ms，差 10 倍以上，宽门槛照样能抓住。 |
| S8 折叠计数是筛选后行数、文案没区分 | **不采纳（记录在案）** | 文案是「前 {N} 行已折叠」，N 就是"这次没画出来的、你现在能展开看到的行数"，开过滤时那也确实是筛选后的行；要区分得再加 2–3 条文案键，收益不抵。 |
| S9 `NO_LOG_MODEL` 缺 `setRenderAllLines` | **采纳** | `NO_LOG_MODEL` 与 `NO_WORKBENCH_MODEL` 都补齐 `setRenderAllLines` / `setLogFollow`。 |

另外（评审 §7 提到、也影响契约的）：

- `test/client-harness.mjs` 里第 1 轮为假 selection 加的 `window.getSelection()` 已**完全回退**（`git diff` 为空），骨架不再提供"看起来像真选中"的假象。
- `test/client.test.mjs` 的既有用例 `oversized log lines render only a bounded prefix` 改成 `an oversized log line is clipped for painting but stays whole in the DOM`：原断言「渲染文本 < 10000 字符」与新契约（B1：DOM 必须是全文）直接冲突，按新契约改成"DOM 全文 + 有 `dsl-log-clip` + 复制仍全文"，断言更严而不是更松。这条是本轮唯一的既有用例语义变更，特此声明。

## 4. 复现方法（合成数据）

- 脚本：`scripts/bench-log-render.mjs`（`npm run bench:log-render`）。用 `test/client-harness.mjs` 在 `vm` 里加载真实 `client.js`（与 DSH 同一份插件模块），经假 WebSocket 投递帧，渲染走 `main.component({ t, model, logModel })` 整棵面板树。
- 洪水：每行 `T: AAAA…` 1000 字符，目标 900 行/秒，33 ms 一帧，按墙钟补足（5 秒投递 4530–4541 行 ≈ 906–908 行/秒）。
- 计时口：`modelMs`（一帧 `socket.message` 内的模型工作）、`renderMs`（模型 notify 触发的重绘）、`frame`（两者之和，含落在该帧窗口的延迟重绘）。
- 命令：

```sh
node scripts/bench-log-render.mjs 5 900 1000                 # 洪水窗口渲染
node scripts/bench-log-render.mjs 0 0 80 150                 # 正常速率（150 行 × 80 字符）
node scripts/bench-log-render.mjs 0 0 1000 2000 render-all   # 展开态：2000 行全部绘制
node scripts/bench-log-render.mjs 5 900 1000 render-all      # 洪水下展开
```

## 5. 改前改后数字（本轮重跑）

### 5.1 洪水：900 行/秒 × 1000 字符，连续 5 秒（3 次）

| 指标 | 改前（`cb2e371`，任务基线） | 改后（本轮） |
| --- | --- | --- |
| 每次重绘行数 | 2000 | 201（200 行 + 1 吸顶折叠行） |
| 单次重绘平均 | 69.2 / 71.5 / 83.3 ms（评审复现 74.9–85.6） | **1.371 / 1.480 / 1.487 ms** |
| 单次重绘 p95 | 118 / 120 / 133 ms | 2.348 / 2.424 / 2.633 ms |
| 单次重绘最坏 | 166 / 168 / 172 ms（评审 174–246） | 3.472 / 3.539 / 4.517 ms |
| 最坏重绘 ÷ 16 ms 预算 | 1038–1076 % | 21.7–28.2 % |
| 模型每帧平均 | 1.26 / 1.38 / 1.50 ms | 1.088 / 1.142 / 1.170 ms |
| 最坏 33 ms 帧 | 206 / 291 / 293 ms | 11.05 / 11.80 / 20.68 ms |
| 主线程占空比 | 61.7 / 61.8 / 71.4 % | **3.42 / 3.63 / 3.69 %** |
| 5 秒投递行数 | 4501–4547 | 4530 / 4536 / 4541 |
| 33 ms 定时器实际触发 | 65 / 73 / 75 | 108 / 108 / 108 |

最坏 33 ms 帧 20.68 ms 的那一次是"窗口里落进 2–3 次 100 ms 节流重绘 + 一次 GC"的尖峰（同一份代码另外两次 11.05 / 11.80 ms），不是单次重绘；单次重绘最坏仍是 4.5 ms。

### 5.2 正常速率（150 行 × 80 字符，同缓冲、同脚本）

| 指标 | 任务基线 | 第 1 轮改后 | 本轮改后 |
| --- | --- | --- | --- |
| 平均 | 1.64 / 1.79 / 2.05 ms | 1.16 / 1.22 / 1.23 ms | 0.955 / 1.035 / 1.267 ms |
| p95 | 2.56 / 3.55 / 3.59 | 1.88 / 2.15 / 2.60 | 1.83 / 1.85 / 2.48 |
| 最坏 | 4.61 / 5.74 / 6.40 | 2.91 / 3.20 / 3.99 | 2.55 / 2.73 / 4.44 |

正常速率既没折叠（<200 行）也没裁剪（<320 字符），与改动前同一条路径，反而比任务基线快约 40 %；本轮与第 1 轮持平（差异在噪声内）。

### 5.3 展开态（评审 S1 更正）

| 场景 | 行数 | 单次重绘 |
| --- | --- | --- |
| 2000 行 × 1000 字符、展开（3 次） | 2001 | 平均 **8.624 / 9.125 / 9.245 ms**，p95 11.38–11.83，最坏 11.59–12.10 |
| 洪水 900 行/秒下展开（2 次） | 2001 | 平均 6.744 / 7.158 ms，p95 10.82 / 12.76，最坏 12.28 / 13.91，**占空比 8.14 / 8.51 %** |

第 1 轮写的「2–5 ms」是错的（那是 900 行、且按 320 字符绘制的数）；评审的 9.56 ms 与本次 8.6–9.2 ms 一致。结论：展开态单次重绘占一帧的 54–58 %，占空比 8 %——不会把主线程占满，但每次重绘吃掉半帧，洪水期间长时间展开读历史仍不建议。

## 6. 规则与依据（本轮修订后）

1. **视觉裁剪 320 字符**：`CLIP_LINE_CHARS = 320`。依据：1fr 日志列 12 px 等宽约 200 字符/行，320 是"一行半"，够区分两条长行；现场 `T: AAAA…` 行 1000+ 字符。**这不是数据截断**：DOM 全文、复制全文，只有 CSS 裁到一行（`text-overflow` 画省略号）。
2. **窗口 200 行**：`MAX_RENDER_LINES = 200`，约 7 个面板高度；尾部跟随 / 锚定两种模式见 §2。数据只在模型里，窗口只影响一次绘制。
3. **折叠提示**：上方吸顶「前 N 行已折叠 · 点击展开」；下方「下方还有 M 行 · 跳到底部」。两个提示行 `user-select:none`，不污染复制。
4. **`clear()` 复位绘制态**：清空后回到"跟随 + 窗口"，不留展开或旧锚点。

## 7. 数据完整性验证清单

- 模型：900 行 → `lineCount 900`、`visibleLines 900`；`exportText` 900 行、首末行逐字一致（用例 2）。
- 复制四条路径：`copyText`（面板 Shift+Ctrl+C）、选中行 `selectedText`、工具栏「复制日志」→ `navigator.clipboard`（用例 3 断言剪贴板以完整 4985 字符结尾）、`exportText`（Ctrl+S 下载用它）。
- **行内拖选 / Ctrl+A**：用例 3 断言绘制节点文本 == 原文（4985/4985），且消息单元只有一个文本子节点；`test/client.test.mjs` 用 100000 字符行断言 DOM 全文 + CSS 裁剪 + 复制全文。
- 折叠不丢行：用例 2（导出 900 行）+ 用例 4（锚定后上/下计数与行 id 对得上）。
- 洪水行：用例 7 断言 `lineCount === 900`。

## 8. 新增/修改用例与变异结果

`test/log-render-budget.test.mjs`（7 条，全绿）：

1. `a flooded buffer paints a bounded window and the folded row says what it hides` —— 窗口 200 行、折叠计数 700、首行 `#700`、末行 `#899`、无下方行；展开 900 行、折叠回 200。
2. `folding hides rows from the paint, never from the model, the copy or the save`
3. `a long line is painted whole so a selection copies it whole` —— **本轮新增的核心用例**（B1）：DOM 全文 4985 字符、单文本节点、有 `dsl-log-clip`、复制/选中/工具栏/保存全量、hex 不裁剪。
4. `scrolling up anchors the window; arriving lines only land below it` —— **本轮新增**（B2）：锚定、下方计数 2 → 102、跳到底部、手动回底恢复跟随。
5. `clear() restarts the pane: no leftover expansion or stale anchor` —— **本轮新增**（S1）。
6. `the plain-line fast path parses exactly like the ANSI/control path`（第 1 轮保留）。
7. `a flood of long lines repaints inside one frame budget` —— **本轮重写**：窗口 vs 展开的同轮比值 + 放宽绝对门槛（§3 S7）。

变异（每条实跑 `node --test --test-isolation=none test/log-render-budget.test.mjs`，跑完立即还原；改的都是生成区 `client.js`，仅 MC6 改的是用例直接 import 的源码）：

| 变异 | 实跑结果 |
| --- | --- |
| MB1 恢复 320 数据截断（`displayText = slice(0,320)`） | 红 1：用例 3 ✔ |
| MB2 窗口无条件跟随尾部（忽略锚点） | 红 1：用例 4 ✔ |
| MB3 下方计数恒 0 | 红 1：用例 4 ✔ |
| MB4 `logFollow` 不写入 | 红 1：用例 4 ✔ |
| MC1 `clear()` 不复位展开 | 红 1：用例 5 ✔ |
| MC2 折叠计数 −1 | 红 2：用例 1、4 ✔ |
| MC3 取消窗口（2000 行 / 320000 字符） | 红 6（用例 1、2、3、4、5、7）✔ |
| MC4 hex 视图也裁剪 | 红 1：用例 3（hex 断言）✔ |
| MC5 复制返回绘制文本（`plainText` 截 320） | 红 2：用例 2、3 ✔ |
| MC6 快路径漏掉退格控制符（正则去掉 `\x08`） | 红 1：用例 6 ✔ |

## 9. 构建与回归

- `node scripts/build-client.mjs` → `client.js generated regions already up to date`；seam 检查 0 违规；`test/client-src-drift.test.mjs` 通过。
- `npm test`（连续 2 次）：**759 条 / 失败 3 条**；基线 `cb2e371` 752 条 / 失败 3 条；失败项同名同项：
  1. `architecture: the documented L0 list matches the real core`
  2. `locale metadata is complete in English and Chinese and points at the detail document`
  3. `docs/DETAIL.md exists and states the read-only port-discovery scope and privacy boundary`
  三条都是本工作副本既有失败（`docs/DETAIL.md` 缺失、`docs/ARCHITECTURE.md` L0 清单未列全），与本卡无关。新增 7 条用例全绿（752 + 7 = 759）。
- 改动文件：`client-src/ui/log-view.js`、`client-src/model/serial-log-model.js`、`client-src/model/session-view.js`、`client-src/lib/model-helpers.js`、`client-src/lib/i18n.js`、`client-src/lib/panel-css.js`、`client-src/lib/no-model.js`、`client.js`、`package.json`、`test/client.test.mjs`；新增 `scripts/bench-log-render.mjs`、`test/log-render-budget.test.mjs`。`test/client-harness.mjs` 已回退到 HEAD（无 diff）。

## 10. 未覆盖项与剩余风险

1. **真实浏览器/Electron 未跑**（本环境没有 DOM、没有 DSH 桌面端，也不许碰真实设备）：甲方案的「Range → 原生 copy」这条链由浏览器负责，我们证明的是它的输入（DOM 文本）是全文；真实 Chromium 行为与 CSS `text-overflow` 的裁剪外观没有实测。
2. **真实滚动条未实测**：B2 的实测走的是 `onScroll` 同一处理函数（输入真实滚动几何），`position: sticky` 吸顶行与滚动条的真实配合没在浏览器里看过。
3. **锚定行被淘汰**：锚定行若被 2000 行环形缓冲挤掉，窗口回落到尾部（表现为"视图回到最新"），没有做提示；洪水期间长时间锚定会触发。
4. **展开态**：单次重绘 8.6–9.2 ms（占一帧 54–58 %），洪水下占空比 8 %；没有做展开态的虚拟化/分页（验收里仍是可选第 3 条）。
5. **hex 视图**：harness 无 `TextEncoder`，hex 的字节上限只做了代码路径阅读与"不裁剪"断言，真实 2048 字节上限没量。
6. **多会话/分栏**：只验单会话；分栏下每个 pane 各 200 行窗口，总量随 pane 数线性增长，未量。
7. **过滤 + 折叠**：折叠计数是筛选后行数（S8，已在 §3 记录），没逐项跑过滤组合。
8. **无真实设备**：全程合成帧，没有对 COM 口读写，没有启停桌面端。
