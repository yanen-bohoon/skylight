# Debug 五工具 v2.0：第一阶段证据

- 契约入口：`specs/debug-five-tools-contract.md`（v2.0 原文 + 附录 A 实现约定/差异矩阵/预算）。
- 交付说明：`deliverables/U-调试专项-五工具-契约与第一阶段.md`。
- 分支：`yanen-bohoon/debug-product`。

## 复跑

```sh
npm run test:debug-five
npm run budget:debug
```

- `a1-a8-tests.txt`：`npm run test:debug-five` 的完整输出（A1/A8、session→capture→inspect→close、
  restore_failed、手动暂停、幂等、trace、A6 数学、真实 `/mcp` 路径）。
- `budget.txt` / `budget.json`：`scripts/debug-five/budget.mjs` 的逐工具字节与总预算。
- `full-test-summary.txt`：全量 `npm test` 计数与既有红名单。
- `git-diff-stat.txt`：本单元改动文件与行数。
- `contract-hashes.txt`：v2.0 原文与仓库契约文件的 sha256。

## 边界

- 只用假 OpenOCD 进程（真子进程 + 真本机 TCP）与合成数据，不接板、不跑真 OpenOCD。
- 真实 S3/OpenOCD 的 `target-state` / `read-memory` 命令映射未验，后续实机单元重跑 A2–A7。
- `deliverables/evidence/debug-s3-demo-2/` 是既有 WIP，本单元未删除、未改动。

## Phase 2A（2026-12-18）

- 报告：`deliverables/U-调试专项-五工具-第二阶段A.md`
- 真机最终证据：`phase2a/run-final3/s3-phase2a.json`（69/69 checks）、`serial-pre.txt`、`serial-post.txt`
- `phase2a/run-1`/`run-2` 为中途失败记录，`run-final`/`run-final2` 为中途记录；以 `run-final3` 为准。
- 复跑：Windows Node `scripts/debug-five/run-s3-phase2a.mjs --out ...`；前置要求 COM19/MAC/真 OpenOCD，未授权环境不要跑。
- `phase2a/run-final3/manifest.json` / `git-cat-file-check.txt`：实现提交 `9048774` 的文件哈希与 `git cat-file -e` 逐项 OK（24/24）。

## Phase 2B（2026-12-18）

- 报告：`deliverables/U-调试专项-五工具-第二阶段B.md`
- 真机最终证据：`phase2b/run-final/s3-phase2b.json`（30/30 checks）、`serial-pre.txt`、`serial-post.txt`
- 内容：真实 serial_event trace（3 个 RX ready，间隔 4998/5000ms）、双读者/停后回读；真实 experiment（4 事件/3 间隔，均值 5001ms，pass）；RTT unknown/SWO unsupported 明确拒绝；experiment capture 采集仍 unsupported。
- `full-test-summary-phase2b.txt`：全量 1952/1935/7/10，7 红同名。

- `phase2b/run-final/manifest.json` / `git-cat-file-check.txt`：实现提交 `4be02d8` 的文件哈希与 `git cat-file -e` 16/16 OK。
