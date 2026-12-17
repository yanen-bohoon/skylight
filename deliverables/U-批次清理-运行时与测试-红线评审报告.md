# U-批次清理 B · 运行时与测试（item 88）红线评审报告

- 评审对象：`batch-cleanup-runtime` @ `293e992`（`fix(runtime): 关窗健壮性与 CLI 尾巴收口，补齐旧 RPC 守卫夹具`）
- 基点（实测）：`5f321e2`（`main` 当前 HEAD；`git merge-base main batch-cleanup-runtime` = `5f321e2`）
- 评审分支：`review-batch-runtime`，自 `5f321e2` 检出；评审工作区 `/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/review-batch-runtime`（WSL 下 `git worktree add` 自建；原 `stingray` worktree 的 `.git` 是 Windows gitdir，WSL git 直接打开报 `not a git repository`，测试沿用工人记录的 `GIT_DIR`/`GIT_WORK_TREE` 显式指向，未改原 worktree）
- 方法：逐文件读 16 文件 diff（+672/−82）、逐节读自测记录、独立 grep、独立全量 `npm test` 三次（两次命中预期）、10 组独立变异（全部备份→改坏→红→恢复→核对 sha256）、独立平台/文件级 delta 复算
- 边界：只新增本报告；业务代码仅用于变异且全部恢复；未 push/PR、未动 wrasse/packaging、未碰 A 卡文件、未动真实数据目录、未杀 DSH/Orca、`package.json` 仍 `0.4.0`
- 结论：**🟢 0 阻断 / 8 非阻断**（其中 2 条是测试覆盖口径的提醒，不是实现错误）

## 结论

实现与声明一致：B1 关窗健壮性、B2 CLI 尾巴、B3 旧 RPC 残项的 19 项都落到了代码/测试/文档；全量数字与工人声明一致（`1720/1703/7/10`，delta `+7/+7/0/0`），7 红逐条对上；关键修复的独立变异都能让对应用例红（见下表）。没有发现会被用户/主机观察到的行为回归，也没有削弱守卫。

**「实现错了哪条用例会红」的实测答案**（均为本次独立改坏后跑出的红，详见「独立变异」）：

| 如果把这条实现改错 | 会红的用例 |
|---|---|
| `sendToSender` 去掉 `isDestroyed`/`try`（`shell/main.mjs:514`） | `test/shell-close-cleanup.test.mjs` 用例 3 + 新增 N-3 竞态用例（**2 fail**）；Electron 集成仍绿（原因见非阻断 N1） |
| 订阅生命周期退回基线（不登记、不收尾、直接 `sender.send`） | `test/shell-close-electron.test.mjs` **2/2 红**，出现 `uncaughtExceptionMonitor TypeError: Object has been destroyed` |
| `launcherEnv` 条件退回 `platform === 'win32' || local !== null` | `test/serial-cli-launcher.test.mjs` 两条平台感知用例（**2 fail**） |
| 旧 DSH `appPath` 不再忽略 | `test/serial-cli-launcher.test.mjs`「记住的旧 DSH 桌面可执行被忽略…」（**1 fail**） |
| 路由守卫不解码字面量 | `test/architecture-guard-mutations.test.mjs` 路由变异用例在 4 位 `\u006f` 处红（**1 fail**） |
| `decodeCodeEscapes` 恒等 + 去掉「字面量等于已删模块路径」兜底 | `createRequire` 变异用例在 `cre\u0061teRequire(...)` 处红（**1 fail**） |
| `RETIRED_RPC_METHOD` 少 `profiles/create` | 26 端点方法方言用例在 `serialLog/ssh/profiles/create` 处红（**1 fail**） |
| `removeListener` 不包 `try/catch` | `sender.removeListener 抛错时收尾路径不崩`（**1 fail**，`TypeError: sender is gone`） |
| `tail` 去掉 `handshakeTimeout` | `tail 单测: 帧解析…`（**1 fail**，`actual: undefined, expected: 10000`） |
| 卡上选的 `projectKey` 不透传 | `ssh-profile-client` 新用例（**1 fail**，`io-workbench-default` ≠ `other-project`） |
| `shutdownHost` 不按 `events.send` 返回值 | `test/shell-shutdown-window.test.mjs` N-7 用例（`sendReturns:false` 时要求告警；只读核对，未做冗余变异） |
| `deliverHostFailure` 取 `webContents` 不包 `try` | `test/u36-shell-fixes.test.mjs` B3「窗口销毁后…安全返回 null」（getter 抛错会直接拒绝；只读核对） |
| **`ssh.open` 的 `--password` 映射写错** | **没有用例红**（独立 M8 实测；见非阻断 N2） |

## 阻断项（可复现证据）

无。

## 非阻断项

### N1. 「只去掉 `sendToSender` 保护」只让单测红，Electron 集成仍绿（工人已如实披露，属正确的判别面拆分）

独立复现（M1，见变异表）：去掉 `sendToSender` 的 `isDestroyed` 检查与 `try/catch` 后，`shell-close-cleanup` **9 pass / 2 fail**；`shell-close-electron` **2/2 仍绿**。原因与工人记录一致：窗口 `closed`/webContents `destroyed` 到达时生命周期清理先摘掉 carrier socket 的 `message` 监听，迟到帧根本走不到 `sendToSender`，集成面无法判别这个单点退化。集成测试自己的判别变异是「基线订阅行为」（M1′），独立实测 **2/2 红**、带 `uncaughtExceptionMonitor`。

评审卡要求「该变异现在必须红」——按**整个测试面**成立（单测 2 红）；按「Electron 集成测试必须红」不成立，而且在现有夹具下物理上做不到（除非同时退化生命周期清理，那是另一个缺陷）。这是记录在案的口径选择，建议接受，不按缺陷处理。

### N2. `ssh-open` 回归用例没有钉住 `--password` 映射（卡片的「8 键」只覆盖了 6 键）

新用例 `test/serial-cli-standalone.test.mjs:601` 的 `deepEqual` 钉住 `{host,user,port,identityFile,profileId,projectKey}` 6 键；CLI 的 `buildActionRequest` 还映射 `password: flags.password`（`scripts/serial-cli.mjs:594`），动作面 schema 的 8 键是 `host/port/user/identityFile/password/profileId/managedKey/name`。独立 M8：删掉 `password: flags.password` 后，该用例 **1/1 仍绿**——说明 `--password` 映射写错不会被任何用例抓住。属测试覆盖缺口（该映射本身本卡未改），非阻断；若按卡片字面「8 键」验收，建议补一条带 `--password` 的断言。

### N3. R1 的 `cre\u0061teRequire` 夹具单独存在时不能隔离「标识符解码」回归

只把 `decodeCodeEscapes` 改成恒等（M4b 前半）后，createRequire 用例仍绿——因为夹具里的字面量 `'../host/rpc.js'` 被「字面量等于已删模块路径」兜底单独命中。把兜底也去掉（M4b 完整版）后，用例才在 `cre\u0061teRequire(...)` 处红。夹具本身有效（守卫当前行为下确实红），但未来若只退化标识符解码、保留兜底，这条夹具不会红。属变异隔离度提醒，非阻断。

### N4. `host --app` 仍只接受 `desktop`，与偏好写 `app:'host'` 的文案不完全一致

`scripts/serial-cli.mjs:488` 仍是 `flags.app !== 'desktop' → 64`；偏好现在写 `app:'host'`（`:470`）。`--app` 未写入 README，现有测试只覆盖 `--app web` 被拒；`--app host` 会被拒。属遗留旗标的内部不一致，行为未回归，非阻断。

### N5. 旧 DSH `appPath` 识别是子串匹配，可能误伤含关键字的合法自定义路径

`RETIRED_DESKTOP_LAUNCHER = /deepseek harness|dsh-pane/i`（`scripts/serial-cli.mjs:309`）匹配整条路径的任意子串。`host remember --path` 记住的路径若合法但含 `dsh-pane`/`DeepSeek Harness`（如 `D:\tools\dsh-pane-wrapper\host.cmd`），之后会被静默忽略；显式 `DSH_SERIAL_CLI_LAUNCHER`/`DSH_SERIAL_APP_PATH` 不受影响，README 也写明了规则。误杀概率低、可排障（`tried` 里有旧路径），非阻断；若要更稳可改成按 basename/路径段判断。

### N6. 自测记录 §5 引用了一个已不可达的提交 `b3037d1`

记录写「提交后又在 HEAD（`b3037d1`）独立复跑」，但分支最终 HEAD 是 `293e992`；`b3037d1` 只是 `git fsck` 可见的 unreachable 提交（amend/rebase 前）。本次已在 `293e992` 上独立复跑并得到同样的 `1720/1703/7/10`，数字本身无误；建议把记录里的提交号改成最终 HEAD，避免后来人按旧号找不到对象。

### N7. 全量第二次多出 1 条 `LineAssembler` 计时 flake（与分支无关）

Run 2 多红一条 `LineAssembler: incremental scanning does not rescan an already checked prefix`（`test/line-assembler.test.mjs:131`，`elapsed 1621.3ms > 1500ms`）。该文件不在本分支 diff 内；单独跑三次全绿（568/534/481ms）。属 WSL 全量 `--test-isolation=none` 负载下的既有时序敏感断言，非本分支回归。Run 1、Run 3 均未触发。

### N8. `host/actions.js` 注释提到已删除的 `host/rpc.js`（仅注释）

B2-N6 的「旧桥引用为零（`host/text.js` 之外）」按 import/调用核对为真；全仓仅两处注释提及旧模块：`host/text.js:4`（允许）与 `host/actions.js:579`（字段名来源说明）。守卫会剥注释，不影响判定。按字面「引用为零」是一个 nit，非阻断。

## 19 项逐条核对

| # | 项 | 结论 | 独立证据 |
|---|---|---|---|
| 1 | B1 N-1 `did-start-navigation` 旧签名 | ✅ | 新逻辑按「两个字段同时 `undefined`」回退第 4 参（`shell/main.mjs:631-640`）；用例覆盖新签名同文档/子 frame 不清、新签名主 frame 清、旧签名子 frame 不清、旧签名主 frame 清；旧记录 §2.2 已改成正确说法（diff 可见）。 |
| 2 | B1 N-2 真实 Electron close 时序/判别力 | ✅（口径见 N1） | 夹具 `window-all-closed` 保持存活、假主机发完迟到帧/关闭并回执（含 100ms 后 terminate）、夹具 150ms 后才 `app.quit()`；断言含 `lateAttempted/lateCompleted/window-all-closed-hold/late-confirmed/quit-after-late`，不是只看 `closedByHost`。连跑 3 次 2/2 绿（8.5s/7.9s/10.6s）。M1′ 2/2 红。 |
| 3 | B1 N-3 fake sender 竞态 | ✅ | `isDestroyed()` 仍 false、`send` 抛 `TypeError('Object has been destroyed')`：不抛、订阅收尾（socket close + 监听 0）、`sendToSender` 返回 false；同一用例断言 `events.send(...) === false`。M1 下红。 |
| 4 | B1 N-4/N-5/N-7 | ✅ | `removeSenderListener` 统一包 `try`（`shell/main.mjs:585`，M5 红）；`deliverHostFailure` 取 `webContents` 包 `try`（`:859-867`，u36 新断言）；`shutdownHost` 返回 `events.send(...) === true`（`:414-421`），`sendReturns:false` 用例断言仍 `SHUTDOWN` + 告警，既有用例默认 true 未改断言。 |
| 5 | B1 N-6 README 补 `SKYLIGHT_SHELL_NO_AUTOSTART` | ✅ | README:384 写明「只给自动化测试用、对打包版同样生效、安装环境不要设置」；代码行为未改（`shell/main.mjs:901` 只认变量，不区分 `isPackaged`），记录 N-6 如实写了取舍与另开卡建议。 |
| 6 | B2 N1 `ssh-open`/`flash` 回归 | ✅（缺口见 N2） | 真 CLI 子进程 + 假 `/rpc` 宿主（临时 `SKYLIGHT_HOME`），钉住 `ssh.open` 的动作/参数/`x-skylight-token`/`client.kind='cli'`、成功/失败外形与退出码 0/1；`flash --json` 对象逐字段 deepEqual、成功 `{ok:true,action:'flash',result}`、失败外层外形与退出码。不是纯拼装函数测试。`--password` 未钉住（M8）。 |
| 7 | B2 N2 `launcherEnv` 收窄 | ✅ | 条件收窄为 `platform === 'win32'`（`:298-307`）；单元与子进程用例都按平台分支，Windows 稳定目录/非 Windows 原生 tmpdir，**没有删断言**；M2（`|| local !== null`）下两条非 Windows 用例红，恢复绿。 |
| 8 | B2 N3 旧 DSH `appPath` 忽略 | ✅（边界见 N5） | 正则识别三种旧路径并回落 `HOST_ENTRY`；`DSH_SERIAL_APP_PATH` 保留原语义（测试显式断言）；普通旧偏好不误伤；默认回落 `app/main.mjs`；README:217 说明。M3 下新用例红。 |
| 9 | B2 N4/N5 兼容性说明 | ✅ | README:183 补 `--dsh-session` 口径；有界屏幕（stdout/stdoutComplete/截断）段落在基线已有，本分支未改行为，diff 未触碰 `ssh-exec` 实现。 |
| 10 | B2 N6 旧桥引用 | ✅（nit 见 N8） | `scripts/serial-cli.mjs` 无 `host/rpc.js`/`host/serial-cli-bridge.js` import 或调用；仅 `host/text.js` 与 `host/actions.js` 注释提及旧模块。 |
| 11 | B2 N7 文案/健壮性 | ✅（nit 见 N4） | `独立主机`（`:530`）、`canLaunch:['host']`（单测 + host 用例 + README:202）、`app:'host'`（`:470`，测试断言 `saved.app`）、`handshakeTimeout:10_000`（`:771`，M6 红）；非 JSON 响应行为本轮无 diff，仍是旧约定（stderr + 退出码 1）。 |
| 12 | B3 R1 守卫夹具 | ✅（隔离度见 N3） | 路由第二条是真 4 位 `\u006f`（M4a 下首个失败即它，`actual:0`）；`cre\u0061teRequire` 转义标识符（完整 M4b 下红）；方法清单 26/26，与 `RETIRED_RPC_METHOD` 一致（M4c 下在 `profiles/create` 红）。变量拼接仍为已声明边界，路由/方法两侧都有绿例。 |
| 13 | B3 R3 测试卫生 | ✅ | `u36` 重复条件收敛；`client-harness` 删除未用的 `openWebSocket`/`connection.transport` 别名与旧注释，`kernel.connect` 改为 `transportSeamOf(connection)`；全仓无 `connection.transport`/harness `openWebSocket` 使用，相关套件全绿。 |
| 14 | B3 R4 projectKey 透传 | ✅ | 新用例经界面 `<select>` 的 `onChange` 点选，断言模型 `sshForm.projectKey` 与提交后 `ssh.open` payload 都是 `other-project`；M7（去掉表单覆盖）下红（实际为默认 `io-workbench-default`）。 |
| 15 | B3 R5 scripts 旧 mock | ✅ | 选择「保留 + 明确排除」：`architecture.test.mjs` 与 `architecture-guards.mjs` 注释改为「mock 路由表、非进程入口、打包只收 `scripts/build-client.mjs`」（与 `package.json` build.files 一致）；自测记录 §3 R5 登记为遗留。未改行为。 |
| 16 | 断言完整性 | ✅ | 逐文件 diff：无关键断言被删/放软；`launcherEnv` Windows 原断言原样保留、非 Windows 新增；Electron close 只增不减；`clients-harness` 是内部清理；README 纯文档（4 处）。 |
| 17 | 独立变异 ≥3 组 | ✅ | 本次做了 10 组（M1、M1′、M2、M3、M4a、M4b、M4c、M5、M6、M7）+ M8 覆盖探针，全部备份→红→恢复→绿，sha256 核对，`git status` 干净。 |
| 18 | 独立全量 | ✅ | 三次：Run 1 `1720/1703/7/10`（345988ms）、Run 3 `1720/1703/7/10`（311267ms）命中预期；Run 2 `1720/1702/8/10` 多一条既有时序 flake（见 N7）。7 红逐条为 ensure-electron ×4、host-composition ×2、intermittent-tools ×1；delta 逐文件复算 `+7/+7/0/0`。 |
| 19 | 边界 | ✅ | 16 文件 diff 与卡片一致；无 `package.json`/wrasse/packaging/A 卡文件改动；版本 0.4.0；未 push/PR；测试只写临时目录（`SKYLIGHT_HOME`/temp），未动真实数据目录；Electron 夹具只按临时目录清自己的 `electron.exe`，无残留进程/临时目录。 |

## 独立变异红证（≥3 组，含恢复）

所有变异均先 `cp` 备份、记录 sha256；恢复后核对 sha256 并复跑对应用例转绿。工作区 `git status` 全程干净（最后一次核对为空）。

| 组 | 变异（文件） | 结果 | 恢复 |
|---|---|---|---|
| M1 | `sendToSender` 去掉 `isDestroyed` 检查 + `try/catch`（`shell/main.mjs`） | cleanup 单测 `9 pass / 2 fail`（用例 3 + N-3 竞态）；Electron 集成 `2/2 pass` | sha `7d6f4df…`；11/11 绿 |
| M1′ | `skylight:subscribe` 不登记、不收尾、迟到帧直接 `sender.send` | Electron 集成 `0/2`，两条均 `uncaughtExceptionMonitor TypeError: Object has been destroyed` | 同上；2/2 绿 |
| M2 | `launcherEnv` 条件退回 `platform === 'win32' || local !== null` | `TEMP/TMP` 两条 `0 pass / 2 fail` | sha `bd3169c…`；2/2 绿 |
| M3 | 删除旧 DSH `appPath` 忽略 | 「记住的旧 DSH…」`0/1`（actual 为旧路径） | 同上；1/1 绿 |
| M4a | 路由检查改用未解码的 `source.includes('/api/serialLog')` | 路由变异用例 `0/1`，首个失败为 4 位 `\u006f`（`actual:0, expected:1`） | sha `b5a6947…`；1/1 绿 |
| M4b | `decodeCodeEscapes` 恒等（仅此） | createRequire 用例仍 `1 pass`（被字面量兜底命中）；再加删兜底后 `0/1`，失败即 `cre\u0061teRequire(…)` | 同上；1/1 绿 |
| M4c | `RETIRED_RPC_METHOD` 去掉 `profiles/create` | 26 端点用例 `0/1`，失败即 `serialLog/ssh/profiles/create` | 同上；1/1 绿 |
| M5 | `removeSenderListener` 去掉 `try/catch` | removeListener 用例 `0/1`（`TypeError: sender is gone`） | sha `7d6f4df…`；1/1 绿 |
| M6 | `tail` 去掉 `handshakeTimeout` | tail 单测 `0/1`（`actual:undefined, expected:10000`） | sha `bd3169c…`；1/1 绿 |
| M7 | `client.js` 去掉表单 `projectKey` 覆盖（生成的 `client.js`） | ssh-profile 新用例 `0/1`（`io-workbench-default` ≠ `other-project`） | sha `27d30a2…`；1/1 绿 |
| M8（覆盖探针） | 删除 `password: flags.password`（`scripts/serial-cli.mjs`） | ssh-open 新用例仍 `1 pass` → 证明 `--password` 未被钉住（见 N2） | sha `bd3169c…`；1/1 绿 |

（`--test-name-pattern` 模式下 `tests` 只统计命中的用例，所以表中用 `x/y` 表示命中数。）

## 独立全量数字与 delta 复算

环境：WSL2 + Node v24.15.0，命令 `npm test`（`node --test --test-isolation=none "test/*.test.mjs"`），工作区 `/mnt/c/.../stingray`（HEAD `293e992`，`GIT_DIR`/`GIT_WORK_TREE` 显式指向，未动原 worktree 元数据）。

| 轮次 | tests | pass | fail | skipped | duration | 备注 |
|---|---:|---:|---:|---:|---|---|
| Run 1 | **1720** | **1703** | **7** | **10** | 345988ms | 命中预期 |
| Run 2 | 1720 | 1702 | 8 | 10 | 328927ms | 多 1 条 `LineAssembler` 计时 flake（N7） |
| Run 3 | **1720** | **1703** | **7** | **10** | 311267ms | 命中预期 |

7 红逐条（Run 1/Run 3 相同）：

1. `ensure-electron`：`版本一致 + 二进制在 → 不调用安装，结果 ok`
2. `ensure-electron`：`dist/version 缺失但包版本对 → 调一次 install.js，装后复验通过`
3. `ensure-electron`：`已装 45.7.0 / 固定 44.12.2 → npm install --no-save --ignore-scripts electron@44.12.2，旧 dist 不算就绪`
4. `ensure-electron`：`重装后版本仍不对 → 结果失败，原因含实际版本与固定版本`
5. `host-composition`：`composition: every registered action reaches a real dependency (no *-unavailable)`
6. `host-composition`：`composition: profiles, guard and log settings are real files, not placeholders`
7. `intermittent-tools`：`serial_session open forwards presence options and permits an intermittent open without portPath`

delta 逐文件复算（基线文件在 `review-batch-runtime` 工作区 @ `5f321e2` 单跑，临时 `node_modules` 软链后已删除）：

| 文件 | 基线 `5f321e2` | 分支 `293e992` | delta |
|---|---:|---:|---:|
| `test/shell-close-cleanup.test.mjs` | 9 | 11 | +2 |
| `test/shell-shutdown-window.test.mjs` | 9 | 10 | +1 |
| `test/serial-cli-standalone.test.mjs` | 10 | 12 | +2 |
| `test/serial-cli-launcher.test.mjs` | 48 | 49 | +1 |
| `test/ssh-profile-client.test.mjs` | 7 | 8 | +1 |
| `test/u36-shell-fixes.test.mjs` | 18 | 18 | 0（仅加断言） |
| `test/architecture.test.mjs` | 31 | 31 | 0（仅注释/夹具内断言） |
| `test/architecture-guard-mutations.test.mjs` | 31 | 31 | 0（夹具替换/新增断言） |
| 合计 | 1713（卡片给定） | **1720** | **+7 / +7 pass / 0 fail / 0 skip** |

新增 7 条在 Run 1 / Run 3 日志中均以 `✔` 出现：ssh-open、flash、sendToSender 竞态、removeListener 抛错、events.send 如实返回、旧 DSH appPath 忽略、projectKey 透传。

## 未验证项

- 未在真实 Windows 主机/安装包上验证关窗与 `host open`（本卡禁止打安装包；Electron 测试是 WSL interop 启动仓库内 `electron.exe` + 临时目录）。
- 未跑真实串口/SSH 硬件与真实 DSH 桌面；CLI 用例使用假 `/rpc` 宿主/替身启动器与临时 `SKYLIGHT_HOME`，不碰真实主机与数据目录。
- 未独立跑完整基线全量（基线 `1713/1696/7/10` 采用协调者盘上核对值）；delta 用 5 个改动测试文件的基线单跑数复算，合计与全量数自洽。
- N-2 的「主进程已处理迟到帧」是运行期时序断言（发完回执 + 150ms 事件循环窗口 + 基线变异红证），不是抓包证明每一次帧都被消费。
- 打包版 `SKYLIGHT_SHELL_NO_AUTOSTART` 的实际影响未做安装包实测（本轮行为有意未改，只补文档）。

## 交回摘要

- **做了什么**：逐文件审 16 文件 diff 与自测记录；独立跑 3 次全量（两次 `1720/1703/7/10`）、Electron close 3 连跑、10 组变异 + 1 组覆盖探针（全部恢复并核对 sha256）；独立复算 delta 与 7 红名单；核对边界与守卫。
- **发现了什么**：0 阻断；19 项均落实、实现错误都有对应用例变红。非阻断里最值得记录的是：`sendToSender` 单点退化的判别在单测而非 Electron 集成（工人已披露，属正确的判别面拆分）；`ssh.open --password` 映射未被新回归钉住；R1 转义标识符夹具的隔离度依赖「删兜底」的变异组合；另有 `--app` 旧旗标、旧 DSH 路径子串匹配、自测记录里的不可达提交号、一次与分支无关的 `LineAssembler` 计时 flake 等小项。
- **还剩什么**：无需返工。可选（不阻断）：补 `--password` 断言；自测记录把 `b3037d1` 改成 `293e992`；如担心误伤可把旧 DSH 路径识别收紧到 basename/路径段；`LineAssembler` 的 1500ms 阈值是否放宽另开卡。
