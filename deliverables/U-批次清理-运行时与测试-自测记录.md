# 批次清理 B · 运行时与测试 · 自测记录（item 88）

- 任务卡：item 88「批次清理 B —— 关窗健壮性、CLI 尾巴与旧 RPC 残项」
- 分支：`batch-cleanup-runtime`，基点 `main` @ `5f321e2`（`git merge-base main HEAD` = `5f321e2`）
- 环境：WSL2（内核 6.18.40.1-microsoft-standard-WSL2）+ Node v24.15.0 + `node_modules/electron/dist/electron.exe`（真实 Electron 集成测试经 WSL interop 启动）
- 范围：19 项（B1 N-1~N-7、B2 N1~N7、B3 R1~R5）；只改 `shell/main.mjs`、`scripts/serial-cli.mjs`、`README.md`、相关测试与两份自测记录。未动 `app/migrate.mjs`、`shell/userdata-migration.mjs`、两个迁移测试、`client.js`、`wrasse`/`packaging`；未 push/PR、未碰真实数据目录、未杀 DSH/Orca、未改版本号、未削弱守卫。
- 结论：19 项全部落实；无新增红；`npm test` 全量见 §5。

## 1. B1 关窗健壮性（`shell/main.mjs`）

### N-1 `did-start-navigation` 旧签名兼容分支不可达 —— 已修

- **问题**：原实现用「第一参是对象」区分新旧签名，但旧签名的第一参同样是 event 对象，`legacyIsMainFrame === false` 分支永远不可达（评审 §3 N-1）。
- **改法**：改为按字段判断——`details?.isSameDocument === true || details?.isMainFrame === false` 直接放行；只有 `isSameDocument` 与 `isMainFrame` **同时为 `undefined`**（旧签名 event 不带这两个字段）时才回退第 4 参 `legacyIsMainFrame === false`。`shell/main.mjs:621-633`。
- **测试/证据**：`test/shell-close-cleanup.test.mjs` 的「主 frame 重载清理…」新增旧签名两例：`emit('did-start-navigation', {}, url, false, false)` 不清、`(…, true)` 清；同时保留 Electron 44 新签名的同文档/子 frame/主 frame 三条断言。同步修正 `deliverables/U-修复Skylight关窗异常退出-自测记录.md` §2.2 的「同时兼容旧签名第 4 参」说法。

### N-2 真实 Electron 关窗测试判别力/时序 flake —— 已修

- **问题**：close 场景在基线行为下若进程先于迟到关闭帧退出会假绿（评审独立变异 M7 一绿一红）；`sendToSender` 单独退化则被生命周期清理掩盖。
- **改法**：
  1. fixture 增加 `app.on('window-all-closed')` **保持进程存活**；假主机 `/fixture/webcontents-destroyed` 等迟到帧/关闭连接（含 100ms 后的 terminate）**全部发完才回执**；fixture 收到 `late-confirmed` 后再留 150ms 给主进程处理，才 `app.quit()`（`quit-after-late`）。
  2. 断言新增：`state.lateAttempted`、`state.lateCompleted`、stdout 的 `window-all-closed-hold` / `late-confirmed` / `quit-after-late`；原断言（exit 0、无 `Object has been destroyed`、无 `uncaughtExceptionMonitor`、`webcontents-destroyed`/`window-closed-event` 等）全部保留。
  3. 判别力证据（变异见表 §4）：把 `skylight:subscribe` 改回基线行为（不登记订阅、不做生命周期收尾、直接 `event.sender.send`）后，新夹具 **2/2 红**，两条都出现 `uncaughtExceptionMonitor TypeError: Object has been destroyed`；恢复后 2/2 绿，连跑 3 次稳定（2960/3071ms、2986/3181ms、3294/2916ms）。
  4. 「只去掉 `sendToSender` 保护、保留生命周期清理」的判别在单测：`test/shell-close-cleanup.test.mjs` 现有用例 3 与新增 N-3 竞态用例（见下）在 M1 下 **2 fail**；集成测试在 M1 下仍绿，原因是生命周期清理会在假主机送达任何迟到帧之前摘掉 socket 监听——这是评审 N-2 已点明的事实，单测才是该退化的判别面。本卡据此在记录中明确口径，不把集成测试当作 `sendToSender` 单点退化的守卫。
- **测试/证据**：`node --test test/shell-close-electron.test.mjs` 3 连跑均 2/2 pass（约 6.6s/次）；基线行为变异 2/2 fail（约 14.2s/14.9s，带 uncaughtExceptionMonitor）。

### N-3 `sendToSender` 的 try/catch 竞态分支无覆盖 —— 已修

- **改法/测试**：`test/shell-close-cleanup.test.mjs` 新增「sendToSender 竞态分支」：`isDestroyed()` 仍为 false、`send` 同步抛 `TypeError('Object has been destroyed')`；断言帧到达时**不抛**、订阅被收尾（socket closed、监听摘除、sender 监听 0），且 `window.events.send(...)` 返回 `false`（直接断言 helper 的返回值）。
- **证据**：M1（去掉 `isDestroyed` 检查 + `try/catch`）下该用例与用例 3 双红；单独去掉 `try/catch` 也会让该用例在 `send` 抛出时红（`assert.doesNotThrow`）。

### N-4 `releaseSubscription`/`cleanupSender` 的 `sender.removeListener` 未包 `try/catch` —— 已修

- **改法**：新增局部 `removeSenderListener(sender, type, listener)`（`shell/main.mjs:590-600`），两处统一走它，与相邻 `removeEventListener`/`closeCarrier` 同口径。
- **测试/证据**：新增「sender.removeListener 抛错时收尾路径不崩」：把 `sender.removeListener` 换成抛错函数后 `sender.destroy()` 不抛、订阅仍被收尾。去掉 try/catch 时该用例红。

### N-5 `deliverHostFailure` 取 `target.webContents` 未包 `try/catch` —— 已修

- **改法**：`shell/main.mjs:857-867` 用 `try` 取 `target.webContents`，窗口销毁（getter 抛 `Object has been destroyed`）时安全返回 `null`。
- **测试/证据**：`test/u36-shell-fixes.test.mjs` B3 用例新增一个 `window: () => ({ get webContents() { throw … } })` 的壳，断言返回 `null`；恢复旧写法时该断言红。

### N-6 `SKYLIGHT_SHELL_NO_AUTOSTART` 未写入 README、对打包版生效 —— 已修（文档，行为有意保留）

- **取舍**：只补 README，**不改行为**。理由：该变量只在 Electron 主进程顶层判断，改成「仅非打包生效」要在模块求值期区分 `app.isPackaged`（当前刻意不在顶层 import Electron，以保持被 Node/测试 import 时零副作用），且无法在本仓用打包产物做回归；变量名足够特异，误设概率低。README「开发/测试」段已写明「只给自动化测试用」「对打包版同样生效、安装环境不要设置」，与本卡记录的取舍互相引用。
- **位置**：`README.md` 开发段（`IO_WORKBENCH_SHELL_SPAWN=never` 同段）。

### N-7 `shutdownHost` 未检查 `events.send` 返回值 —— 已修

- **改法**：`shutdownHost` 返回 `sender.send(...) === true`（生产 `spawnShell.events.send` 返回布尔）；路由对 `!== true` 的既有 warn 分支因此能如实触发。对外行为不变：`routeClose`/`routePower` 仍返回 `SHUTDOWN`，只是不再谎报「确认已打开」。
- **测试/证据**：`test/shell-shutdown-window.test.mjs` 新增「events.send 如实返回送达结果」：`sendReturns:false` 时路由仍 `SHUTDOWN`、仍尝试发送，并拿到「渲染层的退出确认没打开」告警。既有用例的假 `events.send` 默认改为返回 `true`（与生产同形），断言未改。

## 2. B2 CLI 尾巴（`scripts/serial-cli.mjs`）

### N1 `ssh-open`/`flash` 新映射缺回归用例 —— 已修

- **改法/测试**：`test/serial-cli-standalone.test.mjs` 新增两条**真 CLI 子进程 + 假 `/rpc` 宿主**（临时 `SKYLIGHT_HOME` 写 `host-<pid>-<token8>.json`，不碰真主机/真串口）：
  - `ssh-open`：钉住 `ssh.open params = {host,user,port,identityFile,profileId,projectKey}`（未给 password/`--project-key` 时不出现对应键）、`x-skylight-token` 头、`client.kind='cli'`、成功外形 `{ok:true,action:'ssh-open',session}` 与退出码 0；失败信封原样输出 + 退出码 1。
  - `flash`：钉住 `serial.flash params = <--json 原对象>`（逐字段 deepEqual）、成功外形 `{ok:true,action:'flash',result}` 与退出码 0；失败 `{ok:false,action:'flash',result:{…}}` + 退出码 1。
- **证据**：新增 2 条用例通过（约 0.9s/1.0s）。映射写错（如 `profileId` 写成 `profile`、`params` 不直传）都会红。

### N2 `launcherEnv` 为转绿测试改了非 Windows TEMP 语义 —— 已修（收窄回 `win32`）

- **改法**：`launcherEnv` 条件收窄回 `platform === 'win32'`；非 Windows 一律 `os.tmpdir()`，不再因环境里有 `LOCALAPPDATA` 就把 TEMP/TMP 拼成 Windows 路径。`scripts/serial-cli.mjs:294-309`。
- **测试**：两条原 WSL 环境红改为**平台感知**，断言一条没删：
  - 单测按 `process.platform` 分支：Windows 断言 `%LOCALAPPDATA%\Temp` 且不等于会话私有 TEMP；非 Windows 断言等于 `os.tmpdir()` 且不等于 `…/localappdata/Temp`。
  - 子进程用例：Windows 断言替身启动器收到稳定目录；非 Windows 断言收到 `TMPDIR` 指向的原生临时目录、且**不是** LOCALAPPDATA 拼出的路径。
- **证据**：变异（条件退回 `platform === 'win32' || local !== null`）下这两条双红（见 §4 M2）；恢复后绿。README 对应段落同步改为「Windows 上还原，其它平台保持原生」。

### N3 记住的旧 `appPath` 仍可能拉起 DSH 桌面 —— 已修

- **改法**：`resolveLauncher` 识别已知 DSH 桌面可执行（正则 `deepseek harness|dsh-pane`，大小写不敏感）并**忽略偏好里的这类 `appPath`**，回落 `app/main.mjs`；该路径会进入 `tried` 以便排障。显式 `DSH_SERIAL_CLI_LAUNCHER` 与 `DSH_SERIAL_APP_PATH` **保留原语义**（这一次运行的用户选择，不套用「旧偏好」规则）。`scripts/serial-cli.mjs:311-349`。
- **测试**：新增单测覆盖三种旧路径（`DeepSeek Harness.exe`、`/opt/dsh-pane/DeepSeek Harness`、`dsh-pane.exe`）→ 均回落 `HOST_ENTRY`；`DSH_SERIAL_APP_PATH` 指向 DSH 可执行仍按原值返回；普通旧偏好不误伤。
- **证据**：去掉忽略逻辑的变异下该用例红（见 §4 M3），恢复后绿。README「`host open` 拉的是哪个宿主」补一句说明。

### N4/N5 `ssh-exec` 有界屏幕与 `--dsh-session` 文档 —— 已核对并补注（不改行为）

- `ssh-exec` 的有界屏幕语义 README 已完整覆盖（`stdout` 取自定长终端屏幕、`stdoutComplete` 判据、截断时留空等，见「后台脚本」段）。
- `--dsh-session` 缺一句口径：已在同段补「仍被解析（旧脚本兼容），但独立主机没有 DSH 会话库，不再影响作用域；只有 `status` 回显 `dshSessionId` 且固定 `projectKey:null`；按项目过滤用 `--project-key`（仅 `ssh-open` 作为项目提示）」。行为未改。

### N6 旧桥耦合 —— 已核对（无残留）

- `scripts/serial-cli.mjs` 只从 `host/text.js` import `stripAnsi`；全仓 `scripts/serial-cli.mjs`/`host/text.js` 中已无 `host/serial-cli-bridge.js`/`host/rpc.js` 的 import 或调用（仅 `host/text.js` 注释提到搬家来源）。无需改动。

### N7 文案/健壮性 —— 已修

- `ensureHost` stderr「启动桌面端」→「启动独立主机」（测试正则同步）。
- `hostNotRunning.canLaunch` `['desktop']` → `['host']`（README 退出码 3 示例同步）。
- `host remember` 写 `app:'host'`（不再写 `'desktop'`；旧偏好文件里的 `'desktop'` 仍可读，读取侧不校验该字段）。测试增加 `saved.app === 'host'` 断言。
- `tail` 的 WebSocket 加 `handshakeTimeout: 10_000`（`ws` 默认无）；单测 FakeWebSocket 接收并断言该选项。握手超时走既有 `error → host-not-running → 退出码 1`，不改退出码约定。
- 非 JSON 响应（401/500 HTML）：**有意保留旧行为**（`response.json()` 抛错 → 顶层 catch 写 stderr、退出码 1，无结构化信封），与旧 CLI 相当、非本卡引入；按卡片「按旧行为记录」处理，不在此卡统一。

## 3. B3 旧 RPC 残项

### R1 守卫变异夹具补齐 —— 已修

- 路由用例第二条由重复的普通字面量改为真正的 4 位 `\uXXXX`：`'/api/serialL\u006fg/session/open'`。
- `createRequire` 用例第三条由重复的 nested 普通写法改为转义标识符：`cre\u0061teRequire(new URL('.', import.meta.url))('../host/rpc.js')`。
- 方法清单补 `serialLog/ssh/profiles/create`，25/26 → **26/26**，与 `RETIRED_RPC_METHOD` 一致。
- **证据**：三处各做一组「改坏守卫 → 对应用例红 → 恢复 → 绿」，见 §4 M4a/M4b/M4c。

### R2 静态变量拼接边界 —— 有意保留（已知边界）

- 不引入 AST/数据流。守卫注释（`test/architecture-guards.mjs:706-710`）与本记录口径一致：变量拼出来的路由/方法名静态判不了；夹具新增路由侧变量拼接的绿例（`const a='/api/'; const b='serialLog/…'; a+b` → 0 命中），与既有方法侧绿例并列，明确「测的是已声明的边界，不假装能拦」。
- **转出建议**：更强守卫需要 AST/数据流分析，另开卡。

### R3 测试卫生 —— 已修（不改变测试行为）

- `test/u36-shell-fixes.test.mjs` 重复条件 `name === 'sessions.close' || name === 'sessions.close'` 收敛为单条件。
- `test/client-harness.mjs` 删除未使用的 `openWebSocket` 方法与 `connection.transport` 别名（`kernel.connect` 直接 `transportSeamOf(connection)`），旧注释同步；`client.test.mjs` 50/50、`client-context-03` 3/3 等仍绿。

### R4 `ssh-profile-client` 点选 projectKey 透传 —— 已修

- **测试**：新增「selecting projectKey really passes it through to ssh.open」：让项目候选出现 `other-project`，通过界面 `<select data-dsl-ssh-field="projectKey">` 的 `onChange` 点选，断言 `sshForm.projectKey` 更新、提交后 `ssh.open` payload 的 `projectKey` 原样为 `other-project`（不是只断言 selector 存在）。
- **证据**：`test/ssh-profile-client.test.mjs` 8/8 通过。

### R5 `scripts/bench-*`/`u36/capture/scenarios.mjs` 旧方法名 mock —— 有意保留并写明（开发工具非入口）

- 选择「保留 + 文档」：这些脚本是本地开发/基准/截图/原型 harness 的假宿主 mock，不是进程入口；Electron 打包只收 `scripts/build-client.mjs`。守卫注释（`test/architecture.test.mjs:733-738`、`test/architecture-guards.mjs:706-712`）已改为准确口径（原先「不 import client.js」的说法不准确，已修正为「mock 路由表」），本条与本记录同时登记为遗留。
- **转出建议**：若要脚本继续可跑，需按冻结动作名重写 mock（含流路径/事件名），另开卡。

## 4. 变异红证（改坏 → 红 → 恢复 → 绿）

所有变异先 `cp` 备份、用 `sha256sum` 核对恢复；恢复后相关用例复跑均绿。除特别说明外均在 WSL worktree 内、真实 `GIT_DIR`/`GIT_WORK_TREE` 下执行。

| 组 | 变异（文件） | 结果 | 恢复 |
|---|---|---|---|
| M1 | `sendToSender` 去掉 `isDestroyed` 检查 + `try/catch`（`shell/main.mjs`），保留全部生命周期清理 | `test/shell-close-cleanup.test.mjs` **9 pass / 2 fail**：用例 3（isDestroyed 竞态）与新增 N-3 竞态用例；同一变异下 `test/shell-close-electron.test.mjs` 仍 2/2 绿（生命周期清理先摘监听，集成面无法判别该单点退化——评审 N-2 已述，单测为判别面） | sha `a0b1bb43…`；恢复后 cleanup 11/11、Electron 2/2 绿 |
| M1′（基线订阅行为） | `skylight:subscribe` 不登记订阅、不做生命周期收尾、迟到帧直接 `event.sender.send` | `test/shell-close-electron.test.mjs` **2/2 红**（约 14.2s/14.9s），两条 stdout 均含 `uncaughtExceptionMonitor TypeError: Object has been destroyed` → 新夹具对基线行为有判别力、不再假绿 | 同上；恢复后 2/2 绿，3 连跑稳定 |
| M2 | `launcherEnv` 条件退回 `platform === 'win32' || local !== null`（`scripts/serial-cli.mjs`） | `--test-name-pattern "TEMP/TMP"`：**2 fail**（平台感知单测 + 子进程用例） | sha `bd3169c6…`；恢复后 2/2 绿 |
| M3 | `resolveLauncher` 删除旧 DSH `appPath` 忽略逻辑 | 新用例「记住的旧 DSH 桌面可执行被忽略…」**1 fail** | 同上；恢复后绿（连同 TEMP 用例 3/3） |
| M4a | 路由检查退回原始 `source.includes('/api/serialLog')`（不解码，`test/architecture-guards.mjs`） | 路由夹具 **1 fail**，首个失败正是新增的 4 位 `\u006f` 写法（`actual: 0`） | sha `b5a69471…`；恢复后绿 |
| M4b | `decodeCodeEscapes` 置为恒等返回 + 删除「字面量等于已删模块路径」兜底 | createRequire 夹具 **1 fail**，首个失败是 `cre\u0061teRequire(…)` | 同上；恢复后绿 |
| M4c | `RETIRED_RPC_METHOD` 去掉 `profiles/create` | 方法清单夹具 **1 fail**（`AssertionError: serialLog/ssh/profiles/create`） | 同上；恢复后绿 |

补充：M1 的 Electron 侧保持绿**不是**测试失败，而是本卡记录在案的口径——`sendToSender` 单点退化的判别由单测承担（用例 3 + 新增 N-3 竞态用例），集成测试承担基线根因（M1′）与端到端退出行为。

## 5. 全量 `npm test` 与 delta

命令（新文件先 `git add`；显式导出 `GIT_DIR`/`GIT_WORK_TREE`）：

```bash
export GIT_DIR=/mnt/c/Users/Administrator/Documents/projects/dsh-io-workbench/.git/worktrees/stingray
export GIT_WORK_TREE=/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/stingray
npm test
```

| | tests | pass | fail | skipped |
|---|---:|---:|---:|---:|
| 基线 `main` @ `5f321e2`（卡片给定） | 1713 | 1696 | 7 | 10 |
| 本分支 `batch-cleanup-runtime` | **1720** | **1703** | **7** | **10** |

delta（对基线）：**+7 tests / +7 pass / 0 fail / 0 skipped**。提交后又在 HEAD（`b3037d1`）独立复跑一次，两次均为 **1720 / 1703 / 7 / 10**（`duration_ms` 309692 / 302226）；`NPM_EXIT=1` 仅由 7 条基线环境红导致。

新增用例（+7）：

- `test/shell-close-cleanup.test.mjs` 9 → 11（+2：sendToSender 竞态、removeListener 抛错）。
- `test/shell-shutdown-window.test.mjs` +1（events.send 如实返回）。
- `test/serial-cli-standalone.test.mjs` 10 → 12（+2：ssh-open、flash）。
- `test/serial-cli-launcher.test.mjs` +1（旧 DSH appPath 忽略）。
- `test/ssh-profile-client.test.mjs` 7 → 8（+1：projectKey 透传）。
- 其余为既有用例内加断言（N-1 旧签名、N-5 webContents getter、N-7 handshakeTimeout、R1 夹具），不增加用例数。

7 红名单与基线逐条一致、无新增：`ensure-electron` ×4（版本一致 / 缺 dist / 已装 45.7.0 / 重装仍不对）、`host-composition` ×2（every registered action… / profiles, guard and log settings…）、`intermittent-tools` ×1（`serial_session open forwards presence options…`）。

已知 flake `test/client.test.mjs:727`、`test/shell-mount.test.mjs:124` 本轮未触发。新增 7 条用例在日志中均以 `✔` 出现（见 §5 列表）。

## 6. 契约与边界

- 动作面/错误码/退出码/发现文件未改：CLI 仅改文案、`canLaunch`/`app` 值、launcher 解析与 tail 握手超时；`ssh.open`/`serial.flash` 请求形状与退出码 0/1 由新增用例钉住；`host-not-running`/`host-launch-failed` 的字段与退出码 3/4/64 未动。
- `client.js` 零漂移（未改 `client-src/` 生成区；跑全量前 `node scripts/build-client.mjs` 不在本卡要求内，`git diff --exit-code client.js` 见交回报告）。
- 未触碰 A 卡文件：`app/migrate.mjs`、`shell/userdata-migration.mjs`、`test/storage-root-migration.test.mjs`、`test/userdata-migration*.test.mjs`。
- 新增/修改文件全部 LF/UTF-8（`test/encoding.test.mjs` 随全量跑）。

## 7. 遗留 / 转出

- **R2** 变量拼接绕过守卫：已声明静态边界，需 AST/数据流另开卡。
- **R5** `scripts/bench-*`、`u36/capture/scenarios.mjs`、`generate-prototypes.mjs` 的旧方法名 mock：保留为开发工具、非进程入口；已写入守卫注释与本记录。若要让这些脚本重新可跑，需另开卡按冻结动作名重写 mock。
- **N-6** `SKYLIGHT_SHELL_NO_AUTOSTART` 对打包版生效：本卡选择只补文档、不改行为；若 owner 要求「仅测试/非打包生效」，需在模块顶层引入打包判定并补一条不静默影响用户的回归（另开卡）。
- **N7** 非 JSON 响应无结构化错误信封：按旧行为保留（stderr + 退出码 1），未统一。
- 真实 Windows 实机与安装包未验证（本卡禁止打安装包）：真实 Electron 测试用仓库内 `electron.exe` + 临时目录；安装版关窗/`host open` 冒烟需发布工人执行。
