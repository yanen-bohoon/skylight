# 间歇在线串口设备适配方案

**Status:** implemented in v0.4.0. This document remains the design/rationale reference.

**对象**：发送机等“大部分时间深睡、定期唤醒、USB 原生串口随之消失/重新枚举”的设备。  
**目标**：设备离线是正常状态，不是错误；面板和 AI 会话应跨离线保持，设备重新出现后自动恢复。

## 1. 问题

当前串口插件的模型是“设备一直在线”：

- 设备消失 → transport close → session error / reconnect；
- COM 口由 Windows 重新枚举，路径可能变化；
- AI 在设备离线时 `serial_session open` 失败；
- flash 要求设备在线，设备离线时错误不够明确；
- 离线期间日志面板容易显示成故障，用户会误以为设备坏了。

发送机每 5 分钟唤醒几秒，USB 原生 CDC 在深睡时完全消失，因此必须把“离线”建模为**预期状态**。

## 2. 总体方案

引入 **presence policy**：

| 模式 | 适用设备 | 行为 |
|---|---|---|
| `strict` | 接收机、常在线开发板 | 离线即错误，不自动等待 |
| `intermittent` | 发送机、深睡节点 | 离线是正常；会话保持；设备回来自动恢复 |

`intermittent` 会话必须绑定 **stableId**，不能绑定 COM 路径。

## 3. 会话状态机

```text
connected
  ├─ transport lost / device unplugged
  ▼
waiting-device  ← 保持 session id、日志、订阅
  ├─ device reappears (stableId match)
  ▼
connecting
  ├─ success
  ▼
connected
```

烧录期间：

```text
connected → flashing → suspended
  ├─ device remains present → resume → connected
  └─ device lost → flash fails → waiting-device
```

关键点：

- `waiting-device` 不是终止状态，不销毁 session；
- 不产生 `session/not-found`；
- 不刷新页面、不要求用户重新选择端口；
- `lastSeen`、`offlineSince`、`reconnectAttempt` 进入 session info。

## 4. 设备发现与路径迁移

1. 由 `SerialPort.list()` / PnP 读取 stableId：
   - 优先序列号；
   - 其次 PnP ID；
   - 最后路径（仅 strict 模式）。
2. 设备重新出现时按 stableId 匹配，而不是旧 COM 路径。
3. 匹配成功后更新 `session.path`，保留原 session id。
4. 匹配不到时继续等待；如果出现多个相同 VID/PID 设备，进入 `ambiguous`，要求人工选择，不能猜。
5. 等待使用退避：

```text
250ms → 500ms → 1s → 2s → 5s → 上限 10s
```

禁止 1ms 空转轮询。

## 5. UI 行为

新增/调整状态：

```text
等待设备唤醒
设备离线（预期）
正在重连
已恢复
```

面板：

- 保留当前日志、过滤器、选中行；
- 显示“最后在线时间 / 已离线时长”；
- 离线期间禁止“断开/切换端口”以外的误操作；
- 烧录按钮显示原因：“设备离线，等待唤醒后才能烧录”；
- 设备恢复后自动继续，不弹错误。

日志缓冲：

- 保留离线前最后 N 行；
- 插入一条 workflow 事件：`设备离线，等待重新出现`；
- 恢复后插入：`设备重新上线，路径 COMx → COMy`；
- 不把离线期间的空档计为 dropped lines。

## 6. AI 工具行为

### 6.1 `serial_session`

新增参数：

```json
{
  "action": "open",
  "portPath": "COM18",
  "stableId": "USB\\VID_303A&PID_1001...",
  "presencePolicy": "intermittent",
  "waitForDeviceMs": 0
}
```

行为：

- 设备在线：立即返回 connected；
- 设备离线且 `waitForDeviceMs=0`：返回 `device/offline`；
- 设备离线且 `waitForDeviceMs>0`：等待设备出现，再返回；
- 当 `presencePolicy=intermittent` 时，允许创建 **pending session**（`state=waiting-device`），`status` 可见，`close` 可取消。

新增 `wait-online` 动作：

```text
serial_session wait-online --timeout 360000
```

用于等待发送机下一次唤醒。

### 6.2 `serial_log`

设备离线时：

- `tail` 返回已缓冲日志 + `state:"waiting-device"`；
- `search` 在缓冲日志中检索；
- `wait` 支持 `waitForDevice:true`，先等设备上线再等关键字；
- 不返回 `session/not-found`。

### 6.3 `serial_flash`

- 设备离线时立即返回 `device/offline`，不 suspend、不操作端口；
- 可选 `waitForDeviceMs`，先等设备上线再 plan/probe；
- 烧录期间关闭自动重连；
- 烧录中断/设备消失时明确返回 `flash/device-lost`，不无限挂起。

### 6.4 `serial_read.events`

`serial_read`（及 `/rpc serial.read`）在 `text` 之外返回 `events`，只描述本次返回的行（`events.length === lineCount`）：

- 每行事件含 `cursor`（绝对行号，与 `nextCursor` 同一空间）、`timestamp`（Host 时间 ISO-8601 UTC `Z`）、`hostTime`、`clock:"host"`、`kind`、`port`（当前会话路径，路径迁移后历史行也报当前路径；无路径为 `""`）、`source`、`text`；
- 间歇设备的工作流行归一为 presence 事件：离线行为 `kind:"offline"`，重新上线行与歧义行由生产者写入 `eventKind`（`online`/`ambiguous`，保留 `kind:"presence"` 供 UI 使用），旧的无标记 `presence` 行归一为 `event` 并保留 `detail:"presence"`，不解析文本猜语义；
- 烧录挂起行（`kind:"start"`）归一为 `suspended`，恢复行（`kind:"resume"`）归一为 `online`；
- `maxBytes` 按整行预算（`\n` 计入；首行超预算时按 UTF-8 边界截断该行并标 `truncated:true`），`maxLines` 可选且在预算前截取；`serial.snapshot` 与 `ssh.read` 不新增字段。

### 6.5 `serial_wait` 与 presence 事件日志

`serial_wait`（动作 `serial.wait`，MCP 工具 `serial_wait`）等待**既有**串口会话的 presence 事件，不创建会话；MCP 客户端要等待一个可能尚无会话的设备时，先用 `serial_open`（`presencePolicy:"intermittent"` + `stableId`）建立间歇会话，再 `serial_wait`；DSH 宿主仍可用 `serial_session wait-online`。

- 参数：`sessionId` 或 `stableId` 恰好一个；`event` ∈ `online`/`offline`/`ambiguous`/`suspended`（默认 `online`）；`afterCursor`（事件游标，可选，非负整数）；`timeoutMs`（1..60000，默认 30000）；MCP 工具另必填 `project`。
- 事件源是 `SerialSession` 的状态迁移日志（每会话保留最近 256 条，独立于日志行）：`connected`→`online`；`waiting-device`/`reconnecting`/`error`→`offline`；`ambiguous`→`ambiguous`；`flashing`/`resuming`→`suspended`；`connecting` 无事件；`disconnected` 结束等待（`session/closed`，`details.status:"session-closed"`）。只有 presence 变化才追加事件，记录事件不写文本行、不影响 `lines.ndjson`/UI/缓冲；`closing` 期间不新记事件。
- 每个事件含 `cursor`（事件游标，从 1 起，与 `serial_read` 行游标不同命名空间）、`type`、`timestamp`/`hostTime`/`clock:"host"`、`port`、`state`、`presence`、`reason`、`lineCursor`（事件发生时 `stats.totalLines + 1`，仅供排障）。
- `afterCursor` 省略：当前 presence 已匹配时返回 `status:"current"`（带 `observedAt`，无 `event` 字段、不消费事件游标）；当前未匹配则等下一次进入目标 presence；给定 `afterCursor` 时仍只认严格更大的匹配事件，先扫保留窗口再等未来；早于保留窗口返回 `session/cursor-expired`（`details.oldestCursor`），超出当前事件游标返回 `session/validation-failed`。
- 四种结局可区分：`ok:true,status:"current"`（仅当前态命中，带 `observedAt`）；`ok:true,status:"event"`（真实迁移，`timestamp` 为事件记录时间，不是调用时间）；`ok:true,status:"timeout",timeout:true`；`isError:true` 的 `session/closed`。其余错误分支保持不变：等待期间进入 `ambiguous` 且目标不是 `ambiguous` 返回 `device/ambiguous`；`stableId` 多匹配返回 `device/ambiguous`，未命中/跨项目返回 `session/not-found`；abort 返回 `session/aborted`。
- 并发多个 waiter 各自独立计时/清理，timer `unref()`；关闭或断开时所有 waiter 立即以 `session/closed` 结束，不悬挂。
- 项目隔离：`sessionId`/`stableId` 查找都带令牌绑定的项目 scope；跨项目 id 视为 `session/not-found`。

## 7. 配置

新增 profile/session 选项：

```text
presencePolicy: strict | intermittent
absenceTimeoutMs: 0 = 无限等待，>0 = 超时后转 error
reconnectDelaysMs: [250,500,1000,2000,5000,10000]
waitForDeviceMs: open/flash 用
```

默认：

- 接收机/桥接板：`strict`
- USB 原生 ESP32 发送机：由用户选择 `intermittent`
- 不能仅凭 VID/PID 自动判断某设备一定间歇；显式配置更安全。

## 8. 实施拆分

1. **Session 状态机**
   - `waiting-device`、`lastSeen`、`offlineSince`、`reconnectAttempt`
   - 保留 buffer / subscribers / session id
2. **StableId 路径迁移**
   - 设备重新出现后更新 path
3. **Pending session**
   - 允许 offline 时 open，状态为 waiting-device
4. **AI 工具**
   - `serial_session wait-online`
   - `serial_log` state-aware
   - `serial_flash device/offline`
5. **UI**
   - 等待设备状态、离线时长、恢复事件
6. **测试**
   - 模拟 transport loss / port list 变化 / 同 VID PID 多设备

## 9. 验收标准

| 场景 | 通过标准 |
|---|---|
| 发送机深睡 USB 消失 | 面板显示“等待设备”，不显示错误终态 |
| 5分钟后重新枚举同 COM | 同一 session 自动恢复，日志连续 |
| 重新枚举不同 COM | stableId 匹配，session.path 更新 |
| 离线期间 AI tail/search | 返回缓冲日志，不报 not-found |
| 离线期间 AI wait | 等到下一次上线后匹配关键字（`serial_log wait`）；`serial_wait` 按 presence 事件等待 `online`/`offline`/`ambiguous`/`suspended` |
| 离线时发起 flash | 立即 `device/offline`，不挂起 |
| 烧录中设备断开 | `flash/device-lost`，面板保留会话 |
| 多个相同设备 | `ambiguous`，不自动选错 |
| 长时间离线 | 无 busy loop，CPU/网络稳定 |

## 10. 不做的事

- 不根据“离线时长”自动判断设备是否损坏；
- 不在多个相同设备中自动猜测；
- 不把发送机深睡误报为错误；
- 不对离线设备执行 flash/erase；
- 不无限保留已关闭会话。

## 11. 推荐默认策略

接收机：`strict` + autoReconnect 可关闭。  
发送机：`intermittent` + stableId + 无限等待 + 退避重连。  
AI 测试发送机时使用 `wait-online`，不要反复 `open` 轮询。

## 12. 实时验证 2026-12-05

已通过：

- `npm test`：**323/323 passed**
- `serial_session open COM18`（`intermittent` + stableId）：**PASS**
  - state=`connected`
  - stableId 保留
  - lastSeen 更新
- 离线 pending session（不存在的 COM21 + fake stableId）：**PASS**
  - `state=waiting-device`
  - `tail/search` 不返回 not-found，返回旧缓冲和 `state`
  - `waitForDevice` 正常超时
  - `serial_flash` 立即返回 `device/offline`
- AI 自主连接、`serial_log tail/search/wait`：**PASS**

未完成：

- 真实设备拔出/重新枚举后的自动恢复；
- COM 路径迁移（如 COM18 → COM21）；
- 多个相同 stableId 设备进入 `ambiguous`。

停止原因：当前接收机连接正常但无法进行物理拔出/重新上电；发送机未接入 USB。以上三项需要现场拔插/第二台同型号设备才能验证。