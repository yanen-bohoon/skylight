# Debug 五工具整改 R1（离线）证据

- 报告：`deliverables/U-调试专项-五工具-整改R1.md`
- 分支：`yanen-bohoon/debug-product`；基线 HEAD `4e9a049`。
- 范围：S1、S2、S3、S4、S7、S8 + Standards 第 1 项（并发 close 清理竞争）；R2（S5/S6/S9–S13）不在本单元。
- 分类：全部为**离线**证据：假 OpenOCD 子进程 + 本机 `127.0.0.1` 临时 TCP / 合成数据 / 可控注入；不接真机、不跑真实 OpenOCD/COM19、不签发真实 grant、不启动生产 Host。

## 证据文件

| 文件 | 内容 |
|---|---|
| `targeted-tests.txt` | 五工具+整改 R1+grant 定向测试：40/40 通过（含既有五工具 18、R1 新增 20、grant 2） |
| `old-head-counterexamples.txt` | 在 `4e9a049` 临时导出副本上运行同一份 R1 反例套件：20/20 失败（含复核记录 `openWithoutGrant`、race-probe 外部断点误恢复、`resetRun` 旧 run 仍可用、hang-read 报 complete、并发 close、dispose 绕过清理等） |
| `mutations.txt` | 7 个修复点逐条回退变异 + 未变异对照；对照通过，7/7 变异由 R1 测试变红 |
| `npm-test-full.txt` | 代码冻结后全量 `npm test` 原始输出 |
| `full-test-summary.txt` | 全量计数与 7 个既有红名 |
| `encoding.txt` | `test/encoding.test.mjs` 6/6 通过（同时修复了 `host/debug-tool-service.js` 中一处历史原始 NUL 字节为 `\u0000` 转义，语义等价） |
| `budget.txt` / `budget.json` | `JSON.stringify(TOOLS)` = 12,214 / 12,288 B，余 74 B（未改 mcp-face schema） |
| `contract-hashes.txt` | v2.0 规格原文/契约 sha256 |
| `git-diff-stat.txt` | 本单元相对 HEAD 的改动统计 |
| `run-mutations.mjs` | 可复跑变异脚本（临时副本 + 回退锚点，不触碰工作区外真实设备） |

## 复跑

```sh
node --test --test-isolation=none test/debug-five-tools.test.mjs \
  test/debug-five-rework-r1.test.mjs test/debug-grants.test.mjs
node --test --test-isolation=none test/encoding.test.mjs
node deliverables/evidence/debug-five/rework-r1/run-mutations.mjs
node scripts/debug-five/budget.mjs
```

旧版本反例复跑：`git archive 4e9a049` 导出到临时目录，复制 `test/fixtures/debug-fake-openocd.mjs` 与
`test/debug-five-rework-r1.test.mjs` 后运行（输出见 `old-head-counterexamples.txt`）。
