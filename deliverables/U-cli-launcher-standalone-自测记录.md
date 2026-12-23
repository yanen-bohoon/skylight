# U-cli-launcher-standalone · 自测记录（第三版：第二轮复核 F1 定点返工后）

- 卡：命令行缺宿主时先自报「需要打开」，并由 Agent 询问用户；记住选择（契约冻结版）
- 角色：全栈开发工程师 寇豆码
- 评审报告：`U-cli-launcher-standalone-评审报告.md`（苟德拜；第一轮退回 B1/B2/B3 + S1–S8，第二轮「通过」并留下 F1/F2 与 R1–R4）
- 环境：Windows 11 x64 · Node v24.15.0 · worktree `C:/Users/Administrator/orca/workspaces/dsh-io-workbench/cli-host-launcher` · 分支 `cli-host-launcher` · 基线 `f12631f`
- 复核沙箱：`workspace-write`；本轮 `os.tmpdir()` = `C:\Users\Administrator\AppData\Local\Temp\dsh-hhqeJ0`（会话私有），宿主真正写的是 `C:\Users\Administrator\AppData\Local\Temp\dsh-serial-log-cli.json`
- 硬边界：全程没有杀、关、重启、启动过真实桌面端 14068；对它的唯一交互是只读的 `GET /health` 与 `POST /rpc {"action":"status"}`；所有「启动」路径一律走 `DSH_SERIAL_CLI_LAUNCHER` 替身。
- 日期：2026-12-10（第三版）

## 0. 结论

第二轮复核留下的 **F1 已闭环**：判活挪进了候选循环（逐个候选判活、第一个活着的胜出，死文件不影响后面候选），并且 `host open` 启动宿主时把被重定向的 `TEMP`/`TMP` 还原成 `%LOCALAPPDATA%\Temp` 再传给新宿主。本卡用例 **36/36 全绿**，变异 **18/18 全红**（新增 m16/m17/m18 专门守 F1 的两种回退写法），`npm test` **719 条通过行 / 4 个既有失败**（基线 683 / 同样那 4 个），`build-client` 无 diff。F2 的根治（宿主写稳定目录）按门禁不碰，已作为后续卡建议；R1/R4 按「低概率剩余风险」写进未覆盖项。

## 1. 本轮定点返工：评审 F1（含两半）

### 1.1 判活进候选循环

- 改动：`readDiscovery()`（取第一个**能解析**的候选）换成 `readDiscoveries()`（按候选顺序返回**所有**能解析的），新增 `findLiveHost()`：

```js
async function findLiveHost(options) {
  for (const file of readDiscoveries()) {
    const host = await resolveHost(file, options);
    if (host !== null) return host;   // 第一个活着的胜出
  }
  return null;                        // 全部候选都不活才算「宿主没在跑」
}
```

- 黑白分明，没有「多试几次」：每个候选只判一次（`/health` 一次，或退回 pid 存活），第一个活的直接返回，绝不把「读到一份死文件」当成整体失败。
- 顺带把同一类缺陷也堵了：`launchAndWait` 的启动前快照和 `waitForNewHost` 的轮询也都改成跨候选——
  - `before = readDiscoveries()`（数组），`isNewDiscovery(current, before)` 要求「和**每一份**快照都不同」；
  - `waitForNewHost` 逐个候选看：新宿主可能把文件写在**另一个**候选位置（它自己的 TEMP 已经还原成稳定目录），旧实现只读第一个候选会一直等超时。

### 1.2 不把会话 TEMP 传给被启动的宿主

- 改动：`spawnHost` 显式传 `env: launcherEnv()`，`launcherEnv()` 把 `TEMP`/`TMP` 还原成 `path.join(%LOCALAPPDATA%, 'Temp')`（非 Windows 用 `os.tmpdir()`），其它变量原样继承。
- 为什么必须做：宿主自己也是用 `os.tmpdir()` 写接头文件（bridge 既有行为，本卡不许改），如果它继承了会话私有 TEMP，它会把文件写进一个**别的会话再也看不到**的地方——本卡的多候选只能兜住 CLI 这一侧，兜不住宿主写错位置。

### 1.3 实测（真实宿主 14068，没有启动任何真实实例）

**F1 场景（死文件在前 + 活宿主在后）**：往**我自己会话的** temp 里放一份死文件（`url` 打不通、`pid=999999`），候选 #2 上是真实宿主的活文件：

```text
死文件写入: C:\Users\Administrator\AppData\Local\Temp\dsh-hhqeJ0\dsh-serial-log-cli.json
node scripts/serial-cli.mjs host status
→ {"ok":true,"host":{"running":true,"url":"http://127.0.0.1:54187","pid":14068}}   exit=0
node scripts/serial-cli.mjs host open --app desktop --wait 2   （DSH_SERIAL_CLI_LAUNCHER 指向替身兜底）
→ {"ok":true,"already":true,"host":{"running":true,"url":"http://127.0.0.1:54187","pid":14068}}  exit=0
  替身被调用次数: 0
```

整改前同一构造：`host status` 报 `running:false`，`host open` 启动替身（计数 1）——在真机上就是给 owner 弹第二个桌面端。

**启动宿主时传下去的环境**：把接头文件候选指到一个不存在的路径，让 `host open` 真的走到启动分支（替身兜底），替身把自己拿到的环境记下来：

```text
CLI 进程自己的 TEMP = C:\Users\Administrator\AppData\Local\Temp\dsh-hhqeJ0        （会话私有，被沙箱重定向）
node scripts/serial-cli.mjs host open --app desktop --wait 1 → exit=4 (timeout，替身不写文件)
替身收到的环境:    TEMP = C:\Users\Administrator\AppData\Local\Temp
                  TMP  = C:\Users\Administrator\AppData\Local\Temp                （稳定目录）
```

即：**被启动的宿主拿到的 `TEMP`/`TMP` 是 `C:\Users\Administrator\AppData\Local\Temp`，不是 `...\Temp\dsh-hhqeJ0`。**

**健康判活没变**：`GET http://127.0.0.1:54187/health` → `200 {"ok":true,"pid":14068,...}`；`process.kill(14068, 0)` 仍然 `THROW EPERM`，判活照样算活。

### 1.4 新增 / 更新的用例（4 条）

| 用例 | 守什么 | 对应变异 |
|---|---|---|
| `serial-cli host: 死文件在前、活宿主在后时仍然算在跑，open 也不启动（评审 F1）` | 候选 #1 死文件 + 候选 #2 活宿主 → `running:true`（pid 取 /health）、`open` 为 `already:true`、替身 0 次 | m16 / m18 / m6 |
| `serial-cli host: 启动宿主时传给它的 TEMP/TMP 是稳定目录，不是会话私有 temp（评审 F1 另一半）` | 替身记录 `TEMP`/`TMP` == `%LOCALAPPDATA%\Temp`，且 ≠ 会话 temp | m17 |
| `serial-cli host: 启动后宿主把接头文件写在别的候选位置也算成功` | 旧死文件在候选 #1、新文件写在候选 #2 → `launched:true` | m18 / m16 |
| 单测 `启动宿主用的环境把 TEMP/TMP 还原成稳定目录` + 新鲜度/逐候选单测更新为数组语义 | `launcherEnv()` 的还原与继承；`isNewDiscovery(current, [snapshots])`；`waitForNewHost` 跨候选 | m17 / m2 / m18 |

## 2. 第二轮修的 B1/B2/B3（仍然有效，本轮复测）

- **B1**：`processAlive` 的 `catch` 是 `return error?.code !== 'ESRCH'`（EPERM 与认不出的错误码都算活），判活收口在 `resolveHost`（`/health` 优先，连不上退回「文件 + pid 存活」）。沙箱对真实宿主：`process.kill(14068,0)` → EPERM，`host status` → `running:true, pid:14068`。
- **B2**：`findAppPath` 逐级回退（偏好 `appPath` → `DSH_SERIAL_APP_PATH` → 卸载项 `DisplayIcon` → 开始菜单 `.lnk`），显式路径失效继续往下试；`tried` 用 `registry:` / `start-menu:` / `platform:` 前缀区分位置与路径，非 Windows 也非空。
- **B3**：接头文件 5 个候选（`DSH_SERIAL_CLI_DISCOVERY_FILE` → `os.tmpdir()` → `%LOCALAPPDATA%\Temp` → `%USERPROFILE%\AppData\Local\Temp` → `%SystemRoot%\Temp`），显式覆盖只认它；本机去重后 3 条、命中第 2 条。**本轮又把「读第一个能解析的」升级成「逐个判活」**（§1.1）。

## 3. S1–S8（第二轮全部落地，本轮未改）

`--path` 必须存在且是可启动类型否则 64（不写偏好）／未知动作先白名单 64／`tried` 前缀语义／`launchCommand` 用 `fileURLToPath` 的绝对路径／静默自动启动必须 `--yes` 且 stderr 明说「以后会静默启动」／规矩写进退出码 3 的 `prompt` 与 `README`／`AGENTS.md` 保留但注明本机。变异 m9–m15 覆盖。

## 4. 自查发现并修掉的两个缺陷（第二轮，不在评审清单里）

1. **两条 `fetch` 之后 `process.exit()` 会崩**：加 `/health` 后 `status` 变成「先 /health 再 /rpc」，Windows/Node 24 上 `process.exit()` 触发 libuv 断言（`UV_HANDLE_CLOSING`），退出码变成 `-1073740791`（0xC0000409）。改成设 `process.exitCode` 让事件循环自然收尾（实测 ~200ms 退出，退出码干净）。
2. **`waitForNewHost` 返回未判活的文件**：条件里判了 `resolveHost` 却 `return current`，`host.pid` 报的是替身写的假 pid。改成返回判活后的对象。

## 5. 验收标准逐条（本轮重跑）

| # | 验收标准 | 结果 | 证据 |
|---|---|---|---|
| 1 | 宿主不在时 `status` 退出码 3、JSON 符合契约、`launchCommand` 可直接执行 | ✅ | 用例（结构断言 + stdout 单行）；`launchCommand` 是绝对路径 |
| 2 | `host status` 两态都退出码 0 | ✅ | 用例 + 真实宿主实测 `running:true, pid:14068` |
| 3 | `host open` 宿主已在时不启动 | ✅ | 用例（替身 0 次）+ 真实宿主实测 `already:true`、替身 0 次 |
| 4 | 替身启动器成功；旧接头文件不被误判 | ✅ | 用例 5（旧文件 + 300ms 替身，耗时 ≥250ms、pid 取 /health）+ 单测「旧文件即使活着也不算本次启动」 |
| 5 | 找不到 exe → 4 / `not-found` / `tried` 非空 | ✅ | 用例（`tried` 为那条不存在的替身路径，计数器 0）+ 单测全链落空 `tried` ≥5 条 |
| 6 | 超时 → 4 / `timeout` | ✅ | 用例（`--wait 1`，耗时 ≥900ms，计数器 1） |
| 7 | `remember` 可读回、无 token/url、能改回 true | ✅ | 用例（`doesNotMatch(/token|url/i)`、`rememberedAt` ISO、`--ask always` → true） |
| 8 | 偏好 `askBeforeLaunch:false` + 宿主不在 + 替身 → 原动作自动启动并正常返回 | ✅ | 用例（退出码 0 + 正常 JSON + stderr 两行说明 + 计数器 1）；反向用例「偏好仍在问时绝不自动启动」退出码 3 + 计数器 0 |
| 9 | 新测试全绿；`npm test` 不比基线多失败 | ✅（见注） | 本卡测试 36/36；`npm test` 719 条通过行 vs 基线 683（+36 就是本卡用例），失败集合逐字一致 |
| 10 | 既有动作宿主正常时输出逐字一致（status / read） | ✅ | 用例（与直接 RPC 的 JSON 逐字相等）+ 真实宿主 `status` 退出码 0 |
| 11 | `build-client` 无 diff | ✅ | `client.js generated regions already up to date`，`git status` 无 `client.js` |
| 12 | 全程没杀/关/重启真实桌面端 | ✅ | 只对它发过只读 `/health` 与 `status` RPC；启动路径全部替身或「不存在的路径」 |
| +F1 | 死文件在前 + 活宿主在后：`status` 报在跑、`open` 不启动 | ✅ | §1.3 实测（`running:true`、`already:true`、替身 0 次）+ 专用用例 |
| +F1 | 启动宿主时 `TEMP`/`TMP` 是稳定目录 | ✅ | §1.3 实测（替身收到 `C:\Users\Administrator\AppData\Local\Temp`）+ 专用用例 + `launcherEnv` 单测 |

注（第 9 条）：本沙箱里 `node --test <文件>`（每文件一个子进程 + 管道）仍然 `spawn EPERM`；控制组：没被本卡碰过的 `test/serial-cli-args.test.mjs` 直跑同样 EPERM，换 `--test-isolation=none`（= 仓库 `npm test` 用的模式）正常。环境限制，不是新测试的问题。

## 6. 变异测试（18 组，全部变红）

做法：逐条给 `scripts/serial-cli.mjs` 打补丁 → 跑本卡测试 → 备份还原并校验 sha256（原始 sha256 `3b21b349…`，18 次还原后逐字一致）。

| 变异 | 内容 | 红 | 抓住它的用例 |
|---|---|---|---|
| m1a / m1b | 退出码 3 → 0 / 1 | ✅ 3 红 | 退出码 3 的用例 |
| m2 | 去掉「只认本次启动」的新鲜度判断 | ✅ 1 红 | 新鲜度 / `waitForNewHost` 单测 |
| m3 | `askBeforeLaunch` 判断反过来 | ✅ 5 红 | 退出码 3 与自动/不自动启动那组 |
| m4 | `tried` 置空 | ✅ 1 红 | not-found / timeout 用例 |
| m5 | 探测链全废（`parseDisplayIcons`/`shortcutNames` 返回空） | ✅ 2 红 | DisplayIcon、开始菜单单测 |
| m6 | `liveHost` 去掉判活 | ✅ 4 红 | F1 用例、pid 死但 /health 应答、旧文件用例等 |
| m7 | `runCaptured` 改回管道 | ✅ 1 红 | `runCaptured` 单测 |
| m8 | 接头文件只认 `os.tmpdir()` | ✅ 4 红 | 候选路径单测 + 两个跨候选子进程用例 |
| m9 | `EPERM` 当成死 | ✅ 2 红 | `processAlive`、`resolveHost` 单测 |
| m10 | `remember` 不看 `--yes` | ✅ 2 红 | remember 两个用例 |
| m11 | 去掉动作白名单 | ✅ 1 红 | 未知动作 64 用例 |
| m12 | 显式路径失效就短接 | ✅ 1 红 | `findAppPath` 逐级回退单测 |
| m13 | `remember --path` 不校验存在 | ✅ 1 红 | `--path` 不存在 64 用例 |
| m14 | `prompt` 拿掉「先问 owner」规矩 | ✅ 1 红 | 退出码 3 结构 + 规矩单测 |
| m15 | `launchCommand` 退回相对路径 | ✅ 1 红 | 同上 |
| **m16** | 判活只认第一个候选（F1 回退） | ✅ 1 红 | 「死文件在前、活宿主在后」用例 |
| **m17** | 启动宿主时把会话 TEMP 传下去（F1 另一半回退） | ✅ 1 红 | 「TEMP/TMP 是稳定目录」用例 |
| **m18** | 候选只读第一份能解析的文件（F1 的根） | ✅ 2 红 | F1 用例 + 「写在别的候选位置也算成功」用例 |

## 7. 与基线对比

```text
npm test（当前工作树）        → 719 条通过行 / 失败 4
✖ architecture: the documented L0 list matches the real core
✖ client.js embeds an exact copy of host/esp-log.js
✖ locale metadata is complete in English and Chinese and points at the detail document
✖ docs/DETAIL.md exists and states the read-only port-discovery scope and privacy boundary

npm test（基线 f12631f）      → 683 条通过行 / 失败 4（名称逐字相同）
→ 719 − 683 = 36，正是本卡用例；失败项一个没多

node --test --test-isolation=none test/serial-cli-launcher.test.mjs → 36 / 36
node scripts/build-client.mjs → client.js generated regions already up to date（无 diff）
```

## 8. 涉及文件

| 文件 | 改动 | 说明 |
|---|---|---|
| `scripts/serial-cli.mjs` | 改（+496 / −17，704 行） | 第三轮：`readDiscoveries` / `findLiveHost`（判活进候选循环）、`launcherEnv` 环境还原、`isNewDiscovery`/`waitForNewHost` 跨候选；既有动作 dispatch 段一行未改 |
| `test/serial-cli-launcher.test.mjs` | 改（892 行 / 36 用例） | 新增 F1 两条、跨候选一条、`launcherEnv` 与数组语义单测；替身启动器开始记录拿到的 `TEMP`/`TMP` |
| `README.md` | 改（+48 行） | 「宿主没开的时候」小节：硬规矩、`launchCommand`、逐候选判活、候选位置 + 启动时还原 `TEMP`/`TMP`、逐级探测、`--yes` 语义 |
| `AGENTS.md` | 改（本机文件，`.gitignore` 排除） | 注明本文件不入库、真护栏在 `prompt` 文案与 README；补 64 的语义 |

未触碰：`host/`（含 `serial-cli-bridge.js` 与 `/health` 实现）、`client-src/`、`client.js`、`index.js`、locale、`package.json`、bridge 协议、RPC/WS、面板、acp/desktop 配置。`git status` 只有三项（`M README.md`、`M scripts/serial-cli.mjs`、`?? test/serial-cli-launcher.test.mjs`）。

## 9. 未覆盖项与剩余风险

1. **【后续卡·F2 根治】宿主应把接头文件写到一个稳定目录**（例如 `%LOCALAPPDATA%\dsh-serial-log\discovery.json`），而不是 `os.tmpdir()`。本轮已经把「被工人启动的宿主不再继承会话 TEMP」这半修了，但宿主自己的写入位置没动（改 bridge 超出本卡范围）。剩余风险：如果宿主是被**别的**方式启动（例如用户手工从开始菜单点开、而那个进程的 `TEMP` 也被重定向），文件仍可能落在奇怪的位置——那时只能靠 5 个候选兜，兜不住就得靠这张后续卡。
2. **R1（`/health` 信任模型）**：`/health` 免 token（基线既有），`resolveHost` 接受「pid 与文件不一致」的应答。**触发条件**：某个候选文件指向的端口在宿主退出后被本机另一个进程占用，且那个进程回 `{"ok":true}`（恶意监听或碰巧）。**影响**：CLI 会把旧文件里的 token 送给这个假宿主（跨用户 + 端口复用 + 恶意监听才构成真实泄露；同用户进程本来就能读那份文件）。**取舍**：当前宁可接受这一侧，因为反方向的误判（判死 → 弹第二个桌面端）代价更重。若要收紧：`health.pid === file.pid` 才算命中，或换成带 token 的轻量 RPC 复核；改动集中在 `resolveHost` 一个入口。按门禁本轮不修。
3. **R4（判活成功、动作发出之间宿主退出 / pid 被复用）**：`/health` 打不通且 pid 被无关进程复用时，会判「在跑」→ 原动作以**退出码 1** 失败（而不是 3）。**触发条件**：宿主刚退出 + 它的 pid 恰好被别的进程复用 + 新宿主还没起来。**影响**：Agent 看到「一般失败」而不是「需要宿主」，会重试或报错，不会误启动。契约里没有更合适的码；这是「宁可假活」取舍的代价，评审第二轮明确接受。
4. **真实桌面端 exe 的 `spawnHost` 分支没真跑过**（卡的硬边界）：`detached + stdio:'ignore' + unref + 还原后的 env` 对 Windows GUI 程序只是代码审阅；`--wait` 默认 60 秒够不够冷启动、会不会被安装器二次 fork 掉，仍是未知。
5. **「注册表全不命中 → 开始菜单」的整链没有端到端跑过**：本机注册表第一站就命中。各步与顺序由单测覆盖（注入 `query`/`readdir`/`resolve`），开始菜单的 COM 解析单独验证过能取到真路径。
6. **非 Windows 平台**只覆盖单测里的平台分支（`tried` 非空、`launcherEnv` 回落 `os.tmpdir()`），没实机跑过。
7. **R2 的窄窗口**：判活成功到动作发出之间宿主恰好退出，仍是退出码 1（同 §9.3）。
8. **既有 4 个基线失败**（`docs/DETAIL.md` 缺失等）属别的卡，本卡没修也没变多。
9. **沙箱里不能直跑 `node --test <文件>`**（管道 EPERM），一律用 `--test-isolation=none`；控制组证据见 §5 注。
