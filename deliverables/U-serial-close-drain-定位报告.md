# U-serial-close-drain 定位报告（v2，方向已更正为「设备 → 电脑」接收侧）

- **任务**：只定位不改产品代码
- **环境**：Windows x64，Node v24.15.0，`serialport@13.0.0` / `@serialport/stream@13.0.0` / `@serialport/bindings-cpp`；分支 `yanen-bohoon/serial-close-drain`（= `main` 的 `cb2e371`，与 `Documents/projects/dsh-io-workbench` 逐字一致，仅行尾不同）
- **真机**：`COM18` = `USB\VID_303A&PID_1001`（ESP32-S3 USB Serial/JTAG，微软 `usbser.sys`）。**本轮无法用它做接收侧实测**：`COM18` 一直被 `DeepSeek Harness.exe` 占着（`Opening COM18: Access denied`），我没有抢端口、没有杀桌面端（详见 §7）
- **证据**：`deliverables/evidence/U-serial-close-drain/`（脚本 + 原始输出）
- **v1 的 TX 结论保留在附录 A**（「上传数据」= 我们往外发时仍然成立），正文全部按接收侧重做

---

## 0. 先答一个问题：「暴风」不是设备名

`暴风` 在 owner 原话里是**副词**（「暴风式地发数据」），不是那台外部设备的型号；我也没有任何通道去读它的型号、波特率、每秒行数。这三个数直接决定「物理上必须等多久」，请 owner 补：**设备型号 / 波特率 / 每秒多少行、每行多少字符（或直接用 §7 的脚本量出 MB/s）**。

判据很简单：USB CDC 原生口（如 ESP32-S3 的 USB Serial/JTAG）**波特率只是名义值**，真实速率可以到 MB/s；而真正的 UART 桥（CH340/CP210x）上限就是 `波特率/10` 字节每秒。所以「剩余未交出的字节 ÷ 实际线速」才是物理下限，跟配置里写的 115200 未必有关系。

---

## 1. 结论（接收侧）

**接收洪水本身几乎不花 Host 的时间：整条接收链路在 4.4 MB/s 洪水下每帧只占 ~3.6 ms，`close()` 里与接收有关的开销实测 0.06–0.64 ms。** 所以「断开要等很久」不可能是「Host 在把接收队列吐完」——它只可能是下面三件事之一：

1. **驱动层**：`CloseHandle` 在一个「还在被高速读、驱动里还有已收数据」的句柄上不返回。此时断开 = `min(驱动收手时间, 1800 ms)`（实测兜底 1800–1815 ms 准点生效），**但兜底只调 `port.destroy()`，不释放 COM 句柄**（真机已证：destroy 后重开 `COM18` → `Access denied`）→ 端口真正可用的时刻仍等于「驱动吐完」，无上限。
2. **界面层**：渲染被洪水帧占满，点击排队到洪水停下来才被处理（`serialport`→WS→模型这一段模型成本只占单线程 ~7%，剩下的是 DOM 渲染，本机量不到，见 §7）。
3. **端口被占用**（例如面板里另一个会话没关、或另一个实例在跑）。

**一句话区分 1 和 2（owner 5 秒可回答）**：点「断开」后，
- 「正在断开…」**立刻出现但停很久** → 点击已被处理，等的是 Host 的 `session/close`（= 1，驱动）。
- 按下去**几秒都没反应/状态迟迟不变**（洪水停了才变） → 点击在排队（= 2，渲染）。

§7 留了一个**全程只读**的现场脚本，能在真实洪水下把 1 变成实测数字。

---

## 2. 接收链路逐段：谁在等

| # | 段 | 位置 | 是不是等待点 | 实测/性质 |
| --- | --- | --- | --- | --- |
| 1 | 驱动读 → `data` 事件 | `bindings-cpp/src/serialport_win.cpp:506`（ReadThread/ReadFileEx） | 否（常驻后台线程） | USB CDC 每 64 B 一个事件 |
| 2 | `LineAssembler.push` | `serial-session.js:907` `#handleData` | 否 | 计入下面每帧成本 |
| 3 | 33 ms 批处理 | `serial-session.js:1381` `#queueDataFrame` | 否 | **速率一高就被 2000 行 / 256 KB 上限抢先**，见 §3 |
| 4 | 环形缓冲 append | `serial-session.js:1348` `#appendLines` | 否 | 有界：100 000 行 / 32 MB，满了走 `dropped` |
| 5 | WS 序列化 + `ws.send` | `host/stream.js:129-140` | 否（**不 await**） | `bufferedAmount > 8 MB` 时整帧丢弃 data 帧（state 帧不丢） |
| 6 | `close()`：`#stopStats` + `#flush()` | `serial-session.js:723`、`:1324` | 否 | 实测残留 **0.06–0.64 ms** |
| 7 | `#detachTransport()` | `serial-session.js:854`（**在第一个 await 之前同步执行**） | 否 | 见 §4：关闭期间不会再处理入站数据 |
| 8 | `transport.close()` → `binding.close()` | `serial-transport.js:225`、`bindings-cpp/dist/win32.js:54` | **是** | `CancelIoEx(handle, NULL)` + `CloseHandle`，在 libuv 线程池里 |
| 9 | 兜底定时器 + `port.destroy()` | `serial-transport.js:273` / `:280` | 制造上限，且**假解套** | 1800–1815 ms 返回，句柄不释放 |
| 10 | 客户端追帧（WS → 模型 → DOM） | `client-src/model/serial-log-model.js:1076`、`:4169` | 部分 | 模型最坏 2.73 ms/帧；DOM 未测 |

---

## 3. 实测：接收洪水下 Host 的接收与关闭

真实 `SerialLogService` / `SerialSession` / `SerialPortTransport`，只有最底层 `SerialPort` 换成「按速率持续吐 64 B 包」的替身；订阅端额外做一次 `JSON.stringify`，等价于 `stream.js` 里 `ws.send(JSON.stringify(frame))` 的开销。

| 目标速率 | 实际喂入 | 帧/s | 行/帧 | 线上 MB/s | 最大帧 | stringify 占用 | 进程 CPU | `close()` 总 | 其中 `transport.close()` | 残留（`#flush`+簿记） |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 0.65 MB/s | 0.42 MB/s | 21.5 | 161 | 0.33 | 26 KB | 3.3 ms/s | 7.8% | **1.43 ms** | 0.52 | 0.64 |
| 2.7 MB/s | 1.73 MB/s | 21.4 | 658 | 1.35 | 88 KB | 9.6 ms/s | 5.4% | **0.75 ms** | 0.09 | 0.07 |
| 8 MB/s | 5.28 MB/s | 22.4 | 1921 | 4.11 | 200 KB | 22.4 ms/s | 13.2% | **1.05 ms** | 0.06 | 0.06 |
| 8 MB/s（先停洪水再关） | 5.68 MB/s | 24 | 1938 | 4.43 | 200 KB | 31.2 ms/s | 24.2% | **3.66 ms** | 0.16 | 0.13 |

读法（直接回答「`#pendingData` 是不是一直满、`flush()` 是不是清一次又被立刻填满」）：

> 第一行含 JIT 预热，「进程 CPU」一列只看量级，不要横向对比首行。

- **不是「一直在满」**：0.65 MB/s 时每帧只有 161 行，2.7 MB/s 时 658 行，33 ms 节拍说了算。
- **但 8 MB/s 时确实被上限抢先**：每帧 1921 行 ≈ 2000 行上限，帧率高到 ~22 帧/s，这时「清一次立刻又填满」成立；帧体积也顶到 ~200 KB。
- **`close()` 里的 `#flush()` 只做一次，没有反复无用功**：残留 0.06–0.64 ms（含 `#stopStats`、状态机、`getStats`）。
- 洪水再猛，Host 侧 CPU 也就 13–24%（其中 WS 序列化 9–31 ms/s），**接收链路不是断开的瓶颈**。

---

## 4. 「关闭期间还在处理入站数据吗」——不会

`close()` 的第一段（`#manualClose=true` → `#stopStats()` → `#flush()` → `#releaseTransport()` → `#detachTransport()`）**全同步、没有任何 await**，`#detachTransport()` 在 `await transport.close()` 之前就摘掉了 `data` 监听。所以从点击到 close 结束之间，事件循环没有机会插入新的 `data` 回调。

实测（让替身驱动的 close 故意慢，洪水全程不停）：

| 驱动 close 语义 | `close()` 总 | 其中 `transport.close()` | close 起始→transport.close 之间的残留 | **close 期间收到的 data 帧** | 句柄释放 |
| --- | --- | --- | --- | --- | --- |
| 驱动慢 300 ms | 310 ms | 309 ms | 0 ms | **1 帧**（就是 `#flush()` 攒下的那批，在 `#setState` 时发出） | 是 |
| 驱动永不返回 | 1813 ms | 1813 ms | 0 ms | **1 帧** | **否** |

所以：**入站数据不会拖住 `transport.close()`**；关闭时唯一还会被发出去的就是那 1 帧（≤256 KB）。同时注意 `close()` 并没有清 `#dataFlushTimer`（只在 `#flushDataFrame` 里清），但因为这个一次性 flush 已经发生，最多也就多触发一次空 flush。

---

## 5. 子进程传输这条路（`ChildProcessSerialTransport`）——有真 bug

用真实 `ChildProcessSerialTransport` + 假子进程（像 `serial-worker` 一样 16 ms/64 KB 批推 data，收到 `{type:'close'}` 后按参数退出）：

| 场景 | `close()` 耗时 | 结果 |
| --- | --- | --- |
| worker 立即退出（4 MB/s 洪水） | **165 ms** | 正常，但**多余地执行了 forceKill** |
| 同上，但把 forceKill 换成空实现 | **16 ms** | 证明那 ~150 ms 全是多余的 forceKill |
| worker 300 ms 后退出 | 436 ms | 正常 |
| worker 1500 ms 后才退出 | **1145 ms 后抛错** | 报 `session/close-timeout`，可 worker 是被杀掉的 |
| worker 永不退出 | 1142–1154 ms 后抛错 | 正常报错（但提前了，见下） |
| 无洪水 / 256 KB/s / 4 MB/s | 134 / 143 / 163 ms | 洪水本身只加 ~30 ms |

根因（代码级）：`#waitForExit` 的 waiter 被这样调用——

```js
for (const waiter of [...this.#exitWaiters]) waiter();   // serial-transport.js:739
// ...
const finish = (value) => { ... resolve(value); };       // :796 / :801
```

`waiter()` 不带参数 → `resolve(undefined)` → `close()` 里的 `let exited = await ...`（`:545`）拿到 `undefined`，`if (!exited)`（`:546`、`:551`）判成「没退出」。**后果两条**：

1. **干净的退出也会走 force-kill**：Windows 上 `defaultForceKill` 用 `spawnSync('taskkill', ...)`，实测阻塞事件循环 ~135–155 ms（还可能在 PID 被系统复用后误杀别的进程树）。
2. **真正用 force-kill 杀掉之后，又会被判成失败**：抛 `session/close-timeout`，`session.close()` 进 `error` 状态、RPC 报错 → 用户看到「断开失败」，其实端口已经自由了。

生产 `index.js:44` 用的是 in-process 传输，所以这个 bug 现在不发作；但**如果按附录 A 的方案 E 回退到子进程传输当兜底，必须先修它**，否则每次关闭白付 ~150 ms、还把成功报成失败。

---

## 6. 面板追帧的成本（"点不动"这一侧）

真实 `SerialLogModel`（`client-src`），按 20 帧/s 的到达节奏喂：

| 帧规模 | JSON.parse | 单帧模型成本（解析+合并+快照+节流发布） | 折合 CPU | `closeSession()` |
| --- | --- | --- | --- | --- |
| 2000 行 / 261 KB（最坏帧） | 0.87 ms | **2.73 ms** | 54.6 ms/s ≈ 5.5% | 1.89 ms |
| 160 行 / 20 KB（0.65 MB/s 时的真实帧） | 0.12 ms | 0.97 ms | 19.4 ms/s ≈ 2% | 0.96 ms |

即：**模型这一层不可能让点击卡住几秒**。每帧的热点是 `#handleFrame` 里 `[...record.lines, ...incoming]` 的整表复制 + `#buildSnapshot()` 全量重建（`serial-log-model.js:1079`、`:4169`），最坏 2.7 ms/帧。剩下的（React 重渲染 + 2000 行 DOM）在 Node 里量不到，是 §7 的未覆盖项。

WS 侧不会堵 Host：`stream.js` 不 await `ws.send`，且 `bufferedAmount > 8 MB` 时直接丢 data 帧。但**丢掉的是用户正在看的数据**，且 state 帧永远发——所以「已断开」这个状态帧可能排在一堆积压的 data 帧后面，客户端要先把它们消化完才轮到它。

---

## 7. 未覆盖项（别当成已证）

1. **真实驱动在「接收洪水 + 有挂起读」时 `CloseHandle` 到底卡多久**：本轮 `COM18` 被 `DeepSeek Harness.exe` 占着（`Access denied`），我既没抢端口也没关桌面端。上一轮在空闲态实测过：`close` 3.0–3.8 ms、`destroy` 后重开 `Access denied`（句柄没释放）——**空闲态它是配合的，洪水态未知**。这是本报告唯一的关键推断。
2. **DOM / React 渲染成本**量不到（本会话无浏览器控制权）。模型只占 ~5%，剩下必须真界面里量。
3. DSH 桌面端 `connection.fetch` 传输层不在本仓库，`session/close` 是否有排队/超时没查。
4. 生产装的 `client.js` 是构建产物，我用的是同 commit 的 `client-src`。
5. 本轮没有真机 RX 数据速率（设备型号/速率待 owner 提供）。

**现场只读验证（给我方或 owner 跑，零写入）**：`deliverables/evidence/U-serial-close-drain/rx5-现场只读验证.mjs`

```bash
# 先在面板里断开同一端口的会话（否则会 Access denied，那本身也是证据）
node rx5-现场只读验证.mjs COM18 115200 5000
```

它会走真实产品路径：`service.open` → 收 5 秒 → `service.close`，输出实际 RX 速率（MB/s、帧/s、行/帧、最大帧）、`close()` 总耗时与 `transport.close()` 分段、最后几个 state 帧、以及**关闭后能否立刻重开**（= 句柄有没有真的释放）。它不发一个字节，也不改 DTR/RTS。

---

## 8. 修复方案（接收侧，只给方案）

> 前提：手动断开的语义是「我现在就放手」，不是「把已经收到的都显示完」。

### A. close 前先 `flush()`（弃掉驱动里未交出的接收数据）
`port.flush()` = `PurgeComm(PURGE_RXCLEAR|PURGE_TXABORT|PURGE_TXCLEAR)`（`bindings-cpp/src/serialport_win.cpp:949`），先清掉驱动缓冲再 `close`。
- 代价：host 里一行；风险：丢掉驱动里最后一小段数据（用户既然按了断开，就是不要了）；契约：无变化。
- 注意：这会同时清 TX，附录 A 里它也是「立刻断」的关键；对烧录路径无影响（烧录期间串口不在会话手里）。

### B. 把 close 限界降下来 + 界面二次点击强制
`closeTimeoutMs` 1800 → 300–500 ms，超时就「flush + close」并把状态如实上报；界面允许在 `disconnecting` 期间再点一次「强制断开」。
- 代价：一个默认值 + 界面按钮；风险：第二次点击要能打断第一次的 close（现在 `#closing` 去重到同一 promise）；契约：**需要**给 `session/close` 加可选 `force: true`（或新端点），这是本报告唯一要 owner 拍板的契约变更。

### C. 修掉「超时后只 `destroy`」的句柄泄漏（先做，收益最大）
兜底分支改成 `flush()` + 真 `close()`，或保留句柄等 `binding.close()` 回来再置空；未真释放前状态不要报 `disconnected`。
- 代价：小，纯 host；风险：驱动彻底不返回时仍需 E 兜底；契约：无（若推迟「已断开」的语义需确认）。

### D. 接收侧帧预算收紧（治「界面追不上」）
把 data 帧的字节上限从 256 KB 降到 32–64 KB（`MAX_PENDING_DATA_BYTES`），并把 `stream.js` 的丢弃门限从 8 MB 降到 1–2 MB；客户端把 `#handleFrame` 的整表复制改成增量并入 + 一次 rAF 批量 `#publish`。
- 代价：中等，host + client；风险：丢帧策略变化会影响「日志完整性」的观感；契约：帧契约不变（只是更小更频），但 `dropped` 统计会更常见。

### E. 子进程传输当兜底（先修 bug）
`#waitForExit` 的 `waiter()` 必须传 `true`；`defaultForceKill` 不要在「已退出」时调 `taskkill`，且优先用 `child.kill()` 而不是按 pid 去 kill 树。
- 代价：小（两处）；修好后才敢用它当兜底；契约：无。

**推荐顺序**：C（泄漏真 bug）→ A（让 close 真的快）→ B 的界面部分（体验兜底）→ D（洪水下的流畅度）→ E（驱动彻底不配合时的最后手段，先修 bug）。

---

## 9. 界面侧缺口

- `disconnecting` 期间**没有任何二次入口**：`cards.js:602`（`connectDisabled = connecting || disconnecting`）、`panel.js:255`（关闭标签按钮同样 disabled）、`serial-log-model.js:1894`（`#closing` 去重到同一 promise，快捷键也打不出第二枪）。
- 只有一句 `正在断开…`（`i18n.js:57`），没有「已收 N 行、驱动还剩多少」，也没有「强制丢弃」。
- **close RPC 没有客户端超时**：`closeSession` 的 `AbortController` 只在 dispose 时中止 → Host 真挂住时界面会永远停在「正在断开…」。
- `disconnecting` 不拦发送（`model-normalizers.js:51` 只覆盖 presence 态和 `reconnecting`），此时发送只会拿到 `session/not-connected`。
- 洪水下 `dropped` 帧的提示只更新计数，没有告诉用户「你现在看到的是抽样」。

---

## 附录 A：v1 结论（仅适用于「上传数据 = 我们往外发/烧录」这条读法）

已实测、仍然有效，留作对照：

- 真机空闲 `close`：**3.0–3.8 ms**；`port.destroy()` 后重开 `COM18` → **`Access denied`**（destroy 不释放句柄）。
- 写入侧从不等待：256 KiB 排队时 `session/write` 仍 **1 ms**。
- 驱动延迟 close 时：断开 = `min(剩余未发字节 ÷ 线速, 1800 ms)`；「等排空」档实测 421 ms（8 KiB）、1815 ms 兜底（64 KiB，句柄 3616 ms 才释放）；「永不返回」档 1800–1815 ms 且句柄从不释放。
- **烧录是另一条路**：烧录期间串口已交出，`session/close` 只需 **1 ms**，但**不会中断 esptool**（跑完 `flashOk:true`），结束后 `resumeAfterFlash()` 还会把端口**重新打开**（openCalls 1→2），留下无入口可关的孤儿句柄。`AbortSignal` 能打断 esptool（实测 204 ms），但面板的「断开」不接这根线。

## 附录 B：临时改动与边界

- **产品代码一行未改**；实验脚本在 `tmp-exp/`，跑完删除，副本与原始输出在 `deliverables/evidence/U-serial-close-drain/`。
- 真机：本轮**只尝试过 open**（被 `DeepSeek Harness` 占着，直接失败）；上一轮的 open/close/destroy 亦**零写入**、不改 DTR/RTS、不重启 DSH。
- 没碰 `client.js`（构建产物）。
