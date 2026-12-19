# v1.3 存量人工调试路径清理 · 证据

- 报告：`deliverables/U-v1.3-存量人工调试路径清理-报告.md`
- 分支/基线：`devicebar-electron` @ `ef3df92701c9fce77b417410254a615752d7053f`
- 范围：Electron 壳/窗口与 Host 的旧 D1 `sim.debug` / D4 `debug.openocd` 人工调试入口清理，及五工具/只读证据通道防回归。未接真机、未跑真实 OpenOCD、未打开真实串口/SSH、未改 `debug-d0`/`rune-recon`。
- 隔离替身：五工具与适配器测试使用 `test/fixtures/debug-fake-openocd.mjs`（真子进程 + 本机 127.0.0.1 临时端口，合成数据）；窗口/设备投影使用离线假服务；串口/SSH/输入权/复制粘贴走既有离线测试替身。

## 文件

| 文件 | 内容 |
|---|---|
| `path-audit.txt` | 入口面（菜单/快捷键/启动/设置/自动重连）、前端/壳/IPC/RPC、Host 注册、旧 D4 依赖的核查命令与输出；Rune 线只读引用 |
| `targeted-tests.txt` | 定向测试原文：清理防回归 + 五工具 + 设备壳投影（154/154）、串口发送/SSH 键盘/输入权仲裁/复制粘贴/客户端（132/132）、架构/契约/隔离守卫（194/194） |
| `full-test.txt` | 全量 `npm test` 原文与基线对照（2014 tests / 1996 pass / 8 fail，8 红与基线同名） |
| `SHA256SUMS` | 本目录除自身外全部文件的 SHA-256 |

## 复跑

```bash
# WSL 下 Orca 的 .git 写成 C:/ 路径；以下环境变量指向同一 worktree 元数据，不改 .git 文件。
export GIT_DIR=/mnt/c/Users/Administrator/Documents/projects/dsh-io-workbench/.git/worktrees/devicebar-electron
export GIT_WORK_TREE=/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/devicebar-electron
node --test --test-isolation=none test/debug-service.test.mjs test/debug-openocd-service.test.mjs test/debug-openocd-adapter.test.mjs
node --test --test-isolation=none "test/*.test.mjs"
```
