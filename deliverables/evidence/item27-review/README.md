# item27 评审证据索引

| 文件 | 覆盖 | 复跑命令（在工作区根目录） |
|---|---|---|
| `probe-b-security.mjs` / `-output.txt` | B1 directoryName 十种恶意输入、B2 logs/settings 只读、B3 本项目列表、B3b 200 目录、B4 作用域伪造 | `node <本目录>/probe-b-security.mjs` |
| `probe-b3-sid.mjs` | directoryName 形状补充（`..sess-a`、`~0`、`~1000`、`~002` 等） | 同上 |
| `probe-b5-crossproject.mjs` | 跨项目隔离：alpha 读不到 beta，directoryName 对不上被拒 | 同上 |
| `probe-b6-junction.mjs` | junction 指向项目外被真实路径校验拦住（`sess-a~999`） | `node <本目录>/probe-b6-junction.mjs <工作区绝对路径>` |
| `probe-b-sessions200.mjs` | 200 个会话目录：37 014 B / 345–385 ms | 同上 |
| `probe-b2-defaults.mjs` | 无入参实例的六项默认生效值（compressOnClose=true） | 同上 |
| `probe-c-paging.mjs` / `probe-c-run.txt` | C1 十万行 19 页到 eof、C2 4 MiB 上限、C3 模型侧 40000 行上限与 3906 MiB 算式、C4 100 KB 长行、C5 坏行 | 同上 |
| `probe-c-defaultpage.mjs` | 生产默认页 256 KiB（与开发证据脚本的 64 KiB 页区分） | 同上 |
| `probe-a4-setting.mjs` | **A4 反例**：界面设 0 / Host 构造 3 时，5 天前目录仍被删 | 同上 |
| `probe-d3-prune.mjs` | A3 面板打开只清一次、deleted 与实际删除一致、三态行 | 同上 |
| `review-mutations.mjs` / `-output.txt` | E3 五条变异（M1–M5）+ 6 个文件 SHA256 前后核对（ALL_RESTORED = true） | `node <本目录>/review-mutations.mjs` |
| `review-mutations-m5-retry.txt` | M5 首次假阴性（评审脚本判定串写错）与订正后的 RED(1) | — |
| `tests-new-only.txt` | 21 条新增用例单独运行（21/21） | `node --test --test-isolation=none test/log-viewer.test.mjs test/log-viewer-ui.test.mjs` |
| `npm-test-worktree.txt` | 工作区全量 900 / 897 / 3 | `node --test --test-isolation=none "test/*.test.mjs"` |
| `npm-test-baseline-70933b5.txt` | 基线 `70933b5` 副本全量 900 / 897 / 3（`git archive` 导出 + node_modules junction + 隔离 DSH_HOME） | 见报告附录 |
| `dev-evidence-utf8.mjs` / `dev-evidence-fixed.mjs` / `dev-evidence-rerun.txt` | 把开发者证据脚本从 GBK 乱码复原成 UTF-8 后复跑（逻辑一字未改） | — |
| `m5-manual.mjs` / `r1.log` | M5 手工复现（确认用例本身是红的） | — |
| `count.mjs` | 统计 sheets.js 里 `data-dsl-prune` 各出现 1 次 | — |

**注意**：所有探针只写 `%TEMP%`。真实 `~/.dsh/logs` 与隔离 `DSH_HOME/logs` 在本轮开始与结束时 `Test-Path` 均为 False。
