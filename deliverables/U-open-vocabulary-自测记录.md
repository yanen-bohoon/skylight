# 自测记录 · U-open-vocabulary 串口打开入参词汇统一（item 34）

分支：`open-vocabulary`（基于 main `5beb343`；分支最初切自 `979fe7a`，评审后已 rebase）
工作区：`/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/open-vocabulary`
未 push、未开 PR。

## 结论

打开串口请求现在只有一个词汇表：`host/serial-open-options.js` 的
`parseSerialOpenOptions()` 负责校验、默认值与归一，四个入口只把结果包进自己的响应形状。
同一份输入在 RPC、Agent 工具 open、Agent 工具 wait-online 建会话、CLI 桥四处得到相同的
接受/拒绝结论与同一句拒绝文案。

## 一、验收标准逐条自测

| # | 验收标准 | 自测方法 | 结果 | 证据 |
|---|---|---|---|---|
| 1 | `serial-open-options.js` 升格为唯一词汇表：校验 + 默认值 + 归一，一个函数产出 service 可直接用的 options；不新建模块 | 读代码 + `test/serial-open-vocabulary.test.mjs` 直接调用 `parseSerialOpenOptions` | 通过 | 入口层唯一：四个打开入口全部只调 `parseSerialOpenOptions`；服务层直调保护另见 §八#3。`parseSerialOpenOptions({path:' COM3 '})` → `{ok:true, options:{baudRate:115200, path:'COM3'}}`；模块无 `fs/net/child_process/npm` import |
| 2 | 词汇表是 L0 纯函数，只做形状与取值裁决 | `test/architecture.test.mjs` 的 L0 依赖方向守卫 | 通过 | L0 18 条守卫全绿；`serial-open-options.js` 零 import |
| 3 | RPC 认的全部字段（含 framing）工具侧也认 | 字段矩阵 17 字段 × 合法/非法/缺省 × 4 入口 | 通过 | 表驱动用例 3/3 绿；7E1 专项用例绿 |
| 4 | CLI 不加新参数，服务端按同一套规则校验它发来的字段 | `scripts/serial-cli.mjs` 未改；CLI 桥接收词汇表结果 | 通过 | `git diff -- scripts/serial-cli.mjs` 为空；表驱动 CLI 列覆盖合法/非法/缺省 |
| 5 | 默认值只在词汇表一处（baud 115200 等） | `grep -rn 115200 host/ index.js`；枚举 grep | 通过 | `host/` 中唯一默认值在 `serial-open-options.js:12`，其余是注释里的说明文字；framing 枚举只在词汇表定义，其它模块 import |
| 6 | RPC 不再强制 baud，缺省取 115200 | 表驱动 `baudRate/omitted` + 既有 RPC 用例 | 通过 | 四入口缺省均落 `baudRate=115200`；`{}` 仍因缺 path 被拒 |
| 7 | 严格度按最严那套：字段集取 RPC，`reconnectDelaysMs` 取工具旧规则（非负整数） | 表驱动每行比较 `{ok, code, message}`；另测 `[10, 1.5]` | 通过 | 17×3 行全部一致；拒绝码统一 `session/validation-failed`；`[10, 1.5]` 四入口同拒、同文案 |
| 8 | 错误形状不变，各入口回自己的码，文案由词汇表唯一给出 | 表驱动断言 code 集合 + message 集合大小=1 | 通过 | RPC/工具/CLI 桥均 `session/validation-failed`；消息逐字相同 |
| 9 | 删除入口里重复的 baud/framing/kind/stableId/reconnectDelays 校验与默认值 | diff + `grep` | 通过 | `rpc.js` 删除 124 行 `validateOpenPayload`；`session-tool.js` 删除本地常量与逐字段校验；bridge 改为词汇表 |
| 10 | 保留 `createSerialOpenOptions` 拼 serialport 参数的能力 | `test/child-transport.test.mjs` | 通过 | 原用例不改仍绿（含 `{path:'COM18'}` → `baudRate:115200, autoOpen:false`） |
| 11 | 只做 open 入参；不碰写入解码、SSH 打开、UI、CLI 参数 | diff 范围检查 | 通过 | `write-data.js`、`ssh-*`、`client.js`、`client-src/`、`scripts/serial-cli.mjs` 均无改动 |
| 12 | `index.js` 若直传需改 | 检查 `index.js` | 不适用 | `index.js` 只装配 service/handler/bridge，不直接解析 open 入参；无 `service.open(` 调用 |
| 13 | 表驱动测试（字段 × 合法/非法/缺省 × 四入口） | 新建 `test/serial-open-vocabulary.test.mjs` | 通过 | 17 字段 × 3 形态 × 4 入口；另有 7E1 专项与词汇表文案用例 |
| 14 | 架构守卫 + 变异证明 | `test/architecture.test.mjs` 新守卫 + 临时注入 115200 | 通过 | 注入后红：`host/rpc.js: a second baud default (115200)`；撤销后 18/18 绿 |
| 15 | 红-绿顺序 | 先写用例后实现 | 通过 | 见「五、红-绿证据」 |
| 16 | 环境准备 | `node_modules` 已由工作区预置；`npm ls --depth=0` 全部依赖在位；`docs/DETAIL.md` 等从主仓拷贝 | 通过 | 9 个依赖齐全；manifest 文档用例绿 |

## 二、字段矩阵

基线合法请求：`{ path:'COM3', baudRate:115200, stableId:'usb-1', presencePolicy:'intermittent' }`。
每个字段跑合法值、非法值、缺省三行；四入口分别驱动 RPC `session/open`、工具 `action=open`、
工具 `action=wait-online` 建会话、CLI 桥 `action=open`。

| 字段 | 合法 | 非法 | 缺省 | 归一/默认 |
|---|---|---|---|---|
| path | `' COM7 '` → `COM7` | 空串 + strict → 拒 | intermittent 下允许缺省 | trim；非空才输出 |
| baudRate | 9600 | 0 / 字符串 / 小数 | **成功，取 115200** | 正整数；唯一默认值 |
| kind | native | usb | 不输出 | 枚举 native/bridge/unknown |
| stableId | `' usb-2 '` → `usb-2` | `''` / 42 | intermittent 下拒 | trim；非空 |
| autoReconnect | true | `'yes'` | 不输出 | boolean |
| presencePolicy | intermittent | mark | 不输出（服务按 strict） | 枚举 strict/intermittent |
| absenceTimeoutMs | 500 | -1 / 1.5 | 不输出 | 非负整数 |
| waitForDeviceMs | 500 | 1.5 | 不输出 | 非负整数 |
| reconnectDelaysMs | `[10,20]` | `[]` / `[10,1.5]` / 含非数字 / 负数 | 不输出 | 非空数组，元素为非负整数（最严口径；RPC 旧规则收小数，现收紧） |
| maxLines | 500 | 0 / 字符串 | 不输出 | 正整数 |
| maxBytes | 65536 | `'1024'` | 不输出 | 正整数 |
| dataBits | 7 | 4 / 9 / `'8'` | 不输出（服务默认 8） | 5/6/7/8 |
| parity | even | mark | 不输出（服务默认 none） | none/even/odd |
| stopBits | 2 | 1.5 / 3 / `'1'` | 不输出（服务默认 1） | 1/2 |
| flow | rtscts | hardware | 不输出（服务默认 none） | none/rtscts |
| rts | true | `'yes'` | 不输出（服务默认 false） | boolean |
| dtr | true | 1 | 不输出（服务默认 false） | boolean |

四入口一致的拒绝文案（词汇表唯一给出，前缀统一为 `session/open`）：

- `payload must be an object`
- `requires a non-empty path`
- `baudRate must be a positive integer`
- `presencePolicy must be strict or intermittent`
- `intermittent presencePolicy requires a stableId`
- `kind must be native, bridge, or unknown`
- `stableId must be a non-empty string`
- `autoReconnect must be a boolean`
- `absenceTimeoutMs must be a non-negative integer`
- `waitForDeviceMs must be a non-negative integer`
- `reconnectDelaysMs must be a non-empty array`
- `reconnectDelaysMs must contain non-negative integers`
- `maxLines must be a positive integer`
- `maxBytes must be a positive integer`
- `dataBits must be 5, 6, 7, or 8`
- `parity must be none, even, or odd`
- `stopBits must be 1 or 2`
- `flow must be none or rtscts`
- `rts must be a boolean`
- `dtr must be a boolean`

## 三、行为变化清单（必须申报）

| # | 入口 | 变化 | 说明 |
|---|---|---|---|
| 1 | RPC `session/open` | 不传 `baudRate` 现在成功，取 115200 | 以前返回 400 `session/validation-failed` |
| 2 | Agent 工具 `serial_session` | 开始接受 `dataBits/parity/stopBits/flow/rts/dtr/maxLines/maxBytes` | 以前 framing 静默丢弃；现在 AI 能开 7E1 |
| 3 | CLI 桥 `open` | 非法值现在被拒，回 `session/validation-failed` + HTTP 400 | 以前零校验透传，错误可能落到 `port/open-failed` 或 `cli/failed` |
| 4 | 四入口 | 拒绝文案统一为词汇表的一套（除 baudRate 一句外与 RPC 旧文案逐字相同） | 其余 19 句与 RPC 旧文案逐字相同；baudRate 一句的变化单列在 #12。工具原来的 `open requires a non-empty portPath` 等不再出现 |
| 5 | Agent 工具 | `stableId: ''` 现在被拒 | 以前 trim 后当没传，容忍空串；按 RPC 严格度统一 |
| 6 | RPC `session/open` | `reconnectDelaysMs` 收紧为非负整数数组 | RPC 以前收非负有限数（含 `[10, 1.5]`），现在同工具旧规则拒非整数；这是收紧，不是放宽。工具 schema 的 items 保持 `integer`；按冻结决定 4「最严那套」统一 |
| 7 | Agent 工具 | 非 open 动作不再校验与动作无关的 open 字段 | 例如 `{action:'status', baudRate:0}` 以前报校验错，现在忽略该字段；open 请求本身的严格度不变 |
| 8 | Agent 工具 wait-online | 仅在可能按设备身份查/建会话时校验 open 字段 | 纯 `sessionId` 查询保持原来的 `session/not-found` 路径；建会话固定 intermittent + waitForDeviceMs=0，走同一词汇表 |
| 9 | CLI 桥原始 JSON | `kind/waitForDeviceMs/maxLines/maxBytes` 若出现在 payload 中会被校验并下传 | CLI 命令行没有新增参数，`scripts/serial-cli.mjs` 仍只发原来的字段；这是服务端接受集合与 RPC 对齐 |
| 10 | flash-tool / read-backpressure | 仅把 `115200` 字面量改为 import 词汇表常量 | 无行为变化；用于满足「默认值只有一处」的 grep 约束 |
| 11 | Agent 工具 wait-online | `presencePolicy:'strict'` 且无 path 时，错误码由 `session/not-found` 变为 `session/validation-failed` | 改前该组合先落到「找不到会话」；改后按打开词汇表先判缺 path。语义更准，保留；这是**错误码变化**（不只是文案），特此申报 |
| 12 | RPC `session/open` | `baudRate` 非法时文案由 `session/open requires a positive integer baudRate` 改为 `session/open baudRate must be a positive integer` | 文案统一的唯一例外：新句采用工具旧措辞。有客户端按字符串匹配拒绝文案时需注意 |

## 四、异常场景自测

| 场景 | 期望 | 结果 |
|---|---|---|
| RPC 传 `{}` | 拒（缺 path），`session/validation-failed` | 通过 |
| RPC 只传 `{path}` | 成功，baudRate=115200 | 通过（新增表驱动） |
| 工具开 7E1 | 成功，service 收到 7/even/2 | 通过（新增专项） |
| 工具 open 空 stableId | 拒，文案与 RPC 相同 | 通过 |
| CLI 发 `baudRate:0` | HTTP 400，`session/validation-failed` | 通过 |
| CLI 发合法但只有 4 个原字段 | 成功，缺省 baud=115200 | 通过 |
| wait-online 只有 stableId、无 path | 成功建待机会话，落调用方项目 | 通过（既有 intermittent/project-isolation 用例） |
| wait-online 无 stableId 无 sessionId | `session/not-found`（不误报校验错） | 通过（既有用例） |
| 既有 service.open 直调省略 framing | 仍由 SerialSession 默认 8N1 none | 通过（既有 serial-service 用例未改） |
| `createSerialOpenOptions({path})` | 仍返回 `baudRate:115200, autoOpen:false` | 通过（既有 child-transport 用例未改） |
| 词汇表 shape 错误（null/数组） | 拒，`payload must be an object` | 通过 |
| RPC 发 `reconnectDelaysMs:[10,1.5]` | 拒，`session/validation-failed` + `must contain non-negative integers`；四入口同拒 | 通过（新增表驱动 + 探针） |
| wait-online + `presencePolicy:'strict'`、无 path | `session/validation-failed`（改前 `session/not-found`；已在 §三#11 申报） | 通过（探针实测 `code=session/validation-failed`） |

## 五、红-绿证据（rebase 前）

### 红（先写用例，未实现词汇表）

```text
$ node --test test/serial-open-vocabulary.test.mjs
SyntaxError: The requested module '../host/serial-open-options.js'
does not provide an export named 'parseSerialOpenOptions'
✖ test/serial-open-vocabulary.test.mjs
ℹ tests 1  ℹ pass 0  ℹ fail 1

$ node --test test/architecture.test.mjs
✖ architecture: serial open request rules live only in serial-open-options.js
AssertionError [ERR_ASSERTION]: host/rpc.js must import the one open vocabulary
```

### 绿（实现后）

```text
$ node --test test/serial-open-vocabulary.test.mjs
✔ serial open: the same input gets the same verdict at all four entry points
✔ serial open: the agent tool now accepts full 7E1 framing
✔ serial open vocabulary: success shape and rejection copy
ℹ tests 3  ℹ pass 3  ℹ fail 0

$ node --test test/architecture.test.mjs
✔ architecture: serial open request rules live only in serial-open-options.js
ℹ tests 18  ℹ pass 18  ℹ fail 0
```

### 受影响既有用例（rebase 后重取）

```text
$ node --test test/session-tool.test.mjs test/intermittent-tools.test.mjs \
    test/host-rpc.test.mjs test/serial-cli-bridge.test.mjs test/serial-service.test.mjs \
    test/project-isolation.test.mjs test/child-transport.test.mjs test/flash-tool.test.mjs
ℹ tests 148  ℹ pass 148  ℹ fail 0
```

### 全量 `npm test`（rebase 前，WSL 实测）

```text
ℹ tests 976
ℹ suites 0
ℹ pass 971
ℹ fail 5
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 100130.569328
```

5 条失败全部是改动前就存在的环境限制，与本次改动无关：

1. 3 条 `test/encoding.test.mjs` 的 git 属性用例：WSL 下 worktree 的 `.git` 指针是
   Windows 路径（`C:/…/.git/worktrees/open-vocabulary`），子进程 `git` 退出 128。
   显式给 `GIT_DIR/GIT_WORK_TREE` 重跑，6/6 全绿（已实测）。
2. 2 条 `test/serial-cli-launcher.test.mjs` 的 TEMP/TMP 用例：Windows 专属语义，
   Linux/WSL 下期望路径不成立。
3. 基线（改动前）同一轮是 972 tests / 966 pass / 6 fail；多出的一条
   `断流判据` 是 3.4s 时序抖动，本次已通过。基线另 5 条与本次完全相同。

### rebase 后复测（main `5beb343`）

评审把分支 rebase 到 main `5beb343`，树差只有 `serial-session.js` 补回一行 `import {`（见评审报告 §四）。
基线数字以 rebase 后的树为准：

```text
# 协调者 / 评审环境（canonical）
ℹ tests 992
ℹ pass 992
ℹ fail 0
```

本 WSL 环境用同一命令复跑 rebase 后基线为 `992 tests / 986 pass / 6 fail`，6 条全部是已知环境项或已知抖动，
与本次代码无关：3 条 `encoding.test.mjs` 的 git 属性用例（worktree `.git` 指针是 Windows 路径）、
2 条 `serial-cli-launcher.test.mjs` 的 Windows-only TEMP/TMP 用例、1 条 `断流判据` 时序抖动。
下面「修复后复测」给出最终数字；两套环境数字并列，不混用。

修复 B1/B2 后本环境实测：

```text
$ node --test --test-isolation=none \
    test/serial-open-vocabulary.test.mjs test/architecture.test.mjs \
    test/session-tool.test.mjs test/intermittent-tools.test.mjs \
    test/host-rpc.test.mjs test/serial-cli-bridge.test.mjs \
    test/serial-service.test.mjs test/project-isolation.test.mjs \
    test/child-transport.test.mjs test/flash-tool.test.mjs
ℹ tests 169
ℹ pass 169
ℹ fail 0
```

其中词汇表用例 3/3、架构守卫 18/18、受影响既有用例 148/148（rebase 后重取）。
`reconnectDelaysMs:[10,1.5]` 已在四个入口同拒并共用整数文案；`wait-online + strict 无 path`
探针实测 `session/validation-failed`。

修复后全量 `npm test`（本 WSL 环境，最终一轮）：

```text
ℹ tests 992
ℹ suites 0
ℹ pass 985
ℹ fail 7
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 102137.058412
```

7 条失败均与本次 diff 无关，且都在已知清单内：5 条稳定环境项（3 条 `encoding` 的 git 属性用例、
2 条 `serial-cli-launcher` 的 Windows-only TEMP/TMP 用例）＋ 2 条时序抖动
（`断流判据`，以及评审报告 §六/N9 已定量分析的 `暂停溢出`）。`暂停溢出` 单跑
`test/dropped-ledger.test.mjs` 为 10/10 全绿；本轮全量并发下才触发。协调者/评审环境
（无该 WSL 指针与 Windows 语义限制）的 canonical 结果仍是 `992 / 992 / 0`。

## 六、架构守卫与变异证明

守卫：`test/architecture.test.mjs` 的
`architecture: serial open request rules live only in serial-open-options.js`。

- 正向：`rpc.js`、`session-tool.js`、`serial-cli-bridge.js` 必须 import 并调用
  `parseSerialOpenOptions(`。
- 反向：`host/**/*.js` 与 `index.js`（注释剥离后）除词汇表外不得出现 `115200`、
  `[5,6,7,8]`、parity/flow/kind/presencePolicy 枚举数组。

变异：

```text
$ printf '\nconst MUTANT_BAUD_RATE = 115200;\n' >> host/rpc.js
$ node --test test/architecture.test.mjs
✖ architecture: serial open request rules live only in serial-open-options.js
AssertionError [ERR_ASSERTION]: import the default/enums from host/serial-open-options.js instead of restating the open request
+ [ 'host/rpc.js: a second baud default (115200)' ]
- []
MUTATION_EXIT:1

$ cp /tmp/rpc.mutation.bak host/rpc.js
$ node --test test/architecture.test.mjs
ℹ tests 18  ℹ pass 18  ℹ fail 0
RESTORED_EXIT:0
```

## 七、涉及文件清单

新增：

- `test/serial-open-vocabulary.test.mjs`：字段矩阵 × 4 入口表驱动测试、7E1 专项、词汇表文案单测。

修改：

- `host/serial-open-options.js`：新增 `parseSerialOpenOptions`（校验/默认/归一）与共享常量；
  保留并复用 `createSerialOpenOptions`（serialport 参数组装）。
- `host/rpc.js`：删除 124 行 `validateOpenPayload` 及本地枚举；`session/open` 改调词汇表。
- `host/session-tool.js`：删除本地 baud 默认、kind/presencePolicy 枚举、逐字段校验与
  `normalizeReconnectDelays`/`openOptionsOf`；open 与 wait-online 建会话改调词汇表；
  PARAMETERS 补 framing/maxLines/maxBytes。
- `host/serial-cli-bridge.js`：`open` 改调词汇表；CLI 参数未改。
- `host/serial-session.js`：删除本地 framing 枚举与默认常量，改为从词汇表 import；
  `baudRate` 默认用 `DEFAULT_BAUD_RATE`。
- `host/serial-transport.js`：两处 `baudRate = 115200` 改为共享常量。
- `host/serial-worker.js`：openPort 的 baud 默认改为共享常量。
- `host/serial-service.js`：`[5,6,7,8]` 投影改用 `DATA_BITS_VALUES`。
- `host/read-backpressure.js`：码率兜底改用 `DEFAULT_BAUD_RATE`（无行为变化）。
- `host/flash-tool.js`：esptool baud 默认改用 `DEFAULT_BAUD_RATE`（无行为变化）。
- `test/architecture.test.mjs`：新增唯一词汇表守卫。

未改（确认未新增重复实现）：

- `scripts/serial-cli.mjs`（CLI 参数与协议原样）。
- `host/write-data.js`、`host/ssh-*`、`index.js`、`client.js`、`client-src/**`。

## 八、未覆盖项 / 遗留问题

1. **无真实硬件**：未在真实串口上验证 7E1/2-stop-bit 的电气行为；测试止于 service 入参与
    worker open 消息层面。
2. **CLI 端到端未接真串口**：CLI 桥用假 service 验证接受/拒绝；真串口打开沿用既有
   `serial-cli-bridge` 用例覆盖的路径。
3. **服务层仍保留防御性校验**：`serial-service.open()` 对 presencePolicy/path/absence/
   reconnect 的检查是内部不变量，保护直接调用 service 的测试与未来入口；「打开请求」的
   入口校验已全部收口到词汇表（守卫扫 `host/` 与 `index.js`）。此外
   `serial-service.js:419-437`、`serial-transport.js:636`、`flash-tool.js:125` 各有一处同规则
   副本，从四个入口不可达、非本卡引入；按协调者裁定本卡不动，另开「守卫盲区」卡处理。
4. **serial-session / serial-transport 的对象默认值仍在应用侧生效**：默认值常量已只在
   词汇表定义，二者 import 使用；它们不是请求解析器，直接 `service.open()` 的调用者仍
   享受兜底默认（既有行为未变）。
5. **`index.js` 没有直传 open**：任务里的第四入口条件不成立，已在验收表标注；表驱动
   的第四列因此使用 wait-online 建会话（真实存在的第四条解析路径）。
6. **文档已入库**：main `aa6ce5e` 起 `docs/ARCHITECTURE.md`、`docs/DETAIL.md`、`CONTEXT.md`
   已被跟踪，本分支可直接读取；本次未改这些文件。
7. **npm ci**：工作区已预置 `node_modules`（`npm ls --depth=0` 九个依赖齐全），未重复安装。
