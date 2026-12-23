# 专家意见跟进（二）：正式包（安装版 8513788）短联合验证

- 日期：2026-12-23（本地时间）
- 被测安装包：`C:\Users\Administrator\AppData\Local\Programs\Skylight\明窗.exe`（release 安装版）
  - `VERSION`：`version=0.4.0`、`sourceHead=8513788582caa620f58f63438ba27e0ea78f54ab`、`sourceDirty=False`、`builtAt=2026-12-23T02:26:56.5660937+08:00`、`nodeVersion=v24.15.0`
  - exe SHA-256：`cb24824d63e559f46e062e9d26ab13a77c098c37f41c8eaf07a9ab8825111181`
  - `install-manifest.json`：`version=0.4.0`，sourcePackage `D:\rune-b7-release\明窗 0.4.0 正式包`，files=1044
- 测试方式：真实 Windows 窗口（安装版 `明窗.exe`，`--window-script` 驱动）+ 真实 OS 可见性/最小化/恢复/尺寸变化（Win32 `ShowWindow`/`SetWindowPos`）+ 真实授权 Mac SSH（`a001@127.0.0.1:2223`，经 Windows OpenSSH ssh.exe）。**不是** headless、不是 fake Host、不是模拟 SSH。无截图。
- **重要中断说明**：主联合运行（`main-run2.ps1`）在约 `08:47:00`（应用内 `now≈40.4s`，脚本刚执行到 `resize-1` 标记）被用户中断，用户消息为“**不要再测试弹出了 打断我工作了**”。已立即停止本次启动的 runner/app/Host，其后**不再启动任何真实窗口/弹窗测试**；因此主运行未执行到脚本结尾（`resize-2`/`AFTER-RESIZE`/`end`），未采集到预定的最终 `sessions.list`、`ssh.snapshot`、`ssh.read transcript`、`ssh.archive.now/get` JSON。本报告只使用中断前已落盘的日志/帧日志、此前已完成的 smoke/置顶最小化/单 SSH/双 SSH 探测，以及只读拉取的 Mac 源端日志；未做项与未验证项均如实列明，不补测、不伪造。

---

## 0. 结论摘要（逐项）

| 项 | 状态 | 真实/模拟 | 已验证范围与关键缺口 |
|---|---|---|---|
| 1) 最小化/恢复（真实 OS 事件） | **部分已验证**（受控最小化/恢复本身已验证；主联合运行只验证到隐藏→恢复） | 真实 | `topmost-test`（无会话）完成受控 `SW_MINIMIZE`→`SW_RESTORE`：隐藏期间 `hides=1`、`hidden_polls/hidden_events` 增长、`renders` 停滞、`drains/events` 继续、`queue_drops=0/0`、无 panic；恢复后 `shows=1`、`renders` 重新增长、无 panic。主运行真实 SSH 负载下同样观测到长隐藏期（1800 帧 `Skipped`、0 次 presented）与 `SW_RESTORE` 后 `shows=1`/重绘恢复，但主运行的隐藏起点早于脚本 `SW_MINIMIZE`，不能作为受控最小化切换证据；且主运行被中断，无最终关闭/最终快照/像素级“旧画面覆盖”验证。 |
| 2) 双栏一忙一闲（真实 Mac SSH） | **部分已验证**（真实两会话 + 空闲栏输出 + 界面按键已验；端到端忙栏显示完整性未验） | 真实 | Mac 授权 SSH 两会话 `ssh-1=mac-busy`、`ssh-2=mac-idle`；忙栏源端 3000 行连续序号 + DONE（3001 行、`bad_seq=0`）；忙栏洪泛期间经真实窗口脚本切到闲栏并执行 `echo IDLE-PING-1/2` 与分屏后 `echo IDLE-AFTER-SPLIT`，Host `ssh.snapshot` 以**整行精确匹配**分别观测到输出 `IDLE-PING-1`（13.708s）、`IDLE-PING-2`（15.795s）、`IDLE-AFTER-SPLIT`（36.972s），`queue_drops=0/0`、`pressure=Low`、无 panic。**缺口**：① 应用源码中 SSH 会话分屏副栏只显示占位“SSH 终端”（`display.rs:3408`，`split_pane_inner` 只读 log 行，SSH 不订阅 log stream），不支持“两个 SSH 终端同屏双栏”，主运行 `split_rows=0/0`；② 主运行被中断，未取得忙栏最终屏幕/transcript/archive，无法核对“3000 行序号↔显示/归档”完整性，无法证明端到端无静默缺口。 |
| 3) 慢显示/记账 | **未验证/未做** | —（未运行） | 未实现/未运行慢 WS 客户端，也未在真实窗口中制造可计量的显示慢消费；`queue_drops`/溢出横幅/客户端缺口与源端序号、归档、Agent 读取的分账未测。串口 raw 归档与 serial Agent 读取未验证。 |
| 4) 授权 SSH 的 VT 抽查（切换/重连/尺寸） | **部分已验证**（切换/分屏键与 Win32 尺寸变化已执行并观测；重连未做） | 真实 | 真实按键执行 tab 切换、`layout-toggle` 三次（横/竖/关）、滚轮、`ssh-resize`；P2 `vt_gen_purges`、`log_clears`、`ssh_rows`（缓存 hits/misses）随 **tab 切换**推进且无 panic；`layout-toggle` 标记正常但相邻采样未见 P2 代次清理变化。Win32 `SetWindowPos` 1024x700→1280x820→最大化→恢复均返回真实矩形（见时间线），期间帧持续 `Drawn/presented`；`ssh-resize` 仅执行一次、无后续 snapshot。**未做**：断开/远端 exit 后重连。**未验证**：尺寸变化后终端重排内容、像素级旧画面覆盖/串会话、恢复后屏幕内容（无截图；主运行未采最终 snapshot）。 |
| 5) 未验证范围与边界 | 见 §4 | — | 无截图、真实窗口可观测性仅 P1/P2/frame log；串口未操作（见下）；重连、慢显示记账、归档/Agent 读取未做；主运行被中断且非自然退出。 |
| 6) 报告与提交 | 已完成 | — | 本报告 + `followup-official-logs/` 小文本证据 + README 索引行；提交信息 `专家意见跟进：正式包短联合验证`（提交 SHA 由 worker_done 回报）。 |

---

## 1. 执行方式、隔离与合规

### 1.1 隔离启动

- 所有运行使用隔离目录（D 盘）：`D:\rune-followup-official\<run>\home` 作为 `SKYLIGHT_HOME`，`SKYLIGHT_INSTANCE=followup-<run>`；不写真实 `%LOCALAPPDATA%\skylight`。
- 环境变量：`SKYLIGHT_HOME`、`SKYLIGHT_INSTANCE`、`SKYLIGHT_P1_METRICS=1`、`SKYLIGHT_STDERR_LOG=1`、`SKYLIGHT_R3_FRAME_LOG=<out>\frames.csv`；**不设置** `SKYLIGHT_SOURCE`（生产入口自动拉起安装版自带 Host：`runtime\node.exe app\main.mjs --shell=never`）。
- 启动命令形态（PowerShell 5.1，`Start-Process ... -RedirectStandardOutput/-RedirectStandardError` 捕获 GUI 进程 stdout/stderr）：

```powershell
Start-Process -FilePath $exe -ArgumentList @('--window-script', $script) -PassThru `
  -RedirectStandardOutput (Join-Path $out 'stdout.log') `
  -RedirectStandardError  (Join-Path $out 'stderr.log')
```

- 窗口脚本 JSON 用 UTF-8 **无 BOM** 写入（`UTF8Encoding($false)`），否则 rune 报 `expected JSON value at line 1, column 1 (byte 0)`；脚本输出 `rune-script-window`、`rune-mark <name> <t> <elapsed>`、`rune-script-done`。
- Host discovery 文件位于 `<SKYLIGHT_HOME>\skylight\host-<pid>-<token8>.json`（含 `pid/url/token`）；RPC 为 `POST <url>/rpc`，header `x-skylight-token: <token>`，body `{"action":...,"params":...,"client":{"kind":"shell"}}`。全程只操作本次隔离实例产生的 PID/Host，未触碰桌面既有 `明窗.exe`（PID 40320）与其 Host（PID 37956）。
- 授权 Mac SSH：仅在 Windows 侧调用 `C:\Windows\System32\OpenSSH\ssh.exe -p 2223 -o BatchMode=yes -i C:\Users\Administrator\.ssh\mac_id_ed25519 a001@127.0.0.1`（部分调用加 `-o UserKnownHostsFile=NUL -o StrictHostKeyChecking=no`）。仅用于创建授权 SSH 会话、跑 Mac 端忙栏源脚本和只读拉取源端日志；未连接其他主机。副作用：Windows `known_hosts` 可能新增 `[127.0.0.1]:2223` 条目（早期 ssh 未禁用 known_hosts），未修改其他配置。

### 1.2 指标口径（读源码确认，避免误读）

来自 `app/src/main.rs:2228`（P1）与 `app/src/main.rs:2262`（P2）：

- P1：`drains`/`events` 为已应用事件计数；`lines` 为日志行（SSH 会话不走 serial 日志流，故 SSH 运行 `lines=0`）；`hidden_polls`/`hidden_events` 仅在窗口非 `live_visible` 时累积；`hides`/`shows` 为可见性状态切换次数；`renders` 为渲染 tick 计数；`queue_drops=events/lines` 为 EventHub 每会话队列丢弃累计；`pressure/backlog_max` 为应用事件队列状态。
- P2：`vt_rows=hits/misses/total`、`ssh_rows=ssh_hits/ssh_misses`、`serial_rows=serial_hits/serial_misses` 是**行缓存命中/未命中次数**（不是终端行数）；`vt_len` 为缓存条目数；`vt_evict` 为有界缓存淘汰数（非数据丢失）；`vt_gen_purges` 为面板 generation 变化时清理的旧代次条目累计（切换/重连/resize 时增长属预期）；`split_rows` 为副栏 log 行缓存命中/未命中。

### 1.3 测试运行清单（均在用户中断前完成；主运行除外）

| 运行 | 目的 | 状态 |
|---|---|---|
| `smoke` | 隔离安装版启动/窗口脚本/Host discovery/RPC/metrics 打通 | 完成，自然结束 |
| `topmost`（`probe3`） | 置顶窗口 + 受控 Win32 `SW_MINIMIZE`→`SW_RESTORE`（无会话） | 完成，被测 app 由 runner `CloseMainWindow` 后正常退出（`rune-script-done`） |
| `one`（`one-ssh`） | UI 表单路径新建单真实 Mac SSH（`mac-busy`）+ 输入 `echo READY-ONE` | 完成，app 由 runner 关闭 |
| `two`（`probe2`） | RPC 建两真实 Mac SSH + tab/分屏键探测（未置顶，遮挡误报 `hides=1`） | 完成，仅作按键/VT 辅助证据 |
| `main`（`main-run2`） | 正式最小化/恢复 + 双栏一忙一闲 + Win32 resize/maximize + VT 切换联合运行 | **被用户中断**（约 40.4s，脚本 `resize-1` 后），仅有中断前日志/帧日志 |

---

## 2. 逐项结果

### 2.1 正式包 Windows 最小化/恢复（真实 OS 事件）

#### 2.1.1 启动/脚本打通（smoke，真实安装版 + 真窗口）

- 隔离 `SKYLIGHT_HOME` 启动，脚本标记 `smoke-start`(1.5s)、`smoke-end`(4.0s)，stdout 输出 `rune-script-done 4 4.012`；Host discovery 生成；stderr 有 `P1_METRICS/P2_METRICS`；末行：`now=8.367 drains=13 events=10 lines=0 hides=0 shows=0 renders=5 queue_drops=0/0`；P2 无会话缓存全 0；无 panic。运行时 `/health` 返回 `version=0.4.0/protocol=2`，`/rpc sessions.list` 正常（只读探测，输出未另存文件）。
- 证据：`followup-official-logs/smoke-stdout.log`、`smoke-stderr.log`、`smoke-frames.csv`。

#### 2.1.2 受控 Win32 最小化/恢复（`topmost-test.ps1`，真实 OS，无会话）

操作：窗口出现后 `ShowWindow(SW_SHOW)`（5）+ `SetForegroundWindow` + `SetWindowPos(HWND_TOPMOST=-1, flags=3)` 置顶；runner 等 9s 后 `ShowWindow(SW_MINIMIZE=6)`，等 4s 后 `ShowWindow(SW_RESTORE=9)`，再等 4s `CloseMainWindow`；脚本只输出 `start/mid/end` 标记（无 UI 操作）。

P1 关键采样（完整见 `topmost-stderr.log`）：

| now(s) | renders | hides | shows | hidden_polls | hidden_events | drains | events | queue_drops |
|---:|---:|---:|---:|---:|---:|---:|---:|---|
| 10.676 | 4 | 0 | 0 | 0 | 0 | 13 | 13 | 0/0 |
| 12.678 | 5 | 0 | 0 | 0 | 0 | 14 | 14 | 0/0 |
| 14.680 | 6 | **1** | 0 | **1** | **1** | 16 | 15 | 0/0 |
| 16.668 | **6（不增）** | 1 | 0 | **2** | **3** | 17 | 17 | 0/0 |
| 18.683 | **8（恢复）** | 1 | **1** | 4 | 5 | 21 | 20 | 0/0 |
| 20.685 | **9** | 1 | 1 | 4（不再增） | 5（不再增） | 22 | 21 | 0/0 |

帧日志（`topmost-frames.csv`）：`Drawn=11`、`Unchanged=6`、`Skipped=3`、`presented=7`、`ready=1`。隐藏窗口内出现连续 `Skipped`（14.789s、16.749s×2），恢复后 16.794s 重新 `Drawn` 并 `presented`；无 panic/error 文本；stdout 正常 `rune-script-done 12 12.000`。

**判定（真实 OS，已验证）**：受控最小化后 `hides=1`，隐藏期间 `hidden_polls`/`hidden_events` 增长、`renders` 保持 6 不增，`drains`/`events` 继续增长、`queue_drops=0/0`；恢复后 `shows=1`、`renders` 重新增长且 `hidden_*` 停止增长；无崩溃/panic。**未验证**：像素级“恢复后无旧画面覆盖”（无截图，无会话内容），以及有负载时受控最小化（由主运行部分补充但非干净切换）。

#### 2.1.3 主联合运行（真实 SSH 负载，不完整，仅中断前证据）

时间线（`main-partial-runner.log`，相对启动墙钟，本地 08:46:19.840 起；`rune-mark` 的 `t` 为脚本墙钟）：

| 时刻（本地/相对） | 事件 |
|---|---|
| 08:46:19.840 / 0s | launch 安装版（隔离 home/instance）；08:46:23.631 置顶 |
| 08:46:24.250 / 4.45s | RPC `ssh.open` → `ssh-1`（mac-busy）成功 |
| 08:46:24.593 / 4.79s | RPC `ssh.open` → `ssh-2`（mac-idle）成功 |
| 08:46:24.900 / 5.10s | 窗口脚本 `start` 标记；随后 **≈5.4s 进入隐藏**（早于任何 tap；见下） |
| 08:46:30.744 / 10.94s | `busy-sent`（UI 输入并发送忙栏命令） |
| 08:46:33.510 / 13.71s | `ssh-2` snapshot 观测到 `IDLE-PING-1` |
| 08:46:35.596 / 15.80s | `ssh-2` snapshot 观测到 `IDLE-PING-2` |
| 08:46:37.932 / 18.13s | runner 调用 Win32 `ShowWindow(SW_MINIMIZE)`，`iconic=True` |
| 08:46:41.967 / 22.17s | runner 调用 `ShowWindow(SW_RESTORE)`，`iconic=False` |
| 08:46:43.188 / 23.39s | `SetWindowPos` 1024x700 → rect `52,52,1076,752` |
| 08:46:45.204 / 25.40s | `SetWindowPos` 1280x820 → rect `52,52,1332,872` |
| 08:46:46.422 / 26.62s | `ShowWindow(SW_MAXIMIZE)` → rect `-8,-8,1928,1048` |
| 08:46:47.941 / 28.14s | `ShowWindow(SW_RESTORE)` → rect `52,52,1332,872` |
| 08:46:49.60–54.25 / 29.8–34.45s | `quiet-15/20/25`、`split-h`、`split-v`、`split-off` 标记 |
| 08:46:56.773 / 36.97s | `ssh-2` snapshot 观测到 `IDLE-AFTER-SPLIT` |
| 08:46:59.191 / 39.39s | `resize-1` 标记（`ssh-resize` 已 tap） |
| ≈08:47:00.3 / 40.4s | **用户中断，runner/app 停止**（最后 P1 `now=40.416`） |

P1 关键采样（完整见 `main-partial-stderr.log`）：

| now(s) | renders | hides | shows | hidden_polls | hidden_events | drains | events | queue_drops |
|---:|---:|---:|---:|---:|---:|---:|---:|---|
| 4.346 | 3 | 0 | 0 | 0 | 0 | 9 | 14 | 0/0 |
| 5.431 | 10 | **1** | 0 | 0 | 0 | 18 | 24 | 0/0 |
| 10.986 | 10 | 1 | 0 | 106 | 88 | 124 | 112 | 0/0 |
| 21.210 | **10** | 1 | 0 | **1584** | **875** | 1602 | 899 | 0/0 |
| 22.220 | **30** | 1 | **1** | **1818** | **995** | 1855 | 1043 | 0/0 |
| 25.236 | 382 | 1 | 1 | 1818 | 995 | 2207 | 1475 | 0/0 |
| 30.257 | 970 | 1 | 1 | 1818 | 995 | 2795 | 2186 | 0/0 |
| 32.483 | 1122 | 1 | 1 | 1818 | 995 | 2947 | 2427 | 0/0 |
| 40.416 | 1142 | 1 | 1 | 1818 | 995 | 3148 | 2464 | 0/0 |

帧日志摘要（`main-partial-frames-summary.txt`）：全程 `enc Drawn=793, Skipped=1800, Unchanged=14`，`pres presented=768, none=21`。在约 5.4–22.1s 的隐藏窗口内：`enc Skipped=1800`、`presented` 仅边界 2 次（5.409s 最后一次隐藏前，下一次 presented 为 22.154s 恢复时），中间约 16.6s 无任何 presented；恢复后 22.2–23.4s 立即 `Drawn=73 / presented=71`；后续 resize/最大化/分屏期间持续 `Drawn/presented`。全 stderr 无 `panic`/`error`/`crash` 文本；进程因用户中断而终止（非 panic，无最终自然退出摘要）。

**判定**：主运行真实负载下验证了“隐藏期间 `hidden_polls/hidden_events` 大幅增长、`renders` 冻结（10 保持约 16s）、`drains/events` 继续（18→1855 / 24→1043）、`queue_drops=0/0`；`SW_RESTORE` 后 `shows=1`、`renders` 恢复增长（10→30→1142）”，以及隐藏期间脚本 tap/输入仍被执行、Host 仍继续应用事件（空闲栏输出被 snapshot 观测到）。**但不是干净的受控最小化**：`hides` 在 `now 4.346→5.431` 已由 0→1，早于 runner 在 18.132s 的 `SW_MINIMIZE`（触发原因无法由日志判定，可能为遮挡/系统可见性判定/人工最小化），因此外部 `SW_MINIMIZE` 未产生新的 hide 计数；受控切换证据以 §2.1.2 为准。主运行未被允许跑完，无最终关闭/快照/像素级旧画面校验。

---

### 2.2 双栏一忙一闲（真实授权 Mac SSH）

#### 2.2.1 准备与真实 SSH 会话

- `one`：经窗口脚本 `new-session`→`new-session-choice-1`（SSH）→`ssh-mode`→`dropdown-option-1`（external）→填 host/port/user/identity/name→`ssh-open` 创建 `ssh-1`（mac-busy），随后输入 `echo READY-ONE`。运行时控制台 RPC 输出（未另存 JSON）显示会话 open/online、snapshot/transcript 含 `READY-ONE`；日志侧 P1 末行 `now=23.048 drains=264 events=37 lines=0 hides=0 shows=0 renders=21 queue_drops=0/0`，P2 `vt_rows=59/55/114 ssh_rows=59/55 vt_len=31 vt_gen_purges=24 log_clears=4`，帧 246 presented、无 panic。
- `two`：RPC `ssh.open` 直连创建 `ssh-1`/`ssh-2` 两真实会话；窗口脚本执行 `tab-ssh-1`、`tab-ssh-2`、`layout-toggle` 两次（stdout 有 `after-tab1/after-tab2/after-split/end` 与 `rune-script-done 17 17.001`）；P2 从 `vt_rows=0/24/24` 到 `60/108/168`、`vt_gen_purges 0→24→78`、`log_clears 4→5`、`split_rows=0/0`、`queue_drops=0/0`。该轮窗口未置顶，`hides=1` 导致 `renders` 全程卡 4，故仅作按键/VT 辅助证据，不作为可见性/显示证据。
- `main`：同样两真实会话（`open-ssh-1.json`/`open-ssh-2.json` 保存了 `ssh.open` 返回，含 `sessionType:"ssh"`、`name:"mac-busy"/"mac-idle"`）；忙栏命令由真实窗口 UI 粘贴/发送，脚本动作全部走真实 UI key。

#### 2.2.2 忙栏源端与空闲栏输出（主运行，中断前）

- 忙栏在 `ssh-1` 通过 `ssh-input`+paste+`ssh-send` 发送：
  `python3 /tmp/rune-followup-official/emit_busy.py 3000 0.005 10 /tmp/rune-followup-official/busy-main.log`
  （每行写入 `BUSY-%05d payload-xxxxxxxxxxxxxxxxxxxxxxxx`，共 3000 行；每 10 行 flush；末尾 `BUSY-DONE-03000`；每行源端时间写 `busy-main.log`）。
- Mac 源端日志只读核对（`mac-source-busy-summary.txt`）：`3001` 行；前 3000 行首列序号与行号完全一致（`bad_seq=0`），第 3001 行为 `DONE 21.104374`；首行 `1 0.000009`、末两行 `2999 21.089299`/`3000 21.096820`；sha256 `e5fabed0…c8c42`。即**源端输出序列完整连续，约 21.10s 发完 3000 行**。
- 忙栏洪泛期间，窗口脚本切到 `ssh-2`（mac-idle）并输入命令；runner 每 ~120ms 调 Host `ssh.snapshot(sessionId=ssh-2, maxRows=40, maxChars=8000)`，要求返回的 `lines` 数组**包含整行** `IDLE-PING-1`/`IDLE-PING-2`/`IDLE-AFTER-SPLIT`（不含 echo 命令回显行本身），观测时间：
  - `IDLE-PING-1`：13.708s（发送 tap 约 13.44s，输出 <~0.3s 出现）
  - `IDLE-PING-2`：15.795s（发送 tap 约 15.44s）
  - `IDLE-AFTER-SPLIT`：36.972s（`split-off` 后、`tab-ssh-2` 输入并发送于约 36.54s）
- 同一时期窗口脚本动作（stdout 标记齐全到 `resize-1`）：`tab-ssh-1`(约 6.6s)、`tab-ssh-2`(约 12.1s)、滚轮上/下（约 16.3/16.6s）、`tab-ssh-1`(约 17.1s)、`layout-toggle` 三次（约 31.1/32.6/34.1s）、`tab-ssh-2`(约 35.6s)、`tab-ssh-1`(约 38.1s)、`ssh-resize`(约 39.0s)；无 `rune-script-error`，无 panic。
- 指标侧：隐藏期间 `queue_drops=0/0`、`pressure=Low`、`backlog_max=8/0`；恢复后忙栏缓存计数快速推进：P2 `ssh_rows` 从 `now=22.22` 的 `121/431` 增至 `now=32.483` 的 `694/17078`，随后 33.98–35.48s 维持 `694/17078`（与源端约 21.10s 结束、应用侧 32.48s 消化完的时间吻合）；`vt_len` 达上界 `2048`，`vt_evict` 累计 `14861`（行缓存有界淘汰），`log_clears` 6→8，`vt_gen_purges` 169→2241（36.58s 采样，对应约 35.6s 的 `tab-ssh-2` 切会话）→2305（38.99s 采样，对应约 38.1s 的 `tab-ssh-1` 切回）；全程 `queue_drops=0/0`、无 panic。

#### 2.2.3 结论与缺口

- **部分已验证（真实 SSH/真实窗口）**：两会话真实建立；忙栏源端 3000 行序号连续完整；洪泛期间空闲栏可切换到/输入并实际产出 3 次可观测输出（snapshot 整行匹配），窗口脚本 tab/滚轮/分屏键/输入均持续执行；无队列丢弃、无 panic。
- **未完成/未验证**：
  1. **不是真正的“两个 SSH 终端同屏双栏”**：源码 `display.rs:3408`（`split_empty_label`）对 SSH 副栏返回占位文本“SSH 终端”；`split_pane_inner` 只读 `host_buffers` 日志行，`plan_subscriptions` 只订阅 `serial` 会话的 log stream。主运行全程 `main_rows=0/0`、`split_rows=0/0`、`log_rows=0/0`、`lines=0`。分屏时忙栏/闲栏仍需靠 tab 切换选择；`layout-toggle` 只验证了布局状态切换与 VT 代次清理，不是双终端并排渲染。
  2. 主运行被中断，未执行最终 `ssh.snapshot`/`ssh.read transcript`/`ssh.archive.now/get`；因此**无法核对忙栏 3000 行源端序号与显示屏幕/会话归档/Agent 读取的逐行完整性**，也无法用最终屏幕验证“恢复后内容正确/无静默缺口”。现有可核对部分仅：源端日志完整（3001 行/`bad_seq=0`）、空闲栏 3 次整行输出被 snapshot 观测、P1 `queue_drops=0/0` 及 P2 有界缓存/淘汰计数；P1 `queue_drops` 只覆盖 EventHub 每会话队列，不等于终端 WS 流/显示端无丢字节（未取得 Host 会话 stats/WS 流 drop 统计）。
  3. 主运行前半段处于隐藏状态（见 §2.1.3），窗口不可见，故“忙栏洪泛期间可见屏幕无冻结”未直接验证；`renders` 在恢复后才恢复增长。

---

### 2.3 慢显示/记账

**未验证 / 未做**：

- 未实现、未运行“慢 WS 客户端”（例如暂停 socket/限速读取 `/serialLog/ssh/terminal/stream`）或真实窗口高负载慢渲染场景，因此没有显示裁剪 ↔ 源端序号/日志归档/Agent 读取的分账证据；没有 `droppedLiveBytes/Frames`、溢出横幅、或 archive 与 `queue_drops` 对账数据。
- 串口相关（无流控串口、raw 归档、serial Agent 读取）**未验证**。环境只读复查见 `serial-env-check.txt`：本轮较早检查 `SerialPort.GetPortNames()=0`、`Win32_SerialPort=0`、18 个 PnP Ports 均 `Status=Unknown`；主运行后最终复查发现 `COM19` 出现且 `Status=OK`（`USB 串行设备`，`USB\VID_303A&PID_1001&MI_00`，Service `usbser`）。前后枚举不同；按约束**未打开、未连接、未写入 COM19**，也未做任何串口/raw 归档/Agent 读取测试，一律列未验证。

---

### 2.4 授权 SSH 的 VT 抽查

#### 2.4.1 切换（会话切换 / 分屏）

- 已执行：`one`/`two`/`main` 中 `tab-ssh-1`/`tab-ssh-2`、`layout-toggle`（单栏→左右→上下→单栏，`main` 中三次，`two` 中两次）以及 `main` 中滚轮；按键由窗口脚本真实注入，stdout 有对应 `rune-mark`，无 `rune-script-error`/panic。
- 可观测事实：
  - `two`（不可见轮）：`vt_gen_purges` 0→24（首次切换）→78（二次切换/分屏），`vt_rows` 0/24/24→60/108/168，`log_clears` 4→5；`queue_drops=0/0`。
  - `main`（可见期在 22.2s 后）：`vt_gen_purges` 在 13.06s 109、17.20s 145、22.22s 169；`log_clears` 4→5→6；隐藏期（6.48–21.21s）这些计数保持不变。切 tab 时代次清理增长可见：`tab-ssh-2`（脚本 t=8，约 app now 12.1s）后 13.06s `vt_gen_purges` 24→109（`log_clears` 4→5）；`tab-ssh-1`（脚本 t=13，约 17.1s）后 17.20s 109→145（`log_clears` 5→6）；`tab-ssh-2`（脚本 t=31.5，约 35.6s）后 36.58s 169→2241（`log_clears` 6→7）；`tab-ssh-1`（脚本 t=34，约 38.1s）后 38.99s 2241→2305（`log_clears` 7→8）。相比之下，三次 `layout-toggle`（脚本 t=27/28.5/30，约 app now 31.1/32.6/34.1s，stdout 标记 `split-h/split-v/split-off` 正常）在相邻采样（31.27/32.48/33.98/35.48s）中未见 `vt_gen_purges`/`log_clears` 变化；`main_rows=0/0`、`split_rows=0/0`、`log_rows=0/0` 全程不变。
  - 空闲会话 `ssh-2` 在切换/分屏后仍产出 `IDLE-AFTER-SPLIT`（36.972s snapshot 整行匹配），说明切换与分屏未使空闲会话失效。
- 未验证：屏幕像素/布局是否正确、副栏占位文本实际显示、旧画面覆盖、忙栏会话切换后的屏幕内容（主运行未采 snapshot）；无截图。

#### 2.4.2 窗口尺寸变化（Win32 真实窗口）

主运行真实执行并记录窗口矩形（`main-partial-runner.log`）：

| 动作 | 相对时刻 | 返回矩形 (L,T,R,B) |
|---|---:|---|
| `SetWindowPos` 1024x700（flags=6：`SWP_NOMOVE|SWP_NOZORDER`） | 23.39s | `52,52,1076,752`（1024x700） |
| `SetWindowPos` 1280x820 | 25.40s | `52,52,1332,872`（1280x820） |
| `ShowWindow(SW_MAXIMIZE)` | 26.62s | `-8,-8,1928,1048` |
| `ShowWindow(SW_RESTORE)` | 28.14s | `52,52,1332,872` |

- 期间帧日志（`main-partial-frames-summary.txt`）：23.39–28.14s 窗口内 `Drawn=284 / Unchanged=1`、`presented=274 / none=8`；之后 28.14–31.45s `Drawn=196`、`presented=190`；无 panic/error；应用持续运行到 40.4s。
- 未验证：尺寸变化后终端行列重排内容是否正确（`ssh.resize` 实际参数/远端 terminal 状态未采集）。脚本中的 `ssh-resize` 仅在脚本墙钟 t=35.0（应用相对约 39.1s，`resize-1` 标记于 39.39s）执行一次，其后最后一条 P1/P2 采样（`now=40.416`）与再前一条（`now=38.986`）相比 `vt_gen_purges`/`log_clears` 未变（`vt_len` 60→85、`ssh_rows` 774/17226→797/17251）；随后即被用户中断，`resize-2`（t=37.5）、`AFTER-RESIZE`、`end` 未执行，无 resize 后 snapshot/transcript，因此 resize 触发的 VT 屏幕重排正确性未验证。像素级无旧画面覆盖/无串会话未验证；`vt_gen_purges` 在 36.58/38.99s 的增长按时间对应两次 tab 切换而非 resize（见 §2.4.1）。

#### 2.4.3 重连

**未做 / 未验证**：未执行断开后重开、远端 `exit` 后再连、`sessions.close` 后重建、或 `retry` 流程；无相关 VT 代次/输入状态/画面恢复证据。主运行中两会话均未主动断开/关闭（进程被中断时 Host 随 app 终止）。

---

## 3. 进程、清理与合规记录

- 用户中断后已停止本次 runner（`main-run2.ps1` PowerShell）并核对：进程中**没有** `followup-*` 的 `明窗.exe`/`node app/main.mjs` 残留；仅保留桌面既有 `明窗.exe` PID 40320 及其 Host PID 37956、DSH/Codex/workbuddy 等无关既有进程。未杀桌面既有进程，未重启/覆盖安装，未动其它分支/工作区，未 push/合并 main。
- 证据已复制为仓内小文本（`followup-official-logs/`，约 120KB；未提交 287KB 原始 `frames.csv`，仅提交其摘要与边界帧）。
- 临时目录：`D:\rune-followup-official\`（含各 run 的 home/out/脚本/JSON）与 Mac `/tmp/rune-followup-official/`（`emit_busy.py`、`busy-main.log`）在取证后删除（详见 worker_done/清理确认）；未触碰 Mac 上其他文件。Windows `known_hosts` 可能新增 `[127.0.0.1]:2223`（见 §1.1），未自行改动用户 SSH 配置。
- 未改任何产品代码/测试/脚本/配置（`host/**`、`test/**`、`mcp/**` 均未动；仓库仅新增本报告、日志小文本与 README 索引行）。

---

## 4. 未验证全景（明确列示，不当作已通过）

1. **真实窗口像素级结果**：无截图/无最终 layout 树/无屏幕文本抓取；所有“无旧画面覆盖/恢复后内容正确/无串会话/双栏视觉正常”只能从 metrics/frame log 间接推断，未直接证明。
2. **主运行端到端完整性**：用户中途要求停止弹窗，主运行在 40.4s 终止（未执行 `resize-2`、`AFTER-RESIZE`、`end`、最终 sessions/snapshot/transcript/archive、`sessions.close`、正常 app 退出/Host 空闲退出验证）；因此双栏忙闲的“3000 行序号 ↔ 显示/归档/Agent 读取完整对账”未完成。
3. **慢显示/记账**：未实现/未运行慢 WS 客户端或慢渲染测试；`queue_drops` 与归档/客户端缺口分账未测；溢出横幅/裁剪计数/归档缺口语义未用真实负载验证。
4. **串口项全部未验证**：无流控串口、raw 归档、serial Agent 读取均未测试；最终枚举到的 COM19 未打开（早期枚举为空，前后变化原因未调查）。
5. **重连**：未测试断开/远端退出后再连。
6. **双 SSH 同屏双栏**：源码限制 SSH 副栏只显示占位“SSH 终端”，不是双终端同屏；本轮只验证了 tab 切换与布局/VT 代次变化。
7. **受控最小化在负载下的表现**：干净受控最小化/恢复仅在无会话的 `topmost-test` 中完成；主运行隐藏起点早于脚本最小化调用，不能当作受控切换；有 SSH 负载下受控最小化→恢复的完整干净循环未完成。
8. **终端 WS/客户端侧统计**：未获取 Host `droppedLiveBytes/Frames`、会话 stats 帧或归档内容；`queue_drops=0/0` 仅代表 EventHub 队列无丢弃。

---

## 5. 证据文件（`followup-official-logs/`）

- `smoke-stdout.log`、`smoke-stderr.log`、`smoke-frames.csv`：隔离安装版启动/窗口脚本/指标打通。
- `topmost-stdout.log`、`topmost-stderr.log`、`topmost-frames.csv`：受控置顶 + Win32 `SW_MINIMIZE`/`SW_RESTORE` 完整 P1/P2 与帧日志。
- `one-ssh-stdout.log`、`one-ssh-stderr.log`、`one-ssh-frames-summary.txt`：UI 表单创建真实 Mac SSH（单会话）的 stdout/P1/P2 与帧计数摘要。
- `two-ssh-stdout.log`、`two-ssh-stderr.log`：RPC 两会话 tab/分屏键探测（遮挡轮，仅辅助）。
- `main-partial-runner.log`、`main-partial-stdout.log`、`main-partial-stderr.log`、`main-partial-frames-summary.txt`、`main-partial-open-ssh-1.json`、`main-partial-open-ssh-2.json`：主联合运行中断前全部落盘证据（完整 P1/P2 34 组、时间线、帧窗口摘要）。
- `mac-source-busy-summary.txt`：Mac 源端 `busy-main.log` 行数/首尾/连续性/sha256（原始 42KB 源日志未入库，取证后已随临时目录清理）。
- `serial-env-check.txt`：串口只读枚举前后差异与最终 COM19 事实（未打开）。
- `scripts/`：`smoke.ps1`、`topmost-test.ps1`、`one-ssh.ps1`、`probe2.ps1`、`main-run2.ps1`、`emit_busy.py` 与 `window-scripts/*.json`（实际运行脚本，供复核；均在仓外运行）。

相关既有记录：`package-install.md`（正式包安装验证）、`followup-a2.md`（专家意见跟进一-A 固定输入对照）、`README.md`（索引）。
