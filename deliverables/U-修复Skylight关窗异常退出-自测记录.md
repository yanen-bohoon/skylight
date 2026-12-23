# 修复 Skylight 关窗异常退出 · 自测记录

- 任务卡：item 87（Orca task `task_d06138e88c1a`，dispatch `ctx_12c81363fa13`，worker `orca_session_id:f3756afe-2f29-47a4-b962-68cea4d396ff`）
- 分支：`fix-close-crash`
- 基点：`main` @ `24a434d5eb701f32cd538e820d98350ded2cb4b2`
- 环境：WSL2 + Node v24.15.0 + Electron 44.12.2（Windows 版 `node_modules/electron/dist/electron.exe`，WSL interop 启动）
- 隔离声明：真实 Electron 测试全程使用临时目录 + `--user-data-dir=<临时目录>/ud` + fixture 内 `app.setPath('appData', <临时目录>)`；未连接真实 `\\.\pipe\skylight.*` 主机，未拉起真实主机进程，未读写真实 `%APPDATA%`，未触碰已安装 `Skylight.exe`、DSH、Orca、`wrasse`/`packaging` 工作区。

## 1. 根因

### 1.1 结论

`shell/main.mjs` 的 `skylight:subscribe` 处理器为每条订阅连一条主机 WS（`carrier.socket`），并把 `message`/`close` 监听直接写成：

```js
// 基线 24a434d shell/main.mjs:676-677
carrier.socket.addEventListener('message', (frame) => event.sender.send(channel, frame.data));
carrier.socket.addEventListener('close', (frame) => event.sender.send(channel, { close: true, code: frame.code }));
```

这两个监听有两个问题：

1. **发送前不检查 sender 是否还活着**：窗口关闭/销毁后 `WebContents.send` 会同步抛 `TypeError: Object has been destroyed`；主进程没有窗口级异常兜底，一抛就触发未捕获异常（安装版表现为错误对话框），并拖住进程退出。
2. **订阅生命周期没有跟随渲染层**：`carrier.socket` 的监听和连接从未在 webContents destroyed、窗口 closed、页面重载、应用退出或同一通道重复订阅时清理；窗口销毁后主机迟到的帧/关闭帧仍会打到已销毁的 sender 上，订阅连接也继续占用主机事件流。

关闭流程本身（`window.on('close')` → 调 `host.shutdown` → 放行关闭）在基线里工作正常；问题只出在关闭/退出期间主机事件流上的迟到回调。

### 1.2 真实 Electron 复现时间线（基线 `24a434d`）

一次性探针脚本 `.repro-close.mjs`（未入库，已删除）在真实 `electron.exe` 里动态 import `shell/main.mjs`、注入指向本机临时假主机的 `launchHost`，假主机在收到 `host.shutdown` 回执后推迟到帧/关闭连接。基线实测：

| 相对时间 | 事件 |
|---|---|
| 312ms | fixture `shell-created` |
| 344ms | `window-hooked` |
| 889ms | `did-finish-load` |
| — | 渲染层经生产 preload 发 `skylight:subscribe`，假主机收到 `/events?shellPid=...&window=open&client=shell&since=0&token=...` WS 连接 |
| 1055ms | `ready-to-show` |
| 1427ms | fixture 看到 `close.signal`，调用 `win.close()` |
| 1428ms | `window-close-event`（第一次，进入生产 close 处理器） |
| 1797468613253 | 假主机收到 `/rpc host.shutdown` |
| 1432ms | `window-close-event`（第二次，放行关闭） |
| 1797468613270 | 假主机在 `host.shutdown` 回执后推迟到事件帧 `push-after-close` |
| 1450ms（1797468613273） | `webcontents-destroyed` |
| 1797468613287 | 假主机开始关闭事件连接 |
| 1469ms | `window-closed-event`、`before-quit`、`will-quit`、`quit` |
| 1496ms（1797468613319） | `uncaughtExceptionMonitor TypeError: Object has been destroyed at WebContents.send`；栈顶 `shell/main.mjs:682:72`（基线原始行 676/677，探针新增注入缝后整体下移 6 行），经 `shell/bridge.mjs:65/105` 的 `carrier.socket` `message` 监听进入 |
| 1797468613391 | 假主机看到 `/events` `ws-close code=1006` |
| 12000ms | 进程仍不退出，探针超时 `{"timeout":true}` |

同一基线行为在入库的真实 Electron 集成测试（只保留测试注入缝，见 §2.5）里两个场景都复现了：

- `message` 场景：`webcontents-destroyed` 1229ms → `uncaughtExceptionMonitor` 1294ms，`shell/main.mjs:682:72`（`message` 监听）→ 进程挂住超时。
- `close` 场景：`webcontents-destroyed` 865ms → `uncaughtExceptionMonitor` 996ms，`shell/main.mjs:683:70`（`close` 监听，经 `bridge.mjs:113`）→ 进程挂住超时。

### 1.3 修复后真实 Electron 实测

同一探针恢复修复后：

- `webcontents-destroyed` 1198ms 后，假主机立即看到 `/events` `ws-close code=1005`（1797468759055）——来自订阅收尾主动 close。
- `window-closed-event` 1220ms，`before-quit`/`will-quit`/`quit` 1220–1221ms。
- Electron 结果 `{"code":0,"signal":null}`（1797468759278），无 `uncaughtExceptionMonitor`，约 250ms 内干净退出。

## 2. 修复方案与为什么

### 2.1 发送前统一保护：`sendToSender`

在 `shell/main.mjs` 顶层新增：

```js
function sendToSender(sender, channel, payload) {
  if (sender === null || typeof sender !== 'object') return false;
  if (typeof sender.isDestroyed === 'function' && sender.isDestroyed() === true) return false;
  if (typeof sender.send !== 'function') return false;
  try {
    sender.send(channel, payload);
    return true;
  } catch {
    return false;
  }
}
```

为什么：`WebContents.send` 在销毁后是同步抛错，主进程没有窗口级兜底；先查 `isDestroyed` 覆盖绝大多数情况，`try/catch` 兜住「检查后到 send 之间刚好销毁」的竞态，返回布尔值让调用方知道该帧未送达（订阅处理器据此顺手收尾）。`skylight:events`、`skylight:stream:<sessionId>` 的 message/close 帧、窗口 `skylight:window` 帧、启动失败 `skylight:host-failed` 都统一走它。

### 2.2 订阅生命周期收尾

在 `createElectronShell` 内维护 `subscriptionsBySender`（按 sender 分组）及幂等收尾函数：

- `trackSender(sender)`：首次为某个 webContents 订阅时挂 `destroyed` 与 `did-start-navigation` 监听；同文档导航/子 frame 导航不清，主 frame 导航（重载）清掉旧订阅。`did-start-navigation` 按 Electron 44 的 `details.isSameDocument` / `details.isMainFrame` 判断；只有这两个字段**同时缺失**（旧签名的第一参 event 不带它们）才回退第 4 参 `isMainFrame`（item 88 N-1 修正：原写法把「第一参恒为对象」当成新签名，旧签名分支实际不可达）。
- `releaseSubscription(sub)`：从注册表摘除；该 sender 无订阅时摘掉 webContents 的 `destroyed`/`did-start-navigation` 监听；从 `carrier.socket` 摘掉 `message`/`close` 监听并 `close()` 连接。
- `cleanupSender(sender)` / `cleanupAllSubscriptions()`：分别供 webContents `destroyed`、窗口 `closed`、`before-quit` 使用；`cleanupSender` 幂等，窗口关闭与 webContents 销毁谁先到都能收干净。
- 窗口 `spawnShell` 里提前保存 `const contents = window.webContents`，因为窗口销毁后再访问 `window.webContents` 本身会抛；`window.on('closed')` 同时调 `cleanupSender(contents)`。
- `skylight:subscribe` 处理器：
  - `ready`、`request`、`event.sender` 校验；sender 已销毁直接 return。
  - 同一 sender + 同一 channel 只保留最新一条（页面重载后 preload 重新订阅时先断旧连接，避免旧订阅继续往新页面推帧/串台）。
  - message 帧经 `sendToSender`，返回 false 时立即 `releaseSubscription(sub)`，不让死订阅继续占着主机事件流。
  - close 帧仍先发 `{ close: true, code }`（正常路径语义不变），再 `releaseSubscription(sub)`。

为什么：订阅连接属于渲染层页面，页面销毁/重载/应用退出后必须主动断开并摘监听，否则主机事件流会泄漏，且旧连接会在窗口销毁后继续回调 `send`。

### 2.3 其它发送点核查

已检查 `shell/main.mjs` 全部 `send`/`webContents` 调用点：

| 调用点 | 处理 |
|---|---|
| `skylight:subscribe` 的 message/close 监听 | 改用 `sendToSender` + 订阅生命周期收尾 |
| `spawnShell` 的 `events.send`（承载 `skylight:window` 等） | 先查 `window.isDestroyed()`，再 `try` 取 `window.webContents`，走 `sendToSender` |
| `deliverHostFailure` 的 `webContents.send` | 改用 `sendToSender` |
| `createShellHost` 的 `shutdownHost`（发 `WINDOW_CHANNEL`） | 走 `liveWindow.events.send`，已被上面的 `events.send` 保护 |
| `ipcMain.handle('skylight:host' / 'skylight:events-query' / 'skylight:rpc')` | 通过返回值由 Electron 回渲染层，无直接 send |
| `WINDOW_COMMAND_CHANNEL`、`TITLEBAR_THEME_CHANNEL` | 只收渲染层命令，不往渲染层 send |
| `event.reply` | 全文件无调用 |

未改主机协议、通道名、错误码、存储根，也未改窗口关闭流程语义（× 仍 = 退出应用并结束主机，不弹确认；主机收工仍由既有 `host.shutdown` 流程负责）。

### 2.4 测试注入缝（生产不受影响）

- `SKYLIGHT_SHELL_NO_AUTOSTART=1`：真实 Electron fixture import `shell/main.mjs` 时阻止模块按生产入口自启，避免测试一加载就发现/拉起真实主机；生产（含打包版）不设该变量。
- `launchHost` 注入分支同样把 `{ ok: true }` 结果写入 `ready`：原实现只有默认 `ensureHost` 分支写 `ready`，注入时后续 `skylight:host`/`skylight:rpc`/`skylight:subscribe` 都因 `ready === null` 直接返回，真实 Electron 测试走不到生产订阅路径。
- `createElectronShell` 新增可选 `bridge = createHostBridge({})` 参数（默认行为与原 `createHostBridge({})` 一致），仅用于单测注入假 carrier/bridge。

### 2.5 真实 Electron 测试时序设计

假主机收到 `host.shutdown` 回执后不靠固定延迟猜窗口：fixture 在 `win.webContents` 的 `destroyed` 事件里向假主机发一个本机 HTTP 通知 `/fixture/webcontents-destroyed`，假主机收到后再推迟到事件帧（`message` 场景）或关闭事件 WS（`close` 场景），从而稳定落在「窗口已销毁、进程还没退出」的窗口里。测试结束用 `taskkill.exe` 仅清理命令行包含本测试临时目录的 `electron.exe`，并删除临时目录。

## 3. 修改文件

| 文件 | 变更 | 行数 |
|---|---|---|
| `shell/main.mjs` | 修改 | +149 / -12（最终 888 行） |
| `test/shell-close-cleanup.test.mjs` | 新增 | 303 行（9 条单测） |
| `test/shell-close-electron.test.mjs` | 新增 | 343 行（2 条真实 Electron 集成测试） |
| `deliverables/U-修复Skylight关窗异常退出-自测记录.md` | 新增 | 本记录 |

新增测试合计 **11 条**（9 单测 + 2 真实 Electron）。临时探针 `.repro-close.mjs` 已删除，未入库。

## 4. 单元测试（假 electron + 假 sender/bridge/carrier）

测试文件 `test/shell-close-cleanup.test.mjs`，全部走真实 `createElectronShell` 注册的 `skylight:subscribe` 处理器，不是平行 helper：

1. `sender 存活：events 与 stream 的 message/close 帧照常送达`
2. `sender destroyed 后 message/close 不 send、不抛，订阅被摘掉`
3. `sender 未发 destroyed 但 isDestroyed 为真：帧到达时不 send 并顺手收尾`
4. `events + 多条 stream 订阅在 webContents destroyed 时全部 close 并摘监听`
5. `窗口 closed 时清理该窗口 webContents 上的全部订阅`
6. `before-quit 时清理全部订阅`
7. `重复订阅同一通道替换旧连接；不同流互不影响`
8. `主 frame 重载清理旧订阅，重订阅后正常；同文档/子 frame 导航不误清`
9. `窗口事件发送在窗口销毁后不抛错（同一 send helper）`

假 sender 在 `destroyed` 后 `send` 同步抛 `TypeError('Object has been destroyed')`，与真实 Electron 行为一致。

### 4.1 变异红证（回滚修复逻辑，仅保留测试注入缝）

临时把 `shell/main.mjs` 换回基线 `24a434d` 行为（只保留 §2.4 的注入缝），运行：

```text
node --test test/shell-close-cleanup.test.mjs
→ 9 fail / 0 pass，exit 1
```

摘录：

```text
✖ sender 存活：events 与 stream 的 message/close 帧照常送达
  AssertionError: carrier.socket 应被 close (0 !== 1)
✖ sender destroyed 后 message/close 不 send、不抛，订阅被摘掉
  AssertionError: carrier.socket 应被 close (0 !== 1)
✖ sender 未发 destroyed 但 isDestroyed 为真：帧到达时不 send 并顺手收尾
  AssertionError [ERR_ASSERTION]: Got unwanted exception.
  Actual message: "Object has been destroyed"
    at Object.send (test/shell-close-cleanup.test.mjs:25:35)
    at shell/main.mjs:682:72
    at Object.emit (test/shell-close-cleanup.test.mjs:55:66)
✖ events + 多条 stream 订阅在 webContents destroyed 时全部 close 并摘监听
  AssertionError: carrier.socket 应被 close (0 !== 1)
✖ 窗口 closed 时清理该窗口 webContents 上的全部订阅
  AssertionError: carrier.socket 应被 close (0 !== 1)
✖ before-quit 时清理全部订阅
  AssertionError: carrier.socket 应被 close (0 !== 1)
✖ 重复订阅同一通道替换旧连接；不同流互不影响
  AssertionError: carrier.socket 应被 close (0 !== 1)
✖ 主 frame 重载清理旧订阅，重订阅后正常；同文档/子 frame 导航不误清
  AssertionError: carrier.socket 应被 close (0 !== 1)
✖ 窗口事件发送在窗口销毁后不抛错（同一 send helper）
  AssertionError: Expected values to be strictly equal: undefined !== true
```

### 4.2 恢复修复后（绿）

```text
node --test test/shell-close-cleanup.test.mjs
✔ 9 条全部通过
ℹ tests 9 / pass 9 / fail 0 / duration_ms 555.592502
```

## 5. 真实 Electron 集成测试

测试文件 `test/shell-close-electron.test.mjs`（`npm test` 会自动跑到；未装 Electron 时 skip）：

- 真实 `electron.exe` + 真实 `BrowserWindow` + 真实 `ws`。
- fixture 在 Electron 主进程里 `await import(shell/main.mjs)`，`SKYLIGHT_SHELL_NO_AUTOSTART=1` 关自启，注入 `launchHost` 指向本机 `127.0.0.1` 临时端口的假主机（HTTP `/health`、`/rpc`，WS `/events`）。
- `--user-data-dir=<temp>/ud`，fixture 内 `app.setPath('appData', <temp>/appdata)`。
- 渲染层走生产 preload → `skylight:subscribe` 连假主机 `/events`；假主机确认收到 `/events` 连接后推正常事件，再写 `close.signal` 触发 fixture `win.close()`。
- 关窗时走生产 `host.shutdown`；假主机回执后等 fixture 的 `/fixture/webcontents-destroyed` 通知，再推迟到事件帧（`message` 场景）或关闭 WS（`close` 场景）。
- 断言：Electron exit 0、无超时、stdout/stderr 无 `Object has been destroyed`、stdout 无 `uncaughtExceptionMonitor`、假主机收到 `/events`、调用过 `host.shutdown`、假主机发出迟到帧/关连接、fixture 日志含 `did-finish-load`/`webcontents-destroyed`/`window-closed-event`、无 `[fixture] fatal`/`preload-error`。

### 5.1 变异红证（基线行为 + 测试注入缝）

```text
node --test test/shell-close-electron.test.mjs
✖ real Electron: 关窗后主机迟到的 事件帧 不抛 Object has been destroyed 且进程干净退出 (14054.77032ms)
✖ real Electron: 关窗后主机迟到的 关闭帧 不抛 Object has been destroyed 且进程干净退出 (15353.823631ms)
ℹ tests 2 / pass 0 / fail 2 / exit 1
```

`message` 场景摘录：

```text
[fixture] 1216ms close-signal-seen
[fixture] 1229ms webcontents-destroyed
[fixture] 1260ms window-closed-event / before-quit / will-quit / quit
[fixture] 1294ms uncaughtExceptionMonitor TypeError: Object has been destroyed
    at WebContents.send (node:electron/js2c/browser_init:1:95065)
    at shell/main.mjs:682:72
    at emit (shell/bridge.mjs:65:62)
    at WebSocket.<anonymous> (shell/bridge.mjs:105:5)
AssertionError: 关窗后 Electron 应自然退出，不能挂住
```

`close` 场景摘录：

```text
[fixture] 817ms close-signal-seen
[fixture] 865ms webcontents-destroyed
[fixture] 955ms window-closed-event / before-quit / will-quit / quit
[fixture] 996ms uncaughtExceptionMonitor TypeError: Object has been destroyed
    at WebContents.send (node:electron/js2c/browser_init:1:95065)
    at shell/main.mjs:683:70
    at emit (shell/bridge.mjs:65:62)
    at WebSocket.<anonymous> (shell/bridge.mjs:113:5)
AssertionError: 关窗后 Electron 应自然退出，不能挂住
```

红证运行后确认无残留 `electron.exe`、无残留 `skylight-close-electron-*` 临时目录（清理路径已验证）。

> item 88（N-2）补记：本节当时的 close 场景红证是一次性的；复核发现基线行为下该场景存在时序 flake——进程可能先于迟到关闭帧退出，测试因此假绿（评审报告 §5 M7 第二次复跑即一绿一红）。`test/shell-close-electron.test.mjs` 已收紧：关窗后 `window-all-closed` 保持进程存活，假主机把迟到帧/关闭连接全部发完并回执、主进程再跑一个事件循环窗口，fixture 才 `app.quit()`；并断言 `late-confirmed`/`quit-after-late` 日志与假主机的 `lateCompleted`。本节的 `message`/`close` 两段红证在新夹具下仍可由基线订阅行为复现。

### 5.2 恢复修复后（绿）

```text
node --test test/shell-close-electron.test.mjs
✔ real Electron: 关窗后主机迟到的 事件帧 不抛 Object has been destroyed 且进程干净退出 (2311.72251ms)
✔ real Electron: 关窗后主机迟到的 关闭帧 不抛 Object has been destroyed 且进程干净退出 (2430.760511ms)
ℹ tests 2 / pass 2 / fail 0 / duration_ms 5117.552123
```

全量 `npm test` 中这两条也实际执行并通过（2863ms / 3002ms）。运行后确认无残留 `electron.exe`、无残留临时目录。

## 6. 全量 `npm test` 结果与基线对账

命令（WSL worktree 下规避 `test/encoding.test.mjs` 的 `.git` Windows 路径假红）：

```bash
export GIT_DIR=/mnt/c/Users/Administrator/Documents/projects/dsh-io-workbench/.git/worktrees/scoter
export GIT_WORK_TREE=/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/scoter
npm test
```

结果：

```text
ℹ tests 1680
ℹ suites 0
ℹ pass 1660
ℹ fail 10
ℹ cancelled 0
ℹ skipped 10
ℹ todo 0
ℹ duration_ms 279704.438727
```

对账：

| 项目 | 基线 `24a434d` | 本分支 | 差异 |
|---|---|---|---|
| tests | 1669 | 1680 | +11（新增 9 单测 + 2 真实 Electron） |
| pass | 1649 | 1660 | +11 |
| fail | 10 | 10 | 0 |
| skipped | 10 | 10 | 0 |

本次 10 条失败与基线环境失败完全一致，无新增失败：

- `test/ensure-electron.test.mjs` 4 条（:59 / :66 / :75 / :89）
- `test/host-composition.test.mjs` 2 条（:161 / :305）
- `test/serial-cli-launcher.test.mjs` 2 条（:296 / :677）
- `test/intermittent-tools.test.mjs` 1 条（:95）
- `test/ssh-profile-client.test.mjs` 1 条（:117）

已知 flake `test/client.test.mjs:727`、`test/shell-mount.test.mjs:124` 本次未触发；设置 `GIT_DIR` 后 `test/encoding.test.mjs` 未假红。全量日志中新增 11 条测试均显示通过。

## 7. 未验证事项与遗留风险

- **未重打/未实测本机已安装的 `Skylight.exe`**：按任务禁止项未改已安装程序、未打安装包；真实 Electron 集成测试用的是仓库内 `node_modules/electron/dist/electron.exe` + 临时目录 fixture，覆盖生产 `shell/main.mjs`、真实 `BrowserWindow`、生产 preload 与 `skylight:subscribe` 路径，但不等于安装版二进制回归。修复合入后需由发布工人重打安装包，再在真实 Windows 桌面人工点 × 验收。
- **真实主机进程的收工流程未在集成测试里跑**：按任务要求未拉起真实主机、未改 `host.shutdown` 流程；假主机只模拟「回执后窗口销毁期间还有迟到帧/关连接」。真实主机收工时序若比测试模拟更长或不同，修复侧的 `sendToSender` 与生命周期收尾仍成立，但未做真实主机联调。
- **真实 Electron 里的页面重载未做集成测试**：重载/重复订阅清理由假 electron 单测覆盖（`did-start-navigation` 主 frame 清理、重订阅不串台、同文档/子 frame 不误清）；真实 Electron 集成测试只覆盖关窗场景。
- **多窗口/多 sender 未做真实 Electron 测试**：单测覆盖同一 sender 上 events + 多条 stream、重复订阅同通道、不同流互不影响；未构造多 BrowserWindow 真实场景。
- 真实 Electron 测试在 WSL 下通过 `wslpath`/PowerShell 定位并清理本测试临时目录对应的 Windows `electron.exe`；在非 WSL Windows 环境路径分支为直通，但本次仅在 WSL2 环境实测。
