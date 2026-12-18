# 第一单元报告（worker 联合评审交付清单）

## ① 分支 / HEAD / 基准 / range / 文件清单

| 项 | 值 |
|---|---|
| 分支 | `rune-recon` |
| 交付主体 | `2bbc83a76301d3cbe5c48940ba6ec2ec6244aa42`，48 files / +11485 |
| HEAD | 交付主体 + 本报告共 2 个提交（本报告提交的 SHA 以 `git log -1` 为准） |
| 基准（main / merge-base） | `73120cf4386108dd919562fcb21afcdbd33b5a5f` |
| git range | `main..HEAD` = 2 个提交 |
| 工作区 | 干净（`git status --short` 空） |
| 变更规模 | 49 files, +11566（含 3 份文档、夹具、证据、脚本、报告与 13 张截图） |

文件清单（按目录）：

- `deliverables/rune-prototype/01-Rune调研与构建手册.md`
- `deliverables/rune-prototype/02-明窗UI盘点与设计令牌.md`
- `deliverables/rune-prototype/03-原型实施计划.md`
- `deliverables/rune-prototype/README.md`
- `deliverables/rune-prototype/REPORT-第一单元.md`（本文件）
- `deliverables/rune-prototype/cjk-smoke/{Cargo.toml,Cargo.lock,src/main.rs}`
- `deliverables/rune-prototype/scripts/{run-rune-smoke.ps1,img-diff.py}`
- `deliverables/rune-prototype/evidence/`（hello 窗口、CJK 冒烟、构建日志与 `BUILDS.md`）
- `deliverables/rune-prototype/screenshots/`（S01–S06 0.4.0 实拍；R01–R07 参考）

## ② Windows 运行与复跑步骤

- 依赖：Windows 11；Rust 1.100.1 MSVC（含 VS C++ 工具链；仓内夹具用 `link.exe`）；PowerShell 5.1；
  Rune 源码在 `D:\rune-vendor` @ `7fca48d6…`。
- 环境变量：`CARGO_TARGET_DIR=D:\rune-target`（必须）；冒烟脚本内部设 `RUNE_GPU_LOG=1`；
  `RUNE_PERF_WARN=0` 可选（关闭首帧告警）。
- 命令（细节见 01 手册 §3）：

```powershell
$env:CARGO_TARGET_DIR='D:\rune-target'
Set-Location 'D:\rune-vendor'; cargo build -p hello
powershell -NoProfile -ExecutionPolicy Bypass -File <repo>\deliverables\rune-prototype\scripts\run-rune-smoke.ps1 `
  -Exe 'D:\rune-target\debug\hello.exe' -OutDir <repo>\deliverables\rune-prototype\evidence\hello-window -WindowTitle Hello -Prefix hello
Set-Location <repo>\deliverables\rune-prototype\cjk-smoke; cargo build
D:\rune-target\debug\rune-cjk-smoke.exe --snap <png> --scale 1
D:\rune-target\debug\rune-cjk-smoke.exe --tree <json> --scale 1
```

- 端口/服务：本单元没有监听端口，不接触现有 Host；后续 Host 接入走发现文件
  `%LOCALAPPDATA%\skylight\host-<pid>-<token8>.json` 的 `{url, token}` + `POST /rpc` + `GET /events`，
  本单元未启用。

## ③ 可运行入口与本单元截图

- `D:\rune-target\debug\hello.exe`（官方示例窗口）。
- `D:\rune-target\debug\rune-cjk-smoke.exe`（`--snap` / `--tree` / 普通窗口三种跑法）。
- 证据截图：`evidence/hello-window/hello-window.png`（436×439）、`evidence/cjk-smoke/cjk-smoke-window.png`
  （656×439）、`cjk-smoke-snap.png`（640×360）、`cjk-smoke-snap-2x.png`（1280×720）。
- 界面参考：`screenshots/S01–S06`（0.4.0 深/浅主窗、设置、活跃/滚动日志）；`R01–R07` 为面板形态参考。

## ④ 未验项与 Host 接口缺口

- **Host 隔离缺口**：管道名按 `os.homedir()` 哈希（`app/announce.mjs:156-161`），生产入口只认
  `--shell=never|auto`（`app/main.mjs:834-849`），没有 `--instance`；`SKYLIGHT_HOME` 只改存储与发现文件目录。
  因此本单元没有启动隔离 Host，也没有接真实串口/SSH。
- 未验：0.4.0 壳形态的浮层实拍（新建/过滤/归档/历史/查看器/退出/设备抽屉）；IME 候选窗在无边框窗口下的定位；
  125%/150% 缩放与多显示器；Narrator/UI Automation；终端 VT；release 构建与 `rune bundle`；真实设备/烧录。
- 已知视觉参考缺口：R 系列是 12-14 面板形态，不是 0.4.0 壳形态；S 系列缺上述浮层。

## ⑤ Rune SHA / GPU / 构建 / target / 文档 / 卡点与建议

| 项 | 值 |
|---|---|
| Rune SHA | `7fca48d6336c57deee185f34d11bdedbe36d8d48`（`dev`） |
| GPU 后端 | wgpu **Dx12** / DiscreteGpu：AMD Radeon R5 430（窗口与 headless 均有日志） |
| 构建耗时 | hello **347.3 s**；cjk-smoke **607.8 s**（整套重编译 + MSVC link） |
| target | `D:\rune-target`（约 21 GB）；vendor `D:\rune-vendor`（410 MB） |
| 文档 | `deliverables/rune-prototype/{01-Rune调研与构建手册.md,02-明窗UI盘点与设计令牌.md,03-原型实施计划.md}` |

卡点与建议：

1. C 盘写满已解决（D 盘 target/vendor）；仓内构建记得给原型 crate 配 `rust-lld`，避免 `link.exe` 的 13.8 GB 峰值。
2. Rune 没有 VT 终端；先做 `TerminalScreen` 快照只读回放（一行字目标），SSH 不阻塞第一批。
3. 第一批严格两态（S01 空闲主窗、S04/S05 活跃日志）；截图差异工具与 headless 确定性已验证（同命令 0 像素差）。
4. 三个待 owner 拍板项：自绘 vs 原生标题栏、`DSH PANE` 品牌字标保留、系统字体回退 vs 打包字体。
