# Debug 五工具整改 R3（S2/S6 离线）证据

- 报告：`deliverables/U-调试专项-五工具-整改R3.md`
- 分支：`yanen-bohoon/debug-product`；工作区 `debug-d0`；基线 HEAD `82a9a373a11246b6c806ccd40dee2da62d55acde`。
- 范围：S2/A4 拆分停止原因关联与优先级、S6/A4 未知/部分未确认台账保留与重启对账。
- 分类：全部为**离线**证据（假 OpenOCD 子进程 + 真本机 TCP + 合成停止日志/隔离 HOME）；不接真机、
  不跑真实 OpenOCD/COM19、不签发真实 grant、不启动生产 Host。S1 正式替换阻塞未变，Rune 线未触碰。

## 专家夹具适配（断言与行为不变）

专家原始夹具在 `deliverables/design-input/rereview-125/`。运行副本在 `adapted/`，只做路径适配：

- 把 `file:///C:/Users/Administrator/orca/workspaces/dsh-io-workbench/debug-d0/` 前缀替换为本工作区的
  WSL 路径 `file:///mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/debug-d0/`（本机 Node 为 Linux 版）。
- `split.test.mjs` 的 `FIXTURE` 从专家 TEMP 绝对路径改为仓库内
  `deliverables/design-input/rereview-125/split-stop-fixture.mjs`。
- 专家 `budget.mjs` 原件无行尾换行；提交副本（design-input 与 adapted 各一份）只补了一个文件末尾 LF，
  以通过仓库编码守卫；脚本行为/输出不变。
- 断言、测试数据、fixture 模式与行为均未改动。

## 证据文件

| 文件 | 内容 |
|---|---|
| `old-head-review.txt` | 未修改 HEAD `82a9a37` 上运行专家 `review.test.mjs`：S10 64 条边界通过、S6 重启未知对账失败（ledger entries=[]，second ok:true，requests=2） |
| `old-head-split.txt` | 未修改 HEAD `82a9a37` 上运行专家 `split.test.mjs`：S2 拆分停止日志失败（capture ok:true/ownership:owned/restore resumed，日志有 `cmd resume`） |
| `new-review.txt` | 新代码上专家 `review.test.mjs` 2/2 通过；S6 台账保留 `state:unknown/outcome:restore_failed`，重启同号 `operation-reconciliation-required` 且 requests=0 |
| `new-split.txt` | 新代码上专家 `split.test.mjs` 1/1 通过；外部断点不 resume，保留现场 |
| `targeted-tests.txt` | 五工具 + R1 + R2 + R3 + grant 定向测试：74/74 通过 |
| `npm-test-full.txt` | 全量 `npm test`（提交代码 + 夹具补 LF 后，显式 worktree git env）：**2006/1989/7/10**，7 红与既有基线同名 |
| `npm-test-full-load-variance.txt` | 一次重载 WSL 环境下的全量运行：2006/1985/11；额外 4 条为与本单元无关的时序波动（2 条 D4 启动超时、1 条 LineAssembler 绝对耗时、1 条 log-viewer 异步 settle），稳定重跑恢复 7 红同名 |
| `npm-test-full-wsl-git-env-missing.txt` | 未设 worktree git env 的 WSL 全量运行：2006/1986/10；3 条 encoding 因 `git ls-files/check-attr` 退出 128 额外失败，用于区分环境问题 |
| `encoding.txt` | `test/encoding.test.mjs` 6/6 通过（显式 `GIT_DIR`/`GIT_WORK_TREE` 解析 worktree） |
| `full-test-summary.txt` | 全量计数、7 个既有失败名与环境波动说明 |
| `mutations.json` / `run-mutations-r3.mjs` | 未变异对照通过；6 个 S2/S6 修复点逐条回退均被 R3 测试变红 |
| `budget.txt` / `budget.json` | `JSON.stringify(TOOLS)` = 12,286 / 12,288 B，余 2 B；未改 schema/守卫 |
| `contract-hashes.txt` | v2.0 规格原文/契约 sha256（未改） |
| `git-diff-stat.txt` | 本单元相对基线 `82a9a37` 的改动统计 |
| `adapted/` | 专家夹具的路径适配运行副本（review/split/split-stop-fixture/budget） |

## 复跑

```sh
node --test --test-isolation=none deliverables/evidence/debug-five/rework-r3/adapted/review.test.mjs
node --test --test-isolation=none deliverables/evidence/debug-five/rework-r3/adapted/split.test.mjs
node --test --test-isolation=none test/debug-five-tools.test.mjs \
  test/debug-five-rework-r1.test.mjs test/debug-five-rework-r2.test.mjs \
  test/debug-five-rework-r3.test.mjs test/debug-grants.test.mjs
node deliverables/evidence/debug-five/rework-r3/run-mutations-r3.mjs
node scripts/debug-five/budget.mjs

# WSL 下 worktree 的 .git 指向 Windows gitdir；编码测试需显式传入：
GIT_DIR=/mnt/c/Users/Administrator/Documents/projects/dsh-io-workbench/.git/worktrees/debug-d0 \
GIT_WORK_TREE=. node --test --test-isolation=none test/encoding.test.mjs
```

旧 HEAD 反例：在未修改的 `82a9a37` 工作树上运行 `adapted/review.test.mjs` 与 `adapted/split.test.mjs`，
输出分别见 `old-head-review.txt` / `old-head-split.txt`；新代码输出见 `new-review.txt` / `new-split.txt`。
