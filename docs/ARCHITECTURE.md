# 架构

这份文档回答四个问题：稳定核心在哪、新能力从哪进来、什么改动算越界、谁在守这些规则。

领域词汇以 [`CONTEXT.md`](../CONTEXT.md) 为准；面向用户的行为以 [`docs/DETAIL.md`](DETAIL.md) 为准。本文只管**结构**。

## 一句话

Host 半拥有设备能力，Client 半只能通过 RPC / WebSocket 观察和操作。领域模块不认识外部世界；所有外部世界关在适配器里；组合根是唯一知道全局的地方。

## 分层

按"离外部世界多远"分层，不按"分几层好看"分层。

| 层 | 职责 | 允许依赖 | 模块 |
|---|---|---|---|
| **L0 领域核心** | 纯函数与纯数据结构。不碰 `fs`/`net`/`child_process`/串口/ssh2，也不 import 任何 npm 包 | 只有 L0 | `line-assembler` `log-ring-buffer` `esp-log` `operation-result` `ssh-failure` `ssh-options` `project-scope` `terminal-keys` `terminal-text` `text` `terminal-wait` `terminal-shell-integration` `terminal-input-arbiter` `serial-open-options` `write-data` `dropped-ledger` `device-wait` `stream-paths` `protocol` `session-state` `flash-parameters` `serial-event` `device-read-actions` |
| **L1 适配器** | 把外部世界翻译成 L0 的形状 | L0 与其他 L1 | `serial-transport` `serial-native-close` `port-catalog` `ssh-pty` `ssh-storage` `ssh-key-store` `ssh-profile-store` `ssh-bootstrap-service` `host-key-verifier` `ssh-terminal-archive` `terminal-screen` `raw-log` |
| **L2 会话** | 一个资源生命周期：id、有界缓冲、订阅者、状态机 | L0 L1 | `serial-session` `ssh-terminal-session` |
| **L3 应用服务** | 会话集合、id 分配、烧录窗口、归档、profile 编排、打开 SSH 的连接装配、串口会话的归档挂接、主机级审计 | L0–L2 | `serial-service` `ssh-profile-service` `ssh-connect` `log-persister` `host-audit`；会话集合本身由 `session-registry` 承担 |
| **L4 驱动面** | 把能力暴露给外部调用者 | L0–L3 | `stream` `ssh-terminal-stream` `xterm-assets` `agent-tool` `session-tool` `flash-tool` `ssh-tool` `host-events` `actions` `operation-registry` `host-server` `mcp-face` `client-registry` |
| **L5 组合根** | 唯一 `new` 所有东西的地方 | 全部 | `app/` 的 `main.mjs` / `launch.mjs` / `lock.mjs` / `announce.mjs` / `migrate.mjs` / `services.mjs`；DSH 插件形态的旧组合根 `index.js` 已随插件层退役删除（item 83） |
| **C Client 半** | 状态层 + 界面，只通过传输接缝说话 | L0 的共享部分 | `client-src/lib/`（纯函数、常量、`transport.js` 接缝）、`client-src/model/`（状态）、`client-src/ui/`（呈现）、`client.js`（外壳 + 组合根，44 个生成区） |

`app/`、`mcp/`、`shell/` 是三个**顶层目录**，它们不在 `host/` 的 L0–L4 里，而是各自一个进程（见下一节）。`host/`、`mcp/`、`shell/`、`client-src/` 与 `app/` 一起构成五个交付目录；`docs/`、`scripts/`、`test/` 与根文件不在这张分层表里。

### 新增的 8 个 host 模块与各自的位置

| 模块 | 层 | 允许依赖 | 为什么在这一层 |
|---|---|---|---|
| `host/protocol.js` | L0 | 只有 L0（转出 `host/stream-paths.js`） | 动作名、事件名、信封形状、协议版本、超时常量的唯一一份。主机、代理、壳、渲染层都要读同一份，属于纯数据且必须跨进程共享 |
| `host/session-state.js` | L0 | 无 | 内部状态 → 公开状态的**唯一**映射表 + 合法/非法迁移表。纯函数，零外部依赖 |
| `host/host-events.js` | L4 | L0–L3 | 事件总线：订阅、`seq`、4096 条 / 15 分钟重放环、首帧 `sessions.reset`。它把服务层的变化讲给外部听，是驱动面的一部分 |
| `host/actions.js` | L4 | L0–L3 | 动作分发：`动作名 → 服务方法`，每个动作自己的参数解析与错误包装。登记表按族按下标取 `protocol.js` 的名字，一个字都不重写 |
| `host/operation-registry.js` | L4 | 无 | 操作登记表：请求号 → 进行中/已知终态、统一期限与取消信号、`abortable`/`finish` 两类收尾策略。只做生命周期，不 import 服务 |
| `host/host-server.js` | L4 | L0–L3 | HTTP/WS 挂载：`/health` `/rpc` `/events` `/mcp`，并把 `stream.js` / `ssh-terminal-stream.js` 挂到主机自己的服务器上 |
| `host/mcp-face.js` | L4 | L0 | 17 个工具（12 既有 + v2.0 五工具）的 schema、参数校验、`工具名 → 动作名` 映射、MCP 结果形状。主机与代理都 import 它，所以它不许 import 任何服务（工具面不认识会话）；只依赖 L0（含 `flash-parameters`、`project-scope`、`serial-event`） |
| `host/host-audit.js` | L3 | L0–L1 | 主机级审计文档 `host-audit.json`（打开/关闭/改名/agent 写入/烧录/退出主机 + 守卫命中），环形保留 2000 条。SSH 域审计仍归 `ssh-audit.json`，两者不重叠 |
| `host/client-registry.js` | L4 | L0（外加登记过的 `app/announce.mjs` 一条） | 令牌 → 作用域的绑定表：`register` 发项目级令牌、`scopeOf(token)` 解析权威作用域、`revoke`。不 import 任何服务，只回答"这把令牌能看哪个项目" |

L0 大约 2,800 行，是**稳定核心**：它不含任何"怎么连设备"的知识，只含"日志长什么样、错误长什么样、终端屏幕怎么算、动作与事件叫什么名字"。换掉 `serialport` 或 `ssh2` 时 L0 一行都不用改。模块绝大多数**零 import**；目前只有五处例外：`terminal-wait` 调 `terminal-text`，`text` 也调 `terminal-text` 做控制字符清洗，`operation-result` 调 `project-scope`，`protocol` 转出 `stream-paths` 的两条路径常量，`flash-parameters` 调 `serial-open-options` 取默认波特率。

`terminal-screen` 看起来像核心，其实不是：它包着 `@xterm/headless`，是适配器。**"纯逻辑"和"不依赖外部"是两件事**，这一层按后者划线。

## 五个交付目录与层间依赖

代码按进程分目录，依赖方向与进程归属一致：能力的拥有者在中间，客户端在两侧，组合根只在最外面。

| 目录 | 跑在哪个进程 | 职责 | 允许 import 的目录 |
|---|---|---|---|
| `app/` | 主机进程（组合根） | `main.mjs`（唯一 `new` 全部对象的地方）、`lock.mjs`（管道互斥/握手/接管）、`launch.mjs`（拉起主机并等就绪）、`announce.mjs`（发现文件 + `/health` 探测）、`migrate.mjs`（`uncategorized` 三步迁移）、`services.mjs`（服务装配） | 五个目录全部 |
| `host/` | 主机进程（L0–L4） | 串口 / SSH / 日志 / 守卫 / 动作面 / 事件面的全部能力 | 只有 `host/` |
| `mcp/` | stdio 代理进程 | `proxy.mjs`（stdio ↔ 主机 JSON-RPC）、`host-client.mjs`（HTTP 客户端 + 错误翻译） | `mcp/`、`host/`、`app/` |
| `shell/` | Electron 主进程 / 渲染侧 | `main.mjs`（发现/拉起主机、开窗、退出）、`preload.mjs`（唯一暴露 `window.ioWorkbench` 的地方）、`bridge.mjs`（渲染侧传输实现）、`tokens.mjs`（壳令牌表）、`window.html` | `shell/`、`host/`、`app/` |
| `client-src/` | 渲染进程 | `lib/`（纯函数、常量、`transport.js` 接缝）、`model/`（状态）、`ui/`（呈现） | `client-src/`、`host/` |

这张表由 `test/architecture.test.mjs` 的 `LAYERS` 守卫执行（表与例外在 `test/architecture-guards.mjs`，变异夹具走同一条判据）。它是**允许列表**不是禁用列表：新目录不登记就没有调用方可以 import 它；跨层的相对 import 一律算越界，例外必须逐条登记并写明理由。

目前只有两条反向边，都是**数据单源**（宁可多一条 import 边，也不抄第二份常量），并且都记在债上：

| 反向边 | 为什么 | 销账条件 |
|---|---|---|
| `host/client-registry.js` → `app/announce.mjs` | 令牌形状（32 字节 → 43 字符 base64url）只在 root token 的产地 `app/announce.mjs` 写一次，注册表 import 它而不是抄第二份 43 | 把形状常量下沉到 L0，或让 `announce` 反过来从 `host/` 取 |
| `client-src/lib/shell-tokens.js` → `shell/tokens.mjs` | 壳令牌表是 `--sh-*` 的唯一取值来源，令牌桥必须读它而不是抄一份色值 | 壳令牌表下沉到 L0 |

## 依赖方向

```text
            ┌───────────────┐
            │  app/  L5     │  组合根：唯一 import 全部、唯一 new 的地方
            └───────┬───────┘
                    │
   ┌────────────────┼─────────────────┐
   │                │                 │
┌──▼──┐        ┌────▼────┐      ┌─────▼─────┐
│ L4  │        │  L3     │      │  scripts  │
│驱动面│        │应用服务  │      │ 开发脚本  │
└──┬──┘        └────┬────┘      └─────┬─────┘
   │                │                 │
   └────────┬───────┘                 │
            │                         │
        ┌───▼────┐                ┌───▼───┐
        │   L2   │                │  L1   │
        │  会话   │                │ 适配器 │
        └───┬────┘                └───┬───┘
            │                         │
            └──────────┬──────────────┘
                       │
                   ┌───▼───┐
                   │  L0   │  稳定核心：零外部依赖
                   └───▲───┘
                       │  只读白名单
                   ┌───┴────────┐
                   │ Client 半   │  client-src/ → client.js
                   └────────────┘
```

`shell/` 与 `mcp/` 是**客户端进程**，不在这张金字塔里：它们只许读两张纯数据表（`host/protocol.js`、`host/operation-result.js`），其余一律走动作面 / 事件面、`shell/bridge.mjs` 与 `app/` 的启动实现。DSH 插件形态的旧组合根 `index.js` 已随插件层退役删除（item 83），守卫只扫五个交付目录。

五条硬规则，`test/architecture.test.mjs` 会检查：

1. **`host/` 不得 import `client-src/`**。Host 是能力所有者，不能反过来依赖界面。
2. **`client-src/` 只能 import 共享内核白名单**（`SHARED_KERNEL`：`host/esp-log.js`、`host/terminal-keys.js`、`host/project-scope.js`、`host/stream-paths.js`、`host/protocol.js`、`host/device-read-actions.js`）。新增一项要改测试里的 `SHARED_KERNEL` 并在本文登记；白名单之外的一律算越界。
3. **L0 模块只能 import 其他 L0 模块**。不得 import npm 包、Node 内置模块或任何 L0 以外的 `host/` 模块。核心一旦认识适配器，它就不再是核心。
4. **G1 壳隔离**：`shell/` 不得 import `host/`（只许 `host/protocol.js` 与 `host/operation-result.js`），也不得 import `serialport` / `ssh2` / `koffi` 或任何 `host/*transport*`。壳一旦能碰设备，就长出第二条设备路径。
5. **G2 代理隔离**：`mcp/` 只能 import `host/mcp-face.js`、`host/protocol.js`、`host/operation-result.js`（外加 `app/` 的启动实现）。代理绕过动作面直接碰服务 = 第二条授权路径。
6. **G3 单一组合根**：`SerialLogService` / `SshConnectService` / `SessionRegistry` 只在 `app/` 里被构造。判据是"类名说不说得出来"，所以别名、跨行 `new`、动态 import、`'Session'+'Registry'` 拼接都拦得住；已登记的第二处构造记在 `COMPOSITION_ROOT_DEBT`，每格是「文件 + 类名 + 构造次数」，次数对不上（多一处或少一处）都要销账。扫描集是**产品入口与五层**（`app/` `host/` `mcp/` `shell/` `client-src/`），**不含 `scripts/`**：`scripts/bench-serial-frame-rate.mjs` 与 `scripts/bench-serial-read-backpressure.mjs` 是开发基准 harness，不在进程入口集合里，不参与 G3。债②（`host/serial-service.js` 的默认 `SessionRegistry`）由 **U38** 承接：删默认值、改为构造注入（或显式 `requireRegistry`），并从 `COMPOSITION_ROOT_DEBT` 删掉该格；在那之前守卫按构造次数兜住文件内新增。
7. **G4 名字唯一来源**：动作名与事件名只能来自 `host/protocol.js` 的常量表；`host/actions.js` 的登记表与 §4.4 一一对应（**41** 动作 = A3+B6+C7+D8+E6+F11，**15** 事件）。**在现有族内**（`host`/`sessions`/`serial`/`ssh`/`logs`/`ports`/`session`）新造一个动作名写成字面量，在任何被扫描的产品文件里都会红；**全新族**（例如 `device.reboot`）不在静态守卫的族表里，是已知边界（靠评审兜，见 `test/architecture-guards.mjs` 的 `protocolNameViolations`）。

前七条之外，`LAYERS` 守卫管的是层与层之间的方向（见上一节）；另外两条由构建期守卫保证：

8. **生成区不得读手写半**。`scripts/build-client.mjs` 在构建时检查，越界是构建失败，不是风格问题。
9. **`scripts/` 不得 import `client-src/`**。构建脚本读文件，不 import。

## 跨半共享：只有两条通道

Host 和 Client 需要共用同一份逻辑时，只能选这两条之一，**不允许各写一份**。

| 通道 | 适用 | 一致性保证 | 例子 |
|---|---|---|---|
| **逐字块** | 必须字节级一致，不能被重排或缩进 | `scripts/sync-esp-log.mjs` 复制 + `test/esp-log-drift.test.mjs` 哈希比对 | `host/esp-log.js` → `client.js` 的 `@esp-log:generated` 块 |
| **生成区** | 只需逻辑一致，可以被剥 `import`、剥 `export`、重缩进 | `scripts/build-client.mjs` 的 `REGIONS` 登记 + seam guard | `client-src/**` 全部（含接缝 `client-src/lib/transport.js`）；`host/terminal-keys.js`；`host/project-scope.js`；`host/stream-paths.js`；`host/protocol.js` |

选哪条：**有漂移哈希测试用逐字块，否则用生成区。** 新增生成区必须同时改 `REGIONS` 和本文的清单。

一个 L0 模块被两半同时使用时（`project-scope` 就是这样），它必须**注册成生成区**，否则 `renderRegion` 剥掉客户端的 `import` 之后符号在产物里不存在——测试会以 `X is not defined` 的形式告诉你漏了这一步。同时要加进 `test/architecture.test.mjs` 的 `SHARED_KERNEL`，否则 seam guard 会把客户端对 `host/` 的引用判为越界。

### 加载器边界

`client-src/lib/ui-runtime.js` 是唯一调用 DSH loader 的 `require` 去拿 React 的模块，因此它不能被当作普通 ES 模块导入——`test/client-src-isolation.test.mjs` 把它列为显式豁免，其余每个 `client-src` 模块都必须能独立 `import`。

推论：需要 `h` 或 `KIND_LABEL_KEY` 的界面模块**不要** import `ui-runtime`（那会传染不可导入性），把它们当工厂作用域里的自由变量用，并在模块头注释里写明。守卫把 `ui-runtime` 的导出当作**环境符号**，是唯一豁免。

### 生成区之间也必须 import

44 个生成区共享一个工厂作用域，所以 `ui/cards` 不写 import 也能读到 `ui/log-view` 的函数——编译器不会拦，`renderRegion` 也照样工作。这正是耦合能悄悄长出来的地方。

规则：**借用的每个符号都要 import。** 构建时 `renderRegion` 会剥掉 import 行，所以它对产物没有任何影响；它的价值是让依赖图可读、让模块能独立 `import` 进测试。`test/architecture.test.mjs` 会重算依赖图，缺 import 就失败。

`lib/ui-runtime.js` 是唯一例外（见上）。新增豁免必须同时改守卫里的 `AMBIENT_REGION` 和本文。

## 扩展点

新能力按下面的配方接入，不要另开一条路。

### 新增一个 Agent 工具

1. `host/<name>-tool.js`，导出 `create<Name>Tool({ service, ... })` 与 `register<Name>Tool(ctx, deps)`。
2. 结果一律走 `host/operation-result.js` 的 `failure()` 和四个投影，不要自己拼 `{ ok, error }`。
3. 参数解析与动作分发留在工具内部——`operation-result` 只管结果的形状（见 CONTEXT.md「操作结果」）。
4. 由组合根（`app/main.mjs` / `app/services.mjs`）把工具装到动作面或 MCP 面。
5. 测试用假 service，不起真进程：`test/<name>-tool.test.mjs`。

### 新增一个动作

1. 在 `host/protocol.js` 的 `ACTION_NAMES` 对应族里加名字（G4：动作名只有这一份）。
2. 在 `host/actions.js` 的同一族登记表里加一行 `{ P, needsObject, run }`；参数表只写这一处。
3. 真正的动作写在 `SerialLogService` 或它注入的服务里；动作层只做参数校验、作用域与错误包装。
4. 新错误码要么落在 `operation-result.js` 的 `SERVICE_ERROR_PREFIXES` 覆盖范围内，要么像 `ssh/` 那样单独成族——「这个码属于哪族」只写在同文件的 `ERROR_CODE_FAMILIES` 里，入口不要自己判前缀。
5. **人类可见的错误码必须同时加进 `client.js` 的错误表**，否则会退化成通用横幅。

如果这个动作属于某个驱动，优先走下面的「新增一个驱动能力」：参数表与处理器写在驱动声明里，`host/actions.js` 只加一行 `capabilityRow(...)`，不重复一份参数表。

### 新增一个驱动能力（F7）

`host/driver-contract.js` 是唯一的能力声明契约（`defineCapability` / `defineDriver` / `assembleDriverRegistry`）。一个能力声明能力名、参数与结果模式、影响范围、资源需求、允许入口与处理函数，并可选择映射到一个冻结动作、一个既有 MCP 工具与一个前端调用。装配期校验完整性：缺字段、驱动/能力/动作重复、非法入口、冻结动作表之外的名字、给不存在的 MCP 工具加映射，都会让 Host 在加载期直接失败。

1. 驱动文件放 `host/drivers/<name>.js`：文件内 `defineCapability(...)`，再 `defineDriver(...)`。驱动特有的安全检查（芯片/寄存器/命令词表）写在 `handler` 里，公共层不解析它们。
2. 在 `host/driver-catalog.js` 的 `DRIVERS` 里加一行——这是驱动目录之外**唯一**因新增同类驱动而改的公共文件。
3. 能力拥有公开动作时：动作名仍只从 `host/protocol.js` 取（G4）；在 `host/actions.js` 对应族加一行 `capabilityRow(ACTION_NAMES.<族>[i])`，不写参数表与处理器。
4. MCP 默认不新增工具。显式 `mcp: { tool }` 只能引用 `host/mcp-face.js` 的 `TOOL_ACTIONS` 里已存在、且原本就映射到同一个动作的工具；17 个工具与描述预算守卫不变；v2.0 五工具走独立 `debug.*` 动作表，不占 41 个公开动作。
5. `front: { action }` 只是只读映射，声明前端经哪个冻结动作调这个能力（例如 `client-src/lib/transport.js` 的 `PORT_LIST_ACTION`）；不改 UI，也不从 Host 侧 import `client-src/`。
6. 测试：契约负例放 `test/driver-contract.test.mjs`，行为差分放 `test/ports-differential.test.mjs`（迁移样例）。

### 新增一个 WebSocket 流

1. `host/<name>-stream.js`，导出 `register<Name>Stream({ webServer, connection, service, WebSocketServer })`，返回 dispose 函数。
2. 组合根（`app/main.mjs`）把流挂到主机服务器上，label 用 `serial-log: <name>`。
3. 帧格式与现有流同构（`ready` / `snapshot` / `output` / `error`），不要发明第二套握手。

### 新增一个 Client 状态模块

1. 有状态的放 `client-src/model/`，纯函数的放 `client-src/lib/`，界面放 `client-src/ui/`。
2. 在 `scripts/build-client.mjs` 的 `REGIONS` 里登记 `{ id, file }`——**不登记就不会进 bundle**，`test/architecture.test.mjs` 会拦。
3. `client.js` 里只通过 `@client-src:<id>` 标记引用它，不要手写副本。
4. 不 import `host/`（白名单除外）。需要共享纯逻辑就把源文件放进 `host/` 并登记成生成区。
5. 单元测试直接 `import` 源文件，不必过 bundle。

**`client.js` 里不该再有实现。** 它现在只剩三样东西：加载器外壳（3 行）、几行静态赋值与文档注释、以及插件注册（`inject` / `apply`，组合根）。新增界面一律进 `client-src/ui/`；如果发现自己在 `client.js` 里写函数，说明生成区还没建。

### 新增一个跨半共享的纯模块

- 需要字节级一致（配哈希漂移测试）→ 学 `host/esp-log.js` + `scripts/sync-esp-log.mjs`。
- 只需逻辑一致 → 放进 `host/` 并在 `REGIONS` 登记，学 `host/terminal-keys.js`。
- 两条都不选、在 Client 侧重写一遍 —— 禁止。

### 新增一个可见性维度

项目作用域（`host/project-scope.js`）是第一个例子，照它的形状加：

1. **词汇放在 L0**：`resolveProjectKey` / `scopeAllows`。规则只有一处，别在调用点各写一遍。
2. **注册表的查询必须带 `{ scope }`**：`get` / `sessionOfKind` / `entries` / `byKind` / `active` 都收，缺失或传裸字符串一律抛 `TypeError`。Host 内部要看全部，显式传 `GLOBAL_SCOPE`（同样由 `project-scope.js` 导出）——「省略等于不筛」这个默认值已经删掉，它以前正是跨项目可见的入口。
3. **驱动面必须把调用方的作用域解析成具体值再往下传。** `ssh_terminal` 的 `resolveSession` 就是那个漏斗：所有 action 都过它，所以筛一处就够。
4. **省略不等于"看全部"**：`resolveProjectKey(undefined)` 落进默认项目。任何"没传就全给"的默认值都会让隔离失效——测试里有一条专门盯这个。
5. **流也是读**：`subscribe` 走的是同一套 scope。WS 升级时从查询串取 `projectKey` 解析后传给 `service.subscribe`，否则"列表筛掉了、猜个 id 还能订阅"——数据照样跨边界。客户端也把 scope 带进流地址。
6. **客户端不推导，只接收**：项目键是 Host 事实（从调用方 DSH Session 的 `cwd` 得来）。`session/list` 的响应必须回传它实际筛选用的那个键，客户端在 `refreshSessions` 里采纳，之后的卡片重查、历史、设备管理都读同一个 `#projectKey`。客户端不认识的项目键一律不显示——"还不知道"不等于默认项目，更不等于全部。浏览器环境（`__DSH_BOOT__`）里没有项目字段，别去那里猜。

最容易漏的是第 5 条：列表、详情、操作都挡住了，唯独数据流没挡，而数据流恰恰是内容本身。第 6 条则是"每个消费者各写一遍 null 处理"的根治：只留一个谓词，null 的语义只有一种。

新增维度时同理：加一个 scope 参数，不要加一个谓词。谓词会长在每个调用点，作用域参数只长在漏斗上。

### MCP 显式项目（K3）

MCP 面**不推导默认项目**：17 个工具的 `inputSchema` 都由 `withProject` 把必填 `project` 放第一位（复用 L0 `projectKeyProblem`：trim 1..512、拒绝 `__proto__`/`constructor`/`prototype`、不做路径规范化）；工具不暴露 `projectKey`/`agent`/`scope`，`rpcRequest` 把 `project` 映射为 `params.projectKey` 并剥掉身份字段。Host 不把客户端自报的 `projectKey` 当授权：`/client/register` 的 `kind:'mcp'` 必须带合法项目（否则 400 `session/validation-failed`），`/rpc` 与 `/mcp` 的 `mcp` 调用必须是项目级令牌（`scope.level === 'project'`）且 `params.projectKey` 提示与令牌绑定逐字一致，否则 `session/scope-required`。Proxy 从工具参数取 `project`，用 root token 按项目调 `/client/register` 换项目级令牌（按 URL+项目缓存、in-flight 去重、LRU 32、401/重启清空重注册一次），root token 绝不用于 `/rpc`；可选 `--allow-project` / `SKYLIGHT_ALLOWED_PROJECTS`（旧名 `DSH_IO_WORKBENCH_ALLOWED_PROJECTS` 兼容回退）逐字白名单。`uncategorized` 仅作 shell/CLI 等非 MCP 入口的兼容默认保留。

### 新增一个 SSH 失败码

`host/ssh-failure.js` 加常量与分类规则，**同时**加进 `client.js` 的错误表（CONTEXT.md 已写明）。

### 新增第三种会话类型

**已经有了扩展点的雏形，但不是完整的一条路。** 现在加一种会话要动：

1. `host/session-registry.js` 的 `SESSION_KINDS` 加一个种类；
2. `host/serial-service.js` 加一个创建方法（像 `open` / `openSshTerminal`），注册时带上新种类；
3. `listSessions` 加一个投影分支——这是**唯一**还按种类分支的地方，也是刻意保留的：不同种类的对外字段本来就不同；
4. `host/protocol.js` + `host/actions.js` 加动作与处理器、一个驱动面工具、`client-src` 加模型。

`SerialLogService` 里的会话谓词已经没了：活动指针、查找、关闭、归档、presence 都走 `registry.active(kind)` / `registry.byKind(kind)` / `registry.get(id).kind`。所以第 2–3 步是**增量**，不是横切。

还差的一步：`serial-service.js` 仍同时拥有烧录窗口、终端输入、归档编排。真要加第三种会话，这些也该按种类拆出去——但那是第二步，不是前置条件。

## 腐化防护

### 可执行的守卫

| 守卫 | 位置 | 拦什么 |
|---|---|---|
| 依赖方向与核心纯度 | `test/architecture.test.mjs` | Host 反向依赖 Client、Client 越过共享内核白名单、L0 认识适配器、`client-src` 模块漏登记 `REGIONS`、生成区借用符号却不 import、会话种类谓词回流 |
| **G1 壳隔离** | `test/architecture.test.mjs`（判据在 `test/architecture-guards.mjs`） | 壳 import 服务模块、原生包（`serialport`/`ssh2`/`koffi`）或 `host/*transport*`；说明符写成转义、常量模板插值、拼接、`createRequire`/`getBuiltinModule`、静态 `file:` URL 也一样拦 |
| **G2 代理隔离** | 同上 | 代理 import `mcp-face` / `protocol` / `operation-result` 之外的 host 模块（同一套解码后的说明符判据） |
| **G3 单一组合根** | 同上 | 三个服务类在扫描集（`app/` `host/` `mcp/` `shell/` `client-src/`，**不含 `scripts/`**）里被构造或引用（别名、跨行 `new`、动态 import 取属性、拼接出的类名都算）；已登记的第二处构造必须**按登记的构造次数**真实存在，多一处/少一处都红 |
| **G4 名字唯一来源** | 同上 | 协议表与 `host/actions.js` 登记表对不上（动作数 ≠ 41 / 事件数 ≠ 15 / 缺行 / 多行 / 重名）；**现有族内**的 `<族>.<成员>` 新名字以字面量出现在被扫描的产品文件里（全新族不在静态守卫范围，边界已明示） |
| **分层 `LAYERS`** | 同上 | 五个交付目录之间反向或跨层 import（壳回指 `client-src/`、主机依赖客户端、渲染层碰 `shell/main.mjs`）；登记的反向边必须真实存在 |
| 生成区 seam | `scripts/build-client.mjs` | 生成区读手写半 |
| 共享块漂移 | `test/esp-log-drift.test.mjs` | `@esp-log` 块与 `host/esp-log.js` 不一致 |
| 生成区隔离 | `test/client-src-isolation.test.mjs` | 生成区模块不能独立 `import`（`ui-runtime` 豁免）；区域间越权借用由 `architecture.test.mjs` 的依赖图检查拦 |
| 会话查找必须带 scope | `test/architecture.test.mjs` | 注册表查找漏传 scope、`#registry` 的别名/括号/未登记方法、第二个「找活动串口会话」入口（含跨行与链上多跳取最后一个） |
| 错误码族只有一处 | `test/architecture.test.mjs` | `actions` / `flash-tool` 内联 `startsWith('ssh/')` 之类的族判断（单引号、双引号、模板串都算；族表在 `operation-result.js`） |
| 等设备只有一个判定口 | `test/architecture.test.mjs` | 三个入口各自写死 `device/*` 的码（判定表在 `device-wait.js`；入口里残留的状态字面量不在这条守卫里） |
| 打开规则只有一处 | `test/architecture.test.mjs` | 打开词汇表之外的第二份同规则校验（现存三份副本记在守卫的债务名单里，删一份要销账） |
| 作用域规则只有一份 | `test/architecture.test.mjs` | `requireScope` 之外的重复校验、同一条报错文案出现两次 |
| SSH 打开只有一个入口 | `test/architecture.test.mjs` | `serial-service` 又引用档案服务、`ssh-tool` 自己判 profileId、`profileResolved` 回流标志复活 |
| SSH 存储装配只有一处 | `test/architecture.test.mjs` | `dataDir`、路径拼接或 credentials 三选一在 `ssh-storage.js` 之外出现 |
| 守卫本身的有效性 | `test/architecture-guard-mutations.test.mjs` | 每条结构守卫都配「故意违规」夹具：换写法（别名、跨行、`\u`/`\x` 转义、模板插值、拼接、`createRequire`/`getBuiltinModule`、静态 `file:` URL）必须报红，还原后必须绿 |
| 全部行为 | `npm test` | 其余一切 |

### 一个会咬人的坑

`client.js` 是构建产物，工作副本应当保持 LF。如果为了回滚用了 `git restore`，git 会按 `core.autocrlf` 写成 CRLF，而 `host/esp-log.js` 仍是 LF——`@esp-log` 漂移测试会失败，看起来像内容被改坏了，其实只是行尾。跑一次 `node scripts/sync-esp-log.mjs` 规范化即可。

同理：手工删 `client.js` 里的代码块时不要靠行号，也不要用"下一处 `    }`"猜函数结尾——手写半的缩进不统一，且 `@esp-log` 块会混在相邻的 gap 里。用内容锚点加括号匹配，删完立刻跑 `node scripts/build-client.mjs` 让 seam guard 复核。

### 评审五问
每个改动合入前问一遍，答不上来就说明结构没想清楚：

1. 这个改动让哪个模块多知道了什么？它该知道吗？
2. 新代码属于 L0 还是 L1？**L0 里出现 `fs` / `net` / `child_process` / 真实 `Date.now`，就是放错了层。**
3. 新增的跨半引用走的是两条通道之一吗？
4. 新增的错误码进 Client 的错误表了吗？
5. 这是不是"第三种 X"？现有代码里有没有一张谓词表要跟着改？有的话，先抽扩展点再新增。

**人机分工（v1.3 起与上面五问一起答）**：逐项写明操作由谁发起、人需要看什么、人工操作的具体便利、与 Agent 同时操作时如何避免冲突。串口/SSH 这类直接输入可保留人工入口；需要持续掌控设备执行状态的调试由 Agent 执行，人只观测并通过对话调整。

### 什么时候该拆一个文件

**不按行数判。** 行数只说明它承载的领域有多大。拆分的判据是下面三条，任一条成立才拆：

1. **有多个变更理由** —— 两类改动经常为了不同的原因改同一个文件。这是边界的定义，也是唯一硬的一条。
2. **依赖没有被强制** —— 没有测试或守卫拦得住越界，耦合可以悄悄长。
3. **一句话说不清职责** —— 描述它需要"以及"。

三条都不成立时，拆它会把内聚的代码换成隐式的回调边：调用方从"调一个对象"变成"调三个对象并自己保证顺序"，耦合没减少，只是从文件内部搬到了文件之间。

反例（**不要**照着做）：`serial-log-model.js` 的七个领域共享 `#publish()` 和会话记录，拆开需要为每个领域设计回调；`serial-service.js` 的烧录窗口、终端 I/O、归档共用 `noteDeviceLost` / 归档钩子，且几乎总是一起改。两个文件都大，但都只有**一个**变更理由。

正例：`session-registry`（原来是 17 处谓词，第 1 条成立）、`session-view`（原来是投影混在状态机里，第 2 条成立）、`client.js` 的呈现层（第 2 条：界面能改到状态层，反向不行）。

### 什么时候更新本文

改分层、加共享通道、加扩展点、推翻或新增一条「已接受的决定」——同步改这份文档。依赖方向被破坏时测试会失败；但"扩展点清单"和"重开条件"只能靠人维护，测试管不了。

## 已接受的决定

这些不是遗漏，是判断过的结果。每条都写明**重开条件**——条件成立就重开，不成立就不要动它。没有重开条件的"待还的账"只会诱使下一个人继续拆，把内聚的代码拆成回调边。

| # | 决定 | 理由与重开条件 |
|---|---|---|
| 1 | `client.js` 只剩 3 行加载器外壳、约 11 行静态赋值与注释、102 行插件注册 | 组合根必须知道全局，留在 `client.js` 是有意的。**重开条件**：出现第二条注册路径 |
| 2 | `serial-service.js`（1,076 行）仍是 Host 门面：会话生命周期 + 烧录窗口 + 终端 I/O + 归档 | 会话簿记已交给 `session-registry`（谓词 17 → 0）。剩下三块共用 `noteDeviceLost`、归档钩子和 `#publish`，且几乎总是一起改——拆开只会让 RPC 从调一个对象变成调三个并自己保证顺序。**重开条件**：烧录窗口或终端 I/O 开始为了与另外两块无关的原因改动。**已按此条件执行一次（item 32）**：只把「打开 SSH」搬进 `ssh-connect`，串口簿记、烧录窗口、终端 I/O、归档仍留在这里 |
| 3 | 两条跨半共享通道并存（逐字块 / 生成区） | 各有理由：逐字块要求字节一致（有哈希漂移测试），生成区可以被剥 import 和重缩进。选择规则写在「跨半共享」一节。**重开条件**：出现第三类共享需求，或漂移测试开始频繁失败 |
| 4 | `serial-log-model.js`（3,860 行）保持一个类、七个领域 | 领域图在文件头，所有权已定：`#history` 归 store，投影（`visibleLines` / `lineId` / `buildSessionView`）已是纯函数。七个领域共享 `#publish()` 与会话记录，拆开需要为每个领域设计回调。**重开条件**：某个领域不再需要 `#publish` 或会话记录——那时它就能像 `session-view` 一样搬走 |
| 5 | `ssh/screen-unavailable` 在真实会话上不可达（`SshTerminalSession` 总有屏幕） | 测试替身用它代替"没有屏幕的会话"。**重开条件**：那批测试改用假 PTY |
