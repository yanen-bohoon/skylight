# 无板 Agent Loop 演示（demo/agent-loop）

在没有 NUCLEO、没有在线串口、没有安装/启动 Skylight 的条件下，用 Host 的**真实 HTTP 公开面**演完一个完整的 Agent Loop 故事，并生成一份自包含的 HTML 任务日志。

> 这是原型/演示产物，不是生产驱动，也不是实机验证。所有设备反馈都来自本目录的虚拟板；报告会明确标注“模拟 / 未验证”。

## 快速开始

```sh
# 仓库根目录
npm run demo:agent-loop
```

默认产物：`deliverables/U-无板AgentLoop演示-任务日志.html`（单文件、无外链、可离线打开）。

```sh
# 指定产物，并另写一份稳定摘要/指纹（自测对比用）
npm run demo:agent-loop -- --out /tmp/agent-loop.html --json /tmp/agent-loop.json

# 保留临时沙箱便于检查（默认运行结束后清理）
npm run demo:agent-loop -- --keep-sandbox
```

退出码 0 = 九个故事步骤全部按预期完成；非 0 时保留临时沙箱并打印原因。

## 什么是真的，什么是模拟的

| 部分 | 真的还是模拟 | 说明 |
|---|---|---|
| Host 组合根 | 真 | `createMainHost` + `createHostServices`，与生产装配同一批对象 |
| HTTP `/health`、`/client/register`、`/mcp`、`/rpc` | 真 | 回环临时端口，真实令牌/作用域/信封；Agent 走 JSON-RPC 工具调用 |
| WS `/events` | 真 | 项目级 token 订阅，首帧 `sessions.reset` 与后续事件都是真 Host 发出 |
| 串口会话/日志/raw/审计/归档 | 真 | `SerialLogService`、`SerialLogArchive`、raw writer、device 监听都在跑 |
| 串口传输层 | 模拟 | `rig.mjs` 的虚拟板 transport：启动日志、命令回显、故障注入、重连生成新连接代次 |
| 端口目录 | 模拟 | `rig.catalog.list()` 只在“插板”后返回 COM 路径与稳定 `stableId` |
| 探针 / 调试器 / 固件 / 外部仪器 | 没有 | 未连接、未安装、未执行；报告标为“未覆盖/未验证” |

## 故事九步与公开面

| 步骤 | 故事 | 公开面动作 |
|---|---|---|
| ① | 设备未接（unknown / 无探针） | `serial_status`、`serial_list`；`/rpc` `ports.list`；`serial_open` 预期失败 |
| ② | 设备出现、识别/绑定线索 | `/rpc` `ports.list`（COM7 + stableId + kind/chip） |
| ③ | 打开会话（Agent 操作者） | `serial_open`（intermittent + stableId）、`serial_wait`、`serial_list` |
| ④ | 读启动日志 | `serial_read`（行游标 0 → N） |
| ⑤ | 写命令并读响应 | `serial_write`、`serial_read`（TX + RX/OK） |
| ⑥ | 注入异常/断连 | 模拟器注入异常输出并断连；`serial_wait(offline)`；absenceTimeout 后 `session.error` / `device/timeout` |
| ⑦ | 状态失效、最后观测、重连重识别 | `serial_status`、`serial_read`（保留缓冲）、`/rpc` `ports.list`、`/rpc` `sessions.retry`、`serial_wait(online)`、`serial_read`（boot generation 2、COM9） |
| ⑧ | 导出证据引用 | `serial_read`（行游标）、`/rpc` `logs.read`（日志字节偏移，base64）、`serial_raw_read`（raw 字节偏移/摘要） |
| ⑨ | 明示验证未执行 | 报告中的验证/边界声明；代码断言没有调用 `devices.*`/`runs.*` |

为什么有 `/rpc`：MCP 面只有 12 个工具，`ports.list`、`sessions.retry`、`logs.read` 是公开动作面里已有、但没有对应 MCP 工具的动作。演示用真实 HTTP `/rpc`、项目级 token、`client.kind:'mcp'` 和匹配的 `projectKey` 调用它们，**没有**直接调 `createActionDispatcher()` / `dispatchInternal()`。

## 隔离与安全边界

- 每次运行在 `os.tmpdir()` 下创建独立沙箱，并显式把 `SKYLIGHT_HOME`、`HOME`、`USERPROFILE`、`LOCALAPPDATA`、`APPDATA`、`XDG_*`、`TMPDIR/TEMP/TMP` 指向沙箱。
- Host 的 `dataDir` / `logsDir` / 发现目录都显式落在沙箱里；迁移、launcher 迁移、存储迁移全部关闭。
- 演示使用 `acquire`/`listen` 的既有注入点：不跑启动器 spawn 竞争、不绑定真实主机命名管道，因此不会拉起/干扰本机 Skylight 实例，也不会打开真实串口。
- 结束后删默认沙箱（`--keep-sandbox` 或 `--sandbox <空目录>` 可保留）。
- 不读真实 `~/.dsh` / `%LOCALAPPDATA%\skylight`，不安装 Electron/串口驱动，不连真实设备。
- 演示代码只在 `demo/agent-loop/`；不新增 MCP 工具/动作/错误码，不改对外契约，不改版本号。

### 生产文件的极小接缝

`app/services.mjs` 的 `createHostServices()` 增加一个可选参数 `transportFactory`，原样透传给 `new SerialLogService({ catalog, now, transportFactory })`。不传时与既有行为逐字相同（`SerialLogService` 的默认值仍是真 `SerialPortTransport`）。这是 `SerialLogService` 构造器**已有**的测试注入点，只把它从组合根露出来；无新增驱动面、无默认行为变化。

## 产物内容

HTML 报告包含：

1. **一板一页摘要**：设备/绑定、在线证据、操作者=Agent、当前动作/阶段、进度/等待原因、最近设备反馈、最近验证=未验证、最近异常。
2. **故事九步**：每步的摘要、公开调用与返回（令牌脱敏）、关键日志/事件。
3. **时间线**：公开调用、Host `/events` 事件、模拟器动作，按时间排序。
4. **证据引用**：`serial_read` 行游标、`logs.read` 日志字节偏移 + sha256、`serial_raw_read` raw 偏移/摘要/fileRef、presence 游标。
5. **五类状态变化**：
   - 会话公开五态 `opening/open/error/closing/closed`（全部观测；`closed` 由 `serial_close` 返回证明，项目级 `/events` 不投递 `session.closed`，报告如实标注）；
   - 单板五类状态（无探针/仅探针/真实运行/已暂停/断线）的本次覆盖与边界。
6. **数据水位**：accepted / persisted / durable 的公开面可得性；raw 的 stream/persisted/lost/gaps。accepted/durable 不可得，如实标注。
7. **未验证/边界**：未接真实设备、探针、固件、外部仪器；没有动作级进度字段；以及运行中观察到的公开面边界（如 `ports.list` 的 `inUse` 对真实 `open` 会话为 false、串口 TX 行记 `source=human`、会话投影不暴露 chip）。
8. **公开面证据**：`/mcp`、`/rpc`、`/events` 调用统计、初始化信息、12 个工具名、失败的公开调用（区分预期失败）。
9. **如何复跑**。

## 自测

```sh
# 两次隔离复跑
rm -rf /tmp/demo-iso && mkdir -p /tmp/demo-iso/home /tmp/demo-iso/userprofile /tmp/demo-iso/localappdata
env SKYLIGHT_HOME=/tmp/demo-iso/home HOME=/tmp/demo-iso/home \
    USERPROFILE=/tmp/demo-iso/userprofile LOCALAPPDATA=/tmp/demo-iso/localappdata \
    npm run demo:agent-loop -- --out /tmp/demo-iso/run-a.html --json /tmp/demo-iso/run-a.json
# 再跑一次 run-b，比较 JSON 的 fingerprintSha256（HTML 里的时间戳/日志 sha 每次都不同，
# 稳定性看指纹，不看文件字节）
```

`--json` 摘要里的 `fingerprint` 固定包含：故事步骤状态、非轮询公开调用序列、会话 session 事件序列、五态覆盖、presence 游标、行游标、日志行数、raw 偏移/长度/sha256、模拟器连接代次与写入、收尾结果。两次运行的 `fingerprintSha256` 应一致。

本次自测的完整记录（含两次复跑、全量测试基线对照、隔离与未验证项）在 `deliverables/U-无板AgentLoop演示-自测记录.md`。

演示文件不在 `test/*.test.mjs` glob 内，`npm test` 不会加载它们。

## 文件

```text
demo/agent-loop/
├── README.md          本文件
├── rig.mjs            虚拟板：端口目录 + 假 transport + 故障注入
├── public-face.mjs    真实 HTTP /health /client/register /mcp /rpc 与 WS /events 客户端
├── story.mjs          九步故事（只经公开面）
├── report.mjs         自包含 HTML 生成器
└── run.mjs            入口：临时沙箱、真实 Host、故事、收尾、产物
```
