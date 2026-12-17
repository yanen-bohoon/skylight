# U-本机 CLI 换宿主 · 红线评审报告（item 84）

- 日期：2026-12-17
- 评审对象：`serial-cli-standalone` @ `a291b8c`（「fix(cli): serial-cli 接入独立主机」）
- 基点：`git merge-base main serial-cli-standalone` = `60209da`（main 当前 HEAD）
- diff：9 文件 `+2035/−1181`（生产改动只有 `scripts/serial-cli.mjs`、`host/actions.js`）
- 评审分支：`review-cli-standalone`（自 `60209da` 检出，只新增本报告）
- 结论：**🟢 通过（阻断 0 条 / 非阻断 7 条）**

评审方式：只读审阅 + 独立复现。所有测试在 WSL worktree 里按卡片要求显式给
`GIT_DIR=<主仓>/.git/worktrees/fangtooth`、`GIT_WORK_TREE=<worktree>`；变异全部先备份、
改坏、跑红、从备份恢复，再用 `md5sum` + `git diff` 确认与备份逐字相同。

---

## 一、阻断项

无。协议、发现、拉起、tail、错误信封、测试隔离均未发现必须阻断合入的缺陷；
生产接线写错时都有对应用例能红（见第四节的 8 组独立变异）。

## 二、非阻断项

### N1（测试缺口）CLI 的 `ssh-open` / `flash` 映射在新契约下没有任何用例
`buildActionRequest` 的 `ssh-open`（`ssh.open`，含 `identityFile`/`profileId`/`projectKey`
映射）与 `flash`（`serial.flash`，参数直传）只被旧桥测试覆盖；新的
`serial-cli-standalone` / `serial-cli-mcp-gaps` 都没有跑过这两条命令。若映射写错
（例如把 `--profile` 写成 `profile` 而不是 `profileId`），没有用例会红。
我另用临时假 `/rpc` 宿主独立核对了实际发出的请求与输出形状，两者都正确：
`ssh.open params={host,user,port,identityFile,profileId,projectKey}`；
`serial.flash params=<--json 原对象>`，成功 `{ok,action,result}`、失败
`{ok:false,action,result}` 且退出码 1，与旧 CLI 外层形状一致。**建议补两条真 CLI 用例。**

### N2（照测试改生产，且跨平台语义可疑）`launcherEnv` 为转绿 2 条 WSL 红改了生产
基线 10 红里的 2 条 `serial-cli-launcher` 环境红（`启动宿主用的环境把 TEMP/TMP 还原成稳定目录`、
`启动宿主时传给它的 TEMP/TMP 是稳定目录`）不是靠删/放软断言转绿：两条断言原样保留，转绿来自
`launcherEnv` 的新条件 `platform === 'win32' || local !== null`。独立变异 M8 把条件退回
`platform === 'win32'`，两条立刻复红（见第四节），**所以「红转绿」确属真实生产行为变化，
不是断言消失**。但该变化与「宿主从 DSH 桌面换成 app/main.mjs」无关，且语义可疑：在非 Windows
上只要环境里带了 `LOCALAPPDATA`（WSL 常见注入方式），被拉起宿主的 `TEMP/TMP` 会变成
`C:\...\Local/Temp` 这种 POSIX 下不存在的路径；宿主 `pipePathFor()` 在非 Windows 用
`os.tmpdir()`，若 `TMPDIR` 未设就可能把命名管道建到不存在的目录，`host open` 超时退出 4。
本机 WSL 当前没有导出 `LOCALAPPDATA`，未触发。**建议**：要么条件收窄回 `platform === 'win32'`、
把两条用例改成平台感知（Windows 断言 / 非 Windows 跳过或断言 `os.tmpdir()`）；要么明确接受该
跨平台行为并在 README 写清。owner 决策。

### N3（风险）记住的 `appPath` 仍可能是 DSH 桌面
`resolveLauncher` 依次认 `DSH_SERIAL_CLI_LAUNCHER` → 偏好 `appPath` → `DSH_SERIAL_APP_PATH` →
`app/main.mjs`。默认路径已不再探测 DSH，但旧偏好在 `migrateLauncherPrefs` 迁移后仍可能指向
`DeepSeek Harness.exe`；这类机器上 `host open` 仍会拉起 DSH 桌面。自测记录把「记住的 appPath」
列为显式覆盖保留，但卡片红线写的是「不再探测/拉起 DSH 桌面」。**建议**对已知 DSH 路径做一次
弃用提示或忽略，至少写进向 owner 的兼容性清单。

### N4（兼容性，已记录）`ssh-exec` 输出语义变化
旧 CLI 由旧桥在输出里打 BEGIN/END 标记并切出精确 stdout；新 CLI 直接透传主机
`ssh.exec` 的 §4.4 D「有界屏幕」`stdout`（含屏幕行，可能带回显/提示符），并新增
`exitCodeKnown`/`screen`，`stdoutComplete = exitCodeKnown && !screen.truncated`。
`serial-cli-mcp-gaps` 里对应的精确相等断言被按新语义改成 `stdout.includes(...)`（有注释、
不是无声放软）。**依赖旧精确 stdout 的脚本需要 owner 复核**；自测记录第三节已列明。

### N5（兼容性，已记录）`--dsh-session` 仍被解析但不再影响作用域
`parseArgs` 是通用旗标解析，`--dsh-session` 对 `read/write/close/ssh-*/tail` 被静默忽略；
`status --dsh-session` 会回显 `dshSessionId` 并固定给 `projectKey: null`，而 sessions 实际是
root 令牌的 global 投影（全部项目）。形状保留了，语义变了；自测记录已写明，未发现用例覆盖
这一分支（并入 N1 的建议）。同理 `--project-key` 只在 `ssh.open` 作为全局作用域的项目提示生效。

### N6（遗留耦合）CLI 仍从退役旧桥 import `stripAnsi`
`scripts/serial-cli.mjs` 仅剩 `stripAnsi` 来自 `host/serial-cli-bridge.js`。本卡未删旧桥
（item 86 的活，符合红线），但 item 86 清理时不能直接删文件，需要先把 `stripAnsi` 挪走。
自测记录已注明。README 的 CLI 章节仍是旧桥/`--app desktop` 口径，也未更新。

### N7（文案/健壮性小项）
- `ensureHost` 的 stderr 仍写「已按记住的选择启动桌面端」，`hostNotRunning.canLaunch` 仍是
  `['desktop']`，`host remember` 仍写 `app:'desktop'`；宿主已不是桌面端，属误导性残留文案。
- `tail` 的 WebSocket 没有 handshake/连接超时（`ws` 默认无）；宿主接受 TCP 但永不完成升级时
  命令行会一直挂着。不碰现有用例，建议后续补一个 `handshakeTimeout`。
- `rpcCall` 假定响应一定是 JSON；非 JSON 的 401/500 会走顶层 catch 打到 stderr、退出码 1，
  没有结构化错误信封。与旧 CLI 行为相当，非本卡引入。

---

## 三、逐条红线核对

### 1. 协议对接正确性（契约未改）——通过
- **发现**：`discoveryCandidates()` 只扫 `resolveHostDirectory()`；文件名正则
  `/^host-\d+-[0-9a-z]+\.json$/` 与 `app/announce.mjs` 的 `discoveryFileName()` 一致；旧
  `cli-*.json` / 临时目录旧文件不再回退。`readDiscoveryFile` 校验 `v`（缺省或 1）、`url`、`token`
  非空、`pid` 若在必须是整数；stat→read→stat 防半截文件。多文件按 mtime 升序取第一个活的，
  死文件跳过、不删；宿主退出时只清自己那份（`host-entry.test.mjs` 与 standalone 用例覆盖）。
  变异 M4（前缀 `host-`→`cli-`）让两条相应用例红。
- **`/rpc`**：头名来自 `host/protocol.js` 的 `TOKEN_HEADER`（当前值 `x-skylight-token`），信封
  `{action, params, client:{kind:'cli',pid}}`；`client.kind` 是 `cli` 不是壳（变异 M2 让
  `channel` 断言从 `cli` 变 `panel` 红）。错误信封原样透传：`host/unauthorized`、
  `session/validation-failed`、`session/not-found`、`host/internal`；没有新增 `cli/*` 码
  （旧桥的 `cli/validation-failed`、`cli/invalid-pattern` 已并入主机唯一的
  `session/validation-failed`）。退出码沿用旧约定：动作失败 1、tail 超时 2、宿主没开 3、
  拉起失败 4、用法 64。
- **tail/流**：路径来自 `host/stream-paths.js` 的 `SERIAL_LOG_STREAM_PATH`
  （`/serialLog/stream`），WS 用 `?sessionId=...&token=...`（`TOKEN_QUERY`）——主机侧
  `host-server.js` 的 `mountStreams` 用 `clientTokenOf`（查询串）→ `scopeOfToken`，401 用
  `rejectUpgrade`。CLI 只把 `type:'data'` 的帧交给匹配器（`snapshot`/`stats` 不参与），命中
  `--max` 关流返回 0，超时返回 2，1008 关流映射 `session/not-found`、升级 401 映射
  `host/unauthorized`，对端不回 close 有 500ms 强关兜底。变异 M3（token 查询键改
  `access_token`）让单测与真主机 tail 集成双红。
- **没有复活旧协议**：`git diff 60209da..a291b8c` 的生产改动只有 `host/actions.js` 两处；
  `host/host-server.js`、`host/rpc.js`、`host/serial-cli-bridge.js` 未动，主机侧没有新增扁平
  `/rpc` 或 `/stream` 端点。旧桥 `createSerialCliBridge` 只剩它自己的测试在用。
- **命令面**：`status/open/close/read/write/ssh-*/tail/flash/host` 逐条核对，映射见第六节；
  兼容性变化均落在自测记录第三节与本报告第六节，不是悄悄改。

### 2. 拉起宿主——通过
- `app/main.mjs` 真实支持 `--shell=never|auto`（`shellModeFrom`，缺省 `auto`），
  `hostLaunchSpec` 给默认入口拼 `[HOST_ENTRY, '--shell=auto']`，cwd=`app/`；spawn 用
  `detached:true`、`stdio:'ignore'`、`unref()`、`windowsHide:true`，环境经 `launcherEnv`
  还原 TEMP/TMP。变异 M6（`auto`→`never`）让构造用例红。
- 注册表 / 开始菜单 / PowerShell 探测整段删除，`execFileSync` 不再 import；默认不再触碰 DSH。
  `host open` 的已运行 / not-found / timeout 三条路径与退出码 0/4、`already`/`launched` 字段
  保持，用例原样保留。N3 是唯一残留（记住的旧路径）。

### 3. 既有测试改写——未发现削弱断言
- `serial-cli-launcher.test.mjs` 51→48：删掉的 10 例是 DSH 注册表/开始菜单/捕获探测（已退役）
  与旧桥双写发现文件（宿主侧发现文件生命周期由 `host-entry.test.mjs`、0600/0700 权限由
  `client-registry.test.mjs` 覆盖）；净增 7 例（发现文件形状校验、默认拉起、命令构造、RPC 信封、
  `rpcCall`、read/tail 纯函数、默认记住独立主机），发现/判活原有 3 例按新目录口径等价改写。
  存活用例的断言逐段对照，是等价改写。
- 2 条 WSL 环境红转绿：断言未动，`launcherEnv` 生产条件变了；独立变异 M8 退回去两条立刻复红。
  **是真实行为变化，不是断言消失**（但见 N2 的语义保留意见）。
- `serial-cli-mcp-gaps.test.mjs` 16→16：ssh-exec 的 stdout 精确相等因 N4 的有界屏幕语义改为
  `includes`（有注释）；其余字段（exitCode/exitCodeKnown/completion/stdoutComplete/argv）断言保留，
  且从旧桥改成真 CLI 子进程 + 真主机，强度更高。open 三参数、read 游标的用例逐条保留。
- `serial-open-vocabulary` 5→5、`write-data` 6→6、`close-timeout-copy` 7→7：入口从旧桥换成
  真 dispatcher/真 `/rpc`，断言等价；write 的错误码按契约从 `cli/validation-failed` 改为
  `session/validation-failed`，断言仍钉死 code 与文案来源。

### 4. `host/actions.js` 两处生产改动——通过
- `encoding` 校验样本 `'x'→[0]`：`decodeWriteData` 先验编码名、数组分支不解码，因此合法
  `hex/base64/text` 通过、非法编码名仍回 `write/invalid-encoding`。合法方向由
  `write-data.test.mjs` 的四入口对照真实覆盖（变异 M5 把样本改回 `'x'`，`CLI write 拒绝了 hex`
  立即红）；非法方向（`utf16`/`''`/`7`）仍由同文件与 `host-contract` 的 malformed 表覆盖。
- `sessions.close` 失败改 `serviceFailure`：错误码照旧（`session/*` 原样、其余兜
  `session/close-failed`），信封键仍是 `{code,message,details?}`，中文文案与 `details.cause`
  来自共享包装，与 `serial.write` 等动作一致。`close-timeout-copy.test.mjs` 用真 `/rpc`
  同时钉住 code、中文文案和 `details.cause`；`host-contract`/`host-rpc` 的既有 close 用例
  不依赖旧英文原文，全绿。

### 5. 测试质量与隔离——通过（缺口见 N1）
- `serial-cli-standalone.test.mjs` 10 例：两个真 `app/main.mjs` 子进程用例（发现文件 pid/url/
  token 形状、`host status`/`status`/`host open`、`host.shutdown` 后退出 0 且清发现文件；
  自动拉起用例断言 CLI 拉起的就是发现文件里的 pid/url）；进程内真 `createMainHost`（真 HTTP、
  真鉴权、真动作面、真 `/serialLog/stream`）跑 status/open/read/write/close 与 tail 四条路径；
  只把串口服务换成假会话（无真串口可用），生产接线若写错（服务没接进 dispatcher、动作名错、
  鉴权错）这些用例会红——变异 M1/M2/M3/M7 已实证。
- 隔离：`SKYLIGHT_HOME/HOME/USERPROFILE/LOCALAPPDATA/XDG_*/TEMP/TMP/TMPDIR` 全部指到
  `mkdtemp` 目录，`DSH_SERIAL_*` 清空、`IO_WORKBENCH_SHELL_SPAWN=never`；不碰真实
  `%LOCALAPPDATA%\skylight`、`~/.dsh`、DSH/Orca、真实串口/SSH；临时目录 `t.after` 删除，
  主机用 `host.shutdown` 干净关停并等进程退出，异常路径有 `killPid` 兜底。
- 全量跑完没有残留 `app/main.mjs` 进程；已知 flake（`client.test.mjs:727`、
  `shell-mount.test.mjs:124`）本轮未出现。

### 6. 独立变异红证——8 组全部红→恢复→绿（详见第四节）
### 7. 独立全量测试——1722/1704/8/10，与声明一致（详见第五节）
### 8. 边界与铁律——通过
diff 内无删除 `host/rpc.js`/`host/serial-cli-bridge.js`；`client.js`、`package.json`
（仍 0.4.0）、`.gitattributes` 未改，新 `.mjs/.md` 已被 `*.mjs`/`*.md text eol=lf` 覆盖且
文件实测为 LF；未动 wrasse/packaging 工作区，未杀 DSH/Orca，未 push/PR。

---

## 四、独立变异红证（改坏 → 红 → 恢复 → 绿）

每次只改一处，改前 `cp` 到 `/tmp/review-bak/`，跑定向用例，`cp` 恢复后核对
`md5sum` 与备份一致、`git diff --name-only` 为空，再复跑同一定向用例。全部 8 组通过。
（与工人自测的 5 组不重复：客户端 kind、WS token 查询键、encoding 样本、`--shell` 模式、
close 动作映射、launcherEnv 条件均为本轮新做。）

| # | 变异（文件） | 定向命令 | 红证摘录 | 恢复后 |
|---|---|---|---|---|
| M1 | 鉴权头名 `[TOKEN_HEADER]` → `x-io-workbench-token`（serial-cli.mjs） | `--test-name-pattern "status/open/read/write/close" test/serial-cli-standalone.test.mjs` | `✖ status/open/read/write/close 全链路…`，`actual: 1, expected: 0`（主机 401） | 1/1 pass |
| M2 | 信封 `client.kind:'cli'` → `'shell'`（serial-cli.mjs） | `--test-name-pattern "RPC 信封与鉴权头" test/serial-cli-launcher.test.mjs` + 同上集成 | 单测 `kind: 'shell'` vs `'cli'`；集成 `actual: 'panel', expected: 'cli'` | 1/1 pass |
| M3 | WS 鉴权查询键 `TOKEN_QUERY` → `access_token`（serial-cli.mjs） | `--test-name-pattern "tail 单测: 帧解析"` + `"tail 订阅"` | 单测 `actual: null, expected: 'tok-123'`；集成 tail 15.5s 超时红 | 1/1 pass |
| M4 | 发现文件名 `host-` → `cli-`（serial-cli.mjs） | `--test-name-pattern "发现文件名只认\|独立主机目录里的接头文件" test/serial-cli-launcher.test.mjs` | 两例 `actual: false, expected: true` | 2/2 pass |
| M5 | `encoding` 校验样本 `[0]` → `'x'`（host/actions.js） | `node --test --test-isolation=none test/write-data.test.mjs` | `CLI write 拒绝了 hex: …hex data must be…`（`actual:false, expected:true`） | 6/6 pass |
| M6 | 启动模式 `HOST_SHELL_MODE 'auto'` → `'never'`（serial-cli.mjs） | `--test-name-pattern "拉起宿主的命令构造"` | `args` 深比较红（`--shell=auto` 期望失败） | 1/1 pass |
| M7 | close 动作 `SESSIONS[4]` → `SESSIONS[1]`（serial-cli.mjs） | `--test-name-pattern "status/open/read/write/close"` | `+ closed: false` vs `- closed: true` | 1/1 pass |
| M8 | `launcherEnv` 条件退回 `platform === 'win32'`（serial-cli.mjs） | `--test-name-pattern "启动宿主用的环境把 TEMP/TMP\|启动宿主时传给它的 TEMP/TMP"` | 两条 WSL 用例双红（`actual: 'C:\\local\\Temp\\dsh-session-xyz'` vs `'C:\\local/Temp'`；`actual: '/tmp/…/tmp'` vs `'…/localappdata/Temp'`） | 2/2 pass |

每组恢复后 `git status --short` 均为空；8 组结束后 `scripts/serial-cli.mjs`（md5
`c564ee46…`）与 `host/actions.js`（md5 `ed97ff47…`）与备份逐字一致。

---

## 五、独立全量测试与基线对账

命令（WSL worktree）：

```text
export GIT_DIR=/mnt/c/Users/Administrator/Documents/projects/dsh-io-workbench/.git/worktrees/fangtooth
export GIT_WORK_TREE=/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/fangtooth
npm test
```

结果（退出码 1，仅由 8 条环境基线红导致）：

| | tests | pass | fail | skipped |
|---|---:|---:|---:|---:|
| 基线 main `60209da`（卡片给定） | 1715 | 1695 | 10 | 10 |
| 本分支 `a291b8c`（本次独立复跑） | **1722** | **1704** | **8** | **10** |

逐条对账：

- **+7 tests**：新增 `serial-cli-standalone.test.mjs` **+10**；`serial-cli-launcher.test.mjs`
  51→48（**−3**：删 10 例退役 DSH/旧桥发现文件用例，新增 7 例独立主机用例，3 例原有
  发现/判活用例按新目录口径等价改写）。其余 4 个被改写的测试文件例数不变
  （mcp-gaps 16 / open-vocabulary 5 / write-data 6 / close-timeout-copy 7）。
  `+10−3 = +7`，与 1722−1715 吻合。
- **+9 pass / −2 fail**：新增 10 例全过，减去 3 个被删用例的 pass（−3），再减去基线里
  `serial-cli-launcher` 2 条 WSL 红（+2）→ 净 +9；fail 10→8 正是同一对。
- **8 条红逐条核对，全部为环境基线、均不在本卡改动的文件里**：
  - `test/ensure-electron.test.mjs` 4 条（版本一致/缺 dist/已装 45.7.0/重装仍不对）；
  - `test/host-composition.test.mjs` 2 条（every registered action reaches a real dependency；
    profiles/guard/log settings are real files）；
  - `test/intermittent-tools.test.mjs` 1 条（`serial_session open forwards presence options…`）；
  - `test/ssh-profile-client.test.mjs` 1 条（SSH draft card managed/external/legacy）。
- 已知 flake（`client.test.mjs:727`、`shell-mount.test.mjs:124`）本轮未出现；本卡相关的
  `serial-cli-*`、`write-data`、`close-timeout-copy`、`serial-open-vocabulary` 全部通过。

---

## 六、兼容性变化清单（供 owner 决策）

| 项 | 旧 CLI/旧桥 | 新 CLI/独立主机 | 判定 |
|---|---|---|---|
| `--dsh-session` | `status` 按其过滤/回 `projectKey`；`ssh-open/ssh-write/ssh-exec/tail` 用它推作用域 | 仍被解析，但**不再影响作用域**；仅 `status` 回显 `dshSessionId` + `projectKey:null` | 已记录；调用方需知项目过滤没了 |
| 作用域 | 旧桥默认 `uncategorized`，按 DSH 会话推项目 | 发现文件里的 **root token → global**，看得到所有项目 | 已记录；`--project-key` 只在 `ssh.open` 作为项目提示 |
| `ssh-exec` stdout | 旧桥打 BEGIN/END 标记切出精确 stdout | 主机 §4.4 D 有界屏幕（含屏幕行），新增 `exitCodeKnown`/`screen`，`stdoutComplete` 派生 | **脚本级不兼容**，已记录；`includes` 断言相应调整 |
| 错误码 | `cli/validation-failed`、`cli/invalid-pattern`、`cli/invalid-timeout` | `session/validation-failed`（含 tail 非法 regex）、`session/not-found`、`host/unauthorized`、`host/internal` | 统一到主机唯一码族；退出码不变 |
| `open`/`ssh-open` 返回 | 旧 `sessionInfo`（字段较少） | 主机会话投影（字段更多，`id/path/baudRate/state` 仍在） | 形状兼容、字段变多 |
| `status` 返回 | 旧桥按作用域过滤的 sessions | 全局 sessions（内容可能变多）；外形不变 | 已记录 |
| `flash` | `{ok,action,result}` | 同外形（我用假宿主独立核对成功/失败两路：失败仍 `ok:false`、退出 1） | 兼容 |
| `tail` | 桥 `/stream` NDJSON | 主机 WS `/serialLog/stream`（`?token=`） | 输出仍是命中行文本；非法 regex 码改为 `session/validation-failed` |
| `host open` 默认拉起 | DSH 桌面端 | `app/main.mjs --shell=auto`；`--app desktop` 仍接受但无实际作用 | 默认行为已换；记住的旧 `appPath` 仍可能指 DSH（N3） |
| 启动文案 | 「桌面端」 | 部分文案仍写「桌面端」/`canLaunch:['desktop']` | 文案残留（N7） |

---

## 七、未验证项评价

- **真实 COM/SSH 未实机**：集成测试的串口/终端是假会话，但 HTTP、鉴权、发现文件、动作面、
  `/serialLog/stream` 都是真的；真机 `open/read/write/close` 仍需人工冒烟。评价：可接受，
  属设备环境限制。
- **Windows 实机与打包路径未验证**：`%LOCALAPPDATA%\skylight`、命名管道、`--shell=auto` 拉壳
  只做了代码路径检查；`scripts/serial-cli.mjs` 不在打包 `files` 里，asar 场景未验证。评价：
  与自测记录一致，合入前如有 Windows 机器应补一次 `host open`/`status` 冒烟。
- **旧桥清理（item 86）**：`host/serial-cli-bridge.js` 未删（红线要求保留），但 CLI 仍 import
  `stripAnsi`、README 仍旧口径；item 86 需要连带处理（N6）。
- **未触碰真实环境**：测试全部临时目录隔离；评审过程未启动/杀 DSH、Orca、已装 Skylight。

---

## 八、交回摘要

本报告复核了 item 84 的 9 文件改动：协议已正确接到独立主机现有契约（`host-<pid>-<token8>.json`
发现、`x-skylight-token`、`{action,params,client}` 信封、`/serialLog/stream` 的 `?token=` 鉴权），
主机侧没有复活旧桥扁平端点，`host open` 确实拉起 `app/main.mjs --shell=auto`；独立跑全量
**1722/1704/8/10**，8 红逐条对上环境基线；自做 8 组变异全部「红→恢复→绿」，恢复后工作区干净。
未发现阻断项；7 条非阻断项里，建议 owner 重点看 N2（`launcherEnv` 为转绿测试改跨平台 TEMP，
WSL 下可能把临时路径变成 Windows 路径）、N3（记住的旧 DSH 路径仍会被拉起）和 N1（`ssh-open`/
`flash` 新映射没有回归用例），其余为已记录的兼容性变化与遗留耦合。
本报告是 `review-cli-standalone` 分支上的唯一新增文件；`merge-base main review-cli-standalone`
= `60209da`。
