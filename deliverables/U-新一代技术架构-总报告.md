# 明窗新一代技术架构 v1.0 实施总报告

- 日期：2026-12-17
- 执行负责人：刘照鑫（交付总监）
- 上游设计：嵌入式专家《明窗新一代技术架构设计报告》v1.0（MD SHA `d2e82e9f…`）
- 产品方向约束：《明窗长期架构设计》v1.0（SHA `5b86a38e…`）
- 最终 main：`43dd5bf`（阶段 4 合入后）
- 全量测试：**1872 总 / 1855 过 / 7 红 / 10 跳过**；7 红与既有基线一致（ensure-electron 4、host-composition 2、intermittent-tools 1），无新增红。

## 一、按阶段交付

| 阶段 | 内容 | 分支/提交 | 独立评审 | 入口 |
|---|---|---|---|---|
| 0 版本与兼容基准 | 技术报告 MD/PDF、源码架构审计、独立版基线入仓；安装版 asar 94/94 与审计 `ce1a8b4` 一致且未含 1A；UI/MCP/CLI/数据格式/错误语义冻结清单；7 旧失败复核 | `arch-tech-stage0` @ `ff785bc`；main `d62caf5` | 🟢（返工两处口径） | `deliverables/U-新一代技术-阶段0-版本与兼容基准.md` |
| 1 资源与权限 | F1 身份与权限统一入口（verified token/capability，root 才能认 shell）；F2 取消链（preload→壳→HTTP→dispatcher signal、deadline、单终态、烧录安全收尾、MCP cancelled）；F3 烧录输出 64 KiB 有界尾巴+增量 probe；1A N1/N2/N3 加固 | 1A `e40275e`、1B `4e1d8d2`；main `84fb9be` | 1A 🟢（B1 冲突绕过后返工）、1B 🟢 | `deliverables/U-新一代技术-阶段1A-*.md`、`阶段1B-*.md` |
| 2 数据流与背压 | F4 订阅级字节额度+preload ACK credit、logs gap+快照恢复、events 1013+since/reset；F5 subscribeId/unsubscribe、carrier 精确关闭、preload 幂等、100 次回基线；F6 accepted/persisted/durable 水位、批次边界安全 fsync、慢盘 lag 真实增长 | 2A `6b1e499`、2B `56255f2`；main `174b45f` | 2A 🟢、2B 返工后 🟢 | `deliverables/U-新一代技术-阶段2A-*.md`、`阶段2B-*.md` |
| 3 扩展合同 | F7 能力声明契约（defineCapability/defineDriver/装配期校验）、`ports.list` 迁移逐字差分、模拟驱动 `sim.probe` 默认不暴露；触点 1 公共文件 / 常规动作 3 手写文件（旧 8–10 / 6） | `arch-tech-stage3` @ `18fa646`；main `d0837ad` | 🟢 0 阻断 | `deliverables/U-新一代技术-阶段3-F7-自测记录.md` |
| 4 回到产品 | 4A `devices.list/state` 仅 shell 入口（MCP/CLI 拒绝、读审计）；4B 现有窗口紧凑设备摘要（绑定四态、六轴五态固定映射、未提供/未接入/未验证、断线失效、反馈/异常/raw 游标证据、2s 小投影）；真 Electron 夹具截图 | `arch-tech-stage4` @ `ba90319`；main `43dd5bf` | 🟢 0 阻断 | `deliverables/U-新一代技术-阶段4-一板一页状态-自测记录.md` + `deliverables/evidence/…/S49–S51` |

## 二、特种兵演示台（硬件无关）

- 分支 `demo-agent-loop` @ `0387ded`，main `84b521c`；独立评审 🟢。
- 模拟板经既有 `transportFactory` 注入点接入（生产不传时行为逐字不变）；九步故事走真实 HTTP `/mcp`、`/rpc`（client.kind=mcp）、`/events`：设备未接→出现→打开→启动日志→写命令→响应→故障/断连→重连重识别→证据导出→验证未执行。
- 两次隔离复跑指纹一致（`3101fb18…`）；公开面 http=2/mcp=26/rpc=7/events=9；五态、证据游标、未验证标签齐全。
- 产物：`deliverables/U-无板AgentLoop演示-任务日志.html`（桌面副本 `明窗-AgentLoop演示-任务日志.html`）；命令 `npm run demo:agent-loop`。

## 三、人视图与 1B

- 批次 1B 设计已按 1A 实际契约对齐（`fd780a5`，main `d403b33`，1175 行）：一板一页信息架构、摘要卡八组字段与来源、同一真相/数据纪律、五类状态映射、未接入/未验证显示、四视图与验收。
- 阶段 4 只向现有窗口补状态，未做完整新页面、未做复杂图表/波形台/仪表盘；UI 不自算第二套设备状态。
- 桌面截图：`明窗-一板一页-夹具模拟.png`、`明窗-一板一页-断线.png`、`明窗-一板一页-证据跳转.png`（真实 Electron，夹具模拟，非实板）。

## 四、已知非阻断与未验证

**评审非阻断（已记录，未阻塞放行）**
- 阶段 1B：忽略 signal 处理器无强制终态、期限/断连竞态 1/5、single-settle 无直接用例、操作号未暴露渲染层、默认 300s 期限影响旧 CLI 长 ssh-exec。
- 阶段 2A：控制帧无第二道上界、senderFrame 部分通道/URL allowlist、壳侧 gap 仅内部诊断、文档小项。
- 阶段 2B：审计失败停止新控制未实现、raw 同步水位未实现、新字段仅内部接口；`serial-session.js:512` 注释小疵。
- 阶段 4：证据跳转只显示字节游标不定位、recent 不随 2s 刷新、端点离线+旧轴映射边界、测试守卫放行 transport、五类截图只覆盖两类、审计合并窗口边界。

**实机与安装（授权未扩大，未执行）**
- NUCLEO-U5A5ZJ-Q 未接板（板载 ST-Link，与独立探针不同 probeId）；串口无在线设备；OpenOCD 未内置；真实 5 MSps 时序与 IDE loopback 未验；真实慢盘/断电/打包版/深色主题/DPI 未验；本机安装版仍为 v4（`65cd465`），未随本次架构重构更新。

## 五、复跑方式

- 全量：`npm test`（WSL 需 `GIT_DIR`/`GIT_WORK_TREE`；见各阶段记录）。
- 演示：`npm run demo:agent-loop`（隔离临时环境）。
- 阶段 4 截图：`deliverables/evidence/U-新一代技术-阶段4-一板一页状态/`。

## 六、建议下一步

1. 实板到位后按阶段 4 验收补：无探针/运行/暂停/断线五类、真实六轴观测、raw/log 精确行定位。
2. 需要发布时再打安装包（需 owner 放开安装授权），并补真实 Electron 慢渲染/慢盘压测。
3. 非阻断项按批次收口，不建议为它们单独开卡。
