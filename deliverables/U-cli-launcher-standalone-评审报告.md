# U-cli-launcher-standalone · 评审报告

- 卡：命令行缺宿主时先自报「需要打开」，并由 Agent 询问用户；记住选择（契约冻结版）
- 评审对象：worktree `C:/Users/Administrator/orca/workspaces/dsh-io-workbench/cli-host-launcher`（分支 `cli-host-launcher`，改动未提交）
- 基线：`f12631f`
- 评审员：苟德拜（代码评审）
- 日期：2026-12-10
- 复核环境：Windows 11 x64 · Node v24.15.0 · 由 Orca 派出的受限沙箱（`workspace-write`，沙箱内 `TEMP` 被重定向到会话目录）
- 硬边界遵守：全程没有杀、关、重启桌面端进程 14068，也没有真的启动过一次桌面端实例；所有「启动」路径一律走 `DSH_SERIAL_CLI_LAUNCHER` 替身或「显式不存在的 exe」。

---

## 一、结论

**退回。**

契约里「宿主只在跑的时候不许被重复启动」「探测顺序」这两条在**工人沙箱这个目标运行环境里不成立**（阻断 B1、B2），另外接头文件的 `%TEMP%` 路径在该沙箱里根本对不上（阻断 B3），三件事叠在一起的现实后果是：**工人明明面对一个正在运行的宿主，也会拿到退出码 3，并且按退出码 3 的指引执行 `host open` 时会给 owner 弹出第二个桌面端实例**——这正是本卡要解决的问题的反面。

代码结构、注释质量、偏好文件不含 token/url、既有动作 dispatch 段未改、`npm test` 无新增失败这些做得是好的；`runCaptured` 用临时文件而非管道的判断经我实测**成立且必要**。所以要改的是三个具体点，不是推翻重写。

- 阻断 **3** 条（B1 `processAlive` 的 `EPERM` 误判；B2 探测链短接违反冻结契约；B3 `%TEMP%` 与沙箱 `os.tmpdir()` 不一致）
- 建议 **8** 条（S1–S8）

---

## 二、问题清单

### 阻断

#### B1（必修·契约）`processAlive` 把 `EPERM` 当「死了」——在工人沙箱里对真实宿主 pid 必然抛 `EPERM`

- 位置：`scripts/serial-cli.mjs:110-118`（`processAlive`）、`scripts/serial-cli.mjs:120-128`（`liveHost`）
- 代码：

```js
function processAlive(pid) {            // 110
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch { return false; }               // 116：catch 里一律当死
}
function liveHost() {                   // 121
  ...
  if (file === null || !processAlive(file.pid)) return null;   // 126
```

- 实测证据（本沙箱，`process.kill(pid, 0)` 不会向目标发信号，只做权限探测）：

```text
node -e "for(const p of [59272,62108,4,0,1,14068,999999]){try{process.kill(p,0);console.log(p,'OK')}catch(e){console.log(p,'THROW',e.code)}}"
59272 OK            # 自己的进程
62108 OK            # 父进程
4   THROW EPERM -4048
0   OK
1   THROW ESRCH -4040
14068 THROW EPERM -4048      ← 桌面端宿主
999999 THROW ESRCH -4040
```

  `EPERM` 的含义是「进程存在但无权打开」，`ESRCH` 才是「不存在」。**宿主明明在跑，`processAlive(14068)` 返回 false。**

- 宿主确实在跑的独立证据（不走 `process.kill`）：

```text
# 真实接头文件（在未被重定向的 %TEMP% 里）
C:\Users\Administrator\AppData\Local\Temp\dsh-serial-log-cli.json
{"url":"http://127.0.0.1:60068", "pid":14068, "token":<36 位，略>}   mtime=2026-12-09T06:56:16Z

# RPC 与 /health 都能打通
POST http://127.0.0.1:60068/rpc {"action":"status"} → 200 {"ok":true,"action":"status","sessions":[]}
GET  http://127.0.0.1:60068/health                   → 200 {"ok":true,"pid":14068,"time":1796901523724}
```

- 把这份**逐字复制**的接头文件交给 CLI（未触碰真实文件）：

```text
DSH_SERIAL_CLI_DISCOVERY_FILE=<副本> node scripts/serial-cli.mjs host status
{"ok":true,"host":{"running":false}}          exit=0      ← 宿主在跑，却报「不在」
```

  同一份文件下 `host open`：

```text
node scripts/serial-cli.mjs host open --wait 3
{"ok":true,"launched":true,"host":{"running":true,"url":"http://127.0.0.1:9","pid":424242}}   exit=0
stub runs: 1                                   ← 替身被调用了一次 = 真的又启动了一遍
```

  **这直接违反冻结契约「`host open` 已在运行则 `already:true` 且不重复启动」**，在 owner 机器上就是弹第二个桌面端窗口。

- 证明这是「权限韧性」问题而不是逻辑问题的对照组：把接头文件里的 pid 换成我自己的子进程（沙箱可打开）后，同一套代码表现完全正确：

```text
host status → {"code":0,"out":{"ok":true,"host":{"running":true,"url":"http://127.0.0.1:9","pid":53500}}}
host open   → {"code":0,"out":{"ok":true,"already":true,"host":{...pid:53500}}}   stub runs: no
```

- 修法（最小）：`catch (error) { return error.code === 'EPERM'; }`——只有 `ESRCH` 才算死。更强：宿主 bridge 已有免 token 的 `GET /health`（`host/serial-cli-bridge.js:88`，返回 `{ok:true,pid}`），用「读接头文件 + `GET /health` 且 pid 与文件一致」判定存活，可同时解决 B1 的权限问题与下文的 pid 复用风险（S5）。两者都要补一条用例（见 S3）。

#### B2（必修·契约偏差）探测链在「显式给了路径」时短接，违反冻结契约的探测顺序

- 位置：`scripts/serial-cli.mjs:208-216`（`findAppPath`）
- 代码：只要 `prefs.appPath` 或 `DSH_SERIAL_APP_PATH` 有一个非空，就只在 `tried` 里找，找不到直接 `{ tried }` 返回，**不再继续走注册表 / 开始菜单**：

```js
if (typeof prefs?.appPath === 'string' && prefs.appPath.trim() !== '') tried.push(prefs.appPath);   // 211
if (process.env.DSH_SERIAL_APP_PATH) tried.push(process.env.DSH_SERIAL_APP_PATH);                  // 212
if (tried.length > 0) {                                                                            // 213
  const hit = tried.find((candidate) => fs.existsSync(candidate));
  return hit === undefined ? { tried } : { path: hit };                                            // 215
}
```

- 冻结契约原文：「探测顺序：偏好 appPath → `DSH_SERIAL_APP_PATH` → 注册表 `DisplayIcon` → 开始菜单 `.lnk` → 都没有则退出码 4 且 `tried` 非空」。顺序语义是**逐级回退**；实现是「有显式路径就到此为止」。
- 实测证据（桌面端装着，注册表那一步是能命中的；用 `host remember` 复现，它不会启动任何进程）：

```text
# 偏好 appPath 指向一个已经不存在的路径
DSH_SERIAL_LAUNCHER_PREFS=<prefs-rot.json> node scripts/serial-cli.mjs host remember
{"ok":false,"error":"host-launch-failed","reason":"not-found","tried":["C:\\\\nowhere\\\\DeepSeek Harness.exe"]}
exit=4

# 同一台机器，走注册表能拿到真路径
node scripts/serial-cli.mjs host remember（无 --path）
{"ok":true,"remember":{"app":"desktop","appPath":"E:\\Program Files\\BaiduNetdisk\\deepseek\\DeepSeek Harness.exe","askBeforeLaunch":false}}
```

- 开发把它当成「刻意的设计选择」（自测记录 §6.6，`README.md:129` 写「显式给了路径就以它为准、不再往下猜」）。评审立场：**冻结契约优先于开发口头/文档里的自述**，所以这一条必须由 owner 二选一——(a) 代码改成逐级回退（`tried` 累积、命中即返回，约 3 行）；(b) 契约书面改掉并同步 `README.md:129` 与自测记录。不选就等于默认偏差进仓库。
- 顺带：`README.md:129` 现在与冻结契约的文义相反，无论选哪条都得改一处。

#### B3（必修·环境适配）接头文件写在 `os.tmpdir()`，而工人沙箱的 `TEMP` 被重定向到会话目录——路径对不上，就是「宿主在跑也报 3」

- 位置：`scripts/serial-cli.mjs:72-76`（`discoveryFile()`），旧代码里是常量 `DISCOVERY_FILE`（本次改为函数，但路径来源没变）；对照 `host/serial-cli-bridge.js:8` 也是 `os.tmpdir()`。
- 实测证据：

```text
TEMP = C:\Users\Administrator\AppData\Local\Temp\dsh-eF4zFy     （会话私有目录）
node -e "console.log(require('node:os').tmpdir())"
C:\Users\Administrator\AppData\Local\Temp\dsh-eF4zFy

# 宿主真正写的文件在「未重定向」的那一层
Test-Path C:\Users\Administrator\AppData\Local\Temp\dsh-serial-log-cli.json  → True（pid 14068，见 B1）

# 用默认环境跑 CLI（不设 DSH_SERIAL_CLI_DISCOVERY_FILE）
node scripts/serial-cli.mjs host status
{"ok":true,"host":{"running":false}}   exit=0
```

  `readDiscovery` 本身在我这个沙箱里**能读**工作区之外的路径（上面 `Test-Path` 与 RPC 都通），受限制的不是读权限，而是**路径本身对不上**。
- 后果与 B1 叠加：两个**独立**原因都会让工人恒拿退出码 3。只修 B1 不修 B3，工人仍然恒拿 3；只修 B3 不修 B1，工人仍然恒拿 3。必须两个都处理。
- 修法建议：`discoveryFile()` 改成候选列表——`DSH_SERIAL_CLI_DISCOVERY_FILE` → `os.tmpdir()` → `%LOCALAPPDATA%\Temp`（宿主用的是后者）→ 取第一个存在且解析成功的；都不在再按「宿主没在跑」处理。至少要在 `README.md` 明写「由 IDE 派出的工人须自行设置 `DSH_SERIAL_CLI_DISCOVERY_FILE`」，否则这张卡在它自己声称的目标环境里是失效的。
- 说明：这条在改动前就存在（旧代码同样是 `os.tmpdir()`），但旧代码遇到这种情况是「抛异常退出 1」，本次改成了「结构化退出 3 + 提示去启动」，把一个环境问题包装成了一个**看起来符合契约的错误答案**，因此必须在本卡内一并交代。

### 建议

#### S1（高）`host remember --path <不存在的文件>` 照样写成功（退出码 0），此后所有原动作恒 4

- 位置：`scripts/serial-cli.mjs:298`（`typeof flags.path === 'string' && flags.path !== '' ? { path: flags.path }` 没有 `existsSync` 校验）
- 证据：

```text
node scripts/serial-cli.mjs host remember --path "<scratch>\does-not-exist.exe"
{"ok":true,"remember":{"app":"desktop","appPath":"...\\does-not-exist.exe","askBeforeLaunch":false}}  exit=0
# 偏好文件落盘，askBeforeLaunch:false
```

  之后每个原动作都会 4/not-found（因为 B2 不回退），owner 得到的是一次「记住了但用不了」。建议 `--path` 必须 `existsSync`，否则按 `reason:"not-found"` + `tried:[path]` + 退出码 4 返回。

#### S2 用例锁了实现文案，契约本身没冻结文案

- 位置：`test/serial-cli-launcher.test.mjs:135`（`prompt: 'Agent 想用串口插件（status）。要打开桌面端吗？'` 逐字 deepEqual）、`:137`（`launchCommand` 逐字）、`:315-316`（`assert.match(result.stderr, /已按记住的选择启动桌面端/)`、`/继续执行 status/`）
- 契约只冻结字段名/类型/`canLaunch:["desktop"]`/退出码，没冻结中文文案。改个标点就要改测试，是脆的。建议：`prompt` 断言类型非空 + 含 `status`；`stderr` 断言「非空 + 含动作名」，不锁整句。

#### S3（高）契约分支漏测，且两处可以用变异直接证明

我做 8 次变异（每跑完一次都用备份还原并校验 sha256，见 §三.5），结果：

| 变异 | 是否变红 |
|---|---|
| m1a 退出码 3 → 0 | ✅ 2 红（用例 1、2） |
| m1b 退出码 3 → 1 | ✅ 2 红（用例 1、2） |
| m2 去掉「只认本次启动」的新鲜度判断 | ✅ 1 红（用例 5） |
| m3 `askBeforeLaunch` 判断反过来 | ✅ 2 红（用例 9、10） |
| m4 `tried` 置空 | ✅ 2 红（用例 6、7） |
| **m5 注册表探测 + 开始菜单探测全废（两函数直接 return null）** | ❌ **11/11 全绿** |
| m6 `liveHost` 去掉存活检查 | ✅ 1 红（用例 5） |
| **m7 `runCaptured` 改回管道** | ❌ **11/11 全绿** |

  m5/m7 说明：**整条真实探测链（`registryAppPath` / `shortcutAppPath` / `runCaptured`）没有任何用例覆盖**——而它恰好是「装着的桌面端不能被判成找不到」的唯一实现（自测记录 §4 自己也说这是踩过的坑）。用例全部靠 `DSH_SERIAL_APP_PATH` / `--path` / `DSH_SERIAL_CLI_LAUNCHER` 抄近路。
  建议（可 CI 化、不碰真注册表）：把纯解析抽出来单测，例如 `parseDisplayIcon(regOutput)`（喂 `DisplayIcon REG_SZ E:\...\x.exe,0` 与 `@`、`REG_EXPAND_SZ` 等样例行）、`processAlive(pid, killStub)`（注入抛 `EPERM` / `ESRCH` 的桩，直接覆盖 B1）、`pickStartMenuTarget(names, exists)`；再补 `--app web → 64`、非 win32 时 `tried` 非空、`host remember` 无 `--path` 且全链落空 → 4 且 `tried` 非空。

#### S4 未知动作被宿主状态掩盖：`bogus-action` 返回 3 而不是 64

- 位置：`scripts/serial-cli.mjs:419-428`（`main` 先 `liveHost()/ensureHost()`，再判断命令是否认识）
- 证据：

```text
node scripts/serial-cli.mjs bogus-action
exit=3  {"ok":false,"error":"host-not-running","action":"bogus-action","prompt":"Agent 想用串口插件（bogus-action）。…"}
```

  拼错命令会被解释成「宿主没开」，Agent 会去问 owner 要不要开桌面端——误导。建议先做命令白名单校验（`status|open|close|read|write|ssh-open|ssh-write|tail|flash|host`），不认识的直接 64。

#### S5 新鲜度判据的两个缺口

- 位置：`scripts/serial-cli.mjs:99-108`（先读内容、后 `statSync`，两步之间文件被改写会得到「旧 pid + 新 mtime」的错配组合）、`scripts/serial-cli.mjs:259-270`（`waitForNewHost` 只比 `pid`/`mtimeMs`，**不验证新文件里的进程真的活着**，也不打 `/health`）。
- 现状结论：契约里「旧接头文件不许当成功」这一条**实现是成立的**——用例 5（旧文件 pid 999999 + 替身 300ms 后写 pid 424242）能抓住 m2 变异，pid 或 mtime 任一变化都判「新」，NTFS 的 `mtimeMs` 亚毫秒精度也够用，宿主重启必然换 pid，所以「时钟/文件系统粗粒度导致漏判」在此实现里不构成实际风险（这点可以放心）。
- 但两个语义缺口仍在：(a) pid 被系统复用给无关进程时，`liveHost` 会把「别人的进程」当成宿主，`host open` 会 `already:true` 而永远不启动；(b) `waitForNewHost` 返回的文件可能对应一个刚崩掉的宿主，`ensureHost` 接着拿它做 RPC 会抛 `ECONNREFUSED`，最终退出码 1——不是契约里任何一个码。建议改成 `stat → 读 → stat` 两次一致 + `GET /health` 且 `health.pid === file.pid` 才算「本次启动的活宿主」。

#### S6 `tried` 的语义混了「位置」和「路径」，非 Windows 时会为空

- 位置：`scripts/serial-cli.mjs:218-227`（`tried.push(...UNINSTALL_KEYS)` 推的是注册表键、再推开始菜单目录；非 `win32` 且无显式路径时 `tried` 为 `[]`）。
- 契约要求「都没有则退出码 4 且 `tried` 非空」。Windows 上满足；非 Windows 上是空数组，直接违反字面要求。建议 `tried` 保留纯路径语义（注册表键放进 `sources` 之类），非 Windows 也塞一条可读的候选位置。

#### S7 `launchCommand` 是相对路径，离开仓库根目录就不可执行

- 位置：`scripts/serial-cli.mjs:27`（`'node scripts/serial-cli.mjs host open --app desktop'`），契约说它应「可直接复制执行」。
- 证据：worker 的 cwd 不一定是仓库根（我这个会话的 cwd 恰好是仓库根，换个 cwd 就 `Cannot find module`）。建议用 `fileURLToPath(import.meta.url)` 生成绝对路径命令（脚本自己知道自己在哪），比相对路径稳；若坚持相对路径，`README.md:116` 要注明「必须在插件仓库根目录执行」。注意改的话用例 `:137` 也要一并改（见 S2）。

#### S8 `host remember` 是一条命令就能开「静默自动启动任意可执行文件」的开关

- 位置：`scripts/serial-cli.mjs:293-316`（默认 `askBeforeLaunch:false`；`--path` 不校验存在性、更不校验目标是不是桌面端），生效点在 `scripts/serial-cli.mjs:349-363`。
- 风险：任何能跑命令的 Agent 只要写一次偏好（`appPath` 指向它自己控制的任意程序），此后每次「宿主没开」都会**静默** `spawn` 那个程序（stderr 那行说明拦不住已经发生的执行）。契约把「先问 owner」押在 `AGENTS.md` 这条不入库的规矩上（见第七点结论），等于唯一的护栏不随仓库分发。建议：`remember` 校验目标存在 + 名字/签名对得上桌面端；`askBeforeLaunch:false` 需要显式 `--yes`；并在退出码 3 的 `prompt` 文案里把「不要自己启动，先问 owner」写死（文案未冻结，改它零成本）。

---

## 三、复核记录（我实际跑的命令与结果）

### 1. 契约逐条对照

| 契约条 | 实现位置 | 结论 |
|---|---|---|
| 3 = 需要宿主 / 4 = 启动失败 / 0 成功 / 1、2 原样 | `scripts/serial-cli.mjs:348-363`、`:324-346`、`:430-511` | ✅ 码值正确；但 3 在沙箱里会被**误报**（B1、B3） |
| 3 的 stdout 单行 `{ok,error,action,prompt,canLaunch,launchCommand}` | `:136-145` | ✅ 字段与顺序一致，单行、stderr 为空（实测 `bogus-action` 那次：stdout 1 行、stderr `""`） |
| 4 的 `{ok,error,reason,tried}` | `:272-284`、`:336-339` | ✅；非 Windows 时 `tried` 可能为空（S6） |
| `host status` 两态都 0 | `:324-328` | ✅（用例 3 + 手工两态） |
| `host open` 已在 → `already:true` 不重复启动 | `:329-341` | ⚠️ 沙箱内不成立（B1 实测 `launched:true` + 替身跑了 1 次）；非沙箱场景逻辑正确（pid 可打开的对照组） |
| 「只认本次启动」 | `:259-270` | ✅ 成立（m2 变异被用例 5 抓住）；语义缺口见 S5 |
| 偏好文件只记 app/appPath/askBeforeLaunch/rememberedAt，无 token/url | `:303-310` | ✅ 逐字确认（见 §三.4） |
| 探测顺序 5 步 + 都不中 → 4 且 `tried` 非空 | `:208-232` | ❌ 短接（B2）；非 win32 `tried` 空（S6） |
| 不许硬编码本机路径 | 全文 | ✅ 没有硬编码；`APP_NAME`/卸载项键是产品常量，不是本机路径 |
| 测试注入 4 个环境变量 | `:73`、`:80`、`:212`、`:236` | ✅ 都在（`DSH_SERIAL_CLI_DISCOVERY_FILE`、`DSH_SERIAL_CLI_LAUNCHER`、`DSH_SERIAL_APP_PATH`、`DSH_SERIAL_LAUNCHER_PREFS`） |
| 既有动作宿主正常时输出不变 | `:365-417`、`:430-511` 的 dispatch 段逐字未改 | ✅ diff 只动了端点获取与 usage 行；用例 11 对 status/read 做逐字对比 |

### 2. `processAlive` / `readDiscovery` 在沙箱里的实测

```text
# 权限探测（不发信号）
59180 OK / 4 THROW EPERM / 14068 THROW EPERM / 999999 THROW ESRCH    → 见 B1

# 宿主确实活着（绕开 process.kill）
POST 127.0.0.1:60068/rpc {"action":"status"} → 200 {"ok":true,"sessions":[]}
GET  127.0.0.1:60068/health                  → 200 {"ok":true,"pid":14068}

# readDiscovery 的读能力没被沙箱挡住，挡住的是路径
Test-Path C:\Users\Administrator\AppData\Local\Temp\dsh-serial-log-cli.json → True
node -e "console.log(require('node:os').tmpdir())"                        → ...\Temp\dsh-eF4zFy
node scripts/serial-cli.mjs host status（默认环境）                          → {"ok":true,"host":{"running":false}}  ← B3
```

### 3. 探测链两条命令各跑一次（同款实现）

用与 `runCaptured` 完全相同的「子进程输出重定向到临时文件」写法跑了一遍：

```text
KEY HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall                  outLen 37（"0 match"，无命中）
KEY HKLM\SOFTWARE\WOW6432Node\...\Uninstall                                   outLen 37
KEY HKCU\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall                  outLen 532
  DisplayIcon → E:\Program Files\BaiduNetdisk\deepseek\DeepSeek Harness.exe   exists= true
开始菜单匹配 → ["DeepSeek Harness.lnk"]
  lnk → "E:\Program Files\BaiduNetdisk\deepseek\DeepSeek Harness.exe"          exists= true
管道对照 → execFileSync('reg', [...]) 默认管道：THROW EPERM -4048 ("spawnSync reg EPERM")
```

结论：注册表 `DisplayIcon`、开始菜单 COM 解析 `.lnk` **两条都能返回真实路径**；`runCaptured` 走临时文件的理由**成立且必要**（管道确实 `EPERM`，`spawn EPERM -4048` 可复现，不是开发瞎猜）。端到端的 `host remember`（无 `--path`）也确实命中 `E:\...\DeepSeek Harness.exe`。

### 4. 偏好文件安全

```text
DSH_SERIAL_LAUNCHER_PREFS=<scratch>/prefs.json node scripts/serial-cli.mjs host remember
{"ok":true,"remember":{"app":"desktop","appPath":"E:\\...\\DeepSeek Harness.exe","askBeforeLaunch":false}}
exit=0

# 文件逐字内容
{ "app": "desktop",
  "appPath": "E:\\Program Files\\BaiduNetdisk\\deepseek\\DeepSeek Harness.exe",
  "askBeforeLaunch": false,
  "rememberedAt": "2026-12-10T11:20:20.173Z" }

Select-String 'token|url' → False
Test-Path %LOCALAPPDATA%\dsh-serial-log\launcher.json → False（没在 owner 机器上留东西）
```

代码里只有 `rememberHost` 一处写偏好（`grep writeFileSync`），写入对象只有上面 4 个字段；`readDiscovery` 的 `url/token/pid` 从未流入偏好路径。✅ 契约满足。风险不在泄密，在 S8（这是「静默自动启动」的开关）。

### 5. 变异测试（8 次，每次跑完还原并校验 sha256）

```text
原文件 sha256 = 7B5AE6258E6001FC997D6C778DB34EB68C66AB25B1F7E4FF4307A0A582AB9298
原文件 git hash-object = fce77591ec99041369550b8a765d35d957ac4aa0

m1a/m1b/m2/m3/m4/m5/m6/m7 → node --test --test-isolation=none test/serial-cli-launcher.test.mjs
每次结束后 Copy-Item 备份还原 → Get-FileHash 与上面一致（restore-hash-ok=True × 8）
```

结果见 S3 的表：约定的 4 个变异（退出码、只认本次启动、`askBeforeLaunch` 反转、`tried` 置空）**全部变红**，用例的「守门」能力在契约主干上是够的；探测链与 `runCaptured` 两处全绿，是漏测。

### 6. 全量回归与基线对比

```text
# 当前工作树（开发改动）
npm test  → ℹ tests 698 / pass 694 / fail 4
✖ architecture: the documented L0 list matches the real core
✖ client.js embeds an exact copy of host/esp-log.js
✖ locale metadata is complete in English and Chinese and points at the detail document
✖ docs/DETAIL.md exists and states the read-only port-discovery scope and privacy boundary

# 基线 f12631f（把 scripts/serial-cli.mjs 与 README.md 临时写成 HEAD blob、新测试文件移出后跑）
# git hash-object 校验：0161240…/435d880… 与 HEAD blob 逐字相同，确认是真基线
npm test  → ℹ tests 687 / pass 683 / fail 4
✖ …… 同上面 4 条，名称逐字一致

# 还原开发改动后
sha256 scripts/serial-cli.mjs = 7B5AE6…（同上）  README.md = F23119…  新测试 = 5883922…
git hash-object = fce7759 / 45fe424 / 9656d68（与改动前一致）
```

✅ 失败项数量（4）与名称完全一致，无新增失败；多出的 11 条正是本次新用例，全绿。

```text
node scripts/build-client.mjs
client.js generated regions already up to date        exit=0
client.js sha256 前后都是 6B81CD82814397566CF42D00039B2CA6099283E1046FA4F39217601B235502E5 → 无 diff
```

✅ 本卡没有产生 `client.js` 变化。

### 7. `AGENTS.md` 被 `.gitignore` 忽略（第七点的结论）

```text
git check-ignore -v AGENTS.md → .gitignore:23:/AGENTS.md    AGENTS.md
git ls-files --error-unmatch AGENTS.md → 'AGENTS.md' did not match any file(s) known to git
```

- `.gitignore:21-27` 的注释是「Local development docs (kept on disk, not published)」，`/CONTEXT.md`、`/PRD.md`、`/docs/*` 一并在内——所以「写进 `docs/`」这条替代方案同样**不会随仓库分发**（除非加 negation），`package.json` 的 `files` 也不含 `AGENTS.md`。
- 结论：**必须换载体，不能只靠 `AGENTS.md`。** 「Agent 拿到 3 必须先问 owner、不许自己启动」这条规矩是本卡安全性的核心（S8 说明它同时是唯一的护栏），不能只存在本机。建议两处一起做：
  1. 写进 `README.md`（已 tracked，「宿主没开的时候」小节就在那儿，补一句硬规矩即可）；
  2. 把规矩**写进产物本身**——退出码 3 的 `prompt` 文案改成「…要打开桌面端吗？请不要自行启动，先问 owner」之类。`prompt` 未被契约冻结，改文案零成本，而且能让规矩跟着命令行走（哪怕仓库文档缺失，Agent 拿到的 JSON 自己会说）。
- `AGENTS.md` 可以保留为本机补充，但不能是唯一载体。注意我自己的会话里 `AGENTS.md` 确实作为 workspace instructions 被加载了——它在**当前这台机器/这个工作区**有效，换个 checkout 就没了，这正是问题所在。

### 8. 四条铁律

| 铁律 | 结论 |
|---|---|
| 重复实现 | ✅ `grep 'DisplayIcon\|Start Menu\|WScript.Shell\|process.kill\|execFileSync'` 全仓只有 `scripts/serial-cli.mjs` 一套探测/存活判断；`host/serial-transport.js` 里的 `spawnSync taskkill` 是另一件事（关会话），没有被复制。`launcherPath()` 只是 `findAppPath()` 的薄包装，算轻微分层但不构成第二套逻辑 |
| 过度封装 | ✅ 基本合理（`runCaptured` 有明确存在理由）。`hostInfo` 三行、`launcherPath` 与 `findAppPath` 两层，可接受；`--app`/`--ask` 只支持单值还要 `64` 兜底，属可选简化 |
| 范围外改动 | ✅ 只动 `scripts/serial-cli.mjs` + `README.md` + 新测试；`host/`（含 `serial-cli-bridge.js`）、`client-src/`、`client.js`、`index.js`、locale、`package.json`、bridge 协议、RPC/WS、面板、acp/desktop 配置全未触碰（`git status` 只有 3 项 + 我自己的临时目录）。`AGENTS.md` 是本机忽略文件，不进仓库 |
| 契约变更 | ❌ B2 改掉了探测顺序语义（且 `README.md:129` 与契约相反）；`--app` 非 desktop → 64、`tried` 混入注册表键属新增语义，影响较小但仍需 owner 知晓 |
| 注释只讲「为什么」 | ✅ 新增注释绝大多数是「为什么」（`:55` 为何只有 host 有子命令、`:78` 偏好为何不含 token、`:99` mtime 用途、`:120` 为何要存活检查、`:147-150` 为何用文件不用管道、`:168` 为何只认 DisplayIcon、`:182` 为何要 COM、`:202-207` 为何不回退、`:253` 为何吞 error、`:360` 为何写 stderr）。少数是纯描述（`:243` 扩展名分流），可接受 |

---

## 四、未覆盖项与剩余风险

1. **真实桌面端 exe 的 `spawnHost` 分支没被真跑过**（卡的硬边界，我也没跑，只审了代码）。`detached + stdio:'ignore' + unref` 对 Windows GUI 程序通常可行，但没有证据；`--wait` 默认 60 秒是否够冷启动、是否会被装出来的启动器（Squirrel 之类）二次 fork 掉，都是未知。
2. **非 Windows 平台**：`prefsFile` 回落 `~/dsh-serial-log/launcher.json`、`processAlive`、探测链都只在 Windows 上验过；`tried` 为空的问题（S6）就在这条路径上。
3. **注册表全不命中的整条链路没端到端走过**（本机第一站就命中）；我只单独验证了「开始菜单递归 + COM 解析」这一步可用（见 §三.3）。
4. **既有的 4 个测试失败与本卡无关**（`docs/DETAIL.md`、architecture L0 表、client.js 内联 esp-log、locale metadata），基线就红，本次没有变多，但也没有修 —— 属别的卡。
5. **B1/B3 的修复方向需要 owner 拍板**：`EPERM` 算活 + `/health` 校验 + 多候选 temp 路径，会牵动 `host status`/`host open` 的判据和用例，属于行为面改动，不是纯 bug 修。
6. **`host open` 成功后的 RPC 失败仍是退出码 1**（`ensureHost` 返回的端点可能已被 `waitForNewHost` 判活却没真连过），契约里没有对应的码；在真机上偶发时会被 Agent 读成「一般失败」。见 S5(b)。
7. **本次评审的临时改动**：为跑基线把 `scripts/serial-cli.mjs`、`README.md` 临时写成 HEAD blob、把新测试文件移出，跑完立刻用备份还原，并用 `git hash-object` 与 `sha256` 双重确认（见 §三.6）；变异测试 8 次同样每次还原校验。临时目录 `.review-backup/`（含日志/替身/临时偏好）在报告写完前删除。

## 五、具体修法清单（按优先级，供开发照单执行）

1. `processAlive`：`catch` 里 `error.code === 'EPERM'` → `true`；只有 `ESRCH` 才 `false`。（B1，必修）
2. `liveHost`（和 `host open` 的 `already` 判定）：读接头文件后 `GET /health`，`health.pid === file.pid` 才算在跑；连不上时不要把它当「在跑」。（B1 + S5）
3. `discoveryFile()`：候选列表 `DSH_SERIAL_CLI_DISCOVERY_FILE` → `os.tmpdir()` → `%LOCALAPPDATA%\Temp`，取第一个解析成功的；都不行再报 3。README 写明沙箱须显式注入。（B3，必修）
4. `findAppPath`：`tried` 累积、逐级回退（偏好 → env → 注册表 → 开始菜单），命中即返回；`README.md:129` 与自测记录 §6.6 同步改掉；或由 owner 书面改契约。（B2，必修）
5. `rememberHost`：`--path` 必须 `existsSync`；默认 `askBeforeLaunch:false` 需要显式 `--yes`。（S1、S8）
6. 退出码 3 的 `prompt` 文案补「不要自行启动，先问 owner」，并把同一条规矩写进 `README.md`。（第七点结论）
7. 主流程先做命令白名单，未知动作 64。（S4）
8. 抽 `parseDisplayIcon` / `processAlive(pid, killStub)` / 开始菜单目标选择为可测纯函数，补探测链与 `EPERM` 用例；把 `prompt`/stderr 的逐字断言改成结构断言。（S2、S3）
9. `launchCommand` 用 `fileURLToPath(import.meta.url)` 生成绝对路径；或 README 注明必须在仓库根执行。（S7）

---

## 第二轮复核

- 复核对象：返工后的 `scripts/serial-cli.mjs`（673 行）、`test/serial-cli-launcher.test.mjs`（764 行，32 用例）、`README.md`（+48 行）、`AGENTS.md`（本机文件，仍在 `.gitignore:23`）
- 复核方式：独立复跑，不采信自述；读代码 + 真机行为实测 + 10 组独立变异 + 全量回归 + 范围核对
- 复核环境与上一轮相同：由 Orca 派出的 `workspace-write` 沙箱，`os.tmpdir()` 被重定向到会话目录（本轮实测 `C:\Users\Administrator\AppData\Local\Temp\dsh-UTAhDL`）
- 硬边界：全程没有杀、关、重启、启动过真实桌面端 14068；对它的唯一交互是只读的 `GET /health` 与 `POST /rpc {"action":"status"}`；所有「启动」路径一律走 `DSH_SERIAL_CLI_LAUNCHER` 替身

### 结论：通过

上一轮 3 条阻断（B1/B2/B3）在本沙箱里逐条复测都已闭环，S1–S8 全部落地且行为可复核；测试从「锁实现文案」升级为「改坏必红」——我独立做了 10 组变异，**10/10 变红**，其中包含上一轮漏测的探测链与 `runCaptured`；全量回归与基线失败集合逐字一致，`build-client` 无 diff，改动范围没有越界。

通过不是无保留：留下 **2 项非阻断、但必须在下一轮/后续卡处理**的风险（`liveHost` 只认第一个「能解析」的候选文件、不认「活着的」；B3 的根治仍要靠宿主写稳定目录），以及 4 项低概率剩余风险，全部写在下面「仍未闭环项」与「剩余风险」两节，附可复现证据与修法。之所以不把它们当阻断：它们都需要非常规前置状态才触发，而本卡冻结契约要求的主干路径已在目标环境里实测通过。

### 复核清单 1–11 逐条结论

#### 1. B1 是否真闭环 —— ✅ 闭环

```text
process.kill(14068, 0)                             → THROW EPERM -4048      （权限探测，不发信号）
GET  http://127.0.0.1:60068/health                 → 200 {"ok":true,"pid":14068,"time":1796...}
node scripts/serial-cli.mjs host status            → {"ok":true,"host":{"running":true,"url":"http://127.0.0.1:60068","pid":14068}}   exit=0
node scripts/serial-cli.mjs host open --app desktop→ {"ok":true,"already":true,"host":{...pid:14068}}                              exit=0  替身计数 0
node scripts/serial-cli.mjs status                 → {"ok":true,"action":"status","sessions":[]}                                    exit=0
```

上一轮同一环境里的两个错答案（`running:false`、`launched:true`）都不复现了。判活收口到唯一入口 `resolveHost`（`scripts/serial-cli.mjs:177-181`），`processAlive` 的 `catch` 现在是 `return error?.code !== 'ESRCH'`（`:154`），`EPERM` 与认不出的错误码都算活着——与上一轮要求的「只有 ESRCH 才算死」一致，而且额外把「认不出的错误码」也归到活着这一侧（更保守，可接受）。

`host open` 的 `already` 判定同样走 `liveHost → resolveHost`（`:451-463`），所以「已在运行不重复启动」这条契约在本沙箱内成立（替身计数 0 是硬证据）。

**`/health` 免 token 的安全副作用**：`/health` 不是本卡新增的，基线 `f12631f` 的 bridge 里就有（`git show HEAD:host/serial-cli-bridge.js | grep health` → `{ok:true,pid,time}` 命中）；响应体只有 `{ok,pid,time}`，**没有 url、没有 token、没有会话信息**。所以端点本身的暴露面没有扩大，新增的是「CLI 愿意把 `/health` 的应答当作判活依据，而且接受 pid 与文件不一致」。这一点的风险与分析见「剩余风险 R1」，我判为低概率、不阻断。

**1.5 秒健康检查超时在慢机器上会不会误判死**：不会。我起了一个「接受连接但永不回包」的本机 HTTP 服务做极端慢的 `/health`：

```text
host status -> {"code":0,"ms":1632,"stdout":{"ok":true,"host":{"running":true,"url":"http://127.0.0.1:52478","pid":63344}}}
host open   -> {"code":0,"ms":1615,"stdout":{"ok":true,"already":true,...}}   替身计数 0
```

超时后**退回「文件 + pid 存活」的保守判断**，仍然报「在跑」、仍然不启动——慢机器不会误判成死，因此不会触发不该有的启动。代价：每次判活最多多等 ~1.5 秒（正常路径实测 `status` 203ms、`host status` 130ms，可接受）；另一个方向的代价见 R4。

#### 2. B2 是否真闭环 —— ✅ 闭环

先造一条失效的偏好 `appPath`（`C:\nowhere\DeepSeek Harness.exe`），再让 CLI 走真实探测链（`host remember` 不会启动任何进程）：

```text
DSH_SERIAL_LAUNCHER_PREFS=<prefs-rot.json> node scripts/serial-cli.mjs host remember
{"ok":true,"remember":{"app":"desktop","appPath":"E:\\Program Files\\BaiduNetdisk\\deepseek\\DeepSeek Harness.exe","askBeforeLaunch":true}}
exit=0
```

失效的显式路径现在会继续往下试，并在注册表那一步命中真路径（上一轮这里返回 4/not-found）。

全链落空时的 `tried`（注入注册表/开始菜单都不中，避免碰真机）：

```json
[
 "C:\\nowhere\\x.exe",
 "C:\\nowhere\\y.exe",
 "registry:HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
 "registry:HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
 "registry:HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
 "start-menu:C:\\Users\\Administrator\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs"
]
```

失效路径与命中来源同时在场，位置用前缀区分（S6）；非 Windows 分支有 `platform:` 条目（`scripts/serial-cli.mjs:305-308`，有单测）。`README.md` 里那句与契约相反的「显式给了路径就以它为准、不再往下猜」已删除，改写成「逐级找……显式路径失效也继续往下试」。

#### 3. B3 是否真闭环 —— ✅ 闭环（根治另立项，见「仍未闭环项」F2）

不设任何覆盖变量，在本沙箱里跑：

```text
discoveryCandidates() → 3 条
  C:\Users\Administrator\AppData\Local\Temp\dsh-UTAhDL\dsh-serial-log-cli.json   exists=false   （os.tmpdir，会话私有）
  C:\Users\Administrator\AppData\Local\Temp\dsh-serial-log-cli.json              exists=true    ← 宿主真正写的那一层
  C:\Windows\Temp\dsh-serial-log-cli.json                                        exists=false

node scripts/serial-cli.mjs host status → {"ok":true,"host":{"running":true,"url":"http://127.0.0.1:60068","pid":14068}}  exit=0
node scripts/serial-cli.mjs status      → {"ok":true,"action":"status","sessions":[]}                                    exit=0
```

这正是上一轮 B3 的场景（默认环境、TEMP 被重定向），现在命中。去重逻辑是 `[...new Set(candidates)]`，本机去重后 3 条（`%LOCALAPPDATA%\Temp` 与 `%USERPROFILE%\AppData\Local\Temp` 同路径）；`DSH_SERIAL_CLI_DISCOVERY_FILE` 设了就只认它（白名单语义），有单测与子进程用例各一条。

**但候选方案有一个我在评审中构造出来的漏洞**（`readDiscovery` 取第一个「能解析」而不是第一个「活着的」文件），证据与修法见「仍未闭环项 F1」。它不阻断本次交付，因为需要「某个候选位置残留旧文件 + 另一候选位置有活宿主」这种前置状态。

#### 4. `process.exitCode` 那个退出码 bug —— ✅ 已修，无残留

```text
grep 'process\.exit(' scripts/serial-cli.mjs → 只有 647 行那句注释（解释为什么不能用），没有调用
node scripts/serial-cli.mjs status            → exit=0   （两条 fetch：/health + /rpc，203ms 内自然收尾）
node scripts/serial-cli.mjs host status       → exit=0   （130ms）
node scripts/serial-cli.mjs status（无宿主）   → exit=3
node scripts/serial-cli.mjs host open --wait 1（替身不写文件）→ exit=4
node scripts/serial-cli.mjs bogus-action      → exit=64
```

PowerShell 侧 `$LASTEXITCODE` 全部是干净的小整数 0/3/4/64，没有任何 `0xC0000409`（-1073740791）或负值。既有动作 `status`（现在要打两次 fetch）退出码正确，说明「设 `exitCode` 让事件循环自然收尾」的修法有效。

#### 5. `waitForNewHost` 的假 pid 漏洞 —— ✅ 已挡住

替身启动器写一份「pid=999999、url 打不通」的假接头文件（内容变了，新鲜度判定会认为「新」），实测：

```text
node scripts/serial-cli.mjs host open --wait 2
{"ok":false,"error":"host-launch-failed","reason":"timeout","tried":["...\\stub-fake-pid.mjs"]}
exit=4   elapsed_ms=2200   替身计数 1
```

既不把假文件当成功，也不提前返回——等满 `--wait` 后按 timeout 收场。实现上 `waitForNewHost`（`:357-369`）会先过 `resolveHost`，未判活就继续等；单测「旧接头文件即使还活着也不算本次启动」覆盖了「内容不同但没应答」与「内容相同（更旧）」两种情况；我的变异 m5（把 `resolve(...)` 换成 `return current`）让 2 条用例变红，证明这道锁是有人守的。

#### 6. S1 / S4 / S6 / S7 逐条抽查 —— ✅ 全部落地

```text
host remember --path <不存在>        → exit=64  stderr "--path does not exist"
host remember --path <存在的 .txt>   → exit=64  stderr "--path is not an executable this CLI can launch (.exe/.cmd/.bat/.mjs/.js)"
host remember --path <一个目录>      → exit=64  同上
以上三种：偏好文件都没有被写（Test-Path → False）
bogus-action（未知动作）              → exit=64  stdout 空、stderr usage（不再被宿主状态掩盖成 3）
host remember --ask always --yes      → exit=64  stderr "--ask always 和 --yes 是反的"
```

`tried` 前缀语义清楚（见第 2 条的 JSON），非 Windows 也有 `platform:` 条目。`launchCommand` 现在是 `node "C:\...\scripts\serial-cli.mjs" host open --app desktop`（`fileURLToPath` 算出来的绝对路径），我把 cwd 换成 `C:\` 原样执行过：

```text
cmd /c "node \"C:\...\cli-host-launcher\scripts\serial-cli.mjs\" host open --app desktop"
{"ok":true,"already":true,"host":{"running":true,"url":"http://127.0.0.1:60068","pid":14068}}   exit=0  替身计数 0
```

#### 7. S8 与文档载体 —— ✅ 全部落地

```text
# 不带 --yes：只记路径，仍然会问
node scripts/serial-cli.mjs host remember   （真实探测链）
{"ok":true,"remember":{"app":"desktop","appPath":"E:\\...\\DeepSeek Harness.exe","askBeforeLaunch":true}}
stderr: 只记住了路径：以后宿主没在运行时仍然会先问。要让以后直接静默启动，加 --yes（owner 明确说过「以后不用问」时才许带）。
落盘偏好：{ app, appPath, askBeforeLaunch:true, rememberedAt }      ← 无 token / 无 url
```

退出码 3 的 `prompt` 实测带着规矩（字段顺序与冻结契约一致）：

```json
{"ok":false,"error":"host-not-running","action":"status",
 "prompt":"Agent 想用串口插件（status），但桌面端宿主没在运行。请先把这件事告诉 owner 并等他同意，同意后才执行 node \"C:\\...\\scripts\\serial-cli.mjs\" host open --app desktop；不要自己决定启动。",
 "canLaunch":["desktop"],
 "launchCommand":"node \"C:\\...\\scripts\\serial-cli.mjs\" host open --app desktop"}
```

- `README.md`（tracked）新增小节里有同一节硬规矩，并且写明 `--yes` 语义、候选位置、判活方式、退 64 的含义 —— 载体问题按上一轮结论办了。
- `AGENTS.md` 仍被 `.gitignore:23` 排除（`git check-ignore -v AGENTS.md` → `.gitignore:23:/AGENTS.md`），开头自述「本文件是本机补充……真正的护栏写在产物上」（工作区指令里读到的就是这版）。这符合上一轮结论：不入库可以，但不能是唯一载体。

#### 8. 测试有效性（含我自己的 10 组变异） —— ✅ 强

我对返工后的代码独立做了 10 组变异（每组跑完 `Copy-Item` 还原并用 sha256 比对，10/10 `restore-ok=True`）：

| 我的变异 | 内容 | 结果 |
|---|---|---|
| m1 | `EPERM` 分支改回「一律当死」 | ✅ 2 红（`processAlive` 单测、`resolveHost` 单测） |
| m2 | 候选列表只留 `os.tmpdir()` | ✅ 2 红（候选路径单测、子进程「文件在重定向 TEMP 之外」） |
| m3 | 去掉 `--yes` 判断（默认就静默） | ✅ 2 红（remember 两个用例） |
| m4 | 去掉未知动作白名单 | ✅ 1 红（未知动作 64 用例） |
| m5 | `waitForNewHost` 把未判活文件当成功 | ✅ 2 红（单测「旧文件即使活着也不算」、e2e「open 用替身启动器成功」） |
| m6 | 新鲜度不吃 mtime | ✅ 1 红（新鲜度单测） |
| m7 | `findAppPath` 回到「显式路径就短接」 | ✅ 1 红（逐级回退单测） |
| m8 | `remember` 不再校验 `--path` 存在 | ✅ 1 红（`--path` 不存在 64 用例） |
| m9 | `runCaptured` 改回管道 | ✅ 1 红（`runCaptured` 单测） |
| m10 | `resolveHost` 不认 `/health` | ✅ 4 红（含「pid 死但 /health 应答仍算在跑」） |

上一轮漏测的两处（探测链、`runCaptured`）现在都有会变红的用例，这是本轮质量提升最实在的部分。

**「只锁实现文案」的判断**：比上一轮好。`prompt`/`launchCommand` 已改成结构断言（非空、含动作名、含绝对路径、含「owner」与「不要自己决定启动」），改标点不会红；`stderr` 只断 `/先问/`、`/静默启动/`、`/已按记住的选择启动桌面端/` 这类短语。仍属轻度的：`/不要自己决定启动/`、`/先问/` 锁的是这一轮刻意要保证的规矩文案，我接受——规矩本身就是交付物的一部分。

**仍未覆盖的分支**（不影响结论，建议后续补）：`--path` 存在但不是可启动类型（我手工验了 64，无用例）、`--ask always` 与 `--yes` 冲突（我手工验了 64，无用例）、`--wait 0`、`/health` 超时回退（我用手工 turtle 服务验了，无用例）、`DSH_SERIAL_CLI_URL` 显式覆盖分支（既有，未测）。

#### 9. 全量回归 —— ✅ 与基线一致

```text
npm test → ℹ tests 719 / pass 715 / fail 4
✖ architecture: the documented L0 list matches the real core
✖ client.js embeds an exact copy of host/esp-log.js
✖ locale metadata is complete in English and Chinese and points at the detail document
✖ docs/DETAIL.md exists and states the read-only port-discovery scope and privacy boundary

基线 f12631f（上一轮我在同一 worktree 用 HEAD blob 实测）→ 687 / 683 / 4，失败名与上面逐字相同
→ 719 − 687 = 32，正是本卡新增用例；失败项数量 4、名称逐字一致，没有新增失败

node scripts/build-client.mjs → client.js generated regions already up to date  exit=0
client.js sha256 前后都是 6B81CD82814397566CF42D00039B2CA6099283E1046FA4F39217601B235502E5 → 无 diff
```

#### 10. 范围检查 —— ✅ 无越界

```text
git status --short →  M README.md      M scripts/serial-cli.mjs      ?? test/serial-cli-launcher.test.mjs
git diff -U0 scripts/serial-cli.mjs 的删除行（-17）只有：
  旧注释、const DISCOVERY_FILE、readEndpoint()、parseArgs 的 return 形状、旧 usage 行、
  main() 里的两行端点获取、process.exit 版本的启动器、旧 export
→ 既有动作（open/close/read/write/ssh-*/tail/flash）的 dispatch 段一行没改
```

`host/`（含 `host/serial-cli-bridge.js`、`/health` 实现）、`client-src/`、`client.js`、`index.js`、locale、`package.json`、bridge 协议、RPC/WS、面板、acp/desktop 配置全部未触碰。没有看到超范围重构：新增的都是可测化所需的参数注入（`query`/`exists`/`readdir`/`resolve`/`health`/`kill`/`read`），这是上一轮我自己要求的，不算过度封装。

#### 11. 剩余风险与「根治项该不该单独立项」

- **该立项，而且不止是「补丁不优雅」的问题。** 见「仍未闭环项 F1/F2」：F2 的根治（宿主把接头文件写到稳定目录）必须改 `host/serial-cli-bridge.js`，确实超出本卡边界（本卡明确不许动 bridge 协议）；我建议单独立一张小卡，覆盖两件事：(a) 宿主写 `%LOCALAPPDATA%\dsh-serial-log\discovery.json` 之类的稳定位置；(b) `host open` 启动宿主时**不要把被重定向的 `TEMP`/`TMP` 传给桌面端**（`spawnHost` 现在继承 CLI 的环境，`scripts/serial-cli.mjs:332-345`），否则「由工人启动的宿主」会把接头文件写进会话私有 temp，别的会话永远找不到——这是当前 5 候选方案在多会话场景下最容易踩的洞。
- 多用户/重定向场景的其它漏洞：`%SystemRoot%\Temp` 是共享路径，理论上会捡到别的安装/别的用户写的文件（需要管理员把 TMP 指到那里才可能，概率极低）；`LOCALAPPDATA` 被重定位时第 3、4 条候选不再去重，只是多扫一次 `stat`，无害。

### 仍未闭环项（不阻断，下一轮或后续卡必修）

| # | 内容 | 证据 | 为什么不当阻断 | 修法 |
|---|---|---|---|---|
| F1 | `readDiscovery()` 取第一个**能解析**的候选文件，`liveHost()` 不会在该文件「判死」时继续试后面的候选 | 我构造：候选 #1（`os.tmpdir`）放一份 pid=999999 的死文件，候选 #2（`%LOCALAPPDATA%\Temp`）放真 bridge 的活文件 → `host status` 报 `running:false`，`host open` 启动替身（计数 1）。`scripts/serial-cli.mjs:136-142` + `:183-190` | 需要「某个候选位置残留旧文件 + 另一候选位置有活宿主」的前置状态；正常机器上 3/4 条候选同路径已被去重，沙箱会话目录平时是空的 | 把判活挪进候选循环：`for (const file of candidates) { const f = readDiscoveryFile(file); if (f && await resolveHost(f)) return ... }`，约 3 行 |
| F2 | 「由工人启动的宿主」把接头文件写进会话私有 temp，别的会话看不见 | 代码路径：`spawnHost` 用默认 env（继承 CLI 的 `TEMP`/`TMP`）→ 桌面端自己的 `os.tmpdir()` 就是被重定向的会话目录；`host/serial-cli-bridge.js:8` 用的就是 `os.tmpdir()` | 根治要改 bridge（本卡禁用范围）；本卡只能兜到「多候选」这一层 | 立后续卡：宿主写稳定目录；本卡内可顺手缓解：`spawnHost` 时把 `TEMP`/`TMP` 指向 `%LOCALAPPDATA%\Temp` |

### 剩余风险

- **R1（信任模型）**：`/health` 免 token（基线既有），而 `resolveHost` 接受「pid 与文件不一致」的应答（`:177-181` 的设计取舍）。若某个候选文件指向的端口在宿主退出后**被本机另一个进程占用**并回 `{"ok":true}`，CLI 会把它当宿主，随后把旧文件里的 token 送进 `/rpc`。同用户进程本来就能读那份文件，所以只有「跨用户 + 端口复用 + 恶意监听」才构成真实泄露；概率低。若要收紧：`health.pid === file.pid` 才算命中，或改成发一次带 token 的轻量 RPC 复核（`resolveHost` 已经是唯一入口，改动集中）。
- **R2**：契约无「判活成功、动作发出之间宿主恰好退出」的码，此窗口仍是退出码 1（上一轮也记录过）。健康检查把窗口压小了，但没有消除。
- **R3**：真实桌面端 exe 的 `spawnHost` 分支仍未真跑（卡的硬边界）；`--wait` 默认 60 秒够不够冷启动、会不会被安装器二次 fork，仍是未知。
- **R4**：`/health` 打不通且 pid 被无关进程复用时，会判「在跑」→ 动作以退出码 1 失败（而不是 3）。这是「宁可假活」取舍的代价：换来的是「绝不因误判而弹第二个桌面端」。开发在自测记录 §8.8 里把与我上一轮报告 §五.2 的取舍差异写明了（我上一轮建议「连不上时不要当作在跑」）——我复核后**接受开发的选择**，因为误判「死」的代价（第二个窗口）比误判「活」的代价（一次退出码 1）重。

### 临时改动与还原

```text
# 交付文件（评审期间只读，未改动）
scripts/serial-cli.mjs                sha256 6781A66328ACC354E744B6CB907B47B33C0C11B0CF5CE08793C50B570FA1A4E3
                                      git hash-object 929b776e5424d59e4be94ceeb00e266aec0484d2
README.md                             sha256 A6B4D158DA6753B5F35978C83B86709975780D31B0773B82DB7AFA01E97BD439
                                      git hash-object 63f59cb008b6998c691cc809be12ad05b756d8f0
test/serial-cli-launcher.test.mjs     sha256 2B6A9F4B9CA1E346469F6D6EE2FB57188898AEC9F275719D11A393FE132BB800
                                      git hash-object e960e1ee2da5a4cb118a97ba973b960cd36e23d7
AGENTS.md（本机、被忽略）             sha256 9CFA1912861A787E3167B65853D3729753FBE0EF1FEA682157ED67AF5A8401B4
```

变异 10 次全部用备份还原并逐一比对 sha256（`restore-ok=True` × 10），最终值与上面一致；`git status` 还原后仍是评审开始时的三项（`M README.md`、`M scripts/serial-cli.mjs`、`?? test/serial-cli-launcher.test.mjs`），我自己的临时目录 `.review2/` 已删除。

---

## 第三轮定点确认

- 范围：只核开发自述的四件事（F1 逐候选判活、TEMP/TMP 还原、跨候选写入、没有带回退），不扩面
- 方式：自己重建场景（用真 bridge 当活宿主，绝不读写真宿主的接头文件与 token，启动一律走替身）+ 3 组针对新增用例的变异 + 全量回归
- 边界：全程没有启动、杀掉、重启真实桌面端 14068；对它的交互只有只读 `GET /health`、`POST /rpc {"action":"status"}` 与 `host status/open` 的判活分支

### 结论：四项全部闭环

`readDiscovery` → `readDiscoveries` + `findLiveHost` 把判活挪进了候选循环（`scripts/serial-cli.mjs:136-143`、`:191-197`），启动前快照与 `waitForNewHost` 也跨候选了（`:376-397`、`:400`），`launcherEnv()` 把 `TEMP`/`TMP` 还原成 `%LOCALAPPDATA%\Temp` 再交给被启动的宿主（`:351-356`、`:363`）。四件事我都独立复现过，没发现新缺陷；只有两条「轻微观察」写在最后。

### 1. F1 真闭环 —— ✅

**自建场景**（候选 #1 = 会话 temp 里的死文件，pid 999999、url 打不通；候选 #2 = `%LOCALAPPDATA%\Temp` 里的活宿主，真 bridge 端点）：

```text
[1 F1] host status -> {"code":0,"stdout":{"ok":true,"host":{"running":true,"url":"http://127.0.0.1:56994","pid":53756}}}
[1 F1] host open   -> {"code":0,"stdout":{"ok":true,"already":true,"host":{"running":true,...,"pid":53756}}}   替身计数 0
```

**反向错误也没修出来**（所有候选都是死文件时）：

```text
[2 全死] host status -> {"code":0,"stdout":{"ok":true,"host":{"running":false}}}
[2 全死] status      -> {"code":3,"stdout":{"ok":false,"error":"host-not-running","action":"status",...}}
[2 全死] 替身计数 = 0      ← 没有因为「读到过一份文件」就自动启动
```

**真实环境复测**（往我自己会话的 temp 里放一份死文件，候选 #2 上是真宿主的活文件，替身兜底）：

```text
session TEMP = C:\Users\Administrator\AppData\Local\Temp\dsh-geiBzv
host status -> {"ok":true,"host":{"running":true,"url":"http://127.0.0.1:54187","pid":14068}}  exit=0
host open   -> {"ok":true,"already":true,"host":{"running":true,...,"pid":14068}}              exit=0
删掉死文件后 host status -> 仍然 running:true（确认结论不是靠那份死文件凑出来的）
```

上一轮我在这里拿到的是 `running:false` + `host open` 启动了替身；同一场景现在给出正确结论，替身 0 次。

### 2. TEMP/TMP 还原 —— ✅

替身启动器把自己收到的完整环境 dump 出来，与 CLI 自己的环境逐键比对：

```text
[A 无 TMPDIR] 替身 os.tmpdir() = "...\\round3env-Ckalz6\\localappdata\\Temp"     ← 稳定目录
[A 无 TMPDIR] 替身 TEMP/TMP   = ["...\\localappdata\\Temp", "...\\localappdata\\Temp"]
[A 无 TMPDIR] CLI  TEMP/TMP   = "...\\session-temp"（会话私有）
[A 无 TMPDIR] 与 CLI 环境差异 = 只有 TEMP、TMP 两项
```

- 除 `TEMP`/`TMP` 外环境完全照旧（`PATH`、`LOCALAPPDATA`、`USERPROFILE`、`APPDATA`、`DSH_*` 等逐键比对无差异；剩余差异项只有我自己为这次运行注入的 `STUB_*`）。
- **边界**：Windows 上 Node 的 `os.tmpdir()` 走 `GetTempPathW`（看 `TMP`、`TEMP`、`USERPROFILE`，**不看 `TMPDIR`**）。我特意把 `TMPDIR` 设成会话目录再跑一次，替身的 `os.tmpdir()` 仍然是稳定目录 `...\localappdata\Temp`，说明这个还原在 Windows 上是完整的，没有「改了 TEMP 但 TMPDIR 又把宿主拽回会话目录」的漏洞。
- 非 Windows 分支（`launcherEnv()` 用 `os.tmpdir()`）等于「还原成当前值」，实际不改变任何东西；本卡是 Windows 范围，这条只作为未覆盖项记录（与上一轮的非 Windows 未验收项同源）。

### 3. 跨候选写入 —— ✅

候选 #1 里放死文件，替身（模拟被启动的宿主）把新接头文件写进**自己的**稳定 TEMP，也就是候选 #2：

```text
[3 跨候选] host open -> {"code":0,"stdout":{"ok":true,"launched":true,"host":{"running":true,"url":"...","pid":53756}}}
[3 跨候选] 替身计数 +1
```

`launched:true`、`pid` 取 `/health` 的真值；即「启动前命中的那份（候选 #1 的死文件）之外的候选位置写出新文件」也能被 `waitForNewHost` 等到。实现上 `before = readDiscoveries()`（数组）、`isNewDiscovery(current, before)` 要求与**每一份**快照都不同、轮询时遍历所有候选（`:376-397`），与行为一致。

### 4. 没有带回退 —— ✅

```text
npm test（当前工作树）→ ℹ tests 723 / pass 719 / fail 4
✖ architecture: the documented L0 list matches the real core
✖ client.js embeds an exact copy of host/esp-log.js
✖ locale metadata is complete in English and Chinese and points at the detail document
✖ docs/DETAIL.md exists and states the read-only port-discovery scope and privacy boundary

基线 f12631f（第二轮我在同一 worktree 实测）→ 687 / 683 / 4，失败名与上面逐字相同
→ 723 − 687 = 36，正好是本卡用例；失败项数量 4、名称逐字一致，没有新增失败

node scripts/build-client.mjs → client.js generated regions already up to date  exit=0
client.js sha256 前后都是 6B81CD82814397566CF42D00039B2CA6099283E1046FA4F39217601B235502E5 → 无 diff

退出码底线（干净整数，无 0xC0000409）：
  status（无宿主） → 3      host open --wait 1（替身不写文件） → 4
  bogus-action     → 64     host status（真宿主） → 0
  真实宿主：host status → {"ok":true,"host":{"running":true,"url":"http://127.0.0.1:54187","pid":14068}}
            status      → {"ok":true,"action":"status","sessions":[]}   exit=0
```

**新增 4 条用例的抓缺陷能力（3 组变异，每次还原后 sha256 比对，restore-ok=True × 3）**：

| 变异 | 内容 | 结果 |
|---|---|---|
| f1 | `findLiveHost` 回到「只判第一个能解析的候选」 | ✅ 1 红：`host: 死文件在前、活宿主在后时仍然算在跑，open 也不启动（评审 F1）` |
| temp | `launcherEnv()` 不再覆盖 TEMP/TMP | ✅ 2 红：`unit: 启动宿主用的环境把 TEMP/TMP 还原成稳定目录` + `host: 启动宿主时传给它的 TEMP/TMP 是稳定目录…` |
| cross | `waitForNewHost` 只看第一份候选 | ✅ 2 红：`host: 启动后宿主把接头文件写在别的候选位置也算成功` + `unit: 旧接头文件即使还活着也不算「本次启动」` |

三组变异都被**目标用例本身**抓住，不是靠别的用例连带变红；新增用例不是装饰。

### 发现的新问题

没有阻断级、也没有建议级的新缺陷。两条轻微观察：

1. 多候选时 `findLiveHost` 是**顺序**打 `/health`，若前面的候选文件指向一个黑洞地址（本机不可达且不 RST），每次判活会多等一个 `HEALTH_TIMEOUT_MS`（1.5 秒），最坏约 1.5 秒 × 候选数。本地回环一般是立即 `ECONNREFUSED`（我实测 106ms），只有异常网络配置才会踩到；不影响正确性，属可接受的延迟上限。
2. 非 Windows 分支的 `launcherEnv()` 实际是恒等变换（见第 2 条边界），如果将来要在 POSIX 上用这套「还原 TEMP」的办法，需要另想（例如显式设 `TMPDIR`/`TMP`/`TEMP` 三者）。本卡范围外。

另据实记录一处过程：核第 1 项时我**有一次**是在真实环境下直接跑 `host open`（没加替身），当时预期走的是「已在运行」分支；结果确实返回 `already:true`，没有启动任何东西。正式证据以带替身的那次为准，这里说明以免看起来像是隐瞒。

### 临时改动与还原

```text
# 交付文件（评审期间只读；变异只改 scripts/serial-cli.mjs，每次都还原并校验）
scripts/serial-cli.mjs           sha256 3B21B34972FD4B1E2153F6D1B3DB801970CEBE34B85A7AD616F9F173373FB610
README.md                        sha256 BE0A99DFDB56068A83509EC150DA3A2237609C910F7963C35FCEF0C7612E69E1
test/serial-cli-launcher.test.mjs sha256 D005CE8CEEF95964F5979F7567EE689E4F92393E12E25564E90ED5DC5A0322E1
AGENTS.md（本机、被 .gitignore:23 忽略） sha256 9CFA1912861A787E3167B65853D3729753FBE0EF1FEA682157ED67AF5A8401B4

git hash-object：scripts/serial-cli.mjs = 74248df231e562651a8052c10fc5f9839ec65cc9
                README.md              = 25bfc7b71bc0c6d40489ba6a4604c9747316dd6a
                test/serial-cli-launcher.test.mjs = 09827379a719114246fb1ead36d4689725226fe5
```

3 组变异全部用备份还原并逐一比对 sha256（`restore-ok=True` × 3），最终值与上面一致；`git status` 仍是评审开始时的三项（`M README.md`、`M scripts/serial-cli.mjs`、`?? test/serial-cli-launcher.test.mjs`），我自己的临时目录 `.review3/` 已删除，会话 temp 里我放的那份死文件也已删除。
