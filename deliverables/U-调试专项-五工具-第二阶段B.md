# U-调试专项-五工具-第二阶段B：真实 trace 与 experiment 运行器

- 日期：2026-12-18
- 分支：`yanen-bohoon/debug-product`；基线 `2c6fdca`；实现提交 `4be02d8`；最终 HEAD 见最终汇报
- 工作区：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/debug-d0`
- 真实设备：ESP32-S3 COM19，MAC `CC:68:C7:8D:B4:0C`；真实 ESP-IDF OpenOCD `v0.12.0-esp32-20240318`（SHA256 `46ffe44c…d14d878`）
- 结论：**Phase 2B 真实 serial_event trace 与 experiment 事件间隔运行器通过**（run-final 30/30 checks，0 失败）；RTT 能力按当前 OpenOCD/固件标 unknown，SWO 在 S3 标 unsupported；不伪造事件、不循环 halt/resume、不拿 Host 日志冒充。capture 采集本身仍明确 unsupported，未绕过授权；五项工具均有可用路径（experiment 的事件间隔路径）。最终与 Rune 原型齐备后交专家 item 122。

## 1. A5 真实 trace（`deliverables/evidence/debug-five/phase2b/run-final/s3-phase2b.json`）

- 真实 Host 串口会话 `serial-log-1`（COM19 115200），debug 会话 `dbg-1`；RTT/SWO 启动先被能力表拒绝。
- `debug_trace.start`：source `serial_event`、filter `contains:"RX ready"`、duration 60s、maxEvents 64、grant `action=trace`。
- 实测收到 3 个真实 `RX ready`，hostTime 间隔 **4998 / 5000 ms**；事件带 seq/source/generation/hostTime/hostMonotonic/clock/deviceTime(null)/evidenceRef。
- 两个独立读者：read after 0 与 read after 第一个游标均返回正确游标；`stop` 幂等；停后回读保留记录；`lost.sourceLost:"unknown"`（没有源丢失证据不冒充 true）。
- 模拟 A5：容量 4 + 6 事件从起点读保留 4 条、`bufferOverwrite:2`、gap 1–2；双读者、重复 stop、停后回读；注入串口 state error 后停止并 `sourceLost:true`。

## 2. A6 真实 experiment（同一 run）

- plan：trigger `serial_event` `contains:"RX ready"`、`gapThresholdMs:15000`、collect `event_interval_ms`、compare `gt 10000`、repeat 3、timeout 30s、onGap invalidate；`start` 需 `grantRef action=experiment`。
- 状态：`armed → collecting → completed`；真实收到 **4 个事件 / 3 个间隔**，均值 **5001 ms**，全部有效、无异常、`pass:true`；结果带计划指纹、runId/ELF/firmware context、宿主观测时钟、原始事件与样本。
- 真实重复事件来源核实：serial pre/post 与 trace 均观察到 `RX ready` 周期约 5s；未为凑次数复位板卡。
- 模拟 A6：0/1000/2000/4500/5500/6500 → 5 个间隔、均值 1300 ms、仅第 3 个 2500 ms 异常；序列缺口 invalid；零样本超时 `no_samples`、pass false；取消后释放订阅、不再开下一轮；迟到/重复计数。另测 `onGap:"fail"` 与结果 context/指纹。

## 3. RTT/SWO 能力边界

| 来源 | 状态 | 依据 |
|---|---|---|
| `serial_event` | available | 真实串口会话 RX 事件；主机单调时钟 |
| `rtt` | **unknown** | 当前 OpenOCD 构建/固件 RTT 通道未验证；`start` 明确 `unsupported{reason:'trace-source-unavailable'}`，能力表 `unknown`，不产生假事件 |
| `swo` | **unsupported** | ESP32-S3 Xtensa 当前设置没有 SWO；不冒充硬件跟踪 |

## 4. 授权与资源

- trace.start 需 `grantRef action=trace`；experiment.start 需 `grantRef action=experiment`；计划含 capture 时同一 grant 还要覆盖 capture；实验 runtime 不递归、不接受任意脚本。
- 关闭/取消：trace `stop` 幂等释放自有订阅；experiment `cancel` 停止源/计时器并释放订阅，清理完成才终态；`debug_session.close` 取消本会话实验/trace，close 后 OpenOCD pid 不存在、Tcl 端口 `ECONNREFUSED`、无 electron/openocd 残留；串口关闭后重新打开 COM19 捕获 `RX ready`，接收机在线。
- 活动任务才有计时器；无 trace/experiment 时无采样定时器；窗口只沿用既有 `devices.state.recent.feedback`，未新增 DOM/轮询。

## 5. 测试与预算

- 五工具定向（含 A5/A6 运行时）：18/18；grant 2/2；MCP face/proxy、编码 drift、架构/适配器/服务定向 182/182（一次 B1 超时用例在并发负载下 flaky，单跑 14/14；最终全量曾通过，见下）。
- 全量 `npm test`：**1952 总 / 1935 过 / 7 红 / 10 跳过**（463,514.3 ms）；7 红同名（ensure-electron 4、host-composition 2、intermittent-tools 1），无新增红。
- 12 KB：`JSON.stringify(TOOLS)` = **12,214 / 12,288 B（余 74 B）**；新增 trace/experiment 描述先压缩，未私改守卫。

## 6. 未实现/未验

- experiment 的 `capture` 采集本身（需复用控制器的累计暂停预算）仍明确 `unsupported{reason:'capture-collect-not-implemented'}`；事件间隔采集可用。
- RTT 真实通道、SWO（S3 不支持）、真实源丢失（当前写 unknown）、跨运行自动比较（只提供 context 注记）、源码级/DWARF、完整 FreeRTOS TCB 任务列表、CPU1 双核运行。
- 真实 stop/cancel/超时由模拟注入覆盖；真实实验取消未单独重跑。
- 不打包/不安装/不合 main；与 Rune 原型齐备后交专家 item 122，不宣称最终五工具交付。

## 7. 证据

`deliverables/evidence/debug-five/phase2b/run-final/`：
- `s3-phase2b.json`（30 checks、trace 事件/间隔、experiment plan/start/status/result、RTT/SWO 拒绝、清理）
- `serial-pre.txt` / `serial-post.txt`
- 复跑：Windows Node `scripts/debug-five/run-s3-phase2b.mjs --out ...`；需 COM19/MAC/真 OpenOCD，未授权环境不要跑。
