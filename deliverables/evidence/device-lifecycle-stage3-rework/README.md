# 第三阶段返工第 1 轮证据

- 复审基线：`fdf774a`（专家复审报告与原始复现脚本位于
  `C:\Users\Administrator\AppData\Local\Temp\dsh-stage3-review-fdf774a\`，本轮**未修改**原目录）。
- 复现脚本副本：把专家 `repro/` 下 `harness.mjs` 与 `b1..b4` 复制到临时隔离目录
  （WSL `/tmp/s3-r1-repro`、Windows `D:\s3-r1-repro`），只修改副本中的断言为**修复后正确语义**；
  用 Windows 系统 `node.exe`（v24.15.0）对仓库 `device-lifecycle-stage3` 分支运行，日志保存在本目录：
  - `b1-wake-boot-rework-windows-node.txt`
  - `b2-raw-offset-rework-windows-node.txt`
  - `b3-truncated-boot-gap-rework-windows-node.txt`
  - `b4-open-boot-rework-windows-node.txt`
- 验证完成后已删除临时副本（`/tmp/s3-r1-repro`、`D:\s3-r1-repro`），只保留本目录日志与仓库内正式回归测试。
- 正式回归测试：`test/device-lifecycle-stage3-rework.test.mjs`（R1–R10）与既有阶段三验收
  `test/device-lifecycle-stage3.test.mjs`（S3-01..S3-07）。
- 其他复跑摘要见 `verification-summary.txt`、`npm-test-summary.txt`、`stage3.txt`、`stage3-rework.txt`、
  `stage2.txt`、`stage2-rework.txt`、`contracts.txt`、`guards.txt`。
