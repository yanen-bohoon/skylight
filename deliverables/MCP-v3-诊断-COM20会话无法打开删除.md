# 诊断报告：codex 创建的 COM20 会话「打不开也删不掉」（item 79）

- 工作区：`C:\Users\Administrator\orca\workspaces\dsh-io-workbench\kaluga`，HEAD `b17f8d5`（= `main`，开工/交回各核一次）。
- 运行中的桌面端就是主仓 `C:\Users\Administrator\Documents\projects\dsh-io-workbench` 的 `b17f8d5`（工作树干净；`client.js` 构建于 12:46，Host/壳 13:44:10 启动；`host.status` 报 `version 0.4.0 / protocol 2 / pid 13128`）。
- 只读诊断：未改代码、未提交修复、未重启/关闭任何桌面端或 Host 进程、未对真实串口调用 open/close/write/tail、未跑全量测试。
- 现场证据时间：2026-12-16 14:24–14:49（本地，UTC+8）。

## 0. 结论

**打不开**：树里那条 `codex · TEVAE 发送机 COM20`（红点）是 13:45:26 一次**打开失败**留下的投影残影（会话 id `serial-log-2`，存活 14 ms、日志为空）；Host 在失败收尾时把会话移出注册表却**没有发 `session.closed`（E7）**（`host/serial-service.js:938-945`，E7 只出现在正常关闭的 `:1392`），所以 `sessions.list` 里没有它，点击触发的 `sessions.activate` 被 Host 以 `session/not-found` 拒绝（`host/actions.js:770`、`:239-241`），而壳把 RPC 结果丢弃（`client-src/ui/tree.js:866`）→ 表现为「点了没反应 / 打不开」。

**删不掉**：树行没有删除入口（右键菜单只有重命名，`client-src/ui/tree.js:1684-1730`；行尾无 ×，`:1509`）；唯一关闭路径是终端 tab 上的 ×（`client-src/ui/panel.js:297`）→ `sessions.close`，Host 同样回 `session/not-found`（`host/actions.js:868`），日志模型把 not-found 当成功、只删本地记录（`client-src/model/serial-log-model.js:2391-2401`、`:2630-2663`）；而树只按 E7 删行（`tree.js:458-460`），这条 id 的 E7 永远不会来 → 行永远留在树里，直到重载窗口用新的 `sessions.reset` 重建。

**根因一句话**：失败打开的清理路径缺少终止事件 E7，而树是纯事件投影、且没有与 `sessions.list` 对账——两个症状是同一个缺口的两面。与 MCP 入口、项目名里的反斜杠、运行版本落后均无关。

## 1. 现场与「幽灵行」身份

### 1.1 运行中的 Host（只读 RPC）

接头文件 `%LOCALAPPDATA%\io-workbench\host-13128-3ll5eiht.json`：`pid=13128`、`url=http://127.0.0.1:61934`、`protocol=2`、`startedAt=13:44:10.875`（token 已脱敏，不落盘）。

`host.status`（14:47–14:49 复查）：`state=running`、`version=0.4.0`、`pid=13128`、`shell.attached=true`（pid 23632）、`windowOpen=true`，会话只有一条：

| id | name | project | agent / openedBy | openedAt | state / presence | path | policy |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `serial-log-4` | `TEVAE 接收机 COM19` | `D:\BHDJ\G030_TEVAE\TEVAE_ESP32` | `codex` / `agent` | 13:47:07.494 | `open` / `online`（lastSeen 14:47:34.284） | COM19 · 115200 | `intermittent`，stableId `USB\VID_303A&PID_1001&MI_00\7&…`（尾部脱敏），reconnectAttempt 1 |

`sessions.list`（root token、`client.kind=shell`）：**count = 1**，同上，`projectKey: null`（root 即 global）；`projectKey` 提示 TEVAE_ESP32 / 父级 TEVAE 时同样只有这一条。

**关键探针**（14:38，只读目标不存在即返回，无副作用）：`sessions.activate {"sessionId":"serial-log-2"}` → `{"ok":false,"error":{"code":"session/not-found","message":"No active session serial-log-2"}}`。Host 侧根本没有 COM20 会话。

### 1.2 界面现场（14:24 窗口截图）

- 项目组名：`D:\BHDJ\G030_TEVAE\TEVA...`（CSS 截断，不是拼接；见 §4.2）。
- 行 1：`codex · TEVAE 接收机 CO...`，`COM19 · 115200`，**绿点**。
- 行 2：`codex · TEVAE 发送机 CO...`，`COM20 · 115200`，**红点**（树里红点 = `state==='error'`，`client-src/ui/tree.js:1295-1300`）。
- 终端区是 COM19，琥珀条「等待设备唤醒 / 最后在线 14:21:56 / 已离线 2 分 46 秒」，底部「当前不可发送」。

### 1.3 落盘档案（`%USERPROFILE%\.dsh\storages\io-workbench\logs\d8ae523f7de407a3\`）

`d8ae523f7de407a3 = sha256("D:\BHDJ\G030_TEVAE\TEVAE_ESP32")[:16]`（与现场会话的 project 一致；另有 `8c8b52a7f76e2dd6` = 父级 `D:\BHDJ\G030_TEVAE`、`770a5f097cd8e61e` = `uncategorized`）。该目录下的全部会话：

| id | 端口 | createdAt | closedAt | 日志 | 事件面后果 |
| --- | --- | --- | --- | --- | --- |
| `serial-log-1` | COM19 | 13:44:49.341 | 13:46:02.200 | 已归档 | 正常关闭 → E7 → 行已移除 |
| **`serial-log-2`** | **COM20** | **13:45:26.275** | **13:45:26.289（14 ms）** | **`lines.ndjson` 0 字节** | **打开失败：T1→T3，未发 E7；注册表已删 → 树里的红点残影** |
| `serial-log-3` | COM19 | 13:46:02.231 | 13:47:07.428 | 已归档 | 正常关闭 → E7 |
| `serial-log-4` | COM19 | 13:47:07.494 | —（live，writer 心跳 pid 13128） | 1.57 MB，持续写入 | 在线，就是树里绿点那行 |
| `serial-log-5` | COM20 | 13:48:19.603 | 13:59:19.567 | 46 行 | 正常关闭 → E7 → 行已移除 |
| `serial-log-6` | COM20 | 14:19:41.424 | 14:20:03.307 | 13 行；首条 sys `设备重新上线，路径 COM20 → COM20`（14:19:49.768） | 间歇会话等到设备后正常关闭 → E7 → 行已移除 |

**身份判定链**（高置信）：红点要求 `state==='error'`；该目录里只有 `serial-log-2` 是失败打开（14 ms、空日志、closedAt 由失败收尾写入）；树按 `openedAt` 降序（`tree.js:299-309`），幽灵行在 `serial-log-4`（13:47:07）**下面** ⇒ 其 openedAt < 13:47:07 ⇒ 只能是 `serial-log-2`（13:45:26），不可能是 13:48 的 `serial-log-5`；localStorage 里没有 `tree-order` 键（只有 appearance / sidebar-width / expanded），不存在拖拽排序覆盖。14:38 的 activate 探针返回 not-found，与点击幽灵行的行为一致。

`serial-log-5`/`serial-log-6` 都是正常关闭（T10 → E7），所以它们的行已被树删掉；`serial-log-6` 的 sys 行还证明「间歇会话等到设备再上线」这条链路本身是工作的。**残留的只有一次失败打开。**

## 2. 「打不开」的完整链路

1. **点击**：`tree.js:863-874` `onSelect` → `void activateTreeSession(treeSeam, sessionId)`（`:866`；实现 `:397-404`，发 `sessions.activate`）→ `props.onActivate(sessionId, entry)`。动作确实发出去了，不是命中区/渲染问题。
2. **Host 拒绝**：`host/actions.js:765-781` `runSessionsActivate`，`:770` 先做 `sessionTypeOf(...) === null` 判定 → `notFound` → `:239-241` `session/not-found`。`sessions.activate` 的返回值在树里被 `void` 丢弃，**界面上没有任何错误提示**。
3. **面板兜底**：`client-src/ui/panel.js:598-621`：`openTab/activateSession` 因模型无此记录返回 false → 用树上投影 `attachSession`（`:607-615`）→ 模型 `#adopt` 建临时记录并尝试开日志流（`serial-log-model.js:1071`，Host 同样回 not-found）→ 2 s 一次的 `refreshSessions` 轮询（`:658-667`）里 `#reconcileSessions`（`:717-728`）把它删掉（只跳过 `connecting`，这条是 `error`）。用户看到的是「闪一下 / 没反应」。

一句话：不是「打开被忽略」，而是「打开的是一条 Host 已经删掉的会话」；Host 的拒绝被前端吞掉了。

## 3. 「删不掉」的完整链路

- **树上没有删除**：会话行右键菜单只有「重命名」一项（`tree.js:1684-1730`）；行尾不挂 ⋯/×（`:1509`，注释明确「关闭统一走终端 tab 上的 ×」）。所以「删除」入口本身就不在树上。
- **终端 tab 的 ×**：`panel.js:297` → `logModel.closeTab`（`serial-log-model.js:3133-3146`）→ `closeSession`（`:2363-2426`）→ RPC `sessions.close`。Host `runSessionsClose`（`host/actions.js:861-895`）在 `:868` 因投影为 null 直接 `notFound`；模型把 not-found 当成功（`:2391-2401`），只调 `#removeSession`（`:2630-2663`）删本地记录和 tab。
- **树为什么不动**：树唯一的数据源是 `/events`（`tree.js:828-844`）。删行只发生在 E7 `session.closed`（`:458-460`）或 `sessions.reset` 整体替换（`:457`）。正常关闭时 Host 在 `serial-service.js:1392` 发 E7；**失败打开这条路径没有 E7**，所以树永远收不到「删掉 `serial-log-2`」这件事。
- **树不对账**：树从不调用 `sessions.list`（只有 reset 帧里的快照），因此也无法发现「Host 里已经没有这条」。

结论：对这个 id，tab × 会「看起来成功」（tab 消失），但树行必然留下；这就是「删不掉」。唯一的现场恢复手段是**重载壳窗口**（不是重启 Host）：新的 `/events` 连接首帧 `sessions.reset` 按当前注册表重建树，只剩 `serial-log-4`，红行消失。该操作不触碰 owner 的串口会话，但本报告未执行。

## 4. Host 层状态、拒绝谓词与来源差异

### 4.1 Host 层事实

- **注册表**：没有 COM20 条目；`sessions.list` 只有 `serial-log-4`。落盘档案里有 `serial-log-2` 的 meta（`createdAt/closedAt`），但 UI 不读档案，档案不参与树/激活/关闭。
- **拒绝谓词**：`sessions.activate` = 作用域内不存在/不可见（`actions.js:770`，`sessionTypeOf` 为 null）；`sessions.close` = 投影为 null（`:868`）。`closed` 终态的「先收尾再答 not-found」特例（`:873-879`）不适用——这条根本不在注册表。
- **不涉及** closing 状态机、不涉及未决 waiter：请求在动作层就被拒了，`service.close` 都没进（`serial-service.js:1313` 之前）。
- **失败打开的迁移**：`open()` 先 `#announceOpening`（`:390-400`，state=opening）→ catch 里 `#announceError`（`:417-426`，state=error）→ `#endClosing` → `#registry.remove` → `#closeLogPersister` → `throw`（`:938-945`）。**没有 E7**。E7 只在 T10 成功关闭处（`:1392`）。
- 同一个缺口的副作用：`#publish` 只在 `session.closed` 时删 `#publishedStates`（`:268-269`），失败打开会留下一条 ~100 B 的残留（U37 §八.1 已记录，当时按有界内存泄漏处理，未评估 UI 影响）。
- **原始错误码不可考**：`%USERPROFILE%\.dsh\storages\io-workbench\ssh\host-audit.json` 里没有 `serial.open` 记录（只有 13:54/13:56 两条 `serial.flash` 对 `serial-log-5` 的 `session/not-found`）；事件流不落盘。红点证明当时是 `session.error`，具体是 port/not-found、port/busy 还是别的，无法从证据恢复——不影响本缺陷。

### 4.2 MCP 与 UI 创建的差异（问题 3）

- MCP `serial_open`（`host/mcp-face.js:115-152`）强制显式 `project`（`withProject`；`host/project-scope.js:58-63` 拒绝保留键 `uncategorized`），可选 `name`（面板显示名）、`presencePolicy`（默认 `strict`；`intermittent` 需 `stableId`）；`TOOL_ACTIONS` 映射到 `serial.open`（`mcp-face.js:290-303`），与 UI/CLI 走**同一个 dispatcher、同一个 `SerialLogService.open`**（`host/host-server.js:374-390`）。
- 来源/徽标：`originForChannel`（`host/session-origin.js:5-7`）把 cli/tool 记为 `ai`，`openedByOf`（`serial-service.js:47-48`、`:538`）映射成 `openedBy:'agent'`；agent 名（`codex`）来自注册的客户端身份；`name` 经 `registry.setName`（`:906-908`）。
- 这些差异只解释**呈现**（agent 徽标、自定义名 `TEVAE 发送机 COM20`、项目分组），**不解释缺陷**：失败收尾分支没有 MCP/UI 之分，也没有 presencePolicy 分支。
- **项目组名的反斜杠**：`projectOf(entry)` 直接用 `entry.project` 原文（`tree.js:117-120`），组名就是项目键字面量 `D:\BHDJ\G030_TEVAE\TEVAE_ESP32`，被 CSS 截断成 `...TEVA...`；现场活会话的 project 与档案哈希互证。**不是键/路径拼接，也不影响分组或打开路由**。

## 5. 与在途修复、运行版本的关系（问题 4）

- 运行中的桌面端 = 主仓 `b17f8d5`（`git status` 干净；`client.js` mtime 12:46，早于 13:44 启动；`host.status` version 0.4.0）。**运行版本不落后**：`b17f8d5` 已包含 `b861d10`（掉线会话能真正关掉）、`4b72e3d`（会话级 RPC 带调用方作用域，修复断开后自动回来）、`b5bd49d`（归档读取作用域 + 会话 RPC 测试锁）。
- 任务卡里说 `b5bd49d` 是「会话断开又自动回来」有误：那条是 `4b72e3d`；`b5bd49d` 是归档读取作用域。两者都**没有改**失败打开的收尾块；在 `b17f8d5` 上 `serial-service.js:938-945` 依然没有 E7。
- 因此本缺陷**不是构建落后**，用运行中代码即可复现；`test/session-state.test.mjs:431-437` 还以「只发 opening+error」为期望，说明该行为一直被测试固化。

## 6. 与 COM19 间歇会话的对比（问题 5）

| | `serial-log-4`（COM19，绿） | 幽灵行 `serial-log-2`（COM20，红） |
| --- | --- | --- |
| Host 注册表 | 在（`sessions.list` 唯一一条） | **不在**（打开失败即被移除） |
| 状态 | `open` / `presence online` | 事件面最后一帧 `error`，Host 已无此会话 |
| 打开策略 | `presencePolicy=intermittent` + stableId，设备缺席时等待而非报错 | 14 ms 即失败（红点），说明是默认 strict 的即时失败；档案不存 presencePolicy，无法从落盘反证 |
| 关闭 | tab × / `serial_close` → T10 → E7 → 行移除 | 无 E7；任何关闭都只得到 `session/not-found` |
| 删除缺什么 | 不缺 | 缺的是「失败打开的终止事件」，不是某个 UI 字段或策略 |

`serial-log-5`（COM20，13:48–13:59）与 `serial-log-6`（COM20 间歇，14:19–14:20）都正常关闭、行都被 E7 清掉，进一步证明：**能删掉的会话都是因为 Host 还在注册表里；幽灵行恰恰是 Host 已经删掉、但事件面没收到通知的那一条。**

## 7. 责任层

| 层 | 判定 | 依据 |
| --- | --- | --- |
| **Host（主责）** | **产品缺陷** | `serial-service.js:938-945` 移除注册表后未发 E7；事件面与注册表不一致，UI 无法自愈。U13 N1（error 会话不能重试/关闭）与 U37 §八.1（`#publishedStates` 残留）记录过同一缺口，但未评估「树残影」这个用户可见后果。 |
| 客户端树（放大） | 非根因，但放大了后果 | 纯事件投影、无 `sessions.list` 对账、无删除入口；RPC 拒绝被丢弃（`tree.js:866`），用户看不到任何错误。 |
| 客户端模型（放大/掩盖） | 非根因 | 把 `session/not-found` 当关闭成功（`serial-log-model.js:2391-2401`）——对本地收尾正确，但让 Host 的拒绝不留痕。 |
| MCP 入口 | 无关 | 与 UI 共用 `serial.open` 与同一失败收尾分支；差异只影响名称/徽标/策略。 |
| 项目键/反斜杠 | 无关 | 字面量项目键，非拼接；分组与激活路由正常。 |
| 环境/串口驱动 | 无关（打开失败本身可预期） | 缺陷在失败之后的收尾，而非打开失败本身。 |
| 运行版本 | 无关 | 运行的是 main `b17f8d5`，代码与 HEAD 一致。 |

## 8. 最小修复建议（本单不实施）

**一行修复（推荐）**：在失败打开的 catch 里，`#closeLogPersister` 之后、`throw` 之前补发 E7：

```js
// 失败打开也要给事件面一个终点：注册表已移除，不发 E7 树会永远留着 error 行。
this.#publish('session.closed', { id: sessionId, state: 'closed', closedAt: this.#now() });
```

- **为什么最小**：UI 的删行只认 E7（`tree.js:458-460`）；正常关闭的 E7 形状就是 `{id, state:'closed', closedAt}`（`serial-service.js:1392`），复用同一形状，无新字段；顺带清掉 `#publishedStates` 残留（`:268-269`）；不影响成功打开与正常关闭。
- **契约影响**：事件列表本身不变，但失败打开的事件序列由 `T1 opening → T3 error` 变为 `T1 → T3 → E7`（error 之后进 closed 终态）。这是**契约语义变更**，本单按「契约冻结」不实施；需契约 owner 评审确认后，同步改 `test/session-state.test.mjs:431-437`（现断言恰好是 `['session.opening','session.error']`）。
- **顺序**：放在 `#registry.remove` 与 `#closeLogPersister` 之后（writer 收尾不抛错），保证 E7 是这条会话在事件面的最后一帧。
- **不推荐替代方案**：把失败会话留在注册表里等用户关闭/重试（U13 N1 的另一条思路）。改动面更大（列表、投影、资源语义都要跟着变），且会让「没有端口的会话」长期占着名字与 memory。

**客户端后续（另开任务，非本单）**：
1. `sessions.activate`/`sessions.close` 返回 `session/not-found` 时，树按 id 本地删行（点击即自愈，不必重载窗口）；顺带不再丢弃 RPC 结果。
2. 树行增加「关闭」菜单项：调 `sessions.close`，not-found 时同样本地删行。只加菜单项而不做本地删行，**不能**清掉这条幽灵行（Host 不会为它发 E7）。

**给 owner 的临时缓解**：重载壳窗口（不是重启桌面端/Host，也不是重插串口）→ 新 `/events` 首帧 reset 按注册表重建树 → 红行消失；不预防下次失败打开再产生。

## 9. 验证步骤（修复后）

1. **定向测试（不 spawn 真 Host、不碰真实用户目录）**：沿用 `test/session-state.test.mjs` 的进程内 harness，`openError` 造一次失败打开，断言事件类型序列为 `['session.opening','session.error','session.closed']`，E7 的 data 为 `{id, state:'closed', closedAt}`；再断言成功打开的事件序列不变。
2. **树纯函数用例**：对 `applyTreeFrame`（`tree.js:453-489`）依次喂 `reset → opening → error → closed`，末态列表必须为空（复现当前 bug 时会残留 error 行）。
3. **真实桌面（owner，修复合入后）**：用不存在的端口（如 `COM249`）或拔掉的 COM20，经 MCP `serial_open`（strict，显式 project + name）打开 → 树先出现「打开中」再变红，随后**红行自动消失**；`sessions.list` 数量不变；此时再无法点开该行。回归：COM19 间歇会话照常在线，tab × 关闭后行正常消失。
4. 证据采集：`/events` 帧序列、树中该 id 的行数、`sessions.list` 的 id 集合。

## 10. 不确定性与需要 owner 的信息

- **原始打开错误码未知**：`host-audit.json` 不记 `serial.open`，事件不落盘；红点只能证明 `session.error`。这不影响根因与修复，但「当时 COM20 是缺失、被占用还是权限问题」无法回答。
- **幽灵行身份是推断**（档案 + 树排序 + 唯一失败 COM20 + activate 探针），不是从渲染进程内读到的：14:37 窗口已最小化（`iconic=true`，rect 160×28），DevTools 端口 9222 未监听，无法做 CDP 检查；14:24 的截图证据在最小化重拍时被覆盖。置信度高，但不是 UI 自身状态的直接快照。
- **owner 的「删除」具体操作未直接观察**：本构建的树菜单确实没有删除项；无论当时用的是右键还是 tab ×，只要没有 E7，行都不会消失。若 owner 还记得点击后的具体表现（闪一下 / 完全无反应 / 报错），可帮助确认走的是哪条兜底路径，但不改变结论。
- **`serial-log-2` 的打开策略**：档案不存 `presencePolicy`/`name`/`agent`；从 14 ms 即 error 推断为 strict 即时失败。若当时其实传了 intermittent，则说明失败另有原因（例如 stableId 解析失败），错误码同样不可考——但缺陷（缺 E7）与策略无关。
- **契约变更需 owner/契约 owner 拍板**：E7-after-T3 是事件语义变更（不是线上格式变更），本单未实施、未改测试。
