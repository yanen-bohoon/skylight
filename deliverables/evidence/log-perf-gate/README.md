# 证据索引：视口滚动基准（2 万行滚动）判据整改

对象：`test/log-render-budget.test.mjs` 的「2 万行连续滚动 3 秒」用例（原文件第 405 行，卡面误写成 `test/client.test.mjs`）。
报告：`deliverables/U-log-viewport-gate-视口基准整改报告.md`。

| 文件 | 是什么 | 怎么复现 |
|---|---|---|
| `before-old-gate-red.txt` | 改动前、重文件之后跑一次：`worst scroll frame 9.549ms … exceeds 8ms`（红） | `node --test --test-isolation=none test/log-persist.test.mjs test/log-render-budget.test.mjs` |
| `stability-summary.txt` | 12 次稳定性 + 12 对 A/B 的逐次表与 min/median/max | `powershell -File summarize.ps1` |
| `stability-12-per-run.txt` | 12 次稳定性每次一行 `[viewport-bench]` | 同上 |
| `stab_1..12.txt` | 12 次完整日志（重文件在前，同进程） | 见上一条命令 |
| `ab_OLD_1..12.txt` / `ab_NEW_1..12.txt` | 旧判据 / 新判据交错 A/B 的完整日志（旧判据用例的独立副本见 `oldgate-scroll.test.mjs.txt`） | `node --test --test-isolation=none test/log-persist.test.mjs test/zz-oldgate-scroll.test.mjs`（把副本放回 `test/` 并改名） |
| `mutation-output.txt` + `mut-M1-*.txt` / `mut-M2-*.txt` + `mut-scroll.ps1` | 两个变异（全量渲染 / 每帧重建整条投影）注入 `client-src/ui/log-view.js` 后跑两套判据，再还原核 SHA256 | `powershell -File mut-scroll.ps1` |
| `criterion-proof.mjs` / `criterion-proof.out.txt` | 判据性质证明：单帧 20ms 停顿（旧红新绿）、12 帧停顿（新也红）、线性成本（都红） | `node criterion-proof.mjs` |
| `npm-test-workspace-1/2/3.txt`、`npm-test-baseline-1/2.txt` | 工作区 3 次、基线 `70933b5` 副本 2 次全量原始日志（同顺序） | `npm test`（`DSH_HOME` 各自隔离） |
| `conf_1..3.txt` | 只改注释措辞之后，重文件在前再确认 3 次全绿 | 同第一条命令 |
| `diff-test.txt` | `git diff test/log-render-budget.test.mjs` 全文（95+/38−） | `git diff test/log-render-budget.test.mjs` |

环境：Windows / NTFS / Node v24.15.0；基线副本 = `git archive 70933b5` 解到仓库外（无 `.git`，`node_modules` 用 junction 指回工作区）。
