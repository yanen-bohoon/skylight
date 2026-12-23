# 自测记录 · U-session-view 会话视图收成一份权威投影（item 38）

> 订正（item 41，2026-12-12）：main 全量已从本文写作时的 992 增至 **1005** 条。
> 下文出现的 992 都是 item 38 当时的运行口径，不再是当前基线；当前口径见 §八的订正行。

## 〇、结论

`client-src/model/session-view.js` 现在是会话形状的唯一权威：

- `createEmptySessionView()` 给出空视图与全部默认值，`buildSessionView(record, deps)` 给出真实视图；
- `EMPTY_SERIAL_SNAPSHOT` 直接复合空视图，不再手抄约 60 行字段；
- `SerialLogModel#buildSnapshot()` 顶层直接展开当前会话视图，删除了原来逐字段搬运的 `mirror`；
- 同义字段收敛：删 `levels`（保留 `levelFilter`）、删 `externalSessionAttached`（保留 `external`），并同步全部消费点；
- 界面渲染、交互、快捷键、文案均未改动；`client-src/ui/` 未改一行。

## 一、验收标准逐条自测

| # | 验收标准 | 自测方法 | 结果 | 证据 |
|---|---|---|---|---|
| 1 | 消费点盘点（模型 / UI / 测试） | 全仓 grep + 渲染期 Proxy 实测 | 通过 | §二 |
| 2 | 视图形状只定义一次 | 空视图与 `buildSessionView` 键集断言 | 通过 | `test/session-view-shape.test.mjs` 第 1 条 |
| 3 | `getSnapshot()` 不再逐字段搬运 | 顶层字段与 `sessions` 中当前视图同引用断言 | 通过 | `test/session-view-shape.test.mjs` 第 3 条 |
| 4 | 空态由视图模块派生 | `EMPTY_SERIAL_SNAPSHOT` 复合空视图，逐字段同引用 | 通过 | 同第 1 条、第 4 条 |
| 5 | 同义字段只剩一个名字 | 视图键集断言 + 全仓 grep | 通过 | `test/session-view-shape.test.mjs` 第 2 条 |
| 6 | 测试迁移、界面用例不放宽 | 现有用例零改动；新增 4 条形状用例 | 通过 | §四 |
| 7 | 构建 + `npm test` + 漂移测试 | `node scripts/build-client.mjs`；Windows Node 全量 976/976 | 通过 | §五 |
| 8 | 红-绿证据 | 先跑新用例见红，再实现到绿 | 通过 | §五 |
| 9 | 行为不变 | 现有 972 条用例（含全部 UI 行为断言）零改动通过；Proxy 实测顶层字段读取 0 次 | 通过 | §五 |
| 10 | 不 push、不开 PR | 只在 worktree 分支提交 | 通过 | §七 |

## 二、消费点盘点

### 2.1 核对方法

1. 全仓 grep：`client-src/ui/`、`client-src/lib/`、`client-src/model/`、`client.js`、`test/*.mjs`。
2. 运行时实测：把 `logModel.getSnapshot()` 包一层 Proxy，只记录**快照顶层**被读取的会话字段；依次渲染主面板、过滤器表单（`openFilters`）、设置表单（`setSettingsOpen`）。

```
top-level reads during UI render: none
```

3. 对任务点名的四个读取点逐行核对实参来源：

| 任务给出的读取点 | 该行的 `session` / `card` 实参来自 | 结论 |
|---|---|---|
| `client-src/ui/log-view.js:585` `session.visibleLines` | `renderLogViewport` 的 `session` 参数 ← `terminal-view.js:879` ← `panel.js:295` 的 `snapshot.sessions` 视图 | 读的是会话视图 |
| `client-src/ui/terminal-view.js:390/424/490` `visibleLines`/`streamFrozen` | `renderTerminalPane` 的 `session` ← `panel.js:309/315` 的 `snapshot.sessions` 视图 | 读的是会话视图 |
| `client-src/ui/cards.js:66/593` `streamFrozen` | `renderSessionCard` 的 `card` ← `snapshot.sessionCards`（模型 `#cardForSession` 产出的卡片投影） | 读的是卡片投影 |
| `client-src/ui/sheets.js:342` `levelFilter` | `snapshot.filterSession`（视图对象） | 读的是会话视图 |

**结论**：重构前，这 53 个顶层镜像字段除 `#buildSnapshot` 的搬运代码外，没有独立读取点；界面与测试读的是 `snapshot.sessions[i]`、`snapshot.filterSession`（同一份视图）以及 `snapshot.sessionCards`（卡片投影）。因此把顶层改成“直接展开当前视图”后，所有既有读取路径拿到的仍是同一份形状、同一份值；同时顶层不再需要维护第二份字段清单。

### 2.2 重构前顶层镜像字段（53 个）逐字段归属

“读取点”一列区分 `视图`（经 `sessions`/`filterSession`）与 `卡片`（经 `sessionCards`）；“无”表示全仓 grep 没有消费点，随视图保留但本次不删（不属于任务点名的同义字段对）。

| 字段 | 归属 | 真实读取点 | 处理 |
|---|---|---|---|
| `transport` | 视图字段 | `ui/panel.js:183`（页签）、`ui/terminal-view.js:337`、测试 | 顶层改为直接展开视图 |
| `host` / `user` / `port` | 视图字段 | `ui/panel.js:44-45/183-185`（页签与端口条目） | 同上 |
| `label` | 视图字段 | 无直接读取（SSH 页签用 `user@host`，卡片用 `card.label`） | 同上 |
| `identityFile` | 视图字段 | 无直接读取（卡片用 `card.identityFile`） | 同上 |
| `terminal` | 视图字段 | `ui/panel.js:291/314`（终端页签判定） | 同上 |
| `cols` / `rows` | 视图字段 | `ui/terminal-view.js:93-94`（SSH 终端 options） | 同上 |
| `lines` | 视图字段 | 模型内部 / 测试 `sessionById(...).lines`（`test/client.test.mjs:655-657`） | 同上 |
| `visibleLines` | 视图字段 | `ui/log-view.js:585`、`ui/terminal-view.js:390`、`test/log-render-budget.test.mjs:362` | 同上 |
| `filteredCount` | 视图字段 | 无 | 同上 |
| `lineCount` | 视图字段 | `ui/terminal-view.js:390`、测试 | 同上 |
| `pendingLines` | 视图字段 | `ui/terminal-view.js:388` | 同上 |
| `paused` | 视图字段 | `ui/terminal-view.js:388/868-870` | 同上 |
| `autoScroll` | 视图字段 | `ui/log-view.js:592`（`logFollowing` 缺省回退） | 同上 |
| `hexView` | 视图字段 | `ui/log-view.js:524/541` | 同上 |
| `droppedLines` | 视图字段 | `ui/terminal-view.js:470` | 同上 |
| `streamGapLines` | 视图字段 | `ui/terminal-view.js:445-458` | 同上 |
| `streamSilentMs` | 视图字段 | `ui/terminal-view.js:427` | 同上 |
| `streamStateStale` | 视图字段 | `ui/terminal-view.js:458` | 同上 |
| `streamFrozen` | 视图字段 | `ui/terminal-view.js:424/490`；`ui/cards.js:66/593`（卡片）；`test/disconnect-freeze.test.mjs:177` 等 | 同上 |
| `frozenSkippedFrames` | 视图字段 | `ui/terminal-view.js:489` | 同上 |
| `frozenReconcile` | 视图字段 | `ui/terminal-view.js:562` | 同上 |
| `closeFailure` | 视图字段 | `ui/terminal-view.js:517-520` | 同上 |
| `bytesPerSecond` | 视图字段 | `ui/terminal-view.js:792` | 同上 |
| `linesPerSecond` | 视图字段 | 无 UI 读取；`test/serial-log.test.mjs:199` 经视图断言 | 同上 |
| `rawMode` | 视图字段 | `ui/log-view.js:526/549` | 同上 |
| `parsedMode` | 视图字段 | 无 | 同上 |
| `levelFilter` | 视图字段 | `ui/sheets.js:342`、`test/client.test.mjs:817` | 同上 |
| `levels` | **同义字段（恒等于 levelFilter）** | 无 | **删除**；全仓消费点为零 |
| `tagFilter` / `tagMode` / `includeFilter` / `excludeFilter` | 视图字段 | `ui/sheets.js:342-420` 过滤器表单 | 同上 |
| `search` | 视图字段 | `ui/log-view.js:546/549` 高亮 | 同上 |
| `selectedLineIds` | 视图字段 | `ui/log-view.js:533` | 同上 |
| `selectedCount` | 视图字段 | 无 UI 读取；`test/intermittent-device.test.mjs:180`、`test/serial-log.test.mjs:270` 经视图断言 | 同上 |
| `copyStatus` | 视图字段 | `ui/log-view.js:443-446` | 同上 |
| `externalSessionAttached` | **同义字段（派生自 external）** | 无 | **删除**；顶层改由视图的 `external` 提供 |
| `statusMessage` | 视图字段 | 无 | 同上 |
| `error` | 视图字段 | `ui/terminal-view.js:414-417`、`ui/panel.js:226-228`（页签 title）；卡片用 `card.error` | 同上 |
| `presencePolicy` | 视图字段 | 卡片用 `card.presencePolicy`（`ui/cards.js:560`） | 同上 |
| `stableId` | 视图字段 | 卡片 / 端口条目经投影读取 | 同上 |
| `lastSeen` / `offlineSince` / `reconnectAttempt` / `offlineDurationMs` | 视图字段 | `ui/log-view.js:251-264`（`presenceStatusBits`） | 同上 |
| `restoredAt` / `restoredFromPath` | 视图字段 | `ui/terminal-view.js:629-631/774`；卡片经投影 | 同上 |
| `offlineExpected` | 视图字段 | `ui/terminal-view.js:774` | 同上 |
| `sendDisabled` | 视图字段 | `ui/terminal-view.js:345` | 同上 |
| `flashDisabled` | 视图字段 | 无 | 同上 |

### 2.3 空态字段（`EMPTY_SERIAL_SNAPSHOT` 的非视图部分，15 个）

这些字段不属于会话视图，继续由快照自己给出；会话字段全部来自空视图。

| 字段 | 归属 | 读取点 |
|---|---|---|
| `session` | 快照聚合字段（`sessionInfoOf` 形状，不是视图） | 本仓 UI/测试无直接读取；保留对外快照契约 |
| `selectedPort` | 快照聚合字段 | 无 |
| `settings` / `settingsDraft` / `settingsStatus` / `settingsError` / `settingsLoadErrors` | 设置字段 | `ui/sheets.js` 设置表单、`test/client.test.mjs` 等 |
| `maxBytes` | 设置字段 | 设置表单 / 测试 |
| `sshFormOpen` / `sshForm` / `sshStatus` / `sshError` / `sshAvailable` | SSH 登录表单字段 | `ui/cards.js`、`ui/sheets.js`、测试 |
| `guard` / `guardClass` | SSH 命令黑名单字段 | `ui/sheets.js`、测试 |

`EMPTY_SNAPSHOT`（端口列表空态）与 `EMPTY_GUARD` 未改动。

### 2.4 会话列表 / 全局字段（不是会话视图，未改）

`sessions`、`sessionCards`、`filterSession`、`activeSessionId`、`activeCardId`、`tabs`、`panes`、`layout`、`splitSessionId`、`history`、`archivedHistory`、`recentHistory`、`historyBrowser`、`logViewer`、`logViewerLines`、`logRetention*`、`logArchiveSettings`、`reusableDevices`、`archiveView`、`ports`、`portsStatus`、`portsError`、`sessionListAvailable`、`sshProfiles*`、`sshHostKey*`、`sendMode`、`railCollapsed`、`settingsOpen`、`filterSessionId`、`filtersOpen`、`status`、`baudRate`、`autoReconnect`、`maxLines`、`maxBytes`。

其中：

- `sessionCards` 由 `#cardForSession` 生成，是**卡片投影**，与视图是两种用途；按任务边界（item 39）不动。
- `filtersOpen` 顶层是“过滤器表单是否打开”的聚合值，与视图里的 per-record `filtersOpen` 同名不同义；视图展开后由聚合赋值覆盖，保持原语义（`ui/panel.js:560`、`ui/sheets.js:333`）。
- `status`、`baudRate`、`autoReconnect`、`maxLines` 顶层保留原有聚合语义（活动会话 / 设置兜底），覆盖视图同名值，避免改变快照对外值；本仓 UI/测试对这四个顶层值无读取。

### 2.5 模型内部对快照的读取

`serial-log-model.js` 只读 `#snapshot.historyBrowser`（`:500`）与 `#snapshot.sessions`（`:4687`），都不是会话视图的顶层镜像。其余 `getSnapshot()` 调用来自端口模型（`ports`/`status`），与本次改动无关。

## 三、新形状与读取路径

### 3.1 唯一形状（84 个字段）

> rebase 到 main（5beb343）后并入 item 37 的 `archivedLines`（丢行账本两个口径之一），
> 字段数从 83 变为 84；空视图同步多一个默认值，派生关系不变。下面已是合并后的形状。

定义位置：`client-src/model/session-view.js`

- `createEmptySessionView()`（`:209`）：空视图 + 全部默认值，冻结并缓存；
- `EMPTY_SESSION_VIEW`（`:301`）：同一对象的常量导出；
- `buildSessionView()`（`:83`）：真实视图，键集与空视图完全一致（用例看守）。

字段全集：

```text
id, transport, path, name, baudRate, kind, stableId, presencePolicy,
absenceTimeoutMs, reconnectDelaysMs, lastSeen, offlineSince, reconnectAttempt,
offlineDurationMs, restoredAt, restoredFromPath, offlineExpected, sendDisabled,
flashDisabled, host, user, port, label, identityFile, terminal, cols, rows,
state, status, statusMessage, streamFrozen, frozenSkippedFrames, frozenReconcile,
closeFailure, error, external, socketOpen, lines, visibleLines, filteredCount,
lineCount, pendingLines, paused, autoScroll, hexView, logScrollTop,
logViewportHeight, logRowHeight, logTrimToken, logFollow, logFollowing,
droppedLines, archivedLines, streamGapLines, streamSilentMs, streamStateStale, bytesPerSecond,
linesPerSecond, rawMode, parsedMode, levelFilter, tagFilter, tagMode,
includeFilter, excludeFilter, search, selectedLineIds, selectedCount, copyStatus,
filterCount, filtersOpen, searchOpen, sendDraft, sendStatus, sendError,
lastBytesWritten, dataBits, parity, stopBits, flow, rts, dtr, autoReconnect,
maxLines
```

### 3.2 空态复合

`client-src/lib/snapshots.js:21`：

```js
export const EMPTY_SERIAL_SNAPSHOT = Object.freeze({
  ...createEmptySessionView(),   // 会话字段的唯一来源
  session: null,
  selectedPort: null,
  settings: SETTINGS_DEFAULTS,
  // …设置 / SSH / guard 等 15 个非视图字段
});
```

`EMPTY_SERIAL_SNAPSHOT` 的对外用途不变：`SerialLogModel` 的初始 `#snapshot`、`NO_LOG_MODEL.getSnapshot()`、`NO_WORKBENCH_SNAPSHOT` 的复合基座。

### 3.3 `getSnapshot()` 直接展开视图

`client-src/model/serial-log-model.js:4591`：

```js
return {
  ...EMPTY_SERIAL_SNAPSHOT,
  ...(activeView ?? EMPTY_SESSION_VIEW),  // 当前会话视图直接展开
  status: activeRecord?.state ?? 'idle',
  session: sessionInfoOf(activeRecord),
  // …聚合字段（sessions / cards / 设置 / 端口 / SSH / guard 等）
};
```

- 没有当前会话时展开空视图，顶层与空态同形；
- 活动视图存在时，`lines`/`visibleLines`/`levelFilter`/`selectedLineIds`/`sendDraft` 等顶层值与 `snapshot.sessions` 中的视图是**同一个对象引用**；
- 原来的 53 行 `mirror` 整段删除。

### 3.4 同义字段收敛

| 同义对 | 保留 | 删除 | 理由 |
|---|---|---|---|
| `levelFilter` / `levels` | `levelFilter` | `levels` | 模型记录、过滤器表单、测试都叫 `levelFilter`；`levels` 全仓零消费，改名成本最小 |
| `external` / `externalSessionAttached` | `external` | `externalSessionAttached` | `external` 是记录上的原始字段，卡片投影已用 `external`；`externalSessionAttached` 零消费 |

i18n 字典里遗留的 `externalSessionAttached` 文案键未删除（不改文案是硬约束；它是字典键，不是会话字段，没有界面引用）。

### 3.5 初始化顺序：不再依赖生成区先后

`client-src/lib/snapshots.js` 在模块初始化时就要复合空视图，所以空视图工厂读到的常量必须在那一刻已经初始化。做法是把行高常量放进最早执行的叶子模块：

- `LOG_ROW_HEIGHT` 从 `client-src/lib/log-viewport.js` 搬到 `client-src/lib/model-constants.js`（该区天然排在 `lib/snapshots` 之前，且自身无 import）；`log-viewport.js`、`session-view.js`、`serial-log-model.js` 改为从叶子 import。
- `client.js` 的生成区顺序恢复为 main 的自然顺序，不再手工前移任何区块。
- `createEmptySessionView` 仍用 `var cachedEmptySessionView` 做缓存绑定：`lib/snapshots` 会在 `model/session-view` 生成区之前调用这个提升的函数，若用 `const` 缓存会落入 TDZ；这一点与行高常量无关，源码注释里写明。

## 四、测试迁移逐条

### 4.1 现有用例

- 全仓 grep：没有用例断言 `levels`、`externalSessionAttached`，也没有用例读取快照顶层的镜像字段（全部经 `sessionById(...)` / `snapshot.sessions` 读视图）。
- 因此现有 972 条用例**零改动**，没有放宽任何断言；视图字段除两个被删的同义词外，名字与值均未变。

### 4.2 新增用例 `test/session-view-shape.test.mjs`（4 条）

| 用例 | 断言 | 为什么等价 / 看守什么 |
|---|---|---|
| 会话视图只有一份形状 | `buildSessionView` 视图键集 ≡ `EMPTY_SESSION_VIEW` 键集；`createEmptySessionView()` 返回同一冻结对象；`EMPTY_SERIAL_SNAPSHOT` 的每个视图字段与空视图同引用 | 防止空态、真实视图、空快照三处字段清单漂移；这是“只定义一次”的机械证据 |
| 同义字段只剩一个名字 | `levelFilter` 有值、`levels` 不存在；`external === true`、`externalSessionAttached` 不存在 | 固化决策 3；删除字段若被遗漏会在这里变红 |
| `getSnapshot` 顶层直接展开当前会话视图 | 顶层 `lines`/`visibleLines`/`levelFilter`/`selectedLineIds`/`sendDraft` 与当前 `sessions` 视图同引用；`external`/`state` 同值；顶层无两个旧同义键 | 固化决策 1/3：不是“值相等”，而是**同一个视图对象** |
| 没有活动会话时顶层就是空视图 | 空快照的会话字段互相同引用（同一份空视图展开），`state/status = idle`、`external = false`、无旧同义键 | 固化决策 2；空态不手抄、不出现第二种默认值 |

### 4.3 附带修复：`ESP_LEVELS` 漏 import

`client-src/lib/model-normalizers.js` 的 `sessionFilterCount()` 借用生成的 `ESP_LEVELS` 却没有 import。bundle 里 ESP 块在同一个工厂作用域，所以一直没暴露；把 `session-view.js` 单独 import 进测试、且过滤器非空时才会 `ReferenceError`。本次按架构规则（“借用的每个符号都要 import”）补上：

```js
import { ESP_LEVELS } from '../../host/esp-log.js';
```

构建时 import 会被剥掉，bundle 行为不变；单独 import 的模块从此是真的可运行。这也是新形状用例能覆盖非空过滤路径的前提。

## 五、红-绿与验证证据

### 5.1 红

先写 `test/session-view-shape.test.mjs`，在未实现时运行：

```
$ node --test --test-isolation=none test/session-view-shape.test.mjs
✖ test/session-view-shape.test.mjs
  SyntaxError: The requested module '../client-src/model/session-view.js'
  does not provide an export named 'EMPTY_SESSION_VIEW'
ℹ pass 0
ℹ fail 1
```

### 5.2 绿

实现后同一条命令：

```
✔ 会话视图只有一份形状：空视图与构建出的视图键集一致
✔ 同义字段只剩一个名字
✔ getSnapshot 顶层直接展开当前会话视图
✔ 没有活动会话时，快照顶层就是空视图
ℹ tests 4
ℹ pass 4
ℹ fail 0
```

### 5.3 构建与漂移测试

```
$ node scripts/build-client.mjs
client.js generated regions already up to date

$ node --test --test-isolation=none test/client-src-drift.test.mjs
✔ client.js generated regions match their client-src sources (214.67ms)
✔ client.js keeps the generated-region seam one-way (83.19ms)
```

### 5.4 全量 `npm test`

仓库测试按 Windows 语义编写（含两处 `TEMP/TMP` 用例只对 `win32` 成立）。rebase 到 main（5beb343）后在 Windows Node 下跑原生环境：

```
$ node --test --test-isolation=none "test/*.test.mjs"   （Windows Node v24.15.0）
ℹ tests 992
ℹ suites 0
ℹ pass 992
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 95019.45
```

992 = main 的 988（item 38 时的 972 + item 37 新增 16 条丢行账本用例）+ 本卡 4 条形状用例。
（历史口径；当前 main 已是 1005 条，见文首与 §八订正。）

WSL 下只在 rebase 前跑过同一条命令（rebase 后未重跑；Windows 全量已覆盖）：

```
ℹ tests 976
ℹ pass 974
ℹ fail 2
```

仅有的 2 条失败是环境限制，基线就存在、与本次改动无关：

- `serial-cli unit: 启动宿主用的环境把 TEMP/TMP 还原成稳定目录`
- `serial-cli host: 启动宿主时传给它的 TEMP/TMP 是稳定目录…`

两者都把 `process.platform` 当 `win32` 来断言 `%LOCALAPPDATA%\Temp`；Linux 上实现走 `os.tmpdir()`，所以必然不相等。

基线另有一条 `断流判据: 3 秒…` 在全量并行负载下偶发超时；单独跑与本次全量复跑均通过（本次 WSL 全量 974/976 时该条已通过）。

### 5.5 行为不变

1. **现有 UI 用例零改动全绿**：`test/client.test.mjs`、`test/log-render-budget.test.mjs`、`test/disconnect-freeze.test.mjs`、`test/log-viewer-ui.test.mjs`、`test/intermittent-device.test.mjs` 等全部通过（Windows 全量 976/976）。
2. **顶层字段读取实测为 0**：渲染主面板、过滤器表单、设置表单时，用 Proxy 记录快照顶层会话字段的读取，结果 `none`；说明界面一直读的是视图，本次把顶层也换成同一视图不改变任何渲染路径。
3. **值语义对照**：53 个原镜像字段在新代码里全部来自同一视图的同名字段（两个同义字段除外）；顶层新增的是视图本来就有、但以前没镜像的字段，没有删除任何有读取点的字段。

## 六、涉及文件

| 文件 | 改动 |
|---|---|
| `client-src/model/session-view.js` | 新增 `createEmptySessionView` / `EMPTY_SESSION_VIEW`；删除 `levels`、`externalSessionAttached` |
| `client-src/lib/snapshots.js` | `EMPTY_SERIAL_SNAPSHOT` 改为复合空视图，删除 60 行手抄字段 |
| `client-src/model/serial-log-model.js` | 删除 `mirror`，顶层直接展开当前视图；新增 `EMPTY_SESSION_VIEW` import；`LOG_ROW_HEIGHT` 改从 `model-constants` import |
| `client-src/lib/model-constants.js` | 新增 `DEFAULT_CHARSET`、`EMPTY_SEND_DRAFT`；rebase 后新增 `archivedLines` 默认值所需的空视图；评审修复时迁入 `LOG_ROW_HEIGHT`（叶子位置解耦初始化顺序） |
| `client-src/lib/log-viewport.js` | `LOG_ROW_HEIGHT` 搬出到 `model-constants`，本模块改为 import（视口计算逻辑未动） |
| `client-src/lib/model-normalizers.js` | `draftSendState()` 复用 `EMPTY_SEND_DRAFT`；补 `ESP_LEVELS` import |
| `client.js` | 重新构建；生成区顺序恢复为 main 的自然顺序（不再手工前移） |
| `test/session-view-shape.test.mjs` | 新增 4 条形状契约用例 |
| `test/log-render-budget.test.mjs` | 仅改 `LOG_ROW_HEIGHT` 的 import 路径，断言未动 |

未新增依赖、未改 `client-src/ui/`、未改 host、未改样式与文案。

## 七、未覆盖项 / 遗留

1. `EMPTY_SERIAL_SNAPSHOT.session`（`sessionInfoOf` 形状）与视图是两种东西，本次没有合并：它面向 RPC/会话信息，不是界面视图；本仓 UI/测试无读取，保留原契约。
2. `sessionCards` 的卡片投影仍由 `#cardForSession` 自己构造字段（item 39 的边界），本次不碰。
3. `status` 与 `state` 在视图里仍是两个同名字段（值恒等）。任务点名的同义字段对只有 `levelFilter/levels` 与 `external/externalSessionAttached`，本次未扩大范围；如后续要收敛，可单独开卡。
4. `filteredCount`、`parsedMode`、`statusMessage`、`flashDisabled`、`linesPerSecond`（UI 侧）等字段目前没有消费点，但它们是视图既有字段，本次不删（删字段会改变视图契约，超出本卡）。
5. `createEmptySessionView` 的 `var` 缓存仍依赖「函数声明提升 + `lib/snapshots` 先于 `model/session-view` 生成区执行」（`lib/snapshots` 反向 import `model/session-view` 的既有结构，评审 N3）。行高常量的跨生成区依赖已经拆除；这条 hoisting 约束在源码注释里写明，属既知结构，不在本卡扩大范围。
6. WSL 下 2 条 Windows-only 用例失败是仓库既有环境差异，不是本次改动引入；rebase 前 Windows Node 全量 976/976，rebase 后 992/992（历史记录；当前 main 1005，见文首订正）。

## 八、环境与基线

- worktree 从 `main`（979fe7a）切出，分支 `session-view`；`node_modules` 已存在，无需 `npm ci`；`docs/`、`CONTEXT.md` 已存在（gitignore 的本地文档）。
- worktree 的 `.git` 文件原本是 Windows 绝对路径（`C:/…`），WSL 下 git 无法解析；已改成本地相对路径（`gitdir: ../../../../Documents/projects/dsh-io-workbench/.git/worktrees/session-view`），Windows 与 WSL 都能用。这是 worktree 元数据，不入库。
- 订正（item 41，2026-12-12）：当前 main 全量为 1005 条；本 WSL 环境实测 1002 过 / 3 挂（均为既有环境项：2 条 Windows-only TEMP 用例 + 1 条断流计时抖动）。下文其余 992 是 item 38 当时的基线。
- 基线全量（WSL）：972 条，966 过 6 挂（3 条 `.gitattributes` 由上述 `.git` 问题导致，修好后通过；2 条 Windows-only；1 条并行负载下偶发）。本次改动后（WSL）：976 条，974 过 2 挂（仅 Windows-only）；Windows：976/976。

## 九、评审前 rebase 到 main（5beb343）

main 在此期间落了 item 37 丢行账本（4f1bab6/5a1482d/5beb343），与本卡在三个文件上重叠。解法如下（每文件一句）：

| 文件 | 解法 |
|---|---|
| `client-src/lib/snapshots.js` | 保留本卡的「空快照复合空视图」，删除 main 手写的字段表（含新的 `archivedLines`）；该字段改为在空视图里给默认值 0，仍是一份来源。 |
| `client-src/model/serial-log-model.js` | 保留本卡的「顶层直接展开当前视图」，删除 main 在旧 mirror 里加的 `archivedLines` 搬运；main 的账本逻辑（记录初始化、`#applyDropCounts`/`#applyArchivedCount`、帧处理）全部原样保留，`archivedLines` 经视图展开进入快照顶层。 |
| `client-src/model/session-view.js` | 自动合并成功：main 的 `archivedLines`（含注释）并入 `buildSessionView`；再给 `createEmptySessionView` 补 `archivedLines: 0`，键集恢复一致。 |
| `client.js` | 不手工合并：取本卡带正确生成区顺序的版本，解完源码后跑 `node scripts/build-client.mjs` 重写 region（本次重建了 lib/i18n、ui/terminal-view、model/session-view、model/serial-log-model）。 |

验证（rebase 后）：

```
$ node scripts/build-client.mjs
client.js generated regions already up to date

$ node --test --test-isolation=none test/client-src-drift.test.mjs   （Windows Node）
ℹ pass 7  ℹ fail 0

$ node --test --test-isolation=none "test/*.test.mjs"   （Windows Node）
ℹ tests 992  ℹ pass 992  ℹ fail 0
```

item 37 的客户端账本用例（`test/dropped-ledger-client.test.mjs`，4 条）与冻结对账用例全部通过，确认两个口径未被合并回退：
`session.archivedLines`（已归档、可补回）与 `session.droppedLines`（真丢）都从视图读出，面板的两个数不变。

## 十、评审阻塞项 B1：拆掉初始化顺序依赖

选了第一条路（消除依赖），没有加顺序断言。理由：`LOG_ROW_HEIGHT` 只是一个纯数值常量，不依赖 `log-viewport` 的任何运行时状态；把它放进最早的叶子模块 `lib/model-constants.js`，`lib/snapshots` 的初始化就不再碰 `log-viewport`，顺序约束连根拔掉，比用一条用例把手工区块位置钉死更彻底。

改动：

- `LOG_ROW_HEIGHT` 连同「27px 怎么来的」注释搬进 `client-src/lib/model-constants.js`；
- `client-src/lib/log-viewport.js`、`client-src/model/session-view.js`、`client-src/model/serial-log-model.js` 改为从 `model-constants` import；
- `client.js` 不再手工搬区块：先取 main 的 `client.js`，跑 `node scripts/build-client.mjs` 让生成区按源码重写，生成区顺序回到 main 的自然顺序。

验证：

```
$ node scripts/build-client.mjs      # 连续两次
client.js generated regions already up to date
client.js generated regions already up to date
$ git status --short client.js        # 空

$ diff <(main 的生成区顺序) <(当前生成区顺序)   # 空
$ diff <(main 的手写半) <(当前手写半)           # 空（255 行）

$ node --test --test-isolation=none test/client-src-drift.test.mjs        → pass 7 / fail 0
$ node --test --test-isolation=none "test/*.test.mjs"（Windows Node）     → tests 992 / pass 992 / fail 0
```

「顺序依赖已消失」的直接证据：现在的 `client.js` 就是**当初会 boot 失败的自然顺序**（`lib/log-viewport` 在 `lib/snapshots` 之后），而所有 boot 用例（`test/session-view-shape.test.mjs` 等）与当时的全量 992 条都通过（当前 main 1005）——不再出现 `Cannot access 'LOG_ROW_HEIGHT' before initialization`。

界面渲染对照（复跑评审的同 harness 方法，场景为两条会话 + data/dropped/stats/state 帧）：main 的 `client.js` 与本分支的 `client.js` 渲染文本逐字相同，`zh 475` / `en 753` 字符（场景细节与评审脚本略有差异，故字符数与 442/726 不同；同一场景下两边完全一致）。
