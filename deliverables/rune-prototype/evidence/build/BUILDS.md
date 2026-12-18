# 构建记录（原始日志见同目录）

环境：Windows 11 / AMD Ryzen Threadripper 1950X / 32 GiB RAM / AMD Radeon R5 430；
rustc & cargo 1.100.1（x86_64-pc-windows-msvc）；`CARGO_TARGET_DIR=D:\rune-target`；
Rune `dev` @ `7fca48d6336c57deee185f34d11bdedbe36d8d48`（源码 `D:\rune-vendor`）。

| 构建 | 命令（cwd） | 开始 | 结束 | 耗时 | 退出 | 产物 |
|---|---|---|---|---|---|---|
| 官方 hello | `cargo build -p hello`（`D:\rune-vendor`） | 2026-12-19T00:49:32.950+08:00 | 00:55:20.262 | **347.3 s** | 0 | `debug\hello.exe` 82,958,848 B；`hello.pdb` 302,931,968 B |
| 中文冒烟 | `cargo build`（`<repo>\deliverables\rune-prototype\cjk-smoke`） | 2026-12-19T00:55:53.106+08:00 | 01:06:00.951 | **607.8 s** | 0 | `debug\rune-cjk-smoke.exe` 95,083,008 B；`rune_cjk_smoke.pdb` 643,403,776 B |

链接器差异：

- hello 在 `D:\rune-vendor` 内构建，读到仓库 `.cargo/config.toml` 的 `linker = "rust-lld"`。
- cjk-smoke 在仓内构建，祖先目录里没有那份配置，走 MSVC `link.exe`；链接峰值工作集约 13.8 GB，
  是本次耗时（10 分钟）明显高于 hello 的主因。下一批原型 crate 自带 `.cargo/config.toml` 指回 `rust-lld`。
- cjk-smoke 重新编译了整套 Rune：它的包图与 `D:\rune-vendor` 工作区不同（独立 workspace + path 依赖），
  不能复用 hello 的 target 缓存。

日志编码：

- `build-cjk.log`：全程 UTF-8（`Out-File -Encoding utf8`）。
- `build-hello.log`：原始文件是混合编码（首行 UTF-8 BOM，cargo 输出 UTF-16LE，末行 `BUILD_EXIT` 为 ANSI）。
  收入仓前已**无损转成单份 UTF-8**（末尾 `BUILD_EXIT=0 DURATION_S=347.3` 保留）；`D:\rune-target\logs\build-hello.log`
  仍是原始混合文件。

复跑命令（PowerShell）：

```powershell
$env:CARGO_TARGET_DIR = 'D:\rune-target'
Set-Location 'D:\rune-vendor'; cargo build -p hello
Set-Location '<repo>\deliverables\rune-prototype\cjk-smoke'; cargo build
```
