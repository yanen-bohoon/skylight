# U-无板AgentLoop演示-评审报告（item 101）

- **评审对象**：分支 `demo-agent-loop` @ `0387ded`（基点 `main` @ `174b45f`）
- **评审分支**：`review-demo-agent-loop`（从 `174b45f` 检出；本文件是该分支唯一新增文件）
- **评审环境**：WSL2 Linux 6.18.40.1、Node `v24.15.0`、npm `11.12.1`；无 NUCLEO、无在线串口、无探针/调试器，未启动 Skylight。
- **评审方式**：只读代码审查 + 独立隔离复跑（两次）+ 生产接缝运行时哨兵 + 全量测试 A/B + HTML 静态检查与证据回查。
- **结论**：**🟢 通过**。没有可复现的阻断项；有 5 项非阻断观察，见第 2 节。

## 1. 阻断（可复现）

无。

未发现以下问题：生产默认行为改变、公开面被绕过、真实设备/用户目录被访问、密钥或真实数据进入 HTML、九步故事失败、独立复跑指纹不一致、`test/*.test.mjs` 吞入 demo、全量测试新增失败、对外契约/动作/MCP/错误码/数据格式改动。

## 2. 非阻断观察

### N1. HTML 时间线没有列出 `sessions.reset`，事件明细 8 行与计数 9 不一致

- `demo/agent-loop/report.mjs:353` 的时间线过滤只保留 `session.*` 与 `host.state`；`sessions.reset`（首帧）不匹配，被跳过。
- 但同文件 `report.mjs:389` 的说明按 `run.events.length` 写“9 帧事件”，`run.mjs` 记录的 `/events` 帧数也确实是 9（`sessions.reset` + 3 个 `session.opening` + 2 个 `session.opened` + 2 个 `session.error` + 1 个 `session.closing`）。
- 结果：已提交 HTML 的说明文字写“35 次公开调用、9 帧事件、15 条模拟器动作”，时间线表实际是 35 + 8 + 15 = 58 行（`row-event` 8 行）；`/events` 计数 9 本身是真实的，但读者无法只从时间线逐帧复算出 9。
- 建议：把 `sessions.reset` 作为“订阅首帧”渲染出来，或把说明改成“8 个会话事件 + 1 个 sessions.reset 首帧 = 9 帧”。这是可追溯性问题，不是计数错误。

### N2. 自测记录的事件明细 `session.opening×2` 与实际 3 次不一致

- `deliverables/U-无板AgentLoop演示-自测记录.md:65` 写 `session.opening`×2；实际记录为 3 次：步骤①失败打开的 `serial-log-1` 一次、步骤③初次打开 `serial-log-2` 一次、步骤⑦ retry 一次。
- 总数 9 是正确的（`sessions.reset` 1 + opening 3 + opened 2 + error 2 + closing 1）；HTML 时间线也能看到 3 行 `session.opening`。只是括号里的分项少算了一次，建议改为 opening×3（或注明其中一次属于失败打开）。

### N3. 一板一页摘要卡没有直接列“证据引用”字段

- `report.mjs:416-470` 的八张摘要卡覆盖了设备/绑定、在线证据、操作者=Agent、当前动作/阶段、进度/等待原因、最近设备反馈、验证=未验证、最近异常；没有把行游标/raw 游标/日志字节偏移放进摘要卡。
- 证据引用在文档第 4 节“证据引用（log / raw 游标）”与步骤⑧中完整给出，因此文档整体是覆盖 C13 的；但如果按“摘要卡本身必须含证据引用”严格读，建议在“在线证据”卡补一行 `line.nextCursor=23 / log 1478 B / raw 642 B`。当前不构成阻断。

### N4. 收尾固定等待一个已知不会到达的 `session.closed`，每次运行多约 3 秒

- `run.mjs:435-437` 在 `serial_close` 成功后仍等待项目级 `/events` 的 `session.closed`，超时 3000 ms；而 `run.mjs:125-134` 与报告都已说明：服务先移除注册表条目，项目级订阅收不到该帧。因此 `cleanup.closedFrameObserved` 恒为 false，`cleanup.closedAt` 也比实际关闭晚约 3 秒。
- 该时间只进入 JSON 的 `cleanup` 摘要，HTML 的 closed 证据用的是动作返回 `{closed:true}`，不影响结论；但每次运行无谓多等 3 秒。可以改成短等待后直接按动作结果收尾，或把这次等待标注为“验证不投递”的显式探测。

### N5. 少量报告文案是硬编码；`--json` 摘要含沙箱绝对路径

- `report.mjs:200`（“启动代次 2 / boot #2 · COM9”）、`report.mjs:192`（“absenceTimeoutMs=1200”）、`report.mjs:434`（“boot generation 2”）与当前故事一致，但若以后改九步故事，报告可能与数据脱节。建议从 `step.data` 取值。
- `--json` 的 `compactSummary` 含 `sandbox.root` 绝对路径；HTML 不含。JSON 是自测摘要、不是本次 HTML 交付物，但如果把它当对外产物分享，建议去掉该字段。未发现密钥或真实设备数据。

## 3. 逐项核对

### 3.1 生产改动零行为

- `git diff --name-status 174b45f..0387ded` 只有 10 个文件：`app/services.mjs`、`package.json`、5 个 `demo/agent-loop/*.mjs`、`demo/agent-loop/README.md`、2 个 `deliverables/*`。除 `app/services.mjs` 与 `package.json` 外没有生产文件改动。
- `app/services.mjs` 的改动是纯透传（`git diff --numstat`：+6/−1）：
  - JSDoc 增加 `transportFactory?: Function`（2 行说明 + 1 行字段）；
  - 解构新增 `transportFactory`；
  - `new SerialLogService({ catalog: portCatalog, now, transportFactory })`。
- `host/serial-service.js` 在该分支没有改动；其默认值仍是 `transportFactory ?? ((transportOptions) => new SerialPortTransport(transportOptions))`（`host/serial-service.js:173`）。因此不传 `transportFactory` 时仍是真 `SerialPortTransport`。
- **运行时哨兵（本次独立执行）**：把 `SerialPortTransport.prototype.open` 替换为抛 `sentinel/real-open` 的哨兵，再调 `createHostServices()`（不传 `transportFactory`）打开 `COMX`：
  - `sentinelCalls=1`，错误消息为 `sentinel: real SerialPortTransport.open was called`，证明默认路径确实走到真 transport；
  - 传 `transportFactory` 时 `factoryCalls=1`、`fakeOpenCalls=1`、会话成功创建，证明透传生效。
- `package.json` 只新增 `"demo:agent-loop": "node demo/agent-loop/run.mjs"`（`package.json:15`）；版本仍是 `0.4.0`，与 `174b45f` 一致；没有依赖、`package-lock.json` 或安装脚本改动。
- 没有改动 `host/`、`mcp/`、`client-src/`、`locale/`、`test/` 或对外契约/动作/错误码/数据格式。

### 3.2 公开面真实性

- `demo/agent-loop/public-face.mjs` 只使用 Node `fetch` 访问 `/health`、`/client/register`、`/mcp`、`/rpc`，用 `ws` 连 `/events`；没有 import 动作分派器，没有 `dispatchInternal()`。`story.mjs` 只 import `node:crypto`，所有 Agent 动作经 `face.callTool()` / `face.rpc()`。
- `run.mjs` 用真实 `createMainHost` + `createHostServices` 起 Host；`acquire`/`listen` 仅替换启动器竞争与命名管道，HTTP 服务器仍是真实回环端口（`createHostServer` 的 `http.listen()`）。我们的运行中 `/health` 返回 pid/state/running，`/mcp` 返回真实工具结果，`/events` 收到真实 Host 帧。
- 九步调用链（本次运行实际计数）：

  | 步骤 | 公开调用 | 数量 |
  |---|---|---|
  | ① 设备未接 | `serial_status`、`ports.list`、`serial_list`、预期失败的 `serial_open` | 4（mcp 3 + rpc 1） |
  | ② 设备出现 | `ports.list`、`serial_list` | 2（rpc 1 + mcp 1） |
  | ③ 打开会话 | `serial_open`、`serial_wait`、`serial_list` | 3（mcp） |
  | ④ 读启动日志 | `serial_read` | 1（mcp） |
  | ⑤ 写命令/读响应 | `serial_write`、`serial_read` | 2（mcp） |
  | ⑥ 注入异常/断连 | `serial_read`×2、`serial_wait(offline)`、`serial_list` | 4（mcp） |
  | ⑦ 最后观测/重连 | `serial_status`、`serial_read`×2、`ports.list`、`sessions.retry`、`serial_wait(online)`、`serial_list` | 7（mcp 5 + rpc 2） |
  | ⑧ 导出证据 | `serial_read`、`logs.read`×2（轮询）、`serial_raw_read`×2（轮询+分页）、`serial_status`、`ports.list` | 7（mcp 4 + rpc 3） |
  | ⑨ 明示未验证 | 无公开调用；代码断言未调用 `devices.*`/`runs.*` | 0 |
  | 初始化/收尾 | `/health`、`/client/register`、`initialize`、`tools/list`、`serial_close` | 5（http 2 + mcp 3） |

  合计 35 次公开调用：`http=2`、`mcp=26`、`rpc=7`；与 `publicSurface.byChannel` 和 HTML 的公开面计数一致。
- `/events` 实际 9 帧：`sessions.reset` 1、`session.opening` 3、`session.opened` 2、`session.error` 2、`session.closing` 1。项目级订阅不投递 `session.closed`，报告用 `serial_close` 返回 `{closed:true}` 证明 closed，来源标注正确。
- 失败调用只有 1 次，且为步骤①预期失败 `port/not-found`（`failures[0].expected=true`）；没有非预期失败。
- 证据游标回查（独立复跑 A 的保留沙箱）：
  - `serial_read`：`nextCursor=23`、`totalLines=22`、本页 22 行；
  - `logs.read`：`nextOffsetBytes=1478`，将 `logs/.../serial-log-2/lines.ndjson.gz` 解压后正好 1478 字节、22 行、sha256 `456f3a4b…`，与 JSON 的 `evidence.logBytes` 完全一致；
  - `serial_raw_read`：`raw.bin` 正好 642 字节、sha256 `c6e98518…`，与 `evidence.rawBytes` 完全一致，`raw.meta.json` 的 `streamBytes=persistedBytes=642`、`lostBytes=0`。
  - HTML 中的游标/摘要引用不是拼出来的：它们能对回真实落盘文件。
- 没有绕过公开面读取 `accepted`/`durable` 或 `getPersistenceStats()`：demo 代码只读 `logs.read` 可读回字节与 `serial_raw_read` 的公开字段；`accepted`/`durable` 在报告里明确标为不可得。

### 3.3 隔离与安全

- `run.mjs` 每次在 `os.tmpdir()` 下 `mkdtemp` 独立沙箱，并显式设置 `SKYLIGHT_HOME`、`HOME`、`USERPROFILE`、`LOCALAPPDATA`、`APPDATA`、`XDG_*`、`TMPDIR/TEMP/TMP` 指向沙箱；Host 的 `directory`/`dataDir`/`logsDir`/`home` 全部显式落在沙箱；`migrate`/`launcherMigration`/`storageMigration` 为 `null`。
- 使用 `acquire`/`listen` 的既有注入点：不跑启动器 spawn 竞争、不绑定真实主机命名管道；`shellMode: 'never'`；`IO_WORKBENCH_SHELL_SPAWN=never`。
- 串口目录用 `rig.catalog`，传输用 `rig.transportFactory`；虚拟板不会加载/打开真实 `serialport` 设备。演示代码没有 `SerialPort.list()`/`open()` 的直接调用。
- 未安装/启动 Skylight、未运行 `ensure-electron`、未执行 `npm install`；`package-lock.json` 未改。
- 本次复跑的保留沙箱只有 12 个文件：`data/host-audit.json` 与 `logs/<project>/serial-log-{1,2}/` 下的行日志、raw、索引、meta；`host/` 在 `dispose()` 后为空目录。
- 真实用户目录检查：WSL 下 `~/.dsh` 与 `~/.local/state/skylight-cli` 不存在；`/mnt/c/Users/Administrator/AppData/Local/skylight` 存在但 mtime 为 01:44（早于本次 16:25 的复跑），说明本次运行没有写它。演示的 `LOCALAPPDATA` 指向沙箱。
- HTML 扫描：没有 `<script>`/`<link>`/`<img>`/`<iframe>`/外链 URL；`https?://`、`ws://`、`token=...` 均无；`token` 字段全部是 `<redacted>`（29 处）；没有 `/tmp/skylight-*`、`/mnt/c/`、`Administrator` 等宿主路径；只有两个证据 sha256 的十六进制串。`--json` 摘要的 `sandbox.root` 是唯一含绝对路径的产物（见 N5）。

### 3.4 HTML 质量

- 已提交 HTML：`deliverables/U-无板AgentLoop演示-任务日志.html`，143,028 字节、UTF-8、`wc -l` 3303（diff 计 3304 行）；可直接双击离线打开。
- 结构：9 个 `<section>`、9 个故事步骤、8 张一板一页摘要卡、12 张表、38 个 `<details>`；HTML 解析无未闭合/多余标签；无 `<script>`、`<svg>`、`<canvas>`、`<progress>`、`<meter>`，没有图表/波形台/仪表盘。
- 章节顺序：一板一页摘要 → 故事九步 → 时间线 → 证据引用 → 五态/单板五类状态 → 数据水位 → 未验证/边界 → 公开面证据 → 如何复跑；摘要优先。
- C13 字段：设备/绑定、在线证据、操作者=Agent、当前动作/阶段、进度/等待原因、最近设备反馈、验证=未验证、最近异常均有卡片；证据引用在独立章节和步骤⑧完整呈现（摘要卡本身未列，见 N3）。
- 九步时间线、会话公开五态（opening/open/error/closing/closed，closed 注明来自 `serial_close`）、单板五类状态覆盖、accepted/persisted/durable 水位说明都在；等待原因、离线超时、重连 generation 2、COM9 等均有记录。
- 编码：`file` 识别 `text/html; charset=utf-8`，Python UTF-8 解码与标签解析均通过；中文、`↔`、`·`、emoji 无关字符正常。
- 令牌/路径：见 3.3；HTML 不含宿主绝对路径（“如何复跑”里的 `/tmp/agent-loop.html` 是示例路径，不是本次沙箱）。

### 3.5 可复跑

- 在隔离环境独立复跑两次（均显式使用 `--out`/`--json` 写临时目录，未覆盖仓库内默认产物），两次退出码均为 0，故事 9/9，指纹均为
  `3101fb188c86e720f3d7dbe3fbec7d404cff90ce8be66a6a9df5ee04f4c0f1a7`。
- 两次公开面均为 `http=2 / mcp=26 / rpc=7 / events=9 / failures=1（预期 1）`；五态全部观测；证据均为 `line 0→23 / totalLines=22`、`logs.read 1478 B / 22 行 / badLines=0`、`raw 0→642 B / lost=0`。
- `0387ded` 的等待逻辑改动只在 demo 侧：`logs.read` 完成条件改为公开面可证的 `eof=true`、`badLines=0`、落盘行数等于 `serial_read.totalLines`，并连续两次读到同一份完整日志；没有读内部 writer 计数。两次独立复跑证明该等待逻辑稳定。
- `npm run demo:agent-loop -- --help` 的用法、`--sandbox` 不自动删除、默认运行后清理沙箱等行为与 README 一致（代码检查；非本次复跑重点）。

### 3.6 边界

- `demo-agent-loop` 没有配置 upstream，`origin` 上没有该分支，未发现 push/PR 痕迹。
- `git diff 174b45f..0387ded` 不含 `seasnake` 或任何 1B WIP 文件；seasnake worktree 里有一份未提交的 `deliverables/U-批次1-一板一页-人视图设计.md` 修改，mtime 为 11:10，早于 demo 分支活动（14:35 之后），属于既有 1B WIP，未被 demo 分支改动。
- 未动设备、安装、真实串口、真实 Skylight 数据目录；未改测试文件、版本号、MCP/动作/错误码/数据格式。
- 全量测试的 Electron 用例受 WSL/路径环境影响，见第 5 节；不属于 demo 缺陷。

## 4. 独立复跑指纹

命令（在两个不同的外部隔离环境各跑一次，产物写临时目录）：

```sh
rm -rf /tmp/review-demo-a && mkdir -p /tmp/review-demo-a/home ...
env SKYLIGHT_HOME=/tmp/review-demo-a/home HOME=/tmp/review-demo-a/home \
    USERPROFILE=/tmp/review-demo-a/userprofile \
    LOCALAPPDATA=/tmp/review-demo-a/localappdata \
    APPDATA=/tmp/review-demo-a/apdata \
    npm run demo:agent-loop -- --out /tmp/review-demo-a/run.html \
      --json /tmp/review-demo-a/run.json --keep-sandbox
```

| 运行 | 退出码 | 故事 | fingerprintSha256 | 公开面 | 证据 |
|---|---|---|---|---|---|
| 复跑 A | 0 | 9/9 | `3101fb188c86e720f3d7dbe3fbec7d404cff90ce8be66a6a9df5ee04f4c0f1a7` | http=2, mcp=26, rpc=7, events=9, failures=1（预期） | line 23/22；log 1478 B；raw 642 B |
| 复跑 B | 0 | 9/9 | `3101fb188c86e720f3d7dbe3fbec7d404cff90ce8be66a6a9df5ee04f4c0f1a7` | 同上 | 同上 |

两次 `fingerprint` 的完整 JSON 逐字相同；HTML 文件字节不同（时间戳、pid、日志行时间导致的 log sha256 不同），符合 README 的“稳定性看指纹，不看 HTML 字节”。

## 5. 全量对照

运行命令均为 `npm test`（`node --test --test-isolation=none "test/*.test.mjs"`，Node v24.15.0，同一台 WSL 机器）。

| 代码 | tests | pass | fail | skipped | todo | 说明 |
|---|---|---|---|---|---|---|
| `main` @ `174b45f`（主仓库原地） | 1832 | 1815 | 7 | 10 | 0 | 7 个环境基线失败（见下） |
| `main` @ `174b45f`（临时 worktree，与 demo 共用 aspidochelone 的 `node_modules`） | 1832 | 1815 | 12 | 5 | 0 | 与下一行逐条一致 |
| `demo-agent-loop` @ `0387ded`（同一 worktree 条件、同一 `node_modules`） | 1832 | 1815 | 12 | 5 | 0 | 与上一行逐条一致；demo 未新增失败 |
| `demo-agent-loop` @ `0387ded`（Windows 路径 worktree，主仓库 `node_modules`） | 1832 | 1813 | 9 | 10 | 0 | 7 个核心失败 + 2 个 real Electron 路径环境失败 |

- 主仓库原地 7 个失败：`composition: every registered action reaches a real dependency...`、`composition: profiles, guard and log settings are real files...`、4 个 `ensure-electron` 用例、`serial_session open forwards presence options...`。
- 同环境 A/B 的 12 个失败 = 上述 7 个 + 5 个 `real Electron` 用例（WSL 下从临时 worktree 启动 Windows Electron 的 `ERR_INVALID_FILE_URL_PATH`/超时）。两棵 worktree 的失败集合与跳过集合逐条相同。
- Windows 路径 worktree 的 9 个失败 = 上述 7 个 + 2 个 `shell-close-electron` 的 `real Electron` 用例；在同样的 Windows 路径 worktree 上对 `main` @ `174b45f` 定点跑 `test/shell-close-electron.test.mjs`，这 2 个用例同样失败（2 tests / 0 pass / 2 fail）。因此这 2 个是路径/环境问题，不是 demo 引入的失败。
- 跳过集合：主仓库原地 10 个、Windows 路径 demo 10 个，逐条相同（5 个 named-pipe、2 个 `@real-device`、2 个 `@real-ssh`、1 个假 `npm.cmd` 子进程）；同环境 A/B 都是 5 个（2 个 `@real-device`、2 个 `@real-ssh`、1 个假 `npm.cmd`），逐条相同。
- `demo/agent-loop/` 下没有任何 `*.test.mjs`；`git diff 174b45f..0387ded -- test` 为空；`test/*.test.mjs` glob 不会加载 demo。worker 自测记录的 1832/1815/12/5 在共用 `node_modules` 的同环境 A/B 中被完全复现。
- 与任务卡“7 红名单不变”的对应：主仓库原地的 7 个核心失败名单与 demo 分支完全相同；多出来的 5 个（同环境 A/B）或 2 个（Windows 路径）都是 Electron/路径环境用例，在 main 上同样复现，不是本次改动引入。

## 6. 未验证/边界

- 未接真实 NUCLEO/串口、ST-Link 探针/调试器、固件/采集、外部仪器、编译/IDE；未验证真实 USB 枚举、PnP、驱动断开/重连、Windows 串口行为与产品 UI。所有设备反馈来自 `demo/agent-loop/rig.mjs` 的虚拟板，报告已明确标注“模拟 / 未验证”。
- 未在 Windows 原生 Node 下复跑；本次评审在 WSL2 Node v24.15.0 下完成。HTML 未在真实浏览器中打开（无 GUI），已做 UTF-8/标签解析/外部资源/路径/令牌静态检查。
- `accepted`/`durable` 仍不可从公开面获得；本次没有读 Host 内部 `getPersistenceStats()` 或归档内部计数。`persisted` 只用 `logs.read` 可读回字节与 raw `persistedBytes` 作等价证据。
- 报告已如实记录公开面边界：`ports.list.inUse` 对打开中的会话仍为 false；串口 TX 行 `source=human`；会话投影不暴露 chip；项目级 `/events` 不投递 `session.closed`；公开面没有动作级进度字段。这些是既有边界，不是本次 demo 伪造或规避。
- 自测记录中的事件分项 `session.opening×2` 是文档笔误（见 N2）；HTML 的时间线省略 `sessions.reset`（见 N1）；两者都不改变 9 帧/35 次调用/指纹结论。
- `--json` 摘要含 `sandbox.root` 绝对路径（见 N5）；HTML 不含。
- 评审过程附注：清理临时 worktree 时，WSL 版 `git worktree prune` 把若干 Windows 路径 `.git` 文件视为 prunable，清掉了对应 worktree 的 admin 元数据。已按原分支/提交重建 `gitdir`/`commondir`/`HEAD`/`index` 并逐项验证：`aspidochelone`（demo）恢复为 `0387ded [demo-agent-loop]`、工作区干净；`seasnake`/`tigerfish` 的未提交工作树改动仍在；其余 worktree 的 HEAD/index 也已恢复。工作树文件与分支 ref 未受影响，demo 分支与评审分支的提交/差异不变。

## 7. 交回摘要

已独立审查 `demo-agent-loop` @ `0387ded` 的 10 文件 diff，确认生产改动只有 `app/services.mjs` 的 `transportFactory` 透传与 `package.json` 的一个 demo script，运行时哨兵证明默认仍走真 `SerialPortTransport`。独立隔离复跑两次得到相同指纹 `3101fb18…`、9/9 故事、`http=2/mcp=26/rpc=7/events=9` 与唯一预期失败 `port/not-found`，证据游标能回查到真实落盘文件；同环境全量测试与 main 逐条一致，demo 不进入测试 glob。未发现阻断项；剩余为 5 项非阻断观察（HTML 时间线未列 `sessions.reset`、自测记录 opening 分项笔误、摘要卡未直接列证据引用、收尾固定 3 秒等待、少量硬编码与 JSON 沙箱路径），本报告已提交到 `review-demo-agent-loop`。
