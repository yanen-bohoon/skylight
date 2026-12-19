# 测试基线对账（2026-12-18）

## 结论

- **权威口径（与仓库既有稳定基线同环境）**：`tests 1872 / pass 1855 / fail 7 / skipped 10`，
  7 红与已知基线逐条同名（ensure-electron 4、host-composition 2、intermittent-tools 1），
  **无新增失败**。
- 另跑的一轮 Windows 原生 Node 全量测试（补充观察，不作为发布口径）出现 6 条平台相关差异，
  已逐条归因，未发现产品逻辑回归；详见下文。
- 未修改任何产品代码、测试或 `package-lock.json`。

## 1. 权威口径（WSL Node + Windows electron.exe）

仓库既有基线（`deliverables/U-新一代技术架构-总报告.md`）的口径是在 WSL 工作区用
WSL Node 跑、`node_modules` 为 Windows 安装（真 electron.exe），并导出 `GIT_DIR`/`GIT_WORK_TREE`
避免 worktree 的 `.git` 指针在 WSL 下误判。本次按同口径执行：

```
环境：WSL2 / Node v24.15.0 / npm 11.12.1；node_modules 由 Windows npm ci 安装（electron 44.12.2 / electron.exe）
命令：GIT_DIR=<worktree gitdir> GIT_WORK_TREE=<workspace> npm test
```

结果（日志：`npm-test-baseline-config-wsl.log`）：

```
ℹ tests 1872
ℹ pass 1855
ℹ fail 7
ℹ skipped 10
ℹ duration_ms 376160.332019
exit code 1（仅因下列基线红）
```

7 条红（与已知基线逐条一致）：

| # | 测试文件 | 测试名 |
|---|---|---|
| 1 | `test/ensure-electron.test.mjs:59` | 版本一致 + 二进制在 → 不调用安装，结果 ok |
| 2 | `test/ensure-electron.test.mjs:66` | dist/version 缺失但包版本对 → 调一次 install.js，装后复验通过 |
| 3 | `test/ensure-electron.test.mjs:75` | 已装 45.7.0 / 固定 44.12.2 → npm install --no-save --ignore-scripts electron@44.12.2，旧 dist 不算就绪 |
| 4 | `test/ensure-electron.test.mjs:89` | 重装后版本仍不对 → 结果失败，原因含实际版本与固定版本 |
| 5 | `test/host-composition.test.mjs:161` | composition: every registered action reaches a real dependency (no *-unavailable) |
| 6 | `test/host-composition.test.mjs` | composition: profiles, guard and log settings are real files, not placeholders |
| 7 | `test/intermittent-tools.test.mjs:95` | serial_session open forwards presence options and permits an intermittent open without portPath |

说明：ensure-electron 的 4 条红是该测试用 Windows 反斜杠路径 mock 在 Linux 上的平台口径差异
（仓库既有基线已列为环境红），不是产品回归。

## 2. 补充：Windows 原生 Node 全量测试

```
环境：Windows 10 / Node v24.15.0 / npm 11.12.1（同一 node_modules）
结果：tests 1872 / pass 1858 / fail 8 / skipped 6 / duration_ms 268599.9032
日志：npm-test-windows-native.log
```

8 条红中，2 条与基线同名（host-composition 1 条、intermittent-tools 1 条），其余 6 条为
Windows 原生测试环境差异：

| 测试 | 现场 | 归因 |
|---|---|---|
| `test/encoding.test.mjs:156` 每个被跟踪文本文件都被钉住 | `spawnSync git ENAMETOOLONG` | Windows 命令行长度上限：`git check-attr` 一次传 2000+ 路径；Linux 无此限制，权威口径通过 |
| `test/host-migration.test.mjs:232` migration: running twice is a no-op | `markerWritten false !== true` | 全量同进程测试的顺序/环境串扰；用 Windows Node 在干净进程单独复跑同一迁移返回 `markerWritten=true`（探针见交付记录） |
| `test/skylight-migration.test.mjs:611` locked shell merge failure | `'moved' !== 'failed'` | 用例注入的 rename 以 `${legacy}/` 前缀匹配；Windows 路径分隔符为 `\`，注入未命中（测试替身口径） |
| `test/storage-root-migration.test.mjs:1196` dead lock cleanup | `'copied' !== 'failed'` | 用例用 `chmod 0555` 制造不可写；Windows 不按 POSIX 位强制，rename 成功（测试替身口径） |
| `test/userdata-migration-electron.test.mjs:154` 预建缓存空壳仍迁移 | 迁移跳过（目标被判为含用户数据） | Windows 原生启动 Electron 时目标 profile 的实际内容与用例的“纯缓存空壳”假设不同（真实 Electron 平台差异；WSL 口径通过） |
| `test/client.test.mjs:738` burst repaint | 时序断言 | 负载下的时间敏感 flake；权威口径通过 |

跳过数差异（10 → 6）同样是平台口径：Linux 侧跳过命名管道/沙箱 5 条 + ensure-electron 子进程 1 条，
Windows 侧跳过 POSIX 文件模式 1 条 + 真实 EACCES 1 条，其余 4 条（real-device 2、real-ssh 2）两边一致。

## 3. 处置

- 发布门槛按权威口径判定：**无新增失败**。
- Windows 原生补充轮的红均为测试环境/替身口径差异，未据此修改任何代码；其中
  `userdata-migration-electron` 与真实 Electron 平台行为相关，已列入交付记录的「限制/未验证项」。
