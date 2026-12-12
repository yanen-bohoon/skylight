# 自测记录 · U-cards-loading 卡片种类与加载态（item 39）

## 〇、结论

- 四种卡片投影各自带 `kind`（`session` / `draft` / `ssh-draft` / `new-session`），界面只按 `kind` 分支；`keyStatus === undefined` 这种「靠有没有字段猜种类」的写法已删除。
- 字段按种类收窄：新建会话卡不再携带数据位/校验位等它不渲染的字段；SSH 草稿不再带会话字段；SSH 会话不再带串口字段。原串口卡上的 `kind`（native/bridge）改名为 `portKind`，把 `kind` 让给卡片种类。
- SSH 草稿的表单字段清单由模型给出（`card.fields`），界面只补文案与输入属性；字段名不再散落在渲染流程里。
- 加载态收敛：`ArchiveViewerModel`、`HistoryBrowserModel` 与 `serial-log-model` 的会话记录面板各自只对外给一个 `status`；`sheets.js` 四处判断全部改读它；`loading`、`logArchiveLoaded`、`logArchiveLoading`、`deletedLedgerLoaded` 等不再有人读的布尔已删除。
- 可见行为不变：既有 UI 行为用例全绿；6 条选择器/状态断言随契约迁移，场景内等价（第 5 条旧断言在通用情形更宽，见 §五）。
- `node scripts/build-client.mjs` 连续两次幂等；`test/client-src-drift.test.mjs` 7/7 通过；首轮全量 978 条中 975 通过，3 条失败均为基线可复现的环境/时序问题；复评修复并 rebase 到 main `f2a8056` 后，全量 996 条中 994 通过，仅剩 2 条 WSL TEMP 路径环境差异（见 §七）。

## 一、验收标准逐条自测

| # | 验收标准 | 自测方法 | 结果 | 证据 |
|---|---|---|---|---|
| 1 | 41 个字段按种类归类 | 逐字段 grep + 表格盘点 | 通过 | §二 |
| 2 | 四种投影带 `kind`，字段按种类收窄 | `test/card-kinds-unit.test.mjs` 表驱动用例（必需字段 + 他种专属字段禁止出现） | 通过 | §三、§六 |
| 3 | UI 按 `kind` 分支，不再猜种类 | `renderSessionCard` / `renderSshSessionCard` 的 `kind` 分支；全仓无 `keyStatus === undefined` | 通过 | §三 |
| 4 | draft 字段语义留在模型 | `card.fields` 由 `#cardForSshDraft` 产出，UI 遍历渲染 | 通过 | `test/card-kinds-unit.test.mjs` 第 3 条 |
| 5 | 两个列表模型各收敛成一个状态值 | `ArchiveViewerModel#statusOf`、`HistoryBrowserModel#statusOf`、`archiveViewStatusOf` | 通过 | §四 |
| 6 | `sheets.js` 四处判断改读状态 | 四处逐一替换，无残留 `.loading` | 通过 | §四 |
| 7 | 删掉不再有人读的布尔 | 全仓 grep + 快照键断言 | 通过 | §四、§五 |
| 8 | 状态用例：空 / 加载中 / 出错 / 有数据 | `test/loading-status-unit.test.mjs`（五态、四态、四态各覆盖） | 通过 | §六 |
| 9 | 既有 UI 用例全绿，不断言放宽 | 6 条迁移逐条记录（§五）；`test/client.test.mjs` 等 151 条通过 | 通过 | §五、§七 |
| 10 | 构建两次幂等、全量测试、漂移测试 | 构建两次第二次 `already up to date`；漂移 7/7；首轮 975/978，复评修复并 rebase 后 994/996 | 通过（失败均为基线既有环境差异） | §七 |
| 11 | 红-绿证据 | 先写用例见 11 红，再实现到 20 绿 | 通过 | §六 |
| 12 | 边界：不动 session-view / 串口滚动 / host / RPC / 文案样式 / 状态库 | `git diff --stat` 仅 6 个源文件 + 2 个测试 + 2 个新测试 + 产物 | 通过 | §八 |

## 二、卡片字段盘点（改造前 `cards.js`）

改造前 `cards.js` 直接点读 41 个字段（`card.X`），另有 1 个动态读取（`card[name]` 的 `password`）与 2 个经 `presenceStatusBits(t, card)` 间接读取的字段，去重后共 44 个。下表按「改造后属于哪种卡片」归类；“共用”列说明它是否跨种类。

| # | 字段 | 改造前读取位置 | 种类归属（改造后） | 共用性 | 迁移动作 |
|---|---|---|---|---|---|
| 1 | `cardId` | 所有渲染器 / 拖拽 / data 属性 | 全部四种 | 共用 | 不变 |
| 2 | `sessionId` | SSH/串口渲染器、拖拽、连接态 | 全部四种（非会话卡为 `null`） | 共用 | 不变 |
| 3 | `transport` | 渲染器分发、SSH data 属性 | 全部四种 | 共用 | 分发改按 `kind`，`transport` 只用于区分 SSH/串口会话 |
| 4 | `kind` | 串口卡的端口种类标签（`kindLabel(t, card.kind)`） | 全部四种：卡片种类 | 共用 | 原端口种类改名 `portKind`；`kind` 专作种类判别 |
| 5 | `state` | 所有卡片的状态点/标签/按钮 | 全部四种 | 共用 | 不变 |
| 6 | `error` | 所有卡片的错误块/错误类 | 全部四种 | 共用 | 不变 |
| 7 | `expanded` | 所有卡片的展开态（含 rail 拖拽判定） | 全部四种 | 共用 | 不变 |
| 8 | `active` | 所有卡片的选中态 | 全部四种 | 共用 | 不变 |
| 9 | `draft` | SSH 渲染器判「这是草稿表单」 | —— | —— | **删除**：由 `kind === 'ssh-draft'` 取代 |
| 10 | `stage` | 新建会话卡的 choose/com 阶段 | `new-session` | 专属 | 不变 |
| 11 | `path` | 新建会话端口、串口端口/标题 | `new-session` + 串口会话/草稿 | 共用 | 不变 |
| 12 | `baudRate` | 新建会话、串口波特率选择 | `new-session` + 串口会话/草稿 | 共用 | 不变 |
| 13 | `presencePolicy` | 新建会话、串口存在策略 | `new-session` + 串口会话/草稿 | 共用 | 不变 |
| 14 | `name` | 串口标题、SSH 草稿 name 输入 | 串口会话/草稿 + `ssh-draft` | 共用 | SSH 会话不再带 `name`（不读） |
| 15 | `portKind` | 原 `kind` 的端口种类标签 | 串口会话/草稿 | 串口专属 | 由 `kind` 改名而来 |
| 16 | `stableId` | 串口稳定 ID 字段 | 串口会话/草稿 | 串口专属 | 新建会话/SSH 不再带 |
| 17 | `absenceTimeoutMs` | 串口草稿的离线超时选择 | 串口会话/草稿 | 串口专属 | 不变 |
| 18 | `dataBits` | 串口数据位 | 串口会话/草稿 | 串口专属 | 新建会话不再带（不读） |
| 19 | `parity` | 串口校验位 | 串口会话/草稿 | 串口专属 | 同上 |
| 20 | `stopBits` | 串口停止位 | 串口会话/草稿 | 串口专属 | 同上 |
| 21 | `flow` | 串口流控 | 串口会话/草稿 | 串口专属 | 同上 |
| 22 | `rts` | 串口 RTS 勾选 | 串口会话/草稿 | 串口专属 | 同上 |
| 23 | `dtr` | 串口 DTR 勾选 | 串口会话/草稿 | 串口专属 | 同上 |
| 24 | `autoReconnect` | 串口自动重连勾选 | 串口会话/草稿 | 串口专属 | 同上 |
| 25 | `external` | 串口卡「外部会话」副标题 | 串口会话 | 会话专属 | 草稿/SSH 不再带 |
| 26 | `lastSeen` | `presenceStatusBits`（间接） | 串口会话 | 会话专属 | 草稿不再带 |
| 27 | `offlineSince` | 副标题 / `presenceStatusBits` | 串口会话 | 会话专属 | 草稿不再带 |
| 28 | `offlineDurationMs` | 副标题 / `presenceStatusBits` | 串口会话 | 会话专属 | 草稿不再带 |
| 29 | `reconnectAttempt` | `presenceStatusBits`（间接） | 串口会话 | 会话专属 | 草稿不再带 |
| 30 | `restoredAt` | 恢复提示 / `data-dsl-presence` | 串口会话 | 会话专属 | 草稿不再带 |
| 31 | `restoredFromPath` | 恢复提示文案 | 串口会话 | 会话专属 | 草稿不再带 |
| 32 | `origin` | 卡片来源徽标 | 会话（串口 + SSH） | 会话共用 | 草稿/新建会话不再带 |
| 33 | `dshSessionId` | 来源徽标 title / data 属性 | 会话（串口 + SSH） | 会话共用 | 草稿/新建会话不再带 |
| 34 | `streamFrozen` | 「正在断开…（已冻结）」 | 会话（串口 + SSH） | 会话共用 | 草稿不再带 |
| 35 | `host` | SSH 主机（输入框/实际值） | SSH 会话 + `ssh-draft` | SSH 共用 | 串口卡不带 |
| 36 | `user` | SSH 用户 | SSH 会话 + `ssh-draft` | SSH 共用 | 串口卡不带 |
| 37 | `port` | SSH 端口 | SSH 会话 + `ssh-draft` | SSH 共用 | 串口卡不带 |
| 38 | `label` | SSH 卡片标题回退 | SSH 会话 + `ssh-draft` | SSH 共用 | 串口卡不带 |
| 39 | `identityFile` | SSH 身份文件（输入框/实际值） | SSH 会话 + `ssh-draft` | SSH 共用 | 串口卡不带 |
| 40 | `profileId` | SSH 档案选择/显示 | SSH 会话 + `ssh-draft` | SSH 共用 | 串口卡不带 |
| 41 | `authMode` | SSH 认证方式选择 | `ssh-draft` | 专属 | 会话卡不带 |
| 42 | `password` | SSH 密码输入（`card[name]` 动态读） | `ssh-draft` | 专属 | 会话卡不带 |
| 43 | `sshProfiles` | SSH 档案下拉选项 | `ssh-draft` | 专属 | 会话卡不带 |
| 44 | `keyStatus` | SSH 密钥状态徽标/修复按钮 | SSH 会话 | 专属 | 草稿不再带（原靠 `undefined` 判断的入口删除） |
| 45 | `hostKeyNotice` | host key 变化提示 | SSH 会话 | 专属 | 草稿不带 |

> 计数说明：任务给出的「约 41 个」是 `card.X` 直接点读的数量（上表 44 行中扣除 `password` 动态读与 `lastSeen`/`reconnectAttempt` 间接读 = 41）。新增读取只有两项：`portKind`（原 `kind` 改名）与 `fields`（模型给的草稿字段清单）；删除 `draft`。

## 三、种类 × 形状

| kind | transport | 投影方法 | 必需字段（测试逐项断言） | 他种专属字段（测试断言不得出现） |
|---|---|---|---|---|
| `new-session` | `new` | `#cardForNewSession` | `cardId` `sessionId` `transport` `kind` `stage` `path` `baudRate` `presencePolicy` `state` `expanded` `active` `error` | SSH/串口/会话专属字段；`name`、`stableId`、数据位等 |
| `ssh-draft` | `ssh` | `#cardForSshDraft` | 上述共用 + `host` `user` `port` `label` `name` `identityFile` `password` `authMode` `profileId` `sshProfiles` `fields` | `stage`、`keyStatus`、`hostKeyNotice`、全部串口字段、`path`、会话专属字段 |
| `draft` | `serial` | `#cardForDraft` | `portKind` `path` `name` `baudRate` `stableId` `presencePolicy` `absenceTimeoutMs` `reconnectDelaysMs` `dataBits` `parity` `stopBits` `flow` `rts` `dtr` `autoReconnect` | `stage`、全部 SSH 字段、会话专属字段（`origin`/`dshSessionId`/`streamFrozen`/`lastSeen`/`restoredAt`…） |
| `session`（串口） | `serial` | `#cardForSession` | 串口草稿全部 + `lastSeen` `offlineSince` `reconnectAttempt` `offlineDurationMs` `restoredAt` `restoredFromPath` `external` `streamFrozen` `origin` `dshSessionId` | SSH 专属、`stage`、草稿专属 |
| `session`（SSH） | `ssh` | `#cardForSession` | 共用 + `host` `user` `port` `label` `identityFile` `profileId` `keyStatus` `hostKeyNotice` `streamFrozen` `origin` `dshSessionId` | 全部串口字段、`stage`、草稿专属、`path`、`name` |

界面分支：

- `renderSessionCard`：`new-session` → 新建卡；`ssh-draft` → SSH 渲染器；`session` + `transport === 'ssh'` → SSH 渲染器；`session` / `draft` → 串口渲染器；未知 kind 返回 `null`。
- `renderSshSessionCard`：`const draft = card.kind === 'ssh-draft'`；密钥状态只在会话卡读取。
- `renderNewSessionCard`：只读上表列出的字段。
- SSH 草稿字段：模型给出 `fields: [{ name, type }]`，managed 模式自动不含 `identityFile`；界面只按字段名补 i18n 文案、占位符与数字输入属性。

## 四、加载态映射

### 4.1 生产者

| 生产者 | 改造前 | 改造后 |
|---|---|---|
| `ArchiveViewerModel#getSnapshot` | `loading` + `error` + `lines.length` + `eof` | `status`：`idle`（未打开）/ `error` / `loading` / `ready-empty` / `ready`；`error` 保留为文案；`eof` 保留为分页事实 |
| `HistoryBrowserModel#getSnapshot().historyBrowser` | `loading` + `error` + `archive` + `logArchiveLoaded` + `logArchiveLoading` + `deletedLedgerLoaded` | `status`：`error` / `loading` / `ready` / `idle`；`error` 保留为文案；`logArchiveError` 保留（列表横幅文案）；`pruneRunning` 保留（清理操作，不是列表加载态） |
| `SerialLogModel` 的 `#archiveView`（会话记录面板） | `loading` + `error` + `archive` | `status`：`loading` / `error` / `ready` / `ready-empty`；`error` 保留为文案 |

判定顺序统一为 **error → loading → 内容**（内容为空则 `ready-empty`，否则 `ready`）。`HistoryBrowserModel` 不引入 `ready-empty`：SSH 记录为空时界面仍然渲染归档组件（组件自己渲染空行），若改成 `recordEmpty` 文案会改变可见行为。

### 4.2 界面消费点（`client-src/ui/sheets.js`）

| 原判断 | 现判断 | 可见结果 |
|---|---|---|
| `572-579`：`view.loading` → `view.error` → 归档内容/空 | `view.status === 'loading' / 'error' / 'ready' / 其余空` | 相同：加载中 `…`、错误文案、有内容渲染、空态文案 |
| `813-817`：`browser.loading` → `archive` → `error \|\| recordEmpty` | `browser.status` 的 `loading` / `error` / `ready` / 其余空 | 相同 |
| `1017-1023`：`error !== null` 显示错误；空行时 `loading ? '…' : recordEmpty` | `status === 'error'`；`status === 'loading'` | 相同 |
| `1041-1043`：`eof \|\| loading` 禁用；`eof` 决定按钮文案 | `eof \|\| status === 'loading'`；`eof` 决定文案 | 相同（`eof` 是分页事实，不是加载态） |
| 滚动到底（原 `918`）：`loading \|\| eof` 不再请求 | `status === 'loading' \|\| eof` | 相同 |

### 4.3 删除的布尔

| 字段 | 删除原因 |
|---|---|
| `logViewer.loading`（ArchiveViewerModel） | 由 `status` 取代，仅剩测试曾读旧名 |
| `historyBrowser.loading` | 由 `status` 取代；`setDshSessionId` 的轻量发布也已改为 `status: 'loading'` 并清空 `error`（评审阻塞项 1），不再写回旧字段 |
| `historyBrowser.logArchiveLoaded` | 无任何读者（模型内部也只写不读，私有字段一并删除） |
| `historyBrowser.logArchiveLoading` | 无界面读者；模型内部合并并发请求的私有字段保留 |
| `historyBrowser.deletedLedgerLoaded` | 无任何读者（`deletedReasons` 本身保留） |
| `archiveView.loading`（serial-log-model） | 由 `status` 取代 |

## 五、迁移的断言逐条

| # | 文件:行 | 改造前 | 改造后 | 理由 | 是否放宽 |
|---|---|---|---|---|---|
| 1 | `test/history-browser-model-unit.test.mjs:42` | `historyBrowser.loading === false` | `historyBrowser.status === 'ready'` | 契约从「不在加载」改为「一个结论」；断言更强（同时排除了 error/idle） | 否，收紧 |
| 2 | `test/history-browser-model-unit.test.mjs:111` | `historyBrowser.loading === false`（失败场景） | `historyBrowser.status === 'error'` | 同上；失败场景现在直接断言错误结论 | 否，收紧 |
| 3 | `test/client.test.mjs:1296` | `find(item => item.draft === true)` | `find(item => item.kind === 'ssh-draft')` | `draft` 标志被 `kind` 取代，选择的是同一张卡 | 否，等价 |
| 4 | `test/client.test.mjs:1300` | `filter(item => item.draft === true).length === 1` | `filter(item => item.kind === 'ssh-draft').length === 1` | 同上 | 否，等价 |
| 5 | `test/client.test.mjs:1342` | `some(card => card.draft === true) === false` | `some(card => card.kind === 'ssh-draft') === false` | 同上 | 否，等价 |
| 6 | `test/client.test.mjs:1458` | `filter(card => card.draft === true).length === 1` | `filter(card => card.kind === 'ssh-draft').length === 1` | 同上 | 否，等价 |

第 3–6 条补充：旧的 `draft === true` 标志也命中新建会话卡与串口草稿卡；新的 `kind === 'ssh-draft'` 只匹配 SSH 草稿，范围更窄。这四个用例的场景里不存在其他草稿类卡片，因此结果等价；其中第 5 条（`some(...) === false`）的旧断言在通用情形下更宽，本次只是场景内等价，并非通用等价。

其余既有 UI 用例（SSH 开关、串口卡片交互、历史列表与记录面板的列表/错误渲染等）零改动通过。**空态、错误、加载中这三类分支在 `test/` 下没有既有 UI 用例**（`grep 'dsl-archive-empty|dsl-log-viewer-error|recordEmpty'` 无命中）；它们的可见等价性由评审用 harness 双树对照验证（32 场景，渲染文本 + DOM 属性两份各 345,202 字节逐字节相同），不是由既有用例看守。

## 六、红-绿证据

先写用例（含上表 6 条迁移），在实现前运行：

```
$ node --test test/card-kinds-unit.test.mjs test/loading-status-unit.test.mjs test/history-browser-model-unit.test.mjs
✖ cards: every projection carries its kind, and the kind alone selects the shape
  AssertionError: new-session card: exactly one card of kind new-session/new
✖ cards: the serial card shows the port kind under portKind, never under kind
✖ cards: the SSH draft publishes its own field descriptors ...
✖ HistoryBrowserModel: open selects the first entry and loads its archive
  actual: undefined, expected: 'ready'
✖ HistoryBrowserModel: a failed archive fetch becomes a readable error, not a throw
  actual: undefined, expected: 'error'
✖ ArchiveViewerModel: status is the one loading conclusion ...
✖ ArchiveViewerModel: a page with lines ends in ready; a failed page ends in error
✖ ArchiveViewerModel: loading a further page keeps status loading and returns to ready
✖ HistoryBrowserModel: status moves idle → loading → ready, and the dead booleans are gone
✖ HistoryBrowserModel: status is idle without a selected archive and error after a failed fetch
✖ serial-log-model: the history record sheet exposes loading/ready/ready-empty/error as one status
ℹ tests 20  ℹ pass 9  ℹ fail 11
```

失败原因均为「新契约字段不存在」（`kind` 缺失、`status` 为 `undefined`），不是用例自身错误。实现后：

```
$ node --test test/card-kinds-unit.test.mjs test/loading-status-unit.test.mjs test/history-browser-model-unit.test.mjs
ℹ tests 20  ℹ pass 20  ℹ fail 0
```

新增用例覆盖：

- 种类 × 必需字段表（5 种形状：new-session、ssh-draft、draft、session/串口、session/SSH），逐项断言必需字段存在、他种专属字段不存在；
- `portKind` 与 `kind` 的语义分离；
- SSH 草稿字段清单（legacy 含 `identityFile`，managed 不含）；
- `ArchiveViewerModel` 五态：idle / loading / ready-empty / ready / error，以及翻页时 loading→ready；
- `HistoryBrowserModel`：idle / loading / ready / error 与死布尔删除；
- 会话记录面板：loading / ready / ready-empty / error。

评审阻塞项修复（轻量快照不再写回 `loading`）：

```
$ node --test test/loading-status-unit.test.mjs      # 修复前
✖ serial-log-model: a project-scope switch republishes historyBrowser with a legal status and no loading key
  AssertionError: the light publish must not bring the loading boolean back
  true !== false
ℹ tests 7  ℹ pass 6  ℹ fail 1

$ node --test test/loading-status-unit.test.mjs      # 修复后
ℹ tests 7  ℹ pass 7  ℹ fail 0
```

新用例先红后绿；断言为「`setDshSessionId()` 后快照不含 `loading` 键，且 `status` 属于 idle/loading/ready/error」。`setDshSessionId` 的轻量发布改为 `status: 'loading'` 并清空 `error`，快照只剩一个加载结论。

## 七、构建与全量测试

```
$ node scripts/build-client.mjs          # 源改动后首次
client.js rebuilt: lib/no-model, ui/sheets, ui/cards, model/archive-viewer-model, model/history-browser-model, model/serial-log-model
$ node scripts/build-client.mjs          # 复跑
client.js generated regions already up to date
$ node scripts/build-client.mjs          # 再复跑
client.js generated regions already up to date

$ node --test --test-isolation=none test/client-src-drift.test.mjs
ℹ tests 7  ℹ pass 7  ℹ fail 0
```

全量（`npm test`，`--test-isolation=none`，首轮交付）：

```
ℹ tests 978  ℹ pass 975  ℹ fail 3
ℹ duration_ms 103131.263223
```

3 条失败与本次改动无关，且可在基线复现：

| 失败用例 | 原因 | 基线证据 |
|---|---|---|
| `serial-cli unit: 启动宿主用的环境把 TEMP/TMP 还原成稳定目录` | WSL 下没有 Windows 的 `LOCALAPPDATA\Temp`，期望 `.../localappdata/Temp`，实际 `/tmp/.../tmp` | 改动前基线全量同样失败（确定性） |
| `serial-cli host: 启动宿主时传给它的 TEMP/TMP 是稳定目录...` | 同上 | 同上（确定性） |
| `暂停溢出：真实会话停摆到安全窗口上限...` | 5 Mbaud 下的毫秒级估算，负载敏感 | 在 `c8c248c`（未含本改动）的临时 worktree 上交替复跑，同样出现失败（当前代码 5 次中 4 次失败，基线代码同 5 次中 4 次失败） |

另有 `断流判据: 3 秒收不到任何帧...` 与上一条同为真实计时用例：最终一轮它通过，早前负载较高时当前代码与基线代码都曾失败。两条时序用例都在 host 侧，本次改动没有触碰 host 一行。

复评修复后（rebase 到 main `f2a8056`，新增 1 条「切项目后快照无 `loading` 键」用例；main 同期也带来新用例）：

```
$ node scripts/build-client.mjs          # 改 serial-log-model 后
client.js rebuilt: model/serial-log-model
$ node scripts/build-client.mjs          # 复跑
client.js generated regions already up to date

$ node --test test/loading-status-unit.test.mjs
ℹ tests 7  ℹ pass 7  ℹ fail 0

$ node --test --test-isolation=none test/client-src-drift.test.mjs
ℹ tests 7  ℹ pass 7  ℹ fail 0

$ npm test
ℹ tests 996  ℹ pass 994  ℹ fail 2
ℹ duration_ms 99578.210743
```

复评后的 2 条失败就是上表前两条 WSL TEMP 路径环境差异；两条计时用例本轮都通过。

专项回归：

```
$ node --test test/client.test.mjs test/log-viewer-ui.test.mjs test/log-viewer.test.mjs \
    test/intermittent-device.test.mjs test/port-list.test.mjs test/serial-log.test.mjs \
    test/client-src-drift.test.mjs test/client-src-isolation.test.mjs test/architecture.test.mjs
ℹ tests 151  ℹ pass 151  ℹ fail 0
```

## 八、涉及文件清单

新增：

- `test/card-kinds-unit.test.mjs`（种类 × 必需字段表驱动）
- `test/loading-status-unit.test.mjs`（加载状态机 + 切项目轻量快照回归）
- `deliverables/U-cards-loading-自测记录.md`（本文）

修改：

- `client-src/model/serial-log-model.js`：四种投影带 `kind` 并收窄字段；`portKind` 改名；SSH 草稿 `fields`；`#archiveView` 改用 `status`；`setDshSessionId` 的轻量快照改 `status: 'loading'` 并清 `error`，不再写回 `loading`
- `client-src/model/archive-viewer-model.js`：新增 `#statusOf`，快照去掉 `loading`
- `client-src/model/history-browser-model.js`：新增 `#statusOf`，删除 4 个死布尔
- `client-src/ui/cards.js`：按 `kind` 分发与判草稿；`portKind` 标签；草稿字段遍历 `card.fields`
- `client-src/ui/sheets.js`：四处加载判断改读 `status`
- `client-src/lib/no-model.js`：空历史面板补 `status: 'idle'`
- `test/client.test.mjs`、`test/history-browser-model-unit.test.mjs`：6 条断言迁移（§五）
- `client.js`：由 `node scripts/build-client.mjs` 重新生成

复用（未新增重复实现）：

- 卡片投影继续复用 `#portFor` / `#offlineDurationMs` / `#sshProfileModel`；
- 加载态复用各模型已有的私有字段（`#loading` / `#error` / `#lines` / `#eof`），只改对外出口；
- UI 复用既有 `draftField` / `draftSelect` / i18n 文案，不新增组件。

## 九、未覆盖项 / 遗留

1. **未做像素级截图对照**：可见行为由既有 UI 行为用例（fake React 渲染 → 断言 DOM props 与文本）看守，未引入浏览器截图基线。
2. **`HistoryBrowserModel` 没有 `ready-empty`**：如上文所述，SSH 记录为空时界面渲染的是归档组件自身的空内容，而不是 `recordEmpty` 文案；为了让「空」也有独立状态而改文案会违反「可见行为不变」，故该模型只有 `idle / loading / ready / error` 四态。
3. **`eof` 保留**：它是分页事实（有没有下一页），不是加载态；`ArchiveViewerModel` 的对外状态只收敛 `loading/error/空/有数据`，翻页控件与既有测试继续读 `eof`。
4. **`archiveKey`、`reconnectDelaysMs` 等非布尔字段保留**：不在「删掉不再有人读的布尔」的范围内，删除会扩大契约面。
5. **既有环境/时序失败**：见 §七（首轮 3 条；复评后 2 条），未在本次改动内修复（属于 host 侧与测试环境，超出卡片边界）。
