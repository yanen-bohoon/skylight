# U-Rune 合入 main 记录（item 134）

## 合并信息

- 主仓：`C:/Users/Administrator/Documents/projects/dsh-io-workbench`，分支 `main`
- 合并前 HEAD：`527168d`（仓库瘦身第二波）
- 源分支：`rune-recon`（HEAD `b01c637`，启动策略更新：并行准备、首次显示即可用 item 164）
- merge-base：`1ba8fb3`
- 合并提交：`caf32aeeebeca3358f8909b4bf065d71d9594350`（`--no-ff`，信息「合并 Rune 正式前端替代 Electron（item 134，含启动体验与 DX12 预算）」）
- 文本层冲突：0；Git 的 rename-directory 碰撞产生 1698 条 `UA` 索引冲突，已按协调者口径全部采纳 stage3（内容取 rune-recon blob），随后还原路径（见下）
- 规模：`4154 files changed, 1915904 insertions(+), 6944 deletions(-)`；无 push

## 冲突与路径碰撞处理

main `527168d` 把 `deliverables/` 下 3 个文件 R100 重命名到 `test/fixtures/debug-five/`，并删除其余旧过程文档；rune-recon 保留/新增 `deliverables/` 文件树。Git 3.34 的目录重命名检测把 rune-recon 在 `deliverables/` 下新增的 1698 个文件重定向到 `test/fixtures/debug-five/**`，形成 1698 条 stage3-only `UA` 冲突。

处理（只改路径与 `.gitignore`，不改产品代码、不动 stage3 blob 内容）：

1. 采纳 stage3 后，从索引与工作区清除 `test/fixtures/debug-five/` 下除 main 3 个 R100 目标外的全部 1698 个文件。
2. `git checkout rune-recon -- deliverables` 将 3697 个 `deliverables/` 文件按原路径、原内容恢复到索引与工作区；合并树相对 rune-recon 的 `deliverables` 差异为空。
3. 核对 main 的 3 个 R100 目标（`test/fixtures/debug-five/U-调试专项-五工具-整改R2.md`、`resources.json`、`s3-phase2b.json`）blob 与 `527168d` 逐字一致；`test/fixtures/debug-five/` 相对 main 无多余文件、无 `rune-prototype/` 目录。
4. main 瘦身删除的 2376 个文件中，仍有 2373 个存在于 rune-recon 的 `deliverables/` 路径并按上述恢复带回（另 3 个 R100 目标留在 `test/fixtures/debug-five/`）；这是「保留 Rune 交付与证据」的预期结果。main 相对 merge-base 真正删除的 4 个文件（`host/read-backpressure.js`、`scripts/bench-safe-window-release.mjs`、`test/serial-transport-pause.test.mjs`、`test/source-backpressure.test.mjs`）在合并树中保持删除。

## `.gitignore` 规约处理

三方合并结果同时包含 `target/`（rune-recon）与 `deliverables/`（main）。因本方案保留 `deliverables/` 入库，按协调者口径删除 `deliverables/` 忽略规则，仅保留一行准确现状说明：

```
# deliverables/ 当前保留 Rune 源码、脚本与证据并纳入版本库；新增临时过程产物按需归档在仓库外
```

`target/` 规则保留，其余规则不变。`git check-ignore -v deliverables/rune-prototype/app/main.rs` 返回 1（不被忽略）；`deliverables/rune-prototype/.gitignore` 仍忽略 `/.rune*/` 与 `/.rune-*.zip`，未把 `D:\rune-vendor` 或 `.rune` 生成目录提交进仓。

## 入口与关键路径核对

- `package.json`：`main = app/main.mjs`，`scripts.start` 指向 `cargo run --manifest-path deliverables/rune-prototype/app/Cargo.toml --target-dir D:/rune-target`，无 electron-builder 与旧 Electron 启动入口；`test/manifest.test.mjs` 的 Rune 入口守卫已随分支合入。
- 到位：`deliverables/rune-prototype/app/**`（29 个跟踪文件含 Cargo.toml/Cargo.lock/src）、`deliverables/rune-prototype/scripts/dx12/**`（9 个含 `prepare.ps1`）、`app/main.mjs`、`app/window-show.mjs`、`host/host-liveness.js`、`host/project-actions.js`、`host/project-registry.js`、`host/drivers/project-registry.js`、`host/drivers/serial-configure.js`、`host/actions.js`。
- 合并后 `git status --short` 干净。

## 验证结果（实际结果）

### 架构与编码守卫

`node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs`：37 tests / 37 pass / 0 fail / 0 skipped（耗时 77.6s）。

### 全量 `npm test`

`npm test`（`node --test --test-isolation=none "test/*.test.mjs"`）：**2076 tests / 2057 pass / 9 fail / 10 skipped**（耗时 511.9s）。9 红与基线同名同因，逐条对照如下：

| # | 失败用例 | 文件 | 原因 |
|---|---|---|---|
| 1 | 版本一致 + 二进制在 → 不调用安装，结果 ok | `test/ensure-electron.test.mjs:59` | WSL 下 `ensure-electron` 走 `npm.cmd` 分支并尝试 `install electron@44.12.2`，测试期望空调用列表 |
| 2 | dist/version 缺失但包版本对 → 调一次 install.js，装后复验通过 | `test/ensure-electron.test.mjs:66` | 同上，命令 `npm.cmd` 不匹配 `/node(\.exe)?$/` |
| 3 | 已装 45.7.0 / 固定 44.12.2 → npm install --no-save --ignore-scripts electron@44.12.2，旧 dist 不算就绪 | `test/ensure-electron.test.mjs:75` | 同上，WSL 平台命令分派与测试预期不符 |
| 4 | 重装后版本仍不对 → 结果失败，原因含实际版本与固定版本 | `test/ensure-electron.test.mjs:89` | 同上，未读到模拟的 45.7.0 |
| 5 | composition: every registered action reaches a real dependency (no *-unavailable) | `test/host-composition.test.mjs:161` | Linux/WSL 环境 `port/list` 不可用（`spawn udevadm ENOENT`）等宿主依赖缺失 |
| 6 | composition: profiles, guard and log settings are real files, not placeholders | `test/host-composition.test.mjs:305` | 同上，`{"code":"port/list-failed","message":"spawn udevadm ENOENT"}` |
| 7 | createMainHost: 隔离实例照常拿锁，但跳过存储根/launcher 迁移 | `test/host-isolation.test.mjs:240` | 隔离实例序号推进为 `.p4.sock`，测试期望 `/\.p4$/` 与先前用例在 WSL 下并发/串行计数差异 |
| 8 | serial_session open forwards presence options and permits an intermittent open without portPath | `test/intermittent-tools.test.mjs:95` | 实际 open 参数含 `agent:'dsh'` 与 `scope`，测试期望对象未包含这两个字段 |
| 9 | icon.svg is a small, well-formed SVG asset | `test/manifest.test.mjs:98` | R5 分支将 `icon.svg` 升级为 256×256（`viewBox="0 0 256 256"`），旧守卫仍断言 `viewBox="0 0 36 36"` |

与基线 9 红逐条同名同因，**无新增红**；按口径未修改产品代码或测试去掩盖。

### Rune（cargo）

先以绝对路径调用 Windows PowerShell 执行 `deliverables/rune-prototype/scripts/dx12/prepare.ps1` 生成独立 `.rune`（未改 `D:\rune-vendor`），再在 `deliverables/rune-prototype/app` 执行：

`cargo.exe test --offline --target-dir 'D:\rune-target'`：**179 passed / 0 failed / 1 ignored**（`test result: ok. 179 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out; finished in 1.85s`）。

`cargo.exe build --offline --release --target-dir 'D:\rune-target'`：**成功**（`Finished 'release' profile [optimized] target(s) in 7m 54s`），仅有既有 warning、无 error。

## 未验项与清理

- 未启动真实窗口、未覆盖安装、未截图（owner 已要求停测，不打扰桌面）；正式包短验与忙碌光标/闪屏/隐藏期 GPU 实测待后续按需进行。
- 临时日志放在 `/tmp`（`npm-test-merge.log`、`cargo-test-merge.log`、`cargo-release-merge.log`、`nine-red.txt`），不入仓；`deliverables/rune-prototype/.rune` 为 `prepare.ps1` 生成的独立依赖目录，已被 `deliverables/rune-prototype/.gitignore` 忽略，保留供后续 cargo 复验；未改动 `rune-recon` 工作区与 `D:\rune-target` 既有缓存。
