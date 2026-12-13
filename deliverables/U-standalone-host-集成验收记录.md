# 集成验收记录 · U35 真实设备 / 真 SSH 的标记与证据

日期：2026-12-14 ｜ 角色：测试验证工程师（验得明） ｜ 基点：`main` = `d6a5a0b`
（开工 `git merge-base main HEAD` = `d6a5a0b`，与派工要求一致）
契约来源：`U-standalone-host-tech-spec.md` §9.3、§4.3 崩溃恢复、R1/R5；UI 规格 §10 的 S18/S19/S23/S24；拆分卡 U35；守卫规则 `docs/SSH-COMMAND-GUARD.md`。

**结论先说**：四条用例逐字落地并通过各自的 skip 判定；**本机 0 条真跑、4 条带原因 skip**，因此本记录**不主张任何真机验收通过**。真机分支不是死代码——已用真 ssh2 服务器与真 `SerialPortTransport` 空 modem 对（见 §四）逐条跑绿，只差最后一步"插上真硬件"。

---

## 一、四条用例（用例名逐字）

| # | 文件 | 用例名（逐字） | 本机结果 | skip 原因（逐字） |
|---|---|---|---|---|
| 1 | `test/real-device.test.mjs` | `@real-device serial round trip writes and reads back over 60s` | **skip** | `no real device` |
| 2 | `test/real-device.test.mjs` | `@real-device slow open over 15s is a hint, not a failure` | **skip** | `no real device` |
| 3 | `test/real-ssh.test.mjs` | `@real-ssh ssh exec returns real stdout and exitCode` | **skip** | `no real ssh (DSH_REAL_SSH_USER and DSH_REAL_SSH_PASSWORD/DSH_REAL_SSH_KEY are required)` |
| 4 | `test/real-ssh.test.mjs` | `@real-ssh an agent command matching a guard rule is blocked and audited` | **skip** | `no real ssh (DSH_REAL_SSH_USER and DSH_REAL_SSH_PASSWORD/DSH_REAL_SSH_KEY are required)` |

验收命令与实际输出：

```
> node --test test/real-device.test.mjs test/real-ssh.test.mjs

﹣ @real-device serial round trip writes and reads back over 60s (4.6237ms) # no real device
﹣ @real-device slow open over 15s is a hint, not a failure (2.2333ms) # no real device
﹣ @real-ssh ssh exec returns real stdout and exitCode (1.1888ms) # no real ssh (DSH_REAL_SSH_USER and DSH_REAL_SSH_PASSWORD/DSH_REAL_SSH_KEY are required)
﹣ @real-ssh an agent command matching a guard rule is blocked and audited (0.3509ms) # no real ssh (DSH_REAL_SSH_USER and DSH_REAL_SSH_PASSWORD/DSH_REAL_SSH_KEY are required)
ℹ tests 4
ℹ pass 0
ℹ fail 0
ℹ skipped 4
ℹ todo 0
ℹ duration_ms 342.9329
```

> **skip 不算通过。** 上表 4 条全部是 skip，本机没有任何一条"真跑通过"。协调人按本节判定完整性。

---

## 二、skip 清单（逐条列出，含探测方法与实测）

| # | 被 skip 的用例 | 缺什么 | 本机实测探测 | 补齐条件 |
|---|---|---|---|---|
| S-1 | `@real-device serial round trip writes and reads back over 60s` | 真实串口设备（COM 口） | `SerialPort.list()` 返回 `[]`（空数组，无任何端口） | 插任意 USB-UART（CH340/CP210x/FTDI/ESP32 自带 USB），或设置 `DSH_REAL_SERIAL_PORT` 点名 |
| S-2 | `@real-device slow open over 15s is a hint, not a failure` | 同上 | 同上 | 同上 |
| S-3 | `@real-ssh ssh exec returns real stdout and exitCode` | 可达的 SSH 服务端 + 凭据 | `127.0.0.1:12222` TCP 连接被拒（`ECONNREFUSED`，`Get-NetTCPConnection -LocalPort 12222` 无监听）；且 `DSH_REAL_SSH_USER` / `DSH_REAL_SSH_PASSWORD` 均未设置 | owner 启动 12222 的 sshd（**本工人未自动启动/杀宿主**，按派工要求），并导出 `DSH_REAL_SSH_USER` + `DSH_REAL_SSH_PASSWORD`（或 `DSH_REAL_SSH_KEY`） |
| S-4 | `@real-ssh an agent command matching a guard rule is blocked and audited` | 同上 | 同上 | 同上 |

补充说明（不改变 skip 判定，但协调人判完整性时需要知道）：

- owner 的 SSH 档案**存在**：`%USERPROFILE%\.dsh\storages\io-workbench\ssh\ssh-profiles.json` 里有两条 `a001@127.0.0.1:12222`（`authMode: managed`，`keyState: ready`），对应托管私钥 `key-a3689cfbbd681837` 在 `%USERPROFILE%\.dsh\.credentials.yaml` 的 `io-workbench/ssh-managed-key-key-a3689cfbbd681837` 条目里。**档案在、端口不在**——差的只是 12222 上的 sshd 没起。本工人按派工"未开就 skip 并记账，不要自动启动/杀宿主"处理。
- 本机无虚拟串口驱动（无 com0com 等），所以 `@real-device` 在无真设备时无法自建串口对。装驱动属于改机器，不在本卡范围。
- 本机 `serialport` 原生模块加载正常（`SerialPort.list()` 正常返回空数组，没有 R1 的 ABI 失败），所以 S-1/S-2 的 skip 是**真的没设备**，不是原生模块坏了。

---

## 三、真跑时记录的字段（端口/速率/行数/时间/截图）

四条用例在**有环境**时会把这些字段打进 `t.diagnostic`，直接抄进下表即可。本机无环境，故各格为 `—`（未采集，不是"通过"）。

### 3.1 `@real-device serial round trip writes and reads back over 60s`

| 字段 | 本机 | 说明 |
|---|---|---|
| 端口 | — | `DSH_REAL_SERIAL_PORT` 点名，或枚举到的第一个 |
| 速率 | — | `DSH_REAL_SERIAL_BAUD`，缺省 115200 |
| 往返轮数 / 行数 | — | 12 轮 × 5s，末拍补到整 60s |
| 实测耗时（窗口） | — | 断言 `elapsedMs >= 60000` |
| 写入证据 | — | 每轮 `service.write()` 返回 `bytesWritten > 0`（逐条断言） |
| 回读证据 | — | 每轮 token 在 `session.getSnapshot().lines` 里按写入顺序出现（逐条断言） |
| 截图 | — | 本卡不做 GUI 截图（S18/S23/S24 的截图由 U36 人工核对，见 §六） |

### 3.2 `@real-device slow open over 15s is a hint, not a failure`

| 字段 | 本机 | 说明 |
|---|---|---|
| 端口 / 速率 | — | 同上 |
| 真开耗时 `openMs` | — | 主机侧**无** 15s 上限（R5） |
| 提示阈值 `hintMs` | — | 固定 `15000`（`NEW_SESSION_OPEN_HINT_MS`），断言逐字 `仍在打开…` |
| 开后最小往返 | — | 真开后写一条 token 并回读，证明"慢"不是半死 |

### 3.3 `@real-ssh ssh exec returns real stdout and exitCode`

| 字段 | 本机 | 说明 |
|---|---|---|
| 目标 | — | `$DSH_REAL_SSH_USER@$DSH_REAL_SSH_HOST:$DSH_REAL_SSH_PORT`（缺省 `127.0.0.1:12222`） |
| `completion` | — | `shell-integration` / `sentinel` / `prompt` |
| `exitCode` / `exitCodeKnown` | — | 成功命令断言 `0`；另跑 `exit 7` 断言 `7`（证明退出码是读回来的，不是常量） |
| `stdout` 字符数 | — | 断言含 `U35-REAL-STDOUT`；`stderr` 恒 `''`（PTY 合并流） |

### 3.4 `@real-ssh an agent command matching a guard rule is blocked and audited`

| 字段 | 本机 | 说明 |
|---|---|---|
| 命中规则 | — | 断言 `details.rule.id === 'A1'`（`rm -rf /`） |
| 错误码 | — | `terminal/command-blocked` |
| 审计落盘 | — | 读**真文件** `host-audit.json`：`outcome:'blocked'`、`sessionType:'ssh'`、`actor:'agent'`、`details.rule:'A1'` |
| 命令不外泄 | — | 断言落盘行里不含明文命令；落的是 `commandChars` + `commandDigest`（`sha256:<前12位>`） |
| 会话内标记 | — | 转录里有 `[blocked] <命令> — <规则标题>`；`getBlockedNotices()` 末条 `rule.id === 'A1'` |
| 反证 | — | 同一会话上 `printf "U35-GUARD-PASS\n"` 仍 `exitCode 0`（拦的是命令，不是连接） |

---

## 四、非 skip 分支的可执行性证据（真协议栈，非 mock）

本机没有真设备/真 SSH 服务，但**不能交一份"从未跑过真跑分支"的测试**。下面两段用真协议栈把非 skip 分支整段跑通（临时脚本，未入库）。

### 4.1 `@real-ssh`：真 ssh2 服务器

做法：`ssh2` 起一个真 loopback 服务器（真密钥交换、真认证、真 PTY），父进程异步 spawn `node --test test/real-ssh.test.mjs`（`spawnSync` 会阻塞父进程事件循环，服务器答不了握手——这点本身也记一笔，见 §七）。

```
[verify] server listening on 57283
✔ @real-ssh ssh exec returns real stdout and exitCode (97.5582ms)
ℹ @real-ssh exec: target=u35@127.0.0.1:57283 completion=sentinel exitCode=0 stdoutChars=172 nonzeroExitCode=7
✔ @real-ssh an agent command matching a guard rule is blocked and audited (38.5629ms)
ℹ @real-ssh guard: rule=A1 code=terminal/command-blocked actor=agent digest=sha256:5c7923bd67b0 chars=8
ℹ tests 2
ℹ pass 2
ℹ fail 0
ℹ skipped 0
```

### 4.2 `@real-device`：真 `SerialPortTransport` 空 modem 对

做法：把 `SerialPort.list()` 与 `SerialPortTransport` 的 `portFactory` 两个既有注入缝换成"两个真 `SerialPortTransport` 互接、对端回显"的内存线。**串口协议栈（服务→会话→传输→端口事件/流语义）全是真的**，只有最底下 OS 句柄换成内存管道（本机无虚拟串口驱动）。

```
[verify-device] null-modem attached on COM1 <-> COM2
✔ @real-device serial round trip writes and reads back over 60s (60012.8732ms)
ℹ @real-device round trip: port=COM1 baud=115200 rounds=12 lines=12 elapsedMs=60002
✔ @real-device slow open over 15s is a hint, not a failure (4.2593ms)
ℹ @real-device slow open: port=COM1 baud=115200 openMs=1 hintMs=15000
ℹ tests 2
ℹ pass 2
ℹ fail 0
ℹ skipped 0
```

> 这两段**不算**真机验收：空 modem 没有真 UART 时序、真 ssh2 服务器没有真 sshd。它们证明的是"测试代码本身正确、非 skip 分支不是死代码"，真机结论仍待 §二 的条件补齐后重跑。

---

## 五、全量 `npm test` 与工程面

| 项 | 结果 |
|---|---|
| 基线（改动前，`d6a5a0b`，`git stash -u` 后实测） | **tests 1408 / pass 1407 / fail 0 / skipped 1 / todo 0** |
| 改动后（`npm test`） | **tests 1412 / pass 1407 / fail 0 / skipped 5 / todo 0**（见 §5.2） |
| 新增用例 | +4（两个文件各 2 条），本机全部 skip |
| 既有测试 | **未删未改任何一条**；`git diff --stat` 只新增文件 |
| `host/` 契约文件 | **未改** |
| 构建零 diff | `node scripts/build-client.mjs` 输出 `client.js generated regions already up to date`，`client.js` 不在 `git status` 里 |
| `git status` | 干净（见 §5.3） |

### 5.2 全量数字（改动后）

```
> npm test   (node --test --test-isolation=none "test/*.test.mjs")

ℹ tests 1412
ℹ suites 0
ℹ pass 1407
ℹ fail 0
ℹ cancelled 0
ℹ skipped 5
ℹ todo 0
ℹ duration_ms 188990.5284
```

数字对得上：**1412 = 1408（基线）+ 4（本卡新增）**，**skipped 5 = 1（基线既有）+ 4（本卡新增，见 §二）**，**pass 1407 与基线一致**（新增的 4 条本机是 skip，不是 pass）。

基线那 1 条既有 skip 是 `host-audit › audit: file is 0600`（Windows 无 POSIX mode，按平台跳过），非本卡引入。

> 复核方法：`git stash -u` 后跑 `npm test` 得 1408/1407/1，`git stash pop` 后跑得 1412/1407/5。两次 `fail` 都是 0。

### 5.3 工作区状态

```
> git status --short
?? deliverables/U-standalone-host-集成验收记录.md
?? test/real-device.test.mjs
?? test/real-ssh.test.mjs
```

三个文件全部是新增（`??`），无修改、无删除。提交后 `git status` 干净。

---

## 六、S18/S19/S23/S24 的截图项归属

本卡**不做 GUI 截图**（拆分卡 N-17：端到端 GUI 自动化本轮范围外，截图人工核对）。四条 UI 截图项的承接关系：

| 截图项 | 本卡提供的可测证据 | 截图归属 |
|---|---|---|
| S18 正常（串口）1440×900 | 串口往返 60s 的端口/速率/行数/时间（§3.1）；日志行与来源色属渲染层 | U36 人工截图 |
| S19 正常（SSH，守卫命中） | 守卫命中码 `terminal/command-blocked` + 转录 `[blocked] …` 行（§3.4），红色「已拦截」条读的就是这条 | U36 人工截图 |
| S23 烧录中 | 本卡不覆盖（烧录路径见既有 `flash-tool` 用例） | U36 人工截图 |
| S24 设备离线 | 本卡不覆盖（presence 见既有 `intermittent-device` 用例） | U36 人工截图 |

---

## 七、发现与风险

1. **`host-audit.json` 的落盘字段名与直觉不同**：`details.command` 入参会被 `sanitizeDetails` 折成 `details.commandChars` + `details.commandDigest`（`sha256:<前12位>`），**不会**原样出现 `details.command`。断言审计时按落盘名写，否则会误判"审计没记"。已在用例里钉死。
2. **串口服务需要显式 `scope`**：`SerialLogService.write/close` 不传 `scope` 会抛 `TypeError`（"session lookups need a scope descriptor"）。用例统一传 `GLOBAL_SCOPE`。这是既有契约（K3），不是本卡引入。
3. **`SshTerminalSession` 不暴露 `exec()`**：exec 在 `host/terminal-wait.js` 的 `execCommand()`，生产入口是动作面 `ssh.exec`。用例走动作面而不是自己拼一条连接，与"复用既有 harness/接缝"一致。
4. **真 SSH 的 `completion` 可能是 `sentinel` 而非 `shell-integration`**：取决于远端是否有 shell integration 标记。用例不断言具体是哪一个，只断言 `exitCode` 读得回来——否则换一台机器就假红。
5. **`spawnSync` 会阻塞父进程事件循环**：验证脚本里父进程同时要当 SSH 服务器时必须用异步 `spawn`，否则握手必然超时。这是验证脚本的坑，已修；与本卡交付物无关，记在这里免得下一个人重踩。
6. **原生模块 R1 未被本卡覆盖**：本机 `serialport` 正常，没触发 ABI 失败。枚举失败时本卡按"no real device (port enumeration failed: …)"skip 并把原因带出来，不静默。

---

## 八、复跑方法（协调人补齐环境后）

```powershell
# 串口（有设备时；不点名就取枚举到的第一个）
$env:DSH_REAL_SERIAL_PORT = 'COM5'
$env:DSH_REAL_SERIAL_BAUD = '115200'

# 真 SSH（12222 起来之后）
$env:DSH_REAL_SSH_USER = 'a001'
$env:DSH_REAL_SSH_PASSWORD = '<password>'
# 或用密钥：$env:DSH_REAL_SSH_KEY = 'C:\path\to\id_ed25519'
$env:DSH_REAL_SSH_HOST = '127.0.0.1'   # 缺省即此值
$env:DSH_REAL_SSH_PORT = '12222'       # 缺省即此值

node --test test/real-device.test.mjs test/real-ssh.test.mjs
```

跑绿后把 §3.1–§3.4 的表按 `t.diagnostic` 输出回填，并**删掉 §二的对应行**——skip 清单里还留着一条，就说明那一条还没真验过。
