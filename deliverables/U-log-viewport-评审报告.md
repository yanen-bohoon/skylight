# 评审报告 · U-log-viewport 串口滚动几何收进视口对象（item 40）

- 结论：🟡 **有条件通过**（1 条阻塞项，纯文档事实错误；代码本体未发现缺陷）
- 评审范围：`28012f7`（`log-viewport`，基于 main `a32542c`，12 文件 +947/−322）
  - 新增：`client-src/model/serial-log-viewport.js`、`test/serial-log-viewport-unit.test.mjs`
  - 修改：`client-src/model/serial-log-model.js`、`client-src/model/session-view.js`、
    `client-src/ui/log-view.js`、`client-src/ui/panel.js`、`client-src/lib/no-model.js`、
    `scripts/build-client.mjs`、`client.js`（生成物）、`docs/ARCHITECTURE.md`、
    `test/log-render-budget.test.mjs`、`deliverables/U-log-viewport-自测记录.md`
- 评审方式：只读。逐文件读 diff + 全仓 grep + 独立复跑构建/漂移/单测/全量。
- 实测环境：Windows，Node v24.15.0，`node --test --test-isolation=none "test/*.test.mjs"`。

---

## 一、阻塞项（必须修复才能通过）

| # | 位置 | 问题 | 依据 | 修改建议 |
|---|---|---|---|---|
| **B1** | `docs/ARCHITECTURE.md:23` 与 `docs/ARCHITECTURE.md:93` | 生成区计数写成 **44**，实际是 **43**。自测记录 §六（`deliverables/U-log-viewport-自测记录.md:108`）还写了「原计数落后一个」，这句话与事实不符 | 三处独立测量一致：① `import { CLIENT_REGIONS } from './scripts/build-client.mjs'` → **43**（父提交 `a32542c` 的同一文件为 42）；② 父提交 `client.js` 有 **42** 个 `// @client-src:` 开标记（文档当时写 42，**是对的**），本次产物 `client.js` 有 **43** 个；③ `scripts/build-client.mjs` 的 `Object.freeze({ file: '…' })` 条目由 42 → 43。本次只新增 1 个生成区（`model/serial-log-viewport`），不是 2 个 | 两处 `44 个生成区` 改成 `43 个生成区`；同时把自测记录 §六 的括注改为「本次新增一个，42 → 43」 |

> 说明：B1 只改一行字，不影响产物与测试；但 ARCHITECTURE 自己在「生成区之间也必须 import」一节立了规矩「新增生成区必须同时改 `REGIONS` 和本文的清单」，本卡必查清单第 4 条也明确要求「生成区计数与 REGIONS 一致」。文档说 44、产物是 43，下一个人会照着 44 去核对，所以按阻塞计而不是建议。

---

## 二、非阻塞建议（可选优化，不影响本次通过）

| # | 位置 | 建议 | 理由 |
|---|---|---|---|
| N1 | `client-src/ui/log-view.js:524-526` | 渲染侧还有一份「跟随判据」兜底：`session.logFollowing === undefined ? session.logFollow !== false && session.autoScroll !== false : …`。建议改成 `session.logFollowing === undefined ? followsLogTail({ autoScroll: session.autoScroll, paused: session.paused, follow: session.logFollow }) : session.logFollowing === true` | 这是全仓**最后一处**第二份跟随判据，而且它漏了 `paused`：暂停 + 未上滚时它判「跟随」，`followsLogTail` 判「不跟随」。属于**父提交既有**代码（`a32542c:client-src/ui/log-view.js:591-592`），本卡冻结范围没要求改，所以不阻塞；但既然本卡的卖点是「跟随判据只有一处」，把兜底也收进去才算真收干净 |
| N2 | `client-src/model/serial-log-viewport.js:212-223` | `jumpToTail` 里 `#readScrollState` 被调了两次（第一次为了拿 `scrollHeight`，第二次为了读回 `scrollTop`/`height`）。可先读一次 state、写完再读一次，或用返回值缓存 | 每次点击「跳到底部」多一次强制布局读；量级很小，但两次读之间也不在同一帧语义上 |
| N3 | `client-src/model/serial-log-viewport.js:143-151` | `noteTrimmed` 自己先 `Number.isFinite && > 0 ? Math.floor` 一遍，而 `lib/log-viewport.js:117-119` 的 `trimmedScrollTop` 内部又 floor 一遍 | 同一规则写两遍。保留外层的守卫（为了 `rows === 0` 时**不涨 token**）即可，注释里点明「floors 由 trimmedScrollTop 负责」更省 |
| N4 | `client-src/model/serial-log-viewport.js:20` / `:34` / `:44` | `measureLogRowHeight` / `readLogScrollState` / `writeLogScrollTop` 都 `export`，但全仓只有本模块内部与「注入默认值」用到（单测是注入假实现，不 import 它们） | 多出来的对外面会让人以为它们是对外契约。改成模块内 `function`（或 `export` 但补一句「仅供默认注入」）即可 |
| N5 | `test/log-render-budget.test.mjs:613` 与 `:628` | `assert.equal(element.scrollTop, sessionById(booted).logScrollTop, …)` 是拿「被写方」和「决策方」自己比，属于自指断言。建议改成绝对值：`1000 * LOG_ROW_HEIGHT - 30 * LOG_ROW_HEIGHT` | 现在若「补偿算了但算错」，写回仍会等于模型值、这条照样过；真正的算术强度靠同文件 `:591`（绝对值断言）和单测 `:95` |
| N6 | `deliverables/evidence/item40-red.log` | 红证据是 `ERR_MODULE_NOT_FOUND`（模块还不存在），不是「断言对着错实现失败」 | 对全新模块来说这是可接受的红，但它只证明「文件不在」；补一次变异红（把 `noteTrimmed` 的补偿注释掉，确认单测 `:95` 变红）证据会硬得多。属 item 41 面，这里只记一笔 |
| N7 | `test/log-render-budget.test.mjs:1153-1160` | 源级守门正则放宽到 `[\s\S]{0,400}`，且 `syncLogViewport(` 可以被注释里的一行满足 | 放宽 200→400 是因为 effect 体变长（循环 + 守卫），可以接受；但要挡住「注释掉调用」这类变异，得剥注释后匹配或改成 `assert.doesNotMatch(panelSource, /\/\/[^\n]*syncLogViewport\()/`。属 item 41 面 |
| N8 | `client-src/model/serial-log-viewport.js:19-49` | 「不摸 DOM」严格解读下：模型层 `#createRecord`（`serial-log-model.js:966`）裸 `new SerialLogViewport()`，生产走的就是模块内默认的 DOM 测量/写回 | 与 SSH 侧 `ssh-terminal-viewport.js:383-400` 的既有做法一致（那个模型也内联读 `getBoundingClientRect`），所以**判为合规**；如果想让 L4 更纯，把默认 IO 挪到 `ui/` 注入即可。仅备选 |

---

## 三、检查项核对

| # | 检查项 | 结果 | 证据 |
|---|---|---|---|
| 1 | **几何是否真收一处** | ✅ 通过 | 全仓 grep 复核：写 `scrollTop` 只剩 `serial-log-viewport.js:47`（默认写回，经注入出口调用）；`ui/` 与 `model/` 再无 `element.scrollTop = …`。行高量测只剩 `serial-log-viewport.js:20-31`（`getBoundingClientRect` 在本仓仅另见于 `cards.js` 拖拽、`panel.js` body、`ssh-terminal-viewport.js` 三处无关点）。裁行算术只剩 `lib/log-viewport.js:117-122`，唯一调用方是 `serial-log-viewport.js:147`。token 只在 `serial-log-viewport.js:56/149`。剩余 `scrollTop` 读取都是 DOM 边界上报：`log-view.js:604-620`（onScroll）、`panel.js:479-487`（ResizeObserver）、`sheets.js:915-921`（另一个只读日志查看器，另一容器，本卡无关） |
| 2 | 模型是否只留 getter 转发 | ✅ 通过 | `serial-log-model.js:1009-1013` 五个只读 getter；`:1312` `viewport.clampToBuffer`、`:3749` `viewport.reset()`、`:3896` `viewport.noteTrimmed`、`:3831-3837` `report`、`:3846-3853` `sync`、`:3857-3863` `jumpToTail`，模型只做「取记录 + 转发 + 必要时 publish」。全仓无对 `record.logScrollTop` 等的赋值（getter-only，ESM 下赋值会直接抛） |
| 3 | **输入输出是否够断言 / 有无偷读全局** | ✅ 通过 | 决策方法（`report` / `noteTrimmed` / `clampToBuffer` / `reset` / `following` / `followsLogTail`）只吃入参与私有字段，不读 `window`/`document`/时间；`writeBack`/`pinToTail`/`sync`/`jumpToTail` 收 `element`，写动作一律走注入的 `writeScrollTop`，读动作走注入的 `readScrollState`/`measureRowHeight`。单测 `serial-log-viewport-unit.test.mjs:13-40` 用假 IO 全套替换后 9/9 通过（31ms，无 harness、未建 DOM）即可反证 |
| 4 | 行为等价（五种场景断言强度） | ✅ 通过（1 条建议见 N5） | 追加锚定：`log-render-budget:509-531`（首行文本 + 提示计数在洪水下不漂移）；裁切补偿：`:565-597`（逐帧断言 `previousTop - 30 × LOG_ROW_HEIGHT` 的**绝对值**、行对齐、被读那一行文本不变）+ `:599-633`（写回真假/重试）；暂停不滚：`:1055-1082`（暂停期间画出来的行集合逐项相同）+ 单测 `:76-89`；行高变化：`:713-743`（30px / 27.4px / 27.401 三档 + 画窗口首行号用实测行高算）+ 单测 `:114-136`；token 失效：单测 `:150-176`（同 token 不复写、不跟随才写、元素缺失不消费 token）+ `:178-190`（跳到底部作废待写 token）。`log-render-budget` 的两处改动是「迁移到新接口」而非「放宽断言」：旧的两段纯函数用例换成走模型的集成用例，并在源级守门里**新增**了 `doesNotMatch(panelSource, /element\.scrollTop\s*=/)`；唯一被移出的是「跟随时不写补偿」这一条，已在单测 `:170-175` 覆盖 |
| 5 | 生成物与登记 | ⚠️ 见 B1（其余通过） | `scripts/build-client.mjs:170-173` 恰好 4 行 = 一个 `Object.freeze({ id: 'model/serial-log-viewport', … })`，插在 `model/session-view` 之前（依赖方向正确）；`node scripts/build-client.mjs` 连跑两次都输出 `already up to date`，`git status --short` 空 → 提交里的 `client.js` 与源逐字一致、构建幂等；`node --test --test-isolation=none test/client-src-drift.test.mjs` **7/7**；**唯一问题**：ARCHITECTURE 计数 44 ≠ REGIONS 43 |
| 6 | 测试质量（9 条、五场景、假 IO、红-绿） | ✅ 通过（红证据偏弱，见 N6） | `serial-log-viewport-unit.test.mjs` 9 条：跟随判据、追加锚定、暂停不滚、裁切补偿、行高变化、无效值守卫、token 失效、跳到底部、快照夹回/清空。五个必查场景全覆盖；IO 全套注入（`:22-38`），文件里没有 `document`/`window`/`jsdom`；与 DOM 无关这一条我单独跑过：**9/9，31ms**。红-绿自洽（先 `ERR_MODULE_NOT_FOUND`，实现后 9/9） |
| 7 | 范围 | ✅ 通过 | 12 文件里没有 `panel-css.js` / `cards.js` / `model-constants.js`（渲染预算常量、CSS、卡片投影、加载态均未动）；`model-constants.js` 的 `LOG_ROW_HEIGHT` 没被改，只是 `serial-log-model` 不再 import 它（已确认该文件内无其它用处，不是漏改）。会话视图键集不变（`session-view-shape` 在全量里绿；`log-render-budget:745-752` 仍断言 `logTrimToken` 是自己属性） |
| 8 | 我自己跑 `npm test` | ✅ 通过 | 1005 例 **1005 过 / 0 挂**，93.9s（Windows，Node v24.15.0）。自测记录里 WSL 侧的 3 挂是环境/计时问题，产品目标平台无此现象，与本卡改动无关 |
| 9 | 契约/注释/安全（角色模板项） | ✅ 通过 | 注释全是「为什么」（如 `:136-142` 解释为什么非跟随才补偿、`:206-210` 解释为什么跳到底部必须读回），无逐行废话；无外部输入拼接、无 `innerHTML`、无敏感信息；`Object.defineProperty(record, 'viewport', { value })` 不可枚举，不会混进快照/序列化 |
| 10 | 未破坏 38/39 收口的卡片/会话视图形状 | ✅ 通过 | 未触碰 `cards.js` / `projection` / `snapshot`；`logScrollTop` 等仍是记录的自有可枚举属性（getter），`buildSessionView`（`session-view.js:145-159`）投影不变，只是 `logFollowing` 改用 `followsLogTail` |

---

## 四、三个必答问题

### 1. 几何是不是真只剩一处？

**是（就本卡范围与「写/决策」而言）。**

- 写滚动位置：全仓只剩 `serial-log-viewport.js:44-49` 一个出口（`writeLogScrollTop`），`ui/panel.js`、`ui/log-view.js` 已无任何 `element.scrollTop = …`。
- 决策：滚到哪（`report`/`pinToTail`/`jumpToTail`）、裁完补多少（`noteTrimmed`）、要不要写回（`writeBack` 的 token 记账）、快照后夹哪（`clampToBuffer`）、清空回哪（`reset`）全部在同一个类里，模型只剩 getter + 三个转发方法。
- 量行高：只剩 `serial-log-viewport.js:20-31`，且由 `log-view.js` 从「自己量」改成「把 `element` 交给模型」。
- 残留一处「第二份判据」：`ui/log-view.js:524-526` 的 `logFollowing === undefined` 兜底（**父提交就有**，且漏 `paused`）。它不是几何写回，是渲染分支的兜底；建议按 N1 一并收掉，按「本卡冻结范围」不算阻塞。

### 2. 行为不变量有没有被放宽？

**没有放宽。** 逐条对：

- 追加锚定：跟随时写出 `scrollHeight`（浏览器夹到最大位置），上滚后不动 —— 旧的 `element.scrollTop = element.scrollHeight` 与新的 `pinToTail` 语义一致；旧的两条 layout effect 与新的一条 `sync`（先补偿后贴尾）等价，因为「补偿只在 `logFollow === false`」与「贴尾只在 `following`」互斥，顺序不影响结果。
- 裁切补偿：非跟随时 `scrollTop -= k × 实测行高`、夹 0；跟随时不动位置 —— 与 `a32542c` 的 `#noteTrimmedFront` 逐行等价（仍复用 `trimmedScrollTop`）。
- 暂停不滚：`followsLogTail` = `autoScroll !== false && paused !== true && follow !== false`，与 `session-view.js:154` 原来的三个内联条件字面等价；面板 `sync` 用记录上的 `autoScroll`/`paused` 判定，与旧面板读快照的 `logFollowing` 同口径。
- 行高变化：实测优先、27.4px 不取整、0.01px 死区、`Math.round(measured*100)/100` —— 与旧 `setLogViewport` 的采纳规则逐字一致，只是「谁来调测量函数」从 `log-view` 换成视口对象。
- token 失效：`#trimToken`/`#appliedTrimToken` 取代面板的 `trimTokens` Map；元素未挂载时不消费 token（旧代码在 `element` 缺失时也是先 `continue` 再记账，等价）；跟随时消费但不写（旧代码先 `set` 再判 `logFollow`，等价）。
- 唯一**单向变好**的差异：旧代码元素存在但 `typeof element.scrollTop !== 'number'` 时会先把 token 记成已消费再放弃写入（该次补偿永久丢失）；新代码不消费、下帧重试。真实 DOM 的 `scrollTop` 恒为 number，所以不影响可见行为。

测试面上，`log-render-budget` 的改动是接口迁移 + 加了新的反向守门（`assert.doesNotMatch(panelSource, /element\.scrollTop\s*=/)`），不是调低阈值；旧的 5 条核心不变量断言（绝对值、行对齐、文本不动、提示计数、预算行数）全部保留。

### 3. 视口对象是否可脱离 DOM 单测？

**可以，已实证。** `test/serial-log-viewport-unit.test.mjs` 全套注入假 `measureRowHeight` / `readScrollState` / `writeScrollTop`（`:13-40`），不建 DOM、不 import harness、不设 `globalThis.h`，我单独执行 `node --test --test-isolation=none test/serial-log-viewport-unit.test.mjs` → **9/9，31.3ms**。视口对象的决策方法签名全部是「给定行数/行高/视口高度/是否自动滚动/是否暂停/裁切行数 → 该滚到哪、要不要补偿、token 是否失效」，与卡片要求的形态一致；默认实现里的 DOM 代码只在「不注入」时才会被走到，且与 SSH 侧 `SshTerminalViewport` 的既有形状（注入 + 内联 DOM 兜底）一致。

---

## 五、复评要求

1. **必改一项**：把 `docs/ARCHITECTURE.md:23` 与 `:93` 的 `44 个生成区` 改为 `43 个生成区`；并修正 `deliverables/U-log-viewport-自测记录.md:108` 的「原计数落后一个」表述（应为「新增一个，42 → 43」）。
2. 复评方式：只核文档与计数的 diff（`CLIENT_REGIONS.length === 43` 与文档一致即可），**无需重跑全量**；若顺手改了任何 `client-src/` 代码，则必须重跑 `npm test`（本次基线：1005/1005）+ `node scripts/build-client.mjs` ×2（应仍为 `already up to date`）。
3. N1–N8 全部为非阻塞，可以留到 item 41 或后续小卡片处理；其中 **N1（`log-view.js:524-526` 的判据兜底）** 建议优先，因为它是「跟随判据只有一处」这个卖点上唯一的例外。
4. B1 修完即视作 🟢 通过，不需要再次改动代码。

---

## 六、附：本次实测清单（可复核）

| 命令 | 结果 |
|---|---|
| `npm test`（`node --test --test-isolation=none "test/*.test.mjs"`） | tests 1005 / pass 1005 / fail 0，93854ms |
| `node --test --test-isolation=none test/serial-log-viewport-unit.test.mjs` | 9/9 通过，31ms |
| `node --test --test-isolation=none test/client-src-drift.test.mjs` | 7/7 通过 |
| `node scripts/build-client.mjs` ×2 | 两次均 `client.js generated regions already up to date`，`git status --short` 空 |
| `import { CLIENT_REGIONS }` | 43（父提交 42） |
| `client.js` 中 `// @client-src:` 开标记 | 43（父提交 42） |
