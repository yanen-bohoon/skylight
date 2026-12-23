# 评审报告 · 日志渲染改视口（成本与缓冲无关）

- 评审人：苟德拜（代码评审员）
- 被评审工作区：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/virtual-viewport`
- 基线：`main` 的 `025b8b5`（`git rev-parse HEAD` = `025b8b517d430cc4d41be9578abf42ba3f155da3`）
- 改动：12 个文件未提交（`git status --porcelain` 11 个 `M` + 1 个 `??` `client-src/lib/log-viewport.js`），与交接单一致
- 环境：Windows / Node v24.15.0 / `npm test` = `node --test --test-isolation=none "test/*.test.mjs"`
- 评审方式：只读复核（未改产品代码）。所有临时改动（临时抬高缓冲上限、9 组变异）均已还原，逐次校验 `client.js` 回到基准哈希

## 结论

**退回（需改）**：4 条阻断，9 条应补。

视口本身是成立的：同一可视高度下 200 行与 2 万行都只画 **40 行**，渲染层单次重绘 0.51 ms vs 0.56 ms（1.1 倍，与缓冲无关）；垫块 + 行高 + 提示的几何恒等式（`padTop + 行数 + padBottom = lineCount × 27`）在所有用例里都对得上；`clear`、跳到底部、吸顶计数、过滤/搜索/暂停、增量 key 的行为都成立。

但「成本与缓冲无关」这句**只能算一半**：视口解决的是「画多少」，每帧的 `visibleLines` 重建 + 环形缓冲整段拷贝仍是 **O(缓冲)**，真链路（临时把 `MAX_LOG_LINES` 抬到 20000）实测每帧合计 **6.69 ms（p95 10.72 ms）**，已超一帧预算。另外找到两个必须修的行为缺陷：**关掉「自动滚动」开关后日志区会整屏变白**，以及**拖选 / Ctrl+A 只能复制到已渲染的 33–40 行**。

---

## 0. 基准哈希（评审时工作副本，可作为「未被我改动」的对照）

| 文件 | sha256（前 16） |
| --- | --- |
| `client.js` | `6D3FF38AD04CF68A`（全量 `6D3FF38A…4F1FD`） |
| `client-src/lib/log-viewport.js` | `E6C7BB0B05812D0D` |
| `client-src/ui/log-view.js` | `E7DFDA6B76BF28FD` |
| `client-src/model/serial-log-model.js` | `8F9B3D82A691828B` |
| `client-src/ui/panel.js` | `6AB4F1E334F7FE15` |
| `client-src/lib/panel-css.js` | `519E483CD4213A88` |
| `client-src/model/session-view.js` | `15265B08AE7D7010` |
| `client-src/lib/model-constants.js` | `E757AD2B36EEADF6FFEB76CCDE36C7B70CF3A298C4165FDF52C152C5D0D07812`（未在改动清单里，仅被我临时改过并已还原） |
| `test/log-render-budget.test.mjs` | `7C9ED07770F03EF0` |
| `scripts/bench-log-render.mjs` | `89C305DA615B4AD4` |
| `scripts/build-client.mjs` | `C84C2ADE0F5C6A70` |
| `client-src/lib/i18n.js` | `7751B8B3131B522D` |
| `client-src/lib/no-model.js` | `EA0C8F53BD525125` |

复核后 `git status --porcelain` 与评审开始时逐行一致；`node scripts/build-client.mjs` 报 `already up to date`（`client.js` 与 `client-src` 一致）。

**交付物缺失**：交接单列的自测记录 `deliverables/U-log-virtual-viewport-自测记录.md` 在本工作区**不存在**（`deliverables/` 目录本身没有；同级的 `main-flood-hardening` / `fix-dshpane-sidebar-collapse` 都有各自的 deliverables）。因此自述里的数字我只能逐条独立复现，无法与记录对照；自述的「5 条变异」也无从重放（见 §4）。

---

## 1. 阻断项（4）

### B1 「自动滚动」开关一关，日志区整屏变白（severity: 高）

- 位置：`client-src/ui/panel.js:464`（`if (!session.autoScroll || session.paused) continue;`）+ `client-src/ui/log-view.js:517`（`following: session.logFollow !== false`）
- 机因：渲染层用 **模型里的 `logFollow`** 决定「画尾部」，DOM 的 `scrollTop` 只由面板 effect 在 `autoScroll && !paused` 时才同步。关掉自动滚动后 `logFollow` 仍是 `true`（`setAutoScroll` 不动它，`serial-log-model.js:3645-3653`），于是：画的是尾部行 + 上方垫块，而 `scrollTop` 冻在原处 → 视口落到没有节点的垫块区。
- 实测（`autoscroll-off.mjs`，300 行、人在底部、关开关后每帧 5 行）：

  | 新到行数 | 视口空白行 / 18 |
  | --- | --- |
  | 5 | 0 |
  | 10 | 2 |
  | 15 | 7 |
  | 20 | 12 |
  | **25** | **17** |
  | 50 | 18 |

  即关掉开关后 25 行内整屏空白（数据还在，`lineCount` 正常增长）。另一个稳态用例（`probe.mjs` 的 `autoscrollOff`）是 `missingRowsInViewport: 17 / 17`。
- 为什么现有测试没抓到：`log-render-budget.test.mjs` 没有一条用例动 `autoScroll`；harness 只调组件函数，不跑 effect，所以「画尾 + 不同步滚动」这个组合不可能被现测覆盖。
- 建议：渲染的定位只看**真实滚动位置**，`autoScroll` 只决定「新行要不要把视图拽到底」；或让几何同步条件与渲染条件用同一个判据（`dataset.dslFollow`），别让模型与 DOM 各拿一份真相。

### B2 拖选 / Ctrl+A 只能拿到已渲染的 33–40 行（severity: 高，虚拟化经典坑）

- 位置：`client-src/ui/log-view.js:549-558`（日志容器只挂了 `onMouseUp` / `onContextMenu`，**没有 `onCopy`**；`handleMouseUp` 写剪贴板用的是 `selection.toString()`，即 DOM 文本）；`onMouseUp` 在 `520-531`。
- 结论：**没有**自定义 copy 处理、也**没有**从模型取全文的兜底。全仓 `grep "'copy'|addEventListener\('copy|onCopy"` 在 `client.js` 里只命中一处菜单文案（`client.js:738 copy: 'Copy'`）。因此拖选、Ctrl+A 走的是浏览器默认路径，只能选到 DOM 里那 33–40 个 `dsl-log-row`。
- 实测（`probe.mjs` 的 `selection`，1000 行缓冲、滚到中段）：

  ```
  bufferLines: 1000
  domRows: 33
  domSelectableLines: 33      ← 拖选能拿到的行数
  modelCopyLines: 1000        ← 模型能给出的行数
  selectableFraction: 0.033   ← 3.3%
  domHasCopyHandler: false
  ```

  即「选 1000 行、其中 960 行未渲染」时，剪贴板只有 **33 行（3.3%）**，且**静默**——复制不会报错，用户以为拿全了。
- 测试的证据边界：`test/log-render-budget.test.mjs:362` 的用例叫「拖选、Ctrl+A … 都拿到完整原文」，但它断言的是 **单行节点文本 == 全文** + `copyText` / `toolbar` / `exportText` 这三条**模型路径**。也就是说它只证明了「可见范围内那一行是完整的」，没有证明「跨视口的选择是完整的」——用例名比断言宽。
- 已有的完整路径（不是 bug，但要说清）：工具条「复制日志」（`copyText`→`visibleLines` 全文）、Shift+C（`panel.js:389-394`）、Ctrl+S 导出、逐行点击选中后 `selectedText`（`serial-log-model.js:3914-3930`）。所以「拿到全文」只对**模型路径**成立，对**鼠标拖选**不成立。
- 建议：容器上加 `onCopy`，当选择区间跨出已渲染行时，用 `data-dsl-line` 取选择两端行 id，从模型拼区间全文写回剪贴板；退一步至少在选择越界时给提示。

### B3 「成本与缓冲无关」只成立一半：真实 2 万行每帧 6.7 ms（severity: 高，结论口径）

- 做法：只临时把 `client-src/lib/model-constants.js:55` 的 `MAX_LOG_LINES` 由 2000 改 20000 并重建 `client.js`（其余一行未动），跑真实链路：`boot()` → `serialLog/stream` 真帧 → 真模型 → 真 `renderPanel`。还原后 `client.js` 哈希回到 `6D3FF38A…`，`model-constants.js` 回到 `E757AD2B…`。
- 每帧（30 行/帧）实测：

  | 缓冲 | 帧内模型部分（含 `visibleLines` 重建） | 渲染层 | 合计 median | 合计 p95 |
  | --- | --- | --- | --- | --- |
  | 2 000 | 0.79 ms | 0.51 ms | **1.40 ms** | 3.33 ms |
  | 20 000 | 6.12 ms | 0.56 ms | **6.69 ms** | **10.72 ms** |

- 拆开看（`split.mjs`，只发布不追加 vs 整帧），发布一次（`buildSessionView` → `visibleLines` + `existingIds` + 选中过滤）随缓冲**严格线性**：

  | 缓冲行数 | 2 000 | 5 000 | 10 000 | 20 000 |
  | --- | --- | --- | --- | --- |
  | 仅发布 median | 0.506 ms | 1.353 ms | 2.67 ms | 5.328 ms |
  | 整帧（+ normalize/append/trim） | 0.889 ms | 1.685 ms | 2.94 ms | 5.902 ms |

  约 0.27 µs/行，完美线性；渲染层始终 ≈0.55 ms。
- 还有一条更贴近手感的：**每次滚动事件都会 `setLogViewport` → 整份 `#publish` → 重算整张 `visibleLines`**（`serial-log-model.js:3736`）。实测每次滚动事件（含一次面板重渲染）：缓冲 900 行 **0.72 ms**、2 000 行 **1.03 ms**（p95 2.18 ms）；按上面的线性关系，2 万行时每次滚动 ≈5.9 ms。
- 口径建议：本卡可宣称「**绘制**与缓冲无关」，不能宣称「**成本/帧**与缓冲无关」。要么在交付说明里改成前者并给出上面这组实测，要么把 `visibleLines` 做成增量（无过滤时直接返回 `record.lines`，`session-view.js:11-22`）；`setLogViewport` 改用现成的 `#publishLight`（`serial-log-model.js:4561`）避免整份重建。环形缓冲本身（append 整段拷贝、`capLines` slice）属于另一张卡，但要在本卡说清楚它是 O(缓冲) 的。

### B4 自测记录缺失，交接单里的「5 条变异各自红」无法重放

- `deliverables/U-log-virtual-viewport-自测记录.md` 不存在（见 §0）。`npm test` 数字、`build-client` 一致性、视口行数我可以独立复现（见 §5），但：
  - 自述里「旧展开全部 2 万行 46 ms」「旧 200 行窗口画 201 行」这类基线对照**无法复核**（旧 `render-all` 路径已随功能一起删除，`scripts/bench-log-render.mjs` 也不再支持该模式）；
  - 5 条变异是用哪 5 条、断言落在哪，没有任何记录。
- 要求：补齐自测记录（含 5 条变异的前后对照），或把变异表并进本报告 §4 的口径。另外自述说「旧 200 行窗口画 201 行」——基线的 `lineRenderWindow` 是 `slice(start, start+200)`，上限就是 200；201 这个数对不上，请订正。

---

## 2. 应补项（不阻断，但建议合入前一并处理）

### N1 裁行补偿写在 `useEffect` 里，会先画一帧错位（severity: 中高）

- 位置：`client-src/ui/panel.js:480-490`（`useEffectSafe` = `React.useEffect`，`client-src/lib/ui-runtime.js:31`，**paint 之后**才跑）。
- 机因：缓冲裁掉 k 行时，模型先把 `logScrollTop` 减 `k×27`（`serial-log-model.js:3751`），渲染立刻按新值画；但 DOM 的 `scrollTop` 要等 effect 才写回。这一帧里「画的行」比「看得见的区域」整体高 k 行，k > overscan(8) 时视口下方的行全不在 DOM。
- 实测（`probe.mjs` 的 `scroll`，人在中段、洪水 30 行/帧）：500 帧里 **pre-effect 有 34 帧视口缺行，最坏一次缺满 17 行（整个视口）**；写回之后 **0 帧缺行**。也就是说「补偿本身是对的」，错的是它晚一帧。
- 建议：改 `useLayoutEffect`（在 paint 前写 `scrollTop`），或把补偿合并进同一次 commit 的 `scrollTop` 写入。

### N2 快照帧不补 scrollTop（severity: 中）

- `client-src/model/serial-log-model.js:1221`（`frame.type === 'snapshot'`）整条替换 `record.lines`，**没有**调 `#noteTrimmedFront`，也没复位/夹紧 `logScrollTop`。重连 / 重放后读者若在上滚状态，`logScrollTop` 会大于新缓冲高度，绘制窗口被夹到尾部，DOM 的 `scrollTop` 被浏览器夹回底部——读者被静默弹到底部。建议在该分支按 `clear()` 的做法复位或夹紧。

### N3 视口高度只在滚动事件里更新，没有 `ResizeObserver`（severity: 中）

- `client-src/ui/log-view.js:562-563` 只从 `onScroll` 拿 `clientHeight`。拖分栏、拖窗口、收起侧栏都不产生滚动事件 → `logViewportHeight` 停在旧值：变高时底部一截没有节点（空白），变矮时多画几行。全仓 `ResizeObserver` 只用在 xterm（`ui/terminal-view.js:300`），日志容器上没有。建议给日志容器挂一个 RO（或复用面板级的），只读 `clientHeight` 后调 `setLogViewport`。首帧 `LOG_FALLBACK_VIEWPORT_ROWS = 32`（`lib/log-viewport.js:31`）同理：面板高过 32 行时，首帧底部会先露一帧空白，直到第一次滚动。

### N4 27px 与 CSS 没有任何守门（severity: 中）

- 变异 **M4（`LOG_ROW_HEIGHT` 27→26）全绿**：测试两边都引用同一个常量，自洽，测不出「JS 常量 ≠ CSS 变量」。而 CSS 只在一个地方钉死（`panel-css.js:966-971`），模型却拿这个常量做像素算术（`serial-log-model.js:9` 引入、`3751` 乘）。
- 什么情况下会错行：① 任何把 `.dsl-log-virtual > .dsl-log-row` 的 `height`/`min-height` 改大的规则（主题覆盖、用户样式、将来加媒体查询）——`min-height` 会直接压过 `height`；② 行内容突破 27px（当前 12px×1.65=19.8 + 6 padding + 1 border = 26.8，只剩 0.2px 余量；换字体导致行盒变高会被裁，几何仍对，但字被切）。
- 什么情况下**不会**错：浏览器缩放（Ctrl+±）、DPR 变化、系统缩放——CSS px 与 `scrollTop` 同比例，27 与滚动位置始终同单位；长行裁剪也不改行高（`overflow: hidden`）。
- 建议：加一条「CSS 里的 `--dsl-log-row-h` 必须等于 `LOG_ROW_HEIGHT`」的源码断言（M4 就能变红），并在滚动处理里用一次 `getBoundingClientRect().height` 兜底，偏差 > 0.5px 就重算并报错。

### N5 浮动药丸确实挡住第一/最后一行（severity: 中）

- `panel-css.js:976-1013`：容器 `height: 0`（不占版面，几何恒等式因此成立，实测 `rows×27 + spacers + 4` 精确等于 `lineCount×27+4`，✓），但药丸 `position: absolute`（`top: 3px` / `bottom: 3px`），高约 20px，压在 27px 的行上，且 `pointer-events: auto` → 挡住该行文字并吞掉该行的点击（点击行 = 选中该行）。
- 跟随尾部时视口顶部那行**几乎总被挡**（`hiddenAbove > 0` 从 32 行起恒成立）；不跟随时底部药丸挡住视口最后一行。任务问的「40 行视口里会不会挡住最后一行」：**会**，在它出现的时候。
- 另外底部提示是 `height: 0` 的 `<button>`，`focus-visible` 只管 0 高容器（`outline-offset: -2px`），键盘聚焦时**看不见焦点环**；顶部提示是 `aria-hidden` 的 div，读屏用户拿不到「上方还有 N 行」（旧的折叠行是可见可读的按钮）。
- 建议：把药丸高度记进几何（`padTop + chipH` 且 `scrollHeight` 同步加），或改成悬停/短暂显示；底部按钮给一个非零高度的可聚焦容器。

### N6 hex 视图压成一行后只剩 2.6% 的字节可读（severity: 中，取舍方向对、补丁缺）

- `client-src/ui/log-view.js:457`（`session.hexView === true` 也进 clip）+ `formatHexBytes`（`414-424`，最多 2048 字节、每字节 3 字符）。
- 实测：993 字节的行 → DOM 里 2978 个 hex 字符，但一行只能显示约 80 个字符 → **约 26 字节（2.6%）**可读；改前是整行折行，全部可读。原先「hex 用来读原始字节，不裁剪」是上一张卡（S2）明确写下的决定，现在被推翻了。
- 判断：一行固定高度下**必须**不折行（否则滚动几何崩），所以方向是**必要的取舍**，但把可读字节砍到 2.6% 属于**顺手改坏了体验**。建议补一个出口：行内横向滚动（`overflow-x: auto` 或点击行临时展开）、或「复制本行 hex」动作。删掉 `test:362` 里旧的 hex 不裁剪断言（现在改成了 hex 也 clip）也要在记录里写明。

### N7 窄屏短行静默截断（severity: 中）

- `client-src/ui/log-view.js:457` 只有 `>320 字符` 或 `truncated` 才加 `dsl-log-clip`（带省略号）；**≤320 字符但超出列宽的行走默认折行 + 行高裁切**（`panel-css.js:967-971` 的 `height/overflow: hidden`），结果是**没有省略号、没有 title、看不到后半句**，而且与长行的表现不一致。
- 判断：不折行是固定行高的必要取舍（折行必然破坏 `scrollTop ÷ 行高`），但「截断不可见」不是必要的。建议：虚拟容器下所有行都 `nowrap + text-overflow: ellipsis`，并给行加 `title`（全文），至少让用户知道被截了。

### N8 两个只写不读的状态字段（severity: 低，但会误导后人）

- `logAnchorId`：`serial-log-model.js:3716-3735` 写入、`session-view.js:115` 暴露，但**产品代码里没有任何读取方**（`grep logAnchorId` 只命中模型自身、视图、测试）。真正的锚定是 `scrollTop` 算术，`3739-3746` 的注释却写「旧实现靠锚点行，视口必须补这一刀」，读起来像有锚点机制，实际没有。
- `logTrimmedLines`：`3749` 累加，**全仓无人读**，`session-view.js` 也没暴露。
- 建议：删掉 `logTrimmedLines`；`logAnchorId` 要么删掉（测试里的 `anchored.logAnchorId` 断言一起删），要么真用它做「裁行后按锚点行重算 `scrollTop`」——那样比现在的 k×27 增量更抗边界（例如快照帧整条替换）。

### N9 裁行补偿 / 写回这条最危险的路径几乎没有测试守门（severity: 中）

- 变异 **M7（去掉 `logScrollTop` 补偿）** 只让「2 千行…搜索、过滤、暂停」一条用例变红，而且红的原因是**行数**对不上，不是「锚定漂移」；真正叫「上滚锚定」的用例（`test:283`）喂 900 行、上限 2000，**永远触发不到裁行**。
- 变异 **M9（去掉面板里的 `element.scrollTop = session.logScrollTop`）全绿**：harness 不跑 effect，写回路径完全没被覆盖。
- 建议：补一条「缓冲满 + 上滚 + 洪水」的用例，断言「视口顶部那一行的文本连续 N 帧不变」和「`scrollTop` 每步都是 27 的整数倍」；写回逻辑抽成可测的纯函数。

---

## 3. 任务 8 个必核点，逐条回答

**1）成本是否真与缓冲无关（重点）** → **一半**。绘制与缓冲无关（200 行 / 2 万行都 40 行，0.51 vs 0.56 ms）；但每帧仍有两次 O(缓冲)：`visibleLines` 全表重建（`session-view.js:11-22`）+ 环形缓冲整段拷贝（`serial-log-model.js:1243-1244`）。真实 2 万行合计 **6.69 ms/帧（p95 10.72 ms）**，线性增长（§B3 表）；滚动事件同样每次整份 `#publish`，2 万行下每次 ≈5.9 ms。**本卡结论只能算一半，必须改写口径。**

**2）选择与复制（重点）** → **没有兜底，拖选/Ctrl+A 只能拿到已渲染行**。实测 1000 行里只能选出 33 行（3.3%）、静默；无 `onCopy`、无模型回填。完整复制只存在于工具条 / Shift+C / Ctrl+S / 点击选中这几条模型路径。**这是虚拟化最经典的坑，属阻断项 B2。**

**3）滚动与锚定的稳定性** → 补偿算术**精确**：每帧步进都是 `k×27` 的整数倍（500 帧里只有「夹到 0」那一步不是 27 倍数），视口顶部那一行在内容被裁走之前**文本不变**（`topTextFlips` 全部来自 `scrollTop` 已到 0、缓冲继续吞掉顶部内容之后）；写回之后 0 帧缺行。但有三点要纠正交付说法：① 写回晚一帧，k > 8 时那一帧会缺行（N1，30 行/帧时 30/30 帧都有缺行）；② 「连续 500 帧纹丝不动」在 900 行/s 下**物理上不成立**——2000 行缓冲 2.2 秒就被换光，读者的内容会被删掉，锚定只能维持到内容还在缓冲里为止（这属于另一张卡的缓冲上限）；③ 快照帧路径不补偿（N2）。

**4）固定行高的前提** → 缩放 / DPR / 系统缩放**不会**错行（CSS px 与 scrollTop 同单位）；长行裁剪也不改行高。**会**错行的是：任何把行高改大的规则（`min-height` 优先于 `height`）、主题覆盖、用户样式；**会错区域的是**视口高度：没有 `ResizeObserver`，只有滚动事件会刷新 `logViewportHeight`，拖分栏/拖窗口后底部或下沿会有一段没画（N3）。另：27px 与 CSS 之间**没有任何守门**（M4 全绿，N4）。补：RO 重算 + 「CSS 变量 == JS 常量」断言 + 一次 `getBoundingClientRect` 兜底。

**5）两处行为变化是否可接受** → 方向上都是**固定行高的必要取舍**，实现上各差一个补丁：
- hex 一行裁剪：必要，但把可读字节砍到 2.6%，且推翻了 S2 的明确决定 → 需要横向滚动 / 复制 hex 的出口（N6）。
- 窄屏不折行：必要，但当前是**静默截断**（≤320 字符的行没有省略号也没有 title）→ 至少统一给省略号 + title（N7）。
不可接受的是「不说明就默默失去可读性」；只要补上出口，这两条我认。

**6）浮动药丸** → 零高度 sticky **确实不占版面**（几何恒等式精确成立，hint 贡献 0 高度 ✓，且渲染顺序不会让提示的出现/消失改变内容总高 ✓）。但**会挡住行文字**：药丸约 20px 压在 27px 的行上，跟随时挡视口第一行、不跟随时挡最后一行，`pointer-events: auto` 还吞掉该行点击；底部按钮 0 高度导致焦点环不可见（N5）。

**7）回归** → `npm test` **814 / 811 / 3**，失败三条与基线同名同因：`architecture: the documented L0 list…`（`docs/ARCHITECTURE.md` 不存在）、`locale metadata…`（detail 目标不存在）、`docs/DETAIL.md exists…`——本工作区 `docs/` 只有两张 png（`docs/*` 在 `.gitignore` 里），与本次改动无关；`test/client-src-drift`、`client-src-isolation`、`architecture` 单独跑 21/22（唯一失败同上）。`build-client` 后 `client.js` 与源码一致（`already up to date`，哈希不变）。旧的「200 行窗口」断言**是替换不是删除**（`test:146` 用「画 40 行 + 吸顶计数 + 垫块高度」替换了「画 200 行 + 折叠行」；`test:172` 用 200 vs 20000 的比值替换了 window vs expanded），方向合理；但**丢掉了一条真实链路的守门**：旧用例在同一次运行里比「窗口 vs 展开」，证明「是窗口在限成本」；新成本用例只测**合成会话喂渲染函数**。建议等缓冲上限抬上去后补一条真实链路用例。

**8）变异** → 见 §4：9 组里 **7 组变红，2 组存活（M4、M9）**；任务点名的 3 组：① 画全部行 → **红**（8 条用例）；② 去掉裁行补偿 → **只红一条（且是行数，不是锚定）**，锚定用例本身没红；③ 复制走 DOM 文本 → **红**（长行/复制用例）。

---

## 4. 变异结果（我这一轮的 9 组）

做法：改一处源码 → `node scripts/build-client.mjs` → `node --test --test-isolation=none --test-reporter=spec test/log-render-budget.test.mjs` → 还原源码 → 重建 → 校验 `client.js` 回到 `6D3FF38A…`。9 组全部还原成功（每组都打印 `restoredClient: 6D3FF38AD04CF68A`）。

| # | 变异 | 期望 | 结果 | 变红的用例 |
| --- | --- | --- | --- | --- |
| M1 | `LOG_OVERSCAN_ROWS = 0` | 滚动不再多画 | **红** | 2 万行滚动对位 / 2 万行连续滚动 180 帧 |
| M2 | 视口永远不走跟随尾部 | 尾部窗口画错 | **红** | 5 条（尾部一屏、成本比、锚定、增量追加、2 千行搜索过滤暂停） |
| M3 | `padTop = 0` | 垫块对不上整条缓冲 | **红** | 视口只画尾部一屏 + overscan |
| M4 | `LOG_ROW_HEIGHT = 26` | 行高与 CSS 不一致 | **绿（存活）** | —（测试两侧同源，测不出；N4） |
| M5 | 吸顶计数用 `start`（含 overscan） | 计数多报 | **红** | 视口一屏 / 2 千行搜索过滤暂停 |
| M6 | 视口改成画全部行 | 成本用例红 | **红** | 8 条（含成本比、对位、滚动帧、锚定、增量、clear） |
| M7 | 去掉裁行时 `scrollTop` 补偿 | 锚定用例红 | **红（但只 1 条）** | 2 千行搜索过滤暂停（行数对不上）；**锚定用例没红**（N9） |
| M8 | 复制走当前 DOM 文本（按 `CLIP_LINE_CHARS` 截断） | 复制完整性红 | **红** | 长行在 DOM 里仍是全文 |
| M9 | 去掉面板里的 `scrollTop` 写回 | 应有用例红 | **绿（存活）** | —（harness 不跑 effect；N9） |

自述的 5 条变异**无法重放**（记录缺失，B4），所以上表是我自己设计的 9 组，覆盖了视口算术、跟随、垫块、行高、提示计数、全量绘制、裁行补偿、DOM 截断复制、DOM 写回九个面。

---

## 5. 通过项（复核确认成立）

1. **视口行数有界**：200 行 / 900 行 / 2000 行 / 20000 行都只画 **40 行**（跟随）或 `ceil(视口高/27) + 2×8`（上滚），与缓冲无关（`probe.mjs`，`cost` / `scroll` 两段）。
2. **几何恒等式**：`padTop + 画出的行数×27 + padBottom = lineCount×27`，在 900 / 2000 / 20000 行、上滚中段、贴顶贴底都对得上（`contentHeight()` 实测 54004 = 2000×27+4）。
3. **零高度提示不参与布局**：hint 贡献 0，内容总高只由垫块与行组成，提示出现/消失不会让 `scrollTop÷行高` 漂移（`panel-css.js:976-989` 与实测一致）。
4. **增量 key**：`line.id` 做 key、`viewport.start + index` 只做兜底下标，新行到达是「卸载 1 + 挂载 1」，中间节点 key 不变（`test:325` 断言 `after.slice(0,-1) === before.slice(1)`）。
5. **clear 复位**：`logScrollTop=0`、`logFollow=true`、`logAnchorId=null`（`serial-log-model.js:3629-3633`），且丢行账本复位与流基线保留这两条老语义没被牵连。
6. **历史记录浏览器不受影响**：`sheets.js:539` 用的是 `dsl-log dsl-history-log`，没有 `dsl-log-virtual`，`.dsl-history-log .dsl-log-msg { white-space: pre-wrap }`（`panel-css.js:1494`）照旧折行。
7. **旧功能残留清理干净**：`renderAllLines` / `setRenderAllLines` / `setLogFollow` / `logFoldedAll` / `MAX_RENDER_LINES` 在 `client.js`、`client-src`、`test`、`scripts` 里**零残留**（`no-model.js` 的桩同步改成 `setLogViewport`）。
8. **i18n**：`logFoldedEarlier` 改成「… 上方还有 {hidden} 行」（不再是「点击展开」），`logFoldedAll` 中英一起删除，中英键对齐。
9. **构建一致性**：`build-client` 幂等，`client.js` 的 `lib/log-viewport` 区已登记（`scripts/build-client.mjs:38-41`），`client-src-isolation` / `client-src-drift` 通过。
10. **`computeLogViewport` 是纯函数**（不碰 DOM、不读全局），`log-viewport.js` 单独 import 可测，这个拆分是对的。

---

## 6. 复现方式（脚本都在工作区外，未落进仓库）

工作目录：`%TEMP%/vv-review/`（Windows）。要点：

- `probe.mjs`：真实链路每帧成本、DOM 可选中行数 vs 模型行数、裁行/写回 500 帧模拟、autoScroll 关闭、hex 可读量
- `split.mjs seed=N`：把「仅发布」（`visibleLines` 重建）与「整帧」拆开，2k/5k/10k/20k 各跑一次
- `scrollcost.mjs seed=N`：每次滚动事件（`setLogViewport` + 面板重渲染）的成本
- `autoscroll-off.mjs`：关掉自动滚动后的逐帧空白行数
- `mutate.mjs`：9 组变异，自动重建 / 跑测 / 还原 / 校验 `client.js` 哈希
- 临时抬高缓冲上限：只改 `client-src/lib/model-constants.js:55` 的 `MAX_LOG_LINES` 为 20000 并 `node scripts/build-client.mjs`；跑完立即改回并重建，`client.js` 已校验回 `6D3FF38AD04CF68A…`、`model-constants.js` 回 `E757AD2B…`

边界遵守：未改产品代码（临时改动全部还原并给出哈希）、未碰 `host/**`、未对真实设备读写、未关桌面端、未起子代理。

---

# 定点确认（返工后复核）

结论：**闭环**——4 条阻断都在可复核层面解决（B1 复现 0 缺行、B2 选 1000 行复制 == 模型全文、B3 真实 2 万行每帧 1.61ms 且滚动 0.70ms、B4 两处记录都在）；9 条应补全部落地。**附 5 条残留**，其中 **R1（parsed/hex 字符偏移丢字）建议本轮补**，R2（分数行高）改一行即可。

复核前=复核后，基准哈希不变：

| 文件 | sha256（前 16） |
| --- | --- |
| `client.js` | `A2035F8B8FBFFD84`（全量 `A2035F8B…F78A83C8`） |
| `client-src/model/serial-log-model.js` | `591AECC526B7CECF` |
| `client-src/model/session-view.js` | `B98D5A3EF1ABFE8F` |
| `client-src/ui/log-view.js` | `02AE15F56EC386E0` |
| `client-src/ui/panel.js` | `E75B1DFCED96B874` |
| `client-src/lib/panel-css.js` | `BB534FC37FBE7029` |
| `client-src/lib/log-viewport.js` | `5ADB8DB8EBD5723F` |
| `client-src/lib/log-copy.js` | `A9576E59A0228F09` |
| `client-src/lib/ui-runtime.js` | `AD9E3A30BD663C4B` |
| `test/log-render-budget.test.mjs` | `00E4D4CF110A88DD` |
| `scripts/build-client.mjs` | `5D61E9913D17E70A` |
| `client-src/lib/model-constants.js` | `E757AD2B36EEADF6`（未在改动清单里；临时抬到 20000 已还原） |

`node scripts/build-client.mjs` 现在报 `generated regions already up to date`；`git status --porcelain` 与复核开始时逐行一致（12 改 + 2 新增源文件 + `deliverables/`）；`git status -- host` 为空。

## 1. B1 / B2（含 3 种边界选区）

**B1 闭环。** 自己复现（300 行、视口 438px≈18 行、人在底部、关开关后每 5 行一核）：新到 5/10/15/20/25 行 → 视口缺行 **0/18、0/18、0/18、0/18、0/18**，下方提示 4/9/14/19/24；`logFollowing` 派生为 false 且渲染窗口按 `scrollTop` 走。上轮的 17/18 空白不再出现。

**B2 主体闭环。** 1000 行、DOM 里 33 行：Ctrl+A → **37999 字符 / 1000 行，与模型全文逐字相等**（`same: true`）。自构造的三种边界：

| 选区 | 映射结果 | 结论 |
| --- | --- | --- |
| 跨行拖选（渲染行 92 → 97，偏移 4 / 7） | `startIndex 92/4, endIndex 97/7`，6 行 293 字符，首尾切分与 `model.slice` 一致 | 正确 |
| 同行（行 92 第 5→20 字） | 15 字符，**恰好等于 `model.slice(5,20)`** | 正确 |
| 端点落在行外（垫块/容器） | 夹到缓冲两端；两端都在行外且不覆盖容器 → 返回 null 交回浏览器 | 符合「宁可多给」 |

端点落在垫块下方时是**整段余量**（92→199 行、108 行都进剪贴板），比可见的 13 行多——符合自述策略，但要知道这是「多给一大段」。

**残留 R1（建议本轮补）：字符偏移在 parsed / hex 模式下错切，仍会静默丢字。**
默认 `rawMode=false`，ESP 行在 DOM 里被重排：模型 `I (1234) TAG: hello world`（25 字），消息单元格 `(1234) TAG:  hello world`（24 字）——级别字母 `I ` 被移到外面、标签后又补了一个空格。于是 `offsetInRow` 量的 DOM 偏移套到模型文本上会移位：

- 整行选中复制 → `"I (1234) TAG: hello worl"`（**丢末尾 1 字符**，且开头多了 DOM 里没选中的 `I `）；
- `W (99) MyTag: boom` → `"W (99) MyTag: boo"`（同样丢 1 字符）；
- hex 模式：DOM 是字节展开（37 字节 → 74 字符），模型是原文（25 字符）→ 整行复制仍正确（endOffset 超出长度被 slice 夹住），**部分选中切出空串或错子串**；
- 同一行内反向选到时间戳列（`showTimestamps` 打开时）→ `endOffset=0`，`slice(4,0)` 得空串，而 `onCopy` 会 `preventDefault` 并把空串写进剪贴板（`handleMouseUp` 有 `trim()===''` 的保护，`onCopy` 没有）。

修法：偏移按「DOM 可见文本」对齐（把 `(deviceTime)`/`tag:`/`FLASH` 前缀移出 `data-dsl-msg`，或按 `cell.textContent` 与模型文本求子串定位）；同行 `startOffset > endOffset` 时取 min/max；空串不接管。

## 2. B3（真实链路 + 过滤态）

临时把 `MAX_LOG_LINES` 抬到 20000 后跑真模型+真帧+整棵树（已还原）：

| 缓冲 | 每帧（30 行/帧，模型+整树）med / p95 | 滚动（每次 onScroll + 整树）med / p95 |
| --- | --- | --- |
| 2 000 | 0.80 / 2.22 ms | 0.425 / 0.995 ms |
| 20 000 | **1.61 / 3.72 ms**（模型 0.824，渲染 0.716） | **0.704 / 1.875 ms** |

自述的 **0.826 / 2.285** 与 **0.413 / 0.714** 是「只算模型发布」与「只算几何发布」的口径，与我的「整棵树」口径对得上（差的正是渲染 0.7ms）；上轮同一探针的 6.69 / 10.72 与 ≈5.9 已不再出现。**两个数字都可信，只需在记录里写明口径**（面板整树 vs 模型发布）。

「200 vs 20000 合计」这个口径**可比**：同一 `syntheticRecord` 形状、同一 `viewportHeight=600`、同一行内容长度（`L{index} xxxx`，30 字符），两边都画 31 行；只测「可见行投影 + 日志视图渲染」，不含面板其余部分与 append 路径。用作「两半都与缓冲无关」的比值证据成立。

**残留 R3（要写进记录）：过滤打开时仍退化成全表。** 无过滤恒等 ✓（20000 行投影 0.07ms）；但 include/tag/level 任一过滤生效时 `record.lines` 每帧换引用，缓存必失效：

| 缓冲 | 过滤态每帧 | 滚动 |
| --- | --- | --- |
| 2 000 | **3.58 ms** | 0.41 ms |
| 20 000 | **27.53 ms** | 0.40 ms |

即过滤态的**新行帧**仍是 O(缓冲)（20k 下 27.5ms，比上轮的 6.69ms 还差），滚动侧靠缓存保持 0.4ms。基线同样如此，**不是回归**，但「成本与缓冲无关」只对无过滤成立；记录里应把适用范围写清楚（搜索不改变 `visibleLines`，不受影响）。

## 3. 九条应补

| 编号 | 结论 | 依据 |
| --- | --- | --- |
| N1 | ✓ | 贴尾与写回都走 `useLayoutEffectSafe`（`ui-runtime.js:32-35`），写 `scrollTop` 在 paint 前 |
| N2 | ✓ | 快照帧 `Math.min(logScrollTop, lines×行高−视口高)`（`serial-log-model.js:1223-1228`）+ 用例 |
| N3 | ✓ | `observeLogResize` + 面板建一个观察器、pane 变化补 observe；无 `ResizeObserver` 返回 null 不抛（用例覆盖）。无 RO 宿主的「高度过时」仍在，记录已承认 |
| N4 | ✓（有洞，见 R2） | 源码断言 CSS 变量 == `LOG_ROW_HEIGHT` + 滚动时量 `getBoundingClientRect`；偏差 >0.5px 采信实测 |
| N5 | ✓ | 提示条是 `.dsl-log-frame` 的兄弟、滚动容器外 → 结构上压不到行、吞不到点击；下条是 20px 真按钮、有焦点环 |
| N6 | ✓（视觉未证，见 R5） | `.dsl-log-virtual .dsl-log-hex { overflow-x:auto; white-space:pre }`，行高仍 27px |
| N7 | ✓ | `clip = hexView !== true`，视口内所有行 `nowrap + ellipsis`；`CLIP_LINE_CHARS` 全仓无残留；4996 字符整行在 DOM 里是全文（用例断言逐字相等） |
| N8 | ✓ | 两个字段已删，快照里负断言；`logTrimToken` 保留 |
| N9 | ✓（接线未守门，见 R4） | `trimmedScrollTop` + `applyLogScrollWriteBack` 纯函数化；「缓冲满+上滚+洪水」5 帧用例断言每帧 −30×27、仍是 27 整数倍、顶部行文本不动、视口无空白 |

**残留 R2（分数行高，改一行）：** `setLogViewport` 存的是实测值（两位小数），但 `computeLogViewport` 把行高 `Math.floor` 成整数，垫块也按整数算，而 DOM 行按实测值排：

```
rowHeight=27.4, scrollTop=500000 →
  按常量算的首行 18518、padTop 499770；按真实像素 500000/27.4 → 18248
  ⇒ 滚动条位置与看到的行相差 270 行；滚动条总高也差 0.4×N px（2 万行 ≈ 7400px）
```

守门只覆盖「整数覆盖」（用例用 30）。修法：存之前 `Math.round(measured)`，或去掉 `computeLogViewport` 里的 `Math.floor`，两处必须用同一个数。

**残留 R4：** 变异「删掉面板 effect 里对 `applyLogScrollWriteBack` 的调用」**全绿**（harness 不跑 effect）——被覆盖的是「决策+写入」这个纯函数，effect→函数的接线没有守门。

## 4. 变异（12 组）

我上轮 9 组 + 开发表里另外 3 组，**12 组全红**；另有 1 组（M10）仍绿。每组都还原并校验 `client.js` 回到 `A2035F8B…`。

| 变异 | 结果 | 变红用例 |
| --- | --- | --- |
| M1 `LOG_OVERSCAN_ROWS=0`（=开发 M8） | 红 | 占位对位 / 3 秒滚动 |
| M2 跟随分支关掉（`if (false)`，跟随态按 scrollTop 画） | 红 | 6 条 |
| M3 `padTop=0` | 红 | 占位对位 |
| **M4 `LOG_ROW_HEIGHT=27→26`（=开发 M5，上轮绿）** | **红** | 行高两条守门 / RO 视口 / 写回 / 纯函数 |
| M5 提示计数含 overscan | 红 | 3 条 |
| M6 画全部行 | 红 | 15 条 |
| M7 去掉裁行补偿 | 红 | 缓冲满+上滚+洪水 等 3 条 |
| M8 复制走 DOM 文本 | 红 | onCopy 写模型全文 |
| **M9 去掉 `element.scrollTop` 写回（=开发 M6，上轮绿）** | **红** | 裁行写回 |
| M10 面板不再调用写回函数 | **绿（存活）** | —（R4） |
| D1 `logFollowing` 忽略 autoScroll（复现 B1） | 红 | 关自动滚动不许空白 |
| D3 `visibleLines` 去掉恒等快路径 | 红 | 整帧成本 ≤2 倍 |
| D7 提示条放回滚动容器里（复现 N5） | 红 | 提示条在容器外 |

开发表里的 8 组我独立复现了 8/8；上轮判绿的两组现在确实红，是本轮最关键的行为改变证据。

## 5. 回归与遗留

- `npm test` **826 / 823 / 3**：失败 3 条与基线同名同因（`docs/ARCHITECTURE.md`、`docs/DETAIL.md`、locale detail 目标——`docs/*` 在 `.gitignore` 里，本工作区只有两张 png），与本次改动无关。相对基线 814 条 +12，正好等于本卡新增用例数（23 − 11）。
- `build-client` 幂等、`client.js` 与源码一致；`client-src-isolation` / `client-src-drift` 通过。
- 旧「200 行窗口」断言是**替换不是删除**：基线 7 条用例 → 现在 23 条。窗口用例 → 「画 40 行 + `<200` + 提示条/垫块」；折叠用例 → 「1000 行复制 == 模型全文 + clear + 锚定」；「窗口 vs 展开」的同次对照 → 「200 vs 20000」两半成本。唯一小覆盖损失：旧断言「导出 900 行完整」现在只在单行上验（没有折叠后这个风险本身也消失了）。
- `host/**` 未碰（`git status -- host` 空）。
- 自测记录两份都在：工作区 `deliverables/` 与本记录第 6 行写的交付路径 `C:/Users/Administrator/Documents/projects/dsh-io-workbench/deliverables/U-log-virtual-viewport-自测记录.md`（13198 字节，同一时间戳）——B4 闭环。
- 洪水复跑：渲染 avg **0.799ms** / worst 2.128、模型 avg 0.674、占空比 **2.09%**、40 行（自述 0.764 / 2.289 / 2.13%，在噪声内）。

**「没有真实浏览器截图」这个风险的边界：** 它只能推翻「**视觉表现**」类结论（hex 行内横向滚动条在 27px 行里会不会压字——19.8px 行盒 + 约 10px 滚动条已超过 27px；提示条 20px 是否挤压面板；焦点环、RO/sticky 实机行为），**不能**推翻「选区映射 / 复制内容 / 尺寸计算 / 滚动几何」——这些在 harness 里是可执行代码，我用假 DOM 复现了整行、跨行、行外三类选区的真实输出，并且正是这一层抓到了 R1（parsed/hex 偏移）。所以截图缺失**不足以**推翻「拖选/复制/滚动可用」这个结论，但 hex「能横向读到全部字节」这一条目前只有 CSS 推断，**不能算已验证**（R5）；另外 `formatHexBytes` 的 2048 字节上限仍在，超长行即便横向滚动也只显示前 2048 字节（既有行为）。

**建议本轮补（不阻断）**：R1 字符偏移（parsed/hex）、R2 分数行高取整、R3 记录里写明「过滤态仍 O(缓冲)」、R4 给面板接线补一条可测路径（把 effect 里的循环抽成纯函数）、R5 hex 横向滚动的真机截图。
