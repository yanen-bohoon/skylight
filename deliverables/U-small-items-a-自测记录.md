# 自测记录 · U-small-items-a 小散项收口 A（item 42）

分支：`small-items`（基于 main `c8c248c`）
工作区：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/small-items`
代码提交：`e948134`（本文件的 SHA 由紧随其后的补记提交回填——SHA 自指写不进它自己）
复评修复：`<见下一条补记提交>`（评审 🟡 的 B1 + 两条顺手的 N1/N4，见 §九）
未 push、未开 PR。

## 结论

三件事都收进了各自的唯一一处，且没有动对外契约：

- **A 错误码族**：「码 → 族」现在只有 `host/operation-result.js` 的 `ERROR_CODE_FAMILIES`
  与由它拼出的 `SSH_TERMINAL_CODE_FAMILIES`。`host/rpc.js` 四条终端路由与
  `host/flash-tool.js` 的设备族判断改为调用 `serviceErrorCode(...)`，调用点不再出现
  `startsWith('ssh/')` 这类前缀比较。`SERVICE_ERROR_PREFIXES` 一字未动。
- **B 等设备**：新增 L0 模块 `host/device-wait.js`，只有两张表——`状态 → 结论`
  （`deviceWaitStatus`）与`结论 → 码`（`DEVICE_WAIT_CODES`）。
  `serial_session wait-online`、`serial_flash`、`serial_log wait` 三个入口不再各自判状态、
  各自写死 `device/*`；它们保留的只有「等多久」和各自的文案。码与文案全部不变。
- **C 守卫与注释**：注册表守卫改成**允许列表**（只认 `this.#registry.<method>(...)`，
  查找必须带 scope，改写法单独登记），并修掉「最新串口会话」只能单行匹配的漏洞；
  `serial-service` 的 numbers 措辞订正为 non-negative integers；两处指向已删除 worker
  支路的注释删除/重写；打开词汇表的重复副本改成守卫里的**债务名单**（新副本红、销账也红）。

`npm test`：**969 → 986，全绿**（首轮新增 16 条：`device-wait` 10、`operation-result` 3、
`architecture` 3；复评再补 1 条 `serial-service`，见 §九）。

## 一、验收标准逐条自测

| # | 验收标准 | 自测方法 | 结果 | 证据 |
|---|---|---|---|---|
| 1 | `npm test` 全绿 | `npm test`（`node --test --test-isolation=none "test/*.test.mjs"`） | 通过 | 基线 main 969 / 交付 985，`fail 0`（§六 测试尾部） |
| 2 | A：改前改后行为等价 | 逐码等价表 + RPC 路由级用例 | 通过 | `test/operation-result.test.mjs` 的「判断与四段内联判断逐条一致」（13 个码）与「ssh 终端路由把会话层与传输层的码都原样交给调用方」 |
| 3 | B：三个入口同一判定、同一码 | 状态表用例 + 三入口三条路径用例 | 通过 | `test/device-wait.test.mjs` 10 条；码与文案逐字对比见 §二 |
| 4 | B：`waitForDeviceMs=0` / 超时 / 多设备歧义各有用例 | `test/device-wait.test.mjs` | 通过 | 三条路径 × 三个入口（session-tool 的等价三条是「已在线 / 超时 / 歧义+等不了」） |
| 5 | C1：守卫改允许列表，且能拦住别名、跨行与链上多跳 | 守卫 + 7 条变异红证 | 通过 | §五 M1/M2/M3/M7a/M7b；改前守卫对跨行写法是**绿**，改后红；同行中间多一跳由 M7 证明（首轮判据曾把它漏掉，复评 B1 修好，§九） |
| 6 | C2：`serial-service.js` 的 numbers 措辞订正 | 读码 + diff | 通过 | `non-negative numbers` → `non-negative integers`，校验同步收紧为 `Number.isInteger`（§三 C2） |
| 7 | C3：两处过期 worker 注释删除/订正 | `grep -rn worker host/` | 通过 | 仅剩 `operation-result.js` 的 `session/worker-close-timeout` 文案条目（§七 遗留 1） |
| 8 | C4：加「同一段规则只允许出现一处」的检查 | 新守卫 + 变异红证 | 通过 | `architecture: a serial-open rule has exactly one home`，债务名单三处；M6 红 |
| 9 | 契约冻结 | diff 范围 | 通过 | 未改码值、未改文案（除 C2 明确要求的那一句）、未改返回形状、未改 RPC 路由；`git diff --stat` 11 文件 + 2 新增 |
| 10 | 不碰 command-guard / client / SSH 连接装配 / 丢行账本 | diff 范围 | 通过 | `host/ssh-command-guard.js`、`client.js`、`client-src/`、`host/ssh-connect.js`、`host/dropped-ledger.js` 均无改动 |

## 二、三件事各自怎么收的（含改前改后等价说明）

### A. 错误码族判断只有一处

**改前**：族边界散在四处内联判断里，同一句话写了好几遍：

- `host/rpc.js` `ssh/terminal/open`、`ssh/terminal/input`、`ssh/terminal/resize`：
  `typeof code === 'string' && (code.startsWith('ssh/') || code.startsWith('session/'))`
- `host/rpc.js` `ssh/terminal/archive-now`：`code.startsWith('ssh/')`
- `host/flash-tool.js` 等设备失败：`code.startsWith('device/')`

**改后**：`host/operation-result.js` 新增

```js
export const ERROR_CODE_FAMILIES = { session:['session/'], ssh:['ssh/'], device:['device/'], port:['port/'] };
export const SSH_TERMINAL_CODE_FAMILIES = [...ssh, ...session];
```

调用点变成 `serviceErrorCode(error, <fallback>, SSH_TERMINAL_CODE_FAMILIES)` /
`serviceErrorCode(error, <fallback>, ERROR_CODE_FAMILIES.device)`。**复用的是已有的
`serviceErrorCode`**，没有新增第二个「判前缀」的函数——「既有的前缀白名单」与
「这次要取哪几族」是两件事，前者原样不动，后者是新表。

**等价说明**：

| 位置 | 改前判据 | 改后判据 | 等价 |
|---|---|---|---|
| 终端 open/input/resize ×3 | `typeof string && (ssh/ \|\| session/)` | `serviceErrorCode(..., ['ssh/','session/'])` | 同一谓词（`serviceErrorCode` 也要求 `typeof code === 'string'`），13 个码逐条比对通过 |
| 终端 archive-now | `typeof string && ssh/` | `serviceErrorCode(..., ['ssh/'])` | 同上 |
| flash 等设备 catch | `typeof string && device/` else `device/offline` | `serviceErrorCode(error, 'device/offline', ['device/'])` | 同上 |

不改的：`host/rpc.js` 其余路由仍用整个 `SERVICE_ERROR_PREFIXES`（本来就是）；`host/flash-tool.js`
里 `port/ → flash/port-busy` 那处是**码改写**而不是「族内原样上报」，不属于本卡列出的
四处，保持内联（§七 遗留 2）。`session-tool` / `agent-tool` 本来就没有内联族判断。

未新增错误码、未改任何码值、`failure(...)` 的参数形状未变。

### B. 「等设备上线」三种实现三种码

**改前**：三个入口各自判状态、各自写码：

| 入口 | 状态判定 | 码 |
|---|---|---|
| `session-tool` wait-online | `sessionState(session) === 'connected'` 才不等待 | `device/offline`（等不了）、`device/timeout`（兜底） |
| `flash-tool` `ensureDeviceOnline` | 四个硬编码离线状态字符串 + `ambiguous` | `device/offline`、`device/timeout`、`device/ambiguous` |
| `agent-tool` `wait` | `state === null ? true : state === 'connected'` | `device/ambiguous`、`device/timeout` |

**改后**：`host/device-wait.js`（L0、零 import）：

```js
DEVICE_WAIT_CODES = { offline:'device/offline', timeout:'device/timeout', ambiguous:'device/ambiguous' }
DEVICE_WAIT_STATUS = { online, offline, ambiguous, suspended, unknown }
deviceWaitStatus(state)   // 状态 → 结论
```

表覆盖 `SerialSession` 的**全部**状态：`connected`→online；`waiting-device`/`connecting`/
`reconnecting`/`error`→offline；`ambiguous`→ambiguous；`flashing`/`resuming`→suspended；
其余（`disconnected`、将来新增的状态）→unknown。`suspended` 与 `unknown` 单独成档是
因为烧录工具与 `serial_log` 对它们本来就不同（烧录窗口里不能等自己；日志要等窗口结束），
表把这层不同叫出名字，而不是让三处各自比较字符串。

**等价说明**（逐入口、逐路径）：

| 入口 | 路径 | 改前 | 改后 | 码/文案 |
|---|---|---|---|---|
| flash | 状态 null/connected | 直接继续 | `status === online` → 继续 | — |
| flash | `ambiguous` | `device/ambiguous` +「多个串口匹配该设备，请人工选择端口后再烧录」 | 同 | 不变 |
| flash | 四个离线状态 + `waitForDeviceMs<=0` | `device/offline` +「设备离线，等待唤醒后才能烧录」 | 同 | 不变 |
| flash | 离线 + 会话不支持 `waitForOnline` | `device/timeout` +「当前会话不支持等待设备上线」 | 同（此处**故意**与 session-tool 的码不同，见下） | 不变 |
| flash | 等待抛错 | `device/` 族原样，否则 `device/offline` | 同（走族表） | 不变 |
| flash | 等待返回 `online !== true` | `device/timeout` +`设备在 ${waitForDeviceMs}ms 内未上线` | 同 | 不变 |
| flash | `flashing`/`resuming`/其它未知状态 | 不在四个离线状态里 → 继续 | `status !== offline` → 继续 | 不变 |
| session-tool | 已在线 | `state==='connected'` → 不等待 | `status===online` → 不等待 | 唯一差异见 §三 申报 1 |
| session-tool | 不支持 `waitForOnline` | `device/offline` +「当前会话不支持等待设备上线」 | 同 | 不变（**没有**跟着 flash 改成 timeout：本卡只搬判定，不改码） |
| session-tool | 等待超时 | `ok:true, online:false, timeout:true` | 同 | 不变 |
| session-tool | 等待抛错 | `serviceErrorCode(error,'device/timeout')` | `serviceErrorCode(error, DEVICE_WAIT_CODES.timeout)` | 不变 |
| agent-tool | `resultBase.online` | `state===null ? true : state==='connected'` | `deviceWaitStatus(state)===online` | 等价（null 与 connected） |
| agent-tool | wait 预检歧义 | `device/ambiguous` +「多个串口匹配该设备，请人工选择端口后再等待」 | 同 | 不变 |
| agent-tool | `waitForOnlineFirst` | `waitDevice && state!==null && state!=='connected'` | `waitDevice && status!==online` | 等价 |
| agent-tool | 状态帧歧义 / `error+device/timeout` | `device/ambiguous` / `device/timeout` | 同（走码表） | 不变 |

**两套超时没有合并**：`wait-online` 仍然用 `args.timeoutMs`（1000..60000，用例断言
`session.waitCalls[0].timeoutMs === 1000`），`flash` 仍然用 `waitForDeviceMs`（0 表示不等），
`serial_log` 仍然用 `timeoutMs`。`device-wait.js` 里没有任何超时概念，它只回答状态。

### C. 守卫盲区与过期注释

#### C1 注册表守卫改为允许列表

**改前**：禁用列表 + 单行正则。两个洞：

1. 解引用检查只认「`#registry` 后面不是 `.方法(`」这一种形状，所以**名单里没有的新方法**
   （`this.#registry.visibleSessions(...)`）会自动继承「不需要 scope」；
2. 「最新串口会话」用 `byKind\(SESSION_KINDS\.SERIAL[^\n]*` 单行匹配，写成跨行就整段溜过去。

**改后**：整段形状都是允许列表——`#registry` 只允许两种写法：赋值（字段声明/构造里）与
`this.#registry.<method>(...)`；方法名必须在 `REGISTRY_LOOKUPS`（必须带 `scope`）或
`REGISTRY_MUTATORS`（`add`/`remove`/`clear`/`uniqueId`，没有 scope 可带）里，否则直接红。
「最新串口会话」改为先用括号匹配拿到整个调用，**再从调用结束判到本条语句结尾**
（`statementEnd()`：配平括号/字符串后的第一个 `;` 或外层闭合），判据
`/\.(?:at|slice)\(\s*-1\s*\)|length\s*-\s*1/` 对整段生效、没有任何行首或定长锚点。

> 说明（复评 B1）：这块第一次改写时把「整条链」缩成了「紧跟调用的那一段」还加了 `^\s*`
> 行首锚点，于是 `.filter(...).at(-1)` / `.sort(...).slice(-1)[0]` 从红变绿——这是覆盖
> 退步，评审已指出，现按上面的「判到语句结尾」修好，M7 两条红证补在 §五。

**变异证据**见 §五 M1–M3 与 M7a/M7b；其中 M2 同时用改前判据跑了一遍：改前 0 命中（漏），改后红。

#### C2 `serial-service.js` 措辞订正

`host/serial-service.js` 的 `open()` 里 `reconnectDelaysMs` 副本写着
`non-negative numbers`，而实际规则（`host/serial-open-options.js`，四个入口唯一走的那条）
已经是 `non-negative integers`。订正为整数，并把这句副本的校验同步收紧为
`Number.isInteger(delay)`，让文案和代码说的是同一件事（§三 申报 2）。

复评后进一步：这条副本拆成「空数组」与「含非整数」两句，且与词汇表**逐字相同**
（`session/open reconnectDelaysMs must be a non-empty array` /
`session/open reconnectDelaysMs must contain non-negative integers`）。
`test/serial-service.test.mjs` 新增一条用例，期望值直接取 `parseSerialOpenOptions().message`
（不手抄），四种非法输入 + 一种合法输入都钉住（§九 N4）。

#### C3 两处过期注释

- `host/serial-open-options.js` `createSerialOpenOptions` 的文档注释里
  「the Host session, **the worker**, and the direct transport」——worker 支路已删，改为两方。
- `host/serial-session.js` 写入超时分支原本写「The worker stopped answering. …zombie
  process…」——同一个已删支路，改为「写入超时说明传输层没有应答」并保留原本的意图
  （放开 transport，避免 COM 句柄停在一个不再读写的会话上）。
- `grep -rn worker host/` 现在只剩 `operation-result.js` 的 `session/worker-close-timeout`
  用户文案条目（§七 遗留 1）。

#### C4 打开词汇表的同规则副本

`host/serial-service.js`、`host/serial-transport.js`、`host/flash-tool.js` 各有一份与
`host/serial-open-options.js` 同规则的校验副本。**本卡不删**（删要连带改调用契约，另开卡），
但守卫里加了 `architecture: a serial-open rule has exactly one home`：三处副本按签名登记成
**债务名单**（`KNOWN_OPEN_RULE_COPIES`），名单外的第二份红，销掉一份也要在名单里销账。
M6 证明新增一份会红。

## 三、行为变化申报（全部 3 处，均可判定为不可达或卡内明确要求）

1. **`serial_session wait-online` 对「不报状态」的会话改判为已在线。**
   改前 `sessionState(session) === 'connected'` 才走快速路径，状态为 `null`
   （会话对象没有 `getState`，或它返回 null）时进入等待；改后 `deviceWaitStatus(null)`
   = online 直接返回 `online:true`。真实 `SerialSession` 与所有测试替身都实现 `getState`
   并返回具体状态，因此该分支在生产不可达；这也是 `serial_log` 的 `online` 字段一直以来的
   口径（「不知道」不等于「离线」），三处此后同一口径。
2. **`serial-service.open()` 的 `reconnectDelaysMs` 副本收紧为非负整数。**
   四个入口（RPC / `session/open` 工具 / CLI 桥 / 面板）全部先过词汇表，已拒绝 `[10, 1.5]`；
   这条副本只在有人绕过入口直接调 `service.open()` 时可见。收紧后直接调用者拿到的仍是
   `session/validation-failed`；文案已与词汇表逐字一致（两条分支各自对上
   `must be a non-empty array` / `must contain non-negative integers`），用例在 §九 N4。
3. **`serial_log` 的 `online` 字段在 `getState()` 返回 `undefined` 时由 false 变 true。**
   第 1 条同一口径的边角；`sessionState()` 只在 `getState` 不存在时返回 `null`，返回
   `undefined` 需要会话自己「实现但返回 undefined」，现实不存在。

除此之外没有观察到行为变化：§二 的等价表逐行来自改前代码的路径，§五 的变异全在原地撤销，
`npm test` 969 → 986 只有新增、没有既有用例被改动或删除。

## 四、新增用例

| 文件 | 条数 | 钉住什么 |
|---|---|---|
| `test/device-wait.test.mjs`（新） | 10 | 状态表逐档（含 suspended/unknown）；码表取值；flash 的 `waitForDeviceMs=0` / 超时 / 歧义；session-tool 的已在线 / 超时 / 歧义 / 等不了；agent-tool 的歧义与超时状态帧 |
| `test/operation-result.test.mjs` | +3 | 族表结构；`SSH_TERMINAL_CODE_FAMILIES` 与四段内联判断逐码一致（13 码）；RPC 终端路由原样上报 `session/*`、`ssh/*` |
| `test/architecture.test.mjs` | +3 守卫、+2 守卫改写 | 错误码族只有一处（三种引号形态）；等设备判定只有一处；打开规则只有一处（债务名单）；注册表允许列表 + 「最新会话」判到语句结尾 |
| `test/serial-service.test.mjs`（复评 N4） | +1 | `service.open()` 的 `reconnectDelaysMs` 副本：四种非法输入被拒且码/文案与词汇表逐字相同；合法值仍通过 |

既有用例：`test/architecture.test.mjs` 里两条守卫被改写（同名同意图，判据更严：允许列表 +
整条链匹配），其余既有用例一条未改、未删（`test/` 下只有 `architecture`、`operation-result`、
`serial-service` 三个文件有 diff，后两者只有新增）。

## 五、红-绿与变异证据

每条变异都写在真实文件里、跑同一条守卫、然后按备份原样恢复（`.mutbak` 不留在树里）。

**M1 注册表别名（`const registry = this.#registry;`）**

```
✖ architecture: every session-registry lookup carries a scope
  + 'host/serial-service.js: #registry 只能写成 this.#registry.<method>(...)，别名/括号/二级属性都不在允许列表里'
```
改前守卫对该变异的判定：`old deref offenders=1`（文字层面原本就能拦，改后仍拦）。

**M2 跨行「最新串口会话」**（`byKind(` 换行后 `).at(-1)`）

```
✖ architecture: nothing else may answer "which serial session?"
  + 'host/serial-service.js: latest serial session outside findSerialSession'
```
改前守卫对该变异的判定：`old deref offenders=0, old latest-pluck offenders=0` → **绿**，
即本卡修掉的真实漏洞。

**M3 允许列表外的注册表方法**（`this.#registry.visibleSessions(...)`）

```
✖ architecture: every session-registry lookup carries a scope
  + 'host/serial-service.js: #registry.visibleSessions(...) 不在允许列表里；登记它，并说明要不要 scope'
```

**M4 把 rpc 的一处族判断改回内联**

```
✖ architecture: the error-code family boundary lives only in operation-result.js
  + 'host/rpc.js: 又内联了 ssh/ 前缀判断'
  + 'host/rpc.js: 又内联了 session/ 前缀判断'
```

**M5 把 flash 的码写回字面量**

```
✖ architecture: waiting for a device is decided only in device-wait.js
  + 'host/flash-tool.js: 又写死了 device/offline'
```

**M6 在 `session-tool.js` 长出第二份 baudRate 规则**

```
✖ architecture: a serial-open rule has exactly one home
  AssertionError: 删掉副本要在这里销账；新出现的一份说明规则又长出了第二个家
  + 'baudRate must be a positive integer'   （found 里多出 host/session-tool.js）
```

**M7a 同行中间多一跳：`.filter(...).at(-1)`**（复评 B1 的正面用例）

```
改前（首轮守卫，带 ^\s* 行首锚点）：tests 21 / pass 21 / fail 0 → 绿（漏）
修后：
✖ architecture: nothing else may answer "which serial session?"
  + 'host/serial-service.js: latest serial session outside findSerialSession'
```

**M7b 同行排序取尾：`.sort(...).slice(-1)[0]`**

```
改前（首轮守卫）：tests 21 / pass 21 / fail 0 → 绿（漏）
修后：
✖ architecture: nothing else may answer "which serial session?"
  + 'host/serial-service.js: latest serial session outside findSerialSession'
```

**M8a 族判断写成双引号：`startsWith("session/")`**（复评 N1）

```
改前（只认单引号）：tests 21 / pass 21 / fail 0 → 绿（漏）
修后：
✖ architecture: the error-code family boundary lives only in operation-result.js
  + 'host/rpc.js: 又内联了 session/ 前缀判断（startsWith("session/")）'
```

**M8b 族判断写成模板串：``startsWith(`device/`)``**

```
改前（只认单引号）：tests 21 / pass 21 / fail 0 → 绿（漏）
修后：
✖ architecture: the error-code family boundary lives only in operation-result.js
  + 'host/flash-tool.js: 又内联了 device/ 前缀判断（startsWith(`device/`)）'
```

绿：每次恢复后 `node --test test/architecture.test.mjs` 21/21 通过；交付时全量 986/986。

## 六、测试尾部

```
ℹ tests 986
ℹ suites 0
ℹ pass 986
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 92051.4
```

基线（main `c8c248c`）：`tests 969 / pass 969 / fail 0`。

## 七、涉及文件清单

- 新增：`host/device-wait.js`（L0，零 import）、`test/device-wait.test.mjs`、本记录
- 修改（Host）：`host/operation-result.js`（族表）、`host/rpc.js`（4 处改调用）、
  `host/flash-tool.js`（族 + 等设备判定）、`host/session-tool.js`（等设备判定）、
  `host/agent-tool.js`（等设备判定与码）、`host/serial-service.js`（措辞/整数）、
  `host/serial-open-options.js`（注释）、`host/serial-session.js`（注释）
- 修改（测试）：`test/architecture.test.mjs`、`test/operation-result.test.mjs`、
  `test/serial-service.test.mjs`（复评 N4，只新增一条用例）
- 修改（文档）：`docs/ARCHITECTURE.md`（L0 清单加 `device-wait`；守卫表加三行；
  「新增 RPC 路由」第 4 条写明族表只在一处）
- 未动：`host/ssh-command-guard.js`、`client.js`、`client-src/`、`host/ssh-connect.js`、
  `host/dropped-ledger.js`、`scripts/`、`index.js`

## 八、未覆盖项 / 遗留

1. `host/operation-result.js` 的 `OPERATION_ERROR_COPY` 里还有
   `session/worker-close-timeout` 的文案：worker 支路已删，这个码现在没人产生。它不是注释、
   也不是「同规则副本」，删它要确认 Client 错误表与历史日志里的旧码怎么显示——留给下一张卡。
2. `host/flash-tool.js` 的 `port/` → `flash/port-busy` 仍是内联 `startsWith('port/')`：那是
   **码改写**，不是「族内原样上报」，不在本卡列举的四处里；族表里已经备好 `port` 族，
   下一张卡要收就走 `ERROR_CODE_FAMILIES.port`。
3. `host/session-tool.js` 的「不支持等待设备」报 `device/offline`，而 `host/flash-tool.js`
   同一情形报 `device/timeout`。这是既有的不一致，本卡冻结（码与文案不变），只把它写进
   `device-wait.js` 的对照里，没有顺手改。
4. `serial-service.js` / `serial-transport.js` / `flash-tool.js` 的三份同规则副本仍在（C4
   只加守卫不删）：删除要么改调用契约，要么要确认这四个入口之外的调用者，另开卡。
5. `host/ssh-terminal-session.js`、`host/ssh-bootstrap-service.js` 里还有
   `error.code.startsWith('ssh/')`：它们属于 L2/L3 会话层自己的失败归类（不是驱动面在挑族），
   本卡不改；守卫只盯 `rpc` 与 `flash-tool` 两个驱动面入口。

## 九、评审复评（🟡 → 修复记录）

评审结论：A、B 可放行；C 的「最新会话」守卫改写丢了同行的覆盖（B1，阻塞），另两条顺手建议
（N1 族守卫引号形态、N4 `reconnectDelaysMs` 收紧零用例）由协调者指定在本轮做掉。

### B1（阻塞）：同行中间多一跳从红变绿

- **复现**：在 `host/serial-service.js` 注入
  `byKind(SESSION_KINDS.SERIAL, { scope: GLOBAL_SCOPE }).filter(...).at(-1)` 与
  `.sort(...).slice(-1)[0]`，对首轮守卫跑 `node --test --test-isolation=none test/architecture.test.mjs`
  → **21/21 全绿（漏判）**，与评审探针结论一致。
- **根因**：首轮把「整条链」实现成了「紧跟调用的那一段」，并加了 `^\s*` 行首锚点 + 200 字符定长
  截断。中间多一跳后，链首是 `.filter(` / `.sort(`，锚点失配。这不是新需求，是改前单行判据
  （`byKind(...)[^\n]*` 上无锚点的 `\.at\(-1\)|\.slice\(-1\)|length - 1`）本来就覆盖的那一档。
- **修法**：新增 `statementEnd(source, from)`（配平括号/方括号/花括号与字符串，取到本条语句的
  `;` 或外层闭合为止），判据改为「调用结束 → 语句结尾」整段，`/\.(?:at|slice)\(\s*-1\s*\)|length\s*-\s*1/`
  对整段生效，去掉行首与定长锚点。跨行、同行多跳、排序取尾三种写法同时覆盖（M2 仍红）。
- **红证**：§五 M7a/M7b（改前绿 → 改后红）。

### N1（顺手）：族守卫只认单引号

- 判据改为 `/startsWith\(\s*(['"`])(ssh|session|device)\/\1\s*\)/g`：单引号、双引号、无插值
  模板串同一处理，反向引用保证前后引号一致。
- 红证：§五 M8a/M8b（改前绿 → 改后红）。
- 边界写进守卫注释：只认「字面量前缀 + `startsWith`」这一种抄法；写成变量再比、正则、
  `slice`/`indexOf` 组合的看不见——要拦的是「同一句前缀再抄一遍」，不是做语法分析。

### N2 半条（顺手，仅文档/注释）：等设备守卫的边界

- 守卫注释写明它只拦**写死的码**，`const CODE = ...` 这类间接写法会绕过去；「哪些状态算不在线」
  这一半由 `device-wait.js` 的表叫名字，入口里残留的状态字面量不在这条守卫里。
- `docs/ARCHITECTURE.md` 对应那行同步改准：不再声称拦「各自写『哪些状态算不在线』」，
  改成「三个入口各自写死 `device/*` 的码」，并注明状态字面量不在守卫范围。
- 未加更复杂的检查（协调者明确不要求）。

### N4（顺手）：`service.open` 的 `reconnectDelaysMs` 收紧没有用例

- 这条副本拆成两句（空数组 / 含非整数），并与 `host/serial-open-options.js` **逐字相同**：
  `session/open reconnectDelaysMs must be a non-empty array` /
  `session/open reconnectDelaysMs must contain non-negative integers`。
- `test/serial-service.test.mjs` 新增一条：`[10, 1.5]`、`[10, '20']`、`[10, -1]`、`[]` 四种
  非法输入在 `service.open()` 被拒，断言 `session/validation-failed` 且
  `error.message === parseSerialOpenOptions(...).message`（期望值不手抄，直接取词汇表那句）；
  另断言 `[10, 20]` 两边都接受，证明收紧的是「非整数」而不是整条字段。

### 未做（按「别扩大范围」的指示）

N3（债务名单只认同文）、N5（session-tool 的 `ambiguous` 档只有异常透传用例）、N6（§八 残留清单
没列 `serial-session.js` 的三处 `startsWith`）、N7（`null → online` 是 fail-open，建议消费点留注）、
N8（`device/*` 字面量生产者与判定表两份，建议互留交叉引用）、N9（`ensureDeviceOnline` 的
`info?.state` 兜底是死路）。六条都不是本轮阻塞项，留给下一张卡。

### 复评自测（按评审口径）

- `node --test --test-isolation=none test/architecture.test.mjs` → `tests 21 / pass 21 / fail 0`
  （B1 改的是判据不是用例，条数不变）。
- 全量 `npm test` → `tests 986 / pass 986 / fail 0`（985 + N4 的 1 条）。
- 契约：本轮只动守卫判据、守卫注释、`service.open` 的 `reconnectDelaysMs` 文案（评审 N4 指定
  与四入口一致）与一条新用例；`client` / `ssh-connect` / `dropped-ledger` / `command-guard`、
  RPC 路由表、码值、返回形状零改动。
