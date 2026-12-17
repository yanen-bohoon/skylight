# U-本机 CLI 换宿主 · 自测记录（item 84）

- 日期：2026-12-17
- 分支：`serial-cli-standalone`
- 基线：`main` = `60209da`；`git merge-base main HEAD` = `60209da`（提交前以本卡基点为准）
- 结论：**通过**。`scripts/serial-cli.mjs` 已从旧 DSH 桥（扁平 `/rpc` + `/stream` + `x-serial-log-token`）切到独立主机 `app/main.mjs`：读 `host-<pid>-<token8>.json`、走 `x-skylight-token` 与 `{action, params, client}` 动作面、`tail` 走主机串口日志流；`host open` 默认拉起 `app/main.mjs --shell=auto`，不再探测/拉起 DSH 桌面端。

## 一、现状与选型理由

1. **为什么适配动作面，而不是在主机里复活旧桥**：独立主机已经有完整的鉴权（`client-registry`）、动作分派（`host/actions.js`）、参数校验（`session/validation-failed`）、作用域（`project-scope`）、流与背压（`host/stream.js`）、关闭/错误信封。再在 `app/main.mjs` 构造一次 `createSerialCliBridge` 等于第二套 `/rpc`、第二套错误码、第二套流与守卫，架构退化。本卡只改 CLI 这一侧，主机侧只补了两处共享包装的缺口（见下）。
2. **发现与鉴权**：读 `resolveHostDirectory()` 下的 `host-<pid>-<token8>.json`（`SKYLIGHT_HOME` / `%LOCALAPPDATA%\skylight`；其它平台见 `host/storage-paths.js`），token 走协议常量 `TOKEN_HEADER`。当前 main 的常量值是 `x-skylight-token`（卡片正文写的 `x-io-workbench-token` 是更早版本的旧值）；CLI 直接 import `host/protocol.js`，不再手写头名。
3. **请求体**：`POST /rpc` 发送 `{ action, params, client: { kind: 'cli', pid } }`。动作名、端点、流路径全部来自 `host/protocol.js` / `host/stream-paths.js`，没有第二份字面量。
4. **旧发现文件**：`cli-*.json`、`%TEMP%\skylight-cli.json` 已无旧宿主可连，本卡**只认新主机**，未保留旧名回退。显式 `DSH_SERIAL_CLI_DISCOVERY_FILE` 仍保留（测试/高级用户指定单个文件），但其内容必须是新主机形状（`url`/`token` 必填，`v` 可为 1 或缺省）。
5. **自动拉起**：默认启动命令为「当前 node + `app/main.mjs` + `--shell=auto`」，`cwd` 为 `app/`；与 `mcp/proxy.mjs` 的冷启动口径一致。测试/自动化可用 `IO_WORKBENCH_SHELL_SPAWN=never` 阻止主机再拉壳。不再做 DSH 桌面端的注册表/开始菜单探测；`DSH_SERIAL_CLI_LAUNCHER`（替身）与记住的 `appPath` 仍作为显式覆盖保留。
6. **旧桥文件**：`host/serial-cli-bridge.js` 未删除（留给 item 86 统一清理），其 `probeHostHealth`/`isProcessAlive` 等纯函数仍保留导出；CLI 新代码改从 `app/announce.mjs` import 同名实现（`app/announce.mjs` 说明「新代码一律从这里 import」），仅 `stripAnsi` 仍从旧桥 import。

## 二、改动文件（`git diff --cached --numstat`）

| 文件 | +/− | 说明 |
|---|---:|---|
| `scripts/serial-cli.mjs` | +518 / −281 | 换发现/鉴权/信封/动作映射/流/拉起；删 DSH 桌面探测 |
| `host/actions.js` | +6 / −3 | `sessions.close` 失败改走共享 `serviceFailure`（保留中文文案与 `details.cause`）；`writeParams` 的 encoding 校验不再拿 `'x'` 当样本误杀合法 hex/base64 |
| `test/serial-cli-standalone.test.mjs` | +646 / −0 | **新增**真主机集成测试（10 例） |
| `test/serial-cli-launcher.test.mjs` | +475 / −668 | 发现/拉起测试整体改到新主机口径；删 DSH 桌面探测与旧桥双写用例 |
| `test/serial-cli-mcp-gaps.test.mjs` | +185 / −147 | 改打 `createMainHost` 真主机（假串口/假终端） |
| `test/serial-open-vocabulary.test.mjs` | +20 / −33 | CLI 一侧改为真动作 dispatcher（`serial.open`） |
| `test/write-data.test.mjs` | +31 / −31 | CLI 写入口改为 `serial.write` / `ssh.write` 动作面 |
| `test/close-timeout-copy.test.mjs` | +29 / −18 | CLI 出口改走 `sessions.close` 动作面 + 真 `/rpc` |

合计 **8 个文件，+1910 / −1181**（不含本记录）。新文件 `test/serial-cli-standalone.test.mjs`、本记录均为 LF（`.gitattributes` 的 `*.mjs`/`*.md` 已覆盖）。

## 三、CLI 命令面兼容性

| 命令 | 旧实现 | 新实现 | 兼容性/变化 |
|---|---|---|---|
| `status` | 桥 `/rpc` `{action:'status'}` → `{ok,action,sessions}` | `host.status` → 取 `value.sessions` | 输出形状保持；`--dsh-session` 仍接受，独立主机没有 DSH 会话库，给该参数时保留 `dshSessionId`/`projectKey:null` 字段形状 |
| `open` | 扁平 `{portPath,baudRate,...}` | `serial.open` `{path,baudRate,dataBits,stopBits,parity,presencePolicy,stableId}` | 参数名在 CLI 内部映射；不给的字段仍不出现（8-N-1 默认不变）；返回的 `session` 是主机投影（字段比旧 `sessionInfo` 多，`id/path/baudRate/state` 仍在） |
| `read` | 桥内 0 起缓冲游标、尾部窗口 | `serial.snapshot`（`maxLines=limit`）+ CLI 本地 `buildReadResult` | 保持旧 `totalLines/cursor/nextCursor/dropped/lines` 语义与 ANSI 清理；`--limit` 缺省 200、上限 5000 不变 |
| `write` / `ssh-write` | 桥解码 `decodeWriteData` | `serial.write` / `ssh.write` | 输出 `{ok,action,sessionId,bytesWritten}` 保持；校验失败码从旧桥的 `cli/validation-failed` 改为主机唯一的 `session/validation-failed`（不新建第二套错误码） |
| `close` | 桥 `close` | `sessions.close` | 输出 `{ok,action,sessionId,closed}` 保持；`session/close-timeout` 的中文文案与 `details.cause` 由动作面共享包装带出 |
| `ssh-open` | 桥 `ssh-open` | `ssh.open` | 输出 `{ok,action,session}`；`--project-key` 作为 `params.projectKey` 提示；`--dsh-session` 不再参与作用域推导 |
| `ssh-exec` | 桥自打 BEGIN/END 标记并切 stdout | `ssh.exec` | **输出变化（已列明）**：`stdout` 主机 §4.4 D 的「有界屏幕」语义（含屏幕行，不再由 CLI 做标记区间切割）；新增 `exitCodeKnown`/`screen` 透传；`stdoutComplete` 由 `exitCodeKnown && !screen.truncated` 派生；`stderr` 恒为空；单行/≤8000 字符/超时上限仍在 CLI 侧先判，错误码用 `session/validation-failed` |
| `flash` | 桥 `flash` | `serial.flash` | 保留旧外层 `{ok,action,result}` 形状 |
| `tail` | 桥 `/stream` NDJSON | 主机串口日志流（WS，`?token=`） | 只匹配订阅后的 `data` 帧（`snapshot` 是旧缓冲，不参与，和旧 `onLine` 语义一致）；命中 `--max` 关流返回 0；超时无命中返回 2；鉴权/会话错误返回 1；非法 regex 用 `session/validation-failed` |
| `host status/open/remember` | 旧逻辑 | 同上，默认改为拉起独立主机 | 退出码 3/4/64 与 `host-not-running`/`host-launch-failed`/`reason` 字段保持；`LAUNCH_COMMAND` 从 `host open --app desktop` 改为 `host open`（`--app desktop` 仍被接受，只是不再出现在推荐命令里）；`launcherEnv` 改为有 `LOCALAPPDATA` 时跨平台一致地还原 TEMP/TMP |

错误/退出码总表（保持）：动作失败 1；`tail` 超时 2；宿主没开 3；拉起失败 4；参数/用法 64。

## 四、真实主机集成测试（红/绿证据）

新增 `test/serial-cli-standalone.test.mjs`，全部在临时 `SKYLIGHT_HOME` / `HOME` / `%LOCALAPPDATA%` 等价目录里跑；不碰真实 `%LOCALAPPDATA%\skylight`、真实命名管道、真实串口/SSH、真实 `~/.dsh`、DSH/Orca。

覆盖方式：

1. **真子进程 `node app/main.mjs --shell=never` + 真 CLI**：`host status`、`status`、`host open`（already）、`/rpc host.shutdown` 后主机自然退出 0、发现文件清理。
2. **自动拉起**：隔离环境里直接 `CLI host open --wait 20`，断言 CLI 拉起的进程就是 `app/main.mjs` 写的 `host-*.json` 里的 pid/url，随后 `status` 可用；测试结束用 `host.shutdown` 干净关停（`IO_WORKBENCH_SHELL_SPAWN=never` 阻止 Electron 壳）。
3. **进程内真主机**：`createMainHost`（真 HTTP、真鉴权、真动作分派、真 `/serialLog/stream`），串口服务用假会话（没有真实串口可用）。跑通 `status → open（7E1）→ write → read（ANSI 清理/游标）→ close`，以及 `tail`：
   - 订阅后新行命中、`snapshot` 旧行不命中、命中后关流；
   - 超时无命中退出码 2 并关流；
   - 会话不存在 `session/not-found` 退出码 1；
   - 令牌不对走 401 信封退出码 1，不挂住。
4. **tail 单测**：假 WebSocket 校验流路径/`sessionId`/`token` 查询串、`snapshot`/`stats` 不参与、`data` 帧匹配、命中/超时/1008 关闭行为。

命令与结果：

```text
$ node --test --test-isolation=none test/serial-cli-standalone.test.mjs
✔ standalone host: 真 app/main.mjs 子进程——CLI host status / status / host open 全链路
✔ standalone host: CLI host open 自动拉起真 Skylight 独立主机（不碰 DSH 桌面）
✔ standalone host: status/open/read/write/close 全链路经真 CLI 与真主机动作面
✔ standalone host: tail 订阅 ... 命中后关流
✔ standalone host: tail 超时无命中退出码 2，并关闭流
✔ standalone host: tail 会话不存在输出 session/not-found、退出码 1
✔ standalone host: tail 令牌不对时走 401 信封、退出码 1，不挂住
✔ standalone host: 鉴权失败与参数失败按主机错误信封输出、退出码 1
✔ tail 单测: 帧解析、流地址/鉴权查询串与命中后关闭
✔ tail 单测: 超时无命中返回 2 并关流；会话不存在返回 1
ℹ tests 10 / pass 10 / fail 0
```

红证（开发过程中真实失败过、修复后转绿）：加入新测试前第一版 `tail` 集成测试把 `snapshot` 的旧行也等了 5 秒超时（exit 2）；修正为「忽略 snapshot、只匹配 `data`」后转绿。另有 `serial-cli-mcp-gaps` 第一版用旧桥的 `; false;` 匹配新主机 sentinel 命令，非零退出用例红（actual 0 vs 127），改夹具后绿。

## 五、变异红证（改坏 → 红；恢复 → 绿）

每次只改 `scripts/serial-cli.mjs` 一处，跑对应定向用例，随后从备份恢复；恢复后 `git status --short` 无变异残留，全量测试对应文件绿。

| # | 变异 | 定向命令 | 红证摘录 | 恢复后 |
|---|---|---|---|---|
| M1 | `x-skylight-token` 头改回 `x-serial-log-token` | `node --test --test-isolation=none --test-name-pattern "status/open/read/write/close" test/serial-cli-standalone.test.mjs` | `✖ status/open/read/write/close 全链路…`，`AssertionError … actual: 1, expected: 0`（主机 401） | 绿（全量里同用例通过） |
| M2 | RPC 请求体改回扁平 `{action, ...params}` | 同上 | `✖ … actual: 1, expected: 0`（`client.kind` 校验失败） | 绿 |
| M3 | `tail` 端点从串口日志流改成 `/events` | `node --test --test-isolation=none --test-name-pattern "tail 订阅|tail 单测" test/serial-cli-standalone.test.mjs` | `✖ tail 单测… actual: '/events', expected: '/serialLog/stream'`；`✖ tail 订阅…`（15s 无帧） | 绿 |
| M4 | 发现文件名从 `host-*` 改成 `cli-*` | `node --test --test-isolation=none --test-name-pattern "发现文件名只认|独立主机目录里的接头文件" test/serial-cli-launcher.test.mjs` | 两例均红：`actual: false, expected: true` | 绿 |
| M5 | 默认拉起命令改回 DSH 桌面（`DeepSeek Harness.exe`） | `node --test --test-isolation=none --test-name-pattern "默认拉起的是|拉起宿主的命令构造" test/serial-cli-launcher.test.mjs` | `✖ 默认拉起… actual: 'deepseek-harness', expected: 'main.mjs'`；`✖ 拉起宿主的命令构造… actual: '/opt/DeepSeek Harness/deepseek-harness', expected: <node>` | 绿 |

## 六、全量 `npm test` 与基线对账

命令（WSL worktree 里按卡片要求显式给 GIT_DIR/GIT_WORK_TREE，避免 `encoding.test.mjs` 假红）：

```text
export GIT_DIR=<主仓>/.git/worktrees/fangtooth GIT_WORK_TREE=<worktree>
npm test
```

| | tests | pass | fail | skipped |
|---|---:|---:|---:|---:|
| 基线 main `60209da` | 1715 | 1695 | 10 | 10 |
| 本卡 `serial-cli-standalone` | **1722** | **1704** | **8** | **10** |

对账：

- **+7 例**：新增 `test/serial-cli-standalone.test.mjs` **+10**；`test/serial-cli-launcher.test.mjs` 51 → 48（−3，删掉 DSH 桌面探测/旧桥双写 10 例，新增独立主机发现/拉起/`rpcCall` 等 7 例）。其余 CLI 测试文件例数不变。
- **+9 pass**：新增 10 例全过，减去 3 个被删用例；同时基线中 `serial-cli-launcher` 的 **2 条环境红转绿**（`launcherEnv` 的 TEMP/TMP 用例此前按 Windows 路径断言在 Linux 上必红，本卡让 `launcherEnv` 在环境带 `LOCALAPPDATA` 时跨平台一致地还原，故转绿）。
- **−2 red**：10 → 8。剩余 8 条与基线逐条同名，全部为环境基线：ensure-electron 4、host-composition 2、intermittent-tools 1、ssh-profile-client 1。
- 已知 flake（`client.test.mjs:727`、`shell-mount.test.mjs:124`）本轮未出现。
- `npm test` 退出码 1 仅由上述 8 条环境基线红导致。

## 七、未能验证的边界 / 遗留风险

1. **真实串口/真实 SSH 未在本轮验证**：集成测试的串口服务是假会话（没有 COM/`/dev/tty` 可用），SSH 终端是假终端；但 HTTP、动作面、鉴权、发现文件、`/serialLog/stream` 都是真的。真机 `open/read/write/close` 需在有设备的机器上补一次人工冒烟。
2. **作用域**：CLI 读发现文件里的 root token，主机按 `global` 作用域应答（能看到所有项目的会话）；旧桥未给项目时默认 `uncategorized`。这是「CLI 用根令牌直连动作面」的直接结果，本卡未改成 `/client/register` 的项目级令牌（那会把 `--project-key`/跨项目 `status` 语义改掉）。`--dsh-session` 仍接受但独立主机没有 DSH 会话库，不能再据此推导项目。
3. **`ssh-exec` 输出形状变化**：见第三节；依赖旧 `stdout` 标记切割或 `stdoutComplete` 精确语义的脚本需要复核。主机 `ssh.exec` 本身的 `stdout` 是 §4.4 D 的有界屏幕。
4. **Windows 实机**：本分支在 WSL/Linux 下自测；Windows 的命名管道、`%LOCALAPPDATA%` 发现目录、`--shell=auto` 拉壳路径只做了代码路径检查，未在 Windows 实机重跑。测试里以 `IO_WORKBENCH_SHELL_SPAWN=never` 避免开窗。
5. **打包路径**：CLI 默认入口用 `fileURLToPath(new URL('../app/main.mjs', import.meta.url))`；源码检出直接可用。若把 `scripts/serial-cli.mjs` 放进 asar 后由外部 node 启动，`app.asar` 内的入口是否可执行未验证（当前打包 `build.files` 也未列该脚本）。
6. **旧桥/文档**：`host/serial-cli-bridge.js` 与 `host/rpc.js` 未删（item 86）；README 的 CLI 章节仍写着旧桥/`--app desktop` 口径，本卡按「只改必要文件」未动 README。
7. **主机侧小修**：`host/actions.js` 的 `sessions.close` 共享错误包装与 `writeParams` encoding 校验是 CLI 兼容性必需的修复；它们改变了动作面的错误文案/`details` 与 hex/base64 编码的接受面（更接近 RPC/工具/旧桥的既有语义），已由 `close-timeout-copy`、`write-data`、`host-contract` 用例覆盖。
