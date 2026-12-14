# U41 自测记录：DSH 桌面插件在 dsh 0.3.0-rc.1 下的激活兼容

## 结论

- 激活失败根因已修：`registerSerialLogStream` / `registerSshTerminalStream` 不再在注册期要求
  `connection.admitConnection`；升级准入收成一处 `host/stream.js#admitUpgrade`，同时支持
  0.2.x 的「插件准入」与 0.3.x 的「框架准入 + 第 4 个 peer 参数」。
- 0.3.0 其余公开接缝（Fetch 路由、xterm 静态资源、tool 注册、credentials、sessions、cordis
  effect/inject）逐项核对，**无需再改**；结论与证据见下文。
- 新增/扩充用例覆盖两种准入形态、401/403、release 恰好一次、真 WebSocket 集成；
  4 条变异全部红证，还原后字节一致。
- `npm test`（Windows，权威口径，评审返工后实跑两轮）：两轮均 **tests 1484 / pass 1479 / fail 0 / skipped 5**，exit 0。

## 环境与事实

| 项 | 值 |
| --- | --- |
| 工作区 | `u41-dsh030` worktree，分支 `u41-dsh030` |
| 基线 | `main` = HEAD = `08a66ce`（开工前 `git merge-base main HEAD` 为 HEAD 本身） |
| 桌面端 dsh | **0.3.0-rc.1**，位于 `E:\Program Files\BaiduNetdisk\deepseek\resources\app.asar` |
| CLI dsh | **0.2.2-rc.5**，位于 `C:\Users\Administrator\AppData\Roaming\npm\node_modules\@deepseek-ai\dsh` |
| 报错 | `dsh: warning: 1 entry did not activate serial-log (@local/dsh-serial-log): TypeError: registerSerialLogStream requires connection.admitConnection` |

0.3.0 源码是从 asar 里只读解析出来的（未把任何 dsh 代码复制进仓库）：

- 解析 asar 头（`UInt32LE(4)` 为 pickle 大小、`UInt32LE(12)` 为 JSON 大小，JSON 从偏移 16 开始，
  数据区从 `8 + pickle 大小` 开始），抽出
  `dsh/node_modules/@deepseek-ai/dsh-host-webserver/lib/index.js`、
  `dsh-host-webserver/README.md`、`dsh-client-connection/lib/index.js`、
  `dsh-client-connection/README.md`、`dsh/package.json` 等文件核对。

### 两个版本的准入差异（已实测确认）

| 事实 | 0.2.2-rc.5 | 0.3.0-rc.1 |
| --- | --- | --- |
| `webServer.registerUpgrade(route)` | `{ path, handler }`，`host-webserver/lib/index.js:389` | `{ path, handler, auth? }`，同文件 `:392` |
| upgrade handler 调用形状 | `route.handler(req, socket, head)`，`:535` | `route.handler(req, socket, head, admission.peer)`，`:606` |
| 框架准入 | 无；插件自己调 `connection.admitConnection(request)` | 框架先 `authorize({...}, route.auth)`，拒绝在进 handler 前回 401/403/503 并关闭；默认 `auth` 为 `"required"`（`authPolicy` 返回 `auth ?? "required"`） |
| `connection.admitConnection` | 存在（`dsh-client-connection/lib/index.js:756`） | **0 次出现**；改为构造时注册 `ctx.on("webserver/authorize", ...)`（`:385`） |
| Peer / socket 生命周期 | 插件拿到 `{ peer, release }`，release 挂 socket close，撤销 socket 所有权 | 框架/Provider 拥有 Peer；Connection README 明确「keeps no Peer lookup table or socket claims」 |

结论：0.3.x 下 handler 能进来就说明框架已准入；插件再调 `admitConnection` 既不存在，也不该
再 `release`（重复释放会提前 dispose 别人的 Peer）。

## 改动点

只改插件侧两个流文件与其测试，`index.js` 无需改动（`ctx.connection` 仍用于 fetch 注册）。

### `host/stream.js`

- 新增并导出 `admitUpgrade({ connection, request, socket, hasPeerArgument, name })`（`:85`）：
  - `connection.admitConnection` 是函数 → 走 0.2.x 路径：`await admit.call(connection, request)`；
    `{ rejection }` → 401/403 并 `rejectUpgrade`；允许 → release 挂 `socket.once('close')`，
    带幂等守卫（socket close 与 ws close 都会调，实际只释放一次）。
  - 不是函数、但 handler 收到第 4 个参数位 → 0.3.x 框架准入：不再准入、不再 release，
    返回 `{ release: null }`。**只认参数位，不检查 peer 的值**（anonymous 路由允许 peer 为
    `undefined`）。
  - 两者都拿不到 → `TypeError: <name> requires connection.admitConnection (dsh 0.2.x) or a
    fourth peer argument from webServer.registerUpgrade (dsh 0.3.x)`。
  - 中文注释写清两种 dsh 版本的差异与为什么这样兼容。
- `rejectUpgrade` 改为导出（SSH 流复用，删除第二份拷贝）。
- `registerSerialLogStream` 删除注册期的 `admitConnection` 必填检查；handler 改为
  `(request, socket, head, ...peerArguments)`，用 rest 长度判断第 4 个参数位（`:170`）。
- `release()` 调用点改为 `release?.()`。

### `host/ssh-terminal-stream.js`

- `import { admitUpgrade, rejectUpgrade } from './stream.js'`（`:4`），删除本地 `rejectUpgrade`
  与整段准入拷贝；handler 同样用 rest 判断 peer 参数位（`:129`）。行为与串口流完全一致。

### 测试

- `test/stream.test.mjs`（原 5 + 新 6）：
  - 0.2.x：允许升级 + release 在「原始 socket close」时调用一次，随后 ws close 再调仍只算一次；
    401、403（含 `admitConnection` 抛错 → 403）。
  - 0.3.x：`connection` 只有 `fetch`、无 `admitConnection`，以 `(req, socket, head, peer)`
    调用 → 正常升级、不 release；第 4 参为 `undefined` 也放行。
  - 两者都没有 → 清晰 TypeError。
- `test/ssh-terminal-stream.test.mjs`（原 4 + 新 5）：同型覆盖 403、release 恰好一次、
  0.3.x 带 peer / 无 peer、双缺失 TypeError。
- `test/dsh-030-compat.test.mjs`（新 3，真对象）：
  1. `index.js#apply` 在 0.3.x 形状的 ctx（`connection` 无 `admitConnection`）下不抛错，
     仍注册两条升级流与全部 Fetch 路由——直接复现并锁住本次激活故障；
  2. 真 `node:http` + 真 `ws` `WebSocketServer` + 真 socket：复刻 0.3.0「框架先准入、
     第 4 参传 peer」的调用形状，客户端收到 snapshot；
  3. 框架在进 handler 前回 403 时，插件订阅计数为 0（拒绝不再由插件处理）。

## 变异红证（`scripts/u41-mutations.mjs`）

每条变异改 `host/stream.js`，跑
`test/stream.test.mjs test/ssh-terminal-stream.test.mjs test/dsh-030-compat.test.mjs`，
结束后按字节还原并复跑。

| 变异 | 结果 |
| --- | --- |
| M1 把「有没有 admitConnection」判断改坏（0.2.x 分支永不进入） | RED，fail=14 |
| M2 把 peer 第四参判断改坏（0.3.x 分支永不进入） | RED，fail=5 |
| M3 release 漏调（不挂原始 socket close） | RED，fail=2 |
| M4 release 双调（去掉幂等守卫） | RED，fail=2 |
| 还原后 | GREEN（0 fail），**字节一致：是** |

## 0.3.0 其余接缝核对结论

| 接缝 | 0.3.0 公开 API 核对 | 结论 |
| --- | --- | --- |
| `ctx.connection.fetch.register(route)`（index.js:141） | 0.3.0 与 0.2.2 的 `get fetch()`、`registerFetchRoute`、`assertFetchRoute` 逐字一致（路径、`methods`、`requestBody`、`fetch` 字段相同） | 兼容，无需改 |
| `ctx.webServer.register({ kind: 'exact', path, resource })`（xterm 资源） | 0.3.0 `register` 仍接受 exact + resource，`serveResource` 只放行 GET/HEAD 并调用 `resource(Request, peer)` | 兼容。注意 0.3.0 给路由加了默认 `auth: "required"`（0.2.2 的 webserver 层没有该检查）；桌面渲染器以已认证同源 Peer 请求，ESM/CSS 同源加载自带凭据，无需改 |
| tool 注册（`ctx.inject(['tools'])` + `tools.register(tool)`） | 0.3.0 `ToolRegistry.register` 仍接受同一 ToolDefinition；`assertToolDefinition` 只要求 `name`、`output {schema, render}`、合法 `timeoutMs`（与 0.2.2 相同）；四个工具均已带 `output.render` | 兼容，无需改 |
| `ctx.credentials`（readRecord/modifyRecord/deleteRecord/listRecords） | 0.3.0 README 与 lib 仍是同一组方法、`{ kind, payload }` 记录形状 | 兼容，无需改 |
| `ctx.sessions.get/list`、`session.header.cwd` | 0.3.0 provider 为 `dsh-session-store`，`get(id)`/`list()` 与 0.2.2 相同；header 校验仍包含绝对路径 `cwd` | 兼容，无需改 |
| `ctx.effect` / `ctx.inject` / `inject` 服务名 | 0.3.0 仍由 cordis 4.2 提供同名能力，服务名 `connection` / `webServer` / `credentials` / `sessions` 不变 | 兼容，无需改 |
| 客户端注入包 | `@deepseek-ai/dsh-client-connection`、`-locale`、`-ui-layout`、`-ui-sidebar`、`-ui-sidebar-right` 在 0.3.0 asar 中均存在 | 兼容，无需改 |

结论：**唯一不兼容点是升级准入**，已按公开 API 适配；没有复制 dsh 代码，没有改协议、动作表或错误码。

## 评审返工（B1）

评审报告（`deliverables/U41-评审报告.md`，提交 `c844c9d`）的唯一阻塞 B1 事实：
`test/dsh-030-compat.test.mjs:74` 在用例体内 `await import('../index.js')`（Windows 实测约
358ms，含 serialport 等同步加载）；`--test-isolation=none` 下它与
`test/shell-mount.test.mjs` 的 60ms 计时窗口竞争，全量稳定红在 shell-mount `:124`
（`/events` socket `0 !== 1`）。评审在未修复的 HEAD 上两轮均为 `1484/1478/1/5`。

修法（只动允许文件内的一行 import）：把 `index.js` 提到测试文件顶层静态
`import * as mod from '../index.js'`，用中文注释写明「native 依赖必须在测试开始前加载，
否则会抢占其他文件的计时窗口」；用例体内不再动态 import，所有断言与用例内容未改。

返工后验证：

- 最小复现对 `node --test --test-isolation=none test/dsh-030-compat.test.mjs test/shell-mount.test.mjs`
  （Windows）连跑 **3 轮**：每轮 `tests 4 / pass 4 / fail 0`，exit 0。
- 全量 `npm test` 两轮（Windows Node v24.15.0 / npm 11.12.1）：

| 轮次 | exit code | tests | pass | fail | skipped | 失败项 |
| --- | --- | --- | --- | --- | --- | --- |
| 第 1 轮 | **0** | 1484 | 1479 | 0 | 5 | 无 |
| 第 2 轮 | **0** | 1484 | 1479 | 0 | 5 | 无 |

两轮均未出现 `@real-device`（COM20 枚举无回环）或 `client.test.mjs` burst-repaint 计时抖动；
skipped 5 为无真串口/平台条件跳过。以上数字为返工后本机实跑，未照抄返工前的记录。

## `npm test` 结果

权威口径（Windows Node，与用户桌面环境一致），即上节返工后两轮实跑的汇总：

```
ℹ tests 1484
ℹ pass 1479
ℹ fail 0
ℹ cancelled 0
ℹ skipped 5
ℹ todo 0
```

> 说明：本 worktree 也可以从 WSL 侧跑测试，但该环境会额外报 9 条**与本次改动无关**的失败：
> 3 条 `.gitattributes` 用例（WSL 下 `.git` 指向 Windows 路径，`git` 退出 128；设置
> `GIT_DIR`/`GIT_WORK_TREE` 后全绿）、2 条 host-composition（Linux 无 `udevadm`）、
> 2 条 serial-cli 的 TEMP 路径断言（按 Windows 路径语义写）、1 条 shell-mount（Electron/窗口
> 环境）、1 条 stream-gap 计时抖动（复跑通过）。在 `/tmp` 用 `git archive 08a66ce` 的干净树
> 复跑相关文件，5 条非计时失败同样出现，确认是环境既有问题，不是本次改动引入。

## 重启 DeepSeek Harness 后的验证步骤（协调人执行；本次未重启用户桌面端）

1. 确认桌面端加载的是本次提交后的插件（本地插件目录/profile 指向本 worktree 或已安装版本）。
2. 完全退出并重启 DeepSeek Harness。
3. 看启动日志/主进程控制台：不再出现
   `dsh: warning: 1 entry did not activate serial-log (@local/dsh-serial-log): TypeError: registerSerialLogStream requires connection.admitConnection`。
4. 打开 Serial Log 面板：能列出串口、打开/关闭会话；DevTools → Network → WS 里
   `/serialLog/stream?...` 返回 **101**。
5. 打开 SSH 终端（可连测试主机）：`/serialLog/ssh/terminal/stream?...` 返回 **101**，
   终端有回显。
6. 若仍不激活：抓 `dsh: warning: ... did not activate serial-log (...)` 的完整错误；
   新代码只会在「既无 `connection.admitConnection`、handler 又收不到第 4 个参数位」时抛
   `TypeError: ... requires connection.admitConnection (dsh 0.2.x) or a fourth peer argument ...`。

## 残留风险

- 真机桌面端尚未由本任务重启验证（按任务要求不重启用户桌面端）；上面的步骤需协调人执行。
- 0.3.x 判定依赖「handler 第 4 个参数位」。0.2.2/0.3.0 的实际调用形状分别稳定为 3/4 个参数；
  若未来版本在仍要求插件准入的同时多传一个非 peer 参数，会被误判为框架准入。代码注释已写明
  该契约，升级 dsh 时需要复核 `route.handler` 的调用点。
- 0.3.0 的静态资源路由默认要求认证 Peer。桌面渲染器是同源已认证访问，本插件不额外声明
  `auth`；若未来出现无凭据的同源加载（例如非浏览器客户端直接 GET 资源），会被 401/403。
  这是 0.3.0 框架策略，不是本插件新增行为。
- `release` 在 0.3.x 不再由插件调用：Peer 生命周期归框架/Provider（0.3.0 Connection README
  明确不再持有 socket claim）；若未来某版本重新引入插件侧 release 语义，需要重新核对。
