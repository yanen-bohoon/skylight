# item 130 · v1.3 专家返工定点复核

2026-12-19 · devicebar-electron · 被审 HEAD `8d1bd9d` · 范围 `23ebeca..8d1bd9d`（实现 `c8faf05`，报告回填 `8d1bd9d`）。起始工作区干净。

## 🔴 仍有阻塞

自然发现的签名跳读已修复，归档引用同源成立，17 条冷启动和超预算用例通过。但同一窗口持续观察时，Host 最近 16 条与窗口最多 64 条的差异会留下过期正文，并触发错误的集合省略提示。以下两项在同一次独立探针中复现。未重开前次 B1。

### P1 · 滑出 Host 列表的旧现场不会随 TTL 撤回

- `host/debug-tool-service.js:5415-5449` 最多返回 16 条。`client-src/model/device-status-model.js:601-646,783-805,849-869` 只更新本拍返回的操作和最新反馈，其余记录直接取缓存。既无新裁决也不检查缓存的 expiresAt。`client-src/ui/device-status.js:677-684` 仍按 available 展示正文。
- 在临时副本复制 `test/v13-readonly-observation.test.mjs` 为 `test/probe.mjs`，复用第 337–435 行夹具、真实模型和 renderPaneDebugRecords。先空读，再读第 1 轮和第 1–2 轮。随后让相同设备返回第 2–5 轮共 16 条（倒序，最新反馈 close 5，total=20，truncated=true）。刷新后把注入时钟从 T0 推到 T0+700000，再成功刷新同一投影。即使最近 16 条全部换成过期摘要，第一轮也不在其内。用 `node --test --test-isolation=none test/probe.mjs` 取旧条目的场景文本。
- 实测 now=1760000700000，第一轮 expiresAt=1760000601000，`op-nat-cap-1` 仍 available=true，渲染出 snapshotState=available、pc=0x42015a2b、rx_count=0x2a 和内存字节。S5 的两轮只有 8 条，Host 仍逐条回传 expired，覆盖不到这个分支。
- 最小修复建议在现有刷新合并后检查全部缓存记录，对已超过可信有效期且没有新裁决的旧记录撤回正文并同步状态，保留操作标识。若时间基准无法保证，失去有效性依据时标为无法确认并隐藏正文。勿增加定时器或逐条补读。补跨 16 条、旧记录保持展开、时钟越过 TTL 的回归，断言正文消失且无额外请求。

### P2 · 把单拍截断写成窗口缺失

- `client-src/model/device-status-model.js:850-868` 将 Host 的 truncated 直接并入 recordsTruncated。`client-src/ui/device-status.js:967-991` 用窗口累计条数填入单拍省略模板（`client-src/lib/i18n.js:441,1154`）。
- 同一探针在推进时钟前就已拥有全部 20 个唯一操作。实测 records.length=20、recordsTotal=20、recordsTruncated=true，界面写“仅显示最近 20 次操作（Host 记录共 20 次；更早的已被环形/每拍上限省略）”。用户看到了全集，却被告知仍有缺失。缓存有断档时也不能保证显示的是连续的最近 N 条。
- 最小修复建议保留 Host 原始 total、returned、truncated，另算窗口实际覆盖数。全集不提示缺失，有缺口时写“窗口已收录 N 条，共 M 条”，或单独说明本拍返回数。补同窗 17/17 与断档回归，保留重开 16/17 的测试。

## 已执行核对

- 读取 git diff 和相关调用链。`client-src/model/device-status-model.js:691-705,717-770` 沿用单个可见窗口串口会话轮询，inFlight 合并，按设备去重，每拍一次 list、匹配设备各一次 state。无新增常驻扫描、第二套日志或额外定时器。未发现新增窗口调试请求。
- Windows Node 24.15.0，按主报告所列文件组跑 `node --test --test-isolation=none`。定向 10/10，T1 93/93，T2 82/82，T3 122/122。临时导出副本运行 `node scripts/v1.3-readonly-observation/mutations.mjs`，补齐初次导出缺少的依赖文件后 6/6 命中预期失败，源码哈希全部恢复。原工作区未做变异。`node scripts/debug-five/budget.mjs` 得 17 工具、12286/12288 B。
- `node test/v13-readonly-crosscheck.mjs` 复跑。第 157–170、316–343 行真实 HostAuditLog 写临时 host-audit.json，等待落盘后新建 JsonFileDocumentStore 重读 4 行。由 op-cross-cap 的 details.snapshotId 取 snap-1 调 debug.inspect read，同一 Host 的 pc、ps、a1 和变量与窗口投影、渲染属性一致。归档只存白名单引用，正文存于 Host 内存，主报告 §5.3 缩小结论合理。定向测试第 886–890、986–994 行仍用数组断言审计事件，措辞“归档”宜改为“审计回调”，本次不采为持久性证据。
- 同次跨查实测 17 次返回 16，omitted=1、truncated=true，8 条预算省略保留元数据，附带快照摘要按 sizeBytes 合计 14797/16384 B。定向测试第 649–688、1081–1135 行覆盖变量、寄存器、任务、缺失项集合文案及重开窗口的总数和预算缺口。预算数针对快照摘要，不能据此声称整个 RPC 小于 16 KiB。
- 对证据目录按 SHA256SUMS 逐文件计算，23/23 一致。临时副本运行 `node scripts/v1.3-readonly-observation/extract-evidence.mjs`，原始报告重新抽出的 scenario-results、s3-old-scene、s5-natural-discovery 三份 JSON 与提交逐字节一致。对 full-test.txt 独立提取 2024 测试、2006 通过、8 失败、10 跳过、exit 1，去掉耗时后 8 个失败名与 23ebeca 同路径及 item 131 的 v1.3-legacy-debug-cleanup/full-test.txt 均完全相同。未重跑全量。

## 窗口复跑、证据限制与风险

- 临时副本以 Electron 44.12.2 执行 `scripts/u36/capture/main.mjs --scenarios scripts/v1.3-readonly-observation/scenarios.mjs --stable 800`，独立用户目录和输出，再跑抽取器。10/10 成功，核对提交及复跑 calls 数组均零 debug.*。核看两组 S5 PNG 与 DOM。9.6 秒后 TX 两轮各 open/cap/exp/close，8 个不同键，RX 0，展开 30→30。TTL 剧本两条 capture 均 expired、寄存器 0、变量及寄存器缺口 expired，展开 26→26（提交 22→22，轮询总数有差异，增量均零）。
- 证据仅支持布置窗格后静待自动发现。scenarios.mjs:558–573,856–943 有选会话和切分栏点击，首读空之后按请求时间选预制结果，若第二读晚于 2.2 秒可直接返回两轮。首次探针在等待后，未分别断言第一轮到达时限或同窗先有正文再撤回。模型测试第 405–435 行手调 refresh，挂载停止测试第 1301–1321 行主动派发 focus。可证最终 close 状态，无法单凭这些断言证明无干预下每轮独立到达和停止中到完成的自动转换。建议布置完窗格后设空读屏障，独立推进模拟 Host，逐拍断言两轮、停止、过期与请求增量。
- 真 Electron 窗口配 scripted Host，跨查用真 debugTools、假 OpenOCD 子进程和合成 ELF。未接设备、未跑真实 OpenOCD、串口或 SSH 联调。未验真实 Agent、MCP 客户端与 Electron 同一运行期端到端。Host 重启或快照 TTL、容量淘汰后的正文恢复无保证。未合 main、打包、安装或替换，仅提交本报告。
