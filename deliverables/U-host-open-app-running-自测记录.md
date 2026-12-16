# U-host-open-app-running · 自测记录（第二版：阻断 B1「宽限窗口」返工后）

- 卡：`host open` 加「应用已在跑」短路——别再盲启动 + 傻等超时
- 角色：全栈开发工程师 寇豆码
- 评审报告：`U-host-open-app-running-评审报告.md`（苟德拜；第一版结论「退回，1 条阻断 B1 + 建议 S1–S8」；复核状态待评审）
- 环境：Windows 11 x64 · Node v24.15.0 · worktree `C:/Users/Administrator/orca/workspaces/dsh-io-workbench/host-open-shortcut` · 基线 `4dad5c8`
- 沙箱：`workspace-write`（管道在这里 EPERM，所有子进程输出都走「临时文件收 stdout」——与仓库既有 `runCaptured` 同一条路）
- 硬边界：全程**没有**杀、关、重启、启动过真实桌面端。真实应用只被 `tasklist` 读镜像名，没有任何写操作；所有需要「启动」的用例一律用 `DSH_SERIAL_CLI_LAUNCHER` 替身，进程探测一律用 `DSH_SERIAL_APP_PROCESS_PROBE` 替身。
- 日期：2026-12-11

## 0. 结论

- **阻断 B1 已改**：`probeAppProcess()` 为真时**不启动**启动器，但**不再立刻下结论**——在 `min(--wait, 5 秒)` 窗口内继续轮询活宿主；拿到就按「已在」返回，窗口耗尽才报 `app-running-no-endpoint`。评审那个「基线 1016ms 成功、短路版 169ms 报失败」的场景，现在 **958ms 返回 `already:true`**。
- 三种场景（实测，真 CLI 子进程 + 替身启动器 + 真 HTTP `/health`）：**应用刚启动、接头文件 800ms 后才出现 → 958ms / 退出码 0 / `already:true` / 启动器 0 次**；**应用在跑、接头文件始终不出现（`--wait 90`）→ 5201ms / 退出码 4 / `reason:"app-running-no-endpoint"` / 启动器 0 次**；**应用在跑 + 宿主也应答 → 117ms / `already:true` / 启动器 0 次**。应用没在跑仍是老流程（启动成功 295ms / `launched:true`；等不到 2242ms / `reason:"timeout"`）。
- 本文件用例 49 → **55**（新增 6 条：2 条单元 + 4 条集成），**55/55 全绿**；`npm test` 与基线 `4dad5c8` 的失败项数量与名称逐字一致（见 §5）。
- 变异 **5 组红 4 组 + 1 组等价**：M1（去掉判断）、M2（写死 true）、M4（删掉宽限轮询）、M5（窗口改成 `--wait` 全长）必红；**M3（把短路挪到 `liveHost` 之前）在新设计下变成等价变异、不再必红**（原因与替代的 M3′ 见 §4——这一条与第一版结论不同，按实况写明）。
- `node scripts/build-client.mjs` 无 diff。退出码仍沿用 4、不新增退出码；`{url,token,pid}`、`DSH_SERIAL_CLI_DISCOVERY_FILE` 语义、三态判活、过渡双写、多实例命名、RPC/WS、面板、`client.js` 一个字没动；**新增的只有 `hint` 这一个字段**（自测记录上一版写「契约未动」不准，评审 S3 指出的措辞已改）。

数字：本文件 **55/55 全绿**（49 条既有 + 6 条本卡），全仓 `npm test` **755 / 752 通过 / 3 条失败**（基线 `4dad5c8` **749 / 746 / 3**，同样那三条环境失败），变异 5 组见 §4，`build-client` 无 diff。

## 1. 返工内容（阻断 B1）

### 1.1 改法：短路由「终局」改成「宽限窗口」

`scripts/serial-cli.mjs:577-595`：

```js
  if (sub === 'open') {
    const current = await liveHost();                       // 活宿主是事实，先认
    if (current !== null) { … already:true … return 0; }
    // 先算 --wait：它既是老流程的等待时长，也是这里宽限窗口的上限（顺带把参数校验保住）。
    const seconds = waitSeconds(flags);
    if (probeAppProcess()) {
      // 应用在跑：不启动，但也不立刻下结论——它可能刚启动、接头文件还没发布。
      const late = await waitForAppHost(Math.min(seconds * 1000, APP_RUNNING_GRACE_MS));
      if (late === null) { console.log(JSON.stringify(appRunningNoEndpoint())); return 4; }
      console.log(JSON.stringify({ ok: true, already: true, host: hostInfo(late) }));
      return 0;
    }
    … launchAndWait(seconds)（老流程原样）…
```

- **不启动启动器**这一条没变（应用在跑时 `launcherRuns` 仍是 0）。
- 窗口内拿到的宿主按 `already:true` 返回：本次确实没启动，而且那行 JSON 与「一开始就有活宿主」那条**逐字相同**——不新增契约形态（评审报告只要求「`already:true` 或 `launched:false` 择一」，选了与既有形态一致的那个）。
- 窗口 = `min(--wait, 5 秒)`：`--wait 2` 就只等 2 秒（实测 2244ms），`--wait 90` 也只等 5 秒（实测 5201ms）。

### 1.2 5 秒上限的理由（写进代码注释 `scripts/serial-cli.mjs:30-38`）

应用刚启动的那几秒「进程已在、接头文件还没发布」（Electron 启动 + 插件加载 1–3 秒）必须给它时间，所以窗口不能是 0；但**上限固定 5 秒、不跟 `--wait` 全长走**：应用已经在跑，让调用方干等 90 秒毫无意义——本卡省下的正是那个 90 秒。5 秒 ≈ 启动窗口的 1.5–5 倍，同时远小于「90 秒」这个事故里被白等的量。

### 1.3 `waitForAppHost()`：与 `waitForNewHost()` 同一套轮询口径

`scripts/serial-cli.mjs:424-432`：先探一次 → 拿到就返回 → 否则看截止时间 → 未到就 `LAUNCH_POLL_MS`（100ms）后再探。只认 `liveHost()` 的结果（三态判活、多候选，全部复用，没有另造判活）。窗口期内即便「应用退出、宿主也没有」，也只是把窗口走完再报 `app-running-no-endpoint`（不更糟）。

### 1.4 `host status` 的 `appRunning`：仍然**不加**（数字按评审实况更正）

第一版写的「加字段会推翻 **5 条**既有用例」**是错的**。评审逐处数过并实测：会撞 **12 条**既有用例、**15 处**逐字 `deepEqual`（`running:false` 与 `running:true` 两种形态），第一版只数了 5 条、少了一半还多。按实况改：

1. `host status` 的 JSON 被 **12 条**既有用例、**15 处**精确断言锁死（`{ok:true,host:{running:…,url,pid}}`）。加 `appRunning` 要动这 15 处断言，而本卡要求「既有 49 条全绿」且契约冻结——为一个可选字段去动 12 条用例，风险远大于收益。**结论不变，理由更强。**
2. 更硬的理由：本卡的病灶只在 `host open` 的「盲启动 + 傻等」，`status` 回答的是「宿主应不应答」；多一次进程探测（111–116ms）只是副作用，不是取舍依据。
3. Agent 需要的那句「应用在跑但没应答，去把它完全退出重开」已经在 `host open` 的 `hint` 里，不必绕 `status` 转达。

### 1.5 顺带收掉的三个小问题（评审建议项，都在本卡改动面上）

| 项 | 处理 |
|---|---|
| S7 `--wait` 校验被短路绕过 | 把 `waitSeconds(flags)` 提到短路之前算（`scripts/serial-cli.mjs:583`）：`--wait abc` 现在无论应用在不在都是参数错，不再被短路吞掉 |
| S8 注入路径判空用 trim、执行用未 trim | 统一成 trim 后的 `target`（`scripts/serial-cli.mjs:409-413`） |
| S6「单实例应用」与 README 多实例表述冲突 | 删掉「单实例应用」这个断言，改说可以核实的事实：「再启动一次通常只是把已有窗口调到前面、然后自己退出」；新加的宽限窗口本身也让「多开到底会不会发布新端点」不再是短路成立的前提 |

### 1.6 README 改了哪几处

1. 退出码表第 4 行：补 `reason:"app-running-no-endpoint"`。
2. 表下新增一段（按第二版实况重写）：**应用在跑时先不启动，改等接头文件最多 `min(--wait, 5 秒)`（给「应用刚启动」那一两秒），等到活宿主就按「已在」返回；真等不到才报 `app-running-no-endpoint` 并给 `hint`：请 owner 把桌面端完全退出（不是再点一次图标）后重新打开，再重试。** 同一段里写了「5 秒是硬上限、不跟 `--wait` 全长走」与「进程探测不可用时退化为原来的启动流程」（评审 S4）。
3. `host open` 那一行补「应用已经在跑时改为等接头文件最多 `min(--wait, 5 秒)`，仍等不到才报 `app-running-no-endpoint`」。
4. `DSH_SERIAL_CLI_LAUNCHER` 那句后面补进程探测的注入点 `DSH_SERIAL_APP_PROCESS_PROBE`（stdout 里出现 `DeepSeek Harness.exe` 就算在跑）。

## 2. 验收标准逐条（含评审退回后的补充）

| # | 要求 | 结果 | 证据 |
|---|---|---|---|
| 1 | 应用在跑 + 没活宿主 → 不调启动器、不启动、`app-running-no-endpoint` + `hint`、退出码 4、远小于 90 秒 | ✅ 5201ms（宽限窗口 5 秒），启动器 0 次 | 用例「应用在跑、接头文件始终不出现 → 宽限窗口耗尽才报…」+ §3 场景 2 |
| 1b（B1 新增） | 应用刚启动、接头文件延迟 800ms 才出现 → **成功**，不是 `app-running-no-endpoint`，耗时在窗口内 | ✅ 958ms / 退出码 0 / `already:true` / 启动器 0 次 | 用例「应用刚启动、接头文件 800ms 后才出现 → 宽限窗口内等到 already…」+ §3 场景 1 |
| 2 | 应用没在跑 → 老行为不变：探测 → 启动替身 → 等接头文件 → `launched:true`；等不到仍 `reason:"timeout"` | ✅ 295ms / 退出码 0；等不到 2242ms / 退出码 4 / `timeout` | 用例「应用没在跑时 open 走原有流程…」（两段）+ §3 场景 5 / 6 |
| 3 | 应用在跑 + 宿主也在跑 → 仍 `already:true`（不能被吞掉） | ✅ 117ms；另加 `--wait 0` 也必须 `already:true` | 用例「应用在跑、宿主也应答时 open 仍是 already…」（含 `--wait 0` 二次断言）+ §3 场景 4 |
| 4 | 新增用例 ≥3 条覆盖三种场景 + B1 增加的两种 | ✅ 新增 **6 条**（2 单元 + 4 集成） | §4、§5 |
| 5 | 变异自证：删掉窗口轮询 → 新用例必红；窗口改 `--wait` 全长 → 耗时断言必红；M1/M2/M3 仍必红 | ⚠️ 5 组里 **4 组红**；M3 在新设计下是**等价变异**（不再必红），已用 M3′ 替代并跑红（详见 §4） | §4 |
| 6 | 既有 49 条全绿；`npm test` 与基线失败项数量、名称一致 | ✅ 本文件 55/55；全仓 755 / 752 / 3 vs 749 / 746 / 3 | §5 |
| 7 | `build-client.mjs` 无 diff；没杀、没启动真实桌面端 | ✅ `already up to date`；真机只被 `tasklist` 读镜像名 | §5、§6 |
| 8 | README 写明「应用在跑但没应答怎么办」 | ✅ 且改成实话：先等 `min(--wait, 5 秒)`，仍拿不到才让 owner 完全退出后重开 | §1.6 /`git diff README.md` |

## 3. 五种场景的耗时与输出（实测）

一次性测量脚本（**不入库**，跑完已删除）在会话临时目录里起一个真 HTTP `/health` 端点、一个替身启动器（每次启动记一行）和一个替身进程探测器，用**真 CLI 子进程**跑 `host open`，每次一个全新的接头文件位置：

| 场景 | 命令 | 耗时 | 退出码 | 启动器调用 | stdout |
|---|---|---|---|---|---|
| 1 应用刚启动 + 接头文件 800ms 后出现 | `host open --app desktop --wait 90` | **958ms** | 0 | **0** | `{"ok":true,"already":true,"host":{"running":true,"url":"http://127.0.0.1:49830","pid":55588}}` |
| 2 应用在跑 + 接头文件始终不出现（现场留死文件） | `host open --app desktop --wait 90` | **5201ms** | 4 | **0** | `{"ok":false,"error":"host-launch-failed","reason":"app-running-no-endpoint","hint":"桌面端已在运行但没在发布接头文件：请把它完全退出（不是再点一次图标）后重新打开，再重试","tried":[]}` |
| 3 应用在跑 + `--wait 2`（窗口跟着收窄） | `host open --app desktop --wait 2` | **2244ms** | 4 | **0** | 同上 |
| 4 应用在跑 + 宿主也应答 | `host open --app desktop --wait 90` | **117ms** | 0 | **0** | `{"ok":true,"already":true,"host":{"running":true,"url":"http://127.0.0.1:49830","pid":55588}}` |
| 5 应用没在跑 + 启动成功 | `host open --app desktop --wait 20` | **295ms** | 0 | 1 | `{"ok":true,"launched":true,"host":{…}}` |
| 6 应用没在跑 + 等不到接头文件 | `host open --app desktop --wait 2` | 2242ms | 4 | 1 | `{"ok":false,"error":"host-launch-failed","reason":"timeout","tried":["…\\stub-launcher.mjs"]}` |

- 场景 1 就是评审 B1 那条：改动前 169ms 报失败、基线 1016ms `launched:true`，现在 **958ms `already:true`**——既不启动，也不再误判。
- 场景 2 的 5201ms = 5 秒窗口 + 约 200ms 进程探测/启动开销；场景 3 证明窗口真的跟着 `--wait` 收窄（2 秒），不是写死 5 秒。
- 场景 6 的 2242ms 是 `--wait 2` 的老行为（等满才报 `timeout`），与第一版一致。
- 真机进程探测本身（只查任务管理器、不启动、不杀）：评审实测 111–116ms、返回 `true`；本版代码路径未改这一块，`probeAppProcess()` 只多了 trim 取值的修正。

## 4. 变异测试（5 组：4 红 + 1 等价）

每组只改 `scripts/serial-cli.mjs`，跑完立刻还原；每次还原后 `git hash-object scripts/serial-cli.mjs` 都回到 **`f5cc7d5b3459afb7655b8914a6e80ead8bea7b9b`**。

| 组 | 改法 | 目标用例 | 结果 | 失败信息摘录 |
|---|---|---|---|---|
| M1 去掉判断 | `if (probeAppProcess())` → `if (false && probeAppProcess())` | ① 应用刚启动；② 始终不出现 | **红 ×2**（938.8ms / 90224ms） | ① `actual: undefined, expected: true`（走成 `launched:true`）；② deep-equal `+ reason:'timeout' / - reason:'app-running-no-endpoint'` |
| M2 写死 true | `if (probeAppProcess())` → `if (true)` | 应用没在跑 → 老流程 | **红**（5171.6ms，含 5 秒窗口） | `actual: 4, expected: 0` |
| M3 挪到 `liveHost` 之前 | 短路整块移到 `const current = await liveHost();` 之前 | 应用在跑 + 宿主也应答 | **绿**（229.4ms）——**等价变异** | 见下 |
| M3′ 终局化 + 前置 | 短路挪到 `liveHost` 之前 **且**不轮询、直接报失败（复现第一版的形状） | 应用在跑 + 宿主也应答（含 `--wait 0`） | **红**（200.8ms） | `actual: 4, expected: 0` |
| M4 删掉窗口轮询 | 宽限块换成立刻 `appRunningNoEndpoint()` + `return 4` | 应用刚启动、800ms 后出现 | **红**（205.3ms） | `actual: 4, expected: 0` |
| M5 窗口改成 `--wait` 全长 | `Math.min(seconds*1000, APP_RUNNING_GRACE_MS)` → `seconds*1000` | 始终不出现（`--wait 90`） | **红**（90236ms） | `AssertionError: 退化成等 --wait 全长：90230ms` |

**M3 为什么变成绿（这才是实况）**：新设计里「进入短路后再拿到活宿主」已经由宽限循环负责——`waitForAppHost()` 的第一步就是探一次 `liveHost()`，所以把短路块挪到 `liveHost()` 之前，行为与挪之后**完全等价**（「应用在跑 + 宿主也应答」在两次实现里都是 `already:true`）。也就是说「顺序」不再是这条保证的载体，继续要求 M3 必红等于要求代码保留一个无约束力的顺序。为了证明「`already` 不被吞」**仍然被用例锁死**，改用 **M3′**：把短路终局化并前置（= 第一版的形状），用例立刻红。用例里还补了一条 `--wait 0` 的断言，把「活宿主优先于应用在跑的旁证」钉死。

## 5. 全部回归与基线对比

| 版本 | tests | pass | fail | 失败项名称 |
|---|---|---|---|---|
| 基线 `4dad5c8`（用 `git show HEAD:<file>` 的字节原样写回后跑） | 749 | 746 | **3** | `architecture: the documented L0 list matches the real core`；`locale metadata is complete in English and Chinese and points at the detail document`；`docs/DETAIL.md exists and states the read-only port-discovery scope and privacy boundary` |
| 本卡改动后（第二版） | **755** | **752** | **3** | 同上三条，名称与顺序逐字一致 |

- 三条失败都是本 worktree 缺 `docs/DETAIL.md`、`docs/ARCHITECTURE.md` 的环境问题，基线同样红。
- 本文件（`test/serial-cli-launcher.test.mjs`）单跑：**55/55 全绿**；6 条本卡用例耗时：`probeAppProcess` 3.3ms、`app-running-no-endpoint` 契约 0.2ms、应用刚启动 892ms、始终不出现 5211ms、already（含 `--wait 0`）282ms、应用没在跑（两段）约 5.2s。
- `node scripts/build-client.mjs` → `client.js generated regions already up to date`；`git status --short` 只有三个文本文件。

## 6. 边界：没碰真实桌面端

- 真实桌面端在跑（评审期间是两个同名镜像进程），全程没被本卡杀、重启、再启动。唯一的接触是 `probeAppProcess()` 里的一次 `tasklist /FI "IMAGENAME eq DeepSeek Harness.exe"`（只读）。
- 所有自测里的「启动」都是 `DSH_SERIAL_CLI_LAUNCHER` 指向的替身 `.mjs`，用计数器断言调用次数（场景 1–4 都是 0 次）。
- 没有跑「真实 CLI + 真实桌面端」的 `host open`：真机探测判 true 时它会走宽限窗口，理论上不会启动，但一旦探测与等待之间应用恰好退出，就会真的弹出桌面端——为不越这条硬边界，真机只验证了探测本身。
- 一次性测量脚本写在会话临时目录/工作区、跑完已删除，未入库。

## 7. 涉及文件

| 文件 | 变化 |
|---|---|
| `scripts/serial-cli.mjs` | `+90 / -1`：`APP_RUNNING_GRACE_MS`（含 5 秒上限的理由注释）、`appRunningNoEndpoint()`、`probeAppProcess()`（含 trim 修正与失败退化注释）、`waitForAppHost()`、`host open` 的宽限短路、`waitSeconds()` 提前、导出 4 个新符号 |
| `test/serial-cli-launcher.test.mjs` | `+194 / -1`：`workspace()` 建「应用没在跑」的探测替身、`cliEnv()` 注入 `DSH_SERIAL_APP_PROCESS_PROBE`、`writeAppProbe()`、6 条新用例 |
| `README.md` | `+5 / -3`：退出码 4 那行、新增「应用在跑却没发布接头文件怎么办（先等 5 秒、仍不到再完全退出重开）」、`host open` 那行、进程探测注入点 |

## 8. 未覆盖项与剩余风险

1. **`ensureHost()` 的同类病灶不在本卡**（评审 S5）：`scripts/serial-cli.mjs:611-625`（`launchAndWait(DEFAULT_LAUNCH_WAIT_SECONDS)`）被 `main()` 的 `:692` 调用；命中它的是 `KNOWN_ACTIONS` **全部 9 个动作**（`status`、`open`、`close`、`read`、`write`、`ssh-open`、`ssh-write`、`tail`、`flash`，`:46`），不是第一版自测记录写的「7 个」。要动 9 个动作的输出契约，另开卡。
2. **非 Windows 恒 false → 不短路**：桌面端只有 Windows 版，按「没在跑」放行老流程；注入口子在所有平台生效，用例不受影响。
3. **多实例语义未定**（评审 S6）：本卡只说「再启动通常只是把已有窗口调到前面」，不再断言「单实例」；宽限窗口让「多开能否发布新端点」不再是短路成立的前提。
4. **探测→启动的竞态**：判「没在跑」后应用恰好被启动 → 走老流程、多启动一次后等超时；方向不更糟，本卡不修。
5. **探测被拦的环境**（评审 S4）：退化为老流程（功能不退化、优化静默失效），代码注释与 README 都写了这个方向。
6. **`tried: []`**：本次确实一个路径都没试，空数组是真话（评审 S1 认可）。
7. **宽限窗口内的行为**：窗口期即使应用退出、宿主一直没有，也只是把窗口走完再报 `app-running-no-endpoint`（不会变成 `timeout`），这 5 秒是固定的代价，换来「应用刚启动」不被误判。
