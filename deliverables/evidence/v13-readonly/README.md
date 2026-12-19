# v1.3 Debug 只读观测界面 · 证据（item 130）

- 报告：`deliverables/U-调试专项-Debug只读观测-v1.3.md`
- 分支/基线：`devicebar-electron`；接手基线 `9e56f92`（WIP checkpoint `3c311ac`），最终提交见报告 §10。
- 范围：窗口侧当前状态 / 过程记录 / 只读现场与四场景；Host 五工具、授权与快照契约未改。未接真机、未跑真实 OpenOCD、未打开真实串口/SSH、未 push/合 main/打包/安装。
- 真实/模拟分类：8 张 PNG 来自**真 Electron 44 整窗**（`shell/window.html` 原样加载，真 React/真 `host.mjs`/真 `client.js`），主机侧替换为 `scripts/u36/capture/scripted-host.mjs` 剧本替身；五工具隔离证据使用**真 `debugTools` + 假 OpenOCD 子进程**（真子进程、本机临时端口、合成数据）；串口/SSH 回归使用既有离线替身。

## 文件

| 文件 | 内容 |
|---|---|
| `shots/*.png` | 8 个真 Electron 剧本截图（S1 未发起/旧现场、S2 无人点击双栏、S3 结束后/新事件、S4 停止三态），1440×900 |
| `capture.log`、`shots-report.json` | 每个剧本的步骤结果、DOM 探针原始数据、`hostCalls` 调用快照、截图尺寸/measure |
| `scenario-results.json` | 从 `shots-report.json` 抽取的四场景摘要：记录数、chip/hint、展开/收起调用快照、debug 调用数 |
| `operation-crosscheck.json` | UI / MCP / 归档同 operationId、snapshotId、sessionId、generation 字段对照（真 debugTools + 假 OpenOCD） |
| `path-audit.txt` | 窗口发起/控制入口审计：client-src 调用面、菜单/快捷键/preload/IPC、UI 动作名、8 剧本调用并集、Host 边界拒绝 |
| `targeted-tests.txt` | 定向测试原文：本单元 10 项、窗口/模型/五工具 93 项、串口/SSH 82 项、架构/守卫/契约 T3 |
| `mutations.txt` | 6 条生产行为变异（窗口发起调试/人工控制/历史补读/新事件覆盖/伪造现场/停止冒充完成）与还原哈希 |
| `encoding.txt` | `test/encoding.test.mjs` 原文（5/6；唯一失败为基线的两个 `budget.mjs` `i/none`） |
| `full-test.txt` | 全量 `npm test` 原文与 `EXIT:` 行 |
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
node scripts/debug-five/budget.mjs
npm test
```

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
