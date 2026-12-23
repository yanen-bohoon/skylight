# 新一代技术架构阶段 2A —— F4 传递背压 / F5 关闭语义 自测记录（item 102）

- 分支：`arch-tech-stage2a`
- 基点：`84fb9be`（阶段 1A+1B 已并入；`git merge-base main HEAD` = `84fb9be581d8…`）
- 范围：F4（P1，Electron 桥处终止的 WS 背压）、F5（P2，双端订阅关闭语义）
- 未触碰：公开 41 动作、12 MCP 工具/描述、CLI、UI、错误码族、数据格式；`host/actions.js`、
  `host/mcp-face.js`、`host/protocol.js`、`client-src/**`、`client.js`、1B WIP / 真实设备 / 安装包

---

## 1. F4：传递背压

### 1.1 链路与补的断点

```text
串口/SSH 驱动 → Host 合帧与环形缓冲 → Host WS（已有 8 MiB 兜底 + 源头回压）
    → shell/bridge.mjs 的 ws 客户端（主进程持续抽干）
    → shell/main.mjs  sendToSender(webContents.send)   ← 本卡补：按订阅的字节额度 + ACK credit
    → preload createChannel（交给渲染层监听器后回 ACK）
    → 渲染层模型 / xterm
```

- 主进程不再把 `WebContents.send` 当无反馈管道：每条声明了 `credit` 的订阅有一份
  `FrameCredit`，记录「已送出、渲染端还没 ACK」的字节。
- 慢渲染端**不会停住主进程读 Host WS**：主进程仍把 Host 的每一帧读走，超出额度的可丢帧
  （串口 `data`、SSH 二进制）只丢给这一条订阅并记账；Host 的采集、归档和其它读者不受影响。
- 主进程 → preload 的队列上界由这里保证，不再依赖「Host 单帧 ≤ 256 KiB」这种单帧界。

### 1.2 额度参数（`shell/frame-flow.js`）

| 项 | 值 | 依据 |
|---|---:|---|
| 帧上限（Host 三条流） | 256 KiB | 既有切帧上限 |
| 流（logs / SSH 终端）高水位 | 4 MiB = 16 帧 | 明显低于 Host 8 MiB 兜底，桥先动作 |
| 流低水位 | 1 MiB = 4 帧 | 4:1 回滞，避免 ACK 回来几帧就再次触顶 |
| events 高水位 | 2 MiB = 8 帧 | 事件帧与日志帧频率/体积不同，单独预算 |
| events 低水位 | 512 KiB | 同上 |

- 额度按 **UTF-8 字节**计（`payloadByteLength`），不是 UTF-16 码元；中文日志不会被低报。
- 在途为 0 时允许一个超大单帧发出（否则比上限还大的帧永远发不出）；其余情况要求
  「在途 + 本帧 ≤ 高水位」。因此队列峰值 ≤ `max(高水位, 单帧)`。
- 默认值可由 `createElectronShell({streamFlow, eventsFlow})` 注入；生产不传。
- 渲染端 ACK 携带**字节数**（不是帧大小队列）：SSH PTY chunk 可以只有几个字节，
  按帧存大小会让「4 MiB 数据额度」对应几百万个 JS 数字，元数据反而撑破内存界。

### 1.3 协议与状态机

| 通道 | 方向 | 载荷 | 语义 |
|---|---|---|---|
| `skylight:subscribe` | preload → main | `{kind, subscribeId, credit:true, since/query 或 sessionId/transport/query}` | 建立订阅。`subscribeId` 是 preload 生成的本次订阅号；未声明 `credit` 的旧 driver 保持直送 |
| `skylight:stream-ack` | preload → main | `{subscribeId, bytes}` | 帧已交给桥接层监听器；主进程扣减在途字节 |
| `skylight:unsubscribe` | preload → main | `{subscribeId}` | 精确关闭这一条 carrier（F5） |
| `skylight:events` / `skylight:stream:<id>` | main → preload | 原帧 / `{close:true, code, reason}` | 帧与关闭信封；关闭信封不占数据额度 |

- **流（日志 / SSH）到限**：进入限流态，只丢 `data`/二进制；`state`/`error`/`exit`/
  `stats`/`dropped`/`snapshot`/`screen` 等控制帧仍尝试送达。ACK 回到低水位后关闭旧
  carrier 并**用同一份请求参数重订阅**；串口首帧是环形缓冲快照、SSH 首帧是
  `screen=1` 的无头屏幕，渲染层模型按既有语义整段替换，视图与 Host 重新一致。
  限流期间没转发的帧数/行数记进 `subscriptionStats()` 的 `streamDropped*` 并打一条
  `warn`（gap 标记）；用户永久丢失的行数仍只认 Host 快照/`dropped` 帧里的账。
- **events 到限**：不丢帧后继续跑，而是给渲染层发 `{close:true, code:1013,
  reason:'backpressure'}` 并释放订阅。客户端（`client-src/ui/shell-wiring.js`）用最后
  收到的 seq 作为 `since` 重连；Host 对仍在环里的区间回放、对过期/越界 since 只发
  `sessions.reset`。两条路都能重新对齐。
- **其它读者**：额度按订阅独立；A 的限流/重订阅不改变 B 的 carrier、顺序或内容。
- **旧订阅兼容**：未带 `subscribeId`/`credit` 的订阅（旧 preload/driver/测试替身）没有
  ACK 通道，按原行为直送；不会因为拿不到 ACK 在第一帧后永久停摆。生产 preload、
  截图驱动 preload 共用 `shell/preload-kernel.mjs`，都自动带新协议。
- **senderFrame 加固**：RPC / subscribe / unsubscribe / ACK 若带 `event.senderFrame`
  且 `frame.parent` 非空（子 frame），拒绝；RPC 返回既有 `host/unauthorized`，其余通道
  记 warn 后忽略。旧 Electron/测试替身没有该字段时放行。URL allowlist 未做（见 §7）。

### 1.4 改动位置

| 位置 | 改动 |
|---|---|
| `shell/frame-flow.js`（新增） | `STREAM_FLOW_LIMITS`/`EVENTS_FLOW_LIMITS`、`normalizeFlowLimits`、`payloadByteLength`、`classifyStreamPayload`、`FrameCredit`（字节在途额度） |
| `shell/ipc-channels.mjs` | 新增 subscribe/unsubscribe/stream-ack/events 通道名与 `streamChannelOf`（两端唯一来源） |
| `shell/preload-kernel.mjs` | 每帧交给监听器后回 `{subscribeId, bytes}` ACK；UTF-8 字节逐码元计数；关闭/主进程 close 帧统一走一次 `closeOnce` |
| `shell/main.mjs:612` | `subscriptionDiagnostics`、`streamLimits`/`eventsLimits` |
| `shell/main.mjs:991` | `recordStreamGap` / `enterStreamThrottle` / `closeEventsForBackpressure` / `deliverCredited` / `deliverFrame` |
| `shell/main.mjs:1093` | `attachCarrier`（carrier 代次校验）、`resubscribeStream`（快照恢复） |
| `shell/main.mjs:1155` | `skylight:subscribe` 新协议；`skylight:stream-ack`；`skylight:unsubscribe` |
| `shell/main.mjs:1265` | `subscriptionStats()` 内部诊断面（active/credited/throttled/outstanding/峰值/gap/重订阅/events 断开次数） |

### 1.5 证据（测试）

`test/shell-subscribe-backpressure.test.mjs`（7 条，全部走真实 `createElectronShell` 的
`skylight:subscribe`/`stream-ack` 处理器，假 electron + 假 sender + 假 carrier）：

| 证据 | 用例 |
|---|---|
| renderer 不 ACK：20 帧只送出额度内的一部分；`maxOutstandingBytes ≤ 600`；gap 帧/行数准确；限流期间 carrier 不关（Host 仍被抽干）；ACK 回低水位后重订阅、快照覆盖全部 20 行、旧 carrier 监听摘净、随后实时帧继续 | `F4 流：renderer 不 ACK 时在途字节有界…` |
| events：每个事件帧都远小于 100 字节上限，但累计在途触限 → 主进程发 `{close:true, code:1013}` 并释放；重连按最后收到的 seq 传 `since`；reset 帧照常送达 | `F4 events：多帧累计到限必须断开…` |
| 慢 A 与快 B 同 sender：A 限流时 B 的 10 帧全部按序送达；A 的「送达 + 丢弃 = 提供总数」= 10（主进程没有停读 Host）；A 重订阅不改变 B 已送达序列 | `F4 慢读者不拖住采集也不影响其它订阅…` |
| 额度按 UTF-8 字节；在途为 0 时单个超大帧可发一次，之后必须等 ACK | `F4 额度按 UTF-8 字节计…` |
| SSH 终端：二进制块可丢、`state` 控制帧在限流态仍送达；恢复重订阅带 `screen=1`，`screen` 帧送达 | `F4 SSH 终端：二进制输出可丢…` |
| 未声明 credit 的旧订阅保持直送，不被额度误伤 | `F4 未声明 credit 的旧订阅保持直送…` |
| 子 frame 的 subscribe 不建 carrier；子 frame 的 ACK 不扣主 frame 额度；子 frame 的 RPC 回 `host/unauthorized` | `F5 加固：非主 frame 的订阅/ACK/RPC 被拒绝…` |

`test/preload-seam.test.mjs` 同步更新：订阅载荷带 `subscribeId`/`credit`；每收一帧后
最后一条 IPC 是 `skylight:stream-ack {subscribeId, bytes}`（字节数按 UTF-8 计算）。

---

## 2. F5：关闭语义

### 2.1 协议

- **订阅**：preload 每次 `events()`/`stream()` 生成新的 `subscribeId`，先挂 `ipcRenderer`
  监听再发 subscribe（首帧 reset/snapshot 不会被监听竞态吃掉）。
- **关闭**：`socket.close()` 与主进程发来的 `{close:true}` 走同一个 `closeOnce`：
  幂等、只派发一次 `close` 事件、移除**这一条** `ipcRenderer` 监听，并发送
  `skylight:unsubscribe {subscribeId}`。
- **主进程精确关闭**：按 `sender + subscribeId` 找到那一条 sub，只释放它的 carrier 与
  `message`/`close` 监听；同 sender 的其它流（另一个 session、events）不受影响。
  同通道重订阅仍保留原有的「旧连接替换」语义（页面重载场景）。
- **`:send` 死接口删除**：主进程从未注册过 `${channel}:send`；SSH 输入走 `ssh.write`
  RPC。保留一个永远静默丢数据的 `send` 比删掉更危险，因此从 preload socket 上删除。
- **窗口关闭/导航/应用退出**：沿用既有 `cleanupSender`（`destroyed` /
  `did-start-navigation` / 窗口 `closed` / `before-quit`），新协议只是在同一收尾里多删
  一个 `byId` 索引。
- **senderFrame 加固**：见 §1.3；主 frame 限制已做，URL allowlist 未做并说明。

### 2.2 证据（测试）

`test/shell-subscribe-lifecycle.test.mjs`（5 条；生产 preload kernel 与真实
`createElectronShell` 的 IPC 处理器同步对接）：

| 证据 | 用例 |
|---|---|
| 同一 sender 两条流：关闭 A 后 A 的 ipcRenderer 监听归零、carrier 只关 A、B 仍收帧；重复 close 只派发一次；`socket.send` 已不存在 | `F5: preload close 幂等…` |
| 同一 sender 反复订阅/关闭 **100 次**：每次订阅监听 1、关闭后 0；100 条 carrier 全部恰关一次、监听摘净；sender 的 `destroyed`/`did-start-navigation` 监听回基线；subscribe/unsubscribe 各 100 条 | `F5: 同一 sender 反复订阅/关闭 100 次后…` |
| 主进程先 close、本地再 close、随后导航与 sender 销毁：close 事件仅一次、carrier 仅关一次、不抛、订阅回 0 | `F5: 导航/主进程关闭与本地 close 竞争幂等…` |
| events 与 stream 并行：关闭 events 不影响 stream 的 carrier/监听/帧 | `F5: events 与 stream 并行订阅…` |
| 窗口关闭沿用既有清理：2 条订阅的 carrier、sender 监听、订阅计数全部回基线；迟到本地 close 幂等 | `F5: 窗口关闭沿用既有清理…` |

---

## 3. 变异验证（红 / 恢复）

每次变异前备份、跑完恢复并核对 md5；恢复后的完整用例集全绿。

| 变异 | 红证据 | 恢复 |
|---|---|---|
| **去 ACK credit**：`shell/main.mjs` 的 `flow` 恒为 `null` | `shell-subscribe-backpressure`：**5 红 / 7**（流、events、A/B、SSH、senderFrame-ACK 用例；「旧订阅直送」「UTF-8 纯函数」两条按设计仍绿） | 恢复 md5 `b365e23d5cf8514dbf4e376226921aa1`；7/7 绿 |
| **去 gap**：`recordStreamGap` 直接 return | `shell-subscribe-backpressure`：**3 红 / 7**（流 gap 计数、A/B 的「送达+丢弃=提供总数」、SSH 丢弃计数） | 恢复 md5 `b365e23d…`；7/7 绿 |
| **关闭不移除监听**：`shell/preload-kernel.mjs` 的 `detach` 不调 `removeListener` | `shell-subscribe-lifecycle`：**5 红 / 5**（每次关闭后 ipcRenderer 监听仍在） | 恢复 md5 `6f11cfdfe6de85e2c0757902b6240270`；5/5 绿 |
| **carrier 误伤**：unsubscribe 按 sender 释放全部订阅 | `shell-subscribe-lifecycle`：**2 红 / 5**（「关闭 A 不影响 B」与「events 与 stream 并行」；单订阅的 100 次循环按设计仍绿） | 恢复 md5 `b365e23d…`；5/5 绿 |

---

## 4. 全量测试

运行方式（WSL 需要显式 git 目录，否则 `.gitattributes`/编码守卫会因 worktree 的 Windows
gitdir 路径报红）：

```sh
GIT_DIR=/mnt/c/Users/Administrator/Documents/projects/dsh-io-workbench/.git/worktrees/dace \
GIT_WORK_TREE=/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/dace \
node --test --test-isolation=none "test/*.test.mjs"
```

| 口径 | 总数 | 通过 | 失败 | 跳过 |
|---|---:|---:|---:|---:|
| 基线 `84fb9be`（任务卡给定） | 1808 | 1791 | 7 | 10 |
| 本卡 | **1820** | **1803** | **7** | **10** |
| delta | **+12** | **+12** | 0 | 0 |

新增 12 条：`shell-subscribe-backpressure` 7、`shell-subscribe-lifecycle` 5。
`test/preload-seam.test.mjs` 更新既有断言（订阅载荷新增 `subscribeId`/`credit`、收帧后
新增 ACK），不增删用例数。

7 条红名单与基线逐条一致，仍只有：

- ensure-electron 4：`版本一致…`、`dist/version 缺失…`、`已装 45.7.0…`、`重装后版本仍不对…`
- host-composition 2：`every registered action reaches a real dependency`、`profiles, guard and log settings…`
- intermittent-tools 1：`serial_session open forwards presence options…`

**已知偶发**：首次全量运行时 `client.test.mjs` 的
`a burst of data frames repaints once per interval…` 曾在并发负载下红一次
（`2 !== 1`）。该条是仓库既有偶发（U1/U24/U32/U7 评审记录均有记载），与 F4/F5 改动
无调用关系（纯渲染层模型测试）；单独复跑 **3/3 绿**（118–134 ms），最终全量运行中为绿。
`architecture`、`encoding`、`client-src-drift`、`host-contract` 等守卫在最终全量里均绿。

---

## 5. 对外契约核对

- **41 动作 / 12 MCP 工具**：`host/actions.js`、`host/mcp-face.js` 未改；`host-contract` 全绿，未新增工具。
- **CLI / UI / client-src / client.js**：未改；`client-src-drift` 绿。
- **错误码族**：未新增；RPC 子 frame 拒绝复用既有 `host/unauthorized`。
- **数据格式**：Host RPC 信封、`/events` 与两条数据面流的帧格式未改。新增内容只存在于
  **壳内部 IPC**：`skylight:subscribe` 的 `subscribeId`/`credit`、`skylight:stream-ack`、
  `skylight:unsubscribe`，以及流恢复时重订阅（Host 本来就会对每个新订阅发
  snapshot/screen）。`socket.send` 属于从未接线的死接口，已删除。
- **mcp-face 900/1200**：未触碰。
- **`host/stream.js` / `read-backpressure.js`**：未改；源头回压与 Host 8 MiB 兜底保持原样，
  本卡只补 Electron 桥这一段。

---

## 6. 文件与提交

改动文件（7 个）：

- 新增：`shell/frame-flow.js`、`test/shell-subscribe-backpressure.test.mjs`、
  `test/shell-subscribe-lifecycle.test.mjs`
- 修改：`shell/main.mjs`、`shell/preload-kernel.mjs`、`shell/ipc-channels.mjs`、
  `test/preload-seam.test.mjs`、`deliverables/U-新一代技术-阶段2A-F4-F5-自测记录.md`

提交前 `git status` 干净；`git merge-base main HEAD` = `84fb9be`。提交信息（中文）：
`feat(shell): 阶段 2A F4 传递背压与 F5 订阅关闭语义`。

---

## 7. 未验证 / 遗留

1. **真实 Electron 窗口 + 人为卡死渲染层**：F4 的「不 ACK」用假 sender/IPC 替身验证，
   没有在真实窗口里用 `Atomics.wait`/长任务把渲染进程按住再恢复；真实 Electron 的
   `webContents.send` 队列峰值与 RSS 未测。
2. **真实高码率设备**：没有接板跑 5 Mbaud/持续大日志；`FrameCredit` 的 4 MiB/2 MiB 是按
   单帧 256 KiB 与 Host 8 MiB 兜底推导的预算，不是实测调参结果。
3. **Host `/events` 直连客户端（无 Electron 桥）**：`host/host-server.js` 的
   `sendFrame` 仍未加 `bufferedAmount` gate；本卡的对象是「WS 背压在 Electron 桥处终止」
   的桥后段，DSH/浏览器直连 `/events` 的慢消费者不在本卡范围，未改 Host 协议行为。
4. **URL allowlist**：senderFrame 只做了主 frame 限制；`file://…/window.html` 在开发、
   打包、截图驱动三种环境的 URL 形态不同，未做 URL 白名单，避免误杀主 frame。
5. **旧 preload（未声明 credit）**：升级后若渲染进程仍跑旧 preload（未重新加载），
   该订阅按 legacy 直送、不受 F4 额度约束；这是有意的兼容路径，不是新协议的已验证形态。
6. **控制帧硬上界**：限流态下控制帧仍会发送并计入在途，没有额外的「控制帧第二道上界」；
   Host 的 state/stats/error/exit/snapshot/screen 都是低频小帧，但未构造控制帧洪泛用例。
7. **快照恢复的滚动位置/DOM 细节**：恢复走渲染层既有 `snapshot`/`screen` 语义（整段替换
   + 视口夹取），没有做「限流恢复后用户滚动位置/选中集合」的界面级验收。
8. **1B WIP / 设备 / 安装**：未查看、未改动。
