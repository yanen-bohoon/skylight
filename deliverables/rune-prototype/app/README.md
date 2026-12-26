# rune-skylight-prototype

明窗（Skylight）的 Rune 原生桌面原型。界面、日志模型、终端快照与 Host 接入位于 `src/`，构建配置由 `Cargo.toml`、`Cargo.lock` 和 `.cargo/config.toml` 定义。

## 构建与运行

- 环境：Windows、Rust MSVC 工具链（`cargo`/`rustc`）。
- 首次构建前从本地 Rune git 镜像导出固定提交并应用 DX12 堆补丁：

  ```powershell
  powershell -File ..\scripts\dx12\prepare.ps1 -Source <rune-git-mirror>
  ```

  `-Source` 指向包含固定 Rune 提交的本地 git 镜像；导出目录为 `deliverables/rune-prototype/.rune`，准备脚本或 Rune 配方变化时先移走旧 `.rune` 目录。
- 在 `deliverables/rune-prototype/app` 下执行：

  ```powershell
  cargo build
  cargo test
  ```

  `.cargo/config.toml` 在 MSVC 目标上固定 `rust-lld`。
- 无参数启动进入生产 Host 模式；`--scene <name>` 或 `SKYLIGHT_SOURCE=fixture` 使用确定性夹具，用于视觉与自动化回归；`SKYLIGHT_SOURCE=host` 保留旧隔离只读接入。可用场景名与入口逻辑见 `src/main.rs`。

## 打包与安装

- 仓库根的 `npm run package:win` 调用 `scripts/b7-build-release.ps1` 生成 Windows 发布包；需要 `cargo`、本地 Node 运行时（`-NodeRuntime`）以及可写的输出/构建目录（`-OutRoot`、`-TargetDir`，支持 `-SkipBuild`）。
- 发布包内的 `b7-package/install.ps1` 将 payload 安装到 `-Target`；非空目标需 `-Force`，旧树移至同父目录的 `*.rune-backup-*` 备份并写入 `install-manifest.json`。
- `b7-package/uninstall.ps1`（可选 `-PurgeBackup`）与 `b7-package/rollback.ps1`（可选 `-Backup`）在删除或恢复前校验目标路径、安装标识、文件类型与快捷方式元数据。
