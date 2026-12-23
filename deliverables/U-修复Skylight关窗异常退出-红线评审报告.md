# U-修复 Skylight 关窗异常退出 · 红线评审报告

- 评审对象：`fix-close-crash` @ `1fdf809a115381768b89e1a6495718d9271e36be`（提交「fix(shell): 关窗时保护 WebContents 发送并收尾主机订阅」）
- 基线：`main` @ `24a434d5eb701f32cd538e820d98350ded2cb4b2`，`git merge-base main fix-close-crash` 复核一致
- 评审分支：`review-close-crash`（自 `main` @ `24a434d` 检出，仅新增本报告；未 merge、未 push、未建 PR）
- 环境：WSL2（内核 6.18.40.1-microsoft-standard-WSL2）+ Node v24.15.0 + Electron 44.12.2（Windows 版 `node_modules/electron/dist/electron.exe`，WSL interop 启动）
- 隔离声明：评审全程只读评审 + 独立验证，未修业务代码；真实 Electron 测试/变异均在临时目录内使用 `--user-data-dir=<临时目录>/ud` + fixture 内 `app.setPath('appData', <临时目录>/appdata)`，只连 `127.0.0.1` 临时端口假主机，不连真实 `\\.\pipe\skylight.*`、不拉真实主机、未读写真实 `%APPDATA%`；未触碰已安装 `Skylight.exe`、DSH、Orca、`scoter`/`wrasse`/`packaging` 工作区；每次变异后均恢复 `shell/main.mjs` 并确认工作树干净、无残留 `electron.exe` 与临时目录。

## 结论

**🟢 通过（无阻断项）**。

根因确已修掉：`skylight:subscribe` 的两条 `carrier.socket` 监听（基线 `shell/main.mjs:676-677`）不再直接 `event.sender.send`，统一经 `sendToSender`（`shell/main.mjs:513-523`）先查 `isDestroyed` 再 `try/catch`，失败时顺手 `releaseSubscription`；生产主进程往渲染层 send 的全部路径（订阅帧、窗口 `events.send`、`deliverHostFailure`）均已受保护；真实 Electron 44 关窗两场景（迟到事件帧 / 迟到关闭帧）独立复跑 2/2 通过（exit 0、无 `Object has been destroyed`、无 `uncaughtExceptionMonitor`、无超时），运行后无残留进程/临时目录。生产接线等价：`createHostBridge({})` + `.connect({url,token})` 与基线 `createHostBridge({url,token}).connect(...)` 等价，`createShellHost` 既有 `bridge = createHostBridge({})` 参数与 `shell.bridge()` 路径未变，`launchHost` 注入写 `ready` 对生产无影响，`SKYLIGHT_SHELL_NO_AUTOSTART` 门在生产/打包版不设该变量时自启判定不变；通道名、`{close:true, code}` 帧格式、窗口 × 关闭流程与主机协议/错误码均未变。订阅生命周期状态机幂等、顺序安全，覆盖 webContents `destroyed`、窗口 `closed`、主 frame 重载、`before-quit`、同通道重复订阅与同 sender 多通道。

测试质量总体成立：9 条单测确实调用 `shell/main.mjs` 真实 `skylight:subscribe` 处理器，2 条集成测试使用真实 `electron.exe` + 真实 `BrowserWindow` + 真实 `ws` 走生产路径，隔离真实 `%APPDATA%` 与真实主机管道，清理子进程与临时目录；独立 7 组（8 次）变异中 6 组（M2–M6、M1 单测侧）按预期变红，M1 暴露「集成测试对 `sendToSender` 单独退化无判别力」、M7 暴露「基线行为下 close 场景时序 flake」，均列为非阻断项。独立全量 `npm test` 为 **1680 总 / 1660 过 / 10 红 / 10 跳过**，与基线 1669 / 1649 / 10 / 10 对账 +11 条全部通过、10 条失败与基线环境失败逐条同批、无新增失败、已知 flake 未触发。`client.js` 零漂移，无越界/无关改动。

非阻断建议 7 条（N-1 ~ N-7），均为兼容分支不可达、测试判别力/覆盖缺口、既有残余窗口与文档同步类，不构成功能缺陷。

## 1. 范围与边界核对

```text
$ git diff --name-status 24a434d..1fdf809
A  deliverables/U-修复Skylight关窗异常退出-自测记录.md
M  shell/main.mjs
A  test/shell-close-cleanup.test.mjs
A  test/shell-close-electron.test.mjs

$ git diff --numstat 24a434d..1fdf809
308  0  deliverables/U-修复Skylight关窗异常退出-自测记录.md
149 12  shell/main.mjs
303  0  test/shell-close-cleanup.test.mjs
343  0  test/shell-close-electron.test.mjs
```

实际范围与任务卡一致：4 文件、+1103/−12，无夹带；`git diff --check 24a434d..1fdf809` 无输出（exit 0）；变更的 3 个代码/测试文件无 `debugger`/`.only(`/`TODO`/`FIXME` 残留（仅 `test/shell-close-electron.test.mjs:210` 的 fixture 日志 `console.log`，属测试输出）。

| 检查 | 结果 |
|---|---|
| 只改必要文件、无无关文件 | ✅ 仅 `shell/main.mjs` 与两个新测试、自测记录；无 `host/`、`client-src/`、`client.js`、`.gitattributes`、`package.json` 改动 |
| 不过度抽象 | ✅ 生命周期收尾以 4 个局部函数（`closeCarrier`/`releaseSubscription`/`cleanupSender`/`cleanupAllSubscriptions`/`trackSender`）留在 `createElectronShell` 内，未新增模块或通用框架 |
| 中文注释说清为什么 | ✅ `shell/main.mjs:508-512,569-572,655-656,691,698-699,785-786,802,857` 等均说明触发场景与原因 |
| `client.js` 零漂移 | ✅ `node scripts/build-client.mjs` 输出「client.js generated regions already up to date」；`git diff --exit-code client.js` exit 0 |
| 文档/README 是否需同步 | ✅ README.md:401 已写「关窗：窗口 × 直接退出应用并让主机收工，不弹确认；顶栏也没有关闭主机的按钮。」，与修复后的关窗行为一致，无需改；测试注入变量 `SKYLIGHT_SHELL_NO_AUTOSTART` 未文档化（见 N-6） |
| 行尾/编码 | ✅ 全量 `test/encoding.test.mjs` 通过（见 §6） |

## 2. 阻断项

**无（B-0）**。未发现影响根因修复、生产等价性、生命周期正确性或测试可信度的阻断问题。

## 3. 非阻断项（N-1 ~ N-7）

- **N-1（低）`did-start-navigation` 旧签名兼容分支不可达**：`shell/main.mjs:621-629` 的 `onNavigate(details, _url, _isInPlace, legacyIsMainFrame)` 用 `details !== null && typeof details === 'object'` 区分新旧签名；但旧 Electron 签名第一参同样是 event 对象，`details` 恒为对象，`details.isSameDocument`/`details.isMainFrame` 为 `undefined` 时既不命中 return，也永远走不到 `else if (legacyIsMainFrame === false)`。当前 `package.json` 固定 Electron 44.12.2（真实签名见 `node_modules/electron/electron.d.ts:17691-17711`、`25129-25157`，第一参 `Event<WebContentsDidStartNavigationEventParams>` 带 `isSameDocument`/`isMainFrame`），且 `shell/window.html` 无 iframe，实际行为正确（主 frame 重载清理、同文档/子 frame 不误清，单测 8 与 M6 已验证）；但若未来降级到旧 Electron，子 frame/同文档导航会误清订阅。自测记录 §2.2「同时兼容旧签名第 4 参」的说法不准确。建议删掉不可达分支，或按 `details?.isSameDocument === undefined && details?.isMainFrame === undefined` 再回退第 4 参。

- **N-2（中，测试判别力/稳定性）真实 Electron 集成测试对 `sendToSender` 单独退化无判别力；基线行为下 close 场景存在时序 flake**：`test/shell-close-electron.test.mjs:104-131` 的 `triggerLate()` 在收到 `/fixture/webcontents-destroyed` 后对 `message` 场景直接 `ws.send`、对 `close` 场景立即 `ws.close(1001)`（随后 15/0ms 再 close、100ms terminate），断言只检查 `state.closedByHost === true`（`triggerLate` 入口即置真）与进程退出结果（`:324-343`）。独立变异 M1（去掉 `sendToSender` 的 `isDestroyed` 检查与 `try/catch`）下，集成测试仍 **2/2 绿**（2707ms / 2632ms）——因为生命周期清理先摘掉了 socket 监听，迟到帧到不了 `sendToSender`。独立变异 M7（基线订阅行为）第一次跑 **1 fail / 1 pass**（message 场景红：`uncaughtExceptionMonitor TypeError: Object has been destroyed at WebContents.send`；close 场景 2906ms 绿），第二次跑 **2 fail**（message 14271ms 超时、close 14336ms 超时，均带 `uncaughtExceptionMonitor`）——基线 buggy 代码下 close 场景若进程先于迟到关闭帧退出会假绿，修复后两场景稳定绿。自测记录 §5.1 写「2 fail」但未披露该 flake。建议：close 场景让 fixture 在 `webcontents-destroyed` 后保持进程存活（或等待假主机确认已发出 close 且主进程已收到）再放行退出，并断言「迟到帧/关闭帧确实被发出且被主进程处理」，避免基线行为偶发假绿；同时补一条「保留生命周期清理、单独去掉 `sendToSender` 保护」也能红的用例（例如在单测里构造 sender 已销毁但清理尚未触发的迟到帧——现有用例 3 已覆盖单测侧）。

- **N-3（低）`sendToSender` 的 `try/catch` 竞态分支与 `events.send` 的发送保护无测试覆盖**：独立变异 M1b（只去掉 `try/catch`、保留 `isDestroyed` 检查）下 9 条单测 **9/9 通过**——`test/shell-close-cleanup.test.mjs:17-39` 的 `fakeSender` 中 `send` 抛错条件与 `isDestroyed()` 绑定（`:22-26`），无法构造「`isDestroyed()` 为 false 但 `send` 同步抛」的竞态。另单测 9（`:295-303`）在 `win.markClosed()` 后调用 `shell.window().events.send`，但 `FakeBrowserWindow.markClosed()`（`:108-112`）只设窗口 `destroyed` 并 emit `closed`，不销毁 `webContents`、fake `send` 也不抛；该调用实际被 `window.isDestroyed()` 早退拦住（`shell/main.mjs:734`），只验证了返回值 `true` 与不抛，未验证 `events.send` 的 `sendToSender` 保护。建议补一个 `isDestroyed() === false` 但 `send` 抛 `TypeError('Object has been destroyed')` 的 fake sender 用例，断言返回 `false` 且订阅被收尾。

- **N-4（低）`sender.removeListener` 未包 `try/catch`，与同文件收尾风格不一致**：`shell/main.mjs:590-591`（`releaseSubscription`）与 `:606-607`（`cleanupSender`）直接调用 `sub.sender.removeListener?.(...)`，而相邻的 `removeEventListener`（`:594-599`）与 `closeCarrier`（`:574-581`）均包了 `try/catch`。真实 Electron `WebContents` 的 EventEmitter 方法通常不因已销毁抛错，当前不是缺陷；若未来 `sender` 换成受限代理可能抛。建议统一包一层 `try/catch`。

- **N-5（低，基线既有）`deliverHostFailure` 取 `target.webContents` 未包 `try/catch`**：`shell/main.mjs:850` 在窗口销毁后访问 `target.webContents` 本身可能抛 `Object has been destroyed`（`spawnShell` 的 `events.send` 已在 `:735-740` 用 `try` 取 `window.webContents`，此处未同步）。本次仅把 `webContents.send` 改为 `sendToSender`（`:858`），该行是基线既有残余窗口，非本次回归；另 `:861` 的 `once('did-finish-load', send)` 在窗口先销毁时监听会留到对象 GC（发送时 `sendToSender` 返回 false，不崩溃）。建议后续把取 `webContents` 一并包 `try/catch`。

- **N-6（低，文档/误设）`SKYLIGHT_SHELL_NO_AUTOSTART=1` 未写入 README，且对打包版同样生效**：`shell/main.mjs:882-883` 在 env 精确等于 `'1'` 时跳过生产自启；全仓 grep 该变量只出现在 `shell/main.mjs:879,882`、`test/shell-close-electron.test.mjs:15,208`（fixture 子进程内设置，父进程 env 不受影响，无泄漏到生产的路径）与自测记录。但若用户/启动器环境恰好设置了同名变量，打包版会静默不自启（无窗口、无主机）；名字足够特异，误设概率低。建议在 README 开发/测试段补一句（对齐 `IO_WORKBENCH_SHELL_SPAWN=never` 的说明），并评估是否只在非打包或测试场景响应。

- **N-7（低，基线既有）`shutdownHost` 未检查 `events.send` 返回值**：`shell/main.mjs:414-422` 中 `sender.send(WINDOW_CHANNEL, ...)` 后无条件 `return true`；生产 `sender` 是 `spawnShell` 的受保护 `events.send`（`:732-743`，销毁后返回 `false` 而不抛），不会崩溃，只是窗口已销毁时返回值语义不准确。本次未改该函数，非回归。

## 4. 逐项红线核对

### 红线 1：根因是否真修掉 —— ✅ 通过

| 核对点 | 证据 | 结论 |
|---|---|---|
| 基线根因点 | 基线 `shell/main.mjs:676-677` 两条 `carrier.socket.addEventListener` 直接 `event.sender.send(channel, ...)`；修复后 `shell/main.mjs:801-808` 的 `onMessage`/`onClose` 均经 `sendToSender` | ✅ |
| `sendToSender` 保护 | `shell/main.mjs:513-523`：`sender` 非对象返回 false；`isDestroyed() === true` 返回 false；`send` 非函数返回 false；`try { sender.send(channel, payload); return true; } catch { return false; }` | ✅ |
| message 失败收尾 | `shell/main.mjs:803`：`sendToSender(...) !== true` 时 `releaseSubscription(sub)`，不让死订阅继续占主机事件流 | ✅ |
| close 帧格式 | `shell/main.mjs:806`：`sendToSender(sender, channel, { close: true, code: frame?.code })`；`frame?.code` 仅在 frame 为空时避免基线 `frame.code` 的 TypeError，正常路径与基线一致（preload 端 `code ?? 1000`） | ✅ |
| 全量 send 路径核对（fix 分支生产代码，排除 test/deliverables/scripts） | ① `shell/main.mjs:518` `sendToSender` 内 `sender.send`；② `shell/main.mjs:420` `shutdownHost` → `liveWindow.events.send`，生产由 `spawnShell` 的 `events.send`（`:732-743`：先 `window.isDestroyed()`，再 `try` 取 `window.webContents`，再 `sendToSender`）提供；③ `shell/main.mjs:858` `deliverHostFailure` → `sendToSender`；④ `shell/dev-hot-reload.mjs` 只调 `reloadIgnoringCache()`（有 isDestroyed + try/catch，未改）；⑤ `scripts/u36/capture/main.mjs:277,382,386` 为截图驱动脚本（非生产壳，382/386 已有 isDestroyed 检查）；⑥ `scripts/generate-icon.mjs` 只用 `executeJavaScript`/`capturePage`；⑦ 生产代码 `event.reply` 0 处 | ✅ 所有生产往渲染层 send 路径均受保护 |
| 真实 Electron 复跑（修复后） | `node --test test/shell-close-electron.test.mjs` → 2/2 pass（5057ms / 3367ms，总 8941ms）；全量 `npm test` 中 2 条也通过（2762.8ms / 2888.8ms）。断言覆盖 exit 0、无超时、stdout/stderr 无 `Object has been destroyed`、stdout 无 `uncaughtExceptionMonitor`、`/events` 连接、`host.shutdown` RPC、迟到帧/关闭连接已发出、`did-finish-load`/`webcontents-destroyed`/`window-closed-event`、无 `[fixture] fatal`/`preload-error`（`test/shell-close-electron.test.mjs:324-343`） | ✅ |
| 修复前可复现性（独立 M7） | 基线订阅行为下 message 场景稳定红（`uncaughtExceptionMonitor TypeError: Object has been destroyed at WebContents.send`，栈经 `shell/bridge.mjs:65:62`/`:105:5` 与 `:113`），第二次 close 场景也红（超时 + uncaughtExceptionMonitor）；见 §5 M7 | ✅ |
| 运行后清理 | 独立复跑与全量跑后检查：无残留 `electron.exe`、无残留 `skylight-close-electron-*` 临时目录 | ✅ |

### 红线 2：生产接线没被改坏 —— ✅ 通过

| 核对点 | 证据 | 结论 |
|---|---|---|
| `createHostBridge` 真实签名/语义 | `shell/bridge.mjs:125-193`：`given.url/token` 仅在构造时 eagerly `bridgeFor` 以暴露顶层 `rpc/events/stream`（`:173-175,191`）；`connect(options)` 始终按传入 `{url,token}` 新建 `bridgeFor`（`:179-189`） | 已核对 |
| `createHostBridge({})` 默认参数等价性 | `createElectronShell` 内 `bridge`（`shell/main.mjs:539-540`）只经 `createShellHost` → `kernel()`（`:398`）→ `createShellBridge`（`:180-190`）→ `bridge.connect(...)`，以及 `skylight:subscribe` 的 `bridge.connect({url: ready.url, token: ready.token})`（`:783`）使用，不访问顶层 `rpc/events/stream`。故 `createHostBridge({})` + `.connect({url,token})` 与基线 `shell/main.mjs:668` 的 `createHostBridge({url,token}).connect({url,token})` 等价：仅把校验时机从构造时推迟到 `connect`，而 `ready.url/token` 来自 `ensureHost` 成功结果，必为合法非空字符串 | ✅ |
| 生产 `shell.bridge()` 用哪个 | `createShellHost` 返回对象 `bridge: kernel`（`shell/main.mjs:495`）；`kernel = () => createShellBridge({ bridge, url: ready?.url, token: ready?.token })`（`:398`）；`createShellBridge` 返回 `{connect: (discovery) => bridge.connect(...)}`（`:180-190`）。关窗流程（`:713`）与 `skylight:rpc`（`:755`）都走 `shell.bridge().connect(...)`，与基线同一条 bridge | ✅ |
| `createShellHost` 是否接受 `bridge` 且生效 | 基线 `shell/main.mjs:358-374` 已有 `bridge = createHostBridge({})` 参数（本次未改）；`createElectronShell` 在 `:653` 把它传入，生产默认即 `createHostBridge({})`，与 `createShellHost` 默认一致；`kernel()` 使用它 | ✅ |
| `launchHost` 注入写 `ready` 对生产/既有测试影响 | `shell/main.mjs:657-666`：生产不传 `launchHost`（生产入口 `:884` 只传 `argv`），仍走原 `ensureHost` 分支不变；注入分支仅在 `found?.ok === true` 时写 `ready`，`ok:false` 不写（同基线语义）。既有调用 `createElectronShell` 的测试 `test/skylight-migration.test.mjs:778,806` 传 `launchHost` 返回 `ok:true`，其 fake `ipcMain` 为 `{handle(){},on(){}}`，不触发 handler/关窗，行为不变；全量测试这两条通过 | ✅ |
| `SKYLIGHT_SHELL_NO_AUTOSTART=1` 门 | `shell/main.mjs:882-883`：仅在 `process.env.SKYLIGHT_SHELL_NO_AUTOSTART !== '1'` 时走生产入口，`process.versions.electron !== undefined && process.type === 'browser'` 判定原样保留（`!==` 优先级高于 `&&`）。生产代码/打包配置不设置该变量（全仓 grep 仅 `shell/main.mjs:879,882` 注释/判断、`test/shell-close-electron.test.mjs:15,208`、自测记录）；fixture 在子进程内设置，父进程 env 不受影响，无泄漏路径。唯一风险为外部环境误设（N-6） | ✅（N-6） |
| 通道名未变 | `skylight:events`、`skylight:stream:${request.sessionId ?? ''}`（`shell/main.mjs:784`）、`skylight:window`（`WINDOW_CHANNEL`）、`skylight:host-failed`（`HOST_FAILED_CHANNEL`）、`skylight:host`/`skylight:rpc`/`skylight:events-query` 等均未改（diff 核对） | ✅ |
| 窗口关闭流程未变 | `shell/main.mjs:706-724`：`window.on('close')` 仍 `preventDefault` → `ready !== null` 时 `shell.bridge().connect(...).rpc(host.shutdown, {}, {client:'shell'})` 与 3s 超时竞速 → `allowed = true; window.close()`；生产不传 `showConfirm`，`showWindow: showConfirm ?? closeWithoutAsking`（`:650`）返回 `SHUTDOWN`，× = 退出应用并结束主机，不弹确认。仅新增 `window.on('closed')` 内 `cleanupSender(contents)`（`:696-701`）与提前保存 `const contents = window.webContents`（`:692`） | ✅ |
| 主机协议与错误码未变 | diff 仅 `shell/main.mjs` 上述 hunks + 两个新测试 + 自测记录；`host/`、`shell/bridge.mjs`、`shell/preload*.mjs`、`client-src/` 零改动；`host.shutdown` 调用参数与 `HOST_FAILED_CHANNEL` 载荷构造（`:852-855`）未变 | ✅ |

### 红线 3：订阅生命周期状态机 —— ✅ 通过

| 核对点 | 证据 | 结论 |
|---|---|---|
| 状态结构 | `subscriptionsBySender: Map<sender, {entries:Set<sub>, onDestroyed, onNavigate}>`（`shell/main.mjs:573,615-635`）；`sub = {sender, channel, carrier, socket, onMessage, onClose, released:false}`（`:800`） | ✅ |
| `releaseSubscription` 幂等与顺序 | `shell/main.mjs:582-601`：首行 `if (sub.released === true) return; sub.released = true;`；从 bucket 删条目，bucket 空才删 map 并摘 sender 监听（`:585-593`）；`try` 内摘 socket `message`/`close` 监听（`:594-599`）；`closeCarrier`（`:574-581`，`try` 内优先 `socket.close()` 否则 `carrier.close()`） | ✅ |
| `cleanupSender` 幂等与顺序 | `shell/main.mjs:602-611`：无 bucket 直接 return；先删 map、摘 sender 两条监听，再复制 entries + 清空，逐个 `releaseSubscription`（此时 map 已无 bucket，不重复摘 sender 监听；`sub.released` 防重复 close） | ✅ |
| `cleanupAllSubscriptions` | `shell/main.mjs:612-614`：遍历 `[...keys]` 调 `cleanupSender`，删除当前键不影响遍历 | ✅ |
| `trackSender` 复用 | `shell/main.mjs:615-635`：已有 bucket 直接返回，不重复挂监听；新 bucket 挂 `sender.on?.('destroyed', bucket.onDestroyed)` 与 `sender.on?.('did-start-navigation', bucket.onNavigate)`（`:632-633`） | ✅ |
| 同一 sender 多通道（events + 多 stream） | 一个 bucket 持多条 entries；单条 release 仅在 `entries.size === 0` 时摘 sender 监听（`:588-592`）；`cleanupSender` 清空全部 entries（`:608-610`）。单测 4/5/6 断言 3 条 carrier 全 close、socket 监听 0、sender 监听 0（`test/shell-close-cleanup.test.mjs:207-248`） | ✅ |
| 同通道重复订阅替换 | `shell/main.mjs:787-792`：遍历 `[...existing.entries]`，`sub.channel === channel` 的旧订阅 `releaseSubscription`，不同 channel 保留；单测 7 断言旧 events 关闭、新 events 存活且旧 socket 迟到帧不送达、s1 旧关/新活、s2 不受影响（`test/shell-close-cleanup.test.mjs:250-273`） | ✅ |
| `did-start-navigation` 判断（Electron 44 与旧签名） | Electron 44 第一参 `details` 为 `Event<WebContentsDidStartNavigationEventParams>`，含 `isSameDocument`/`isMainFrame`（`node_modules/electron/electron.d.ts:17691-17711`、`25129-25157`）；`shell/main.mjs:621-629` 在 `details.isSameDocument === true || details.isMainFrame === false` 时 return，否则 `cleanupSender`。单测 8 覆盖同文档/子 frame 不误清、主 frame 清理并重订阅正常（`:275-293`）。旧签名分支不可达（N-1，当前 Electron 44 无影响） | ✅（N-1） |
| `destroyed` 与窗口 `closed` 先后不保证 | 两条路径都调幂等 `cleanupSender`：webContents `destroyed` → `bucket.onDestroyed`（`:620,632`）；窗口 `closed` → `cleanupSender(contents)`（`:696-701`）。先到者清空并摘监听，后到者因 map 无 bucket 直接 return；`contents` 在窗口存活时提前保存（`:692`），避免窗口销毁后访问 `window.webContents` 抛错。单测 2/4/5 覆盖（`:177-235`） | ✅ |
| `before-quit` 清理 | `shell/main.mjs:636` `app.on?.('before-quit', cleanupAllSubscriptions)`；与既有 `flushStorage`（`:568`）并存互不干扰；单测 6 覆盖（`:237-248`） | ✅ |
| 监听泄漏/重复关闭/已关闭 socket 上 close 异常 | `releaseSubscription` 幂等防重复 close；`removeEventListener` 在 `try` 内；`closeCarrier` 在 `try` 内；`ws` 的 `close()` 在 CLOSED 时直接 return，`openSocket` 的 `close()` 在未 open 时调 `terminate()`（`shell/bridge.mjs:90-99`，CONNECTING 时 abortHandshake、CLOSED 时 return），安全。单测 2/4/5/7 断言 `listenerCount('message'/'close') === 0`、`socket.closed === 1`（`:149-153`） | ✅ |
| 变异验证 | M2（去 closed 清理）→ 单测用例 5 红；M3（去 destroyed 监听）→ 用例 2、4 红；M4（去同通道替换）→ 用例 7 红；M5（去 before-quit）→ 用例 6 红；M6（去 did-start-navigation）→ 用例 8 红（详见 §5） | ✅ |

### 红线 4：测试质量 —— ✅ 通过（改进点见 N-2 / N-3）

| 核对点 | 证据 | 结论 |
|---|---|---|
| 单测是否真走 `shell/main.mjs` 的 `skylight:subscribe` 处理器 | `test/shell-close-cleanup.test.mjs:7` import 真实 `createElectronShell`；`:128-141` `makeShell` 调真实 `createElectronShell`（仅注入 fake electron / `launchHost` / fake `bridge`）；`:143-148` 通过 `ipcMain.emit('skylight:subscribe', {sender}, request)` 调真实 handler（`shell/main.mjs:778-813`），不是平行 helper | ✅ |
| 断言能否拦回归 | 断言 carrier 的 `kind`/`options`/`socket.closed`/`listenerCount`、`sender.sent` 内容与 `sender.listenerCount('destroyed'/'did-start-navigation')`（`:149-153,155-303`）。独立变异 M1/M2/M3/M4/M5/M6 均被单测捕获（1~2 fail）；M1b（仅去 try/catch）未被捕获（N-3）；M1 集成侧仍绿（N-2） | ✅（N-2/N-3） |
| 真实 Electron 集成测试是否真实 electron.exe + 真实 BrowserWindow + 真实 ws 走生产路径 | `test/shell-close-electron.test.mjs:26-35` `require('electron')` 取真实 `electron.exe`（不可用则 skip）；`:276-280` `spawn(electronPath, ['--user-data-dir=...', fixtureFile])`；fixture `:216` `await import(shell/main.mjs)` 后 `:218-223` 调真实 `createElectronShell`（不传 `spawnShell`，走默认 `new BrowserWindow`）；`:162-179` 真实 `WebSocketServer`；渲染层走生产 `shell/preload.mjs` → `skylight:subscribe` → 生产默认 `createHostBridge({})` 连假主机 `/events`（`:180-183,291-293`）。仅替换了主机（假 HTTP/WS）与 `launchHost` 返回值，未替换 BrowserWindow/preload/bridge/订阅处理器 | ✅ |
| 隔离真实 `%APPDATA%` | 临时根 `mkdtempSync(join(tempBase(), 'skylight-close-electron-'))`（`:259`）；`--user-data-dir=<root>/ud`（`:262,278`）；fixture 顶层 `app.setPath('appData', <root>/appdata)`（`:212`）；`SKYLIGHT_SHELL_NO_AUTOSTART='1'`（`:208`）阻止 import 自启 | ✅ |
| 隔离真实主机管道 | `launchHost` 返回 `http://127.0.0.1:<随机端口>` 假主机（`:180-183,221`）；未调用 `ensureHost`/发现文件，不连 `\\.\pipe\skylight.*`，不拉真实主机进程 | ✅ |
| 清理子进程与临时目录 | `t.after` 删临时根目录（`:260`）；`finally` 中子进程未退出则 SIGKILL + delay 300ms（`:314-317`）、`killWindowsFixtureProcesses(root)`（`:65-86`，PowerShell 只匹配 `Name -eq 'electron.exe'` 且 CommandLine 含本测试临时目录，`taskkill /PID /T /F`，不碰 DSH/Orca）、`await host.stop()`（`:190-197,320`）；超时路径同样 kill + Windows 进程树清理（`:304-311`）。评审两次独立跑 + 全量跑后检查无残留 `electron.exe` / 临时目录 | ✅ |
| 有无测试替身遮住生产路径 | 单测 fake electron/fake bridge/fake sender 仅替换外部世界（Electron API 与传输 carrier），不复制生产订阅逻辑；真实 Electron 测试只替换主机与 `launchHost`，不复制订阅/窗口/发送逻辑。注意单测 9 的 fake window 在 `markClosed()` 后仍能 `send`，未真正验证 `events.send` 保护（N-3） | ✅（N-3） |
| 全量纳入 | `npm test` 通配 `test/*.test.mjs` 包含两个新文件；本次全量新增 11 条全部通过（§6） | ✅ |

### 红线 5：独立变异红证 —— ✅ 通过（7 组 / 8 次，全部自己动手并恢复）

详见 §5。要点：M2–M6 五组生命周期变异各自打红对应单测；M1 打红单测 3 但集成测试仍绿（N-2）；M1b 证明 try/catch 分支无覆盖（N-3）；M7 在保留注入缝的前提下把订阅回调改回基线行为，真实 Electron message 场景稳定红、close 场景第二次也红（第一次绿，时序 flake，N-2）。所有变异后 `git checkout -- shell/main.mjs` 恢复，`git status --short` 为空，无残留进程/临时目录。

### 红线 6：独立全量测试 —— ✅ 通过

详见 §6。`npm test`（fix 分支 `1fdf809`）结果：**1680 tests / 1660 pass / 10 fail / 10 skipped / 292722ms**，exit 1（仅因 10 条基线环境失败）。对账基线 1669/1649/10/10：+11/+11/0/0；失败清单与基线 10 条逐条一致（ensure-electron 4、host-composition 2、serial-cli-launcher 2、intermittent-tools 1、ssh-profile-client 1）；已知 flake `test/client.test.mjs:727`、`test/shell-mount.test.mjs:124` 未触发；`test/encoding.test.mjs` 未假红（已导出 `GIT_DIR`/`GIT_WORK_TREE`）；新增 11 条（9 单测 + 2 真实 Electron）全部通过。

### 红线 7：边界与铁律 —— ✅ 通过（文档见 N-6）

| 核对点 | 证据 | 结论 |
|---|---|---|
| 只改必要文件 | 4 文件 +1103/−12；无 `host/`、`client.js`、`client-src/`、`README`、`.gitattributes`、`package.json` 改动 | ✅ |
| 无顺带改无关文件 | 同上；`git diff --name-status` 与任务卡一致 | ✅ |
| 不过度抽象 | 新增逻辑为 `createElectronShell` 内局部 helper，无新模块/新依赖 | ✅ |
| 中文注释说清为什么 | `shell/main.mjs` 新增注释均解释触发场景/原因（见 §1） | ✅ |
| `client.js` 零漂移 | `node scripts/build-client.mjs` 输出 already up to date；`git diff --exit-code client.js` exit 0 | ✅ |
| 文档/README 同步 | README.md:401 已描述关窗行为，无需改；`SKYLIGHT_SHELL_NO_AUTOSTART` 未写入 README（N-6） | ✅（N-6） |
| 自测记录与代码一致性 | 行数/文件/测试数与 `git diff` 一致；§4.2 单测 9/9、§5.2 真实 Electron 2/2、§6 全量 1680/1660/10/10 与独立复跑一致；§5.1 基线红证未披露 close 场景时序 flake（N-2），§2.2 旧签名兼容说法不准确（N-1） | ✅（N-1/N-2） |

## 5. 独立变异红证记录

所有变异均直接在 medaka worktree 的 `review-close-crash-probe`（@ `1fdf809`）上修改 `shell/main.mjs`，跑完立即 `git checkout -- shell/main.mjs` 恢复；每组运行后 `git status --short` 为空。单测命令：`node --test test/shell-close-cleanup.test.mjs`；真实 Electron 命令：`node --test test/shell-close-electron.test.mjs`（均在 `GIT_DIR`/`GIT_WORK_TREE` 指向 medaka worktree 的环境下执行）。

| 组 | 变异（改了什么） | 结果（红/绿） | 关键摘录 |
|---|---|---|---|
| **M1** | `sendToSender` 去掉 `isDestroyed()` 检查与 `try/catch`，改为直接 `sender.send(channel, payload); return true;` | 单测 **8 pass / 1 fail**；真实 Electron **2/2 pass（2707ms / 2632ms）** | 单测用例 3「sender 未发 destroyed 但 isDestroyed 为真…」：`AssertionError: Got unwanted exception "Object has been destroyed"`，栈 `shell/main.mjs:516:10 sendToSender` ← `sub.onMessage`。集成测试仍绿 → 生命周期清理先摘监听，集成测试对 `sendToSender` 单独退化无判别力（N-2） |
| **M1b** | 只去掉 `sendToSender` 的 `try/catch`，保留 `isDestroyed()` 检查 | 单测 **9/9 pass** | 无测试失败 → 竞态 `try/catch` 分支无覆盖（N-3） |
| **M2** | 去掉 `window.on('closed')` 里的 `cleanupSender(contents)`（`shell/main.mjs:700`） | 单测 **8 pass / 1 fail** | 用例 5「窗口 closed 时清理该窗口 webContents 上的全部订阅」失败 |
| **M3** | 去掉 `sender.on?.('destroyed', bucket.onDestroyed)`（`shell/main.mjs:632`） | 单测 **7 pass / 2 fail** | 用例 2「sender destroyed 后 message/close 不 send、不抛，订阅被摘掉」、用例 4「events + 多条 stream 订阅在 webContents destroyed 时全部 close 并摘监听」失败 |
| **M4** | 去掉同通道重复订阅替换块（`shell/main.mjs:787-792`） | 单测 **8 pass / 1 fail** | 用例 7「重复订阅同一通道替换旧连接；不同流互不影响」失败 |
| **M5** | 去掉 `app.on?.('before-quit', cleanupAllSubscriptions)`（`shell/main.mjs:636`） | 单测 **8 pass / 1 fail** | 用例 6「before-quit 时清理全部订阅」失败 |
| **M6** | 去掉 `sender.on?.('did-start-navigation', bucket.onNavigate)`（`shell/main.mjs:633`） | 单测 **8 pass / 1 fail** | 用例 8「主 frame 重载清理旧订阅，重订阅后正常；同文档/子 frame 导航不误清」失败 |
| **M7** | 真实 Electron 基线行为：保留 `SKYLIGHT_SHELL_NO_AUTOSTART` / `launchHost` 注入缝，把 `skylight:subscribe` 回调改回基线行为（直接 `event.sender.send`，不做 `trackSender`/`releaseSubscription`） | 第 1 次：**1 fail / 1 pass**（message 红、close 2906ms 绿）；第 2 次：**2 fail**（message 14271ms 超时、close 14336ms 超时） | message 红：`[fixture] uncaughtExceptionMonitor TypeError: Object has been destroyed at WebContents.send ... shell/main.mjs:800:58 ... shell/bridge.mjs:65:62 / :105:5`，断言「关窗后 Electron 应自然退出，不能挂住」失败；close 第 2 次同带 `uncaughtExceptionMonitor` 并超时。第 1 次 close 绿说明基线行为下 close 场景存在时序 flake（进程可能先于迟到关闭帧退出，且断言 `closedByHost === true` 在 triggerLate 入口即置真）→ N-2 |

恢复后核对：

```text
$ git status --short          # 空
$ git rev-parse HEAD          # 1fdf809a115381768b89e1a6495718d9271e36be
$ ps / tasklist 查 electron.exe   # 无残留
$ ls <Windows Temp>/skylight-close-electron-*   # 无残留
```

> 说明：未把 `shell/main.mjs` 整文件换回 `24a434d` 跑真实 Electron——基线没有 `SKYLIGHT_SHELL_NO_AUTOSTART` 门，import 会按生产入口自启并可能去发现/拉起真实主机，违反「不得连真实主机管道、不得拉真主机」边界。M7 在保留注入缝的前提下逐字还原基线订阅行为（直接 `sender.send`、无生命周期清理），等效覆盖基线根因路径。

## 6. 独立全量测试数字

命令（medaka worktree，`review-close-crash-probe` @ `1fdf809`，工作树干净）：

```bash
export GIT_DIR=/mnt/c/Users/Administrator/Documents/projects/dsh-io-workbench/.git/worktrees/medaka
export GIT_WORK_TREE=/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/medaka
npm test
```

结果（日志末尾）：

```text
ℹ tests 1680
ℹ suites 0
ℹ pass 1660
ℹ fail 10
ℹ cancelled 0
ℹ skipped 10
ℹ todo 0
ℹ duration_ms 292722.125258
NPM_EXIT=1
```

对账：

| 项目 | 基线 `24a434d` | 本分支 `1fdf809` | 差异 |
|---|---|---|---|
| tests | 1669 | 1680 | +11（新增 9 单测 + 2 真实 Electron） |
| pass | 1649 | 1660 | +11 |
| fail | 10 | 10 | 0 |
| skipped | 10 | 10 | 0 |

10 条失败与基线环境失败逐条同批，无新增失败：

- `test/ensure-electron.test.mjs` 4 条（:59 / :66 / :75 / :89，日志行 1757/1790/1811/1832）
- `test/host-composition.test.mjs` 2 条（:161 / :305，日志行 1853/1868）
- `test/serial-cli-launcher.test.mjs` 2 条（:296 / :677，日志行 1923/1947）
- `test/intermittent-tools.test.mjs` 1 条（:95，日志行 1886）
- `test/ssh-profile-client.test.mjs` 1 条（:117，日志行 1967）

新增 11 条在本次全量中全部通过：

- 9 条单测：`test/shell-close-cleanup.test.mjs`（日志行 1256–1264，`✔` 9/9，单条 2–6ms）
- 2 条真实 Electron：`test/shell-close-electron.test.mjs`（日志行 1265–1266，`✔` 2762.8ms / 2888.8ms）

已知 flake `test/client.test.mjs:727`、`test/shell-mount.test.mjs:124` 本次未触发；`test/encoding.test.mjs` 未假红（已导出 `GIT_DIR`/`GIT_WORK_TREE`）。全量运行后检查无残留 `electron.exe`、无残留 `skylight-close-electron-*` 临时目录；`git status --short` 为空。

## 7. 对自测记录中未验证项的评价

自测记录 §7 主动列出了 5 项未验证面，披露总体诚实、与评审独立发现基本一致；逐项评价：

1. **未重打/未实测本机已安装的 `Skylight.exe`**（自测记录 §7 第 1 条）——如实披露，且符合任务禁止项。真实 Electron 集成测试用仓库内 `node_modules/electron/dist/electron.exe` + 临时目录 fixture，覆盖真实 `shell/main.mjs`、真实 `BrowserWindow`、生产 preload、真实 `ws` 与 `skylight:subscribe` 路径，但不等于安装版二进制（打包/asar/安装路径/签名差异未覆盖）。**评价：可接受的剩余风险，不阻断**；合入后需由发布工人重打安装包，在真实 Windows 桌面人工点 × 验收。本评审受同一禁止项约束，也未做安装版实测。
2. **真实主机进程的收工流程未在集成测试里跑**（§7 第 2 条）——假主机只模拟「`host.shutdown` 回执后、窗口销毁期间仍有迟到帧/关闭连接」，覆盖了根因触发点；真实主机收工时序若更长或不同（多订阅、更晚关 WS），修复侧的 `sendToSender` + 生命周期收尾仍成立，但 `host.shutdown` → 事件流关闭的真实联调仍是空白。**评价：可接受，不阻断**；建议合入后在真机用真实主机做一次「点 × → 任务管理器确认 host 退出」的快速验收。
3. **真实 Electron 里的页面重载未做集成测试**（§7 第 3 条）——重载/重复订阅清理由假 electron 单测覆盖（`did-start-navigation` 主 frame 清理、重订阅不串台、同文档/子 frame 不误清，用例 7/8 与 M4/M6 验证）；Electron 44 的 `details.isSameDocument`/`isMainFrame` 已由类型定义核对，但未在真实 Electron 里触发 reload 验证；旧签名兼容分支不可达（N-1）。**评价：不阻断，属可补测项**；后续可补一条真实 Electron 重载用例（成本低）。
4. **多窗口/多 sender 未做真实 Electron 测试**（§7 第 4 条）——单测覆盖同一 sender 上 events + 多条 stream、重复订阅同通道、不同流互不影响；`subscriptionsBySender` 以 sender 为键天然支持多 sender；生产当前单窗口。**评价：不阻断，生产单窗口下风险低**。
5. **非 WSL Windows 路径分支未实测**（§7 第 5 条）——`test/shell-close-electron.test.mjs:37-49` 的 `isWsl` 分支仅在 WSL 验证；非 WSL 分支逻辑简单（`tmpdir()` / `pathToFileURL` 直通）。**评价：不阻断**，在原生 Windows 环境跑一次 `node --test test/shell-close-electron.test.mjs` 即可确认。

另需补充披露的两点（不影响结论，已列 N-1/N-2）：自测记录 §5.1 基线红证写「2 fail」，但独立复跑发现 close 场景在基线行为下存在时序 flake（一次绿一次红）；§2.2 称 `did-start-navigation`「同时兼容旧签名第 4 参」，实际旧签名分支不可达。自测记录 §5.1「真实 Electron 测试稳定落在窗口已销毁、进程还没退出窗口」在修复后成立，但在基线 buggy 代码下 close 场景仍可能因进程先退出而假绿。
