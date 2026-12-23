# Host 只读隔离接入（第四批）

## Host 侧最小改动

| 文件 | 改动 | 默认行为 |
|---|---|---|
| `app/main.mjs` | 新增 `--instance=NAME` / `--instance NAME` 解析（`instanceFrom`），传给 `createMainHost({ instance })`；`createMainHost` 把它交给 `resolveLockPaths` | 不传时 `instance=''`，管道名/存储/发现文件**逐字节不变** |
| `scripts/runtime-perf/fixture.mjs` | 测试夹具读取 `RETEST_INSTANCE` 并透传（只读联调用，不是产品入口） | 不设时 `''`，夹具行为不变 |
| `test/host-instance.test.mjs` | 新增解析与路径测试 | — |

- 管道规则：`\\.\pipe\skylight.<sha256(homedir)[:12]>`，实例后缀 `.NAME`；存储根仍由 `SKYLIGHT_HOME` 隔离，
  发现文件仍在 `<SKYLIGHT_HOME>\skylight\host-<pid>-<token8>.json`。
- 并行实例要求：每个实例不同 `SKYLIGHT_HOME` + 不同 `--instance`（同 home 会共享 lock/discovery，不支持）。
- 回归：`host-instance-test` 2/2；既有 `host-lock` + `host-rpc` **50/50** 通过（`host-default-regression.txt`）。

## 启动/清理（隔离实例 p4）

```powershell
# 启动：node app/main.mjs --shell=never --instance=p4，SKYLIGHT_HOME=D:\skylight-p4-host\home
powershell -File scripts\host-isolated.ps1 start
powershell -File scripts\host-isolated.ps1 status

# 原型（只读）
$env:SKYLIGHT_SOURCE='host'
$env:SKYLIGHT_HOME='D:\skylight-p4-host\home'
& D:\rune-target\debug\rune-skylight-prototype.exe

# 清理：host.shutdown + 删隔离 home
powershell -File scripts\host-isolated.ps1 stop -Clean
```

## 原型只读通路

- discovery（`url`/`token`，token 只在进程内使用，证据里脱敏）。
- `POST /rpc`：仅 `host.status`、`sessions.list`（无 open/write/close/activate）。
- `GET /events`（WS，`?token=`）：`sessions.reset` / `session.*` / `host.state`，收到后重新拉只读快照。
- `GET /serialLog/stream?sessionId=...&token=...`（WS）：`snapshot` / `data` 帧 → 日志行；
  `Client 模型 2000 行上限`，事件线程与日志线程均为独立后台线程，`poll` 唤醒 UI。
- 数据源标记：状态药丸 `HOST 只读` / `HOST 连接中` / `HOST 错误`；悬停 help 写明来源；夹具模式仍显示
  `BENCH-SIMULATED` 会话名并在 help 里写「数据源：夹具」。

## 实测

| 场景 | 结果 | 证据 |
|---|---|---|
| 隔离产品 Host（空） | `/health` 200、host.status running/0.4.0、sessions.list 空、events 首帧 sessions.reset；原型显示 HOST 只读、空树、未发现设备、新会话/发送禁用 | `product-host-readonly.txt`、`product-host-empty.png`、`product-host-discovery.redacted.json` |
| 隔离 fixture Host（有会话） | 会话 `serial-log-1`，1,000 行初始 + 900 行/s；原型树/设备卡/日志流实时推进（2,000 行上限，B1740→B2063…）；发送/新会话禁用 | `fixture-host-live-1/2.png`、`fixture-load.log`、`fixture-live-notes.txt` |
| 默认回归 | `host-lock`+`host-rpc` 50 通过；`instanceFrom`/默认管道名测试 2 通过 | `host-default-regression.txt`、`host-instance-tests.txt` |

## 限制（本批明确）

1. 只读接入固定订阅**第一个串口会话**；多会话切换行只是视觉选中，日志仍是第一条。
2. 不解析来源/ANSI 颜色之外的 Host 富信息（时间戳列、HEX、过滤等仍是原型本地 UI）。
3. `events`/log WS 断线 1s 重连；重连后 snapshot 重新基线，不做 `since` 回放。
4. Host 侧 `--instance` 只改管道名；并行必须配独立 `SKYLIGHT_HOME`。
5. 未接 SSH 终端流、真实设备、写动作。
