# U-serial-log-render-budget · 评审报告

评审人：苟德拜（代码评审员）
评审对象：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/log-render-budget` 工作区未提交改动
基线：`main` 的 `4dad5c8`；本卡改前的实际状态是分支 HEAD `cb2e371`（`4dad5c8` 之上已有两张卡的两个 commit）
改动规模：9 个修改文件 `+307/−29`，另 2 个新增（`scripts/bench-log-render.mjs`、`test/log-render-budget.test.mjs`），与开发自述一致
自测记录：`deliverables/U-serial-log-render-budget-自测记录.md`

## 一、结论

**退回。** 阻断 2 条，建议 9 条。

性能这一半是**真的**：我用开发自己的脚本、同一台机器、同一份投递规则复现了改前/改后，改前单次重绘 74.9–85.6 ms（最坏 174–246 ms、占空比 62.6–70.4%），改后 1.39–1.58 ms（最坏 3.27–4.80 ms、占空比 3.7–4.2%）；并且我独立核过它**画的确实是 200 行 × 320 字符**（每行绘制文本 322 字符 = 320 + 「 … 」，模型里仍是 997 字符原文），不是"因为没画东西"。

但"数据完整性"这一半不成立：**行内拖选 / Ctrl+A 复制走的是 DOM 文本，而 DOM 里只有被截断的 320 字符**，原文尾部丢失；自测用例 4 用一个假的 `selection.text` 断言"剪贴板收到原文"，是自证循环，证明不了真实浏览器行为。另外折叠窗口无条件取尾部，向上滚动读历史时屏上内容仍随新数据整窗上移，与面板既有"向上滚动就保持视图不动"的行为冲突。

## 二、问题清单

### 阻断

#### B1（阻断）行内拖选 / 全选复制拿到的是绘制文本，不是完整原文；自测用例 4 无法证明它

- 证据链：
  - `client-src/ui/log-view.js:442-443`：`overlong` 时 `displayText = rawText.slice(0, 320)`，绘制树里只有前 320 字符。
  - `client-src/ui/log-view.js:497-508`：`handleMouseUp` 直接 `window.getSelection().toString()` 写剪贴板——没有任何"把选区映射回模型"的代码；全仓没有 `copy` 事件拦截（`grep -n "onCopy|'copy'" client-src` 无命中）。
  - `test/client-harness.mjs:70-72、79-83`：harness 用 `selection = { text: '' }` 伪造 `window.getSelection()`。
  - `test/log-render-budget.test.mjs:132-144`：用例 4 先 `booted.selection.text = fed[898]+…`，再断言剪贴板等于这个值——它只证明"handler 会转发 selection"，不证明 selection 里有原文；用例名 `still copies it verbatim` 与断言内容不符。
  - `test/log-render-budget.test.mjs:107-130`（用例 3）断言的是 `copyText`/`selectedText`/工具栏剪贴板/`exportText`，恰好绕开了拖选路径。
- 实测（我的独立 probe，真实 `client.js`）：把绘制行的文本当作真实浏览器会交给 `onMouseUp` 的选区文本，剪贴板拿到 **323 字符**，而该行原文 **997 字符**（`paintedHasTail: false`）。改前阈值是 4096，现场 1000 字符的行拖选是完整的；本次把阈值收到 320，这是**新引入的丢失**。
- 与验收的冲突：本卡"必须核的点"第 2 条明确要求"行内拖选…必须是完整原文"，开发自述 §4 也写了"拖选都是完整原文"——实测不成立。
- 修复方向（供参考，不在本次改动范围）：
  1. 在 `.dsl-log` 容器上挂 `copy` 事件：用 `data-dsl-line`（模型行 id）把选区映射回 `record.lines`，用模型全文重写剪贴板；单行选区直接写整行即可。
  2. 或给长行加"展开该行"入口 / `title`，至少让尾部可见；但仅加 `title` 不满足"拖选完整"。
  3. 不建议把阈值退回 4096：200 行 × 4096 字符约是现在 200 行 × 320 的 4 倍，实测会回到 8–9 ms/次，超预算。

#### B2（阻断，需产品确认或修复）折叠窗口无条件跟随尾部，向上滚动读历史时屏上内容仍每次重绘整窗换掉

- 证据：
  - `client-src/ui/log-view.js:40-49`：`lineRenderWindow` 只判断 `renderAllLines` 和行数，**不看滚动位置**，永远取 `visibleLines` 的尾部 200 行。
  - `client-src/ui/panel.js:462-474`（既有代码，本次未改）：`dataset.dslFollow === 'false'` 时"keep the view where it is"——滚动位置不动。
  - 两者叠加：新行到达 → 尾部切片前移 → 顶部若干行被移除、底部补上，`scrollTop` 不变 → 用户正在读的文字整体上移。实测（probe）：900 行时首行是 `#700`；再来 2 行后首行变 `#702`，折叠计数 700 → 702。
  - 量级：模型 100 ms 节流（实测 8 次重绘/秒）× 900 行/秒 ≈ 每次重绘窗口前进约 112 行，**大于整个 200 行窗口的一半**；正常速率（几十行/秒）下也会每次重绘前进数行，表现为持续"爬行"。
- 影响：本卡改前"向上滚动 = 冻结视图读历史"的行为不再成立；洪水期间想读历史必须手动"暂停"（`Ctrl+Shift+P`，`serial-log-model.js:3241-3257` 暂停后 `visibleLines` 冻结，实测折叠计数确实不再漂移）。这属于既有行为回归，不是数据丢失。
- 建议：窗口按 `dslFollow`/滚动锚点冻结（滚动离开底部时锁定当前切片，回到底部再恢复跟随），或在自测记录里明确写成"洪水期间读历史请先暂停"并请产品确认可接受。

### 建议

#### S1（建议，高）展开态的成本被低估约 2 倍；且 `clear()` 不复位 `renderAllLines`，清空后会静默回到"画全量"

- 自测记录 §7 写"满缓冲 2000 行单次重绘约 2–5 ms"；我在同一 harness 上实测（运行时 `setRenderAllLines(true)`，满缓冲 2000 行 × 1000 字符）：**平均 9.56 ms、p95 12.71 ms、最坏 12.71 ms**（900 行展开态平均 3.96 ms）。展开后每次重绘仍截到 320 字符/行，成本与行数线性，2000 行就是 200 行的约 10 倍。这个数字建议更正。
- `client-src/model/serial-log-model.js:3266-3275`：`clear()` 复位了 `lines`、`pendingLineCount`、`selected`、`copyStatus`，**没有复位 `renderAllLines`**。实测：展开态下 `clear()` 后 `renderAllLines` 仍为 `true`，再喂 300 行 → 直接画 300 行、无折叠。用户清空后继续洪水，会回到"全量绘制"直到他自己发现顶部那行「点击折叠」。
- 建议：`clear()` 里一并 `record.renderAllLines = false`（`togglePause`/`resume` 不需要动，暂停语义已正确）。

#### S2（建议）hex 视图的长行也被截到 320 字节（原来是 2048 字节上限）

- `client-src/ui/log-view.js:443` 先截 `displayText`，`:459-460` 的 hex 分支用 `formatHexBytes(displayText)`，函数内上限是 2048 字节（`:403-413`）。改前 1000 字符的行在 hex 视图里是完整 1000 字节，现在只有 320 字节。
- 注意：无头 harness 的沙箱里没有 `TextEncoder`，`formatHexBytes` 会走 `String(text)` 回退分支，所以**这条在本 harness 里量不出来**（我的 probe 只能量到 323 字符的回退输出）；结论来自代码路径阅读。
- 建议：`session.hexView === true` 时不套用绘制截断，或给 hex 单独阈值。

#### S3（建议）注释里的性能数字与自测记录不一致

- `client-src/ui/log-view.js:29-30` 写 "measured at 900 lines/s of 1000-char lines that was **56 ms average and 159 ms worst** per repaint"。
- 同一交付的自测记录 §2.1 是 **69.2/71.5/83.3 ms 平均、166/168/172 ms 最坏**；我本机复现是 **74.9–85.6 ms 平均、174–246 ms 最坏**。
- 三个来源三个数。注释应引用可复核的数字（或写"60–90 ms 量级"），否则后来的人无法判断依据。

#### S4（建议）死代码与无用属性

- `client-src/model/serial-log-model.js:3352-3356`：`toggleRenderAllLines` 全仓无调用方（折叠按钮直接调 `setRenderAllLines(true/false)`）。
- `client-src/ui/log-view.js:56-57、66-67`：`data-dsl-folded-session` / `data-dsl-expanded-session` 两个属性无任何读取方（测试只用 `data-dsl-folded-lines` / `data-dsl-action`）。
- 建议删除，符合"不过度设计"。

#### S5（建议）折叠入口在窗口顶部，自动滚到底时它在约 7 屏之外，且没有任何"视图被折叠"的提示

- `client-src/ui/log-view.js:541-549`：折叠行/展开行是 `painted.lines` 之前的第一个节点；`:34-35` 注释自述"200 行 ≈ 7 个 pane 高度"。
- 自动滚动（`panel.js:462-474`）永远把 `scrollTop` 拉到 `scrollHeight`，所以洪水时用户看到的永远是底部 200 行，**看不到那行「… 已折叠前 N 行」**，也就不知道上面还有 1800 行；要展开得先手动滚到顶。展开态顶部那行「已显示全部 N 行 · 点击折叠」同理。
- 建议：把折叠/展开入口放到工具栏或吸顶，或在日志区底部也提示"更早 N 行已折叠"。

#### S6（建议）bench 脚本依赖未发布的 `test/`，打包后不可用，也没挂 npm script

- `scripts/bench-log-render.mjs:26` 从 `../test/client-harness.mjs` 导入；`package.json` 的 `files` 只含 `scripts`、不含 `test`，装出来的包里这个脚本必然 `ERR_MODULE_NOT_FOUND`。
- 也没有在 `package.json` 的 `scripts` 里加入口（自测记录用 `node scripts/bench-log-render.mjs …` 手动跑）。
- 建议：移到 `test/`（或 `scripts/` 自带一个最小 harness），并加 `npm run bench:log-render`。

#### S7（建议，低）预算用例的门槛依赖机器，但 3 次独立跑稳定

- `test/log-render-budget.test.mjs:20-21、189-200`：平均 ≤ 4 ms、p95 ≤ 8 ms、最坏 ≤ 16 ms。
- 我单独跑该文件 3 次：6/6 通过，整文件 65.1/65.8/76.6 ms；全量 `npm test` 里也通过。改后实测平均 1.39–1.58 ms，余量够。
- 风险：门槛里"最坏 ≤ 16 ms"是绝对墙钟，机器被别的活占住时可能偶发红（开发自己也记录过一次 8.06 ms GC 尖峰）。属可接受，建议在 CI 上标注为"允许重跑一次"。

#### S8（建议，低）折叠计数用的是"筛选后可见行数"，文案没区分

- `client-src/ui/log-view.js:40-48、51-61`：`hidden = visibleLines.length - 200`，而 `visibleLines` 已过 level/tag/include/exclude 过滤（`client-src/model/session-view.js:11-22`）。开了过滤器时「已折叠前 N 行」的 N 是筛选后的行数，不是缓冲里的行数。行为一致（画的也是筛选后的行），只是文案容易让人误解。可在文案里写"筛选后"。

#### S9（建议，低）`NO_LOG_MODEL` 没补 `setRenderAllLines`，与 `NO_WORKBENCH_MODEL` 不一致

- `client-src/lib/no-model.js:18-105` 的 `NO_LOG_MODEL` 没有 `setRenderAllLines`；本次只补了 `:177` 的 `NO_WORKBENCH_MODEL`（面板实际用的是后者，`client-src/ui/panel.js:425`，所以当前没有可达路径会抛错）。
- 但该文件头注释写"every method exists … instead of a thrown error"，空对象契约不完整；`log-view.js:59、70` 调 `setRenderAllLines` 时没有 `typeof` 守卫，将来谁把 `NO_LOG_MODEL` 接到面板上就会在点击折叠时抛错。建议补齐。

## 三、复核记录（对应"必须核的点" 1–10）

环境：Windows 10、Node v24.15.0、npm 11.12.1；同一台机器；无头 `vm` 加载真实 `client.js`（`test/client-harness.mjs`）。
临时基线：`git archive` 抽出 `4dad5c8` 与 `cb2e371` 到 `%TEMP%` 下各跑一份，`node_modules` 用 junction 指回工作区；为让 `.gitattributes` 三条用例能跑（它们要 `git ls-files`/`check-attr`），在临时副本里 `git init` + 提交后再跑。

### 1. 性能数字是否可信 —— 可信，且不是"没画东西"

- 我直接跑开发脚本（改后 = 当前 `client.js`；改前 = `cb2e371` 的 `client.js`，同一脚本、同一投递规则），洪水 900 行/秒 × 1000 字符 × 5 秒，各 3 次：

| 指标 | 改前（cb2e371） | 改后（工作区） |
| --- | --- | --- |
| 每次重绘行数（`dsl-log-row`） | 2000 | 201 |
| 单次重绘平均 | 85.6 / 78.0 / 74.9 ms | 1.39 / 1.47 / 1.58 ms |
| 单次重绘 p95 | 161 / 201 / 166 ms | 2.51 / 2.91 / 2.77 ms |
| 单次重绘最坏 | 174 / 223 / 246 ms | 3.44 / 3.27 / 4.80 ms |
| 主线程占空比 | 70.4 / 62.6 / 63.4 % | 3.68 / 3.94 / 4.18 % |
| 5 秒投递行数 | 4528 / 4654 / 4527 | 4532 / 4502 / 4527 |
| 33 ms 定时器实际触发 | 60 / 73 / 69 | 108 / 107 / 108 |
| 最坏 33 ms 帧 | 247 / 288 / 249 ms | 11.7 / 17.8 / 11.8 ms |

  与开发自述（69.2/71.5/83.3 → 1.38/1.43/1.44）同量级；我这台机器改前略慢、改后略慢（最坏 4.8 ms），结论方向一致。注意第 2 次改后最坏帧 17.8 ms（>16 ms），是"33 ms 窗口里落进两次重绘"造成的，开发自述的 11.9–12.2 ms 不是每次都能复现。
- 量的是不是真实路径：是。`scripts/bench-log-render.mjs:26、43-48` 走 `boot()` + `booted.main.component({ t, model, logModel })`，加载的是与 DSH 同一份 `client.js`，渲染的是整棵面板树；`renderedRows` 用 `byClass('dsl-log-row')` 数节点。
- 是不是"没画东西"：不是。我用独立 probe 逐行量了绘制内容：200 行、每行 322 字符（320 + 「 … 」）、首行 `T: #700`、末行 `T: #899`、模型里每行 997 字符、尾标记 `tail-marker` 不在绘制文本里。另外同一份代码把 `renderAllLines` 打开（画 2000 行）单次重绘涨到 9.56 ms、900 行 3.96 ms，说明这个数**随绘制量线性变化**，不是空转。
- 正常速率不退化：150 行 × 80 字符，改前平均 2.90 ms（p95 9.07、最坏 11.76），改后 1.56 ms（p95 3.37、最坏 3.57）；满缓冲 2000 行固定模式：改前 119.5 ms（p95 187、最坏 192），改后 1.67 ms（p95 2.60、最坏 3.39）。变快，不是退化。
- 局限（开发已披露，我确认）：无头 harness 只量"组件树构造"，不含 React diff / 布局 / 绘制，也不含 DSH 聊天区；但绘制内容从约 2 MB 文本降到约 64 KB，方向是对的。

### 2. 数据完整性 —— 模型/复制/保存/搜索完整，拖选不完整（见 B1）

- 模型：900 行全在（`lineCount 900`、`visibleLines 900`），`exportText` 900 行、首末行逐字一致；满缓冲 2000 行保留 2,008,000 字符。
- `copyText`（未选中 = 全部可见行，含被折叠的行）：与原文逐字一致（898,199 字符）。
- 选中行 `selectedText`：选中被折叠掉的行，仍是完整原文。
- 工具栏「复制日志」：走 `copyTimestampedText`（`terminal-view.js:690`），剪贴板 2,021,999 字符 = 全文 1,995,999 + 2000 行时间戳前缀，且以最后一行全文结尾。
- Ctrl+S / `exportText`：完整原文（`panel.js:353-362`）。
- 搜索：`record.search` 只做高亮，不筛选（`visibleLines` 保持 900），**没有**"匹配数"之类的 UI 会误报；但高亮只覆盖绘制的前 320 字符，320 之后的匹配看不见（`log-view.js:467` 传的是 `displayText`）。属截断的必然结果，不是偷偷用了截断文本算别的。
- "截断只发生在绘制"是否成立：对模型、`copyText`、`selectedText`、`exportText`、`copyTimestampedText`、`getAiSummary` 成立；**对 DOM 选区复制不成立**（B1）。选中态用的是 `line.id`（`log-view.js:451`），不是文本；点击行用的是模型行对象（`:488`），不是绘制文本；ANSI 着色/ESP 解析用的是 `displayText`，但只影响显示。
- 逐行拖选、Ctrl+A：见 B1（实测 323 字符 vs 997 字符）。

### 3. 折叠的正确性 —— 计数不漂移；展开能看到全部；暂停/切会话正常；清空有隐患（S1）

- 计数随新数据更新正确：900 行 → 折叠 700、首行 `#700`；再来 2 行 → 折叠 702、首行 `#702`、可见 902；标签文案与 `data-dsl-folded-lines` 一致。
- 展开：`setRenderAllLines(true)` 后画全部 900 行、折叠行消失、出现「已显示全部 900 行 · 点击折叠」，再点回到 200 行（新增用例 1 也覆盖）。
- 暂停：暂停后可见行冻结在 902、折叠 702 不变，新到的 2 行计入 `pendingLines`（`session-view.js:11-14`），恢复后归位。
- 切会话：`renderAllLines` 是 record 级状态（`serial-log-model.js:863`），每个会话独立，新会话默认 `false`。
- 清空：`clear()` 不复位该状态（S1），实测展开态清空后再喂 300 行直接画 300 行。
- 暂停/继续语义本身没被折叠改变（折叠只是绘制切片，`record.lines`/`visibleLines`/`exportVisibleText` 都不动）。

### 4. 去掉每行重复的 getSettings/列宽/style —— 行为不变，设置仍立即生效

- `log-view.js:420-434` 把 `getSettings()`、列宽、`rowStyle` 提到每次重绘一次（`:496`），没有跨重绘缓存。实测切 `showTimestamps`/`showLevel` 后下一次重绘的 `gridTemplateColumns` 立刻从 `minmax(0,1fr)` → `96px minmax(0,1fr)` → `96px 42px minmax(0,1fr)`，复位也立刻生效。
- `getSettings()` 是 getter 返回 `#settings`（`serial-log-model.js:3878`），没有副作用；`setShowTimestamps`/`setShowLevel` 都会 `#publish()`（`:3301-3319`），所以设置改动必然触发重绘。
- 共享同一个 `rowStyle` 对象没有副作用（React 只读 props）。
- 小瑕疵：事件行 `renderPresenceEventLine` 仍每行新建 `{ gridTemplateColumns: display.columns }`（`log-view.js:287`），与注释说的"提到每次重绘一次"不完全一致，但事件行很少，不影响结论。

### 5. ANSI 扫描改动 —— 正确（2 万条差分 0 不一致）

- 快路径：`client-src/lib/model-helpers.js:105` 用 `/[\x00-\x08\x0b-\x1f]/` 排除控制符（保留 `\t`、`\n` 走慢路径语义），无控制符直接返回单段。慢路径里 `\t`/`\n` 本来就是字面追加（`:170-174`），其它 `<0x20` 丢弃，语义一致；`\x7f` 两边都按字面保留。
- 差分测试：随机生成 20,000 条由 `A b 空格 \t \n \x01 \x07 \x08 \x0b ESC [ ] m 0 3 1 ; P ^ _ \ \x7f é` 组成的串，与基线（`4dad5c8`）的 `parseAnsiSegments` 逐条比对：**0 条不一致**。
- 典型序列实测（新旧一致）：`ESC[31m…ESC[0m`（红段）、`ESC[1;32m…ESC[m`、`ESC[2K` 清行、`ESC]0;title BEL` OSC、`ESC P … ESC \` DCS、退格 `ab\x08c → ac`、`ESC[38;5;196m` 256 色（两边都归为无颜色，基线行为如此）、制表符字面保留。
- 绘制层：带颜色的行仍产出 `dsl-ansi-31` span；纯文本行不再套外层 span（实测 `dsl-log-msg` 子节点是字符串），没有 CSS 依赖那个外层 span（`panel-css.js` 无 `.dsl-log-msg > span` 选择器）。
- 截断落在转义序列中间（`317×A + ESC[31m…`）：绘制 317 字符 + 「 … 」，不产生垃圾字符；只是这段颜色丢失（截断在解析之前，符合注释）。

### 6. 改动范围 —— 6 个配套文件都必要，多出 1 处死代码

- `i18n.js:383-384、805-806`：两行文案，中英各 2 条，折叠行在用，必要。
- `panel-css.js:962-978`：折叠行样式（`display:block` 覆盖 grid、按钮复位、hover/focus），必要；变量 `--dsl-surface-muted`/`--dsl-hairline`/`--dsl-font-mono` 都存在（`:9、46、54`），`.dsl-panel * { box-sizing: border-box }`（`:81-83`）保证 `width:100% + padding` 不溢出。
- `no-model.js:177`：面板实际用的空对象（`panel.js:425`），必要。
- `session-view.js:100`：把开关投影到视图，必要。
- `model-helpers.js:98-107`：快路径，必要。
- `serial-log-model.js`：默认字段 `:863` + `setRenderAllLines` 必要；`toggleRenderAllLines`（`:3352-3356`）无调用方，多余（S4）。
- 顺手改的东西：`log-view.js:426-427` 注释换行、`:452-456` className 数组改字符串拼接、`:482` 共享 style —— 都在"每次重绘 200 行"的预算里，属于本卡范围，没有跑题改动。
- 契约：`host/` 零改动（`git diff HEAD -- host/` 为空），无 RPC/WS 帧字段变化；`renderAllLines` 是纯客户端状态，不进任何请求体。

### 7. 测试骨架改动 —— 只加 `getSelection`，没有放宽断言，没有用例因此变绿

- `git diff HEAD -- test/client-harness.mjs` 只有 3 处：新增 `selection` 变量、`window.getSelection()`、返回值多一个 `selection` 字段；没有任何既有断言的改动。
- 语义上也不改变旧用例：旧路径 `window.getSelection` 不存在 → `selection` 为 `null`；新路径返回 `{toString: () => ''}` → 点击行仍走 `toggleLine`（空选区），`onMouseUp` 仍直接 return。等价。
- 全量 `npm test`（`--test-isolation=none`）：改后 **758 条 / 失败 3**；`cb2e371`（本卡改前）**752 条 / 失败 3**；`4dad5c8`（任务书基线）**749 条 / 失败 3**。三者的 3 条失败**同名同项**：
  1. `architecture: the documented L0 list matches the real core`
  2. `locale metadata is complete in English and Chinese and points at the detail document`
  3. `docs/DETAIL.md exists and states the read-only port-discovery scope and privacy boundary`
  没有出现"原来的红变绿、别的变红"：失败名单逐字相同，`skipped 0`。
  （说明：`4dad5c8` 的副本第一次没 `.git`，`.gitattributes` 三条用例报 `git ls-files` 退出码 128，补 `git init` 后为 749/3；开发自述的"基线 752"指的是 `cb2e371`，不是 `4dad5c8`，两者差 3 条是上一张卡 `c6acdcd` 加的用例。）

### 8. 变异 —— 声明 7 条全红，我补的 3 条也全红（10/10）

改的都是生成区 `client.js`（M6 改 `client-src/lib/model-helpers.js`，因为用例 5 直接 import 源码）；每条改完跑 `node --test --test-isolation=none test/log-render-budget.test.mjs`，跑完立刻还原。

| 变异 | 实跑结果 | 与开发自述 |
| --- | --- | --- |
| M1 `copyText` 返回截断文本 | 红 1 条：用例 3 | 开发写"用例 2、3 红"（我这条只改 copyText，没改 `plainText`，所以用例 2 的 `exportVisibleText` 不受影响） |
| M2 窗口改画最旧 200 行 | 红 1 条：用例 1 | 一致 |
| M3 取消预算（2000 行 / 320000 字符） | 红 4 条：用例 1、2、3、预算 | 一致（开发写 1–4） |
| M4 折叠计数 −1 | 红 1 条：用例 1 | 一致 |
| M5 视图层真丢行（`visibleLines: visible.slice(-200)`） | 红 2 条：用例 1、2 | 一致 |
| M6 快路径漏掉退格（正则去掉 `\x08`） | 红 1 条：用例 5 | 一致 |
| M7 局部变量 `window` 遮蔽全局 | 红 1 条：用例 4 | 一致 |
| **N1 窗口 200 → 2000** | **红 3 条：用例 1、2、预算** | 新补，应红 → 红 |
| **N2 截断长度改成不截断（320000）** | **红 1 条：用例 3** | 新补，应红 → 红 |
| **N3 `copyText` 返回截断文本** | **红 1 条：用例 3** | 新补，应红 → 红（与 M1 是同一处改动，等价） |

还原证据：`client.js` sha256 `EA54612217C38C157956B6301D7A2C0B8DF966E52ADA9ACFF65A2C65BD0F374C`、`git hash-object 0367e743b19a6e0dda44684f2988317659f92544`；`client-src/lib/model-helpers.js` sha256 `2B7F62B7F840A8B3D0CA597025B04A429B376429B9C9AA91E97F0F66637E4D97`、`git hash-object feace911365c1a7305abaf2631afc3f944f25ab0`——与变异前完全一致；`git status --short` 与评审开始时相同，工作区没有 `.review-orig` 残留。

### 9. 全量 / 构建

- `node scripts/build-client.mjs` → `client.js generated regions already up to date`，`git status` 不变，`client.js` 未被改写（sha256 同上）。`test/client-src-drift.test.mjs` 的两条用例在全量里通过。
- `npm test` 数字见第 7 条；新增 6 条用例在全量里全绿。
- 新增用例稳定性：单独跑 3 次，6/6 通过（整文件 65.1/65.8/76.6 ms）。

### 10. 四条铁律

- 注释只讲为什么：基本做到（窗口、截断、快路径、列宽缓存都写了理由），但 `log-view.js:29-30` 的具体数字与自测记录不一致（S3）。
- 过度设计：`toggleRenderAllLines` + 两个无用 data 属性（S4）；常量没有做成设置项，这点是对的（避免新增界面/持久化契约）。
- 200 / 320 是拍的还是有依据：有依据但没实测——320 按"12 px 等宽约 200 字符/行、留一行半上下文"（`log-view.js:18-21`），200 按"约 7 个 pane 高度"（`:34-35`）；两个数都没有按真实列宽/字号量过，也没有在自测记录里给出换算依据。建议把这两句依据抄进自测记录，或补一次实测。
- 契约：无变更（`host/` 未动、无 RPC/WS 帧字段、无新增持久化项），`renderAllLines` 只活在客户端 record 里。

## 四、未覆盖项与剩余风险

我没能覆盖、需要后续注意的：

1. **真实浏览器行为**：本环境没有真实 DOM/布局/绘制，也没有 DSH 桌面端（按要求不碰）。以下三条只能靠代码阅读，不能实测：
   - 拖选/全选复制（B1）——结论来自"选区来自 DOM、DOM 里只有 320 字符、全仓无 copy 拦截"，不是浏览器实测；
   - hex 视图的 320 字节截断（S2）——harness 缺 `TextEncoder`，量到的是回退分支；
   - React 真实 diff/layout/paint 的额外开销——开发已披露，我也未量；200 行 × 320 字符的绘制量是原来的约 1/30，方向可信，但"3.2 ms"不含这部分。
2. **滚动锚定（B2）**：结论来自"窗口切片只看行数、不看滚动位置"+ 既有 `dslFollow` 语义，没有真实滚动条实测。
3. **真实串口现场**：全程合成帧，未对任何真实设备读写、未抢串口、未启停 DSH 桌面端；现场 4.3 KB/s、907 行/秒的真实行形状（是否每行都 1000 字符、是否夹带二进制）没有验证。
4. **展开态的长跑**：只量了单次重绘（2000 行 9.56 ms 平均 / 12.71 ms p95），没有在洪水下持续展开跑 5 秒看占空比；按 8 次/秒 × 9.6 ms ≈ 77% 占空比推算会重新卡，但没实测。
5. **多会话/分栏**：只验了单会话；分栏下每个 pane 各自 200 行窗口，总量是 200 × pane 数，未量。
6. **过滤 + 折叠组合**：只验了无过滤；开了 level/tag/include 过滤后折叠计数语义一致（筛选后行数），但没有逐项跑。
7. **构建产物与源码的一致性**：只验了 `build-client.mjs` 报 up to date + drift 用例通过，没有逐字节比对生成区以外的部分（`client.js` 的 +164/−29 与 7 个源文件的新增行数总和 164 完全吻合，可认为纯再生成）。

## 五、给开发的最小修复清单（按优先级）

1. 拖选/全选复制完整性（B1）：加 `copy` 事件拦截，用 `data-dsl-line` 从模型取全文；并补一条能真正失败的用例（构造"DOM 里只有截断文本"的选区，断言剪贴板是全文）。
2. 滚动锚定（B2）：`dslFollow === 'false'` 时冻结窗口，或明确写进文档并请产品确认。
3. `clear()` 复位 `renderAllLines`（S1）；更正自测记录里展开态"2–5 ms"的数字。
4. hex 视图不套用 320 截断（S2）。
5. 注释里的 56/159 改成可复核的数（S3）。
6. 删 `toggleRenderAllLines` 与两个无用 data 属性（S4）；折叠入口上移或加底部提示（S5）；bench 脚本挪进 `test/` 或补 `files`/npm script（S6）。

## 第二轮复核

复核人：苟德拜　对象：同一工作区（HEAD `cb2e371`，未提交改动 10 文件 `+494/−44` + 2 新增；`test/client-harness.mjs` 已无 diff）
**结论：通过（同意合入）。** 两条阻断都闭环：B1 的根因（绘制前数据截断）已消除且有一条真会失败的用例；B2 的四个场景 + `clear()` 实测成立。性能数字复现、与自测记录同量级。附 1 条桌面端手测待办（不阻断）和 6 条跟进建议（R1–R6，均不阻断）。另外：**上一轮"展开态占空比 77%"是我算错了，开发是对的**，更正写在 §3。

### 1. B1（拖选/全选只有 320 字符）——已闭环

判据是"DOM 里必须是全文，截断只能是 CSS 视觉裁剪"。实测（无头渲染，取绘制节点文本，也就是浏览器选中该行时 `selection.toString()` 的来源）：

| 场景 | 原文长度 | 绘制节点文本长度 | 相等 | 消息单元 |
| --- | --- | --- | --- | --- |
| 单条超长行 `T: …-tail-marker` | 4985 | **4985** | 是 | 1 个字符串子节点，类 `dsl-log-msg dsl-log-clip` |
| 洪水行（第 1 轮那条形状） | 997 | **997** | 是 | `dsl-log-msg dsl-log-clip` |
| 400 字符串 | 400 | **400** | 是 | 同上 |
| hex 视图（长行） | 4973 | **4973**（`formatHexBytes` 回退分支，本 harness 无 `TextEncoder`） | 是 | 类 `dsl-log-msg`，**不裁剪** |

- 代码核对：`client-src/ui/log-view.js:481` `displayText = rawText`（不再 slice）；`:480` 只在 `(truncated || 长度 > 320) && hexView !== true` 时加类；`:505-508` 不再追加「 … 」文本节点；`client-src/lib/panel-css.js:987-992` 是裁剪规则；`:975-976` 折叠提示行 `user-select:none`；`:944` 日志正文 `user-select:text`。`title` 仍为 `undefined`（长行不靠 tooltip）。
- "CSS 裁剪会不会把内容裁到不可选"：clip 元素上没有任何 `user-select:none` / `display:none` / `visibility:hidden` / `pointer-events:none`，文本仍在 DOM 与布局里，`overflow:hidden` 只做视觉裁切，所以文本可选；`Ctrl+A` 必然拿到全文（含被裁掉的部分）。分栏下裁剪宽度跟着 `1fr` 列走（无固定 px），布局上不会失效。
- 假对象自证已消除：第 1 轮那条 `dragging a selection out of a folded view…` 已删除（新用例文件 7 条里没有任何 `selection` 路由）；`test/client-harness.mjs` 相对 HEAD **零 diff**，`git hash-object` = `a1ddae2debb672097c687b4828f9a239b72f60c7`，就是 HEAD 原来的 blob——这条我逐字节核过。
- 新用例 3 断言的是"绘制节点文本 == 原文（4985/4985）且只有一个文本子节点"，是可失败的：我把数据截断放回去（变异 MB1），只这条红（`painted 320 chars vs original 4985`）。
- 残余（不阻断）：`overflow:hidden + nowrap` 下**纯拖选**能否越过裁剪边拿到隐藏部分取决于浏览器（拖出右边界时通常按文本偏移延伸到行尾），本环境证不了。`Ctrl+A` / 工具栏复制 / Shift+Ctrl+C / Ctrl+S 都是全文。见 §6。

### 2. B2（窗口无条件跟随尾部）——已闭环

四个场景 + `clear()` 实测（走 `renderLogViewport` 的 `onScroll` 真实处理函数，输入真实滚动几何 `scrollHeight 6000 / clientHeight 400`）：

| 步骤 | 首行 | 上方折叠 | 下方还有 | logFollow / anchor |
| --- | --- | --- | --- | --- |
| 900 行、在底部 | `#700` | 700 | — | true / null |
| 滚到 `scrollTop=3000`（离底 2600 px） | `#700` | 700 | 不渲染 | **false** / 首行 id `1000700` |
| 再来 2 行 | `#700`（不动） | 700 | **2**（"下方还有 2 行 · 跳到底部"） | false |
| 再来 100 行 | `#700`（不动） | 700 | **102** | false |
| 点「跳到底部」 | `#802` | 802 | — | true / null |
| 手滚回底（5600/6000） | — | — | — | true / null |
| `clear()` 后 | 空 | — | — | true / null、`renderAllLines=false`；再喂 300 行只画 200 行 |

- 吸顶：上方折叠行带 `dsl-log-folded-top`（`panel-css.js:985` `position: sticky; top: 0`），跟随态下也在视野里——第 1 轮 S5 的上半部分确实修了。
- 锚定语义正确：`log-view.js:56-70` 在 `logFollow === false && 锚点存在` 时把窗口起点钉在锚点上；缓冲未满时起点不动、新行只进"下方"计数；缓冲满时锚点下标随淘汰前移、窗口内容不变（我在 2000 行缓冲上核过）。
- **锚点被 2000 行环形缓冲淘汰（任务要求判定）**：2000 行缓冲、锚 `1001800`（下标 1800），再喂 1900 行后锚点已不在缓冲 → 窗口回落尾部（首行 `#3700`）、上方 1800、下方不渲染，但 **`logFollow` 仍是 false、`logAnchorId` 仍是被淘汰的旧 id**。后果：绘制其实已经在跟尾部（每次重绘向前走），而 `dataset.dslFollow='false'` 又拦着面板的自动回底——内容恢复"每次重绘上移"，却不再跳到底部，用户看不出自己处于哪种状态。按 907 行/秒算，2000 行 2.2 秒就淘汰一次，所以**洪水期间读历史仍应先暂停**。判定：**可接受但该收拾**（R1），不阻断——锚点行的内容已经不在模型里，任何方案都画不出来，回落是唯一合理落点。

### 3. 性能数字与"8% 还是 77%"的裁定

我本机重跑（同一脚本、同一投递规则、同一台机器）：

| 指标 | 基线 `cb2e371` | 本轮改后（3 次） | 开发自述 |
| --- | --- | --- | --- |
| 每次重绘行数 | 2000 | 201 | 201 |
| 单次重绘平均 | 76.9 ms | **1.405 / 1.338 / 1.398** | 1.371 / 1.480 / 1.487 |
| p95 | 135.4 ms | 2.359 / 2.240 / 2.321 | 2.348 / 2.424 / 2.633 |
| 最坏 | 152.5 ms | 2.779 / 3.096 / 3.458 | 3.472 / 3.539 / 4.517 |
| 主线程占空比 | 66.2 % | 3.59 / 3.38 / 3.66 % | 3.42 / 3.63 / 3.69 % |
| 33 ms 定时器触发 | 70 | 108 / 108 / 108 | 108 / 108 / 108 |
| 正常速率 150×80 平均 | 1.933 ms（上一轮同项 2.90，机器负载不同） | 0.939 / 1.035 / 1.233 | 0.955 / 1.035 / 1.267 |
| 展开 2000 行单次 | —（改前本来全画：76.9） | 8.492 / 8.542 / 8.664 | 8.62 / 9.13 / 9.25 |
| 洪水 + 展开单次 | — | 6.449 / 6.869 | 6.744 / 7.158 |
| 洪水 + 展开占空比 | — | **7.72 / 8.39 %** | 8.14 / 8.51 % |

**占空比裁定：开发对，我上一轮错了。** 算式：占空比 = 每秒重绘次数 × 单次重绘 ÷ 1000 ms。洪水 + 展开实测 8.34 次/秒 × 6.87 ms ÷ 1000 = **57.3 ms/s = 5.7 %**（渲染部分），加上模型每帧约 1.1 ms 与落在帧内的延迟重绘，bench 直接量到 **7.7–8.4 %**。我上一轮写的"8 次/秒 × 9.6 ms ≈ 77 %"把 76.8 ms/s 当成了 76.8 %，**差 10 倍**；开发说的"8 次/秒 × 7 ms ≈ 56 ms/s ≈ 5.6 %"才是对的。结论：**展开态不会把主线程占满（约 8 %）**，但单次 6.5–9.2 ms 会吃掉一帧的 40–58 %，洪水期间长时间展开会持续掉帧（不是卡死）。

另外两个与性能有关的新发现（都不阻断）：
- **200 行窗口不再单独界定成本**：选择甲把整行放进 DOM 后，绘制成本随字符数走。实测 200 行 × 1000 字符 1.64 ms、200 行 × 4096 字符 1.92 ms、**200 行 × 65536 字符（Host `line-assembler.js` 的单行上限 64 KiB）= 13.1 M 字符 → 17.6 ms**（超过一帧）。文本现场不受影响；无换行的二进制流理论上能产出一屏 64 KB 片段。属选择甲的代价（R5）。
- 三条路径都没有退化：正常速率比基线快约 2 倍（1.93 → 0.94–1.23 ms），洪水比基线快约 55 倍，满缓冲 2000 行从 76.9 ms 降到 1.4 ms（窗口 201 行）。

### 4. 回归

- `npm test`（`--test-isolation=none`）：**759 条 / 通过 756 / 失败 3**；基线 `cb2e371` 752 / 失败 3，**失败项同名同项**（architecture L0、locale metadata、docs/DETAIL.md 三条既有失败）。752 + 7 条新用例 = 759 ✔，`skipped 0`。
- `node scripts/build-client.mjs` → `client.js generated regions already up to date`；`client.js` sha256 复核前后一致（`54ADB0C4…E2BE52`）。
- `host/` 零改动（`git diff HEAD -- host/` 为空）；无 RPC/WS 帧字段变化（`logFollow`/`logAnchorId`/`renderAllLines` 都是客户端 record 状态，不进任何请求体）。
- 既有用例语义变更只有一条：`test/client.test.mjs` 的 `oversized log lines render only a bounded prefix` → `… stays whole in the DOM`，断言从"渲染文本 < 10000"改成"DOM 全量 == 原文 + 有 clip 类 + 复制全文"，**更严**，与 B1 的新契约一致，不是放宽。

### 5. 采纳 / 不采纳的理由是否成立

- **S7（放宽门槛）**：同轮比值（展开中位 ≥ 窗口中位 2 倍）是好设计——机器无关、专防"窗口被拿掉"，实测比值 3.4–7 倍，余量够。但绝对门槛从"平均 ≤ 4 ms"放宽到"平均 ≤ 8 ms"后，窗口路径实测 1.4 ms，等于**容忍 5.7 倍变慢**（原来 2.8 倍）。开发给的漂移证据（1.4 → 4.2 ms）是**单次**耗时，不是平均值；同一份代码的平均值很稳（三次 1.34–1.41）。→ 建议把平均值收回到 ≤ 4 ms（仍留 2.8 倍余量），`p90 ≤ 16 ms` 保留。否则"每行重新 `getSettings()` / 重新逐字符扫 ANSI"这类统一变慢会通过（计数用例与比值用例都抓不到）。**不阻断**——bench 与计数/比值用例仍守着大头。
- **S8（不采纳）**：成立。`hiddenAbove = start`，即"第一个被画出来的行在 `visibleLines` 里的下标"，正好是"点展开后会在上方多出来的行数"；开过滤时也确实就是筛选后的行，文案没有声称是缓冲总行数。核对无歧义。
- **S6（部分采纳）**：理由成立（`private: true` 不发布；任务书与两轮评审都指向 `scripts/`），`npm run bench:log-render -- 0 0 80 150` 我实跑通了（150 行、平均 1.02 ms）。
- **S1–S5、S9**：逐项核过——`clear()` 三态复位（实测）、展开成本数字更正（我复现 8.5–8.7 ms，与记录一致）、hex 不再裁剪（实测类名无 clip）、注释数字改成 70–85 / 166–246（与记录一致）、死代码与两个无用 data 属性已删（grep 无）、两个空对象模型都补了 `setRenderAllLines`/`setLogFollow`、吸顶已实现。

### 6. "未覆盖项"里有没有一条能推翻"拖选能拿到全文"

逐条看开发的清单：真实滚动条、锚点淘汰、展开成本、hex `TextEncoder`、多会话/分栏、过滤组合、真机——都**不影响**这个结论。唯一相关的是第 1 条（本环境没有真实浏览器/Electron，`Range → 原生 copy` 由浏览器负责）：

- 它**不能推翻数据层结论**：DOM 全文（实测 4985/4985）、没有任何 CSS 让文本不可选、`Ctrl+A` 必然拿到全文。
- 但它**足以让"纯拖选一定拿到全文"保持未证明**：`overflow:hidden + nowrap` 的裁剪盒里鼠标只能命中可见字形，隐藏部分要靠"拖出右边界"由浏览器按文本偏移延伸，各浏览器行为不完全一致。
- 判定：B1 的阻断点（数据被截断）已闭环；交互层留一条 **1 分钟桌面端手测**——在真实 DSH 里对一条 1000+ 字符的行「拖到行尾」和「Ctrl+A」各复制一次，粘到编辑器比长度。若手测发现拖选只到可见边界，应记为**已知限制**（视觉裁剪的必然结果）而不是数据丢失，因为工具栏复制 / Shift+Ctrl+C / Ctrl+S 都是全文。

### 7. 本轮跟进建议（均不阻断）

- **R1（P1）锚点被淘汰后状态不一致**：锚点丢失时 `lineRenderWindow` 回落尾部，但 `logFollow` 仍是 false、`logAnchorId` 还是旧 id。建议在视图层检测到"锚点不在 `visibleLines`"时 `setLogFollow(true)`（可选给一句"已回到最新"提示）；同时把"洪水下锚点约 2.2 秒被淘汰、之后内容恢复随重绘移动"写进自测记录的未覆盖项（现在只写了"回落尾部无提示"）。
- **R2（P2）S7 平均值门槛收回 4 ms**（理由见 §5）。
- **R3（P3）展开 → 滚动 → 折叠会落到缓冲头部**：展开态所有行都在画，`onScroll` 把 `anchorId` 记成 `visible[0]`；此时折叠，窗口从 `start=0` 开始——实测首行变成 `#0`、下方 700，用户原来看的中段丢了位置。建议展开态不写锚点，或折叠时沿用折叠前的窗口。
- **R4（P3）"下方还有 M 行 · 跳到底部"不吸顶**：锚定在中段时它在 200 行之外，看不到；建议同样 `position: sticky; bottom: 0`。
- **R5（P3）整行入 DOM 的代价写进风险**：200 行 × 64 KiB = 13.1 M 字符时单次重绘 17.6 ms（见 §3）。建议在自测记录里补一句"窗口按行数界定、不按字符数；无换行的二进制流（Host 64 KiB 片段）会让单次重绘超过一帧"。
- **R6（P3，文档）用例增减算术对不上**：自测记录 §0/§8 写"7 条（新增 1 条、重写 3 条、删掉 1 条）"，但第 1 轮 6 条 − 1（假 selection）+ 2（锚定、clear）= 7，实际是**新增 2 条**；§8 自己列的 4、5 两条也写着"本轮新增"。内容不影响，只是数字要改。

### 8. 本轮变异（只补两条敏感度检查）

任务只要求核 B1/B2 闭环，我没有逐条重跑开发声明的 10 条；只补了直接对应两条阻断的两条，确认新用例**真的会红**：

| 变异（改生成区 `client.js`） | 结果 |
| --- | --- |
| MB1 恢复 320 数据截断（`const displayText = rawText;` → `.slice(0, 320)`） | **只红用例 3**：`painted 320 chars vs original 4985` |
| MB2 忽略锚点（`session.logFollow === false` → `=== true`） | **只红用例 4**：`the view did not move`（首行变成尾部行） |

写回方式说明：上一轮我用 PowerShell `Set-Content` 写回临时改动，文件编码被改，出现过 6 条伪红（含无关用例）；本轮改用 Node `readFileSync/writeFileSync`（utf8 字节级替换、命中数必须为 1），每条跑完立刻恢复并核 sha256。所以"只红一条"是可信的。

### 9. 基准哈希（本轮公开发布，便于逐字节对账）

复核开始时记录（HEAD `cb2e371`，工作区状态）；全部临时改动结束后重算，**13/13 完全一致**：

| 文件 | sha256 | git hash-object |
| --- | --- | --- |
| client-src/lib/i18n.js | C00A38F047DEDEB1CF79E90A9B71D2C7136EC532B857A53F7D55D7C982958C56 | 5c52867306b83d45c95261110cc632255f3cc24a |
| client-src/lib/model-helpers.js | 2B7F62B7F840A8B3D0CA597025B04A429B376429B9C9AA91E97F0F66637E4D97 | feace911365c1a7305abaf2631afc3f944f25ab0 |
| client-src/lib/no-model.js | 549AE98FBD061B85A999DFB773A0B1568C75D682884C8052D9273302D06F10AD | 363e65fa54a55848047d7bcccc9e368c95b1176e |
| client-src/lib/panel-css.js | A5C0EC419D10C9E5384463009D774FD576F4BAE7FC38DC152A6A7C4E81A0B178 | 53a6ed45a746d852cb86bccc3b46fc2c3ab1a354 |
| client-src/model/serial-log-model.js | 7957081D9A809492469856C97E17F9E33B906A703BB4528831D7E8C876436D17 | 27d06c6f6e31a4e684448877c814b64f1e876efc |
| client-src/model/session-view.js | 7C72D98E3AA20E6E45EE66A1402900E30F1A7D72413175A02AB939B6C476B42D | 7afc8ac513ad6232a2c89c07721a4911410b6510 |
| client-src/ui/log-view.js | EA5F7ED8F8DD716BC75B3A26F38513D8E638DAD2CFFDE36E38AABEAB40A495AB | de433f4d52bbbf6dc7fa2152c028fd8c732a0afc |
| client.js | 54ADB0C47C484B050C20BCAAD75BB68647D22504E62467175E5CAD8EC7E2BE52 | ddb38fba0cb0097a6d9d19fd48f18b7304e5d12b |
| package.json | 3339A6705A53601D90CA4A6DD6CBFB8AF09A0126C5233743C3378863CDD135ED | ba831d5d485f3b423e687e20dfc99d95f3236e04 |
| test/client.test.mjs | 2751C667FA77678FE7C1315DA34A27D40483F0B466BDBB9C799F8A48D46F71FD | 1323f6fcdd88f5fa34fb34ea734dc2364bcf1518 |
| test/client-harness.mjs | E47DE7E8B69A75ED919C70FFBAF9BDB6CD2F112A3B002F52B1F27E8C7F5F2A52 | a1ddae2debb672097c687b4828f9a239b72f60c7 |
| scripts/bench-log-render.mjs | 5B7D79089E23484AA438F0DE89B495C94B98AC2D2B307DEE4CCFF58A89AB3949 | b52113a639ec551e216ae94c7b04488f67d13152 |
| test/log-render-budget.test.mjs | B36608098EFC524771D3EE992CFFE4F7DC49D9108606E8392CEAB7E1781FEB3E | 11a3aa302aa7e60378c83897e0c3ee542412ec11 |

（`client.js` 是本轮唯一被临时改过的文件——MB1/MB2 各一次，恢复后与上表逐字节相同。）

### 10. 本轮仍未覆盖

真实浏览器/桌面端（Range→copy、sticky 吸顶观感、真实滚动条与 `scrollTop` 回弹）、真实串口设备、分栏、过滤组合、hex 的真实字节串（harness 无 `TextEncoder`）。这些都不影响本轮的"通过"，但 §6 的桌面端手测建议在合入前跑一次。
