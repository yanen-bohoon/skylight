# 自测记录 · U-log-viewport 串口滚动几何收进视口对象（item 40）

## 一、几何读写盘点（迁移前 → 迁移后）

| # | 职责 | 迁移前（main a32542c） | 迁移后唯一归属 |
|---|---|---|---|
| 1 | 读 `scrollTop` 决定画哪几行 | `ui/log-view.js:596-602` 读会话视图字段 | 渲染入口不变；字段由 `SerialLogViewport` 的 getter 经会话记录转发 |
| 2 | 写 `scrollTop`：做跟随贴尾 | `ui/panel.js:466-473` layout effect 直接 `element.scrollTop = element.scrollHeight` | `SerialLogViewport.pinToTail`（经 `panel → logModel.syncLogViewport`，写回走注入函数） |
| 3 | 写 `scrollTop`：裁行补偿 | `ui/log-view.js:113-144` `applyLogScrollWriteBack` / `syncLogScrollWriteBacks` + `ui/panel.js:477-483` 第二个 layout effect + 面板 `trimTokens` Map | `SerialLogViewport.writeBack`（token 记账也在对象内，面板不再持有 Map） |
| 4 | 写 `scrollTop`：「跳到底部」 | `ui/log-view.js:44-53` 直接写 `element.scrollTop`，再 `setLogViewport` 上报 | `SerialLogViewport.jumpToTail`（经 `logModel.jumpLogToTail`） |
| 5 | 量行高 | `ui/log-view.js:75-86` `measureRowHeight(element)`，作为 `rowHeight` 传进模型 | `SerialLogViewport.report` 收到 `element` 时调注入的 `measureRowHeight`；默认实现由 log-view 原样迁入视口模块 |
| 6 | 判 `trimToken` 是否失效 | `ui/log-view.js:113-120` 比较 token + 面板 `trimTokens` Map | `SerialLogViewport.#trimToken / #appliedTrimToken / writeBack` |
| 7 | 裁行补偿计算（位置往回挪 k 行） | `model/serial-log-model.js:3888-3901` `#noteTrimmedFront` + `lib/log-viewport.js` `trimmedScrollTop` | `SerialLogViewport.noteTrimmed`（仍复用 `trimmedScrollTop` 纯算术） |
| 8 | 快照整条替换后夹回位置 | `model/serial-log-model.js:1312-1317` | `SerialLogViewport.clampToBuffer` |
| 9 | `clear()` 复位位置/跟随 | `model/serial-log-model.js:3749-3751` | `SerialLogViewport.reset` |
| 10 | 「贴不贴尾」判据 | `model/session-view.js:154` 内联三条件 | `followsLogTail`（视口模块唯一实现；session-view 与视口对象共用） |
| 11 | 视口高度上报（ResizeObserver） | `ui/panel.js:494-496` → `setLogViewport` | 调用点不变；`model.setLogViewport` 转发给 `viewport.report` |
| 12 | 滚动几何上报（onScroll） | `ui/log-view.js:671-687` → `setLogViewport({rowHeight: measure...})` | 调用点改为 `setLogViewport({ element, ... })`，测量由视口对象完成 |

会话记录中的 `logScrollTop` / `logViewportHeight` / `logRowHeight` / `logTrimToken` / `logFollow` 现在是**只读 getter**，转发到每条会话的 `viewport` 对象（不可枚举属性），模型里不再有第二份可写状态。

## 二、视口对象的输入 / 输出

文件：`client-src/model/serial-log-viewport.js`

**构造注入（全部可替换，不直接摸全局 DOM）：**

| 注入 | 默认实现 | 用途 |
|---|---|---|
| `measureRowHeight(element)` | `measureLogRowHeight`（从 `ui/log-view.js` 原样迁入） | 量真实行高 |
| `readScrollState(element)` | `readLogScrollState` | 一次读 `scrollTop` / `clientHeight` / `scrollHeight` |
| `writeScrollTop(element, top)` | `writeLogScrollTop` | 唯一写滚动位置的出口 |

**输入（方法参数）：** 行数 `clampToBuffer(lineCount)`、`scrollTop` / 视口高度 / 行高 / `following`（`report`）、是否自动滚动与是否暂停（`sync` / `pinToTail` / `following`）、裁切行数（`noteTrimmed`）、滚动容器元素（`writeBack` / `pinToTail` / `sync` / `jumpToTail`）。

**输出：**

| 方法/属性 | 输出 | 语义 |
|---|---|---|
| `scrollTop` / `viewportHeight` / `rowHeight` / `trimToken` / `follow` | 值 | 当前几何（会话视图据此投影） |
| `following({autoScroll, paused})` | bool | 新行到达时钉不钉住尾部（`followsLogTail`） |
| `report(view)` | bool | 几何是否变化（决定是否 `#publishSessionView`） |
| `noteTrimmed(dropped)` | bool | 是否真的裁了行；位置已按需补偿、token 已递增 |
| `clampToBuffer(lineCount)` | bool | 位置是否被夹 |
| `writeBack(element)` | bool | 是否把补偿写回 DOM（同一 token 只写一次；元素缺失留待重试） |
| `pinToTail(element, opts)` | bool | 跟随时是否写到底 |
| `sync(element, opts)` | `{writtenBack, pinned}` | 面板一次提交的两个动作 |
| `jumpToTail(element)` | bool | 是否恢复跟随/写到底；读回夹过的位置并作废待写 token |
| `reset()` | — | 清空复位（token 不复位） |

## 三、迁移断言逐条（行为不变量 + 证据）

| # | 不变量 | 证据 |
|---|---|---|
| 1 | 上报 `scrollTop`/视口高度取整、负数夹 0；`NaN` 保留旧值；行高 0.01px 死区、分数行高保留 | `serial-log-viewport-unit`「上报无效值…」「行高变化…」；`log-render-budget`「行高有两条守门」 |
| 2 | 追加时锚定：跟随时钉到内容末尾；上滚后原地不动；暂停/关自动滚动不写 | `serial-log-viewport-unit`「追加时锚定」「暂停时不滚」；`log-render-budget`「上滚锚定」「暂停…」 |
| 3 | 裁行补偿：仅 `logFollow === false` 时往回挪 `k × 实测行高`，夹 0；每裁一次 token +1 | `serial-log-viewport-unit`「裁切补偿」；`log-render-budget`「缓冲满 + 上滚 + 洪水」 |
| 4 | 补偿写回：token 变了才写一次；同一 token 不重复写；元素未挂载不消费 token、挂载后重试；跟随时不写 | `serial-log-viewport-unit`「token 失效」；`log-render-budget`「裁行补偿的写回经视口对象落到 DOM」 |
| 5 | `clear()` 后位置 0、恢复跟随，且不把旧 token 当新账 | `serial-log-viewport-unit`「快照夹回与清空复位」；`log-render-budget`「clear() 复位视口」 |
| 6 | 快照整条替换后位置夹进新缓冲 | `serial-log-viewport-unit`「快照夹回…」；`log-render-budget`「快照帧把滚动位置夹回新缓冲内」 |
| 7 | 跳到底部：恢复跟随、写 `scrollHeight`、读回浏览器夹过的位置；自动滚动关闭时按新 `scrollTop` 画窗口 | `serial-log-viewport-unit`「跳到底部」；`log-render-budget`「上滚锚定…跳到底部回到尾部」 |
| 8 | 行高变化后渲染窗口/补偿都用实测值；27.4px 不取整 | `log-render-budget`「行高有两条守门」「分数行高不被取整」 |
| 9 | 暂停期间可见行与渲染窗口不动，恢复后仍锚定 | `log-render-budget`「暂停…恢复后仍锚定」 |
| 10 | 渲染预算不变：单帧绘制行数与缓冲无关，仍是「可视行 + 2×overscan」 | `log-render-budget` 全部预算用例（未改渲染代码） |
| 11 | 面板不再直接写 `element.scrollTop`，layout effect 只调 `syncLogViewport` | `log-render-budget`「面板 effect 把元素交给视口对象」源级守门 |
| 12 | 会话视图键集不变（`logScrollTop` 等字段仍在） | `session-view-shape.test.mjs` |

## 四、红-绿证据

1. **红**：先落盘 `test/serial-log-viewport-unit.test.mjs`（9 条，不使用 DOM），
   `node --test test/serial-log-viewport-unit.test.mjs` 因模块不存在而失败：
   证据 `deliverables/evidence/item40-red.log`（`ERR_MODULE_NOT_FOUND client-src/model/serial-log-viewport.js`）。
2. **绿**：实现视口对象后同一文件通过 9/9：
   证据 `deliverables/evidence/item40-green.log`。
3. 说明：实现后对测试里的假 IO 做了两处修正（假写入保留原始写入值、假测量需传 `element` 才会被调用），
   只影响测试替身的断言方式，未放宽任何产品行为断言。

## 五、验证命令与结果

- `node scripts/build-client.mjs` ×2：两次都输出 `client.js generated regions already up to date`，第二次产物与第一次逐字节一致（`cmp` 通过）。证据：`evidence/item40-build-1.log`、`item40-build-2.log`。
- `node --test test/client-src-drift.test.mjs`：7/7 通过（`evidence/item40-drift.log`）。
- `npm test`（WSL，Linux Node 24.15）：1005 条，1002 过 3 挂（`evidence/item40-npm-test.log`）。
  3 条均为本次改动前已存在的环境/时序问题：
  1. `serial-cli unit: 启动宿主用的环境把 TEMP/TMP 还原成稳定目录` — Windows 路径专用断言，WSL 基线同样失败；
  2. `serial-cli host: 启动宿主时传给它的 TEMP/TMP 是稳定目录…` — 同上；
  3. `断流判据: 3 秒收不到任何帧…` — 3.4s 真实计时用例，全量负载下偶发；单独跑 5/5 通过，基线 main 全量同样复现（996 条 / 993 过 / 同样 3 条）。
  基线证据：在 main `a32542c` 上跑同一条命令两次，均得到这 3 条失败。
- `node.exe --test --test-isolation=none "test/*.test.mjs"`（Windows Node 24.15，产品目标平台）：**1005/1005 全绿**（`evidence/item40-npm-test-windows.log`）。

环境备注：worktree 的 `.git` 指针原为 Windows 绝对路径，WSL 下 git 不可用导致 `encoding.test.mjs` 的 3 条 git 断言失败；已改为相对路径 `../../../../Documents/projects/dsh-io-workbench/.git/worktrees/log-viewport`（本地文件，不入库），Windows/WSL 两侧 git 均可解析。

## 六、涉及文件

**新增**
- `client-src/model/serial-log-viewport.js` — `SerialLogViewport` + `followsLogTail` + 三个默认 IO 函数。
- `test/serial-log-viewport-unit.test.mjs` — 9 条无 DOM 单测。
- `deliverables/U-log-viewport-自测记录.md`、`deliverables/evidence/item40-*.log`。

**修改**
- `client-src/model/serial-log-model.js` — 几何字段改 getter 转发；`setLogViewport` 转发；新增 `syncLogViewport` / `jumpLogToTail`；裁剪/快照/清空改调视口对象。
- `client-src/model/session-view.js` — `logFollowing` 改用 `followsLogTail`（唯一判据）。
- `client-src/ui/log-view.js` — 删除 `measureRowHeight` / `applyLogScrollWriteBack` / `syncLogScrollWriteBacks`；onScroll 上报 `element`；跳到底部调 `jumpLogToTail`。
- `client-src/ui/panel.js` — 两个 layout effect 合成一个 `syncLogViewport` 调用；删除 `trimTokens` Map；不再直接写 `scrollTop`。
- `client-src/lib/no-model.js` — 补 `syncLogViewport` / `jumpLogToTail` 空实现。
- `scripts/build-client.mjs` — 登记 `model/serial-log-viewport` 生成区（在 `model/session-view` 之前）。
- `client.js` — 构建产物（仅生成区变化）。
- `test/log-render-budget.test.mjs` — 写回用例改走模型入口；面板接线守门改为 `syncLogViewport` 且断言面板不再直写 `scrollTop`。
- `docs/ARCHITECTURE.md` — 生成区计数 42 → 44（本次新增一个，且原计数落后一个）。

## 七、未覆盖项 / 遗留

1. **真实 DOM 的默认测量/写回**没有在用例里跑（harness 无布局引擎）：默认 `measureLogRowHeight` 是原 log-view 实现原样搬迁；模型层入口用假元素覆盖了写回/夹取路径。
2. **React layout effect 的时序**仍只能靠源级守门（harness 的假 React 不跑 effect）；行为等价性靠模型入口集成用例与既有渲染用例保证。
3. **面板卸载/重挂时 applied token 的语义**与旧 `trimTokens` Map 相同（未跟随且元素换新时不会主动补写），本次未改变，也未新增 UI 级用例。
4. WSL 全量测试的 3 条失败为基线环境/时序问题（见 §五），不在本卡边界内修复；Windows 目标平台全绿。
5. `SerialLogViewport` 是 bundle 内部符号，未加入插件的对外返回面（`client.test.mjs` 的导出清单保持不变），单测直接 import 源文件。
