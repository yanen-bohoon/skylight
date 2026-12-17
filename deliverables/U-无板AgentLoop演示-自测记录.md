# U-无板AgentLoop演示-自测记录

- 任务：item 101「特种兵行动 —— 无板 Agent Loop 剧场」
- 分支：`demo-agent-loop`（从 main `503d1cd` 切出）
- 并入 main（均无冲突）：
  - 阶段 1B `84fb9be` → merge `497bfde`
  - 阶段 2A `0f4723c`（执行期间 main 再次前进，阶段 2A F4/F5）→ merge `bb40f24`
  - 阶段 2B `174b45f`（F6 持久化水位，改动 host/log-archive.js、host/serial-session.js）→ merge `3b92967`
- 代码 HEAD（合并后）：`3b92967`；本记录与重新生成的 HTML 在后续提交中，最终 HEAD 见交回信息
- 基线：`503d1cd`（阶段 1A 已并入；任务卡记录全量 1786/1769/7/10）
- 环境：WSL2 Linux 6.18、Node `v24.15.0`、仓库自带 `node_modules`；无 NUCLEO、无在线串口、无探针/调试器、未启动 Skylight
- 产物：
  - `deliverables/U-无板AgentLoop演示-任务日志.html`（自包含单文件，生成物）
  - `demo/agent-loop/`（虚拟板、公开面客户端、故事、报告生成器、入口、README）
- 结论：九个故事步骤全部经真实 HTTP 公开面完成；并入 1B/2A/2B 后两次隔离复跑指纹与合并前一致；演示不进入 `test/*.test.mjs` glob；与合并时 main `174b45f` 对照未新增测试失败（详见第 6 节）。

## 1. 交付物与复跑

```sh
# 默认产物
npm run demo:agent-loop

# 指定产物 + 稳定摘要（自测用）
npm run demo:agent-loop -- --out /tmp/agent-loop.html --json /tmp/agent-loop.json

# 保留沙箱检查（默认运行结束删除临时沙箱）
npm run demo:agent-loop -- --sandbox /tmp/demo-inspect
```

打开方式：直接双击/浏览器打开 `deliverables/U-无板AgentLoop演示-任务日志.html`；无外链、无外部 CSS/JS/字体，可离线打开。

报告章节：

1. 一板一页摘要：设备/绑定、在线证据、操作者=Agent、当前动作/阶段、进度/等待原因、最近设备反馈、最近验证=未验证、最近异常。
2. 故事九步（每步含公开调用/返回，令牌脱敏）。
3. 时间线（公开调用 + Host `/events` + 模拟器动作）。
4. 证据引用（行游标、日志字节偏移、raw 字节偏移/摘要、presence 游标）。
5. 五类状态变化（会话公开五态 + 单板五类状态覆盖表）。
6. 数据水位（accepted/persisted/durable 的公开面可得性）。
7. 未验证/边界（含公开面观察到的边界）。
8. 公开面证据（调用统计、MCP 初始化、12 个工具、失败调用区分预期）。
9. 如何复跑。

## 2. 故事步骤与公开面证据

本次最终生成运行（合并 1B/2A/2B 后，`--json /tmp/demo-iso7/final.json`）：

| 步骤 | 结果 | 公开面证据（摘要） |
|---|---|---|
| ① 设备未接 | ✅ | `GET /health` ok；`serial_status` sessions=[]；`serial_list` sessions=[]；`/rpc ports.list` ports=[]；`serial_open` 预期失败 `port/not-found` |
| ② 设备出现/识别 | ✅ | `/rpc ports.list` 出现 COM7，`stableId=DEMO-NUCLEO-01`，kind=`bridge`，chip=`ST-Link VCP（演示）`，`inUse=false`（尚无会话） |
| ③ 打开会话 | ✅ | `serial_open`（intermittent + stableId + port）→ session `serial-log-2`，path=COM7，stableId 保留，kind=bridge，openedBy=`agent`，agent=`agent-loop-demo`；`serial_wait(online, afterCursor=0)` → online@cursor=1；`serial_list` state=open/presence=online |
| ④ 读启动日志 | ✅ | `serial_read(cursor=0)` → 6 行 boot 日志（`[boot] ready`、`connection generation: 1`、`probe: none`），nextCursor=7 |
| ⑤ 写命令/读响应 | ✅ | `serial_write("status\r\n")` → bytesWritten=8；`serial_read` 续读 → TX 行 source=human，设备回显 `demo> status`、`probe=none`、`OK`（6 个 RX 事件），nextCursor=14 |
| ⑥ 注入异常/断连 | ✅ | 模拟器注入 `E (4242) ... ADC overrange` / `W (4243) ... safe mode`；`serial_wait(offline, afterCursor=1)` → offline@cursor=2（state=waiting-device）；absenceTimeoutMs=1200 → `session.error` `device/timeout`；`serial_list` state=error/presence=offline；`serial_read(cursor=0)` 保留 16 行 |
| ⑦ 最后观测/重连重识别 | ✅ | error 态行数仍为 16；重插 COM9 → `/rpc ports.list` stableId 不变；`/rpc sessions.retry` → path=COM9、stableId 不变；`serial_wait(online, afterCursor=2)` → online@cursor=3；`serial_read` 读到 `connection generation: 2`、`port: COM9`；`serial_list` state=open/online、reconnectAttempt=0 |
| ⑧ 导出证据引用 | ✅ | `serial_read(cursor=0)` 行游标 0→23、totalLines=22；`/rpc logs.read` 1478 B、eof=true、badLines=0、22 行、sha256；`serial_raw_read` 0→642 B、pageCount=1、fileRef=`raw://serial-log-2/raw.bin`、stream=persisted=642、lost=0、sha256 `c6e98518…`；报告不含宿主路径 |
| ⑨ 验证未执行 | ✅ | 报告「未验证」区块：未接真实设备/探针/调试器；未烧录、未运行固件/采集；未接外部仪器；未验证驱动/USB/UI；不声明实机通过。代码断言未调用 `devices.*`/`runs.*` |

公开面统计（最终生成运行）：

- `/health` 1 次、`/client/register` 1 次（MCP 项目级 token，clientId=1，scope=`demo-agent-loop`）
- `/mcp` 26 次（JSON-RPC：initialize / tools/list / 12 个工具调用与证据轮询）
- `/rpc` 7 次（`ports.list` ×4、`sessions.retry` ×1、`logs.read` ×2）
- `/events` 9 帧（`sessions.reset`、`session.opening`×2、`session.opened`×2、`session.error`×2、`session.closing`×1；项目级订阅不投递 `session.closed`）
- 失败公开调用：1 次，且为预期失败（步骤① `serial_open` → `port/not-found`）

五态（最终运行，全部观测）：

| 状态 | 证据 |
|---|---|
| opening | `session.opening` 帧（初次 open 与 retry 各一次） |
| open | `session.opened` 帧（初次 open 与 retry 各一次） |
| error | `session.error` 帧，`device/timeout`（absenceTimeoutMs=1200） |
| closing | `session.closing` 帧 |
| closed | `serial_close` 返回 `{closed:true}`；项目级 `/events` 未投递 `session.closed`（服务先移除注册表条目，`frameVisibleTo` 按作用域查不到；报告如实标注来源） |

## 3. 两次隔离复跑稳定性

隔离命令（外部环境也指向临时目录）：

```sh
rm -rf /tmp/demo-iso7 && mkdir -p /tmp/demo-iso7/home /tmp/demo-iso7/userprofile /tmp/demo-iso7/localappdata
env SKYLIGHT_HOME=/tmp/demo-iso7/home HOME=/tmp/demo-iso7/home \
    USERPROFILE=/tmp/demo-iso7/userprofile LOCALAPPDATA=/tmp/demo-iso7/localappdata \
    npm run demo:agent-loop -- --out /tmp/demo-iso7/run-a.html --json /tmp/demo-iso7/run-a.json
# 同样命令跑 run-b
```

| 运行 | fingerprintSha256 | 公开面 | 五态 | 证据游标 |
|---|---|---|---|---|
| 合并 1B 后 A | `3101fb188c86e720f3d7dbe3fbec7d404cff90ce8be66a6a9df5ee04f4c0f1a7` | http=2, mcp=26, rpc=7, events=9, failures=1（预期） | opening/open/error/closing/closed 全部 ✓ | line 23/22；log 1478 B；raw 642 B |
| 合并 1B 后 B | `3101fb188c86e720f3d7dbe3fbec7d404cff90ce8be66a6a9df5ee04f4c0f1a7` | 同上 | 同上 | 同上 |
| 合并 2A 后 A | `3101fb188c86e720f3d7dbe3fbec7d404cff90ce8be66a6a9df5ee04f4c0f1a7` | 同上 | 同上 | 同上 |
| 合并 2A 后 B | `3101fb188c86e720f3d7dbe3fbec7d404cff90ce8be66a6a9df5ee04f4c0f1a7` | 同上 | 同上 | 同上 |
| 合并 2B 后 A | `3101fb188c86e720f3d7dbe3fbec7d404cff90ce8be66a6a9df5ee04f4c0f1a7` | 同上 | 同上 | 同上 |
| 合并 2B 后 B | `3101fb188c86e720f3d7dbe3fbec7d404cff90ce8be66a6a9df5ee04f4c0f1a7` | 同上 | 同上 | 同上 |
| 最终生成（HTML） | `3101fb188c86e720f3d7dbe3fbec7d404cff90ce8be66a6a9df5ee04f4c0f1a7` | 同上 | 同上 | 同上 |

并入 1B/2A/2B 前后指纹完全一致，说明 main 的 operationId/deadline/cancel、operation-registry、shell 传递背压/订阅关闭语义，以及 2B F6 的 256 KiB 批次写盘/批次边界 fsync 等改动没有改变 demo 使用的 MCP/动作/会话/日志/raw **公开字段与计数**。

2B 适配说明（仅 demo 侧，不改生产契约）：2B 之后文本日志 writer 按批次写盘，`logs.read` 的 EOF 可能先于队列里的全部行可见；原 demo 用“连续两次读到同一偏移”判完成，在 2B 下偶尔会只读到 16/22 行（证据偏移 1034 vs 1478），指纹因此抖动。已改为公开面可证的完成条件：`eof=true`、`badLines=0`，且 `logs.read` 解出的行数等于 `serial_read.totalLines`，并连续两次读到同一份完整日志。最终公开面计数恢复为 http=2/mcp=26/rpc=7/events=9，证据 line 0→23/totalLines=22、logs.read 1478B/22 行/badLines=0、raw 0→642B，两次复跑指纹一致。

`fingerprint` 固定包含：步骤状态、非轮询公开调用序列、会话 session 事件序列、五态覆盖、presence 游标、行游标、日志行数、raw 偏移/长度/sha256、模拟器连接代次与写入、收尾结果。两次运行的 HTML 时间戳和日志 sha256 会因 hostTime 不同而不同，**稳定性以指纹为准，不比较文件字节**。

## 4. 隔离声明与真实数据边界

- 每次运行在 `os.tmpdir()` 下创建临时沙箱；显式把 `SKYLIGHT_HOME`、`HOME`、`USERPROFILE`、`LOCALAPPDATA`、`APPDATA`、`XDG_*`、`TMPDIR/TEMP/TMP` 指向沙箱。
- Host 的 `dataDir`、`logsDir`、发现目录、`host.lock.json` 全部显式落在沙箱；`migrate` / `launcherMigration` / `storageMigration` 显式置 `null`。
- 使用 `createMainHost` 的既有 `acquire`/`listen` 注入点：不跑启动器 spawn 竞争、不绑定真实主机命名管道；HTTP 仍是真实回环服务器。因此不会拉起/干扰本机真实 Skylight 实例，也不会打开真实串口。
- 保留沙箱检查（`--sandbox /tmp/demo-inspect`）后的全部文件：

```text
data/host-audit.json
logs/891a5924453e44da/serial-log-1/{lines.ndjson,meta.json,raw.bin,raw.index.ndjson,raw.meta.json}
logs/891a5924453e44da/serial-log-2/{lines.ndjson.gz,lines.ndjson.gz.index.json,meta.json,raw.bin,raw.index.ndjson,raw.meta.json}
```

  共 12 个文件，全部在沙箱内；`host/` 在 `dispose()` 后只剩空目录（发现文件/lock 已清除）。
- 沙箱内 `host-audit.json` 有一条旁证（**非公开面，不用于报告结论**）：`agent` / `clientKind=mcp` / `project=demo-agent-loop` / `action=serial.write` / `outcome=succeeded`。
- 本机 `~/.dsh` 与 `~/.local/state/skylight-cli` 均不存在；演示未创建它们。
- 未安装/启动 Skylight、未运行 `ensure-electron`、未打开真实串口、未连接真实设备；未修改版本号。
- 演示运行时验证了 `serial_flash` 未被调用、`devices.*`/`runs.*` 未被调用、代码中没有 `createActionDispatcher()`/`dispatchInternal()` 调用（公开面客户端只发 HTTP/WS）。

## 5. 生产文件极小接缝

| 文件 | 变更 | 说明 |
|---|---|---|
| `app/services.mjs` | +6/−1 | `createHostServices()` 新增可选参数 `transportFactory`，原样透传给 `new SerialLogService({ catalog, now, transportFactory })`；不传时与既有行为逐字相同（`SerialLogService` 构造器的既有默认仍为真 `SerialPortTransport`） |
| `package.json` | +1 | 新增 `demo:agent-loop` script；版本号未改 |

并入 main 后做了运行时核验（不触真实设备）：

- **不传 `transportFactory`**：用临时哨兵替换 `SerialPortTransport.prototype.open`，`createHostServices()` 打开 `COMX`（假端口目录、无真实端口）时命中真 `SerialPortTransport.open`，返回 `port/not-found`；`fakeOpenCalledBeforeInjected=false`。
- **传 `transportFactory`**：假 transport 的 `open` 被调用，会话创建成功；证明透传生效。
- `git diff 174b45f -- app/services.mjs` 只有上述 6 行新增/1 行替换；默认分支的行为由 `SerialLogService` 构造器的 `transportFactory ?? ((options) => new SerialPortTransport(options))` 保持不变。

没有新增 MCP 工具/动作/错误码，没有改 MCP/动作/错误码/CLI/UI，没有改测试基线。

## 6. 全量测试与 glob 隔离

`test` glob 仍是 `node --test --test-isolation=none "test/*.test.mjs"`；`demo/agent-loop/` 下没有任何 `*.test.mjs`，不会被加载。`git status` 未修改 `test/`。

本机环境为 WSL2 + Node v24.15.0。任务卡记录的 1786/1769/7/10 属于 `503d1cd` 快照；本次并入的 main 已增加 1B/2A/2B 测试，因此以合并时 main 为基准对照。为避免 Orca 当前 worktree 的 `.git` 文件（指向 `C:/...` 的 Windows 路径）额外干扰，使用干净 worktree 对照；两棵 worktree 共用同一份 `node_modules`、同一个 Node 版本。

| 代码 | tests | pass | fail | skipped | todo | 备注 |
|---|---|---|---|---|---|---|
| 中间基线 `84fb9be`（1B，干净 worktree） | 1808 | 1791 | 12 | 5 | 0 | 失败集合见下 |
| 合并 1B 后 `497bfde` | 1808 | 1791 | 12 | 5 | 0 | 与 84fb9be 失败集合逐条一致 |
| 中间基线 `0f4723c`（2A，干净 worktree） | 1820 | 1803 | 12 | 5 | 0 | 失败集合见下 |
| 合并 2A 后 `bb40f24` | 1820 | 1803 | 12 | 5 | 0 | 与 0f4723c 失败集合逐条一致；未新增失败 |
| 合并时 main `174b45f`（2B，干净 worktree） | 1832 | 1815 | 12 | 5 | 0 | 失败集合见下 |
| 合并 2B 后 `3b92967` | 1832 | 1815 | 12 | 5 | 0 | 与 174b45f 失败集合逐条一致；未新增失败 |

失败集合（合并时 main `174b45f` 与合并后 `3b92967` 完全相同；1B/2A 也是同一组环境失败）：

1. 真实 Electron 用例 5 个（`real Electron: ...`）；
2. electron 版本/重装用例 4 个（`版本一致...`、`dist/version...`、`已装 45.7.0...`、`重装后版本仍不对...`）；
3. `composition: every registered action reaches a real dependency (no *-unavailable)`；
4. `composition: profiles, guard and log settings are real files, not placeholders`；
5. `serial_session open forwards presence options and permits an intermittent open without portPath`。

环境原因（main 上同样复现，与本次改动无关）：WSL 无法运行 Windows 版 Electron（`ERR_INVALID_FILE_URL_PATH`/超时）、`ensure-electron` 的 electron dist 状态、`serial_session` 用例仍是旧期望（Host 现在会带 `agent`/`scope` 字段）、composition 用例依赖本机原生模块。未修改任何测试来凑数。

`git diff 174b45f -- test` 为空：本分支没有改动测试文件；`test/*.test.mjs` 的 164 个文件全部来自 main。`demo/agent-loop/` 下没有任何 `*.test.mjs`，不会被 glob 加载。

Orca 当前 worktree 直接跑 `npm test` 仍会因 `.git` 指向 Windows 路径额外失败 `.gitattributes` 用例；因此上表使用干净 worktree 对照。当前 worktree 的结果不作基线。

2B 已并入并验证：`174b45f` 与合并后 `3b92967` 都是 1832/1815/12/5/0，失败集合逐条一致。2B 的改动集中在 host/log-archive.js（256 KiB 批次写盘、批次边界 fsync、真实水位统计）、host/serial-session.js（getPersistenceStats 字段）与 test/log-durability.test.mjs；demo 侧的适配仅限第 3 节所述的 `logs.read` 完成判定，没有读取 Host 内部水位字段。

## 7. 未验证项与边界

- 未接真实 NUCLEO/串口；虚拟板的启动日志、命令回显、故障、重连代次均为模拟。
- 未接 ST-Link 探针/调试器；探针、目标可达性、CPU 状态未观测（虚拟板自报 `probe=none`）。
- 未烧录、未运行真实固件/采集验证；`serial_flash` 未调用。
- 未接编译、IDE、外部时序/测量仪器；无修复前后对比。
- 未验证真实 USB 枚举、PnP、驱动断开/重连与 Windows 串口行为。
- 未验证产品 UI；HTML 是静态任务日志产物，不是前端观测窗口实现。
- 公开面边界（报告已列出）：
  - `ports.list` 的 `inUse` 对真实 `open` 会话为 false（动作按内部状态名判，投影给的是 `open`）；报告不把它当在线证据，也未改生产代码。
  - 串口 TX 行按既有动作层记 `source=human`；Agent 身份由令牌记录与会话投影 `openedBy/agent` 证明。
  - 会话投影不暴露 `chip`；chip 只来自 `ports.list` 的端口目录线索。
  - 项目级 `/events` 不投递 `session.closed`；`closed` 由 `serial_close` 返回证明。
  - accepted/durable 水位公开面不可得；persisted 只用 `logs.read` 可读回字节与 raw `persistedBytes` 作等价证据。
  - 2B F6 新增的 `configuredFsyncInterval` / `lastDurableAt` / `durabilityLag` / `inFlightBytes` 只在 Host 内部 `SerialSession.getPersistenceStats()`，公开 MCP/动作面没有对应字段或动作；demo 不绕过公开面读取内部统计，因此 accepted/durable 仍如实标为不可得。
  - 2B 的批次写盘使 `logs.read` 的 EOF 可能先于全部行落盘；demo 用“连续两次完整日志（eof=true、badLines=0、行数=serial_read.totalLines）”判完成，仅改 demo 侧等待逻辑，不改生产契约。
  - 公开面无动作级进度字段，不伪造百分比。

## 8. 文件与变更统计

| 文件 | 类型 | 行数/大小 |
|---|---|---|
| `demo/agent-loop/rig.mjs` | 新增 | 333 行 |
| `demo/agent-loop/public-face.mjs` | 新增 | 303 行 |
| `demo/agent-loop/story.mjs` | 新增 | 649 行 |
| `demo/agent-loop/report.mjs` | 新增 | 706 行 |
| `demo/agent-loop/run.mjs` | 新增 | 596 行 |
| `demo/agent-loop/README.md` | 新增 | 111 行 |
| `deliverables/U-无板AgentLoop演示-任务日志.html` | 新增（生成物） | 3303 行 / 143,028 字节 |
| `app/services.mjs` | 修改 | +6/−1 |
| `package.json` | 修改 | +1 |
| `test/` | 未修改 | — |

HTML 自查：`<section>` 9 个、故事步骤 9 个、一板一页卡片 8 个、时间线 58 行；无外链（`link/script/img` 的 src/href 为空）；令牌只出现 `<redacted>`；证据引用不含宿主绝对路径。
