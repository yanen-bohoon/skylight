# U-新一代技术 阶段 2A：F4 传递背压 + F5 订阅关闭语义 独立红线评审报告

- **评审对象**：`arch-tech-stage2a` @ `6b1e49984c27e1d35b0ebcbc6131f9bd69469042`（基点 `main` @ `84fb9be581d8013a4bda78dadaab36ce1fa62b84`），diff 8 文件 `+1727/−55`：
  - 新增 `shell/frame-flow.js`（211）、`test/shell-subscribe-backpressure.test.mjs`（402）、`test/shell-subscribe-lifecycle.test.mjs`（356）；
  - 改 `shell/main.mjs`（+342/−18）、`shell/preload-kernel.mjs`（+141/−24）、`shell/ipc-channels.mjs`（+19/−4）、`test/preload-seam.test.mjs`（+21/−9）、自测记录 `deliverables/U-新一代技术-阶段2A-F4-F5-自测记录.md`（+235）。
- **评审分支**：`review-arch-tech-stage2a`（从 `main` `84fb9be` 检出，仅新增本报告）。`git merge-base main review-arch-tech-stage2a` = `84fb9be581d8013a4bda78dadaab36ce1fa62b84`。
- **评审日期**：2026-12-17。**只审不改**：被审工作区 `dace` 业务代码全程未改；变异在被审工作区注入后逐组还原并核对 md5（`shell/main.mjs` `b365e23d5cf8514dbf4e376226921aa1`、`shell/preload-kernel.mjs` `6f11cfdfe6de85e2c0757902b6240270`）；`git status --porcelain` 为空、HEAD 仍为 `6b1e499`；独立探针/变异脚本只放在 `/tmp`。
- **评审方式**：逐 hunk 读 diff 与完整上下文（含 `host/stream.js`、`host/host-events.js`、`host/serial-service.js`、`client-src/lib/transport.js`、`client-src/ui/shell-wiring.js`、`client-src/model/serial-log-model.js`、`client-src/model/ssh-terminal-model.js`）；3 个定向文件复跑 17 条；独立探针 7 组（真实 preload + 真实 `createElectronShell` 处理器 + 假 sender/carrier/bridge）；独立变异 9 次（5 组必查 + 1 组额外 + 3 组覆盖探针）；独立全量 `npm test` 与基线 `84fb9be` 复算；契约/编码/边界复查。

## 结论

**🟢 通过（无阻断）。**

F4 的额度确实在壳主进程按订阅（sender + 订阅实例）独立计量：`FrameCredit` 按 UTF-8 字节记「已送出未 ACK」在途量，preload 只在把帧交给本层监听器之后回 `{subscribeId, bytes}` ACK（关闭信封不 ACK）；logs/SSH 到限进入限流态、只丢 `data`/二进制并记 gap 帧/行/字节与 warn，ACK 回到低水位后关旧 carrier、摘监听、用同一份请求参数重订阅，由 Host 首帧 snapshot/screen 恢复；events 累计到限发 `{close:true, code:1013, reason:'backpressure'}` 并释放订阅，渲染层既有 `shell-wiring` 重连 + `transport` 游标按最后收到的 seq 传 `since`，Host 恒先发 `sessions.reset` 再回放。慢读者不关 carrier、不拖采集，其它订阅顺序/内容不变；未声明 credit 的旧订阅保持直送并有明确说明。F5 的 `subscribeId`/unsubscribe 按 sender + 号精确关单条 carrier，preload `closeOnce` 幂等、摘 `ipcRenderer` 监听、只派发一次 close，关闭 A 不影响 B，100 次开关 listeners/carriers 回基线，`:send` 死接口已删除且无死引用，RPC/subscribe/unsubscribe/ACK 做了主 frame 限制（URL/窗口 allowlist 未做，见非阻断 §2）。公开 41 动作、12 MCP 工具、CLI/UI、错误码族、数据格式未变；既有 `preload-seam.test.mjs` 只做断言适配（5 条测试前后不变），无放软；独立全量 `1820/1803/7/10`（7 红名单与基线逐条一致）；基线 `84fb9be` 独立基线运行测试总数 `1808`（7 红名单与阶段 1B 独立基线 `4e1d8d2` 的 `1808/1791/7/10` 一致；本次并发基线尝试的环境/负载差异见 §五），delta `+12` 复算相符。

**对「F4/F5 哪条写错，哪条用例会红？」的直接回答（独立变异实测，定向 3 文件共 17 条）：**

| 若写错 | 会红的用例（实测） |
|---|---|
| 去掉 credit（`flow` 恒为 `null`） | `shell-subscribe-backpressure` 5 条（流、events、慢 A/快 B、SSH、senderFrame-ACK）+ `shell-subscribe-lifecycle`「preload close 幂等…」1 条（`stats.credited` 期望 1 实际 0）⇒ 6 红/17 |
| 去掉 gap 计数（`recordStreamGap` 直接 return） | `shell-subscribe-backpressure` 3 条（流、慢 A/快 B、SSH） |
| preload close 不移除 `ipcRenderer` 监听 | `shell-subscribe-lifecycle` 5/5 全红 |
| unsubscribe 误按 sender 释放全部订阅 | `shell-subscribe-lifecycle` 2 条（关闭 A 不影响 B、events 与 stream 并行） |
| senderFrame 主 frame 校验绕过 | `shell-subscribe-backpressure`「F5 加固：非主 frame 的订阅/ACK/RPC 被拒绝…」1 条 |
| resubscribe 不摘旧 carrier 监听（额外） | `shell-subscribe-backpressure`「F4 流…」1 条（旧 carrier `listenerCount` 非 0） |
| 覆盖探针（**不变红，已披露**）：main / preload 的 UTF-8 字节改为 UTF-16 码元长度 | 定向 17/17 仍绿——UTF-8 口径只在纯函数用例里钉住，见非阻断 §4 |
| 覆盖探针（**不变红，已披露**）：去掉 unsubscribe 的 foreign frame 拒绝 | 定向 17/17 仍绿——仓库用例只测了 foreign subscribe/ACK/RPC，见非阻断 §5；独立探针 P4 能验证拒绝 |

## 一、阻断（可复现）

无。

## 二、非阻断

1. **控制帧在限流态没有第二道上界（自测 §7-6 已披露，独立探针复现）。**
   流限流态下 `state`/`stats`/`error`/`exit`/`snapshot`/`screen`/`dropped` 等控制帧仍走 `deliverCredited` 发送并计入在途。独立探针 P7：`streamFlow={high:100, low:20}`、ACK 被扣住、连续 20 帧 `state` 控制帧后 `subscriptionStats()` = `outstandingBytes=850, maxOutstandingBytes=850`（高水位 100）。可丢的 `data`/二进制路径峰值有界（`≤ max(高水位, 单帧)`，测试与探针 P2 复算），但控制帧洪泛或长时间停摆会突破高水位。Host 侧控制帧都是低频小帧（`stats` 约 1/s、`state`/`exit` 罕见、`snapshot`/`screen` 仅订阅首帧），真实风险低；自测记录 §7-6 已列为未构造用例。建议后续给控制帧加第二道字节预算/合并策略，或明确接受该风险。

2. **senderFrame 加固是「主 frame」的部分覆盖，不是全 IPC 面 / 主窗口 allowlist。**
   `shell/main.mjs:968-985` 的 `isMainFrameEvent` 只检查 `event.senderFrame.parent` 为空，挂在 RPC / subscribe / unsubscribe / stream-ack 四个通道；`skylight:rpc-cancel`（`:931`）、`skylight:window-command`（`:944`）、`skylight:titlebar-theme`（`:953`）、`skylight:host`（`:849`）、`skylight:events-query`（`:850`）仍不检查 senderFrame。独立探针 P5：子 frame 事件可调用 `skylight:host` 拿到 `{url,pid}`（无 token），也可用同 `sender` + 已知 `requestId` 走 `skylight:rpc-cancel` 中止主 frame 在飞 RPC（实测 `signal.aborted === true`）。另外 `senderFrame === null` 走放行分支（为兼容旧 Electron/测试替身，但属于 fail-open），且未校验 `sender` 必须是主窗口 webContents（审计建议的窗口/URL allowlist 未做，自测 §7-4 已披露）。窗口只加载本地 `window.html`（CSP `connect-src none`、无远程源）、单窗口，未证明远程可利用；建议后续把 frame/window 校验收敛到一个 IPC 包装层，并补 foreign unsubscribe / rpc-cancel 用例。

3. **日志「gap 标记」是主进程内部诊断 + warn，不直接送达渲染层；恢复靠 Host 快照与 Host 丢失账。**
   壳侧丢帧只记 `subscriptionStats()` 的 `streamDroppedFrames/Bytes/Lines` 并 `warn`（`:991-1015`），不进 Host 的 per-connection `DroppedLineLedger`；恢复时重订阅拿到 Host 环形缓冲快照（`host/serial-service.js:1448` 约定先 snapshot 后 data；SSH `screen=1` 先 screen），仍在环里的行由 snapshot 整段替换恢复（探针 P2：20 行快照覆盖）；已出环的行由 Host 自己的 `droppedLines`/UI「不可恢复」卡记账（`serial-log-model.js:1599-1688`）。因此用户最终看到的缺口数字仍以 Host 账为准，壳侧 gap 计数只是诊断面；若产品需要「桥侧限流」的独立界面提示，当前没有。属设计口径，不阻断。

4. **UTF-8 字节口径未被生产路径用例钉住（测试质量缺口）。**
   12 条新用例中 11 条走真实 `createElectronShell` 处理器（backpressure 6 条 + lifecycle 5 条），1 条（backpressure 第 4 条）只测 `FrameCredit`/`payloadByteLength` 纯函数；自测 §1.5「7 条全部走真实 `createElectronShell`」与表格第 4 行/变异表自相矛盾。独立变异 M7a（main `bytes = typeof payload === 'string' ? payload.length : payloadByteLength(payload)`）与 M7b（preload `bytes = payload.length`）下定向 17/17 **仍全绿**：现有集成用例的文本帧全是 ASCII（`preload-seam` 的 reset 也是 ASCII），中文只出现在纯函数断言。独立探针 P1 确认当前实现两侧都按 UTF-8 字节计（main 在途与 preload ACK 均等于 `Buffer.byteLength`，且不等于 `String.length`）。建议补一条中文/emoji 帧走真实 subscribe → ACK 的集成断言。

5. **foreign unsubscribe 拒绝路径没有仓库用例（实现正确，测试缺口）。**
   新用例「F5 加固」只构造了子 frame 的 subscribe、ACK、RPC，没有构造子 frame 的 unsubscribe。独立变异 M8（删掉 `unsubscribe` 处理器的 `rejectForeignFrame` 行）后定向 17/17 仍绿；独立探针 P4 直接验证当前代码会拒绝子 frame unsubscribe，且另一 sender 用同 `subscribeId` 的 ACK/unsubscribe 不会影响原订阅。建议把这两条补进 `shell-subscribe-lifecycle.test.mjs`。

6. **events 1013 恢复只测到主进程契约 + 手动 since 重订阅；真实渲染层重连链路由未改动的既有代码承担。**
   新用例验证了主进程发 1013 关闭信封、释放订阅、手动按最后 seq 重订阅带 `since`、reset 送达（`shell-subscribe-backpressure.test.mjs:231-272`）；独立探针 P3 用真实 preload 验证 close 事件到 preload、close 信封不 ACK、按 since 重连。实际生产重连由 `client-src/ui/shell-wiring.js:291-333`（close 后重连）与 `client-src/lib/transport.js:155-205`（`seamCursor` 按最后收到的 seq/head 更新）完成，Host 侧 `host/host-events.js:326-352` 恒先发 `sessions.reset` 再回放 `since+1..head`——读代码与探针一致，但本卡没有做「生产 preload + shell-wiring 自动重连」的端到端用例。另自测 §1.3 写「`shell-wiring.js` 用最后收到的 seq 作为 `since` 重连」不准确，实际是 transport 接缝游标。

7. **主进程主动释放订阅（窗口关闭/导航/同通道替换）不向 preload 发 close 信封。**
   `releaseSubscription`（`shell/main.mjs:640-664`）只关 carrier、摘监听，不发 `{close:true}`；窗口关闭/导航时旧 preload 随后销毁，符合既有语义；同通道重订阅（页面重载）旧 preload socket 若未关闭会静默停帧（既有行为，非本卡引入）。新协议下 preload 本地 close 会发 unsubscribe，主进程精确释放；窗口关闭用例（lifecycle #5）验证 carrier/sender 监听/订阅数回基线，迟到的本地 close 幂等。仅作语义备注。

8. **零散观察/文档一致性。**
   ① `shell/ipc-channels.mjs:15` 注释写 ACK 载荷 `{subscribeId}`，实际是 `{subscribeId, bytes}`；② `shell/preload-kernel.mjs:77` `messageByteLength` 定义后未使用（死辅助函数）；③ `createChannel` 先挂 `ipcRenderer.on` 再 `ipcRenderer.send(SUBSCRIBE_CHANNEL)`，若 send 同步抛错（销毁竞态）会残留一条监听（旧实现是先 send 后挂监听，无此泄漏但会漏首帧；建议 try/catch 里 detach 后 rethrow）；④ 自测 §6 写「改动文件（7 个）」但实际 8 个（与任务卡及 `git diff --stat` 一致为 8）；⑤ `deliverCredited` 在 send 失败回滚时用 `noteAck(bytes)`，会多计一次 `ackedFrames` 且 `maxOutstandingBytes` 已计入未送达帧（仅诊断数字）；⑥ 日志限流恢复期间若单帧快照 > 高水位（仅测试注入极小额度时可能）会再进限流，生产 4 MiB 高水位 vs 单帧 ≤256 KiB 不会触发。

## 三、逐项核对

### 1. F4 传递背压

| 核对点 | 实现 | 证据 |
|---|---|---|
| 额度按订阅（sender+channel）在壳主进程计量 | `shell/main.mjs:1188-1196` 每条 sub 独立 `FrameCredit`；`byId` 按 sender 建索引；同 sender 同通道重订阅先释放旧 sub；流默认 4 MiB/1 MiB、events 2 MiB/512 KiB（`frame-flow.js:25-35`），可由 `createElectronShell({streamFlow, eventsFlow})` 注入（生产不传） | `shell-subscribe-backpressure` #1–#3、#5–#6；独立探针 P1/P2/P7 |
| 额度按 UTF-8 字节 | `payloadByteLength`（`frame-flow.js:63-73`）文本走 `Buffer.byteLength(...,'utf8')`，二进制走 `byteLength`；preload `utf8ByteLength`（`preload-kernel.mjs:62-75`）逐码元计 UTF-8，与 `Buffer.byteLength` 同口径（含孤立代理项 3 字节） | 探针 P1：main 在途与 preload ACK 均 = `Buffer.byteLength` > `String.length`；纯函数用例 #4；**集成用例未钉住，见非阻断 §4** |
| ACK 只在渲染端接纳后回 | `createChannel.onMessage` 先 `emit('message', ...)` 再 `finally` 发 `{subscribeId, bytes}`；监听器抛错也发；close 信封不 ACK；`socket.close()`/主进程 close 后不再 ACK；主进程 `noteSent` 先于 `send`，send 失败回滚 | `preload-kernel.mjs:138-162`；`main.mjs:1031-1040`；`preload-seam` 断言 ACK 精确载荷；探针 P1/P3（ACK 数 = 送达帧数，close 不 ACK） |
| 单帧超限策略 | 在途 0 时 `canSend` 恒放行一个超大单帧；其余要求「在途 + 本帧 ≤ 高水位」；数据队列峰值 ≤ `max(高水位, 单帧)` | `frame-flow.js:173-177`；用例 #4；探针 P2 `maxOutstandingBytes ≤ 600` |
| logs 到限 gap + 快照恢复 | 限流态只丢 `data`/二进制（`classifyStreamPayload`），控制帧仍发；`recordStreamGap` 记帧/字节/行并 `warn`；ACK 到低水位触发 `resubscribeStream`：摘旧监听、关旧 carrier、同参数重开；Host 首帧 snapshot/screen 恢复；旧 carrier 迟到帧/close 被 `sub.socket === socket` 守卫丢弃 | `main.mjs:991-1149`；用例 #1/#5；探针 P2（20 行快照覆盖、旧监听 0、恢复后实时帧继续）；Host 契约 `host/serial-service.js:1448`、`host/ssh-terminal-stream.js:154` |
| events 到限 1013 + since/reset 恢复 | `closeEventsForBackpressure` 发 `{close:true, code:1013, reason:'backpressure'}` 后释放订阅（关 carrier、摘监听、删 byId）；preload `closeOnce` 派发一次 close；渲染层既有 `shell-wiring` 重连、`transport` 游标按最后 seq 传 `since`；Host 恒先 reset 再回放 | `main.mjs:1016-1029`；用例 #2；探针 P3（1013 到 preload、active 0、重连 `options.since = lastSeq`、reset 送达）；`host/host-events.js:326-352`；`client-src/lib/transport.js:155-205` |
| 慢读者不拖采集、其它读者不受影响 | 限流期间不关 carrier（继续抽干 Host WS）、只丢可丢帧；额度按订阅独立，A 的限流/重订阅不碰 B 的 carrier/顺序/内容 | 用例 #1（`first.socket.closed === 0`）、#3（A 限流时 B 10 帧有序、A 送达+丢弃=10、B 序列不变、仅 A 重订阅）；探针 P2 |
| 旧订阅兼容 | 未带 `subscribeId`/`credit` 的订阅 `flow=null` 直送，不因无 ACK 停摆；说明见自测 §1.3/§7-5；生产 preload/截图驱动共用 kernel 自动带新协议 | 用例 #6（10 帧全直送、`legacy=1`、`maxOutstandingBytes=0`）；既有 `shell-close-cleanup.test.mjs` 旧协议用例全绿；探针未改旧路径 |
| 独立模拟 renderer 不 ACK | 测试用假 sender/假 carrier 不 ACK；探针用真实 preload 但扣住 ACK 队列再放行 | 用例 #1–#3、#5、#7；探针 P2/P3/P7 |
| 恢复一致 | 快照/屏幕帧由渲染层既有模型整段替换（`serial-log-model` snapshot、`ssh-terminal-model` screen），限流期间跳过的行仍在 Host 环内则补齐；永久丢失只认 Host `droppedLines` | 用例 #1/#3/#5；探针 P2；`serial-log-model.js:1390-1690`、`ssh-terminal-model.js:249-270` |

### 2. F5 关闭语义

| 核对点 | 实现 | 证据 |
|---|---|---|
| `subscribeId`/unsubscribe 与 carrier 一一对应 | preload 每次 `events()`/`stream()` 生成新 `subscribeId`；主进程 `byId`（按 sender）映射；unsubscribe 按 sender + id 只释放一条；重复 `subscribeId` 先释放旧条；同通道重订阅保留旧「替换」语义 | `preload-kernel.mjs:51-55,269-294`；`main.mjs:1155-1230`；lifecycle #1/#2/#4；探针 P4（跨 sender 同号无效） |
| 关闭 A 不影响 B | `releaseSubscription` 只删自身 `entries`/`byId` 并关自身 carrier；同 sender 其它流不动 | lifecycle #1（B carrier 未关、B 仍收帧、A 监听 0）、#4（events 关不影响 stream） |
| preload close 幂等、移除监听、只派发一次 | `closeOnce` 守卫；`detach` 调 `ipcRenderer.removeListener(channel, onMessage)`；主进程 close 信封与本地 close 同路径；`readyState` 关闭后为 3 | `preload-kernel.mjs:101-180`；lifecycle #1/#3/#5；探针 P3（close 后 listenerCount 0） |
| `:send` 删除不留死引用 | `socket.send` 从 preload 删除；全仓 grep 仅剩注释与测试断言（`bridge.mjs:83` 是主进程侧 carrier socket，不是 preload 接缝） | lifecycle #1 断言 `typeof a.socket.send === 'undefined'`；diff 全量核对 |
| senderFrame 主 frame 限制 | RPC 返回既有 `host/unauthorized`；subscribe/unsubscribe/ACK 记 warn 后忽略；缺字段放行（旧 Electron/替身）；子 frame 不建 carrier、不扣额度、不关订阅 | `main.mjs:858-862,968-985,1156,1225,1233`；用例 #7；探针 P4（foreign unsubscribe 被拒）；**覆盖边界见非阻断 §2/§5** |
| 100 次反复订阅/关闭回基线 | 每次订阅 listener 1、关闭 0；100 条 carrier 各关一次且监听摘净；sender `destroyed`/`did-start-navigation` 监听回基线；subscribe/unsubscribe 各 100 | lifecycle #2 |
| 导航/关闭竞争幂等 | 主进程 close 帧 → preload closeOnce；随后本地 close、`did-start-navigation`、`destroy` 均不二次派发/二次关 carrier/不抛；窗口关闭走既有 `cleanupSender` | lifecycle #3/#5；`main.mjs:640-664,694-734` |

### 3. 兼容

- **公开 41 动作 / 12 MCP 工具**：`host/`、`mcp/` diff 0 行；全量中 `host-contract`、mcp-face、architecture 错误码族等守卫全绿（无新增红）。
- **CLI / UI / client-src / client.js**：`scripts/`、`client-src/`、`client.js` diff 0 行；`client.js generated regions match their client-src sources` 绿；`REGIONS`/`client-src` 守卫绿。
- **错误码族**：未新增错误码/前缀；子 frame RPC 复用既有 `host/unauthorized`；1013 是内部 close 信封 code，不进 Host 错误码族。
- **数据格式**：Host RPC 信封、`/events` 与两条流帧格式未改；新增字段只在壳内部 IPC（`skylight:subscribe` 的 `subscribeId`/`credit`、`skylight:stream-ack`、`skylight:unsubscribe`）；`socket.send` 属从未接线的死接口。
- **既有 `preload-seam.test.mjs` 改动无放软**：5 条测试前后均为 5 条，无删除/跳过；原 exact deepEqual 订阅载荷改为逐字段断言 + 新增 `subscribeId`/`credit` 断言，并新增「最后一条 IPC 是 ACK 且 bytes = UTF-8 字节」精确断言；流订阅仍断言 kind/sessionId/credit/不同 subscribeId。无 `.skip/.only/todo`。
- **终端/日志/事件语义**：`host/stream.js`、`host/host-events.js`、`host/serial-service.js`、`host/ssh-terminal-stream.js` 未改；渲染层 `transport.js`/`shell-wiring.js`/`serial-log-model.js`/`ssh-terminal-model.js` 未改；旧协议订阅（`shell-close-cleanup.test.mjs`）全绿；全量除 7 条既有红外无新增失败。

### 4. 测试质量

- 12 条新增：`shell-subscribe-backpressure` 7 条（6 条走真实 `createElectronShell` 的 subscribe/stream-ack 处理器 + 1 条 `FrameCredit`/`payloadByteLength` 纯函数）+ `shell-subscribe-lifecycle` 5 条（真实 preload kernel 同步对接真实 `createElectronShell` 处理器）。不是只测 `frame-flow.js` 纯函数；生产路径覆盖充分。
- 必查变异 4 组独立重做全部按预期红（详见 §四）；另加 senderFrame 绕过、resubscribe 不摘监听 2 组也红。
- 已披露的覆盖缺口：UTF-8 集成口径（M7a/M7b 均绿）、foreign unsubscribe 拒绝（M8 绿）；另自测 §1.5 对「全部走真实 createElectronShell」的表述需修正。无 `.skip/.only`，用例全同步无定时器，稳定可复现。

### 5. 独立全量

见 §五。

### 6. 边界

- **无 push/PR**：`git branch -r --contains 6b1e499` 为空。
- **未动 1B WIP/设备/安装**：diff 仅 8 个文件（上述）；`arch-v1-batch1b`/其他 WIP 分支、真实设备、安装目录未触碰；被审 `dace` 工作区干净。
- **编码/空白**：`git diff --check 84fb9be..6b1e499` 无输出；新文件无 BOM、无 CRLF；全量 `encoding`/BOM 守卫绿。
- **未验证/遗留**：见 §六。

## 四、独立变异（9 次，全部自己动手）

方法：先备份 `shell/main.mjs`、`shell/preload-kernel.mjs` 到 `/tmp/stage2a-mut-backup`；用 `/tmp/mutate-2a.mjs apply <id>` 单点替换（断言恰好 1 处命中）→ 跑 `node --test --test-isolation=none test/shell-subscribe-backpressure.test.mjs test/shell-subscribe-lifecycle.test.mjs test/preload-seam.test.mjs`（17 条）→ `restore` → 核对 md5。每次还原后 md5 均为 `b365e23d5cf8514dbf4e376226921aa1` / `6f11cfdfe6de85e2c0757902b6240270`；最终 `git status --porcelain` 为空、HEAD `6b1e499`。

| # | 变异点 | 注入 | 红证（实测） | 还原 |
|---|---|---|---|---|
| M1 | 去掉 ACK credit | `shell/main.mjs` `flow: credited ? new FrameCredit(...) : null` → `flow: null` | **6 红 / 17**：`shell-subscribe-backpressure` 5 条（流、events、慢 A/快 B、SSH、senderFrame-ACK）+ `shell-subscribe-lifecycle`「preload close 幂等…」（`stats.credited` 期望 1 实际 0）。注：自测记录写「5 红/7」是只跑 backpressure 文件的口径，与复现一致 | md5 对齐；17/17 绿 |
| M2 | 去掉 gap 计数 | `recordStreamGap` 开头插入 `return;` | **3 红 / 17**：backpressure「F4 流…」「F4 慢读者…」「F4 SSH 终端…」 | md5 对齐；17/17 绿 |
| M3 | 关闭不移除监听 | `shell/preload-kernel.mjs` `detach` 删掉 `ipcRenderer.removeListener(channel, onMessage)` | **5 红 / 17**：lifecycle 全部 5 条（关闭后 `ipcRenderer.listenerCount` 非 0） | md5 对齐；17/17 绿 |
| M4 | carrier 误伤 | `shell/main.mjs` unsubscribe 处理器改为 `cleanupSender(event?.sender)`（按 sender 释放全部） | **2 红 / 17**：lifecycle「preload close 幂等…」（B 被误关）、「events 与 stream 并行订阅…」（stream 被误关） | md5 对齐；17/17 绿 |
| M5 | senderFrame 绕过 | `shell/main.mjs` `isMainFrameEvent` 的 `parent === null || parent === undefined` → `return true;` | **1 红 / 17**：backpressure「F5 加固：非主 frame 的订阅/ACK/RPC 被拒绝…」 | md5 对齐；17/17 绿 |
| M6 | resubscribe 不摘旧监听（额外） | `shell/main.mjs` `resubscribeStream` 删掉 `sub.detach?.(); sub.detach = null;` | **1 红 / 17**：backpressure「F4 流…」（旧 carrier `listenerCount('message')` 非 0） | md5 对齐；17/17 绿 |
| M7a | 覆盖探针：main 文本帧按 UTF-16 长度计 | `shell/main.mjs` `bytes = typeof payload === 'string' ? payload.length : payloadByteLength(payload)` | **0 红 / 17（全绿）**——集成用例无中文帧，纯函数用例只测 `payloadByteLength`；见非阻断 §4 | md5 对齐；17/17 绿 |
| M7b | 覆盖探针：preload ACK 按 UTF-16 长度计 | `shell/preload-kernel.mjs` `bytes = payload instanceof ArrayBuffer ? payload.byteLength : payload.length` | **0 红 / 17（全绿）**——preload-seam 的 reset 载荷是 ASCII；见非阻断 §4 | md5 对齐；17/17 绿 |
| M8 | 覆盖探针：去掉 unsubscribe 的 foreign frame 拒绝 | `shell/main.mjs` 删除 `if (rejectForeignFrame(event, 'skylight:unsubscribe')) return;` | **0 红 / 17（全绿）**——仓库无 foreign unsubscribe 用例；独立探针 P4 在未变异代码上验证拒绝；见非阻断 §5 | md5 对齐；17/17 绿 |

独立探针 `/tmp/verify-2a.mjs`（7/7 通过，全部用真实 `createPreloadKernel` + 真实 `createElectronShell` 处理器）：
P1 UTF-8 字节（main 在途 + preload ACK 均 = `Buffer.byteLength`）；P2 真实 preload 扣住 ACK：`maxOutstanding=≤600`、gap 计数、旧 carrier 关/摘监听、快照 20 行覆盖、恢复后实时帧继续、无 close；P3 events 累计到限 1013 → preload close → 订阅释放 → 按 lastSeq 重连带 `since` → reset 送达（close 不 ACK）；P4 跨 sender 同号 ACK/unsubscribe 不影响原订阅 + 子 frame unsubscribe 被拒 + 主 frame unsubscribe 才关；P5 子 frame 仍可走 `skylight:host` / `skylight:rpc-cancel`（非阻断 §2）；P6 `FrameCredit`/`normalizeFlowLimits`/`classifyStreamPayload` 边界；P7 控制帧把在途推过 100 高水位（实测 850，非阻断 §1）。

## 五、独立全量

- **命令**（WSL，被审 worktree `dace`；与 `npm test` 脚本同一命令行，按自测记录显式导出 git 目录避免 Windows gitdir 路径导致守卫假红）：
  ```sh
  export GIT_DIR=/mnt/c/Users/Administrator/Documents/projects/dsh-io-workbench/.git/worktrees/dace
  export GIT_WORK_TREE=/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/dace
  cd "$GIT_WORK_TREE" && npm test
  ```
- **本卡结果**：`tests 1820 / pass 1803 / fail 7 / skipped 10 / cancelled 0 / todo 0`，`EXIT=1`，耗时 `333048 ms`（约 5:33）。
- **7 红名单（与基线逐条一致，无新增红）**：
  1–4. `test/ensure-electron.test.mjs` 4 条：`版本一致 + 二进制在 → 不调用安装，结果 ok`、`dist/version 缺失但包版本对 → 调一次 install.js，装后复验通过`、`已装 45.7.0 / 固定 44.12.2 → npm install --no-save --ignore-scripts electron@44.12.2，旧 dist 不算就绪`、`重装后版本仍不对 → 结果失败，原因含实际版本与固定版本`；
  5–6. `test/host-composition.test.mjs`：`composition: every registered action reaches a real dependency (no *-unavailable)`、`composition: profiles, guard and log settings are real files, not placeholders`；
  7. `test/intermittent-tools.test.mjs`：`serial_session open forwards presence options and permits an intermittent open without portPath`。
- **基线复算**：在 `/tmp/stage2a-baseline`（`84fb9be` detached worktree，`node_modules` 软链，同命令）独立运行：**`tests 1808 / pass 1790 / fail 13 / skipped 5`**（`EXIT=1`，`412139 ms`）。其中：
  - 7 条失败与既有红名单逐条一致；
  - 5 条为真实 Electron 用例（`shell-close-electron` 2 条 + `userdata-migration-electron` 3 条）：WSL `/tmp` 路径被传给 Windows Electron 时变成 `\\wsl.localhost\…` UNC 路径，30 s 超时（环境路径问题；相关测试文件本卡 diff 0 行，目标全量在 `/mnt/c` 路径下 5 条全绿）；
  - 1 条为 `test/log-render-budget.test.mjs:322`「可见行投影不再随缓冲重建…」墙钟基准（与另外两个并发全量同机运行，目标全量中绿，本卡未改该文件）；
  - skipped 5 比目标少 5：5 条命名管道用例在 `/tmp` 文件系统下探针可连而实际运行并通过（目标 `/mnt/c` 下 skip）。
  按同环境口径折算（5 条 Electron 恢复通过、5 条命名管道改回 skip、墙钟基准恢复通过）为 `1808 / 1791 / 7 / 10`，与阶段 1B 独立评审在 `4e1d8d2` 的独立基线 `1808 / 1791 / 7 / 10` 一致（`git diff --stat 4e1d8d2..84fb9be` 仅 1 份评审报告文档，测试面完全相同）。delta = **+12 / +12 / 0 / 0**，与新增用例数吻合：`shell-subscribe-backpressure` 7 + `shell-subscribe-lifecycle` 5 = 12；`test/preload-seam.test.mjs` 前后均为 5 条 `test()`，无增删。
- **定向**：`shell-subscribe-backpressure` 7 + `shell-subscribe-lifecycle` 5 + `preload-seam` 5 = **17/17 绿**（约 695 ms），全量中 12 条新用例也全绿。
- **既有 client burst flake 独立确认**：`test/client.test.mjs`「a burst of data frames repaints once per interval and still leaves a working disconnect」单独复跑 **5/5 绿**（123–140 ms），本次全量中也为绿（60 ms）；本卡 diff 对 `client-src/`、`client.js`、`test/client.test.mjs` 均为 0 行改动，且该条是纯渲染层模型测试（不经过 preload/shell/main），仓库既有评审记录（`U-main-serial-flood-评审报告.md`、`U-修复Skylight关窗异常退出-红线评审报告.md`）也记载为已知偶发；**确认非本卡引入**。
- **守卫**：`architecture` 全绿（含 `client-src`/`REGIONS`/`SHARED_KERNEL`/错误码族边界）、`client.js generated regions match their client-src sources` 绿、`preload-seam` 绿、`host-contract`/mcp-face 相关全绿、BOM/编码守卫绿。

> 口径说明：目标全量 `1820` 与基线 `1808` 的差 `+12` 恰为新增 12 条用例（7 + 5）；目标全量 7 红名单与基线 7 红名单逐条一致，无新增失败、无新增跳过。

## 六、未验证 / 边界

1. **真实 Electron 窗口 + 人为卡死渲染层**：F4 的「不 ACK」用假 sender/假 carrier 与扣住 ACK 的真实 preload 验证，未在真实窗口用 `Atomics.wait`/长任务按住渲染进程测 `webContents.send` 队列峰值与 RSS。
2. **真实高码率设备**：未接板跑 5 Mbaud/持续大日志；4 MiB/2 MiB 水位是依据单帧 256 KiB 与 Host 8 MiB 兜底推导的预算，不是实测调参。
3. **Host `/events` 直连客户端**：`host/host-server.js` 的 `/events` `sendFrame`（`:621-629`）仍无 `bufferedAmount` gate；本卡只补 Electron 桥后段，DSH/浏览器直连 `/events` 的慢消费者不在范围，Host 协议未改。
4. **URL / 主窗口 allowlist**：只做主 frame 限制；未做 URL allowlist 或主窗口 webContents 身份校验；其余 IPC 通道（rpc-cancel/window-command/titlebar-theme/host/events-query）未加 frame 校验（见非阻断 §2）。
5. **旧 preload（未声明 credit）**：升级后若渲染进程仍跑旧 preload，订阅按 legacy 直送、不受 F4 额度约束（有意的兼容路径，非新协议已验证形态）。
6. **控制帧硬上界**：限流态控制帧无第二道字节预算（探针 P7：850 > 高水位 100，见非阻断 §1）。
7. **快照恢复的滚动位置/DOM 细节**：恢复走渲染层既有 snapshot/screen 整段替换语义，未做限流恢复后滚动位置/选中集合的界面级验收。
8. **1B WIP / 设备 / 安装**：未查看、未改动；无 push/PR；无真实 Electron 慢渲染压测、无真实设备、无安装包验证。

## 七、交回摘要

独立复核确认 F4 在壳主进程按订阅以 UTF-8 字节额度 + preload 逐帧 ACK credit 限制在途量，logs/SSH 到限只丢可丢帧并记 gap、回落后重订阅取 Host 快照恢复，events 累计到限 1013 断开、按最后 seq 的 since 重连并由 Host reset/回放恢复，慢读者不关 carrier、不拖采集、其它订阅不受影响，旧订阅保持直送且有说明；F5 的 `subscribeId`/unsubscribe 精确关闭单条 carrier、preload close 幂等并摘监听/只派发一次 close、关闭 A 不影响 B、100 次开关回基线、`:send` 死接口已删、主 frame 限制生效（未覆盖全部 IPC 通道与 URL/窗口 allowlist，列为非阻断）。9 次独立变异中 5 组必查 + 1 组额外均按预期红并还原对齐 md5，3 组覆盖探针（UTF-8 集成口径、foreign unsubscribe）披露测试缺口；独立全量 `1820/1803/7/10`，基线 `84fb9be` 测试总数 `1808` 复算一致（7 红名单与阶段 1B 独立基线 `4e1d8d2` 的 `1808/1791/7/10` 一致，并发基线尝试的环境/负载差异见 §五），delta `+12`，7 红名单不变，已知 client burst flake 单独 5/5 绿且非本卡引入。**结论 🟢 通过（无阻断）**；非阻断集中在控制帧无第二道上界（自测 §7-6 已披露，探针实测 850 > 100）、senderFrame 仅部分通道/主 frame、壳侧 gap 仅内部诊断、UTF-8 集成与 foreign unsubscribe 用例缺口及若干文档/死代码小项。报告仅新增于 `review-arch-tech-stage2a`（从 `main 84fb9be` 检出），被审 `arch-tech-stage2a @ 6b1e499` 工作区干净、未改动。
