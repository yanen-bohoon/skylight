# U-旧RPC死端点清理（item 86）红线评审报告

- 评审对象：`cleanup-dead-rpc` @ `cb39837`（`chore(rpc): 清理旧扁平 RPC 死端点与测试收口`）
- 基点（实测 merge-base）：`ae37c2c`（`git merge-base main cleanup-dead-rpc`）
- 评审分支：`review-dead-rpc`，自 `main` @ `ae37c2c` 检出
- 评审工作区：`/home/yanen/review-worktrees/dead-rpc`（Windows Orca 建的 worktree `.git` 是 Windows gitdir，WSL git 直接打开会报 `not a git repository`；按卡片允许的方式用 `git worktree add` 自建 WSL 路径工作区，未动原 worktree）
- 方法：只读代码 + 独立 grep + 独立全量测试（主/清理两棵工作区各一次）+ 7 组独立变异（全部备份恢复并核对 sha256）
- 只改本报告；未改业务代码（变异均已恢复）、未 `git push`、未建 PR

## 结论

🔴 **阻断 2 项，非阻断 7 项。**

删除本身大体成立：`host/rpc.js`、`host/serial-cli-bridge.js` 在 `app/`、`host/`（除被删文件）、`shell/`、`mcp/`、`client.js`、`scripts/` 中没有 import；26 条旧路由 + 1 条别名全部能对上冻结动作或确认退役；全量数字与工人声明一致（1705/1687/8/10，delta −17）。

但两条红线被踩：

1. **新增的“旧扁平 `/api/serialLog` 表面不得进入生产”守卫可被绕过**：路由字面量检查是原始 `source.includes('/api/serialLog')`，不解码 `\u`/`\x`、拼接与常量模板；`createRequire` 的嵌套写法也能绕过。按卡片“任何可绕过 → 阻断”。
2. **打包面里仍有旧表面的生产调用方**：`client.js`（`package.json` 的 `files` 与 Electron `build.files` 都包含）保留 DSH 非壳分支，仍用 22 条旧方法名（`serialLog/session/list`、`.../ssh/terminal/*`、`.../logs/*` 等）经 `connection.rpc.call('/api', method)` 拼出 `/api/serialLog/...`；`test/client-context-03.test.mjs:220` 还明确断言 0.2 接缝“仍被原样使用”。工人记录 §1.2 的“生产调用方：无”与事实不符；新守卫也完全看不到这条面。按卡片“任何生产调用方或打包面依赖 → 阻断”。

另一个非阻断但需要补测的点：`logs.prune` 的领域失败修复没有被任何用例钉住（独立变异把 catch 删掉后，覆盖 `logs.*` 的三个测试文件 100/100 仍全绿）。

## 阻断项（可复现证据）

### B1 守卫不解码路由字面量：`\u`/`\x`/拼接/常量模板/嵌套 `createRequire` 均可绕过

守卫本体：`test/architecture.test.mjs:728-746`。

```js
const source = stripJsComments(readFileSync(file, 'utf8'));
if (source.includes('/api/serialLog')) offenders.push(`${relative}: /api/serialLog 路由字面量`);
for (const spec of importsOf(file)) { ... }
```

`stripJsComments` 只剥注释、**原样保留字符串里的转义**；路由检查也没有走已经在 `architecture-guards.mjs` 里实现好的 `stringLiterals()`（它会解码 `\u`/`\x`/`\u{}`、相邻字面量拼接和常量模板插值）。独立探测结果：

| 写法 | `source.includes('/api/serialLog')` | `stringLiterals()` 解码后 |
|---|---|---|
| `'/api/serialLog/session/open'` | true | true |
| `'/api/serialL\u006fg/session/open'` | **false** | true |
| `'/api/serialL\u{006f}g/session/open'` | **false** | true |
| `'/api/serialL\x6fg/session/open'` | **false** | true |
| `'/api/' + 'serialLog/session/open'` | **false** | true |
| `` `/api/serial${'Log'}/session/open` `` | **false** | true |
| `` const seg='Log'; `/api/serial${seg}/session/open` `` | false | false（变量插值，已知边界） |

**独立变异 A（真实测试，非只跑辅助函数）**：

1. 在 `host/actions.js` 的 import 之后插入
   `const RETIRED_ROUTE_PROBE = '/api/serialL\u006fg/session/open';`（文件里是字面量反斜杠 `\u`）。
2. `node --test --test-isolation=none --test-name-pattern="retired flat /api/serialLog" test/architecture.test.mjs`
   → `✔ ... pass 1 / fail 0`（**守卫绿**）。
3. 同一位置换成普通字面量 `'/api/serialLog/session/open'` → `✖`，报 `旧扁平 RPC（host/rpc.js）/ 旧 CLI 桥是死端点`（普通写法能拦）。
4. 逃逸写法保持时跑**全量** `npm test` → `1705 tests / 1687 pass / 8 fail / 10 skipped`，8 个红与基线同名，**没有任何其它用例抓住它**。
5. `host/actions.js` 恢复，sha256 与备份一致（`7d608baf…`），`git status` 干净。

**独立变异 B（import 侧）**：在 `app/main.mjs` 顶部插入

```js
import { createRequire as __reviewRequire } from 'node:module';
const __reviewLoad = __reviewRequire(new URL('.', import.meta.url));
const __reviewRpc = __reviewLoad('../host/rpc.js');
```

`CREATE_REQUIRE_CALL` 的正则 `createRequire\s*\([^)]*\)\s*\(` 被第一个参数里的 `new URL(...)` 内层括号截断，`importsOf()` 返回空；守卫仍绿。换成直接 `import { SERIAL_LOG_ROUTES } from '../host/rpc.js';` → 守卫红并打印 `app/main.mjs -> host/rpc.js`。恢复后 sha256 一致（`46c75d6…`）。

另外，`cre\u0061teRequire(import.meta.url)('../host/rpc.js')`（转义标识符）也能绕过 `CREATE_REQUIRE_CALL`；这是卡片点名的“unicode/十六进制转义 + createRequire”组合。变量说明符（`const p='../host/rpc.js'; import(p)`）属于守卫文件头已声明的静态分析边界，单独记录。

**为什么阻断**：卡片红线 4 明确要求守卫解码 `\u`/`\x`，并列出拼接/模板/`createRequire` 等写法；当前实现只覆盖了 import 侧的一部分，路由字面量侧完全没有解码。**修复方向**：路由检查改用 `stringLiterals(source).some(v => v.includes('/api/serialLog'))`（或同等解码器）；把上表写法补进 `test/architecture-guard-mutations.test.mjs`；import 侧补嵌套 `createRequire`/转义标识符的变异用例。

**“守卫错了哪条用例会红”**：修好守卫后，上面变异 A 的逃逸写法必须红；当前全量测试不会红（已实测）。

### B2 `client.js` 的 DSH 非壳分支仍在调用旧路由；守卫不覆盖方法方言

证据链：

1. `client.js:28293-28318`（生产包，`package.json:33` 的 `files` 与 `package.json:66` 的 `build.files` 都含 `client.js`）：

```js
// 模型说 DSH 路由方言；独立主机只认 §4.4 的冻结动作。壳里由 `lib/host-service-map`
// 换名……DSH 面板照旧走 26 条遗留路由。
const modelServices = shellMode
  ? shellModelServices(transportSeam)
  : {
      listSessions: (request, signal) => transportSeam.rpc('serialLog/session/list', request, { signal }),
      getCurrentSession: (request, signal) => transportSeam.rpc('serialLog/session/current', ...),
      openSession: ... 'serialLog/session/open' ...
      // ssh/terminal/open|input|resize|active|archive|archive-now
      // ssh/profiles/list|update|repair|rotate|delete、ssh/guard/get|set
      // logs/sessions|prune|read|settings、session/close|write
    };
```

2. `client-src/lib/transport.js:259,283-289`：DSH 的 `rpc.call(channel, endpoint)` 把两者拼成 `${channel}/${endpoint}`，`DSH_RPC_CHANNEL = '/api'`，运行时即 `/api/serialLog/session/list`、`/api/serialLog/logs/read` 等旧路由路径。也就是说，路径是跨行/中间变量拼出来的，`client.js` 里没有连续的 `/api/serialLog` 字面量。`client.js` 中可数的旧端点方法为 22 条：`session/list`、`session/current`、`session/open`、`session/close`、`session/write`、`ssh/terminal/{open,input,resize,active,archive,archive-now}`、`ssh/profiles/{list,update,repair,rotate,delete}`、`ssh/guard/{get,set}`、`logs/{sessions,prune,read,settings}`。

3. 这些方法就是被删的 `host/rpc.js` 的 26 条路由：22 条在 `client.js` 中有调用；`ports.list` 例外（走冻结动作名，但旧 `host/rpc.js` 的 `SERIAL_LOG_ALIAS_ROUTES` 正是为 DSH 0.3 的 `/api/ports.list` 准备的，别名随文件一起删了）。

4. `test/client-context-03.test.mjs:220` 在清理分支上仍是绿的，并断言：
   `assert.ok(seamCalls.some(call => call.action === 'serialLog/session/list'), '0.2 现成接缝仍被原样使用');`
   同文件 DSH 0.3 用例也断言 `connection.rpc.call('/api', …)` 发 `serialLog/session/list`。

5. 旧服务端是 `index.js`（item 83 删除）里的 `createSerialLogFetchHandler` + `SERIAL_LOG_ROUTES`；本卡把 `host/rpc.js` 也删了。因此 DSH 模式下这些调用已经没有服务端实现（DSH 模式本身也随插件层退役）。

6. **守卫实测**：在干净 `cb39837` 上跑新守卫是绿的；它只查 `/api/serialLog` 连续字面量与 `host/rpc.js`/`host/serial-cli-bridge.js` 的 import，不查 `serialLog/...` 方法字面量，也不查 `'/api' + '/' + method` 的动态拼接。

**影响与判据**：单机壳（Electron）里 `ctx.shell === true`，走 `shellModelServices`，不会碰旧方言；但 `client.js` 是随包发布的生产产物，且测试仍在明确覆盖 DSH 0.2/0.3 的旧方言。按卡片红线 1 的“任何生产调用方或打包面依赖 → 阻断”，这里必须阻断——要么随 item 83 把 DSH 非壳分支和对应测试一起删/改接动作面，要么在记录里明确它已死并让守卫/测试证明它在生产入口不可达；当前工人记录 §1.1/§1.2 的“client.js 不 import / 生产调用方无”没有覆盖这条面。

**“守卫/生产面错了哪条用例会红”**：若把守卫扩展到 `serialLog/...` 方法方言（或检查 `DSH_RPC_CHANNEL` 拼接），当前 HEAD 的 `client.js` 会立刻让新守卫红；现有测试不会红。

## 非阻断项

| 编号 | 问题 | 证据 | 建议 |
|---|---|---|---|
| N1 | `logs.prune` 领域失败修复**没有被测试钉住** | 独立变异：删掉 `runLogsPrune` 的 `try/catch`；`host-contract`+`log-viewer`+`log-persist` 共 100 例全绿；全仓未见让 `archive.prune` 抛错的用例 | 补一例：archive.prune 抛 `session/*` 错误 → 结果码原样、`details` 保留，不是 `host/internal` |
| N2 | “8 红仍是环境基线”表述不准确（红数与名字确实一致） | 主/清理两次全量逐条比对：6 条失败文本完全相同；`host-composition` #2 同是 `spawn udevadm ENOENT`，只是码从 `host/internal` 变 `port/list-failed`（本卡的预期变化）；#1 在清理分支改在第 221 行 `projectList.ok` 失败（mcp 令牌 + 无 `params.projectKey` → `session/scope-required`），主线则更早停在 line 209 的 `ports.list host/internal` | 记录里注明；#1 是既有测试对 mcp 收紧的旧期望，被 `ports.list` 领域化后暴露，不是本卡新增红 |
| N3 | 证据脚本数量声明不准 | 记录说“43 个历史脚本不再可执行”；实测 `deliverables/evidence` 中 import 被删模块的 `.mjs` 为 **30** 个；引用 `host/rpc.js` 的文件 39 个，引用 `serial-cli-bridge` 的文件 43 个（含 txt 输出）；目录内共 88 个 `.mjs` | 改数字或改成“43 个文件（含证据文本）/30 个可执行脚本”；不影响 `npm test`/打包/CI（均不引用 evidence） |
| N4 | `ports.list` 用例不再钉 `signal`/`peer` 透传 | 旧用例断言 `observedOptions.signal===signal`、`peer`；新用例只数调用次数。动作 dispatcher 的 `context()` 不含 `signal`，`ctx.signal` 实际是 `undefined`，`catalog.list` 收到 `{signal: undefined, peer: null}` | 若端口枚举需要取消，这是动作面的实现缺口（本卡之前就存在）；至少补一条断言说明 `peer:null` |
| N5 | `ssh.open` 用例断言强度下降 | `deepEqual(openedOptions, {...})` 改为逐字段 `assert.equal`（不再拦“多转发一个键”）；非法参数从精确 `ssh/validation-failed` 改为 `['session/validation-failed','ssh/validation-failed']` 二选一，并删掉 `connectTimeoutMs/cols/rows/maxLines/maxBytes` 用例 | `host-contract` 的 8 键参数表仍钉住；但“实现只转发 8 键”没有实现级断言，建议补 `maxLines` 不出现 |
| N6 | 守卫扫描面/解码器的已知缺口（除 B1 外） | 扫描集不含 `scripts/`、`client-src/`；变量说明符、嵌套 `createRequire`、转义标识符不在射程；路由检查不认方法方言与动态拼接。`scripts/bench-*`、`scripts/u36/capture/scenarios.mjs` 仍用旧方法名做 mock，`scripts` 又不在扫描集 | 在守卫注释里写清边界；至少把 `scripts/` 纳入或明确排除理由；方法方言见 B2 |
| N7 | `logs.sessions` 的失败 details 仍被折成 `{cause}` | `runLogsSessions` catch 仍用 `serviceFailure(...)`（内部 `errorDetails` 只留 cause）；旧 `host/rpc.js` 的 `logs/sessions` 是 `{details: error?.details}` 原样带。此条不在工人声明的 4 处对齐内 | 若归档层 listSessions 的失败也可能带 `{offsetBytes,sizeBytes}` 类字段，按 `logs.read` 同口径处理；否则在记录里说明只保 cause |

## 逐条红线核对

### 1. 证死证据复核（独立 grep）

- 五个符号在 `app/`、`host/`（除被删文件）、`shell/`、`mcp/`、`client.js`、`scripts/`、`package.json` 中：
  - `host/rpc.js`：只剩注释（`host/actions.js:579`）；`host/serial-cli-bridge.js`：只剩注释（`host/text.js:4`）；
  - `/api/serialLog`：**0**；`createSerialCliBridge`：**0**；`createSerialLogRpcHandler`：**0**；`SERIAL_LOG_ROUTES`/`SERIAL_LOG_ALIAS_ROUTES`：**0**。
- 旧路由表 26 条 + 别名逐条映射：脚本解析 `/tmp/old-rpc.js`，26 条全部 OK（24 条映射到冻结动作，`session/current` 与 `ssh/terminal/active` 确认为退役并由 `host-retired-endpoints` 守卫）；别名 `/api/ports.list` → `ports.list`。
- 打包面：`package.json` 的 `build.files` 用 `host/**/*`，删除后不再有 `host/rpc.js`；`client.js` blob 与 `main` 完全一致（`0ff62d1…`），无构建产物漂移。
- **但是**：`client.js` 的 DSH 分支仍是旧方法方言的调用方（B2）；`scripts/bench-*`/`u36` 的 mock 里也有旧方法名（开发脚本，非入口）。因此“26+1 条路由确无生产调用方”不能按字面成立。

### 2. 175 例测试改写是否削弱/丢覆盖

- 逐文件核对 12 个改写文件 + `serial-cli-mcp-gaps`；单跑 182 例全绿。
- `test/action-harness.mjs`：`createActionDispatcher` + `ClientRegistry` 都是真的；`call()` 走 `dispatcher.dispatch`，没有绕开生产接线；服务桩与原测试直接塞给 handler 的服务桩同层，未制造“假成功”。
- 被删 19 例（旧路由 10 + 旧桥 9）：Fetch 路由 4 例、未知端点 1 例、`session/current`/`ssh/terminal/active` 2 例、intermittent Fetch 1 例、project-isolation `session/current` 1 例、ssh-terminal Fetch 1 例，均为已删除的旧路由/退役端点；旧桥 9 例只测 `createSerialCliBridge`（无生产调用方）与 `stripAnsi`（已搬家保留）。
- 断言强度：多数等价或更强（`sessions.list` 增加了伪造项目键 → `session/scope-required`；session-rpc-scope 的“B 自称 A”从 `ssh/archive-not-found` 提升为授权点 `session/scope-required`）。
- 弱化项：N4（`ports.list` signal/peer）、N5（`ssh.open`）、`serial.write` 的 `' s1 '` trim 断言删除（工人已在记录 §3.2/§8.3 披露；动作面契约不 trim，属契约口径变化而非静默丢失）。`close-timeout-copy` 删掉旧 handler 的 `[serial-log]` 日志断言：动作面没有 logger 出口，旧日志行为随旧 handler 消失，工人已披露。

### 3. `host/actions.js` / `host/operation-result.js` 的实现对齐（4 处）

- diff 只有 4 处实现 + 注释：`logs.sessions` 补 `await`、`logs.read` 原样带 `error.details`、`logs.prune` catch 成领域失败、`ports.list` catch 成 `port/list-failed`。
- 未改动作名、参数表（`ACTION_PARAMS` 无 diff）、成功形状、错误码族；`sessions.list` 的抛错仍是 `host/internal`（dispatcher 兜底），与 `host-contract` 的 500 契约一致。
- 独立变异（全部恢复）：
  - M3 去掉 `logs.sessions` 的 `await` → `test/log-viewer.test.mjs` 的“动作面链路…”红；
  - M4 把 `logs.read` 退回 `serviceFailure` → `test/log-persist.test.mjs` 的“logs.read：分页拼接…”红，报 `details 不许在动作面被丢掉`；
  - M5 去掉 `logs.prune` 的 catch → 覆盖 `logs.*` 的 3 个文件 100/100 绿（**未钉住**，N1）；
  - M6 去掉 `ports.list` 的 catch → `test/host-rpc.test.mjs` 的 `ports.list converts…` 红（`host/internal` vs `port/list-failed`）；
  - M7 把 `sessions.list` 包成 `session/list-failed` → `test/host-rpc.test.mjs` 的 `sessions.list surfaces…host/internal` 红。

### 4. 结构守卫强度（重点）

- 既有守卫调整：`ENTRY_FILES` 从两个被删入口换成 `host/actions.js` + `host/session-tool.js`（两者确实都 import `parseSerialOpenOptions`）；`FAMILY_ENTRIES` 换成 `host/actions.js` + `host/flash-tool.js`；`L0_MODULES` 加 `host/text.js`（仅 import L0 `terminal-text.js`）；`encoding` 样本换 `host/actions.js`。未发现放行面扩大。
- 新守卫：见 B1/B2。**可绕过**（阻断），且不覆盖当前打包面里的旧方法方言（阻断）。

### 5. `host/text.js` 搬家

- `stripAnsi` 与 `execOutputText` 与旧 `host/serial-cli-bridge.js` 的导出函数逐字等价（去掉注释/空白归一后字符串完全相同，脚本比对输出 `IDENTICAL`）。
- import 正确：`scripts/serial-cli.mjs:28`、`test/serial-cli-mcp-gaps.test.mjs:8` 均改为 `../host/text.js`；`host/text.js` 只 import L0 的 `terminal-text.js`，L0 纯度守卫通过。
- 旧桥其余导出（`instanceDiscoveryFileName` 等）只被旧桥自己使用，`createSerialCliBridge` 无生产调用方；没有仍活的行为随旧桥丢失。

### 6. 文档与证据

- README/CONTEXT/docs/ARCHITECTURE/docs/DETAIL 已不再指导旧端点/旧 CLI 口径：`host open` 改为独立主机 `app/main.mjs`；日志接口改 `logs.*`；`index.js` 标注 item 83 已删；L4 去掉 `rpc`/`serial-cli-bridge`，L0 增加 `text`。
- `deliverables/evidence/**` 保留为历史，`npm test`、`package.json`、Electron `build.files`、CI（无 `.github`）都不引用它们；删除模块后它们确实不可执行（30 个 `.mjs` 会 import 失败）。
- 数量声明不准：见 N3。

### 7. 独立全量测试

见下一节。预期与实测一致（1705/1687/8/10），delta −17 逐项复算一致；12 个改写文件单跑 182/182 全绿；已知 flake `client.test.mjs:727`、`shell-mount.test.mjs:124` 本轮未红。8 红与主线同名，但 `host-composition` #1 的红因变了（N2）。

### 8. 边界与铁律

- 未 `git push`、未建 PR；未动 `wrasse`/`packaging` 工作区；未动真实 `~/.dsh`、`%LOCALAPPDATA%\skylight`、`%APPDATA%\Skylight`、`%LOCALAPPDATA%\Programs\Skylight`（评审全程未启动应用/壳，测试只用临时目录）；未杀/重启 DSH 或 Orca。
- `package.json` 版本仍 `0.4.0`；`client.js` blob 与 `main` 相同；新增 `.js/.mjs/.md` 均为 LF（`git ls-files --eol` 全部 `i/lf w/lf`）。
- 评审工作区只多了本报告；清理分支工作区在变异恢复后 `git status` 干净，HEAD 仍 `cb39837`。

## 独立变异红证（≥3 组，含恢复）

全部在清理分支工作区执行，改前备份、改后 `cp` 恢复并核对 sha256；`host/actions.js` 恢复后 `7d608baf…`，`app/main.mjs` 恢复后 `46c75d6…`，`git status` 干净。

| 组 | 变异 | 命令/范围 | 结果 | 判定 |
|---|---|---|---|---|
| M1 | `host/actions.js` 插入普通 `'/api/serialLog/session/open'` 字面量 | 新守卫单测 | ✖ 红 | 守卫对普通写法有效 |
| M1′ | 同一位置改成 `'/api/serialL\u006fg/session/open'`（`\u` 转义） | 新守卫单测 + 全量 `npm test` | 守卫 ✔；全量 1705/1687/8/10（8 红同基线） | **绕过**（B1） |
| M2 | `app/main.mjs` 插入 `createRequire(new URL('.', import.meta.url))('../host/rpc.js')` | 新守卫单测 | ✔ 绿 | **绕过**（B1 import 侧） |
| M2′ | 同一位置改成直接 `import … from '../host/rpc.js'` | 新守卫单测 | ✖ 红（`app/main.mjs -> host/rpc.js`） | 守卫对直接 import 有效 |
| M3 | `logs.sessions` 去掉 `await` | `test/log-viewer.test.mjs` | 30/31，`item27 · 动作面链路…` 红 | 修复已钉住 |
| M4 | `logs.read` 失败退回 `serviceFailure` | `test/log-persist.test.mjs` | 0/1，`logs.read：分页拼接…` 红 | 修复已钉住 |
| M5 | `logs.prune` 去掉 `try/catch` | `host-contract`+`log-viewer`+`log-persist` | 100/100 绿 | **未钉住**（N1） |
| M6 | `ports.list` 去掉 `try/catch` | `test/host-rpc.test.mjs` | 0/1，`host/internal` vs `port/list-failed` 红 | 修复已钉住 |
| M7 | `sessions.list` 抛错包成 `session/list-failed` | `test/host-rpc.test.mjs` | 0/1，`host/internal` vs `session/list-failed` 红 | 契约已钉住 |

## 独立全量数字与 delta 复算

| 工作区 | 命令 | tests | pass | fail | skipped |
|---|---|---|---|---|---|
| `main` @ `ae37c2c` | `npm test` | 1722 | 1704 | 8 | 10 |
| `cleanup-dead-rpc` @ `cb39837` | `npm test` | **1705** | **1687** | **8** | **10** |
| delta | | **−17** | −17 | 0 | 0 |

delta 逐项（用 `git show <rev>:<file> | grep -c "^test("` 独立复算）：

| 文件 | main | cleanup | delta |
|---|---|---|---|
| `test/host-rpc.test.mjs` | 31 | 24 | −7 |
| `test/intermittent-rpc.test.mjs` | 7 | 6 | −1 |
| `test/project-isolation.test.mjs` | 24 | 23 | −1 |
| `test/ssh-terminal-rpc.test.mjs` | 8 | 7 | −1 |
| `test/serial-cli-bridge.test.mjs` | 9 | 0 | −9 |
| `test/serial-cli-mcp-gaps.test.mjs` | 16 | 17 | +1 |
| `test/architecture.test.mjs` | 29 | 30 | +1 |
| 合计 | | | **−17** |

8 红名单（主/清理同名）：ensure-electron ×4、host-composition ×2、intermittent-tools ×1、ssh-profile-client ×1。逐条比对：6 条失败文本完全相同；host-composition #2 同是 `spawn udevadm ENOENT`（码变化见 N2）；host-composition #1 的失败断言从 `ports.list host/internal` 变为第 221 行 mcp 令牌断言（N2）。未新增红。

改写文件单跑：

```
node --test --test-isolation=none test/{close-timeout-copy,close-timeout-end-to-end,host-rpc,
  intermittent-rpc,log-persist,log-viewer,operation-result,project-isolation,
  serial-open-vocabulary,session-rpc-scope,ssh-terminal-rpc,write-data,
  serial-cli-mcp-gaps}.test.mjs
→ tests 182 / pass 182 / fail 0
```

## 未验证项评价

- 未跑真实 Windows 串口/SSH、未启动 Electron 壳、未打安装包、未跑真实 DSH 运行时；本报告关于 `client.js` DSH 分支的判断来自源码 + 既有测试，不是运行期抓包。
- 未改写/复跑 `deliverables/evidence/**`（历史证据）；未逐个验证 30 个失效脚本的失败信息。
- `~/.dsh`、`%LOCALAPPDATA%\skylight` 等真实数据目录未被本评审触碰；测试使用临时目录。

## 交回摘要

- **做了什么**：独立 grep 证死（五个符号 0 引用、26+1 路由逐条映射）、逐文件审 12 个改写测试与 `action-harness`、对照 4 处实现对齐并做 7 组变异、独立跑主/清理两棵工作区全量（1722/1704/8/10 与 1705/1687/8/10，delta −17）、检查守卫/文档/边界。
- **发现了什么**：2 个阻断——守卫不解码路由字面量（`\u`/`\x`/拼接/模板/嵌套 `createRequire` 实测绕过，全量不红）与 `client.js` 打包面仍调用 22 条旧方法方言（守卫看不到，`test/client-context-03` 还在断言旧接缝）；7 个非阻断——最要紧的是 `logs.prune` 领域失败修复无测试钉住（变异后 100/100 全绿）、8 红中 host-composition #1 红因变化、evidence 数量 43 不实。
- **还剩什么**：修守卫（路由字面量改用 `stringLiterals` 解码 + 覆盖方法方言/动态拼接 + 补变异用例）；决定 `client.js` DSH 非壳分支删除或明确退役；补 `logs.prune` 失败回归测试；修正 evidence 数量与 8 红说明后重跑。
- **生产实现/守卫错了哪条用例会红**：`logs.sessions` 去 `await` → `test/log-viewer.test.mjs` 动作面链路用例红；`logs.read` 丢 details → `test/log-persist.test.mjs` 分页用例红；`ports.list` 不捕获 → `test/host-rpc.test.mjs` `ports.list converts…` 红；`sessions.list` 折成领域失败 → `test/host-rpc.test.mjs` `sessions.list surfaces…` 红；**`logs.prune` 不捕获没有任何用例红**；守卫修好后，逃逸路由/方法方言必须由新增守卫变异用例红（当前 HEAD 的 `client.js` 会直接红）。
