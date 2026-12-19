# v1.3 Debug 只读观测界面 · 证据（item 130）

- 报告：`deliverables/U-调试专项-Debug只读观测-v1.3.md`
- 分支/基线：`devicebar-electron`；接手基线 `9e56f92`（WIP checkpoint `3c311ac`），复审返工 2 见报告 §11。
- 范围：窗口侧当前状态 / 过程记录 / 只读现场与四场景；**整改（B1/N1）**在 Host 内部新增 shell-only 只读投影（`devices.state.recent.snapshotExcerpt` / `debugOperations` / `experimentExcerpt`），不新增公开动作/调试会话/目标命令；窗口仍零 `debug.*`。**专家复审返工（2026-12-19）**：P1 自然发现（每拍有界读 state，不按设备签名跳读）、持久归档 reopen 同源、P2 17 条/超 16 KiB 截断与集合级提示。未接真机、未跑真实 OpenOCD、未打开真实串口/SSH、未 push/合 main/打包/安装。
- 真实/模拟分类：10 张 PNG 来自**真 Electron 44 整窗**（`shell/window.html` 原样加载，真 React/真 `host.mjs`/真 `client.js`），主机侧替换为 `scripts/u36/capture/scripted-host.mjs` 剧本替身（含与 Host 同形的 `debugOperations`/快照摘要）；五工具/正文对照与**持久归档 reopen** 使用**真 `debugTools` + 假 OpenOCD 子进程 + 真实 `HostAuditLog`/磁盘 `host-audit.json`**（真子进程、本机临时端口、合成数据、合成 ELF 符号表）；串口/SSH 回归使用既有离线替身。

## 同步 main 后复验

见 [534b575 复验报告](merge-review.md) 与 merge-targeted.txt。下方原始基线说明保留供追溯。

## 文件

| 文件 | 内容 |
|---|---|
| `shots/*.png` | 10 个真 Electron 剧本截图（S1 未发起/旧现场、S2 无人点击双栏、S3 结束后/新事件、S4 停止三态、S5 自然发现两轮 TX/TTL 过期撤回），1440×900；S1/S3 的旧现场与 S5 的 capture 截图显示 PC/符号、变量与寄存器原值 |
| `capture.log`、`shots-report.json` | 每个剧本的步骤结果、DOM 探针原始数据（`scene.snapshot` 含 PC/符号/行号/寄存器/变量/内存/复验摘要；`panes[].recordsTruncated`）、`hostCalls` 调用快照、截图尺寸/measure |
| `scenario-results.json` | 由 `extract-evidence.mjs` 从 `shots-report.json` 可复跑抽取的全部剧本摘要：记录数、chip/hint、展开/收起调用快照、debug 调用数、`scene.snapshot` 正文 |
| `s3-old-scene.json` | S3 结束后旧现场的单条记录原文：同一 `operationId`/`snapshotId` 的 PC/符号/行号缺口、寄存器/变量原值、停止原因与 Host 调用快照（展开截图的 DOM/JSON 对照） |
| `s5-natural-discovery.json` | 复审返工 2 的 beats 逐拍记录空读、首轮、第二轮停止中、清理完成和请求增量。自然发现两轮 TX（首读为空、签名恒定、8 条去重、接收端 0 条、展开前后 26→26）与 TTL 过期撤回（2 条 capture `expired`、寄存器 0、22→22）的机器可读证据 |
| `operation-crosscheck.json` | 同一 `snapshotId` 的 **MCP `debug_inspect.read` / 窗口投影 / UI DOM** 正文对照（寄存器 pc/ps/a1、变量 `rx_count`、PC/最近符号、行号缺口、S3 关闭后旧现场），UI / MCP / **持久归档**字段对照（真实 `host-audit.json` 写入后重新打开、按 snapshotId 解析回正文），以及 **17 次操作 / 超 16 KiB 预算**的 `truncation` 段（真 debugTools + 假 OpenOCD + 合成 ELF） |
| `path-audit.txt` | 窗口发起/控制入口审计：client-src 调用面、菜单/快捷键/preload/IPC、UI 动作名、10 剧本调用并集、Host 边界拒绝 |
| `targeted-tests.txt` | 定向测试原文：本单元 10 项、窗口/模型/五工具 93 项、串口/SSH 82 项、架构/守卫/契约 T3 122 项 |
| `mutations.txt` | 6 条生产行为变异（窗口发起调试/人工控制/历史补读/新事件覆盖/伪造现场/停止冒充完成）与还原哈希 |
| `encoding.txt` | `test/encoding.test.mjs` 原文（5/6；Windows check-attr 参数超长） |
| `full-test.txt` | 全量 `npm test` 输出（2024/2013/5/6，5 红与 main 稳定失败同名） |
| `budget-12kb.txt` | `scripts/debug-five/budget.mjs` 原始输出（17 工具 / 12286 B / 上限 12288 B） |
| `SHA256SUMS` | 本目录除自身外全部文件的 SHA-256 |

## 复跑

```bash
# WSL 下 Orca 的 .git 写成 C:/ 路径；以下环境变量指向同一 worktree 元数据，不改 .git 文件。
export GIT_DIR=/mnt/c/Users/Administrator/Documents/projects/dsh-io-workbench/.git/worktrees/devicebar-electron
export GIT_WORK_TREE=/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/devicebar-electron

node --test --test-isolation=none test/v13-readonly-observation.test.mjs
node scripts/v1.3-readonly-observation/mutations.mjs
node test/v13-readonly-crosscheck.mjs
node scripts/v1.3-readonly-observation/extract-evidence.mjs
node scripts/debug-five/budget.mjs
npm test
```

> 全量 `npm test` 与 `test/encoding.test.mjs` 在 WSL 下需要上面两个 `GIT_*` 环境变量；不带时 `git check-attr/ls-files` 会 128，属于运行环境差异，不是本单元新增失败。

真 Electron 剧本（Windows Electron 44；输出到本目录，运行前清缓存由入口脚本处理）：

```powershell
.\node_modules\electron\dist\electron.exe `
  --no-sandbox --disable-gpu `
  --disable-features=CalculateNativeWinOcclusion,UseEcoQoSForBackgroundProcess `
  --user-data-dir="$PWD\.u36-probe\v13-ud" --disable-breakpad `
  scripts/u36/capture/main.mjs `
  --out "deliverables/evidence/v13-readonly/shots" `
  --report "deliverables/evidence/v13-readonly/shots-report.json" `
  --log "deliverables/evidence/v13-readonly/capture.log" `
  --scenarios "scripts/v1.3-readonly-observation/scenarios.mjs" --stable 800
```
