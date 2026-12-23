# item 130 · v1.3 复审返工 2 定点复核

2026-12-19 · devicebar-electron · 被审 HEAD `cf5e205` · 范围 `404d6b5..cf5e205`（26 文件）。起始工作区干净。依据 v1.3 设计输入第 3 项和上轮两项阻塞复核。

## 🟢 P1、P2 关闭

上次的旧版探针仍能复现过期正文和 20/20 误报。在本次版本，同一条 capture 保持展开，越过有效期后正文消失，操作号与快照号仍在。窗口收齐 20 条时不提示缺失，断档时按实际覆盖数提示。所查范围未见新增回归。

## 独立探针与代码核对

**P1 缓存过期。** 在临时目录导出被审提交，复用上轮保留的 `test/probe.mjs`，以 `node --test --test-isolation=none --test-name-pattern=重复采样 test/probe.mjs` 运行。旧副本在 now=1760000700000、expiresAt=1760000601000 时仍为 available=true、20/20 truncated=true。新副本增加以下断言，未修改工作区源码。

1. 同设备空读、第一轮、重复第一轮、两轮。展开 `op-nat-cap-1`，之后 Host 仅回第 2–5 轮共 16 条，total=20。先刷新一次，再将时钟推进 700000 ms，完全沿用这 16 条投影刷新。第一轮没有收到 expired 裁决。
2. 传入 onToggleRecord，检查真实 renderPaneDebugRecords 生成的对应 details 属性。跨限后和越期后均 open=true、阅读键相同。旧条目从 available=true 变为 false，feedback.snapshotState=expired、evidenceRef.expired=true。场景显示“已过期，无法回看”，缓存条目及场景文本无 rx_count、0x42015a2b，保留操作号和 snap-nat-1。展开零请求，随后两拍均严格为一次 devices.list 加一次 devices.state。
3. 另将时钟分别设为 T0−1 和 NaN，两次都得到 unknown 且无旧正文。定向用例另覆盖摘要与引用均无期限的“无法确认”文案。
4. `client-src/model/device-status-model.js:639–666,791–858` 在每台设备合并后遍历最多 64 条缓存，区分本拍新摘要和旧缓存，按失效裁决或期限替换摘要并同步反馈、结果及引用。`client-src/ui/device-status.js:398–403,786–824` 覆盖未知有效性。未新增产品定时器、逐条补读或调试动作。

**P2 覆盖统计。** 模型第 812–840、877–901 行保留 operationsTotal、operationsReturned、operationsTruncated，Host 未给 returned 时按返回数组长度计。UI 第 968–992 行只在窗口覆盖数小于总数时提示。独立探针核得 Host 为 20/16/true，窗口为 20/20/false，渲染无省略提示。

| 定向测试位置 | 复跑核对 |
| --- | --- |
| `test/v13-readonly-observation.test.mjs:439–453` | 同窗 17/17，Host 单拍 16 且截断，窗口无提示。继续到 20 条，仍能阅读第一轮 |
| 同文件 466–469 | 再产生 18 条，仅取末 16 条，窗口显示“窗口已收录 36 条，共 38 条。” |
| 同文件 1113–1162 | 真 debugTools 配假 OpenOCD，新建模型重开只得 16/17，保留总数和截断提示 |

## 分拍与证据

- 另一个临时副本用 Windows Electron 44.12.2 执行 `scripts/u36/capture/main.mjs --scenarios scripts/v1.3-readonly-observation/scenarios.mjs --stable 800`，独立用户目录和输出。10/10 成功。逐份核对提交及复跑的 shots-report.json，全部 calls 中 debug.* 为零。
- `scenarios.mjs:589–636` 在布置窗格后独立切换模拟 Host 状态，每拍等 TX 实际读取，3500 ms 未读则失败。`scripts/u36/capture/steps.mjs:100–106` 的 fixture 仅在主进程运行。空读屏障之后直到完成观测没有点击、force、焦点事件或重挂载。最后才展开。
- `extract-evidence.mjs:143–186` 校验阶段、键、停止态、正文和请求增量。实测双栏 TX 为 0→4→8→8，RX 始终 0，第二轮停止中转清理完成。单栏再过一拍，两条 capture 各由 3 个寄存器变为 0，变量和寄存器缺口均 expired。双栏调用累计 14→18→22→26→26，单栏 10→13→16→19→22→22。扣除已有 sessions.list，每个阶段增量是一次 list 和每设备一次 state。两次最终展开均从 0 到 1 条打开，无调用增量。
- 临时副本分别对提交和复跑原始报告运行 `node scripts/v1.3-readonly-observation/extract-evidence.mjs`，两次断言均通过。提交原始报告抽出的 scenario-results、s3-old-scene、s5-natural-discovery 三份 JSON 与提交逐字节一致。SHA256SUMS 除自身外 23/23 文件哈希匹配。

## 回归、风险及边界

- Windows Node 24.15.0，以 `node --test --test-isolation=none` 运行定向文件与主报告 T1、T2、T3 对应文件组，分别 10/10、93/93、82/82、122/122。审阅断言差异，原模型手动刷新改为调用捕获的唯一轮询回调，逐拍严格核对动作序列，未见实质放宽。
- 独立临时副本运行 `node scripts/v1.3-readonly-observation/mutations.mjs`，6/6 捕获且全部字节还原。`node scripts/debug-five/budget.mjs` 输出 17 工具，12286/12288 B，余 2 B。
- 未重跑全量。独立提取 full-test.txt 得 2024 测试、2006 通过、8 失败、10 跳过、exit 1。去除耗时后逐名排序，与 404d6b5 同路径及 item 131 的 v1.3-legacy-debug-cleanup/full-test.txt 各 8 项完全相同。
- 非阻塞风险为缓存校验依赖本机共用毫秒时基，撤回发生在刷新时。提交的跨限测试主要断言阅读键，独立探针补查受控 details.open。Electron 分拍使用 8 条记录和模拟 Host，跨 16 条由模型及渲染探针验证，未做同一 Electron 窗口跨限实测。
- 未接设备，未跑真实 OpenOCD、串口、SSH，未验证真实 Agent、MCP 客户端与 Electron 同运行期端到端，未验证 Host 重启或快照 TTL、容量淘汰后的正文恢复。未合 main、打包或替换。仅提交本报告。
