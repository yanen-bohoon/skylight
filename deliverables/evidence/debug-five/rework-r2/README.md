# Debug 五工具整改 R2（离线/窗口）证据

- 报告：`deliverables/U-调试专项-五工具-整改R2.md`
- 分支：`yanen-bohoon/debug-product`；基线 HEAD `f3607da`。
- 范围：S5、S6、S9、S10、S11、S12、S13 + A1/A3/A5/A6/A7 离线/窗口证据与分类纠错。
- 分类：全部为**离线/隔离/合成/假适配器**证据（假 OpenOCD 子进程、合成串口事件、隔离 Host、真实 Electron 窗口但假适配器）；不接真机、不跑真实 OpenOCD/COM19、不签发真实 grant、不启动生产 Host。真实 S3 60 秒资源与真实硬件残留 bp/wp 核验为 **未验/unknown**。

## 证据文件

| 文件 | 内容 |
|---|---|
| `targeted-tests.txt` | 五工具 + R1 + R2 + grant 定向测试：54/54 通过（既有 18、R1 20、R2 14、grant 2） |
| `old-head-counterexamples.txt` | 同一 R2 套件在旧 HEAD `f3607da` 临时副本上 14/14 失败（S5/S6/S9/S10/S11/S12/S13 逐条） |
| `mutations.txt` | R2 8 个修复点逐条回退 + 未变异对照：对照通过，8/8 变异由 R2 测试变红 |
| `npm-test-full.txt` / `full-test-summary.txt` | 全量 `npm test`：1986/1969/7/10；7 红与既有基线同名 |
| `encoding.txt` | `test/encoding.test.mjs` 6/6 通过 |
| `budget.txt` / `budget.json` | `JSON.stringify(TOOLS)` = 12,286 / 12,288 B，余 2 B（嵌套 schema 已加，守卫未改） |
| `window-r2.json` | 真实 Electron 窗口（隔离 Host+假 OpenOCD）A7/S11：16/16 检查；MCP/窗口/审计逐字段一致，真实点击与 Enter 展开 |
| `window-r2-collapsed.png` / `window-r2-expanded.png` | 真实 Electron 页面折叠/展开截图 |
| `resources.json` | S13 五态离线资源采样（disabled/idle/trace/experiment/close+60s）、Host/工具树 RSS/CPU/句柄/监听/订阅/缓冲/丢失、close 自有 bp/wp 清理 |
| `contract-hashes.txt` | v2.0 规格原文/契约 sha256 |
| `git-diff-stat.txt` | 本单元相对基线 HEAD 的改动统计 |
| `run-mutations-r2.mjs` | 可复跑 R2 变异脚本（临时副本 + 回退锚点） |

## 复跑

```sh
node --test --test-isolation=none test/debug-five-tools.test.mjs \
  test/debug-five-rework-r1.test.mjs test/debug-five-rework-r2.test.mjs test/debug-grants.test.mjs
node --test --test-isolation=none test/encoding.test.mjs
node deliverables/evidence/debug-five/rework-r2/run-mutations-r2.mjs
node scripts/debug-five/budget.mjs
```

旧 HEAD 反例复跑：`git archive f3607da` 导出到临时目录，复制 `test/debug-five-rework-r2.test.mjs` 并链接 `node_modules` 后
运行 `node --test --test-isolation=none test/debug-five-rework-r2.test.mjs`（输出见 `old-head-counterexamples.txt`）。

窗口证据（真实 Electron，假适配器，Windows Node 口径）：

```powershell
& 'C:\Program Files\nodejs\node.exe' scripts\debug-five\run-r2-window.mjs
```

资源模板（隔离 Host + 假 OpenOCD，默认 close 后等待 60 秒；输出 `resources.json`）：

```powershell
& 'C:\Program Files\nodejs\node.exe' scripts\debug-five\resources-r2.mjs
```

`resources-r2.mjs` 只使用 `os.tmpdir()` 下的隔离 HOME；若只需快速冒烟可加 `--out <目录> --close-wait-ms 1000`，但正式 `resources.json` 必须保留默认 60,000 ms。
