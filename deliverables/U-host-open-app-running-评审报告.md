# U-host-open-app-running · 评审报告

- 卡：`host open` 加「应用已在跑」短路——别再盲启动 + 傻等超时
- 角色：代码评审员 苟德拜（只审不改）
- 评审对象：worktree `C:/Users/Administrator/orca/workspaces/dsh-io-workbench/host-open-shortcut`，基线 `4dad5c8`，改动未提交（3 文件 +212/−4）
- 开发自测记录：`../deliverables/U-host-open-app-running-自测记录.md`
- 环境：Windows 11 x64 · Node v24.15.0 · 沙箱 `workspace-write`
- 日期：2026-12-11
- 边界：全程**没有**杀、重启、启动过真实桌面端；所有需要启动的验证一律用 `DSH_SERIAL_CLI_LAUNCHER` 替身，进程探测一律用 `DSH_SERIAL_APP_PROCESS_PROBE` 替身或只读的 `tasklist`。

## 结论

**退回（1 条阻断）。**

方向是对的，短路位置也对：`liveHost` → `probeAppProcess` → `launchAndWait` 三条路径顺序无误，我实测「应用在跑 + 无活宿主」**171ms** 返回 `reason:"app-running-no-endpoint"`、退出码 4、启动器 **0** 次（远小于 5 秒），「有活宿主」**125ms** 仍是 `already:true`，「应用不在」**529ms** 走老流程、等不到仍 `timeout`。54/54 绿，全仓 `npm test` 754/751/3 与基线 749/746/3 的失败项名称逐字一致，变异三组（含我补的第三组）全红，`build-client.mjs` 无 diff，真机桌面端 pid 未被碰。

阻断点是短路的**判定时刻**：`probeAppProcess()` 返回 true 就被当成最终结论，而「应用进程刚起来、接头文件还没发布」这一窗口会被它误判成「应用在跑但坏了」。我实测同一个脚本、同一条时间线：改动后 **169ms** 就报 `app-running-no-endpoint`，基线 **1016ms** 内等到活接头文件、返回 `launched:true`——新代码在一个基线会成功的场景里给出了错误结论。更麻烦的是 hint 让 owner「完全退出后重开」，重开后的立即重试会撞上同一个启动窗口，形成「重开 → 还是报 app-running-no-endpoint」的假循环。

## 问题清单

### 阻断

**B1 · 短路不复核，把「应用正在启动」误判成「应用在跑但不发布接头文件」**
`scripts/serial-cli.mjs:560-563`

```js
    // 应用已经在跑却没发布活接头文件：再启动只会把旧窗口调到前面后自己退出，等超时是必然的。
    if (probeAppProcess()) {
      console.log(JSON.stringify(appRunningNoEndpoint()));
      return 4;
    }
```

`probeAppProcess()` 只回答「进程在不在」，代码把它当成「这一次启动不可能写出接头文件」的结论，中间没有任何复核或宽限。桌面端启动到发布接头文件要 1–3 秒（Electron 启动 + 插件加载），这期间进程已在、接头文件还没有，于是：

- 实测（同一脚本：一个与 CLI 无关的后台进程 900ms 后发布活接头文件，模拟「应用刚启动」；探测替身打印进程名）：

| 版本 | 耗时 | 退出码 | stdout | 启动器调用 |
|---|---|---|---|---|
| 改动后 | **169ms** | 4 | `{"ok":false,"error":"host-launch-failed","reason":"app-running-no-endpoint",…,"tried":[]}` | 0 |
| 基线 `4dad5c8`（`git checkout-index -f -- scripts/serial-cli.mjs` 还原后同脚本） | **1016ms** | 0 | `{"ok":true,"launched":true,"host":{"running":true,"url":"http://127.0.0.1:65143","pid":45740}}` | 1 |

即：**基线在这个场景里是成功的，改动后变成失败**，而且是会让人去动桌面端的失败。

- 触发面：(a) owner 刚双击图标，Agent 同时跑 `host open`/`status`；(b) 按 hint 修完之后**立即**重试（Agent/bot 的重试间隔常是秒级，应用此时还在启动）；(c) 应用刚崩溃后自动重启。自测记录 §8.3 列了「探测→启动」的竞态，但没有列这一条——它不是竞态窗口，是**判定口径**问题。
- 成本对比：本卡省下的是 90 秒白等；B1 付出的是把一个本会成功的场景变成「请把应用完全退出重开」，而 README（`:149`/`:160`/`:162`）又说宿主里有别的 bot 的串口会话——重复「完全退出重开」是有代价的动作。
- 建议改法（不改验收口径）：`probeAppProcess()` 为 true 时**不启动启动器**、但在 `min(--wait, 5 秒)` 内继续轮询 `liveHost()`；等到活宿主就按「本次没启动、但宿主已在」返回（`already:true` 或 `launched:false` 择一，需定契约），等不到再报 `app-running-no-endpoint`。最坏 5 秒，仍在验收的「远小于 90 秒」之内，且把 B1 这类假失败消掉。
- 若你们决定「就该立即报」，那请把「应用刚启动的那几秒也会报这个」写进 README/自测记录，并把 hint 措辞改掉（现在它会让 owner 去杀掉一个正在正常启动的应用）。

### 建议（不阻断，但建议本次或下一张卡收掉）

**S1 · `tried: []` 的结论：可接受，不算契约违背。**
`scripts/serial-cli.mjs:263-271`、`README.md:113`

- 冻结合同里 `tried` 的语义是「这次试过哪些路径/探测位置」（`README.md:175`、`:477` 的 `not-found` 分支 `tried: launcher.tried`）。本次确实**一个路径都没试**（没调 `launcherPath()`、没 spawn），空数组是这个语义下的**真话**；填 `[]` 比编造一条 exe 路径更不容易误导。
- 会不会误导调用方：全仓（`git ls-files` 全量 grep `.tried` / `tried[`）**没有任何消费者**按下标读 `tried[0]`，只有测试断言 `tried` 非空——而那些断言针对的是 `not-found`（`:188-191`、`:194-205`）。退出码 4 上多一种 `reason` 是新增语义，`reason` 才是调用方的判据，`tried` 只做证据展示。
- 唯一值得做的一件小事：README 已写「`tried` 为空，因为这一次什么都没启动」，够了；不必改代码。

**S2 · 不给 `host status` 加 `appRunning` 的取舍：合理，但自测记录的「5 条用例」数字不对。**
`test/serial-cli-launcher.test.mjs`

- 取舍本身成立：`host status` 的 JSON 被既有用例逐字 `deepEqual` 锁死。我数了一遍：**12 条既有用例、15 处**精确断言（`running:false` 与 `running:true` 两种形态，如 `:569`、`:576`、`:594`、`:643`、`:667`、`:1063`、`:1131`、`:1181`、`:1287`、`:1341`、`:1381`、`:1389`、`:1473`、`:1482`、`:1516`），不是自测记录 §1.4 写的「5 条」。结论不受影响，反而更强；但数字要改对，否则下一个人会以为只动 5 条。
- 另外「每跑一次 status 多 100ms 探测」这个理由也成立（我实测探测 111–116ms），但更硬的理由是「本卡的病灶只在 `host open` 的盲启动」。结论：不加，合理。

**S3 · `hint` 是新增字段，自测记录却写「契约未动」。**
`scripts/serial-cli.mjs:268`、`README.md:111,113`

- `hint` 在本次改动之前不存在（全仓 `grep hint` 只命中这一处新增）。它不回退任何既有字段、退出码仍 4、README 也写了这条 `hint`，所以**工程上可接受**；但自测记录 §0「契约未动」应改成「只增字段、不改既有字段」。措辞不准会在下一张卡被当成先例。

**S4 · 探测失败静默退化为老行为，README 没写这个方向。**
`scripts/serial-cli.mjs:403-407`、`README.md:175`

- 实测：`tasklist` 不存在/被拦/超时 → `runCaptured` 抛错被 `catch` → `false` → 走 `launchAndWait` 老流程。方向是**安全**的（不会「永不启动」），功能不退化，只是优化静默失效。代码注释写了（`:386-390`），README 只讲注入点没讲失败方向；建议补一句「探测不可用时退化为原有启动流程」。

**S5 · `ensureHost()` 同类病灶：位置准确，但影响面是 9 个动作，不是 7 个。**
`scripts/serial-cli.mjs:578-592`（`launchAndWait(DEFAULT_LAUNCH_WAIT_SECONDS)`），调用点 `:657-662`

- 属实：`main()` 里所有非 `host` 动作在 `liveHost()===null` 且 `prefs.askBeforeLaunch===false` 时都走 `ensureHost()` → `launchAndWait(60)`，同样白等 60 秒才 `timeout`。这条不在本卡范围（要动的是 9 个动作的输出契约，不是一行短路），**同意另开卡**。
- 请把「7 个动作」改正为 **`KNOWN_ACTIONS` 全量 9 个**（`status`、`open`、`close`、`read`、`write`、`ssh-open`、`ssh-write`、`tail`、`flash`，`:37`）：`main()` 在 `:650` 只分流了 `host`，其余 9 个都到 `:657`。

**S6 · 「单实例应用」这个前提与 README 既有表述冲突，建议澄清。**
`README.md:113`（新增：桌面端是单实例应用）vs `README.md:149`（「多开桌面端、或同一进程里两个窗口各加载一次插件，各自写自己的文件」）、`:160`、`:162`

- 既有的多实例设计（每实例一份接头文件、先到者优先、老位置单文件的上限）说明「同时存在多个桌面端实例」被当作现实处理；本卡新增的段落又断言单实例。本机实测也确实有**两个**同名镜像进程（`tasklist /FI "IMAGENAME eq DeepSeek Harness.exe"` → pid 50876、64144）。
- 这直接决定短路前半句是否成立：如果应用真能多开，那「在跑 + 没接头文件」时再启动一次**可能**拿到新接头文件，短路就把一条可行路径堵了。事故现场（另一个 bot 启动后白等 90 秒）支持「多开也拿不到新端点」，但文档层面必须二选一：要么写清「单实例/多开也不会发布新端点」的证据与适用范围，要么承认多实例并放宽短路。建议澄清，不阻断本卡。

**S7 · `--wait` 的校验被短路绕过（极小）。**
`scripts/serial-cli.mjs:487-492`（`waitSeconds`）只在 `:564` 被调用；`:560-563` 先返回，所以「应用在跑」时 `host open --wait abc` 不再报参数错，而是直接 4 + `app-running-no-endpoint`。没有用例覆盖这一条；如在意，把 `waitSeconds(flags)` 提到 `:553` 之后先算一次。

**S8 · 注入路径的空白处理前后不一致（极小）。**
`scripts/serial-cli.mjs:397-402`：`stubbed` 用 `injected.trim() !== ''` 判断，但真正执行用的是未 trim 的 `injected`。路径带尾空格时 `byNode` 判错、命令找不到 → 静默 false。只在测试/高级用户注入时出现，建议统一成 trim 后的值。

## 复核记录（实跑命令与输出摘要）

### 1. 短路的三条路径（真 CLI 子进程 + 替身启动器 + 替身探测 + 真 HTTP `/health` 桥）

命令形态：`node <CLI> host open --app desktop --wait N`，env 里 `DSH_SERIAL_CLI_LAUNCHER` 指向记数替身、`DSH_SERIAL_APP_PROCESS_PROBE` 指向打印/不打印进程名的替身、`TEMP`/`LOCALAPPDATA`/`XDG_RUNTIME_DIR`/`DSH_SERIAL_CLI_DISCOVERY_FILE` 全指到临时目录。

| 场景 | 耗时 | 退出码 | 启动器 | stdout |
|---|---|---|---|---|
| ① 活宿主 + 应用在跑（`--wait 90`） | **125ms** | 0 | **0** | `{"ok":true,"already":true,"host":{"running":true,"url":"http://127.0.0.1:65101","pid":51488}}` |
| ② 无活宿主 + 应用在跑（现场留一份死文件，`--wait 90`） | **171ms** | 4 | **0** | `{"ok":false,"error":"host-launch-failed","reason":"app-running-no-endpoint","hint":"桌面端已在运行但没在发布接头文件：请把它完全退出（不是再点一次图标）后重新打开，再重试","tried":[]}` |
| ③a 应用不在 + 替身启动并写接头文件（`--wait 20`） | **529ms** | 0 | 1 | `{"ok":true,"launched":true,"host":{…}}` |
| ③b 应用不在 + 替身不写接头文件（`--wait 2`） | **2262ms** | 4 | 1 | `{"ok":false,"error":"host-launch-failed","reason":"timeout","tried":["…\\stub-launcher-….mjs"]}` |
| ④ 探测说「不在」+ 死文件（`--wait 1`） | **1275ms** | 4 | 1 | 同上 `timeout` |

结论：顺序与行为都对，② **171ms ≪ 5 秒**；③ 与基线同形（③b 的 2.2 秒是 `--wait 2` 的老行为）。

### 2. `probeAppProcess` 的真机代价与判定

```text
probe-real(win32)  [{"value":true,"ms":114},{"value":true,"ms":116},{"value":true,"ms":111}]
tasklist /FI "IMAGENAME eq DeepSeek Harness.exe"
  → DeepSeek Harness.exe  50876 Console 1 206,948 K
    DeepSeek Harness.exe  64144 Console 1 201,320 K
tasklist /FI "IMAGENAME eq NotARealAppXYZ.exe"
  → INFO: No tasks are running which match the specified criteria.      （不含进程名，不误判）
tasklist /FI "IMAGENAME eq DeepSeek*.exe"  → 空输出（该 /FI 不支持通配，不会把「名字相近」的算进来）
probeAppProcess({platform:'linux', env:{}})                          → false，命令调用 0 次
probeAppProcess({env:{DSH_SERIAL_APP_PROCESS_PROBE:'C:/nonexistent/probe.mjs'}}) → false（失败按「没在跑」）
```

- 镜像名精确匹配、含空格也照原样传给 `/FI`；真实输出就是这两行，探测判定为 true。
- 走的是 `runCaptured`（`:396` 默认参数 `run = runCaptured`，`:277-292` 用临时文件收 stdout、`stdio:['ignore',fd,'ignore']`），**没有用管道**；我在工人沙箱里直接跑通、无 EPERM。
- 代价：**111–116ms/次**（每次 `host open` 在没有活宿主时会多这一次；有活宿主时不会跑）。
- 失败方向安全：所有异常/非零 → `false` → 老流程。

### 3. B1 的证据（同一脚本、同一条时间线，只切 `scripts/serial-cli.mjs` 的版本）

```text
改动后： {"code":4,"ms":169, "launcherRuns":0,"stdout":"{…reason:\"app-running-no-endpoint\"…}"}
基线  ： {"code":0,"ms":1016,"launcherRuns":1,"stdout":"{\"ok\":true,\"launched\":true,…}"}
```

（「应用启动」用与 CLI 无关的后台进程 900ms 后发布活接头文件模拟；两版用同一脚本。）

### 4. 测试隔离

- 5 条新用例全部走替身/注入：单元用例把 `run` 注入成记录调用的假函数（`test/serial-cli-launcher.test.mjs:1530-1569`），集成用例显式传 `DSH_SERIAL_APP_PROCESS_PROBE` 指向 `writeAppProbe()` 生成的替身（`:1581-1640`、`:1643-1660`）；全文件 `grep tasklist` 只命中单元用例里对 argv 的**断言文本**，没有一次真调 `tasklist`（`:1545-1550` 是注释/断言）。
- 机器状态依赖：`workspace()` 默认写一个「什么都不打印」的探测替身（`:353-355`），`cliEnv()` 每次注入（`:376`）。本机真的有桌面端在跑（50876/64144）而全套仍 751 绿——说明既有 49 条里那 8 条会走启动分支的用例已被隔离掉；否则它们会在这台机器上直接红。**没有**发现会随「应用开着/关着」假红/假绿的用例。
- 单文件实跑：`node --test --test-isolation=none test/serial-cli-launcher.test.mjs` → **54/54，28030ms**；5 条新用例耗时 `0.74ms / 0.14ms / 174.5ms / 1801.9ms / 129.0ms`。
- `< 5000ms` 的断言留了 28 倍余量（实测 174.5ms），不会因机器慢假红。

### 5. 变异（3/3 必红，含我补的 M3）

| 组 | 改法（只改 `scripts/serial-cli.mjs`） | 目标用例 | 结果 | 证据 |
|---|---|---|---|---|
| M1 去掉判断 | `if (false && probeAppProcess())` | 应用在跑却没发布接头文件… | **红**，耗时 **90374ms** | `+ reason: 'timeout'` / `- reason: 'app-running-no-endpoint'` |
| M2 写死 true | `if (true)` | 应用没在跑时 open 走原有流程 | **红**，332ms | `actual: 4, expected: 0` |
| M3（新增）挪到 `liveHost` 之前 | 短路块插到 `const current = await liveHost();` 之前 | 应用在跑、宿主也应答时 open 仍是 already | **红**，386ms | `actual: 4, expected: 0` |

三次变异都跑完立即用备份还原，`git hash-object scripts/serial-cli.mjs` 回到 `0488daa48c7439dd54848a8ee27acf97766a1bb2`。M3 证明「`already` 不被吞」是被用例锁死的，不只是注释里的承诺。

### 6. 全量回归与基线对比

| 版本 | tests | pass | fail | 失败项名称 |
|---|---|---|---|---|
| 基线 `4dad5c8`（用 `git checkout-index -f --` 把三个文件还原成 HEAD 字节后跑） | 749 | 746 | 3 | `architecture: the documented L0 list matches the real core`；`locale metadata is complete in English and Chinese and points at the detail document`；`docs/DETAIL.md exists and states the read-only port-discovery scope and privacy boundary` |
| 本卡改动后 | **754** | **751** | **3** | 同上三条，名称逐字一致 |

耗时：改动后 `npm test` 43489ms，基线 40511ms（同机同 worktree）。三条红都是 worktree 缺 `docs/DETAIL.md`、`docs/ARCHITECTURE.md` 的环境问题，与本次改动无关。

- `node scripts/build-client.mjs` → `client.js generated regions already up to date`，`git status` 里没有 `client.js`。
- 真机边界：评审开始、中途、结束三次 `tasklist` 都是 **50876 / 64144** 两个 pid，没有新增第三个；全程启动器全是替身，**没有启动**、更没有杀/重启真实桌面端。`npm test` 里所有 `host open` 也都带 `DSH_SERIAL_CLI_LAUNCHER`。
- 临时改动还原校验：三个改动文件 `git hash-object` = `0488daa…`（serial-cli.mjs）、`b82ac95…`（test）、`a774101…`（README），sha256 = `707E0CDA…`、`33DA1699…`、`6C92AD2B…`，与评审开始时逐个一致；`git diff --stat` 仍是 3 文件 **+212/−4**；评审临时脚本与日志已删除，`git status` 只剩那 3 个 `M`。

### 7. 四条铁律

- **改动最小**：`+212/−4`、3 文件，产品代码只加了 2 个常量 + 2 个函数 + 1 行短路 + 2 个导出；没有顺手改判活、RPC、面板、`client.js`、退出码表。
- **注释只讲为什么**：`:32`（镜像名 vs 任务栏标题）、`:255-262`（单实例→必然超时、退出码沿用 4、`tried` 为空的原因）、`:385-394`（为什么判不准要按「没在跑」、为什么测试要能注入）都是「为什么」；没有逐行复述代码的注释。
- **无范围外改动**：`README.md` 4 处、`test/...` 5 条新用例 + 1 处 harness 隔离，都在卡内。唯一「越界感」的是新增 `hint` 字段（见 S3），已写进 README。

## 未覆盖项与剩余风险

1. **非 Windows 恒 false → 永不短路**。结论：**可接受限制，不必现在处理**。理由：桌面端只有 Windows 版，`findAppPath()` 的注册表/开始菜单分支本来就是 `platform !== 'win32'` 直接跳过（`:368-371`），非 Windows 上 `host open` 连「能启动的东西」都找不到，短路只是没有意义；注入口在所有平台生效，测试不受影响。若真要在 mac/Linux 上跑桌面端，另开卡补 `ps` 口径。
2. **B1 的窗口**（见阻断）：应用启动的 1–3 秒内 `host open` 会给错误结论。这是本报告唯一的阻断项。
3. **探测→spawn 的竞态**（开发已列）：判「没在跑」后应用恰好被启动 → 走老流程、多启动一次后等超时。方向不更糟，本卡不修。
4. **多实例语义未定**（S6）：短路假定单实例，README 另一处又按多实例写；适用范围需要 owner/文档澄清。
5. **探测被拦的环境**（S4）：功能不退化，但优化静默失效，且没有可观测信号（stderr 无声）。
6. **未验证「真实桌面端被短路拦住」这一条**：硬边界禁止启动真实应用，所以「短路确实避免了真实启动」只在替身层面证明过；真机只验证了「探测本身」返回 true（111–116ms）。
7. **自测记录的真机证据不可复现**：记录里说真实例是 pid 55032，现在跑的是 50876/64144（期间被谁重启过），所以「真机只被 `tasklist` 读了一次」这类描述无法逐字复核；不影响本次结论。
8. **`tried: []` 的外部消费者风险**：仓库内没有消费者，但仓库外的 Agent 若按 `tried[0]` 展示「试过的路径」会显示空。README 已解释，风险低。
