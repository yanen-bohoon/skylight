# MCP 工具面：17 个工具的参数、返回与错误码

本文是 MCP 工具面的**说明文档**。工具名、参数名、必填、枚举与默认值的唯一契约仍在
`host/mcp-face.js` 的 `TOOLS` 表；本文只把工具描述里放不下的长流程、完整字段与错误码集中到一处，
不改变任何 schema。每条工具描述只保留「一句话职责 + 关键限制 + 一个最小示例」，完整细节在这里。

- MCP 协议版本：`2024-11-05` / `2025-03-26` / `2025-06-18`（初始化时回落到最新）
- 主机协议：`PROTOCOL_VERSION` 3 + `DEV_SESSION_MODEL_VERSION` 1（发现/代理握手同时校验两者）
- `SERVER_INFO`：`{ name: "skylight", version: MCP_SERVER_VERSION }`（当前 0.3.0）
- 工具面共 17 个工具（12 既有 + v2.0 五工具），顺序即 `tools/list` 顺序
- stdio 代理（`mcp/proxy.mjs`）与主机 `POST /mcp` 交出同一份 `TOOLS`

## 目录

1. [通用约定](#通用约定)
2. [工具总览](#工具总览)
3. [工具详解](#工具详解)
   - [serial_status](#serial_status)
   - [serial_list](#serial_list)
   - [serial_open](#serial_open)
   - [serial_write](#serial_write)
   - [serial_read](#serial_read)
   - [serial_close](#serial_close)
   - [ssh_open](#ssh_open)
   - [ssh_exec](#ssh_exec)
   - [ssh_close](#ssh_close)
   - [serial_flash](#serial_flash)
   - [serial_wait](#serial_wait)
   - [serial_raw_read](#serial_raw_read)
4. [典型流程](#典型流程)
5. [错误码总表](#错误码总表)

## 通用约定

### 显式 `project`

每个工具都**必填** `project`（字符串）：调用方要操作的项目键。Host 按**字面比较**，不做路径规范化、
不做大小写折叠、不做 `~`/相对路径展开；同一个项目在面板、`serial_list` 和工具调用里必须是同一个字符串。
stdio 代理拿它去换项目级令牌，主机再用令牌绑定关系校验，`project` 不匹配或缺失会被拒。

以下规则对所有工具一致：

- `project` 是 `inputSchema.properties` 的第一项，也是 `required` 的第一项。
- 空串、纯空白、超长（>512）、`__proto__` / `constructor` / `prototype` 等保留键会被工具层拒绝。
- 身份字段 `projectKey` / `agent` / `scope` **不是**工具参数；即使传了也不会透传到 `/rpc`。

### 游标

`serial_read.cursor` 与 `serial_read.nextCursor` 是**不透明**的行游标：把上一次的 `nextCursor`
原样作为下一次的 `cursor` 传回，只取新行；不要解析、比较或用其它工具的游标代替。
`serial_list.cursor/nextCursor`、`serial_read.eventCursor/events.nextCursor` 是另一套持久会话分页游标
（分别对应持久会话/主题页、轮次页、单轮事件页），同样不透明且只能原样回传到同一类查询；不要与行游标混用。
`serial_wait.afterCursor` 是另一套 presence 事件游标，只能来自 `serial_wait` 的 `event.cursor`。
`serial_wait` 的 `event:"line"` 改用**行游标** `afterCursor`（同样来自 `serial_read`/`serial_wait`
的 `nextCursor` 或 `line.cursor`/`event.lineCursor`）；`serial_read.offsetBytes` 是归档字节偏移，
来自证据引用 `evidenceRefs[].offsetBytes`，不是行游标也不用于活跃会话分页。

### 跨周期证据（DeviceTimeline）

Host 为每个 `{projectKey, 强稳定身份}` 维护一条只追加、有界、持久化的设备时间线
（`dataDir` 下的 `device-timeline.json` 文档槽位），不按 COM 号建键，也不跨项目共享。
事件 `seq` 是跨设备全局单调游标，用于 `serial_status` 报告的 `sinceSeq` 增量读取。
事件种类为 `online`/`offline`/`migrated`/`boot`/`flash`/`reset`/`ambiguous`/`gap`/`session-closed`，
`validity` 为 `observed`/`unverified`/`ambiguous`/`expired`。保留窗口默认 30 天、每设备最多 500 条、
最多 64 台设备；过期/截断/淘汰会显式反映为 `expired`、`truncated`、`earliestSeq`、`expiredThroughSeq`，
不会被伪装成完整历史。缺启动日志、丢行、目录枚举缺口、身份歧义、未确认烧录结果都作为显式缺口或
`unverified` 项保留（`verified:false`），不计作成功。证据引用统一为 `log`/`raw` 单形状（`evidenceRefs[]`）：`log` 含
`archiveId`/`channelId`/`sessionId`/`source`/`lineCursor`/`offsetBytes`/`length`/`sha256`/`at`，
`raw` 含 `archiveId`/`channelId`/`sessionId`/`source`/`byteOffset`/`length`/`sha256`/`at`，**不含宿主路径**；
`raw.byteOffset` 是该行首字符在逻辑 RX 字节流中的起始偏移（旧双形状字段已删除），
只在 raw 可用且无 raw 丢块时给出。启动证据判据只认 ROM/引导器行首标记（`ESP-ROM:`、`rst:0x`、`configsip:`、`ESP-IDF v…`）、
`RX ready`、`boot`/`bootloader` 标签行或行首 `boot: <启动阶段>`，普通应用日志正文提到 `boot:`/`ESP-IDF`
不算启动证据。时间线文档损坏或版本不符时读取/写入报错（`timeline/corrupt`/`timeline/version-mismatch`），
绝不静默当空文档覆盖。时间线随 Host 注入时钟记录并落盘，Host 重启后仍可读。

### 返回与错误信封

成功时 `content[0].text` 是 JSON：

```json
{ "ok": true, "...": "工具各自的结果字段" }
```

失败时同一位置是：

```json
{ "ok": false, "error": { "code": "session/not-found", "message": "...", "details": { } } }
```

同时 MCP 结果带 `isError: true`。`details` 只在存在时出现。工具层参数校验失败统一用
`tool/invalid-arguments`；未知工具是 JSON-RPC `-32602`，未知方法是 `-32601`。

### Host 未运行

`serial_status` 等调用在 Host 未运行时返回 `isError`，错误码 `host-not-running`。
stdio 代理可能**自动拉起一次** Host；拉起失败对外统一为 `host-launch-failed`
（主机内部的 `host/start-failed`、`host/start-timeout` 都映射到它）。令牌不对是
`host-unauthorized`。如果看到 `host-launch-failed`，应告知用户并等待决定，不要反复重试。

### 错误码映射

MCP 面只改三个主机码（见 `host/mcp-face.js` 的 `ERROR_CODE_MAP`）：

| 主机码 | MCP 面码 |
|---|---|
| `host/start-failed` | `host-launch-failed` |
| `host/start-timeout` | `host-launch-failed` |
| `host/unauthorized` | `host-unauthorized` |

其余主机域码（`session/*`、`port/*`、`device/*`、`ssh/*`、`terminal/*`、`flash/*`、`logs/*`、
`tool/*`）原样透传。

## 工具总览

| 工具 | 主机动作 | 职责 | 写操作 |
|---|---|---|---|
| `serial_status` | `host.status` | 宿主状态 + 本项目会话列表；带报告参数时返回跨周期证据报告 | 否 |
| `serial_list` | `sessions.list` | 本项目串口/SSH 会话列表 | 否 |
| `serial_open` | `serial.open` | 打开串口会话（与人类面板共享） | 是 |
| `serial_write` | `serial.write` | 向串口会话写文本 | 是 |
| `serial_read` | `serial.read` | 按游标读行 + `events` + `raw` 摘要；可按 `offsetBytes` 读归档 | 否 |
| `serial_close` | `sessions.close` | 关闭串口会话并交还端口 | 是 |
| `ssh_open` | `ssh.open` | 打开 SSH 登录终端会话 | 是 |
| `ssh_exec` | `ssh.exec` | 在 SSH 会话里执行一条命令 | 是 |
| `ssh_close` | `sessions.close` | 关闭 SSH 会话 | 是 |
| `serial_flash` | `serial.flash` | probe / plan / flash / erase / reset / history | 是 |
| `serial_wait` | `serial.wait` | 等既有串口会话的 presence 事件或关键字行 | 否 |
| `serial_raw_read` | `serial.raw.read` | 按文件偏移分页读原始 RX 字节 | 否 |

所有工具都只操作 **Host 会话**，与人类面板共享同一份会话、日志与端口；**永不打开第二个 COM 句柄**。

## 工具详解

### serial_status

报告 Host 是否在运行，以及本项目持有的串口/SSH 会话。**不传报告参数时返回形状保持不变**
（`{host, sessions}`）；传了任一报告参数时改为返回本项目的**只读跨周期证据报告**。

**参数（基础）**

| 名字 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `project` | string | 是 | 项目键，逐字匹配 |

**参数（跨周期报告；任一出现即启用）**

| 名字 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `deviceId` / `stableId` | string | 否 | 强稳定身份（不能是 COM 端口）；可重复给多个身份，去重后最多 8 台 |
| `stableIds` | string[] | 否 | 1..8 个强稳定身份（与上两项合并去重） |
| `from` / `to` | string/integer | 否 | ISO 时间或非负毫秒时间戳（含端点）；`from` 不能晚于 `to` |
| `sinceSeq` | integer | 否 | 只取 `seq > sinceSeq` 的新增事件（把上次报告的 `newestSeq` 原样传回）；`≥0` |
| `sinceCursor` | integer | 否 | `sinceSeq` 的别名；两者同给时必须相等 |
| `verifyEvidence` | boolean | 否 | 只读核验报告中 evidenceRef 的归档摘要/缺口（写入 `evidenceCheck` 与 `anomalies`） |
| `expectedFirmwareSha256` | string | 否 | 64 位十六进制 SHA-256；与该值不符的 FlashRecord 进 `unverified[].reasons:["wrong-elf"]` |

不给身份过滤时选取本项目时间线中所有已知设备（按 `projectKey` 隔离）。报告只读时间线与持久
`FlashRecord`，**零传输、零目录枚举、零进程调用**，不创建/打开会话，也不写设备。一次最多 8 台；
请求身份在项目内无时间线记录时仍返回该设备的空报告（空 `events`、零计数、`earliestSeq:null`），不报错。

**返回（基础，未传报告参数）**

```json
{
  "ok": true,
  "host": {
    "state": "running",
    "pid": 12345,
    "startedAt": 1730000000000,
    "protocol": 3,
    "devSessionModelVersion": 1,
    "version": "0.4.0",
    "shell": { "attached": true, "pid": 23456, "windowOpen": true }
  },
  "sessions": [ { "id": "serial-1", "sessionType": "serial", "kind": "native", "...": "会话投影" } ]
}
```

**返回（单设备报告）**

```json
{
  "ok": true,
  "asOf": "2025-03-10T08:00:00.000Z",
  "newestSeq": 42,
  "device": { "projectKey": "demo", "deviceId": "USB\\VID_303A&PID_1001\\X", "stableId": "USB\\VID_303A&PID_1001\\X" },
  "cycles": {
    "complete": 1, "wakeups": 2, "gaps": 1, "incomplete": 1,
    "items": [
      { "index": 1, "bootEpoch": 1, "onlineAt": "...", "onlineSeq": 3, "offlineAt": "...", "offlineSeq": 8,
        "boot": true, "gap": false, "ambiguous": false, "complete": true, "reason": null,
        "gapReasons": [], "bootEvidenceRefs": [], "evidenceRefs": [] }
    ]
  },
  "flashes": [ { "flashId": "flash-1", "outcome": "succeeded", "firmware": { "...": "..." } } ],
  "firmware": [ { "flashId": "flash-1", "outcome": "succeeded", "verified": true, "recordedAt": "...", "...": "固件指纹" } ],
  "unverified": [ { "kind": "gap", "seq": 7, "reason": "dropped-lines", "verified": false, "evidenceRefs": [] } ],
  "truncated": false,
  "expired": false,
  "earliestSeq": 1,
  "expiredThroughSeq": null,
  "evidenceRefs": [ { "kind": "log", "archiveId": "arc_...", "channelId": "serial-1:serial", "sessionId": "serial-1", "source": "serial", "lineCursor": 12, "offsetBytes": 512, "length": 96, "sha256": "...", "at": "..." },
                    { "kind": "raw", "archiveId": "arc_...", "channelId": "serial-1:serial", "sessionId": "serial-1", "source": "serial", "byteOffset": 0, "length": 12, "sha256": "...", "at": "..." } ],
  "evidenceRefsTruncated": false,
  "flashesTruncated": false,
  "events": [ { "seq": 1, "at": "...", "kind": "online", "validity": "observed", "...": "..." } ],
  "gaps": [ { "seq": 7, "at": "...", "until": "...", "reason": "dropped-lines", "open": false } ]
}
```

- `cycles.items` 由在线段（`online` / 真实离线后的 `migrated`）→ 启动/深睡证据 → `offline` 推导，
  **`cycles.wakeups` 只统计有设备侧深睡证据的真实深睡唤醒**：同一设备时间线（允许端口迁移）观测到
  `sleep-enter`（设备明确进入深睡的 RX 日志，如 `I (2900) deep_sleep: Entering deep sleep for 300 seconds`）
  之后发生物理 `offline`，随后重新上线（同端口或迁移到新端口）并观测到 `wake-boot`
  （`rst:0x5 (...DEEPSLEEP_RESET...)` 或明确的 `wakeup from deep sleep`）时，才计 1 次 wakeup 并确认该周期。
  首次连接、普通拔插、物理断线、USB 重枚举/换 COM 迁移、烧录挂起恢复、烧录复位/独立 reset 仅凭离线或时长
  不得计 `wakeups`；`online`/`migrated` 事件自身的 `details.wakeup` 恒为 `false`，只是连接段标记。
  `sleep-enter`/`wake-boot` 事件各带统一 `log`/`raw` `evidenceRefs`（`archiveId`/`channelId`/`sessionId`/`source`/偏移/`length`/`sha256`/`at`，旧双形状字段已删除）。
  重连 `open()`/`setSignals()` 窗口（早于会话 `connected` 状态）到达的 ROM 唤醒横幅会先投递新代次
  `state:'connected'`（`presence:'online'`）再投递窗口内缓存的数据帧，使 `wake-boot` 落在新 `bootEpoch` 的
  `online`/`migrated` 之后；证据层同时把 `presence:'offline'` 与 `presence:'session-closed'` 窗口的启动/深睡行先暂存
  （按 `sessionId`/`generation`/`attempt` 归属校验，初开 `waitForDeviceMs` 重试与重连的失败尝试行不残留、异会话不残留），
  并在 `online`/`migrated` 后按新 `bootEpoch` 补记。会话切换（`sessionId` 变化或 `session-closed` 后新会话打开）时重置
  该设备证据运行时状态，新会话 `open()` 窗口的启动行按新会话/新代次落 `boot`/`wake-boot`，不写旧 `bootEpoch`、不被旧
  `bootRecordedForEpoch` 吞掉。周期推导对持久化序列中排在紧邻重连 `online`/`migrated` 之前的 `wake-boot`
  （前一序列为 `sleep-enter` 后的 `offline`）兜底确认一次，但 `wake-boot` 与前置 `offline` 之间出现任何边界/中断事件
  （`session-closed`/`sleep-enter`/`reset`/额外 `offline`/`gap`/`ambiguous` 等）即丢弃不暂存：跨额外断线/重连/reset/边界
  不偷接。`sleep-enter` 是显式边界，会清空尚未确认的 `wake-boot` 暂存并收口等待唤醒的周期。
  `physicalSleep` 只由设备侧深睡证据推导（本在线段观测到 `sleep-enter` 日志才为 `true`，普通拔插/断线为
  `false`），非物理离线（`nonPhysicalOffline:true`，如烧录窗口中止恢复）以 `non-physical-offline` 收束。
  只有 `sleep-enter` 缺 `wake-boot`、只有 `wake-boot` 缺 `sleep-enter`、或完全无设备侧证据时不增加
  `wakeups`、周期不 `complete`，并在 `unverified`（`kind:"deep-sleep"`）列明原因
  `missing-wake-boot-evidence` / `missing-sleep-enter-evidence` / `no-deep-sleep-evidence`。
  烧录挂起恢复不产生新 `online`；端口迁移只记 `migrated`（`startKind:"migration"`），不吞掉同一设备此前
  `sleep-enter` + `offline` 证据与随后 `wake-boot` 的真实唤醒计数，也不产生 `reason:"missing-offline"` 伪周期。
  `reset` 以 `reset-boundary` 收束前段并开启 `startKind:"reset-restart"` 重启段（`bootEpoch` 只推进一次，
  随后的 `boot` 与 `reset` 共享同一 `bootEpoch`），同样不计深睡唤醒；`resetAfter:"hard"` 的
  `flash` 事件先于 `reset`/`boot` 落盘并与 `reset.bootEpoch` 关联 `flashId`。`session-closed` 是宿主观测
  边界（闭合当前活动段时 `observationBoundary:true`、`reason:"session-closed"`、`offlineAt:null`），不算完整睡眠周期；
  若睡眠周期已由物理 `offline` 闭合而仍在等待 `wake-boot`，`session-closed` 同样收口该等待状态，之后新会话的
  `wake-boot` 不得跨 `session-closed` 确认旧周期或置 `complete`，旧周期保持 `reason:"missing-wake-boot-evidence"`；
  新会话 `online`/`migrated` 推进新 `bootEpoch` 并开启新的在线段。观测末仍保持打开的周期如实标 `open:true`（`complete:false`），不伪造离线。周期 `complete:true` 需同时满足：
  已确认的设备侧深睡唤醒、完整启动日志（`boot:true`）、真实物理 `offline`、无覆盖周期的 `gap`/`ambiguous`、
  非观测/复位边界；缺 `boot`、缺口（`gap`）、歧义（`ambiguous`）、缺深睡证据时 `complete:false` 并带 `reason`。
  catalog 扫描失败 gap（`catalog-scan-failed`）按区间（`startSeq`/闭合 `seq` 或 open）覆盖其间闭合或进行的周期，
  即使 gap 在离线之后才闭合、或随后重连/迁移，被覆盖周期仍保持 `complete:false` 并列入 `unverified`；
  gap 只由下一次成功扫描闭合，普通日志行或迁移事件不提前闭合。启动日志被截断/省略行/不完整
  （即使没有 dropped 帧）必须落 `gap`（`reason:"boot-log-gap"`）且对应 `boot` 记 `validity:"unverified"`，
  受影响周期 `complete:false`，不得计入 `cycles.complete`。`unverified` 项永远 `verified:false`，覆盖
  unknown/未通过校验/指纹不明的烧录、缺口、歧义、未观察事件、缺启动证据或深睡证据不完整的周期；未知烧录结果不会被计入成功。
- `flashes` 保留同一固件 SHA 的多次烧录，也保留不同 SHA 的记录；`firmware` 来自持久
  `FlashRecord.firmware`，同 SHA 多烧各自成项并带 `flashId`/`outcome`/`verified`/`recordedAt`。
- 证据引用是统一 `log`/`raw` 单形状（`archiveId`/`channelId`/`sessionId`/`source`/偏移/`length`/`sha256`/`at`），不含宿主路径；
  `log` 用 `lineCursor`/`offsetBytes`（`serial_read(offsetBytes: logRef.offsetBytes)` 可读回归档行核验），
  `raw` 用逻辑 RX 流偏移 `byteOffset`（无缺口时与 `serial_raw_read.byteOffset`
  的文件偏移一致，有缺口时走 `evidenceRef` 解析区间，不给错误坐标）。
- `truncated:true` 表示请求的 `sinceSeq` 早于或等于已过期边界（`expiredThroughSeq`），历史不完整；
  `expired:true` 表示保留窗口内已有事件过期（`expiredCount > 0`）。两者都如实返回，不伪装完整。
- `events` 已按 `from`/`to`/`sinceSeq` 过滤；带过滤时 `flashes` 只保留事件仍在结果中的那些 `flashId`，
  无过滤时保留该设备持久 `FlashRecord` 的全部（上限 200 条）；`flashesTruncated:true` 按查询范围统计总数与
  返回数——持久 `FlashRecord` 超过 200 条（存储层 `total`/`truncated` 已截断或过滤后仍超上限）时真实置位，
  不会因 `list(limit:200)` 恒为 `false`；`evidenceRefs` 上限 512 条，超限时 `evidenceRefsTruncated:true`。
  时间线事件种类含 `online`/`offline`/`migrated`/`boot`/`sleep-enter`/`wake-boot`/`flash`/`reset`/`ambiguous`/`gap`/`session-closed`。
- `query` 只读不写盘：保留期/容量裁剪只在写入（append）时落盘。
- 时间线在 Host 重启后仍可读；`asOf` 是本次报告的 Host 观测时刻。

**返回（多设备报告，2..8 台）**

```json
{ "ok": true, "asOf": "...", "newestSeq": 42, "devices": [ { "...": "单设备报告" } ],
  "truncated": false, "expired": false }
```

**错误**：`host-not-running`、`host-launch-failed`、`host-unauthorized`、`session/scope-required`；
MCP 工具层 schema 违规（如 `stableIds` 超过 8 个、类型/下限不符、负 `sinceSeq`/`sinceCursor`）为
`tool/invalid-arguments`；动作层对弱身份/COM 端口、身份超过 8 个、时间格式错误或 `from > to`、
`sinceSeq`/`sinceCursor` 冲突返回 `session/validation-failed`，其他失败为 `host/internal`。

**示例**

```json
serial_status({ "project": "demo" })
serial_status({ "project": "demo", "deviceId": "USB\\VID_303A&PID_1001\\X" })
serial_status({ "project": "demo", "stableIds": ["USB\\VID_303A&PID_1001\\X", "USB\\VID_303A&PID_1002\\Y"], "sinceSeq": 10 })
```

### serial_list

列出本项目的串口与 SSH 会话（与人类面板看到的一致）。想复用已有会话时，从这里取会话 `id` 作为 `devSessionId`，
不要重新打开端口。

**参数**

| 名字 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `project` | string | 是 | 项目键，逐字匹配 |
| `groupByWorkspace` | boolean | 否 | 为 `true` 时按单卡工作区聚合通道（`workspaces[]`） |
| `devSessionId` | string | 否 | 持久会话/主题 id；给出时改为分页读取该会话的轮次摘要（最新在前） |
| `cursor` | string | 否 | 不透明分页游标：持久会话/主题页或 `devSessionId` 轮次页的 `nextCursor` |
| `limit` | integer | 否 | 分页大小 1..200（持久会话/主题页缺省 50，轮次页缺省 20） |

- **持久会话/主题分页**：不带 `devSessionId` 时在原有 `sessions` 之外仍返回 `persistentSessions` 卡列表；
  给出 `cursor` 或 `limit` 时按稳定快照游标分页，响应额外带 `total`/`persistentTotal`、`limit`、
  `nextCursor`、`hasMore`，`persistentSessions` 为当前页。翻页期间新建的会话不会让旧游标重复或跳过旧项；
  旧游标的 `total`/`persistentTotal` 只统计该游标快照上界内的会话，新增会话需重新从头页查询才计入。
  游标由服务端签名并绑定 kind、项目作用域与快照边界；改写字段、跨项目或伪造游标返回
  `session/validation-failed`。
- **持久轮次分页**：给出 `devSessionId` 时返回 Host 同形的
  `{devSessionId,projectKey,topicId,topicName,isDefault,total,offset,limit,rounds,nextCursor,hasMore}`，
  只含轮次摘要（不内联事件/归档）；翻页期间追加的新轮次不会插入旧游标的后续页。
  游标绑定项目、会话与真实轮次边界，改写/错绑返回 `session/validation-failed`。
  `devSessionId` 不能与 `groupByWorkspace` 同用。

**返回**

```json
{ "ok": true, "projectKey": "demo", "sessions": [ { "id": "serial-1", "active": true, "...": "..." } ] }
```

`projectKey` 是令牌实际绑定的项目；壳的全局令牌下为 `null`。

**错误**：`session/list-failed`、`session/scope-required`、`session/not-found`（轮次查询会话不存在或不可见）、
`session/validation-failed`（游标无效/跨项目/参数组合非法）、`session/persistent-unavailable`。

**示例**

```json
serial_list({ "project": "demo" })
```

### serial_open

打开或复用唯一的持久串口会话，与人类面板共享同一个句柄。设备离线时会话仍保留，Host 自动恢复；主动 close 才停止重连。Agent 不需要选择在线策略。

**参数**

| 名字 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `project` | string | 是 | — | 项目键，逐字匹配 |
| `port` | string | 条件 | — | 端口路径，如 `"COM3"`；`port` 与 `stableId` 至少给一个 |
| `baudRate` | integer | 是 | — | 波特率，如 `115200` |
| `dataBits` | integer | 否 | 8 | 枚举 `5/6/7/8` |
| `stopBits` | integer | 否 | 1 | 枚举 `1/2` |
| `parity` | string | 否 | `"none"` | 枚举 `none/even/odd/mark/space` |
| `name` | string | 否 | — | 面板显示名，trim 后 1–40 字符；省略用默认名 |
| `stableId` | string | 条件 | — | 稳定设备身份（PnP id / 序列号），用于复用会话与跨 COM 号自动恢复；身份与端口必须双向唯一，身份不明或冲突时禁止自动接管。身份按来源比较：PnP id 不区分大小写（规范为大写），序列号精确区分大小写 |
| `workspaceDevSessionId` | string | 否 | 挂入同项目已存在的工作区（单卡多通道）；跨项目/不存在一律拒绝 |
| `targetDeviceId` | string | 否 | 显式目标板卡逻辑身份（确认后的 target；与 stableId 分列） |

**返回**

```json
{ "ok": true, "session": { "id": "serial-1", "sessionType": "serial", "path": "COM3", "...": "..." }, "warnings": [] }
```

`warnings` 在本版本恒为 `[]`（字段不消失，`warnings.length === 0` 表示参数已生效）。

**错误**：`port/busy`、`port/not-found`、`device/offline`、`device/ambiguous`、
`session/open-failed`、`session/validation-failed`。

**示例**

```json
serial_open({ "project": "demo", "port": "COM3", "baudRate": 115200 })
serial_open({ "project": "demo", "baudRate": 115200, "stableId": "USB\\VID_303A&PID_1001\\X" })
```

### serial_write

向已打开的串口会话写文本；人类面板会看到这条 agent 输入。CR/LF 由调用方自己拼。

**参数**

| 名字 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `project` | string | 是 | 项目键，逐字匹配 |
| `devSessionId` | string | 是 | `serial_open` 返回的会话 id |
| `text` | string | 是 | 要写的 UTF-8 文本，如 `"help\r\n"` |

**返回**

```json
{ "ok": true, "sessionId": "serial-1", "bytesWritten": 6 }
```

**错误**：`session/not-found`、`session/validation-failed`、`session/write-failed`。

**示例**

```json
serial_write({ "project": "demo", "devSessionId": "serial-1", "text": "help\r\n" })
```

### serial_read

按不透明游标读取会话行；返回文本、归一化事件与原始字节摘要。给出 `offsetBytes` 时改为
**按字节偏移分页读取该会话的持久日志归档**（活跃或已关闭会话均可，只读归档，不碰传输）。

**参数**

| 名字 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `project` | string | 是 | — | 项目键，逐字匹配 |
| `devSessionId` | string | 是 | — | 会话 id |
| `cursor` | integer | 否 | — | 上一次的 `nextCursor`；省略表示读取全部保留行 |
| `maxBytes` | integer | 否 | 8192 | 整行字节预算，1..1048576；归档模式同样作为页大小 |
| `maxLines` | integer | 否 | — | 最多返回行数（>0），先于 `maxBytes` 生效；仅活跃会话行模式 |
| `waitMs` | integer | 否 | 0 | 无新行时最多等待多久，0..30000；仅活跃会话行模式 |
| `include` | string | 否 | `"both"` | `"both"` / `"text"` / `"events"`；仅活跃会话行模式 |
| `offsetBytes` | integer | 否 | — | 非负归档字节偏移（来自事件 `evidenceRefs[].offsetBytes`）；给了即走归档分页分支；`roundId` 模式作为归档页偏移 |
| `roundId` | string | 否 | — | 持久轮次 id；给出时 `devSessionId` 为持久会话/主题 id，按轮懒加载该轮时间线（不读活跃行） |
| `eventCursor` | string | 否 | — | 单轮事件页不透明游标（来自 `events.nextCursor`）；只能与 `roundId` 同用 |
| `eventLimit` | integer | 否 | 50 | 单轮事件页大小 1..200；只能与 `roundId` 同用 |

`maxBytes` 按整行预算（换行计入）：从第一行起返回完整行，下一行会超预算就停；**第一行自身超预算**时
按 UTF-8 边界截断该行并标 `truncated: true`，保证调用方拿到一行且游标前进。活跃行模式与归档模式缺省
同为 8192；`maxBytes` 非整数、`< 1` 或 `> 1048576` 在 MCP 工具层返回 `tool/invalid-arguments`。

**返回**

```json
{
  "ok": true,
  "text": "line1\nline2",
  "nextCursor": 43,
  "lineCount": 2,
  "totalLines": 42,
  "dropped": 0,
  "events": [
    { "cursor": 42, "timestamp": "2025-03-10T08:00:00.000Z", "hostTime": 1741593600000, "clock": "host",
      "kind": "rx", "port": "COM3", "source": "device", "text": "line2" }
  ],
  "raw": { "available": true, "fileRef": "raw://serial-1/raw.bin", "streamBytes": 0, "persistedBytes": 0,
           "lostBytes": 0, "lostChunks": 0, "gaps": [] }
}
```

- `events.length === lineCount`；`events[].cursor` 是绝对行游标。
- `kind`：`rx` / `tx` / `flash` / `online` / `offline` / `ambiguous` / `suspended` / `event`。
- `raw` 不可用时只有 `{ "available": false, "reason": "..." }`。
- `include: "text"` 去掉 `events`；`include: "events"` 去掉顶层 `text`（`events[].text` 仍带每行文本）；
  缺省 `"both"` 与旧回包逐字节相同。

**返回（`roundId` 单轮时间线懒加载）**

与 Host 同形（`SerialLogService.readPersistentRoundTimeline`）：

```json
{ "ok": true, "devSessionId": "ps_...", "projectKey": "demo", "topicId": "default",
  "round": { "roundId": "run_...", "roundNumber": 3, "state": "closed", "...": "..." },
  "events": { "total": 4, "offset": 0, "limit": 2, "items": [ "..." ],
              "nextCursor": "eyJ2IjoxLCJrIjoiZXZlbnRzIiwi...", "hasMore": true },
  "operations": [], "operationsTruncated": false, "operationCount": 0,
  "archive": { "available": true, "sessionId": "serial-1", "channelId": "...", "archiveId": "...",
               "bytes": "<base64>", "eof": false, "badLines": 0, "nextOffsetBytes": 8192, "gaps": [] } }
```

- 只返回该轮摘要与当前事件页/归档页；完整历史按 `roundId` 逐轮懒加载。`eventCursor` 由服务端签名并绑定
  kind、项目、会话、轮次与真实事件偏移；翻页期间追加事件不会让旧游标重复或跳页，等待归档读取期间追加的
  事件与封轮也计入同一最新快照。合法 JSON 改写、越界/任意改写偏移、错绑会话/轮次/项目均返回
  `session/validation-failed`。
- `roundId` 与活跃行模式的 `cursor`/`maxLines`/`waitMs`/`include` 互斥；`offsetBytes`/`maxBytes` 仍用于
  该轮归档分页，归档被裁剪只记 `archive.gaps` 不删轮次摘要。

**返回（`offsetBytes` 归档分页，无 `roundId`）**

```json
{ "ok": true, "bytes": "<base64 的完整 ndjson 行>", "eof": false, "badLines": 0, "nextOffsetBytes": 8192 }
```

- 页尾对齐到完整换行（至少一整行），坏行剔除并以 `badLines` 计数；`nextOffsetBytes` 作为下一页
  `offsetBytes`，`eof:true` 表示到归档末尾。偏移超过可读字节数时 `session/validation-failed`
  （`details.offsetBytes`/`details.sizeBytes`），无归档时 `session/log-not-found`，归档不可用
  `session/log-archive-unavailable`，读取失败 `logs/read-failed`；消息不含宿主路径。
- 按 `evidenceRefs[]` 中 `kind:"raw"` 引用的 `byteOffset` 取原始 RX 字节：该字段是该行首字符的逻辑
  RX 流起始偏移；无缺口时与 `serial_raw_read.byteOffset`
  的文件偏移一致，读回内容以该行文本开头；仅当 raw 可用且无 raw 丢块时给出，raw 有缺口时省略以免
  提供错误坐标（回放工具只读解析 `evidenceRef` 区间）。

**错误**：MCP 工具层参数不合法（`maxBytes` 越界/非整数、`maxLines ≤ 0`、`offsetBytes < 0`、`include`
非法、`eventLimit` 越界、`roundId` 组合冲突）统一 `tool/invalid-arguments`；动作层另有 `session/not-found`、
`session/validation-failed`、`session/cursor-expired`、`session/closed`、`session/aborted`；归档分支另有
`session/log-not-found`、`session/log-archive-unavailable`、`logs/read-failed`。

**示例**

```json
serial_read({ "project": "demo", "devSessionId": "serial-1", "cursor": 0, "maxLines": 100 })
serial_read({ "project": "demo", "devSessionId": "serial-1", "offsetBytes": 512 })
```

### serial_close

关闭串口会话并把端口交还系统。

**参数**

| 名字 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `project` | string | 是 | 项目键，逐字匹配 |
| `devSessionId` | string | 是 | 会话 id |

**返回**

```json
{ "ok": true, "sessionId": "serial-1", "closed": true }
```

**错误**：`session/not-found`、`session/validation-failed`、`session/close-timeout`。

**示例**

```json
serial_close({ "project": "demo", "devSessionId": "serial-1" })
```

### ssh_open

把 SSH 登录终端打开为 Host 会话，与人类面板共享。

**参数**

| 名字 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `project` | string | 是 | — | 项目键，逐字匹配 |
| `host` | string | 是 | — | 主机名或 IP |
| `port` | integer | 否 | 22 | SSH 端口 |
| `username` | string | 是 | — | 远端用户 |
| `profileId` | string | 否 | — | Host 托管档案 id；只引用受控档案，不传私钥内容/路径/口令（D7） |
| `name` | string | 否 | — | 面板显示名，trim 后 1–40 字符 |
| `workspaceDevSessionId` | string | 否 | — | 挂入同项目已存在的工作区（单卡多通道）；跨项目/不存在一律拒绝 |
| `targetDeviceId` | string | 否 | — | 显式目标板卡逻辑身份；与 executionHostId 分列 |

**返回**

```json
{ "ok": true, "session": { "id": "ssh-1", "sessionType": "ssh", "host": "10.0.0.5", "...": "..." } }
```

**错误**：`ssh/auth-failed`、`ssh/identity-file-failed`、`ssh/terminal-open-failed`、
`session/validation-failed`。

**示例**

```json
ssh_open({ "project": "demo", "host": "10.0.0.5", "username": "root", "profileId": "prod" })
```

### ssh_exec

在已打开的 SSH 会话里执行一条命令，返回命令区间的屏幕文本与退出状态。

**参数**

| 名字 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `project` | string | 是 | 项目键，逐字匹配 |
| `devSessionId` | string | 是 | SSH 会话 id |
| `command` | string | 是 | 一行远端命令 |
| `timeoutMs` | integer | 否 | 命令超时毫秒数 |

**返回**

```json
{
  "ok": true,
  "stdout": "Linux dev 6.1.0 ...",
  "stderr": "",
  "exitCode": 0,
  "exitCodeKnown": true,
  "completion": { "...": "完成判定细节" },
  "screen": { "cols": 80, "rows": 24, "lines": ["..."], "...": "有界屏幕快照" }
}
```

命令在 PTY 里运行，stderr 合并进 stdout，因此 `stderr` **恒为空字符串**；`exitCode` 是整数或 `null`，
`exitCodeKnown` 说明退出码是否可判定。

**错误**：`session/not-found`、`ssh/exec-failed`、`terminal/command-blocked`（命令守卫命中）、
`session/validation-failed`。

**示例**

```json
ssh_exec({ "project": "demo", "devSessionId": "ssh-1", "command": "uname -a" })
```

### ssh_close

关闭 SSH 终端会话。

**参数**

| 名字 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `project` | string | 是 | 项目键，逐字匹配 |
| `devSessionId` | string | 是 | SSH 会话 id |

**返回**

```json
{ "ok": true, "sessionId": "ssh-1", "closed": true }
```

**错误**：`session/not-found`、`session/validation-failed`、`session/close-timeout`。

**示例**

```json
ssh_close({ "project": "demo", "devSessionId": "ssh-1" })
```

### serial_flash

通过 Host 共享串口会话烧录 ESP32（BIN 或 ELF）。参数**原样直传**动作层；字段级契约在
`host/flash-parameters.js`。不新增工具名；`reset` 与 `history` 也走同一个工具。

**参数**

| 名字 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `project` | string | 是 | — | 项目键，逐字匹配 |
| `action` | string | 是 | — | `"probe"` / `"plan"` / `"flash"` / `"erase"` / `"reset"` / `"history"` |
| `devSessionId` | string | 逐 action 必填 | — | 本项目内显式会话 id；锁定唯一目标。`probe` / `plan` / `flash` / `erase` / `reset` 必填（缺省在工具层以 `tool/invalid-arguments` 拒绝）；`history` 可省（按项目查询，传入时按该会话过滤）；绝不隐式挑选默认或“最新”会话 |
| `portPath` | string | 否 | — | 显式串口路径，如 `"COM7"`；与 `devSessionId` 指向的会话路径不一致时拒绝；不用于离线预备会话 |
| `firmwarePath` | string | 条件 | — | 显式固件路径（裸 `.bin` 或 `.elf`）；`plan` / `dryRun` / `flash` 必填 |
| `offset` | string | 条件 | — | 只允许 BIN 的显式偏移（如 `"0x10000"`）；BIN 必填、从不推断。**ELF 凡传 `offset`（含等于应用分区 offset）一律在参数校验阶段拒绝** |
| `format` | string | 否 | `"auto"` | `"auto"` 按 ELF magic/文件头识别；`"bin"` / `"elf"` 显式指定；`"elf"` 额外传 `offset` 直接拒绝 |
| `dryRun` | boolean | 否 | `false` | 对所有写/擦/复位动作统一转计划路径，只校验固件并建计划，不碰端口/设备；结果 `executed:false, outcome:"not-executed"` |
| `sha256` | string | 否 | — | 期望的固件文件 SHA-256（64 位 hex）；Host 读取文件后重新计算并比对，不一致在启动任何进程/设备调用前拒绝 |
| `expectedSha256` | string | 否 | — | `sha256` 的别名；两者同给时必须一致 |
| `expectedChip` | string | 否 | — | 期望的 esptool 芯片名（如 `esp32s3`）；提供时做不匹配检查；非 ESP32 系列报 `flash/unsupported` |
| `baudRate` | integer | 否 | 115200 | esptool 使用的波特率 |
| `verify` | boolean | 否 | `true` | `false` 时省略 `--verify`（esptool 默认行为，不传无效的 `--no-verify`），`verification:"skipped"`；默认 `true` 时只有工具输出确认校验通过才记 `"passed"` |
| `timeoutMs` | integer | 否 | 60000 | esptool 执行阶段独立超时（不与等上线/复位/日志预算混用） |
| `waitForDeviceMs` | integer | 否 | 300000 | 等目标上线的最长时间（ms，可用 330000 覆盖 300 秒深睡+余量）；等统一会话 presence=online 事件并配合节流扫描，不忙轮询；0 时离线立即 `device/offline`。命令已执行后若会话等待复位/重连，也用同一预算等待并刷新恢复状态 |
| `resetAfter` | boolean/string | 否 | `false` | `false` 时沿用 esptool 默认复位；`"hard"` 在命令结束后执行**独立 Host 硬复位**（不依赖 debug/OpenOCD 五工具）并等待同身份重新上线 |
| `bootLogMs` | integer | 否 | 0 | 复位后捕获启动日志时长（ms）；有界保存，丢失/截断/缺口如实记录，0 关闭 |
| `resetTimeoutMs` | integer | 否 | 15000 | 独立复位与重枚举等待的超时（ms），只影响复位阶段 |
| `resumeTimeoutMs` | integer | 否 | 15000 | 挂起窗口结束后等待会话恢复的超时（ms），只影响恢复阶段 |
| `grantRef` | string | 逐 action 必填 | — | 人类审批/受控授权源签发的显式 grant id；`flash` / `erase` / `reset` 必填（缺省在 MCP 工具层与动作层均拒绝）。grant 必须与令牌绑定项目一致，并绑定真实会话的 `targetDeviceId`、动作、影响与有效期；`resetAfter:"hard"` 的 `flash` 需要同时具备 `write` 与 `reset` 影响。grant 只用于授权校验，绝不下传烧录工具 |

**动作**

- `probe`：探测芯片（不写 flash）。
- `plan`：校验固件/目标并生成计划（`dryRun:true` 时完全不碰端口/设备），不写实机。计划含目标指纹与写入项；ELF 只生成**一项完整应用镜像写入计划**（多加载段 ELF 也是 1 项）。
- `flash`：写入实机。BIN 按显式 `offset` 原行为写入；ELF 先由项目烧录配置+分区表确认应用分区，再离线 `esptool elf2image` 生成/核实一个完整应用镜像写入该分区。
- `erase`：擦除 flash。
- `reset`：独立复位（硬复位，独立 `resetTimeoutMs`，可配合 `bootLogMs`），不调用 esptool，也不依赖 debug/OpenOCD 五工具。
- `history`：按项目作用域查询持久 `FlashRecord`（可选显式 `devSessionId` 过滤；不触碰设备，载荷不含宿主路径）；不指定会话时返回项目内记录；MCP、stdio 代理与 `/rpc` 同一语义。

**显式会话与显式授权**：`serial_flash` 只接受显式 `devSessionId` 指向的本项目既有串口会话；不接受 `stableId`/`portPath` 离线预备会话，也不会隐式选择默认/最新会话。危险动作 `flash` / `erase` / `reset` 必须携带 `grantRef`：动作层同时校验项目级令牌作用域 + 会话真实绑定（`targetDeviceId`）+ grant 的项目/设备/动作/影响/有效期（双校验）；缺失、未找到、过期、错项目、错设备、错动作、错影响一律以 `session/scope-required` 拒绝，`executed:false`、不调用工具/进程，并写 blocked 审计。审计存储不可持久化时，高影响操作在处理器执行前以 `host/internal`（`details.reason:"audit-unavailable"`）拒绝。

**ELF 直烧（兼容 BIN，关键约束）**

- ESP32 的 ELF 段加载地址（VMA/LMA）**不是** Flash 物理偏移；绝不把段地址或 ELF 起始地址当写入位置，也不逐段分配偏移/逐段写入。
- Host 先在进程内解析项目烧录配置（`flasher_args.json` / `flash_project_args` / `skylight-flash-config.json`）与分区表（CSV 或二进制，按 flash 内位置校验），确认应用分区的 `offset` 与 `size` 及构建参数（chip、flash mode/size/freq）。配置缺失/无效/冲突、分区表缺失/损坏/不一致、应用分区歧义/缺失/冲突 → 参数校验阶段拒绝：**零外部进程、零设备调用**、`executed:false, outcome:"not-executed"`。
- 确认后离线调用 `esptool elf2image`（或按可信构建清单核实已有同参数构建产物）。`--chip` 与全局选项只在 `elf2image` 之前，`--flash_mode`/`--flash_size`/`--flash_freq` 及项目构建参数（如 `--elf-sha256-offset`）在其之后；顺序不符或出现未知全局选项直接拒绝。转换失败、镜像与可信构建清单/同参数生成结果不符、芯片不符、镜像超出应用分区或写范围越界 → **未启动烧录进程、零设备调用**、`executed:false, outcome:"not-executed"`；转换结果（退出码、有界日志、产物摘要）保留在结果 `conversion` 中供诊断，不删除不覆盖，此时 `processesStarted` 如实记 `1`（不标“零进程”）。
- 源 ELF 与生成/写入的完整应用 BIN **各自计算 SHA-256**，绝不比较 ELF 与 BIN 的哈希；复用已有构建产物 BIN 时必须与同参数生成镜像或绑定到当前源 ELF SHA-256 与当前构建参数/配置签名的可信清单核对，核对不了即拒绝。等上线/接管完成后在写前按授权 SHA-256 复核已授权镜像字节，任一阶段原路径被覆盖/替换/删除一律零写、零设备调用拒绝。独立提交的 `.bin` 不适用该核对规则，沿用原显式 `offset`、文件 SHA-256、`expectedChip`、范围/格式校验，无需 ELF 或构建清单。
- 指纹分别记录：源 ELF SHA-256/大小、实际写入镜像 SHA-256/大小、写入偏移（已确认应用分区 offset）、镜像格式/芯片/flash 参数、配置来源（项目烧录配置与分区表名称及 SHA-256）；**MCP 载荷不出现宿主路径**。
- 只写已确认的应用分区；其他未授权分区保持不动。压缩/签名/多分区合并镜像、Intel HEX/S-record、其他非 ESP32 芯片如实 `flash/unsupported`。

**流程与独占**

1. 参数/固件校验（不碰端口）：读文件、文件 SHA-256 比对、格式识别/校验、ELF 目标确认/转换与范围检查；旧 `sessionId`/`stableId` 与 scope 字段在参数层拒绝；显式 `devSessionId` 与 `portPath` 不一致时执行前以 `flash/port-mismatch` 拒绝，零探测、零进程、零设备调用。
2. 解析目标会话（项目作用域内显式 `devSessionId`；不接受 `stableId`+`portPath` 离线预备）。
3. 等目标上线（`waitForDeviceMs`，事件驱动+节流扫描）；每次上线/目录变化复核身份与端口双向唯一，冲突/不确定立即中止（未执行）。
4. 通过现有 `withFlashSuspended` 独占端口：presence=`suspended`、关闭共享传输；另一笔并发烧录立即 `flash/port-busy`，期间普通写入被拒。
5. 以 argv 数组执行 esptool，有界输出写回同一会话日志（`source:"flash"`），独立 `timeoutMs`。
6. 执行后复核代次/身份并释放独占；同身份迁移到新端口保留 `sessionId`。
7. 可选独立复位（`resetAfter:"hard"`）：**先挂好监听/启动日志采集，再发复位，再收日志**；等待同身份重新上线（迁移保留 `sessionId`），超时 → `device.recovered:false`（已执行结果保留）。按 `bootLogMs` 有界捕获启动行（`esp-log` 解析），丢行/截断/省略行/缺口/捕获不完整如实记 `lost`/`truncated`/`omittedLines`/`gap`，`complete` 仅在完整且无缺口时为 `true`；截断或省略行同样置 `gap:true`，不当成完整验证。
8. 返回四轴结果并写入持久 `FlashRecord`（`flashId`、`sessionId`、`deviceKey`、`portAtStart`、固件指纹、偏移、`executed`、`exitCode`、`verification`、`deviceAfter`、`outcome`、起止时间、证据引用）；同一固件 SHA 多次烧录保留多条，`unknown` 结果保留且不伪装成功；Host 重启后仍可由 `history` 读取，载荷不含宿主路径。
9. **跨周期证据**：烧录结果先于可选复位追加到该设备的 `DeviceTimeline`（`flash` 事件与持久 `FlashRecord` 按 `flashId` 关联，事件顺序 `flash` → `reset` → `boot`；`outcome:"unknown"` 记 `validity:"unverified"`，永不记为成功）；独立复位或 `resetAfter:"hard"` 在复位生效时追加 `reset` 事件（`flashId` 关联本次烧录或 `reset-…` 关联 id）并推进一次 `bootEpoch`，随后的设备启动日志追加 `boot` 事件并沿用该 `bootEpoch`（带行游标与字节偏移证据）；启动日志不完整（`gap`/`truncated`/`omittedLines>0`/`complete:false`）时 `boot` 记 `validity:"unverified"` 并追加显式 `gap`（`boot-log-gap`），不冒充 `observed`、不使周期完整；复位未生效时已捕获的启动行按原 `bootEpoch` 保留。复位/烧录挂起恢复与 USB 端口迁移不增加深睡 `wakeups`；`cycles.wakeups` 只由设备侧 `sleep-enter` + 物理 `offline` + `wake-boot`（`DEEPSLEEP_RESET`/`wakeup from deep sleep`）证据推导，普通拔插/断线/重枚举不得计为深睡唤醒或完整周期。这些只是观测记录，不新增写设备动作；写入失败不打断烧录主流程。

**四轴结果（明确区分）**

| 轴 | 取值 | 说明 |
|---|---|---|
| 命令是否执行 | `executed:false` / `executed:true` | 执行前拒绝/取消 = `false`；esptool 已启动 = `true`，之后任何错误不改写为“未执行”。`executed:false` 表示没有启动擦写（例如探测后拒绝、参数/身份/ELF 校验拒绝） |
| 工具结果 | `exitCode`、有界输出尾、`verification: passed\|failed\|skipped\|unknown` | 退出码 0 只说明进程成功退出；`passed` 需工具输出确认校验证据（如 `Hash of data verified.`）；`verify:false` 为 `skipped`；未观察到/输出被截断为 `unknown` |
| 设备恢复 | `device: online\|migrated\|offline\|reconnecting\|ambiguous\|unverified` + 保留的 `sessionId` + 端口，另有 `deviceRecovery` | 复位/重枚举后按强身份迁移；目录冲突/枚举失败/弱身份按阶段一语义记，不冒充成功 |
| 综合结论 | `outcome: succeeded\|failed\|unknown\|not-executed` + `retry: {auto:false}` | `succeeded` 需 `executed && exitCode==0 && verification!=failed` 且设备已确认（`online`/`migrated`）；`unknown` 不得自动重试，必须先确认设备状态再显式重发 |

`sessionRecovery: {state, path, recovered, pending, autoRecover, reason}` 仍保留：它描述挂起结束后会话/设备是否重新上线（例如 `pending:true` 时 Host 会自动重连，可用 `serial_wait` 等待 `online` 或 `serial_list` 核对）。已执行结果绝不被事后恢复状态改写；`exitCode:0` 不等于设备已在线，也不等于独立实机验证。

**超时/取消/异常**

- 分阶段独立超时：准备、等上线（`waitForDeviceMs`）、执行（`timeoutMs`）、复位（`resetTimeoutMs`）、恢复监听（`resumeTimeoutMs`）、启动日志（`bootLogMs`）；任一超时只影响该阶段，不吞掉已执行结果。代理与 Host 统一操作总期限按 `waitForDeviceMs + 60000 + timeoutMs + resumeTimeoutMs + resetTimeoutMs + bootLogMs + 10000` 动态计算（上限 900000ms），默认 410000ms、`waitForDeviceMs:330000` 时 490000ms，因此 300 秒深睡不会再被 300 秒默认总期限提前取消；显式 `deadlineAt`、超时边界与取消仍生效。
- 取消：执行前取消 → `not-executed` 并清理；执行中取消 → 中止信号并回收 esptool 进程树，结果 `executed:true, outcome:"unknown"`（不自动重试）；执行后取消 → 只停止等待恢复/日志，不改写执行与校验结果。
- 执行中掉线/换设备/目录冲突：若 esptool 已启动，按工具真实输出与退出码报告，设备轴单列 `offline/ambiguous/unverified`，`outcome:"unknown"`（不猜成功）；若尚未启动，执行前拒绝。
- 复位重连超时：`resetAfter:"hard"` 或独立 `reset` 超时 → `reset.recovered:false` / `device.recovered:false`，执行结果仍保留；复位不依赖 debug/OpenOCD 五工具。

**身份与作用域**：沿用阶段一规则——PnP 规范化（大小写不敏感）、序列号精确、路径备份；身份与端口双向唯一；真实冲突 `device/ambiguous`、暂时枚举失败 `device/unverified`、未确认身份/弱身份拒绝；跨项目/缺显式目标拒绝，不隐式默认项目、不后台自动重试。

**返回**

`probe`：`{ ok:true, action:"probe", port, chip, mac, flashSize, exitCode, stdout, stderr, outputTruncated }`

`plan`（BIN）：`{ ok:true, action:"plan", firmwarePath, firmware:{path,size,sha256}, size, sha256, hash, firmwareSize, firmwareHash, port, chip, baudRate, offset, verify, fingerprint, command:{command,args}, commandPreview, executed:false, outcome:"not-executed", retry:{auto:false} }`

`plan`（ELF，载荷无宿主路径）：`{ ok:true, action:"plan", format:"elf", offset, chip, flashParams, partition:{label,offset,size}, mapping:{configName,configSha256,partitionTableName,partitionTableSha256}, firmware/fingerprint:{format:"elf",sourceElfSha256,sourceElfSize,imageSha256,imageSize,offset,partition,chip,flashParams,mapping}, sourceElfSha256, imageSha256, imageSize, writes:[{offset,size,sha256,format:"bin"}], elfLoadSegmentCount, conversion:{...}, port, baudRate, verify, executed:false, outcome:"not-executed", retry:{auto:false} }`

`flash` / `erase`：`{ ok:true, action, plan, port, executed:true, exitCode, durationMs, verification, device, deviceRecovery, sessionRecovery, outcome, retry:{auto:false}, stdout, stderr, outputTruncated, ... }`；ELF 额外带 `format:"elf", firmware/fingerprint, sourceElfSha256, imageSha256, imageSize, offset, writes, conversion`；带 `resetAfter:"hard"` 或 `bootLogMs` 时附 `reset`、`bootLog`。执行前被拒的失败结果带 `executed:false, outcome:"not-executed"`；执行后失败/取消/超时保留 `executed:true`、`exitCode`、有界输出、`verification`、`device` 与 `outcome`（无法确认则 `"unknown"`）。

`reset`：`{ ok, action:"reset", sessionId, port, reset:{applied,transportLost,recovered,timedOut,aborted,timeoutMs}, bootLog:{...}, device, deviceRecovery, deviceRecovered, outcome, retry:{auto:false} }`

`history`：`{ ok:true, action:"history", records:[FlashRecord...], total, truncated, sessionId, stableId }`

`serial_flash` 的成功结果是工具级对象（`{ok:true, ...}`），不会被包进 `value`。
跨周期查询用 `serial_status` 报告（`flashes`/`firmware`/`unverified`/`events`），不新增工具名。

**错误**：`flash/firmware-missing`、`flash/firmware-mismatch`、`flash/invalid-plan`、`flash/esptool-missing`、
`flash/timeout`、`flash/aborted`、`flash/probe-failed`、`flash/write-failed`、`flash/device-lost`、
`flash/port-busy`、`flash/format-invalid`、`flash/unsupported`、`flash/config-missing`、`flash/config-invalid`、
`flash/config-ambiguous`、`flash/partition-invalid`、`flash/partition-ambiguous`、`flash/chip-mismatch`、
`flash/image-invalid`、`flash/image-too-large`、`flash/elf2image-failed`、`flash/session-required`、
`flash/port-mismatch`、`flash/resume-failed`、`session/reset-failed`、`device/offline`、`device/ambiguous`、
`device/unverified`、`session/not-found`。

**示例**

```json
serial_flash({ "project": "demo", "devSessionId": "serial-1", "action": "plan", "firmwarePath": "C:\\build\\app.bin", "offset": "0x10000" })
serial_flash({ "project": "demo", "devSessionId": "serial-1", "action": "flash", "grantRef": "grant-demo-1", "firmwarePath": "C:\\build\\app.bin", "offset": "0x10000", "sha256": "<64-hex>", "waitForDeviceMs": 330000, "resetAfter": "hard", "bootLogMs": 2000 })
serial_flash({ "project": "demo", "devSessionId": "serial-1", "action": "flash", "grantRef": "grant-demo-1", "firmwarePath": "C:\\build\\app.elf", "format": "auto" })
serial_flash({ "project": "demo", "devSessionId": "serial-1", "action": "reset", "grantRef": "grant-demo-1", "bootLogMs": 1000, "resetTimeoutMs": 15000 })
serial_flash({ "project": "demo", "action": "history" })
```

### serial_wait

等待**既有**串口会话的 presence 事件（`online` / `offline` / `ambiguous` / `suspended`），
或 `event:"line"` 按关键字等待设备 RX 行。**从不创建会话、从不打开端口、从不写设备**，
等待期间不触发目录扫描。

**参数**

| 名字 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `project` | string | 是 | — | 项目键，逐字匹配 |
| `devSessionId` | string | 是 | — | 目标既有串口会话 id |
| `event` | string | 否 | `"online"` | `online` / `offline` / `ambiguous` / `suspended` / `line` |
| `match` | object | `line` 必填 | — | 仅 `event:"line"` 可用：`{ contains: string }`，1..128 字符；非 line 事件传会拒绝 |
| `afterCursor` | integer | 否 | — | presence 事件游标（`event.cursor`）或 line 行游标（`nextCursor`/`line.cursor`），≥0 |
| `timeoutMs` | integer | 否 | 30000 | 1..60000 |

`devSessionId` **必须显式提供**（不接受 `stableId` 代替，也不查找默认/最新会话）。设备可能还没有会话时，先调用
`serial_open({ stableId, baudRate })` 建立持久会话并取得会话 id，再把该 id 作为 `devSessionId` 调 `serial_wait`。

**presence 等待返回**（`event` 为 `online`/`offline`/`ambiguous`/`suspended`）

`status:"current"`（省略 `afterCursor` 且当前 presence 已匹配，立即返回，无 `event`）：

```json
{ "ok": true, "status": "current", "observedAt": "2025-03-10T08:00:00.000Z", "elapsedMs": 0,
  "state": "connected", "presence": "online", "session": { "...": "..." } }
```

`status:"event"`（真实的 presence 迁移）：

```json
{ "ok": true, "status": "event",
  "event": { "cursor": 7, "type": "online", "timestamp": "2025-03-10T08:00:01.000Z", "hostTime": 1741593601000,
             "clock": "host", "port": "COM19", "state": "connected", "presence": "online", "reason": null,
             "lineCursor": 42 },
  "elapsedMs": 1820, "session": { "...": "..." } }
```

`status:"timeout"`：

```json
{ "ok": true, "status": "timeout", "timeout": true, "elapsedMs": 30000,
  "state": "waiting-device", "presence": "offline", "session": { "...": "..." } }
```

- `status:"current"` 的 `observedAt` 是本次调用的 Host 观测时刻，不是事件时间；不伪造 `event`。
- `status:"event"` 的 `event.timestamp` 是记录到的迁移时间，**不是调用时间**。
- presence 模式的 `afterCursor` 只接受 `serial_wait` 的 `event.cursor`，**不要**传 `serial_read.nextCursor`。

**行等待返回**（`event:"line"`，只匹配设备 RX 行，跳过 host TX / `flash` / `agent` 行；包含关系区分大小写）

- 边界判定顺序：会话已关闭（`session/closed`）、目标歧义（`device/ambiguous`）、调用信号已中止
  （`session/aborted`）或会话处于持久 `error` 状态（返回对应错误码，`details.status:"session-error"`、
  `details.state:"error"`）都**先于** `afterCursor` 窗口扫描结算；处于 `error` 状态时 line waiter 立即被拒绝，
  不会等到超时。
- 给出 `afterCursor`：扫描当前保留行窗口内 `cursor > afterCursor` 的匹配行，立即命中则返回；
  未命中则继续等待新行。游标超前当前总行数 → `session/validation-failed`（`details.cursor`）；
  游标早于保留窗口 → `session/cursor-expired`（`details.oldestCursor`）。
- 省略 `afterCursor`：以当前总行数为基线，只等之后到达的新行。
- 等待使用与 presence 等待同一套 waiter/timer/abort/close 结算；断线进入 `waiting-device` 或
  重连/迁移端口期间**同一会话、同一行游标继续等待**，不新建会话；会话真正关闭或被歧义冲突时才结束。
- 命中时 `line` 的字段与 `serial_read.events[]` 同源（绝对行 `cursor`、UTC `timestamp`/`hostTime`、
  `source`、`text` 等），另加 `truncated`；`gaps` 标注等待区间内被挤出保留窗口的丢行
  （`reason:"dropped-lines"`，区间账本 `fromCursor`/`toCursor`/`count`/`archivedLines`/`lostLines`，
  满足 `archivedLines + lostLines === count`，只统计 `(afterCursor, firstSeq)` 区间，不把历史累计值
  冒充区间值）以及原始字节缺口。

```json
{ "ok": true, "status": "line",
  "line": { "cursor": 9, "timestamp": "2025-03-10T08:00:01.000Z", "hostTime": 1741593601000,
            "clock": "host", "kind": "rx", "port": "COM11", "source": "device",
            "text": "beta-line", "truncated": false },
  "elapsedMs": 12, "session": { "...": "..." },
  "gaps": [ { "reason": "dropped-lines", "fromCursor": 4, "toCursor": 6, "archivedLines": 3, "lostLines": 0 } ] }
```

超时是正常结局（`isError` 不置位），同样带 `gaps`：

```json
{ "ok": true, "status": "timeout", "timeout": true, "elapsedMs": 60,
  "state": "connected", "presence": "online", "session": { "...": "..." }, "gaps": [] }
```

**错误**：`session/closed`（`details.status:"session-closed"`，包括等待期间被关闭）、
`session/not-found`、`device/ambiguous`、`session/aborted`、`session/cursor-expired`、
`session/validation-failed`（缺 `match`、`match` 配非 line 事件、`contains` 为空或超 128 字符、
`afterCursor` 超前等）。

**示例**

```json
serial_wait({ "project": "demo", "devSessionId": "serial-1", "event": "online", "afterCursor": 6, "timeoutMs": 30000 })
serial_wait({ "project": "demo", "devSessionId": "serial-1", "event": "line", "match": { "contains": "RX ready" }, "afterCursor": 0, "timeoutMs": 5000 })
serial_wait({ "project": "demo", "devSessionId": "serial-1", "event": "line", "match": { "contains": "GAMMA-42" } })
```

### serial_raw_read

按页读取串口会话捕获的原始 RX 字节（`transport.onData` 原样块，不解码、不拆行，**不含 TX**），
只以 base64 返回；响应与所有错误都不包含宿主绝对路径（D7）。

**参数**

| 名字 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `project` | string | 是 | — | 项目键，逐字匹配 |
| `devSessionId` | string | 是 | — | 会话 id（活跃或已关闭都可） |
| `byteOffset` | integer | 否 | 0 | `raw.bin` 的**文件偏移**（不是逻辑流偏移） |
| `maxBytes` | integer | 否 | 65536 | 1..1048576 |

**返回**

```json
{ "ok": true, "sessionId": "serial-1", "fileRef": "raw://serial-1/raw.bin",
  "byteOffset": 0, "bytes": "<base64>", "byteLength": 1024, "nextOffset": 1024, "eof": false,
  "streamBytes": 4096, "persistedBytes": 2048, "lostBytes": 0, "lostChunks": 0, "gaps": [] }
```

- `byteOffset` 是 `raw.bin` 的文件偏移；从 0 开始，用 `nextOffset` 翻页直到 `eof: true`。
- `gaps` 是逻辑流里从未落盘的区间（`{streamOffset, bytes}`），因此返回字节可能短于覆盖的流范围。
- `fileRef` 不透明，不要把它变成宿主路径。
- `mode` 参数已按 D7 移除：工具层与动作层拒绝该参数；原始字节只能按 `byteOffset` 分页取回，宿主路径不出现在响应或错误中。客户端不能传路径：会话只按项目作用域解析。

**错误**：`session/not-found`、`logs/raw-not-found`、`logs/raw-unavailable`、`logs/read-failed`、
`session/log-archive-unavailable`、`session/validation-failed`。

**示例**

```json
serial_raw_read({ "project": "demo", "devSessionId": "serial-1", "byteOffset": 0, "maxBytes": 65536 })
```

## 典型流程

### 串口 open → write → read → close

```json
serial_status({ "project": "demo" })
serial_open({ "project": "demo", "port": "COM3", "baudRate": 115200 })
serial_write({ "project": "demo", "devSessionId": "serial-1", "text": "help\r\n" })
serial_read({ "project": "demo", "devSessionId": "serial-1", "waitMs": 1000 })
serial_read({ "project": "demo", "devSessionId": "serial-1", "cursor": 43 })
serial_close({ "project": "demo", "devSessionId": "serial-1" })
```

每一步的失败都以 `{ok:false, error:{code,...}}` + `isError:true` 返回；`session/not-found` 通常表示
会话已关闭或不属于本项目。

### 离线设备：先建会话，再等 presence

```json
serial_open({ "project": "demo", "baudRate": 115200, "stableId": "USB\\VID_303A&PID_1001\\X" })
serial_wait({ "project": "demo", "devSessionId": "serial-1", "event": "online" })
serial_wait({ "project": "demo", "devSessionId": "serial-1", "event": "offline", "afterCursor": 6 })
```

`serial_wait` 本身不会打开端口；设备掉线/回来时串口会话保持原 id、日志与游标，离线时 `serial_read`/`serial_snapshot` 可读历史，`serial_write` 立即报错且不缓存，`serial_wait` 与 `serial_flash` 各自独立超时。

### 关键字等待 → 跨周期报告 → 按证据引用取回

```json
serial_wait({ "project": "demo", "devSessionId": "serial-1", "event": "line", "match": { "contains": "RX ready" }, "afterCursor": 0, "timeoutMs": 5000 })
serial_status({ "project": "demo", "deviceId": "USB\\VID_303A&PID_1001\\X", "sinceSeq": 0 })
serial_status({ "project": "demo", "stableIds": ["USB\\VID_303A&PID_1001\\X", "USB\\VID_303A&PID_1002\\Y"] })
serial_read({ "project": "demo", "devSessionId": "serial-1", "offsetBytes": 512 })
serial_raw_read({ "project": "demo", "devSessionId": "serial-1", "byteOffset": 0, "maxBytes": 256 })
```

`serial_status` 报告里的 `evidenceRefs[]` 是统一 `log`/`raw` 单形状：`log` 给 `lineCursor`/`offsetBytes`，
`raw` 给逻辑流偏移 `byteOffset`；行归档用 `serial_read.offsetBytes` 取回，
原始 RX 字节按该引用取回（无缺口时与 `serial_raw_read.byteOffset` 文件偏移一致）。时间线
（`device-timeline.json`）在 Host 重启后仍可读；下一次增量报告把上次 `newestSeq` 作为 `sinceSeq` 传回。

### SSH open → exec → close

```json
ssh_open({ "project": "demo", "host": "10.0.0.5", "username": "root", "profileId": "prod" })
ssh_exec({ "project": "demo", "devSessionId": "ssh-1", "command": "uname -a" })
ssh_close({ "project": "demo", "devSessionId": "ssh-1" })
```

### 烧录 probe → plan → flash

```json
serial_flash({ "project": "demo", "devSessionId": "serial-1", "action": "probe" })
serial_flash({ "project": "demo", "devSessionId": "serial-1", "action": "plan", "firmwarePath": "C:\\build\\app.bin", "offset": "0x10000" })
serial_flash({ "project": "demo", "devSessionId": "serial-1", "action": "flash", "grantRef": "grant-demo-1", "firmwarePath": "C:\\build\\app.bin", "offset": "0x10000" })
```

### 原始字节分页

```json
serial_read({ "project": "demo", "devSessionId": "serial-1", "cursor": 0 })
serial_raw_read({ "project": "demo", "devSessionId": "serial-1", "byteOffset": 0, "maxBytes": 65536 })
serial_raw_read({ "project": "demo", "devSessionId": "serial-1", "byteOffset": 65536, "maxBytes": 65536 })
```

循环到 `eof: true` 为止；宿主路径不经 MCP 返回，按 `fileRef` + `byteOffset` 取回字节。

## 错误码总表

下表按错误码前缀分组。工具层参数错误（缺 `project`、类型不对、`include`/`mode` 取值非法等）
统一为 `tool/invalid-arguments`，不会落到主机动作层。

| 错误码 | 含义 | 常见工具 |
|---|---|---|
| `host-not-running` | Host 未运行 | 所有工具（由代理/主机层给出） |
| `host-launch-failed` | 代理自动拉起 Host 失败 | 所有工具 |
| `host-unauthorized` | 令牌缺失或错误 | 所有工具 |
| `tool/invalid-arguments` | 工具层参数校验失败 | 所有工具 |
| `session/not-found` | 会话不存在或不属于本项目 | serial_write/read/close、ssh_exec/close、serial_wait、serial_raw_read、serial_flash |
| `session/validation-failed` | 参数或状态不满足动作要求 | serial_open/read、serial_status（报告参数）、ssh_open/exec、serial_wait、serial_raw_read、serial_flash |
| `session/scope-required` | 令牌绑定的项目与调用提示不一致 | 所有工具（主机域） |
| `session/cursor-expired` | 游标早于保留窗口 | serial_read、serial_wait（含 `event:"line"`） |
| `session/closed` | 会话已关闭（等待期间被关也走这里） | serial_read、serial_wait |
| `session/aborted` | 等待被中止 | serial_read、serial_wait |
| `session/close-timeout` | 关闭超时（驱动仍握有句柄） | serial_close、ssh_close |
| `session/open-failed` | 打开会话失败 | serial_open、ssh_open |
| `session/list-failed` | 会话列表不可用 | serial_list |
| `session/log-archive-unavailable` | 日志归档不可用 | serial_raw_read |
| `port/busy` | 端口已被占用（不幂等） | serial_open |
| `port/not-found` | 端口不存在 | serial_open |
| `device/offline` | 设备离线 | serial_open、serial_flash、serial_wait |
| `device/ambiguous` | 身份或端口冲突（多设备/同端口多身份）；不自动恢复，需 `serial_close` 后排除冲突再 `serial_open` 人工重开 | serial_open、serial_write、serial_flash、serial_wait |
| `device/unverified` | 执行前暂时性端口枚举失败，身份无法验证（`executed:false`，未启动 esptool）；严格检查不复用旧缓存，会话留在 `waiting-device` 并在目录恢复后自动重连 | serial_flash |
| `device/busy` | 设备忙 | serial_flash 等 |
| `ssh/auth-failed` | SSH 认证失败 | ssh_open |
| `ssh/identity-file-failed` | 身份文件不可用 | ssh_open |
| `ssh/terminal-open-failed` | SSH 终端打开失败 | ssh_open |
| `ssh/exec-failed` | 命令执行失败 | ssh_exec |
| `ssh/shell-failed` | 远端 shell 异常 | ssh_open、ssh_exec |
| `terminal/command-blocked` | 命令被守卫规则拦截 | ssh_exec |
| `flash/invalid-plan` | 烧录计划非法（固件/端口/偏移/verify 不被支持） | serial_flash |
| `flash/firmware-missing` | 固件不存在或为空 | serial_flash |
| `flash/esptool-missing` | esptool 不可用 | serial_flash |
| `flash/probe-failed` | 探测失败 | serial_flash |
| `flash/write-failed` | 写入/擦除失败 | serial_flash |
| `flash/timeout` / `flash/aborted` | 烧录超时 / 被中止 | serial_flash |
| `flash/device-lost` | 烧录期间设备掉线 | serial_flash |
| `flash/port-busy` | 已有烧录在飞（单飞） | serial_flash |
| `logs/raw-not-found` | 该会话没有 `raw.bin` | serial_raw_read |
| `logs/raw-unavailable` | 原始字节捕获被禁用或不可用 | serial_raw_read |
| `logs/read-failed` | 读取归档行或原始字节失败（消息不带宿主路径） | serial_read（`offsetBytes`）、serial_raw_read |
| `session/log-not-found` | 该会话没有可读归档日志 | serial_read（`offsetBytes`） |
| `session/log-archive-unavailable` | 日志归档不可用 | serial_read（`offsetBytes`）、serial_raw_read |

错误对象形状固定为 `{ code, message, details? }`；`details` 的具体字段随错误而定，例如
`session/closed` 带 `details.status: "session-closed"`，`session/cursor-expired` 带 `details.oldestCursor`。

## v2.0 五工具（debug_session / debug_inspect / debug_control / debug_trace / debug_experiment）

五工具是独立公开入口，各有独立动作；不存在第六个万能 `debug` 命令。完整行为与验收以
`specs/debug-five-tools-contract.md` 的 v2.0 原文与附录为准。默认关闭真实调试：五个工具
始终出现在 `tools/list`，但 `open` 在隔离门未启用时返回 `unsupported`（`details.reason:
"debug-disabled"`），不构造适配器、不启动进程。

- `debug_session`：`probes`（只读系统枚举，不启动 OpenOCD/不开串口）、`open`（显式连接，
  需要 `deviceRef/probeRef/profileRef/requestId`，可带受控 `elfRef`）、`state`（默认缓存，
  `refresh:true` 显式刷新链路）、`capabilities`（硬件/驱动/实机/当前可调用四维，含硬件槽）、
  `close`（幂等，移除自有断点/观察点并逐项清理；手动暂停不无条件 resume）。
- `debug_inspect.read`：`snapshotId` 或 `sessionId+generation`（实时读需 `grantRef action=inspect`）
  二选一。历史快照只从同一次 capture 解析，缺项 `not_captured`、过期 `expired`，绝不访问
  当前硬件补读；变量/任务按同一快照里的 ELF 符号本地解码，未证明固件匹配时 `verified:false`。
  实时读只对已验证停止的核，运行核 `needs_halt`；不隐式 pause/reset/连接。
- `debug_control`：`capture` 在一条本地操作内完成预检→记录原状态→条件 halt→预算采集→
  只恢复本次暂停的核→读回核实；恢复未确认时顶层 `restore_failed`。`halt/resume/reset/step/
  breakpoint_*/watchpoint_*` 都要 `requestId` 与 action-scoped `grantRef`。`reset` 用
  `resetType:halt|run|init`；`step` 只做指令级，source level 缺 DWARF 明确 unsupported；
  断点/观察点只用硬件槽、返回自有句柄、close 前移除并核验，软件断点明确拒绝（不写内存）。`plan` 只计算。
- `debug_trace`：`start` 需要 `grantRef action=trace`；只接真实 `serial_event`（既有串口会话 RX 事件），有界环形缓冲、独立游标、
  覆盖/过滤/源丢失区分；RTT 当前标 `unknown`（OpenOCD/固件通道未验），SWO 在 S3 上
  `unsupported`，不拿 Host 日志冒充硬件跟踪，禁止循环 halt/resume。
- `debug_experiment`：`plan` 规范化声明式条件/采集/比较/预算，返回指纹、有效期、缺失条件；
  拒绝任意脚本、递归、未授权 capture。首个事件只建立基准（6 个事件 = 5 个间隔）；缺口间隔
  无效、无样本不判通过、超时保留样本、时钟标为 `host-observed`。`start` 先完成全部校验再
  真实运行：先注册监听/起始游标再 armed，按 serial_event 触发收集 `event_interval_ms`，超时保留样本、取消释放订阅、缺口无效、无样本不通过；`start` 需 `grantRef action=experiment`。计划含 capture 时同一 grant 还需覆盖 capture，但 capture 采集本身仍明确 `unsupported`。

错误码：`invalid_argument / unsupported / permission_denied / request_conflict / busy /
stale_session / stale_stop / needs_halt / unsafe_read / not_captured / expired / timeout /
disconnected / state_unknown / restore_failed / cancelled`；错误对象带 `stage`、`executed`、
`retryable`、`reference`、`next`。五工具的返回摘要还带 `source: "real"`、`simulated:false`、
`operationId`、适用的 `sessionId/generation/runId/stopId/snapshotId/traceId/planId`。

18 KB 预算（owner item 176 后续拍板方案 A：守卫 18,432 B，五工具全部完整 per-action oneOf）：
`tools/list` 的五个 debug 工具全部暴露完整逐 action `oneOf`（每个分支 `const action` + 该 action 允许参数 + `required`/`anyOf` +
`additionalProperties:false`），由 `DEBUG_FIVE_TOOL_ACTIONS`（`debug_control` 复用
`DEBUG_CONTROL_ACTIONS`）单一同源生成；`maxPauseMs` 等
参数只出现在适用分支（如 `capture`），不再在顶层误导其他 action。经描述压缩与 18KB 守卫
落地后，`JSON.stringify(TOOLS)` 实测为 **18,276 B / 18,432 B（余 156 B，17 个工具）**；
测量脚本：`scripts/debug-five/budget.mjs`。未删工具、未新增工具名、未弱化校验。

**`debug_session.probes` 五种枚举状态**（`enumeration.state` / `capabilities` / docs 同源）：

| `enumeration.state` | `executed` | 含义与返回字段 |
|---|---|---|
| `debug-disabled` | `false` | 调试门未启用，**未执行**系统枚举（`unenumerated:"debug-disabled"`）；不代表无探针或驱动异常，`touchedHardware:false` |
| `no-probe` | `true` | 已执行只读枚举但未发现可用探针；带 `matched/authorized/unauthorized/unrecognized` 过滤明细 |
| `unauthorized` | `true` | 发现设备但当前项目/设备无连接授权；`probes:[]` + `unauthorizedProbes`（仅 `{probeRef,kind,locator}`） |
| `connectable` | `true` | 发现可用探针，可显式 `debug_session.open`（仍需显式授权） |
| `target-offline` | `true` | 已知 ESP32-S3 目标串口会话离线/深睡，等待自动重连；`target` 带 `sessionId/stableId/path/state/presence/lastSeen/offlineSince/reconnectAttempt/sleepSuspected` |

`probes` 的 `enumeration` 含 `executed/state/reason/message/matched/authorized/unauthorized/
unrecognized/target/unauthorizedProbes`；`touchedHardware:false`、
`startedOpenOcd:false`、`openedSerial:false`、`source:"system-enumeration"` 恒成立。

**五工具逐 action 单一同源表**（`DEBUG_FIVE_TOOL_ACTIONS`，其中 `debug_control` 复用
`DEBUG_CONTROL_ACTIONS`）：`tools/list` 的五个工具 oneOf、工具层校验、后端校验、
`capabilities.parameters` 与本表逐字一致。

**`debug_control` 逐 action 参数表**：

| action | 必填（含 oneOf） | 专属/常用可选参数与范围 | 授权 |
|---|---|---|---|
| `plan` | 无 | `sessionId,generation,core(0),actionName(9 个非 plan 控制动作，默认 capture),include(仅 actionName=capture)` | 无（纯计算，不触碰硬件） |
| `capture` | `requestId,sessionId,include` | `generation,runId,stopId,core(0),resume:"if_running",maxPauseMs(50–5000),maxItems(1–32),maxBytes(4–4096)` | `grantRef action=capture` + 可选 `cleanupGrantRef` |
| `halt` | `requestId,sessionId` | `generation,core(0),expectedState` | `grantRef action=halt` |
| `resume` | `requestId,sessionId` | `generation,core(0),stopId` | `grantRef action=resume` |
| `reset` | `requestId,sessionId`, `resetType∣type` | `generation,core(0),expectedState`；`resetType∈halt/run/init` | `grantRef action=reset` |
| `step` | `requestId,sessionId` | `generation,core(0),level∣stepLevel(instruction；source 明确 unsupported),stopId` | `grantRef action=step` |
| `breakpoint_set` | `requestId,sessionId,address` | `generation,core(0),length(2/4),type∣kind(仅 hw；软件断点 unsupported)` | `grantRef action=breakpoint` |
| `breakpoint_remove` | `requestId,sessionId,handle` | `generation,core(0)` | `grantRef action=breakpoint` |
| `watchpoint_set` | `requestId,sessionId,address` | `generation,core(0),length∣width(1/2/4),access∣type(r/w/a，rw→a)` | `grantRef action=watchpoint` |
| `watchpoint_remove` | `requestId,sessionId,handle` | `generation,core(0)` | `grantRef action=watchpoint` |

其余四工具逐 action 必填/允许参数摘要：

| 工具 | action | 必填 | 其他允许参数 |
|---|---|---|---|
| `debug_session` | `probes` | 无 | 无 |
| `debug_session` | `open` | `requestId,deviceRef,probeRef,profileRef` | `grantRef,elfRef,onClose(leave\|resume_if_host_paused),workspaceDevSessionId` |
| `debug_session` | `state` | `devSessionId` | `generation,refresh` |
| `debug_session` | `capabilities` | 无 | `sessionId,generation` |
| `debug_session` | `close` | `devSessionId` | `generation,reason` |
| `debug_inspect` | `read` | `items` | `snapshotId,sessionId,generation,live,grantRef,runId,stopId` |
| `debug_trace` | `start` | `requestId,sessionId,source,streamRef` | `generation,filter,durationMs,maxEvents,intervalMs,grantRef` |
| `debug_trace` | `status` / `stop` | `traceId` | 无 |
| `debug_trace` | `read` | `traceId` | `after,limit` |
| `debug_experiment` | `plan` | `sessionId,trigger,collect,compare` | `generation,repeat,timeoutMs,onGap,grantRef` |
| `debug_experiment` | `start` | 无 | `planId,sessionId,generation,grantRef,requestId` |
| `debug_experiment` | `status` / `result` / `cancel` | 无 | `planId,experimentId` |

非法参数返回 `invalid_argument`（带 `details.reason`），不支持的操作/取值返回 `unsupported`
（如 `core:1`、`step level:"source"`、软件断点、`trace.start source:rtt/swo`），绝不静默忽略。

**P2 短时在线深睡可观测字段与预检警告**：会话投影（`serial_status`/`serial_list`/
`sessions.get`）、`serial_wait` 与 presence 事件附加 `connectedAt`（连接建立）、
`onlineAt`（设备上线）、`firstByteAt`（首字节，未收到为 `null`）、
`lastOnlineDurationMs`/`lastOfflineDurationMs`、`stateReason` 与 `stateMessage`
（`target-sleeping` / `waiting-reconnect` / `connection-timeout` / `connected` 等）。
`serial_read.raw`、`serial_raw_read`、`rawSummary` 附加 `firstByteAt`/`lastByteAt` 与
`gapStats:{lostBytes,lostChunks,gapCount,capturedDataZeroLoss,completeBootLogNoLoss:false,
possibleEarlyBootLogGap:true,coverageNote}`：**已捕获数据零丢失 ≠ 完整启动日志无丢失**，
USB 枚举前早期启动日志可能缺失，缺口显式暴露。`debug_control.plan` 的预检在目标在线窗口
不足时给出 `warning/warnings`（`code:"online-window-insufficient"`、`estimatedDurationMs`、
`observedWindowMs`、`autoResetOrHalt:false`、`requiresExplicitAuthorization:true`），
只读既有投影与证据报告，绝不自动 reset/halt/改固件，真实 JTAG 仍需显式开门与授权。

Phase 2A 入口决策：`/rpc` **不接受五工具执行动作**，五工具只经
`/mcp` 的 tools/call 与壳/测试内部 `dispatchDebug()`；stdio MCP 代理把 debug 工具切到 `/mcp`。

v1.3（item 131）存量清理：旧 D1 `sim.debug` / D4 `debug.openocd` 壳能力、驱动与专用服务已删除；
调试门关闭时 `/rpc` 壳能力只剩只读 `devices.list` / `devices.state`，不会回退旧入口。窗口不发起/
控制/重试/代发调试，只消费已有证据（`devices.state.recent.feedback` 与日志/历史查看）；串口发送、
SSH 键盘输入、输入权仲裁、复制粘贴与独立烧录保留。人机分工见 `docs/ARCHITECTURE.md` 评审规则。

### A 隔离 Host 审批与预绑定（离线验证）

调试门开启时，生产组合额外装配壳管理动作 `debug.approval`，不属于 MCP 或 30 个公开动作。
只有 F1 核验的 root + shell 可用。经 `/rpc` 提交 `params.projectKey`、`decision` 和 `grant`。
`approve` 需提供唯一 id、同项目 projectKey、规范大写 MAC 的 esp32s3 设备号 deviceId、
actions、impact、expiresAt（毫秒时间戳），scope 为 device。`revoke` 只需 grant.id 和外层项目键。
决定记入原 host-audit.json，生效配置在隔离根 debug-approvals.json。调试门开启时，debug 与危险烧录动作（`flash`/`erase`/`reset`）只认这份人类审批授权，审批台账为空即无可用授权（撤销立即生效，不回落环境变量）；调试门默认关闭时不装 `debug.approval`（不为烧录开调试门），此时烧录显式 `grantRef` 只认隔离根 `debug-grants.json` / `SKYLIGHT_DEBUG_GRANTS`（`loadGrants`）。两类授权一律与项目级令牌双校验并绑定真实会话 `targetDeviceId`、动作、影响与有效期。人类旁观不自动授权高影响操作，非人类/项目令牌不能写入审批台账。

`serial_close` / `sessions.close` 只关闭串口/SSH 会话；对 role 为 `debug` 的会话返回 `session/validation-failed`（`details.reason:"debug-close-use-debug-session"`），引导使用 `debug_session action="close"` 完成断点/trace 清理与会话台账摘除。debug Channel 不暴露串口行/字节流，`subscribe`/`subscribeChannel` 对其抛 `session/validation-failed`（不抛 TypeError），WS 流订阅以 1008 干净关闭。

可为 `debug_control.capture` 单独签发同项目、同设备、仅含动作 `cleanup`、影响为 `control` 的授权，
调用时通过可选的 `cleanupGrantRef` 指明，不能复用 `grantRef` 或用普通 `resume` 授权代替。
签发与每次使用时都要求清理授权归一化后 `actions` 恰为 `[cleanup]`、`impact` 恰为 `[control]`；
宽影响（如 `all` 或混入 `capture`）或多动作的清理授权在签发与使用时均拒绝，预先落盘的宽授权同样拒绝。
旧版已落盘的含 `cleanup` 非专用记录不进入可用授权集合，普通 `grantRef` 与 `cleanupGrantRef` 均不可用；
原始记录仍保留供查询、审计，并可通过 `revoke` 撤销。
主授权失效后停止采集。清理授权仅允许核验本次暂停的归属、恢复仍属本次的停止并读回状态，
不允许发起暂停或采集。缺少有效清理权时保留现场，收到 `manual-intervention-required` 时需人工检查。
台账按隔离目录独占。异常退出可能遗留 `debug-request-ledger.json.lock`，须确认所有使用该目录的 Host
均已退出并核对台账后再人工清理锁文件，保留原 JSON 台账。
此接口只管理授权，没有窗口交互或设备命令。撤销后下一次干预重新验权。

默认 probes 只返回本项目有连接授权、USB 303A:1001 且序列号为唯一完整 MAC 的候选。
没有可信序列号时保持不可用。open 重新枚举并校验，按 adapter serial 选目标。
重启后，旧进程未决的同项目、设备和请求号会阻止重新执行，即便登记序号或会话代次变化也需对账。

### 整改 R1（2026-12-19，仅离线修复与离线验证）

- **S1 连接授权与探针选择**：`open` 现在必须先有覆盖 `action:"connect"`、`impact:"control"` 的有效
  `grantRef`（可暂停/复位的连接不再允许无授权或只读授权）；`probeRef` 必须命中受控枚举里唯一、
  身份可无损确认、与 `deviceRef` MAC 一致的候选，并转成适配器 `adapter serial <MAC>` 物理选择
  参数；无 grant、只读 grant、错设备、错 probeRef、身份未知或目标不唯一均在 spawn/连接/目标命令前拒绝。
- **S2 停止归属**：`capture` 由适配器日志停止台账关联“本次 halt”的 `debug-request` 停止身份；
  并发断点/故障/复位/未知停止不接管、不 resume，保留现场并在顶层告警；清理前复核同一停止身份。
  `inspect.read` 实时读前后比对停止身份而非仅 `halted` 状态，期间重新停止返回 `stale_stop`。
- **S3 运行身份**：`reset` 与已证实固件变化创建新 `runId`，旧计划标 `stale`、旧 run 的 capture/control
  与 `experiment.start` 拒绝；旧 snapshot 仍可按 `snapshotId` 历史读取并标 `staleRun:true/currentRunId`。
- **S4 采集状态与预算**：独立 `capture: not_started|partial|failed|complete` 与 restore 状态；
  `maxItems/maxBytes` 与剩余暂停预算实际执行（必需项超限在暂停前 `capture-budget-exceeded` 拒绝）；
  读超时/取消/断连不盲 resume，顶层 `restore_failed` 且不标 complete。
- **S7 grant 边界**：grant 必须显式绑定 `impact`（`all` 或合法影响）；缺省/非法 impact 明确拒绝，
  `evaluateGrant` 不再抛 TypeError；开发 CLI 默认 impact=`all`。活动 Host 每次干预前重新加载 grant，
  隔离根 `revoke` 在下一次干预前生效（无需重启）。**`scripts/debug-five/grant.mjs` 仅用于隔离开发
  验证，不是正式 F1 人机审批/撤销入口；正式 F1 审批与审计撤销另行设计。**
- **S8/Standards 1 关闭清理**：业务 close 入口即标 closing、停止新命令，所有并发 close 共享同一
  清理 Promise：取消/等待在途采集与恢复 → 移除自有断点/观察点并读回核验 → 释放订阅 → 关闭进程 →
  发布同一结论；移除未核验/失败不报成功，顶层 `state_unknown` 并保留 `repair` 修复引用。Host
  `dispose` 复用同一业务清理，不绕过硬件清理。


### 整改 R2（2026-12-19，仅离线修复与离线验证）

- **S5 trace 游标**：统一 exclusive-after 语义。`read(after,limit)` 返回严格晚于 `after` 的时间；`nextCursor`
  是最后已交付的 seq（空读保持原消费位置 `after`，不跳到 `nextSeq+1`）；重复同 `after` 返回同页由调用方
  按 seq 去重；状态与停止响应给出 `cursorSemantics`。两个读者共享生产者但各自携带游标。历史 2B JSON 中
  `1→3` 漏 seq2 的反例按新语义复验。
- **S6 统一幂等生命周期**：`open`/`capture`/控制动作/`trace.start`/`experiment.start` 按可信客户端主体
  （验证后的 token clientId/root 身份）+ 项目 + 目标（会话/代次/设备）+ `requestId` 登记；同号同参数返回
  原 operation 与结果，参数不同 `request_conflict`；`requestCache` 淘汰跳过在途项；隔离根
  `debug-request-ledger.json` 保存未确认在途项，进程重启后先对账为 `state_unknown`，不自动重放。
  `trace.start` 与 `experiment.start` 都要求 `requestId`。
- **S9 experiment 终态/计数/时钟/清理**：先判最终样本有效性与 `onGap` 再决终态（最后一条触发缺口时
  `state`/`reason`/`verdict`/审计一致，不再出现 completed+gap_failed+audit success）；计数补
  `passed = valid - abnormal`（`counts.passed`/`passed`）；时间优先 `hostMonotonic`，只用墙钟时标
  `host-observed`，墙钟回拨 `deltaMs:null/clock-rollback` 不夹 0；终态后迟到/重复事件进入 `lateAudit`
  窗口并同步计数但不改写样本；`unsubscribe` 失败保留 `cleaning`/`cleanupError` 且审计记失败。
- **S10 资源预算**：单会话活动 trace 上限 `maxTracesPerSession=2`（第三个 `busy/trace-limit`）；历史按
  TTL、条数（trace/plan/experiment 各 64）与全局 `maxHistoryBytes=1 MiB` 淘汰；`stats()` 分开报告活动
  定时器与历史字节；保留期内可读、淘汰后 `expired`；close/dispose 后不无限保留。
- **S11 窗口调试提示**：`devices.state.recent.feedback` 提供结构化 operationId/action/phase/core/restore/
  snapshotId/evidenceRef/observedAt/stale/expired/cleanup 等字段；`observedAt` 固定为操作真实完成时间，
  不随查询重取 now；过期按快照存储裁决，不借 `view.stale`。顶部常驻设备摘要已移除；`[data-sh-device-summary]`
  改挂在**所属会话 pane 的标题行**（绑定 `data-dsh-debug-session=<sessionId>`，按会话端点匹配设备，
  不按当前焦点猜），显示完整 operation id、真实观测时间与过期/失效标记，并用原生 details 提供
  点击/键盘展开的完整结果；普通运行不渲染该节点。
- **S11（v1.3 item 130）过程记录与只读现场**：所属 pane 的终端时间线上方增加只读「过程记录」，
  消费同一 `devices.state.recent.feedback`，并读取新增的有界 `recent.debugOperations` 小列表
  （最近 16 次操作的元数据，补回 2s 轮询之间完成的动作）：同一 operationId 的重复采样/阶段推进
  合并为一条；点击记录用原生 details 就地展开当时的时间/核/停止编号/停止原因/完整性/恢复/证据
  引用，新事件不抢占正在阅读的旧记录，展开/收起零 Host 请求。`recent.feedback` 与操作列表条目
  可附带 Host 已有快照的有界 `snapshotExcerpt`（源码 PC + 最近 ELF 符号、变量/任务、寄存器
  原值、内存小切片、停止原因、完整性/一致性；Host 无 DWARF/行表时行号/上下文单独标「未采集」）
  与实验 `experimentExcerpt`（条件、verdict/pass、有效/异常/无效计数、异常样本引用）。投影按
  项目/设备/会话/代次裁剪并设条目/字节上限，过期/淘汰/未匹配如实返回；窗口只读这些内存副本，
  不新建调试会话、不向目标发命令、窗口侧仍零 `debug.*` 调用，发起/控制/重试只由获授权 Agent
  经 MCP 五工具执行。
- **S11 返工（v1.3 专家复审，2026-12-19）**：有串口会话且文档可见时，既有 2s 发现轮询每拍读一次
  `devices.list` + 每台匹配设备各一次 `devices.state`（每拍每设备至多一次，有界；不按设备目录签名
  跳读），保证两次刷新之间完成的整轮调试（open→capture→复验→close）自动补齐、快照 TTL 到期后
  过期现场自动撤回；没有新增常驻扫描或计时器，窗口仍零 `debug.*`。`devices.state.recent.debugOperations`
  保留 Host 原始 `total`/`omitted`/`truncated`（单记录 16 条环形截断同样如实标记），窗口与 UI 显示
  「最近 N 次/共 M 次」；变量/寄存器/任务/缺失集合的截断与单次响应 16 KiB 预算省略分别给出集合级
  提示，不把有界摘要当全集。持久归档（`host-audit.json`）按契约只存 `operationId`/`snapshotId` 等
  白名单引用，正文仍在 Host 快照存储；证据以「重新打开归档 → 按 snapshotId 经 MCP 读回同一正文」
  核对，不把内存审计替身当持久归档。
- **S12 嵌套 schema**：`host/mcp-face.js` 在预算守卫内补 `items`/`include`（kind/core/names/address/
  length/depth/name/frame）、`filter.contains`、`trigger`、`collect`、`compare` 的 properties/required/
  enum/min/max，并修正 experiment 示例的 `generation` 与 `trigger.contains`；`toolArgumentProblem` 递归
  校验嵌套形状，在主机动作/资源之前拒绝；`debug_session.capabilities.parameters` 列出同一形状。
- **S13 资源模板与分类**：见 `deliverables/U-调试专项-五工具-整改R2.md`；本单元仅假 OpenOCD/隔离 Host
  离线采样，真实 S3 60 秒与真实硬件残留 bp/wp 核验标未验。

### 整改 R3（2026-12-19，仅离线修复与离线验证）

- **S2 拆分停止原因**：停止日志台账先提取明确原因（`watchpoint/breakpoint/fault/reset/debug-request`）
  与通用默认值 `debug_reason=00000000`；明确外部原因优先于默认值。原因行与停止行可跨行、跨分块、
  跨 stdout/stderr 或乱序到达，按相邻同一停止事件关联；多个原因冲突、原因缺失或归属不确定时
  **不认领停止**，不发 `reg`/`resume`，保留 `halted/unknown` 现场并顶层 `stop-ownership-unconfirmed` 告警。
  清理前与实时读前后除 stop seq/reset 计数外还比对停止原因，原因被改写同样按归属变化处理。
- **S6 未确认台账保留**：`open`/`capture`/控制动作/`trace.start`/`experiment.start` 的持久台账
  （隔离根 `debug-request-ledger.json`）只在“确定完成且无未决副作用”时移除；`restore_failed`、
  `after:unknown`、`restore:unverified`、`partial`、超时、取消、断连、异常或进程退出时仍在途的项
  保留 `state: unknown|partial` 与 `outcome/code/reason/reference` 供复查。重启后同主体/项目/目标/请求号
  先对账，返回 `state_unknown` + `details.reason: "operation-reconciliation-required"`，不新增硬件请求；
  不同请求号/主体/参数仍按既有幂等规则处理（异参 `request_conflict`）。确定结果只保留在本进程
  `requestCache`，不写入持久台账，因此重启后同号不会返回旧结果，而是要求重新发起新请求号。
- **落盘/读取失败 fail-closed**：台账写入失败时，在登记阶段直接拒绝（`state_unknown` +
  `details.reason: "request-ledger-persist-failed"`，`executed:false`，明确“未登记/未执行”），
  不把未持久化当作已登记；执行后清理写入失败会保留保守 `unknown` 标记并把 `ledgerPersistError`
  附在结果上。台账 JSON 不可读/形状损坏时返回 `request-ledger-unreadable` 并拒绝有副作用动作，
  不把损坏台账当成空台账继续执行；`stats()` 暴露 `ledgerPersistError`/`ledgerLoadError`。
- **边界**：以上仍是隔离开发组合的本地文件语义，**不是正式 F1 审批/审计撤销链，也不是产品级持久
  幂等存储**。正式 F1/产品闭环需另行确定多进程锁、崩溃一致性、保留/清理与人工对账流程；本单元
  不接设备，真实 S3 的崩溃/断电/物理副作用未验。

#### 五工具嵌套参数形状（与 `tools/list` 及 `debug_session.capabilities.parameters` 同源）

```json
{
  "items": {
    "required": ["kind"],
    "properties": {
      "kind": {"enum": ["registers", "memory", "stack", "fault", "variable", "tasks"]},
      "core": {"type": "integer", "enum": [0, 1]},
      "names": {"type": "array", "minItems": 1, "maxItems": 16, "items": {"type": "string"}},
      "address": {"type": "string", "pattern": "^0x[0-9a-fA-F]+$"},
      "length": {"type": "integer", "minimum": 1, "maximum": 256},
      "depth": {"type": "integer", "minimum": 1, "maximum": 16},
      "name": {"type": "string"},
      "frame": {"type": "integer", "minimum": 0, "maximum": 16}
    }
  },
  "include": {"sameItem": "items", "maxItems": 24},
  "filter": {"required": ["contains"], "properties": {"contains": {"type": "string", "minLength": 1, "maxLength": 128}}},
  "trigger": {
    "required": ["source", "streamRef", "contains"],
    "properties": {
      "source": {"type": "string", "enum": ["serial_event"]},
      "streamRef": {"type": "string", "minLength": 1},
      "contains": {"type": "string", "minLength": 1, "maxLength": 128},
      "gapThresholdMs": {"type": "integer", "minimum": 1, "maximum": 600000}
    }
  },
  "collect": {"type": "array", "minItems": 1, "maxItems": 24, "items": {"type": "object", "required": ["kind"], "properties": {"kind": {"enum": ["event_interval_ms", "capture", "snapshot"]}}}},
  "compare": {
    "required": ["metric", "op", "threshold"],
    "properties": {
      "metric": {"type": "string", "enum": ["event_interval_ms"]},
      "op": {"type": "string", "enum": ["gt", "gte", "lt", "lte", "eq"]},
      "threshold": {"type": "number"}
    }
  },
  "bounds": {
    "maxEvents": {"minimum": 4, "maximum": 4096},
    "durationMs": {"minimum": 1000, "maximum": 600000},
    "after": {"minimum": 0},
    "limit": {"minimum": 1, "maximum": 512},
    "repeat": {"minimum": 1, "maximum": 100},
    "timeoutMs": {"minimum": 1000, "maximum": 600000},
    "maxPauseMs": {"minimum": 50, "maximum": 5000},
    "maxItems": {"minimum": 1, "maximum": 32},
    "maxBytes": {"minimum": 4, "maximum": 4096}
  }
}
```

`debug_control.include` 与 `debug_inspect.items` 共用上表 `items` 形状（`include.maxItems=24`，
`items.maxItems=32`）。`experiment` 合法示例包含 `generation` 与 `trigger.contains`：

```json
{"project":"demo","action":"plan","sessionId":"dbg-1","generation":1,
 "trigger":{"source":"serial_event","streamRef":"s1","contains":"RX ready"},
 "collect":[{"kind":"event_interval_ms"}],
 "compare":{"metric":"event_interval_ms","op":"gt","threshold":2000}}
```
