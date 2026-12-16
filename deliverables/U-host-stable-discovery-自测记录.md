# U-host-stable-discovery · 自测记录（第六版：第三轮定点确认的 M1/M2 收紧后）

- 卡：根治「宿主把接头文件写到固定目录」，不再依赖系统临时目录
- 角色：全栈开发工程师 寇豆码
- 评审报告：`U-host-stable-discovery-评审报告.md`（苟德拜；第一轮退回 B1 多实例 / B2 老 CLI + S1–S9，第二轮复核确认 B1/B2/S1/S3 闭环、退回 **B3 `/health` 超时当成死 ⇒ 反复发射** 一条阻断 + S11–S16，**第三轮定点确认四项闭环**，只留 M1「200 非 JSON 应判 dead」与 M2「注释/自述写准」两条取证收紧）
- 环境：Windows 11 x64 · Node v24.15.0 · worktree `C:/Users/Administrator/orca/workspaces/dsh-io-workbench/host-stable-discovery` · 分支 `host-stable-discovery` · 基线 `01a056a`
- 复核沙箱：`workspace-write`；本会话 `os.tmpdir()` = 会话私有 temp；上一版的真机证据在 `danger-full-access` 下单独跑过（§3），本版的三态 / 六种响应类型实测**全部在沙箱内**用真子进程 + scratch 路径完成（§3A、§1.8）
- 硬边界：全程没有杀、关、重启、启动过真实桌面端。**真实宿主 14068 在上一轮开始前已自行退出**（`process.kill(14068,0)` → `ESRCH`），所以「真实桌面端」这一侧的等价证据由替身承担；所有「宿主」都是仓库里真实的 `createSerialCliBridge`（真子进程）或真实 HTTP 端点。
- 日期：2026-12-10

## 0. 结论

三条阻断（B1/B2/B3）都按评审拍板修掉了，S1–S9 的采纳情况见 §2。

- **B1 → 方案乙（每实例一份文件）**：固定目录从「一个 `cli.json`」改成 `cli-<pid>-<token 前 8 位>.json`，每个宿主实例各写各的，谁都不会因为「别人先到」而沉默；命令行扫描该目录逐个判活（复用既有「候选逐个判活」那一套，没有另造判活）。**理由见 §1.1**。
- **B2 → 过渡双写**：宿主同时写固定目录与老的 `%TEMP%\dsh-serial-log-cli.json`，两处内容逐字一致；退出两处都清。真机用 `01a056a` 的老 CLI 实测：面对新宿主 **`running:true`、退出码 0**（返工前是 `running:false` + 退 3）。
- **B3 → 三态判活**：`probeHostHealth` 回 `alive` / `dead` / `unknown`；`unknown`（超时）才回退「进程还活着吗」，`dead`（连接被拒等）仍然判死。实测：慢端点（含「永不回包」）在 `host status` 里全部报 `running:true`，连跑三次 `host open` **启动计数 0**（返工前是 1→2→3）；真死（连接被拒）仍是 `running:false` + `host open` 启动 1 次。**三类错误的归类与理由见 §1.7，实测数字见 §3A**。
- **M1 →「端口答了但不是我们的 `/health`」判 `dead`**（第三轮收紧）：原先 `response.json()` 抛错落进同一个 catch 被当成「认不出的错误」→ `unknown`，于是「端口回 200 非 JSON + pid 被复用」会把命令行永久钉在 `running:true`。现在 `fetch` 与 `json()` 拆成两个 try，拿到响应后的非 2xx / 解析失败 / 形状不对一律 `dead`；读 body 超时仍 `unknown`（超时分支没动）。**六种响应类型归类表与死角复现见 §1.8**。
- **M2 → 自述改准**：`ECONNRESET` 改成实话（undici 里对端砍连接抛的是 `UND_ERR_SOCKET`，不在 dead 名单 → `unknown`）；`ERR_INVALID_URL` 只对应 `http://%` 这类真非法 URL，空 host `http://` 是 `TimeoutError` → `unknown`。行为没改，只改注释/README/本记录。
- **S1 / S3 未回退**：残留 + pid 复用仍判死（用例改用真·`ECONNREFUSED` 端口验证，不再依赖 fetch 的「bad port」）；原子写复用 `host/ssh-storage.js` 的 `writeFileAtomically()`，坏文件不删。

数字：本卡用例 **49/49 全绿**（36 条既有 + 13 条本卡相关），本轮重跑的变异 **10/10 全红**，`npm test` **743 / 739 通过 / 4 个既有失败**（基线 `01a056a` 730 / 726 / 同样那 4 个），`node scripts/build-client.mjs` 无 diff。


## 1. 返工内容

### 1.1 B1 · 多实例必须都能发布 —— 选方案乙（每实例一份文件）

**做法**：固定目录 `%LOCALAPPDATA%\dsh-serial-log\` 里，每个实例写自己的 `cli-<pid>-<token 前 8 位>.json`；退出只删自己那份（token + pid 双重比对）。命令行把该目录下的**全部**实例文件展开进候选列表，按「先发布的优先」（mtime 升序，同刻按文件名）逐个判活，第一个活着的胜出。

**为什么选乙而不是甲（补写定时器）**：

1. 甲解决不了「同一进程里两个插件实例」——那种情况 **pid 完全相同**，被占用的判断会把第二个实例永远挡在门外，定时器补写的条件（「文件不在 / pid 不活」）永远不成立。评审 B1 里点名了这个触发方式，乙天然没有这个问题（文件名带 token 前缀，同 pid 也不同文件）。
2. 乙没有常驻定时器：不增加宿主生命周期里的后台任务，也不会在「别人刚写好、我恰好读到」的窗口里做覆盖判断。判活口径只有一套（`/health` 回 pid），和命令行完全一致。
3. 乙把「一个文件 = 一个实例」变成结构事实，`host open` 的「只认本次启动写出的新文件」判据也更直接（新实例 = 新路径）。

**代价（已写进 README）**：目录里的文件数 = 实例数，崩溃残留会留下来（命令行判死、不影响正确性；宿主启动**不**去删别人的文件——评审要求「不许删别人的文件」，我按字面执行，不做兄弟文件 GC）。多实例时命令行固定连**最先启动**的那个；先到者窗口里的串口会话，Agent 用命令行看不到。

### 1.2 B2 · 老 CLI 必须兼容 —— 过渡双写

**做法**：`publishDiscovery()` 写两处——固定目录里自己那份 + `%TEMP%\dsh-serial-log-cli.json`（老 CLI 只认它），payload 是同一个对象，`JSON.stringify(payload, null, 2)` 只算一次，所以两处**逐字相同**。退出时两处都做「token + pid」双重比对的清理。

- 老位置是**单文件**，多个实例时由最先发布的那份占用（后到者看到活文件不覆盖）；先到者退出后老位置被清掉，此时老 CLI 看不到还活着的第二个实例——**这是老 CLI 的能力上限（它没有目录扫描）**，不是回归；新 CLI 正常。README 写了这条限制与撤除条件（全仓检出都换成新 CLI 之后删掉双写）。
- 显式指定 `discoveryFile`、或设了 `DSH_SERIAL_CLI_DISCOVERY_FILE` 时**只写那一份**：测试与高级用户要的是「别去别处找」，也就不该往系统临时目录里写（顺带把测试隔离做干净，见 §2 S6）。

### 1.3 S1 · 残留文件 + pid 复用

- 命令行 `resolveHost` 从「`/health` 优先，连不上退回 pid 存活」改成 **`/health` 必须应答**；应答里给了 pid 就以它为准（文件 pid 过期但端点活着，仍然算活）。
- 结果：残留文件里的 pid 被无关进程复用时，命令行不再永久报「在跑」，`host open` 能正常走到启动分支。
- 代价（README 已写）：宿主事件循环被阻塞超过 1.5 秒时，命令行会误判一次「没开」（退 3，多问 owner 一次）。这是评审 S1 与调度方拍板的方向：宁可多问一次，也不要「永久瞎掉」。
- 宿主侧的占用判据**没有降级**：仍是「pid 活 **且** `/health` 认这个 pid」，并且健康探测超时从 1000ms 对齐到 1500ms（S9）。

### 1.4 S3 · 原子写复用 ssh-storage（不写第二份）

从 `host/ssh-storage.js` 的 `JsonFileDocumentStore.write` 里抽出 `export async function writeFileAtomically({path, text, directoryMode, fileMode, fs, tmpIdFactory})`：`mkdir`（可选 mode）→ 写 `<path>.<id>.tmp`（0600）→ `rename` 原子替换 → `chmod`。类里的 `write()` 改成调用它（行为逐字不变：一次 write、一次 rename、最后一次 chmod 0o600，`ssh-key-store` 的既有断言仍绿），接头文件也用它。

`removeOwnDiscovery()` 的清理规则同时收紧：**内容读不出来就不动**（半截文件可能是别人正在原子替换中的临时产物，删它会让那个宿主立刻变透明——评审 S3 实测过这个误删）。

### 1.5 其余采纳

| 建议 | 处理 |
|---|---|
| S2 多实例只在同进程测 | 补了**跨进程**用例：起两个真替身宿主子进程，先到者自己退出后命令行必须找到第二个 |
| S5 README 的 ACL 说法不准 | 改成实话：当前用户可读写、SYSTEM/Administrators 完全控制、由 IDE 派生的工人组**只读**（工人 CLI 必须读得到） |
| S6 测试默认位置落到 owner 共用位置 | `redirectStableLocation()` 同时重定向 `LOCALAPPDATA`/`XDG_RUNTIME_DIR`/`TEMP`/`TMP`，`workspace()` 预建 `tmp`；显式指定路径的用例（`bootBridge`）天然隔离 |
| S7 `CLI_DISCOVERY_FILE` 死导出 | 删除，换成 `resolveLegacyDiscoveryFile({env})`（活的双写目标，且跟随 `TEMP` 变化，测试可重定向） |
| S8 发布失败全静默 | `publishTo` 失败 `console.warn` 一次（带路径与 `error.code`，**不带 token**） |
| S9 `/health` 超时 1000ms 把「活但忙」判死 | 对齐到 1500ms（与命令行同一口径），README 写明这个方向的取舍 |
| 用例锁实现：`readdirSync === ['cli.json']` | 改成断言「目录里只有本实例那一份」，不再依赖单文件假设 |

### 1.6 S4（POSIX 目录）· 不采纳改路径，只改注释

评审指出注释说「沿用 ssh-storage 那套」与事实不符（ssh-storage 是 `$DSH_HOME/storages/...`），以及 POSIX 上 `cli.json` 与 `launcher.json` 分居两处。**不改路径**：`%LOCALAPPDATA%\dsh-serial-log`（Windows）/`$XDG_RUNTIME_DIR`→`~/.local/state`（POSIX）是上一轮冻结的契约，本卡不改契约；POSIX 分支在本机也无法实机验证。**改注释**：把「沿用 ssh-storage 那套」改成「先找标准目录、找不到再退化这一类做法，与 ssh-storage 的落点本来就不同，别混」，并在 §9 记为已知分歧。

### 1.7 B3 · `/health` 三态判活（本版返工的核心）

`probeHostHealth(url)`（宿主侧唯一实现，命令行 import 复用）回 `{ state, pid? }`：

| 探测结果 | 归类 | 命令行怎么用 | 宿主判「被占用」怎么用 |
|---|---|---|---|
| `{ok:true, pid}` 且是整数 | `alive` | 活着；pid 以它为准 | 只有 pid 也相等才算「别人的活文件」，不覆盖 |
| 端口答了但答的不是我们的 `/health`：非 2xx、body 不是 JSON（`text/html` / `text/plain` / 空）、形状不对（没有 `ok:true` / 没有整数 pid）、302 无 `Location` | `dead` | 判死 | 不占用，覆盖 |
| 确实没人：连接被拒（`ECONNREFUSED`）、主机/网络不可达、名字解析不到、URL 本身非法（`http://%` 这类 `ERR_INVALID_URL`）、fetch 的「bad port」 | `dead` | 判死 | 不占用，覆盖 |
| `TimeoutError` / `AbortError`（问了没回，含 body 读到一半超时） | `unknown` | 回退「进程还活着吗」：活着按在跑 | 不视作占用（写的是自己那份，拒写等于自己隐身） |
| 认不出来的其它错误（例：对端接了就砍连接的 `UND_ERR_SOCKET`、空 host `http://` 的 `TimeoutError`、`file:` 这类非 http 协议） | `unknown` | 同上（保守） | 同上 |

**归类理由**：

1. **超时 ≠ 死。** 超时只说明「没拿到答案」，而 `/health` 是纯 JSON，宿主事件循环被卡（CPU 打满、GC、慢盘、休眠唤醒）就会超过 1.5 秒。把「没拿到答案」当成「没开」，代价不是多问一次，而是**每调用一次就再开一个桌面端**（评审实测 1→2→3；`askBeforeLaunch:false` 的静默路径不问人，更糟）。
2. **连接被拒 = 死。** `ECONNREFUSED`/`EHOSTUNREACH`/`ENOTFOUND`/`ERR_INVALID_URL`/`bad port` 都是「问到了，明确没有端点」。S1 修的「残留文件 + pid 被无关进程复用」走的正是这一类：判死才能让 `host open` 正常启动。
3. **端口答了但不是我们的 `/health` = 死（第三轮 M1 收紧）。** 这是「有证据」的一类：那个端口上有别的东西（别的服务、旧端口复用），不是我们的宿主。原先 `response.json()` 抛错落进同一个 catch 被当成「认不出的错误」→ `unknown`，于是「端口回 200 非 JSON + pid 被复用」构成永久死锁（`running:true` 且永不启动）；M1 把 `json()` 单独 try，解析失败判 `dead`（读 body 期间超时仍归 `unknown`）。
4. **认不出来的错误归 `unknown`（我的判断）。** 评审计的规则是「其余 → dead」，我把「认不出来的」从「其余」里单拎出来放 `unknown`：未知错误既不能证明活着也不能证明死了，而归 `dead` 会让任何一次意外（比如 fetch 被环境拦截、未来 Node 换了错误码）重新打开 B3 的发射循环；归 `unknown` 的最坏代价只是「pid 被复用 + 那个 url 恰好以未知方式失败」这一交叉情形下多报一次在跑（§9.5 记了这条残余风险）。两害相权，选不会多开窗口的那一侧。
5. **不回退「pid 存活」的全量兜底。** 只回退超时这一类；`dead` 一律不退回 pid——上一轮 S1 的修复原样保留。
6. **宿主侧的占用判据不对超时保守**：被写的是本实例自己那份文件（名字带自己的 pid + token），拒写等于让自己对命令行隐身，比「覆盖掉别人那份过渡期老位置副本」严重得多，所以超时不算占用。
7. **超时值没有动**：命令行的 `HEALTH_TIMEOUT_MS` 与宿主的 `DISCOVERY_HEALTH_TIMEOUT_MS` 都还是 1500ms（评审明确不许靠调大超时装作修好）。

### 1.8 M1 · 「端口答了但不是我们的 `/health`」判死（第三轮定点确认）

改动只有一个分支（`host/serial-cli-bridge.js` 的 `probeHostHealth`）：把 `fetch` 与 `response.json()` 拆成两个 try——`fetch` 失败仍走 `probeFailure`（超时→`unknown`），**拿到响应之后**的 `!ok`、JSON 解析失败、形状不对一律 `{state:'dead'}`；解析期间的中止/超时仍归 `unknown`（不把超时改判死）。

**六种响应类型实测**（`probeHostHealth`，`timeoutMs=1500`，v24.15.0）：

| 端点行为 | 归类 | 耗时 |
|---|---|---|
| 我们的 `/health`（200 + `{ok,pid}`） | `alive` | 28ms |
| 200 `text/html` | `dead` | 7ms |
| 200 `text/plain` | `dead` | 4ms |
| 200 空 body（`application/json`） | `dead` | 5ms |
| 302（无 `Location`，fetch 不跟） | `dead` | 4ms |
| 302（`Location` 指向自己，重定向打转） | `unknown` | 28ms |
| 接受连接但永不回包 | `unknown` | 1511ms |
| 延迟 3000ms 才回 | `unknown` | 1505ms |
| 对端接了就砍连接（undici `UND_ERR_SOCKET`） | `unknown` | 4ms |
| 空 host（`http://`） | `unknown` | 1507ms |
| 非法 URL（`http://%`） | `dead` | 1ms |
| 非 http 协议（`file:`） | `unknown` | 0ms |

**评审那个死角原样复现（修后）**：残留实例文件里 `pid` 是一个**无关的活进程**、`url` 指到一个「回 200 `text/html`」的本机端口：

```text
残留文件: cli-16972-deadlock.json  pid=16972（无关活进程）  url=http://127.0.0.1:50653
host status: 0 {"ok":true,"host":{"running":false}}                              (131ms)
host open:   4 {"ok":false,"error":"host-launch-failed","reason":"timeout",…}      启动器计数: 1
```

修之前同一构造是 `running:true`（1664ms）+ `already:true` + 启动 0 次（永远不启动）。现在一次调用就判死、`host open` 正常启动一次。

## 2. 评审问题逐条

| # | 结论 |
|---|---|
| B1 多实例 | ✅ 方案乙：每实例一份 `cli-<pid>-<token 前 8 位>.json`；命令行扫目录逐个判活。用例 ① ② + 真机 §3.4–§3.7 |
| B2 老 CLI | ✅ 过渡双写，两处逐字一致；真机用 `01a056a` 老 CLI 实测 `running:true`（§3.3）；README 补了「老 CLI 报没开时不要据此再启动」 |
| B3 超时被当死 | ✅ 三态判活：`unknown` 才回退 pid；实测慢端点（含永不回包）`running:true` + 连跑三次 `host open` 启动 0 次，真死仍启动 1 次（§1.7 / §3A） |
| M1「200 非 JSON」应判 dead | ✅ `json()` 单独 try，非 2xx / 解析失败 / 形状不对 → `dead`；读 body 超时仍 `unknown`。六种类型实测见 §1.8，死角复现 `running:false` + 启动 1 次 |
| M2 注释/自述写准 | ✅ 注释、README 三态表、本记录 §1.7 全部改成实话（`UND_ERR_SOCKET`→`unknown`、空 host→`TimeoutError`、`ERR_INVALID_URL` 只对应 `http://%` 这类）；行为未改 |
| S1 残留 + pid 复用 | ✅ 命令行 `dead` 一律判死、不退回 pid；用例改用真·`ECONNREFUSED` 端口验证（§3A 末两行） |
| S2 多实例无跨进程用例 | ✅ 新增跨进程用例（两个真子进程，先到者退出后仍能找到第二个） |
| S3 非原子写 + 误删别人的文件 | ✅ 抽出 `writeFileAtomically` 复用；坏文件不删 |
| S4 POSIX 目录/注释 | ⚠️ 只改注释（契约冻结，不改路径）；分歧写进 §9 |
| S5 README ACL 措辞 | ✅ 改成「工人组只读」的实话 |
| S6 测试默认位置 | ✅ 统一 redirect + 预建目录 |
| S7 `CLI_DISCOVERY_FILE` 死导出 | ✅ 删除，换成活的 `resolveLegacyDiscoveryFile()` |
| S8 发布失败静默 | ✅ `console.warn`（路径 + 错误码，无 token） |
| S9 健康超时方向相反 | ✅ 对齐 1500ms；处理方式按三态改（不再把超时当占用） |
| S11 token 前 8 位撞车（2⁻³²） | ⚠️ 本轮未改（不在「一并补」清单里，且会动已闭环的文件命名）；记为已知低概率风险（§9.9） |
| S12 README 没写「设了就只写它」 | ✅ README 候选表第 1 条改成「设了就**只认它、宿主也只写它**——不写其它位置，也就没有老 CLI 兼容」 |
| S13 崩溃残留不 GC | ⚠️ 按上一轮「不许删别人的文件」继续不删；记为已知（§9.3） |
| S14 原子写放在 ssh-storage | ⚠️ 本轮不搬（会动已闭环的 S3 结构）；记为后续建议（§9.10） |
| S15 discovery 抽独立模块 | ⚠️ 本轮不搬（体量与「不要顺手推翻已闭环的东西」冲突）；记为后续建议 |
| S16 `/health` 无超时用例 | ✅ 补了两条（慢 3 秒 + 永不回包），并各自有会红的变异（n18/n19/n21） |

## 3. 真机端到端证据（替身宿主 + 真 CLI + 01a056a 老 CLI）

做法：两个**真子进程**宿主（仓库里真实的 `createSerialCliBridge`，`service` 是最小假对象，默认位置、不设任何覆盖变量）；新 CLI 用本工作树；老 CLI 用 `git show 01a056a:scripts/serial-cli.mjs` + 同版本 bridge/operation-result 放在旁边（逐字 blob）。全部在 `danger-full-access` 下跑，跑完清理（固定目录剩 0 项、老位置不存在）。脚本跑完即删。

```text
== 1. 宿主 A 启动（默认位置，不设任何覆盖变量）==
A: pid=12808 url=http://127.0.0.1:59875
固定目录: cli-12808-5ff7dc11.json
老位置存在: True
两处内容一致: True                       ← 双写内容逐字相同

== 2. 新 CLI（无覆盖）==
{"ok":true,"host":{"running":true,"url":"http://127.0.0.1:59875","pid":12808}}   exit=0
== 3. 老 CLI（01a056a）面对新宿主 ==
{"ok":true,"host":{"running":true,"url":"http://127.0.0.1:59875","pid":12808}}   exit=0
   ← B2 修好：返工前这里 running:false + 退 3

== 4. 宿主 B 启动（第二个实例）==
B: pid=9900 url=http://127.0.0.1:59878
固定目录: cli-12808-5ff7dc11.json, cli-9900-1a954371.json      ← 两个实例各写各的
老位置属于 pid: 12808（A；B 不覆盖别人的活文件）

== 5. 两个都活着：新 CLI 连先发布的 A ==
{"ok":true,"host":{"running":true,"url":"http://127.0.0.1:59875","pid":12808}}   exit=0

== 6. A 正常退出（B 仍活着）==
A 的实例文件还在吗: False
老位置还在吗: False                        ← 只清自己那两处

== 7. A 退出后新 CLI 必须找到 B ==
{"ok":true,"host":{"running":true,"url":"http://127.0.0.1:59878","pid":9900}}    exit=0
{"ok":true,"action":"status","sessions":[]}                                      exit=0
   ← B1 修好：返工前这里 running:false + 退 3 + host open 再弹一个

== 8. 同一时刻老 CLI（老位置已被 A 清掉）==
{"ok":true,"host":{"running":false}}                                             exit=0
   ← 已知限制：老 CLI 没有目录扫描能力，见 §1.2

== 9. 硬杀 B（崩溃，不 dispose）==
B 的实例文件还在吗: True                   ← 崩溃残留
{"ok":true,"host":{"running":false}}                                             exit=0
   ← 残留被判死，不误报在跑

== 10. 残留文件 + pid 被无关活进程复用（pid=本 shell，活着；url 打不通）==
残留文件: …\dsh-serial-log\cli-60976-deadbeef.json
{"ok":true,"host":{"running":false}}                                             exit=0
{"ok":false,"error":"host-not-running","action":"status",…}                      exit=3
host open --wait 1 → {"ok":false,"error":"host-launch-failed","reason":"timeout",…}  exit=4
替身启动器被调用次数: 1                     ← 真的走了启动分支（返工前是 already:true、计数 0）

== 11. 收尾 ==
固定目录剩余: 0 项；老位置存在: False
```

（`%LOCALAPPDATA%\dsh-serial-log` 的 ACL 与上一轮同：`CodexSandboxUsers:(I)(OI)(CI)(RX)`、`SYSTEM`/`Administrators`/当前用户 `(F)`，README 已按这个措辞改。）

## 3A. B3 三态判活实测（真子进程 + 慢端点）

做法：每条场景起一个**真子进程**当宿主——真的 HTTP 端点，`/health` 延迟 N 毫秒才回（`inf` = 接受连接但永不回包），`/rpc` 立刻回；接头文件用仓库自己的 `instanceDiscoveryFile()` 写在 scratch 固定目录里、pid 是那个真子进程（**活着**）。然后跑真 CLI 子进程（`LOCALAPPDATA`/`TEMP`/`XDG_RUNTIME_DIR` 全指到 scratch）。对每个场景**连跑三次** `host open`（评审的发射循环就是在这里 1→2→3）。启动器替身只记一行、什么都不写，所以「启动成功」会是 `reason:"timeout"` 但计数 +1。

```text
delay  host status                                        running  ms    host open ×3           exit  launches
0      {"running":true,"url":"http://127.0.0.1:64619",…}   true     162   already/already/already  0     0
800    {"running":true,"url":"http://127.0.0.1:64624",…}   true     968   already/already/already  0     0
1400   {"running":true,"url":"http://127.0.0.1:64631",…}   true     1556  already/already/already  0     0
1600   {"running":true,"url":"http://127.0.0.1:64636",…}   true     1637  already/already/already  0     0
3000   {"running":true,"url":"http://127.0.0.1:64645",…}   true     1626  already/already/already  0     0
inf    {"running":true,"url":"http://127.0.0.1:64674",…}   true     1626  already/already/already  0     0
```

- **边界消失了**：返工前 1400ms 判活、1600ms 判死（评审实测）；现在从 0 到「永不回包」一律 `running:true`，`ms` 稳定在 ~1.6 秒（一次判活超时），说明走的是 `unknown` → pid 存活这条回退，而不是碰巧等到回包。
- **启动计数 0**：同一个活但忙的宿主上连跑三次 `host open` 全部 `already:true`、退出码 0、启动器 0 次（返工前是 1→2→3）。

真死场景（残留文件 + 一个**确实没人监听**的端口，fetch 得到 `ECONNREFUSED` → `dead`）：

```text
场景               host status                               running  ms    host open   exit  launches
refused+pid-alive  {"running":false}                          false    152   (启动)      4     1
refused+pid-dead   {"running":false}                          false    125   (启动)      4     1
```

- `refused+pid-alive` 就是 S1 那条「残留文件里的 pid 被无关活进程复用」：仍然 `running:false`、`host open` **照常启动一次**（计数 1，`reason:"timeout"` 是因为替身启动器不写文件）——S1 的修复没有被 B3 的改动带回来。
- 动作路径同样验证过：静默偏好（`askBeforeLaunch:false`）+ 慢宿主 → `status` 动作退 0 且启动计数不变（用例「慢 /health…静默自动启动都不再开窗口」）。

## 4. 交付要求逐条

| # | 要求 | 结果 | 证据 |
|---|---|---|---|
| ① | 两个实例同时发布、命令行能打到活着的那个 | ✅ | 用例「两个宿主实例同时发布…」（跨进程，断言目录里两份、CLI 报先到者）+「别人的活文件不覆盖也不删…」（同进程两实例，CLI 报 owner）；真机 §3.4/§3.5 |
| ② | 先到者退出后命令行仍能找到第二个 | ✅ | 同一跨进程用例（等 A 自己退出 → CLI 报 B 的 url/pid，RPC 退 0）；真机 §3.6/§3.7 |
| ③ | 双写两处且内容一致、退出两处都清 | ✅ | 用例「默认写两处…」（两处 JSON 深等 + 文件逐字相等 + 目录里无 `.tmp` 残留）+「正常退出把两处都清掉…」；真机 §3.1/§3.3/§3.6 |
| ④ | 残留文件 + pid 被复用时不误报在跑、`host open` 能正常启动 | ✅ | 用例「残留文件里的 pid 被无关活进程复用…」（用真·`ECONNREFUSED` 端口；`running:false`、动作退 3、`host open` `launched:true`、启动器计数 1）；§3A 末两行 |
| ⑤ | 清理不误删别人的文件 | ✅ | 用例「别人的活文件不覆盖也不删…」（B 退出后 A 的老位置与实例文件都在）+「读不出来的坏文件不删」；真机 §3.4/§3.11 |
| ⑥ | 慢 `/health`（不回包或 3 秒后才回）+ 宿主进程活着 → 报在跑、`host open` 不再启动 | ✅ | 两条新用例：「慢 /health（3 秒后才回…）…host open 与静默自动启动都不再开窗口」「/health 永不回包（unknown）→ 进程活着按在跑、进程不在按死文件」；实测 §3A（0→inf 全 `running:true`，连跑三次 `host open` 计数 0） |
| ⑦ | 真死（进程不在或连接被拒）→ 仍报没开且 `host open` 正常启动 | ✅ | 用例「残留文件…连接被拒…」+「/health 永不回包…pid 改 999999」；实测 §3A（`refused+pid-alive` / `refused+pid-dead` 都 `running:false`、启动 1 次） |
| ⑧ | 每条新用例自证变异必红 | ✅ | 本轮重跑 10 组全红：m1/m1b（200 非 JSON 归 unknown）各红 1、n21（超时归 dead）红 2、n18（unknown 当死）红 3、n19（unknown 一律当活）红 2、n20（`ECONNREFUSED` 归 unknown）红 1、n13（去掉 dead 分支）红 3、m8（不扫目录）红 3、n9/n10（双写/清理）红 5/4（§6） |
| ⑨ | README 写「老 CLI 报没开时不要据此再启动」 | ✅ | README「老 CLI + 多实例的上限（已知限制，别据此再启动）」段，含「这个『没开』不是事实」与撤除条件 |
| ⑩ | M1：200 非 JSON 归 `dead`，动作能正常启动一次 | ✅ | 用例「端口答了 200 但不是我们的 JSON（html/text/空/302）→ 判死，动作能正常启动」；六种类型实测表与死角复现见 §1.8 |
| ⑪ | M1：超时仍必须是 `unknown` | ✅ | 慢 `/health` / 永不回包两条既有用例保持绿；变异 n21（把超时改判 dead）→ 2 红 |
| ⑫ | M2：注释与自述改成实话 | ✅ | `probeHostHealth` 头注释、`DEAD_PROBE_CODES` 注释、`resolveHost` 注释、README 三态表、本记录 §1.7 全部改准 |


## 5. 上一轮验收标准复测

| # | 上一轮验收 | 结果 | 说明 |
|---|---|---|---|
| 1 | 宿主写到固定位置、目录仅当前用户 | ✅ | 固定**目录**+每实例文件；POSIX 0700/0600 断言；Windows ACL 证据见上 |
| 2 | 正常退出删掉固定位置文件 | ✅ | 两处都清（用例 + 真机 §3.6） |
| 3 | 死文件覆盖 / 活文件不覆盖也不删 | ✅ | 用例「老位置与固定目录里的死文件…都直接覆盖」「别人的活文件不覆盖也不删」 |
| 4 | 固定位置优先于临时目录 | ✅ | 用例「别人的活文件…」（CLI 报固定目录里的 owner）+ 既有「接头文件在重定向 TEMP 之外也能找到」 |
| 5 | 老宿主仍可用 | ✅ | 既有用例（固定目录为空 → 回落老位置）+ 真机 §3.8 的对照（老位置在时老/新 CLI 都认） |
| 6 | `DSH_SERIAL_CLI_DISCOVERY_FILE` 只认它 | ✅ | 用例「设了就只写/只读它，固定目录有活宿主也不捡」（宿主只写一份、CLI 报 `running:false`） |
| 7 | 退出清理后报 `host-not-running`（退 3） | ✅ | 用例 + 真机 §3.10 |
| 8 | 36 条既有用例不回退 | ✅ | 49/49（既有 36 条全绿；其中 3 条按三轮拍板更新语义：`resolveHost` 改三态、候选顺序改目录扫描、残留用例改真 `ECONNREFUSED` 端口，见 §7 备注） |
| 9 | `npm test` 与基线一致 | ✅ | 743/739/4 vs 基线 730/726/4，失败名逐字相同 |
| 10 | `build-client` 无 diff | ✅ | `client.js generated regions already up to date`，`git status` 无 `client.js` |
| 11 | 不杀/重启真实宿主 | ✅ | 真宿主 14068 上一轮开始前已自行退出（`ESRCH`）；全程没有启动过桌面端 |

## 6. 变异测试（本轮重跑 10 组，全部变红）

做法：`.mutate.mjs` 逐条打补丁（CRLF 归一化后替换）→ 跑 `test/serial-cli-launcher.test.mjs` → 还原并校验 sha256（`restored=true`）。本轮范围只要求 M1/M2，所以只重跑了与判活/归类相关的 10 组；上一版的 m9/n4/n11/n14/n15/n16/n17 没有重跑（代码那几处本轮未动）。

| 变异 | 内容 | 红 | 抓住它的用例 |
|---|---|---|---|
| **m1** | **200 非 JSON 归 `unknown`（M1 回退）** | ✅ 1 | 「端口答了 200 但不是我们的 JSON…」 |
| **m1b** | **body 解析失败一律归 `unknown`** | ✅ 1 | 同上 |
| **n21** | **超时归 `dead`（B3 的原始错误写法）** | ✅ 2 | 慢 `/health`、永不回包 |
| **n18** | **`unknown` 当成死（B3 回退）** | ✅ 3 | `resolveHost` 三态单测、慢 `/health`、永不回包 |
| **n19** | **`unknown` 一律当活（不查 pid）** | ✅ 2 | `resolveHost` 三态单测、永不回包 + pid 不在 |
| **n20** | **`ECONNREFUSED` 归 `unknown`（连接被拒不再判死）** | ✅ 1 | 残留 + pid 复用（连接被拒） |
| **n13** | **去掉 `dead` 分支（退回「pid 活着就算活」，S1 回退）** | ✅ 3 | 三态单测、残留 + pid 复用、200 非 JSON 死角 |
| m8 | 命令行不扫固定目录（回到只看临时目录） | ✅ 3 | 慢 `/health`、永不回包、跨进程多实例 |
| n9 | 不写老位置（双写回退） | ✅ 5 | 双写一致、退出两处清、死文件覆盖、别人活文件、跨进程多实例 |
| n10 | 退出不清老位置 | ✅ 4 | 退出两处清、死文件覆盖、别人活文件、跨进程多实例 |

说明：**原子写没有可观测的变异点**（换成 `writeFileSync` 行为上仍然「能写对」），所以它靠「复用 `ssh-storage` 的同一份实现 + 该实现的既有断言（一次 write / 一次 rename / chmod 0600）」保证，不假装有红用例。

## 7. 与基线对比 / 用例变化

```text
npm test（当前工作树）  → 743 条 / 739 通过 / 失败 4
✖ architecture: the documented L0 list matches the real core
✖ client.js embeds an exact copy of host/esp-log.js
✖ locale metadata is complete in English and Chinese and points at the detail document
✖ docs/DETAIL.md exists and states the read-only port-discovery scope and privacy boundary

npm test（基线 01a056a）→ 730 条 / 726 通过 / 失败 4（名称逐字相同）
→ 743 − 730 = 13 = 本卡三轮累计新增用例（launcher 套件 36 → 49）；失败项一个没多

node --test --test-isolation=none test/serial-cli-launcher.test.mjs → 49 / 49
node scripts/build-client.mjs → client.js generated regions already up to date（无 diff）
```

按三轮拍板**更新语义**的三条既有用例（不是放松，是契约变更）：

- `resolveHost`：从「`/health` 连不上就退回 pid 存活」改成三态（S1 + B3 两轮拍板的合并结果）。
- 候选顺序单测：`candidates[0]` 从单个 `cli.json` 改为「固定目录里的实例文件」，并断言目录为空时回落到老位置。
- 残留 + pid 复用用例：url 从 `http://127.0.0.1:1`（fetch 的「bad port」）改成**真·`ECONNREFUSED`** 端口，避免只测到 URL 校验这一条分支。

## 8. 涉及文件

| 文件 | 改动 | 说明 |
|---|---|---|
| `host/serial-cli-bridge.js` | 改（+252 / −18） | 固定目录 + 每实例文件、双写老位置、原子写、token+pid 双重清理、坏文件不动、warn、超时对齐、`probeHostHealth` 三态判活、**M1：`fetch` 与 `json()` 拆两个 try（端口答了但不是我们的 `/health` → `dead`）**；`/health` 响应、RPC、WS、stream 一行未改 |
| `host/ssh-storage.js` | 改（+56 / −10） | 抽出并导出 `writeFileAtomically()`，`JsonFileDocumentStore.write` 改为调用它（行为不变） |
| `scripts/serial-cli.mjs` | 改（+64 / −37） | 扫描固定目录里的实例文件（先发布优先）、`resolveHost` 三态（`dead` 判死 / `unknown` 才回退 pid）、判活原语改为复用宿主侧实现；启动环境/新鲜度/退出码逻辑未改 |
| `test/serial-cli-launcher.test.mjs` | 改（+645 / −27） | 49 条：新增 13 条（双写一致、退出两处清、死文件覆盖、别人活文件、坏文件不删、残留+pid 复用、跨进程多实例、实例命名、目录解析、覆盖变量只写一处、慢 `/health`、永不回包、**200 非 JSON**），跨进程替身宿主 |
| `README.md` | 改（+34 / −8） | 多实例（每实例一份、先到者优先）、过渡双写与撤除条件、三态判活表（**M2 改成实话**）、老 CLI「没开」不可据此启动、ACL 实话、覆盖变量「只写它」、调试路径 |

未触碰：`client-src/`、`client.js`、`index.js`、`locale/`、`package.json`、RPC/WS 协议、面板、`{url,token,pid}` 字段、`DSH_SERIAL_CLI_DISCOVERY_FILE` 语义。`git status` 只有这 5 个 `M`（自测脚本与日志已删）。

## 9. 未覆盖项与剩余风险

1. **真实桌面端没有用新代码跑过**（硬边界）。真机上「宿主双写 + 多实例」由「真 `createSerialCliBridge` + 真子进程」验证；插件卸载时 `ctx.effect` 是否一定调到 `dispose` 仍是既有行为，没有实测崩溃/强制退出路径（崩溃残留这条另有覆盖：§3.9）。
2. **老 CLI 在多实例下只能看到最先发布的那个**：老位置是单文件，先到者退出后老位置被清空，老 CLI 会报没开（真机 §3.8）。这是老 CLI 没有目录扫描能力的上限；**README 明确写了「这个『没开』不是事实，不要据此再启动」**（评审指定的那条）。
3. **目录里崩溃残留会累积**：宿主启动时**不**清理别人的文件（评审要求「不许删别人的文件」，我按字面执行）。这些文件被命令行判死、不影响正确性，但目录会随崩溃次数增长；将来若要 GC，只该删「pid 已死且 `/health` 对不上」的文件，且需要单独评审。
4. **POSIX 目录与 `launcher.json` 分居**（评审 S4）：按契约冻结不改路径，只改了注释；POSIX 上的 0700/0600 与目录选择仍无实机验证（本机没有 POSIX，仓库无 CI）。
5. **三态判活的残余风险（M1 之后已缩窄）**：`unknown` 只回退「pid 还活着」，剩下能永久误报的组合是「残留文件 + pid 被无关活进程复用 + 那个端口上恰好有一个**接受连接但不回包/超时**的服务」；「回 200 非 JSON」「回 302 无 Location」「回 4xx/5xx」这些更常见的变体在 M1 之后都归 `dead`，不再构成死角。要彻底消掉最后这一组合，只能把超时也判死——那会重新打开 B3 的发射循环（1→2→3），不能做。恢复手段仍明确：删残留文件 / 重启宿主。
6. **同一进程两个插件实例**现在各有各的文件（文件名带 token 前缀），但 `host open` 的「等新文件」判据会同时看到两份；两者都活着时命令行仍连先发布的那个——行为已写进 README。
7. **`writeFileAtomically` 的失败路径**（rename 失败）不会清理 `.tmp` 文件：与 `ssh-storage` 原实现一致，未额外处理；`.tmp` 文件不含 token 之外的新信息，且命名带随机 id，不会被命令行当成接头文件（只认 `cli-<pid>-<token8>.json`）。
8. **既有 4 个基线失败**（`docs/DETAIL.md` 缺失等）属别的卡，本卡没修也没变多。
9. **token 前 8 位撞车**（评审 S11，2⁻³²）：本轮未改文件名（不在「一并补」清单里，且会动已闭环的文件命名）。撞车时同进程第二个实例没有自己的文件，先到者退出后它会沉默——概率极低，记为已知风险。
10. **`writeFileAtomically` 仍放在 `host/ssh-storage.js`**（评审 S14）与 **discovery 未抽独立模块**（S15）：本轮不搬，避免动已闭环的 S3 结构与依赖方向；记为后续建议。
11. **undici 的错误码没逐一做兼容测试**（M2 的事实更正）：对端砍连接实测是 `UND_ERR_SOCKET`（归 `unknown`），其它未来新增的网络错误码也可能落在 `unknown` 这一侧——方向是保守的（不会多开窗口），但意味着「死锁面」不会随 Node 升级自动收窄；要收窄得逐条确认后再进 `DEAD_PROBE_CODES`。
