# rune-prototype（明窗 × Rune 复刻原型）

明窗（Skylight 0.4.0）× Rune 的一比一复刻原型。不改明窗生产代码、不接真实设备。
第一单元完成调研/构建冒烟/UI 盘点；第二单元实现第一批两态（主窗空闲 + 活跃日志）；
第三单元实现设置/新建会话/设备抽屉/烧录中、浅色主题、系统三键、高 DPI、IME/复制/滚动条；
**第四单元修复 2000 行溢出、接入 Host 只读隔离、完成 release 性能采样**；
**第五单元收口隔离护栏/只读守卫/解析收紧并产出最终交付清单（`FINAL-DELIVERY.md`）**。

## 先读什么

1. [`01-Rune调研与构建手册.md`](01-Rune调研与构建手册.md) —— Rune 固定 SHA、构建命令/耗时、GPU 证据、文档精读。
2. [`02-明窗UI盘点与设计令牌.md`](02-明窗UI盘点与设计令牌.md) —— 全部界面→控件→状态→难度、设计令牌、中文/IME。
3. [`03-原型实施计划.md`](03-原型实施计划.md) —— 阶段拆分、第一批验收、风险清单与第二批实施结果。
4. [`app/README.md`](app/README.md) —— 原型的构建、运行、场景、交互与设计映射。

## 复跑（Windows，所有产物在 D 盘）

```powershell
$env:CARGO_TARGET_DIR = 'D:\rune-target'
# 原型（主窗两态）
Set-Location '<repo>\deliverables\rune-prototype\app'
cargo build                                                   # 约 223 s（复用已编译 Rune）
D:\rune-target\debug\rune-skylight-prototype.exe --scene log-active
D:\rune-target\debug\rune-skylight-prototype.exe --scene settings
D:\rune-target\debug\rune-skylight-prototype.exe --scene new-session
D:\rune-target\debug\rune-skylight-prototype.exe --scene device-drawer
D:\rune-target\debug\rune-skylight-prototype.exe --scene flashing
D:\rune-target\debug\rune-skylight-prototype.exe --scene log-light
D:\rune-target\debug\rune-skylight-prototype.exe --scene log-overflow
D:\rune-target\debug\rune-skylight-prototype.exe --snap log-active.png --scene log-active --size 1280x820 --scale 1

# 第一单元冒烟（按需）
Set-Location 'D:\rune-vendor'; cargo build -p hello
D:\rune-target\debug\hello.exe
Set-Location '<repo>\deliverables\rune-prototype\cjk-smoke'; cargo build
D:\rune-target\debug\rune-cjk-smoke.exe --snap cjk.png --scale 1
```

- Rune：`dev` @ `7fca48d6336c57deee185f34d11bdedbe36d8d48`；源码在 `D:\rune-vendor`（工作区外，别提交）。
- C 盘只剩约 4.5 GB：**不要**用默认 target 目录。
- 窗口证据采集：`scripts/run-rune-smoke.ps1 -Exe <exe> -OutDir <dir> -WindowTitle <title> -Prefix <name>`。
- 截图差异：`python3 scripts/img-diff.py 参考.png 候选.png --out diff.png --threshold 8 --max-ratio 0.02`
  （系统三键闸门加 `--mask 1142,0,138,40`）。
- Host 只读隔离：`scripts/host-isolated.ps1 start|status|stop -Clean`，原型用 `SKYLIGHT_SOURCE=host` + `SKYLIGHT_HOME` + `SKYLIGHT_INSTANCE`（与 `--instance` 一致，校验隔离标记与回环）；
  性能：`scripts/perf-p4.ps1 -Mode idle|stream|scroll|startup`。

## 证据

| 路径 | 内容 |
|---|---|
| `evidence/hello-window/` | 官方 `hello` 窗口运行：`hello-window.png`、GPU（Dx12）日志、`hello.run.txt` |
| `evidence/hello-window-prior-c-target/` | 上一轮（C 盘 target）同类证据，换 target 前后一致 |
| `evidence/cjk-smoke/` | 中文冒烟：headless PNG、窗口截图、GPU 日志、`--tree` 摘要 |
| `evidence/build/` | Rune hello / cjk-smoke 构建的原始日志与耗时摘要 |
| `evidence/p1p2/` | 第一批两态的 headless 截图、并排图、差异热图、差异度量、窗口实拍与交互证据；说明见 `REPORT.md` |
| `evidence/p3/` | 设置/新建会话/设备抽屉/烧录中与浅色日志的闸门图/热图/度量；IME、复制、滚动条、2000 行、DPI、标题栏与 release/perf 骨架证据；说明见 `REPORT.md` |
| `evidence/p4/` | 溢出稳定性复现/回归、Host 只读隔离接入（产品空 Host + fixture 流）与 release 性能原始数据；说明见 `REPORT.md` 与 `perf/README.md` |
| `evidence/p5/` | 第五批收口证据：隔离护栏测试、隔离外目录前后快照、脚本所有权拒绝、只读守卫绿/变异红、全量测试；说明见 `REPORT.md` |
| `evidence/r2/` | R2 整改：S2 视觉重对照/分类度量、S3 交互回放、最小终端回放；说明见 `REPORT.md` |
| `evidence/r3/` | R3 整改：S1 声明更正、性能工具修正、冻结后同负载交替复测（Electron 0.4.0 安装版 vs Rune release，4 对 8 轮原始 CSV/摘要/方法/缺口）；说明见 `REPORT.md`、`METHOD.md` |
| `screenshots/` | S01/S04/S05 安装版 0.4.0 实拍（深色闸门）；S02/S06 及 `-light` 为对照；R01–R08 为面板形态参考（非 0.4.0 壳） |

## 最终交付

- [`FINAL-DELIVERY.md`](FINAL-DELIVERY.md) —— 按联合评审五项组织的最终交付清单（路径/版本、复跑步骤、入口与截图/性能索引、未验项、边界与证据索引）。
- [`REPORT-第五单元.md`](REPORT-第五单元.md) —— 第五批逐项收口与验证记录；第四批评审意见见 `REVIEW-第四单元.md`。

## 边界

不合并主线、不替换安装、不接真实设备/私钥/生产数据、不重启/升级现有 Host。
第一批两态（S01 空闲主窗、S04/S05 活跃日志）已由 `app/` 实现；其余界面在后续批次。
