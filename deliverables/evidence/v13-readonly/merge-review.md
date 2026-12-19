# 只读观测窗口同步 main 后复验

2026-12-19，Windows，Node 24.15.0。开工时 devicebar-electron 干净。执行 `git merge main --no-edit`，无冲突，得到 `534b575447d878c2b9fbcfd36e52d6d1fb0df97a`。父提交依次为窗口线 af6ec8a 和工具线 c59d0b5。相对 af6ec8a 的 62 项变化均在 deliverables 下。两个父提交均为合并树祖先。main 保持 c59d0b5。

## 合并树上的定向复验

- `merge-targeted.txt` 记录 `node --test --test-isolation=none test/architecture.test.mjs test/architecture-guard-mutations.test.mjs test/v13-readonly-observation.test.mjs`，72/72 通过，含窗口 10 项。Host 单次仅返回最近 16 条，同窗累积 17/17 和 20/20 无误报。首轮滑出后推进 700 秒，保留阅读键，撤回正文，变量和寄存器标为 expired，无期限时为 unknown。断档提示已收录 36 条，共 38 条。
- `node test/v13-readonly-crosscheck.mjs` 重生成 operation-crosscheck.json，与原文件一致。真实 HostAuditLog 重开磁盘 host-audit.json 后有 4 条，按 op-cross-cap 的 snap-1 在同一 Host 解析，与窗口和 inspect 正文一致。17 条重开返回 16 条并提示缺失。超 16 KiB 时省略 8 条摘要，保留元数据，已纳入 14797 B。
- 依 README 的 Windows 命令重跑真 Electron 10/10，使用独立临时用户目录、模拟 Host。capture.log 有 CSP 和 ResizeObserver 警告。extract-evidence.mjs 断言通过，shots-report.json、shots/、scenario-results.json 及 s3、s5 摘要均已重生成。10 剧本窗口共 162 次调用，debug.* 为 0。S5 首读空、设备签名不变，无点击、强刷或重挂载，TX 0→4→8→8，RX 始终 0。TTL 拍两个现场寄存器各从 3 降至 0。展开无请求增量。跨 16 条由模型和渲染测试覆盖。
- `node scripts/debug-five/budget.mjs` 输出与 budget-12kb.txt 一致。17 工具，12286/12288 B，余 2 B。
- encoding.txt 独跑 5/6，156 行 git check-attr 参数过长。将 git ls-files -z 通过 stdin 输入 git check-attr -z --stdin text eol diff，按前 8000 字节 NUL 分类核对，合并树 2932 项（含 776 二进制）均合规。
- 本目录沿用原始 targeted-tests.txt、mutations.txt、path-audit.txt 作为历史材料。当前复验以本页及 merge-targeted.txt 为准。

## 全量回归

设置 `DSH_REAL_SERIAL_PORT=COM_DOES_NOT_EXIST` 后执行 `npm test`，full-test.txt 记录 2024 项，2013 通过，5 失败，6 跳过，0 取消。红名单与 c59d0b5 的五个稳定失败逐名一致。新增失败 0，无新增项需要单跑。下表原因沿用基线定位。

| 用例 | 本轮结果 |
| --- | --- |
| encoding:156 | 失败，Windows argv 超长，ENAMETOOLONG |
| skylight-migration:611 | 失败，路径分隔符导致注入未命中，moved 而期望 failed |
| storage-root-migration:1196 | 失败，chmod 无法模拟拒绝，copied 而期望 failed |
| host-composition:161 | 失败，缺 projectKey，221 行 false |
| intermittent-tools:95 | 失败，期望对象缺 agent 和 scope |
| debug-openocd-adapter:274 | B1 port-before-examine 通过 |
| debug-process-adapter:155、192、217 | 进度取消、超时、晚到帧均通过 |
| real-device:64、117 | 两项均跳过，指定端口不存在 |
| client:738 | burst repaint 通过 |
| shell-smoke:42 | 真 Electron 标题 Skylight 通过，3828 ms。继续单列跟踪 main 偶发 45 秒空标题 |

未验真实 Agent、MCP 与 Electron 同运行期端到端，未验 Host 重启、快照 TTL 或容量淘汰后正文恢复。未接真实设备、OpenOCD、串口或 SSH，硬件验证另行授权。未向 main 合入，未推送、打包或替换。
