# U-旧RPC死端点清理（item 86）红线评审报告

- 评审对象：`cleanup-dead-rpc` @ `cb39837`（`chore(rpc): 清理旧扁平 RPC 死端点与测试收口`）
- 基点（实测 merge-base）：`ae37c2c`（`git merge-base main cleanup-dead-rpc`）
- 评审分支：`review-dead-rpc`，自 `main` @ `ae37c2c` 检出
- 评审工作区：`/home/yanen/review-worktrees/dead-rpc`（Windows Orca 建的 worktree `.git` 是 Windows gitdir，WSL git 直接打开会报 `not a git repository`；按卡片允许的方式用 `git worktree add` 自建 WSL 路径工作区，未动原 worktree）
- 方法：只读代码 + 独立 grep + 独立全量测试（主/清理两棵工作区各一次）+ 7 组独立变异（全部备份恢复并核对 sha256）
- 只改本报告；未改业务代码（变异均已恢复）、未 `git push`、未建 PR
- 返工第 1 轮定点复核：`cleanup-dead-rpc` @ `6773531`（父 `cb39837`，基点 `ae37c2c`）——见文末「返工第 1 轮复核」；**最终结论 🟢 0 阻断 / 5 非阻断**（首轮报告作为历史保留）。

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

---

## 返工第 1 轮复核（cleanup-dead-rpc @ 6773531）

- 复核对象：`cleanup-dead-rpc` @ `6773531`（父 `cb39837`，基点 `ae37c2c`；53 文件 +2188/−4053）
- 复核方式：只读代码 + 独立 grep + 独立全量测试 + 独立变异（全部备份恢复并核对 sha256）+ 独立重建 `client.js`
- 复核结论：🟢 **阻断 0 项，非阻断 5 项（R1–R5）**。首轮 B1/B2 均已修复；N1/N4/N5/N7 落实，N2/N3/N6 已修正；`ssh-profile-client` 转绿判定为「合理转绿」。

### 1. B1 守卫复核（已修复）

**路由字面量**：`test/architecture-guards.mjs:715-735` 的 `retiredRpcSurfaceViolations` 改为遍历 `stringLiterals(source)` 的解码值判 `value.includes('/api/serialLog')`，不再是原始 `source.includes`。独立调用守卫本体结果：

| 写法 | 结果 |
|---|---|
| 普通 `'/api/serialLog/session/open'` | 红 |
| `\u` 四位：`'/api/serialL\u006fg/session/open'` | 红 |
| `\u{}`：`'/api/serialL\u{006f}g/session/open'` | 红 |
| `\x`：`'/api/serialL\x6fg/session/open'` | 红 |
| 相邻拼接 `'/api/' + 'serialLog/session/open'` | 红 |
| 跨行拼接 `'/api/' +\n 'serialLog/session/open'` | 红 |
| 常量模板 `` `/api/serial${"Log"}/session/open` `` | 红 |
| 变量拼接 `const a='/api/'; const b='serialLog/session/open'; a+b` | 绿（已登记静态边界，见 R2） |

真实变异 M1：在 `host/actions.js` 插入字面量反斜杠的 `'/api/serialL\u006fg/session/open'` → 守卫红，报 `旧扁平 RPC 路由字面量 "/api/serialLog/session/open"`；恢复后绿。上一轮的逃逸写法不再绕过。

**import 侧**：`architecture-guards.mjs:565-612` 新增 `decodeCodeEscapes()`（代码区解 `\u{}`/`\uXXXX`/`\xXX`，字符串区原样保留）；`createRequireSpecifiers()`（`645-658`）用 `parenEnd()` 配平替代 `[^)]*`；另有字面量兜底（值等于或以 `/host/rpc.js`、`/host/serial-cli-bridge.js` 结尾）。独立实测全部红：

- `createRequire(new URL('.', import.meta.url))('../host/rpc.js')`
- `cre\u0061teRequire(import.meta.url)('../host/rpc.js')`（转义标识符）
- `await \u0069mport('../host/rpc.js')`（转义关键字）
- `import { x } from '../host/rpc\u002Ejs'` 与 `'../host/rpc\x2Ejs'`
- 变量说明符 `const p = '../host/rpc.js'; import(p)`、拼接说明符 `const p='../host/'+'rpc.js'; import(p)`

真实变异 M2：`app/main.mjs` 插入 `cre\u0061teRequire(new URL('.', import.meta.url))('../host/rpc.js')` → 守卫红；恢复后绿。仍属静态边界：`const a='../host/'; const b='rpc.js'; import(a+b)`（见 R2）。

**打包面方法方言守卫**：新增 `test/architecture.test.mjs:760-772`，扫描 `client-src/` 与 `client.js`（`clientFiles()` 递归 + `client.js`），`scanMethods:true`，用 `RETIRED_RPC_METHOD`（`architecture-guards.mjs:694`）精确匹配 26 个旧端点名；不是只扫测试。独立实测：

- `client.js` 插回 `serialLog/session/list` 普通调用 → 红（M3）
- `client.js` 跨行拼接 `'serialLog/' + 'session/list'` → 红（M3b）
- `client.js` 常量模板 `` `serialLog/${"session"}/list` `` → 红（M3c）
- `client-src/lib/transport.js` 插入 `serialLog/session/list` → 红（M7，证明扫 `client-src`）
- 别名 `const m='serialLog/session/list'; rpc(m)`、转义字符串 `serialLog/session/l\u0069st` → 红（守卫本体实测）
- 错误码 `serialLog/session-open-failed` 不误伤；变量拼接/模板变量（`const v='list'; 'serialLog/session/'+v`、`` `serialLog/session/${v}` ``）为绿，已在守卫注释与夹具登记为静态边界

`RETIRED_RPC_METHOD` 正则覆盖 26/26 方法（独立循环全红）；夹具 loop 漏了 `serialLog/ssh/profiles/create`（见 R1）。

**夹具确在 `npm test` 里跑**：`test/architecture-guard-mutations.test.mjs` 从 26 → 31 例（+5），全量 1713 的日志中能匹配到新增 5 个用例名；不是只放辅助文件。夹具笔误见 R1：路由用例第二条、createRequire 用例第三条写成了重复的普通字面量（缺 `\uXXXX` 的 `o` 与 `cre\u0061teRequire` 两条），方法清单 25/26；守卫本体已独立验证这些写法均红。

### 2. B2 复核（已修复）

**生产代码已删 DSH 非壳分支**：

- 生产目录（`app/ host/ shell/ mcp/ client.js client-src/`）grep `connectionKernel|DSH_RPC_CHANNEL|connection\.rpc\.call|openWebSocket|connection\.transport|ctx\.connection\.rpc` → **0 命中**。
- `client.js:28206-28229`：只认 `ctx.connection.kernel`，缺内核直接 `throw new Error('client.js: 独立主机壳必须提供 connection.kernel')`；`modelServices` 统一 `shellModelServices(transportSeam)`；22 条旧方法 else 分支与 DSH 专用槽/HeaderButton 已删。
- `client-src/lib/transport.js`：`connectionKernel`、`DSH_RPC_CHANNEL` 已删；导出只剩 `frozenAction` / `PORT_LIST_ACTION` / `createTransportSeam` / `transport`。
- 壳生产接线完整：`shell/preload.mjs` 暴露 `window.skylight` → `client.js` loader 把 `seam.connect()` 结果装成 `connection.kernel` → `shell/main.mjs` 的 kernel 走 `createShellBridge`。
- 半删检查：`client-src/ui/*.js` 的 `connection.rpc(action, params)` 是接缝的 rpc（不是 DSH 的 `connection.rpc.call(channel, ...)`）；`client.js` loader 里的 `shellMode` 是 `window.skylight` 检测，不是 DSH 分支。仅测试辅助还留有未用的 `openWebSocket`/`connection.transport` 别名（R3）。

**重建零漂移**：干净工作区跑 `node scripts/build-client.mjs` → `client.js generated regions already up to date`；`git diff --exit-code client.js` 退出码 0；sha256 前后一致 `27d30a2f…`。

**20 个 UI/模型测试改写抽查**：

- `test/client-context-03.test.mjs` 3→3：删 DSH 0.2/0.3 两例；保留壳路径（`connection.kernel` 建接缝、会话列表发 `sessions.list` 动作名、槽注册），新增「缺 kernel 抛错」「`sessions.list` 回包 projectKey 被模型采用」；测试经真实 `client.js` + `lib/transport.js` 的 `createTransportSeam`，不是假接缝。
- `test/client.test.mjs` 50→50：`serialLog/*` 断言逐条改为冻结动作名；`session/current` 兜底改写为 `sessions.list` 失败→`active` 条目兜底（断言仍钉 `sessionListAvailable=false`、tabs、socket）；槽注册断言按壳槽（9 个）更新；`scopeLevel` 断言 project→global 与壳设置 store 固定 `{scopeLevel:'global'}` 一致。未发现整段删断言换空壳。
- `test/client-harness.mjs`：ctx 提供 `connection.kernel`（`{connect:()=>transportSeamOf(connection)}`）与 `shell:true`；`channel` 标为 `shell`；`makeRouter` 默认分支只认动作名；仍走真实 client.js 与 lib/transport 接缝（信封/首帧/每会话一条）。
- `test/ssh-terminal-client.test.mjs` 6→6、`test/log-viewer-ui.test.mjs` 16→16：仅改名与 scopeLevel 期望更新，断言等价。
- `test/client-src-isolation.test.mjs`：旧 DSH 守卫改为「手写半只许从 kernel 建 seam + 禁 DSH 残留 + 生成区必须有 createTransportSeam」，未削弱。
- 全部 33 个被改测试文件单跑：**492/492 全绿**。

### 3. N 项逐条核对

| 项 | 结果 | 证据 |
|---|---|---|
| N1 `logs.prune` | ✅ 已钉住 | `test/log-persist` 新增「logs.prune：归档层领域失败…」；独立变异 M4 删 catch → 新用例红（`host/internal` vs `session/prune-refused`）；恢复绿 |
| N2 8 红口径/记录 | ✅ 已修正 | 全量 7 红名单/红因见第 6 节；自测 §6 已按 N2 口径写明 #1/#2；ssh-profile 说明另列 |
| N3 evidence 数字 | ✅ 已修正 | 实测 evidence 39 文件提 `host/rpc.js`、0 提 bridge、30 个 `.mjs` 不可执行、共 88 `.mjs`；全 `deliverables/**` 43 文件提 bridge；与 §8-2 一致 |
| N4 `ports.list` | ✅ 已恢复 | `test/host-rpc` 断言 `observedOptions` deepEqual `{signal: undefined, peer: null}` |
| N5 `ssh.open` | ✅ 已加固 | 整对象 `deepEqual`（含 `origin:'human'`）+ 显式 `maxLines` 不出现；非法参数按层精确断言 `session/validation-failed` / `ssh/validation-failed` |
| N6 守卫边界 | ✅ 写清 | `architecture.test.mjs` 注释列明扫描面/不含 `scripts/` 的理由/静态边界；`architecture-guards.mjs:706-708` 同口径；自测 §9.1/N6 记录；scripts 旧 mock 列遗留 |
| N7 `logs.sessions` details | ✅ 已落实 | `runLogsSessions` catch 改 `failure(serviceErrorCode(...), operationErrorMessage(...), { details: error?.details })`；新增用例；独立变异 M6 退回 `serviceFailure` → 红 |

### 4. `ssh-profile-client` 转绿判定：合理转绿

- 基线 `ae37c2c` 该用例断言 `selects` 字段顺序 `['authMode','profileId']`；但 `client-src/ui/cards.js:201` 在 `ae37c2c`、`cb39837`、`6773531` 三版均无条件渲染 `projectKey` select，并绑定 `logModel.updateSshForm({ projectKey })`；`client-src/model/serial-log-model.js:1942-1943` 提交时把 `sshForm.projectKey` 写进 `payload.projectKey`；`cards.js` 本轮两轮均未改。
- 结论：该红是**旧断言陈旧**（漏了既有 UI 元素），不是产品缺陷；返工改为 `['projectKey','authMode','profileId']`，并改用按字段名找 `authMode` select，仍断言 managed/external/legacy 选项与选 profile 回填 host/user/port/authMode/identityFile/password。**判定：合理转绿**。小建议：新用例未点选 projectKey 验证透传（旧用例也没有，R4）。

### 5. 独立变异红证（本轮，全部备份→红→恢复→绿）

| 组 | 变异 | 结果 | 恢复 |
|---|---|---|---|
| M1 | `host/actions.js` 插入 `\u006f` 逃逸路由字面量 | 守卫红（解码后 `/api/serialLog/session/open`） | sha `654f8899…`；恢复后守卫绿 |
| M2 | `app/main.mjs` 插入 `cre\u0061teRequire(new URL(...))('../host/rpc.js')` | 守卫红 | sha `46c75d60…`；恢复后守卫绿 |
| M3 | `client.js` 插回普通 `serialLog/session/list` 调用 | 打包面守卫红 | sha `27d30a2f…` |
| M3b | `client.js` 跨行拼接 `'serialLog/' + 'session/list'` | 守卫红 | 同上 |
| M3c | `client.js` 常量模板 `` `serialLog/${"session"}/list` `` | 守卫红 | 同上 |
| M4 | `host/actions.js` 删 `logs.prune` try/catch | `test/log-persist` 新用例红 | sha `654f8899…`；恢复后绿 |
| M5 | `client-src/lib/host-service-map.js` `.list`→`.get` + `build-client` | `test/client-context-03` 3 例中 2 例红 | 还原两文件 + 重建校验 sha 一致 |
| M6 | `logs.sessions` catch 退回 `serviceFailure` | `test/log-persist` 新用例红 | sha `654f8899…`；恢复后绿 |
| M7 | `client-src/lib/transport.js` 插入 `serialLog/session/list` | 打包面守卫红（扫 client-src） | sha `5a6a80b0…`；恢复后绿 |

变异后清理分支工作区 `git status --short` 为空，HEAD 仍 `6773531`。

### 6. 独立全量数字与 delta

| | tests | pass | fail | skipped |
|---|---|---|---|---|
| main `ae37c2c` | 1722 | 1704 | 8 | 10 |
| 返工前 `cb39837` | 1705 | 1687 | 8 | 10 |
| 返工 `6773531` | **1713** | **1696** | **7** | **10** |
| delta vs main | **−9** | −8 | −1 | 0 |

delta 逐项（rework vs `cb39837`）：`architecture-guard-mutations` 26→31（+5）、`architecture` 30→31（+1，打包面守卫）、`log-persist` 34→36（+2，N1/N7） = +8；首轮 −17 → **−9**。其余改写测试文件用例数不变（`client-context-03` 3→3、`client.test` 50→50、`ssh-profile-client` 7→7 等）。

7 红名单（实测）：ensure-electron ×4、host-composition ×2、intermittent-tools ×1；无其它红。host-composition #1 在 `test/host-composition.test.mjs:221`（`projectList.ok`，mcp 令牌 + 无 `params.projectKey` → `session/scope-required`）；#2 在 `:322`（`port/list-failed` + `spawn udevadm ENOENT`）——与 N2 口径一致。已知 flake `client.test.mjs:727`、`shell-mount.test.mjs:124` 本轮未红。33 个被改测试文件单跑 **492/492** 全绿。

### 7. 剩余非阻断（R1–R5）

| 编号 | 问题 | 证据/建议 |
|---|---|---|
| R1 | 守卫变异夹具笔误：路由用例第 2 条重复普通字面量（缺 4 位 `\u`）；createRequire 用例第 3 条重复普通 nested（缺 `cre\u0061teRequire`）；方法清单漏 `serialLog/ssh/profiles/create`（25/26）；自测 §9.1 称「六种写法都有夹具」不准 | 守卫本体独立实测：这些写法均红；建议补齐三条夹具 |
| R2 | 静态分析边界：变量拼出的路由/方法（如 `const a='/api/'; const b='serialLog/session/open'; a+b`、模板变量）不拦 | 守卫注释、自测 §9.1 与夹具已登记；更强需 AST/数据流，另开卡 |
| R3 | `test/u36-shell-fixes.test.mjs` 有重复条件 `name === 'sessions.close' \|\| name === 'sessions.close'`；`test/client-harness.mjs` 留测试用 `openWebSocket`/`connection.transport` 别名与旧注释 | 非生产、无害；清理即可 |
| R4 | `ssh-profile-client` 新断言只钉 selector 存在/顺序，未点选 projectKey 验证透传 | 非本轮退化；可补一条 |
| R5 | `scripts/bench-*`、`scripts/u36/capture/scenarios.mjs` 仍用旧方法名做开发 mock | 守卫注释已说明 `scripts/` 排除理由并记遗留；非进程入口 |

### 8. 未验证项与边界

- 未跑真实 Windows 串口/SSH、未启动 Electron 壳、未打安装包、未跑真 DSH 宿主；client.js DSH 模式删除基于源码/测试。
- 未逐个改写/复跑 30 个失效 evidence 脚本。
- 未触碰真实数据目录；未改业务代码（变异均恢复）；未 push/PR；未动 wrasse/packaging。

### 9. 交回摘要（返工第 1 轮）

- **最终结论：🟢 无阻断（0 阻断），剩余非阻断 5 项（R1–R5）**。首轮 B1/B2 已修复；N1/N4/N5/N7 落实，N2/N3/N6 修正；`ssh-profile-client` 属合理转绿。
- 关键证据：五种路由写法 + 嵌套/转义 `createRequire` 实测红（M1/M2）；client.js 三种旧方法回流实测红（M3/M3b/M3c），client-src 也被扫（M7）；`build-client` 零漂移；全量 **1713/1696/7/10**（delta −9），33 个改写测试文件 **492/492** 绿。
- 分支/工作区：评审分支 `review-dead-rpc`，`merge-base main review-dead-rpc` = `ae37c2c`；评审工作区 `/home/yanen/review-worktrees/dead-rpc`；清理分支工作区 HEAD `6773531` 且 `git status` 干净。
