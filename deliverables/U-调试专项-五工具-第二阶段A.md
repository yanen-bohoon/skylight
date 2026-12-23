# U-调试专项-五工具-第二阶段A：真实 S3 取证/控制/授权

- 日期：2026-12-18
- 分支：`yanen-bohoon/debug-product`
- 工作区：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/debug-d0`
- 基线：第一阶段 `f58c926`；WIP checkpoint `3455bf8`；实现提交 `9048774`；最终 HEAD 见最终汇报
- 性质：真实 ESP32-S3（COM19，MAC `CC:68:C7:8D:B4:0C`）+ 真实 ESP-IDF OpenOCD（`v0.12.0-esp32-20240318`，SHA256 `46ffe44c…d14d878`）。未刷写/擦除/写内存/改驱动/eFuse/安全配置；不碰稳定版/G030/其他工作区；未 push/合 main/打包/安装。
- 一句话：**Phase 2A 真实 S3 核心路径全部检查通过**（run-final3 69/69 checks，0 失败）；A2–A4/A7–A8 的真实/模拟边界、12 KB 与 §8 决策见下。trace 真实源与 experiment 运行器仍留 2B，未改其契约。

## 1. 真实 S3 结果（`deliverables/evidence/debug-five/phase2a/run-final3/s3-phase2a.json`）

### 1.1 前置与清理

- COM19/MI_00 `usbser`、MI_02 WinUSB、复合设备均 OK；前置无 openocd/electron/skylight 进程。
- 真工具 4,131,328 B / SHA256 匹配；board/interface/target 脚本存在。
- serial-pre：COM19 打开，`RX ready`；serial-post：关闭后重新打开，`RX ready`（接收机在线）。
- close 后：OpenOCD pid 不存在、Tcl 端口 `ECONNREFUSED`、无 openocd/electron/skylight 进程；Host 正常关闭。

### 1.2 实际路径（run-final3）

| 步骤 | 实测 |
|---|---|
| `debug_session.probes` | 只读枚举 COM19（`usb-serial:COM19`）；未启动 OpenOCD（进程快照 0） |
| `open` | MAC/deviceId `esp32s3:CC:68:C7:8D:B4:0C`、usb-jtag locator、CPU0 examined；**CPU1 examination 本次实测 succeeded，但状态仍 unknown、`dualCoreClaim:false`**；连接期 halted、Reset cause 3（Software core reset）如实记录，`automaticResume:false` |
| contention | 同设备第二次 open 返回 `busy`，没有第二个 OpenOCD |
| `state/capabilities` | 缓存 state；四维能力与断点/观察点/ELF 说明；CPU1 unknown |
| `capture` | before running、after running、restore resumed、pause duration 有值；snapshotId 不可变 |
| `debug_inspect.read(snapshot)` | PC/PS/A1；ELF 变量 `ESP_HAL_WAKE_LOCK_COUNT` 成功且 `symbolMatch.verified:false`；缺变量 `not_captured`；当前 receiver ELF 无 `pxCurrentTCBs`，tasks `not_captured` |
| live read | core running → `needs_halt`；halt 后读 PC/PS/A1+fault 成功；resume |
| `reset halt` | after halted、stopId、rebind（deviceId/endpoint/targets）、crossCore CPU1 unknown；stopEvent 可见；resume 后运行 |
| `step` | 指令级，beforePc≠afterPc，stopId/event |
| `breakpoint_set` | 硬件断点按句柄/owner；在 halted PC 上设置，resume 后命中，state 产生 `breakpoint_hit` stopId 事件；remove |
| `watchpoint_set/remove` | 真实硬件槽设置/移除成功（观察点用栈地址，不写内存） |
| `close` | final cores、逐项 cleanup、debugRegisterCleanup.ok、无自有断点/观察点残留 |
| A7 窗口 | 真实 Electron 既有 `[data-sh-device-summary]` 显示同一 `op-2a-capture`，`core=running`、`restore=resumed`、`source=real`；MCP/窗口/审计同源 |
| A8 | 无 grant reset、错误核、陈旧 stopId、未知 MMIO（0x50000000）、实验夹带 capture 无 grant、无 grant 断点均在触碰硬件前失败；host-audit 记录 debug 动作与 grant 拒绝 |

真实 CPU1：本次 OpenOCD examination 成功（与 S3 首验的 failed 不同），但本单元未读/未 halt CPU1；必须区分“examination succeeded”与“双核运行已验证”。报告保持 CPU1 state unknown、dualCoreClaim:false。

## 2. 真实 Tcl 映射（实现已落地）

| 能力 | 真实命令 | 备注 |
|---|---|---|
| 选 CPU0 | `targets esp32s3.cpu0` | 真实默认 current target 可能是 cpu1；halt/reg/read_memory 都作用于 current target |
| 状态 | `esp32s3.cpu0 curstate` | running/halted；不再用假 `target-state` |
| 内存 | `read_memory <addr> 32 <count>` | 32 位字，count=length/4；按小端还原 bytes |
| step | `step` | source level 缺 DWARF 明确 unsupported，不静默降级 |
| reset | `reset halt|run|init` | CPU0/CPU1 都可能受 SoC reset 影响；只记录 CPU1 unknown |
| 断点 | `bp <addr> <len> hw` / `rbp` / `bp` | 只允许 hw；软件断点会写内存，明确拒绝 |
| 观察点 | `wp <addr> <len> r|w|a` / `rwp` / `wp` | 真实 S3 实测 2 个槽可设，第 3 个失败；总数标 unknown |
| 故障寄存器 | `reg epc1/exccause/excvaddr` | 可读；`reg sp` 不存在（Xtensa SP 是 a1） |

## 3. grant 收紧与审计

- 配置：`SKYLIGHT_DEBUG_GRANTS` 或隔离根 `debug-grants.json`；CLI `scripts/debug-five/grant.mjs issue/list/revoke`，只写隔离根。
- grant 绑定 project/device/actions/impact/scope=device/expiresAt；每次动作重校验。
- **收紧**：capture/halt/resume/reset/step/breakpoint/watchpoint/inspect(live)/trace/experiment(start) 都必须有 action-scoped grantRef；不再有“会话发起者”隐式放行。实验夹带 capture 还要同一 grant 覆盖 capture。
- 审计：拒绝与使用写既有 host-audit，含 grantId/grantResult/operationId；过期/错误项目/设备/动作分别可追溯；不写完整 grant/令牌。
- 阶段 §8.2 的宽松口径已关闭。

## 4. inspect 符号/ELF/任务

- `elfRef` 只接受受控配置 key（`SKYLIGHT_DEBUG_ELFS` 或隔离根 `debug-elfs.json`），不接任意路径。
- ELF32 Xtensa `.symtab` 解析；capture 按符号把变量/`pxCurrentTCBs[0]` 所需内存纳入同一 snapshot；inspect 只用快照内存本地解码。
- 无设备 build-id 时 `symbolMatch.verified:false`，只给原始地址/未验证值。
- 真机 receiver ELF 的 `ESP_HAL_WAKE_LOCK_COUNT` 变量验证；无 `pxCurrentTCBs/pxCurrentTCB` 的固件 tasks 明确 not_captured（不编造任务列表）。合成 ELF 单测覆盖 `pxCurrentTCBs[0]` 指针解码。

## 5. §8 外部语义决策（Phase 2A）

1. **`/rpc` 不接受 `debug.*`**：只经 `/mcp` 的 tools/call 与壳/测试内部 `dispatchDebug()` 可达；stdio MCP 代理的 debug 工具改走 `/mcp`。这样公开 `/rpc` 仍是 41 个动作 + 已有壳能力。替代方案（若评审要求 CLI 走 `/rpc`）是新增壳内部调试入口，而不是把 debug.* 塞进公开动作表。
2. **grant**：action-scoped + 有效期；无隐式会话发起者放行。若要求账户级审批，需另行设计入口，不能把请求体自称当授权。
3. **错误码**：保留 `request_conflict`（v2.0 §2.4 点名）与 `cancelled`（取消终态）；其余用 v2.0 建议集合。
4. **生产组合根**：五工具启用时关闭 D4 旧壳入口，避免同探针第二个 OpenOCD；替代方案是跨服务探针锁，本单元不引入。
5. **onClose**：`leave`（默认）|`resume_if_host_paused`；手动暂停不自动恢复。
6. **trace/experiment**：真实运行器留 2B；本单元未改其契约/接口。

## 6. 12 KB 预算

| 项 | 值 |
|---|---|
| Phase 1 | 12,193 B（余 95） |
| Phase 2A 新增字段后 | **12,236 B / 12,288 B**（余 **52 B**） |
| 单条最长 | `debug_experiment` 670 字符 |
| 测量 | `scripts/debug-five/budget.mjs`；证据 `deliverables/evidence/debug-five/budget.txt` |
| 新增字段 | debug_control: resetType/level/width/access/handle；debug_inspect/trace: grantRef |

新增 schema 后先压缩 debug 描述（保留 Example/关键语义），未砍工具、未弱化校验、未私改 12,288。余量只有 52 B，2B 若再加字段必须先压缩/评审。

## 7. 测试与 A2–A4/A7–A8 边界

- 定向：五工具 15 条 + grant 2 条 + MCP face/proxy + 编码/架构/组合根；B1 适配器超时用例在并发负载下曾 1 次 flaky，单跑 14/14 通过（非代码回归）。
- 全量 `npm test`：**1949 总 / 1932 过 / 7 红 / 10 跳过**（397,738.7 ms）；7 红同名（ensure-electron 4、host-composition 2、intermittent-tools 1），无新增红。
- 编码 `client-src-drift` 9/9；`debug-openocd-adapter` 14/14；`debug-five-tools` 15/15；`debug-grants` 2/2。

**真实 S3 通过**：open/state/capabilities/capture/inspect(snapshot+live)/reset halt/step/breakpoint hit/watchpoint set/remove/close；A2 同设备并发/contention、陈旧 generation；A3 snapshot PC/PS/A1、ELF 变量、缺变量 not_captured、unknown MMIO；A4 运行→恢复、已停→halt、读取失败仍恢复、重复 capture 幂等；A7 MCP/窗口/审计同 operationId/core/restore/source、close 资源；A8 无 grant reset/错误核/陈旧 stopId/未授权 capture/无 grant 断点。

**模拟/单测通过**：无目标（`no-serial`）、设备不匹配、并发 open（opening 锁）、读取失败恢复、hang-resume `restore_failed`、过期 snapshot、并发控制 `busy`、grant 过期/动作/设备/项目不匹配、断点/观察点资源与移除、ELF 合成变量/任务、`/rpc` 拒绝 debug。

**未验/2B**：真实 trace RTT/SWO/源丢失核算、experiment 运行器；watchpoint 命中原因未由 OpenOCD 事件流直接证明（当前 halted 且无本自有断点匹配时写 unknown/watchpoint_or_halt，不冒充）；源码级 step/DWARF；完整 FreeRTOS TCB 任务列表；CPU1 双核运行；真实 reset 的 CPU1/串口副作用归因；真实断点命中依赖 PC 匹配；Host 硬崩溃孤儿进程。

## 8. 资源与证据

- 真实 run-final3：无其他进程启动；open 后 1 OpenOCD；contention 不增进程；close 后 pid 不存在、Tcl `ECONNREFUSED`、无残留进程；COM19 重新打开 `RX ready`。
- 证据目录：`deliverables/evidence/debug-five/phase2a/`
  - `run-final3/s3-phase2a.json`（69 checks 全过）、`serial-pre.txt`、`serial-post.txt`
  - 历史 `run-1/run-2/run-3/run-final/run-final2` 保留为失败/中途证据；以 `run-final3` 为准（final2 暴露 Xtensa 奇数 PC 断点对齐问题，已改为由 OpenOCD 判地址）
  - `manifest.json` + `git-cat-file-check.txt`（最终提交后生成）
- WIP checkpoint `3455bf8` 保留；`deliverables/evidence/debug-s3-demo-2/` 未跟踪、未删除、未改动。

## 9. 后续 2B 建议

1. trace：真实 RTT/SWO/serial_event 源丢失核算、A5 覆盖/双读者/停后回读。
2. experiment：真实触发/样本窗口/超时/取消清理/跨运行比较；A6 实机原始序号与异常引用。
3. 断点/观察点命中事件：用 OpenOCD 事件/日志或目标停止原因直接证明，替代 PC 匹配推断。
4. 源码级 step/DWARF 与完整任务列表；CPU1 能力与双核 claim 另行验证。
5. 12KB 余 52 B：任何新增字段先压缩/评审；不私改守卫。
