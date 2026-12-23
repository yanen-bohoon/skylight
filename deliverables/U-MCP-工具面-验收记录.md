# MCP 工具面验收记录（独立主机 + stdio 代理 + HTTP 端点）

- 日期：2026-12-14
- 代码基线：main `f41a087`（U39 主机入口已合入）
- 验收人：刘照鑫（协调人自测，真实进程/真实客户端，无 mock）

## 结论（一句话）

MCP 工具面在本机真实跑通：主机冷启动 → 发现文件 → stdio 代理 9 个工具 → HTTP `/mcp`
带令牌可用、无令牌 401 → 真实 agent（Claude Code）成功调用 `serial_status` → 优雅关机后
发现文件清空、进程退出。首次验收时「真实串口设备读输出」和「真实 SSH 会话」两项本机环境
不具备（无 COM 设备、12222 未监听、sshd 已停止），负向路径已验；同日傍晚设备与隧道就绪后
两项均已补做实机验收并通过（见第十节）。

## 一、主机与发现文件（真实子进程）

`node app/main.mjs --shell=never`（U39 补的入口）真实拉起主机；由代理用
`--shell=auto` 拉起时 stderr 为：

```
[mcp] 主机没有在运行，按 --shell=auto 尝试启动一次
[mcp] 主机已就绪（pid 53672）
```

发现文件 `%LOCALAPPDATA%\io-workbench\host-<pid>-<token8>.json`：

```json
{ "v": 1, "url": "http://127.0.0.1:63577", "pid": 53672, "token": "<43 字符 base64url>" }
```

`POST /rpc host.status`（壳令牌）返回 `state: "running"`、`protocol: 2`、`version: "0.4.0"`、
`shell.attached: false`。

## 二、stdio 代理 `mcp/proxy.mjs` 冷启动（隔离子目录）

隔离 `IO_WORKBENCH_HOME` 后从零拉起：代理 → 主机 → `/client/register` 换项目令牌。

| 步骤 | 结果 |
| --- | --- |
| `initialize` | `serverInfo: {name: "dsh-pane-serial", version: "0.2.0"}` |
| `tools/list` | 9 个工具，顺序与冻结契约一致：serial_status / serial_list / serial_open / serial_write / serial_read / serial_close / ssh_open / ssh_exec / ssh_close |
| `serial_status` | `{"ok":true,"host":{"running":true},"sessions":[]}` |
| `serial_list` | `{"ok":true,"projectKey":"<代理 cwd>","sessions":[]}` |
| `serial_open`（不存在的 COM） | `{"ok":false,"error":{"code":"port/not-found","message":"Opening COM_ACCEPTANCE_NONE: File not found","details":{"cause":"PortOpenFailed"}}}`，`isError: true`，进程不崩 |

## 三、HTTP `/mcp`（同一主机，根令牌）

`POST <url>/mcp`，请求头 `x-io-workbench-token`：

- `initialize` → 200，`protocolVersion: "2025-06-18"`，`capabilities.tools.listChanged: false`，
  `serverInfo.name: "dsh-pane-serial"`，带 `instructions`（串口/SSH 走共享会话的口径）。
- `tools/list` → 200，同样 9 个工具。
- `tools/call serial_status` → 200，正文含 `host.state: "running"`、`pid`、`startedAt`、
  `protocol: 2`、`version: "0.4.0"`、`shell: {attached:false,pid:null,windowOpen:false}`。
- 不带令牌 → **401**。

## 四、真实 agent 调用（Claude Code 2.1.341，`--mcp-config`）

用与 Orca 同一套 Claude Code，把 `io-workbench` 指向 `mcp/proxy.mjs`，让它只调一次
`mcp__io-workbench__serial_status`：

```json
{"ok":true,"host":{"running":true},"sessions":[]}
```

`is_error: false`、`num_turns: 3`、`permission_denials: []`。即：**agent 侧零定制，
标准 MCP 客户端开箱可用**。

## 五、bot 自身接入（项目级 `.mcp.json`）

Orca 的 `bot-tools.json` stdio 注入在本机 Orca 版本上不可用（见第六节），改用 bot 目录的
项目级配置 `C:\Users\Administrator\.orca\bots\bot\.mcp.json`（只对 bot 目录里的会话生效）：

```json
{ "mcpServers": { "io-workbench": {
  "command": "/mnt/c/Program Files/nodejs/node.exe",
  "args": ["C:\\Users\\Administrator\\Documents\\projects\\dsh-io-workbench\\mcp\\proxy.mjs"] } } }
```

在该目录内**不带** `--mcp-config` 起新会话，直接拿到工具并返回同样的
`{"ok":true,"host":{"running":true},"sessions":[]}`。下一个 Orca bot 会话应同样装载
（bot 会话参数为 `--setting-sources=user,project,local`、cwd=bot 目录，本次已按同条件验证）。

## 六、Orca `bot tools` 注册现状（上游缺陷，不是本仓库问题）

- `orca bot tools --json`：`own` 里 `serial-mcp`、`io-workbench` 两条都在，
  但 `problems` 两条都是 `{kind:"failed"}`；bot 会话提示
  `serial-mcp (ENOENT): "Executable not found in $PATH: stdio"`。
- 本会话启动参数**没有** `--mcp-config`，bot 目录与 `~/.claude.json` 里也没有任何
  `mcpServers` 配置——说明服务器是 Orca 运行时注入的，注入把 transport 名 `stdio`
  当成了可执行文件。与 2026-12-13 在 dsh 侧定位到的
  `resolveMcpConfigs`（只认「不带 type 的 stdio」和 `type:"http"`）是同一条上游兼容性缺口。
- 服务器本身没问题：同一台机器、同一条命令，用真实 MCP 客户端和真实 agent 都跑通了（第二、四节）。
- 两条出路：① 等 Orca/dsh 修注入格式；② 本仓库侧用项目级 `.mcp.json`（已落地）或
  等宿主提供固定 HTTP 端点后用 `type:"http"` 注册。

## 七、环境限制与负向路径（首次验收当时）

- 本机 `GetPortNames()` 为空，没有可用串口设备：未做「开真会话读输出」。
- SSH 目标未开：127.0.0.1:12222 拒绝连接、Windows sshd 已停止。经 HTTP `/mcp` 调
  `ssh_open({host:"127.0.0.1",port:12222,username:"root"})` 得到干净失败
  `{"ok":false,"error":{"code":"ssh/connection-failed","message":"SSH connection failed: connect ECONNREFUSED 127.0.0.1:12222"}}`，
  `isError: true`，主机不崩。

## 八、关机与清理

`POST /rpc host.shutdown`（壳令牌）→ `{"accepted":true,"total":0}`；随后：

- 代理进程退出码 0；
- `%LOCALAPPDATA%\io-workbench\` 里发现文件与 `host.lock.json` 全部清除；
- `/health` 不可达；
- 主机进程 `Get-Process` 查无此 pid。

## 九、复现

验收脚本是一次性探针，不随仓库提交：按本文命令序列即可复现（Windows node 直跑）。
关键前置：`npm install` 已装依赖；`mcp/proxy.mjs` 与 `app/main.mjs` 均为 main `f41a087`。

## 十、实机验收（2026-12-14 傍晚）：真实间歇串口设备 + 真实 SSH

### 10.1 真实串口 COM20（ESP32 LoRa，间歇出现）

- 设备特性：owner 说明「间歇」——每 5 分钟出现一次；探针在 3 分钟期限内轮询 `serial_open`，16:14 命中。
- 探针：一次性脚本（不随仓库提交），stdio 代理 `mcp/proxy.mjs`，临时项目目录 + 临时
  `IO_WORKBENCH_HOME`，`IO_WORKBENCH_SHELL_SPAWN=never`，真实主机子进程。
- 结果：

| 步骤 | 结果 |
| --- | --- |
| `serial_open({port:"COM20", baudRate:115200})` | `ok:true`，会话 `serial-log-91`，native 传输，`warnings: []` |
| `serial_read({sessionId})` | 真实设备输出 `I (3113) BSP_LORA: LoRa payload sent: 240 bytes` |
| `serial_write({sessionId, text:"\r\n"})` | `bytesWritten: 2` |
| 再次 `serial_read` | `ok:true` |
| `serial_close({sessionId})` | `closed:true` |

`ACCEPTANCE RESULT: ROUND-TRIP OK`。

### 10.2 真实 SSH（127.0.0.1:12222 → Mac Studio）

- 隧道：Win 侧 frpc visitor（`C:\Users\Public\dsh-frpc.ini`，`server_name = ssh-mac`，
  `bind_port = 12222`）拉起后 `Test-NetConnection 127.0.0.1 -Port 12222` = True。
- 先独立验证端点：系统 OpenSSH `a001@127.0.0.1 -p 12222` + `C:\Users\Administrator\.ssh\mac_id_ed25519`
  → `Darwin 001deMac-Studio.local 24.6.0 ... RELEASE_ARM64_T6041 arm64`，exit 0。
- MCP 探针（同一 stdio 代理口径，真实主机子进程）：

| 步骤 | 结果 |
| --- | --- |
| `ssh_open({host:"127.0.0.1", port:12222, username:"a001", keyPath:"C:\\Users\\Administrator\\.ssh\\mac_id_ed25519", name:"u45-mac-accept"})` | `ok:true`，会话 `ssh-1`，`transport:"ssh"`，`openedBy:"agent"` |
| `ssh_exec({sessionId, command:"uname -s; whoami; echo MCP-ACCEPT-OK"})` | stdout 含 `Darwin` / `a001` / `MCP-ACCEPT-OK`；`exitCode:0`、`exitCodeKnown:true`、`completion:"sentinel"` |
| `ssh_exec({sessionId, command:"sw_vers -productVersion"})` | `15.6`，`exitCode:0` |
| `ssh_close({sessionId})` | `closed:true` |

`ACCEPTANCE RESULT: SSH ROUND-TRIP OK`。

- 说明：面板档案 `profile-f050f7920c33` / `profile-5e62d40890bb`（托管密钥）保持可用；
  探针显式传 `keyPath` 是为了把验收与 bot 自带宿主存储隔离开，工具面两种入参路径与冻结契约一致。

### 10.3 清理

- 两个探针各自拉起的主机进程已随脚本退出（事后查 `node.exe` 命令行含 `u45` 的进程为空）；
- 12222 隧道验收后保留运行，方便 owner 直接使用。注意 `停止访问.bat` 会 `taskkill /f /im frpc.exe`，
  会把 OmniHost / Magpie 的 frpc 一起杀掉，别在它们在线时用。
