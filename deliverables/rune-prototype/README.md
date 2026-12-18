# rune-prototype（第一单元交付索引）

明窗（Skylight 0.4.0）× Rune 的一比一复刻原型验证。**只做调研、冒烟与盘点**，不改明窗生产代码。

## 先读什么

1. [`01-Rune调研与构建手册.md`](01-Rune调研与构建手册.md) —— Rune 固定 SHA、构建命令/耗时、GPU 证据、文档精读。
2. [`02-明窗UI盘点与设计令牌.md`](02-明窗UI盘点与设计令牌.md) —— 全部界面→控件→状态→难度、设计令牌、中文/IME。
3. [`03-原型实施计划.md`](03-原型实施计划.md) —— 阶段拆分、第一批（主窗空闲 + 活跃日志）验收、风险清单。

## 复跑（Windows，所有产物在 D 盘）

```powershell
$env:CARGO_TARGET_DIR = 'D:\rune-target'
Set-Location 'D:\rune-vendor'; cargo build -p hello          # 首次约 6 分钟
D:\rune-target\debug\hello.exe                                # 官方示例窗口
Set-Location 'C:\Users\Administrator\orca\workspaces\dsh-io-workbench\rune-recon\deliverables\rune-prototype\cjk-smoke'
cargo build                                                   # 中文冒烟夹具
D:\rune-target\debug\rune-cjk-smoke.exe --snap cjk.png --scale 1
```

- Rune：`dev` @ `7fca48d6336c57deee185f34d11bdedbe36d8d48`；源码在 `D:\rune-vendor`（工作区外，别提交）。
- C 盘只剩约 4.5 GB：**不要**用默认 target 目录。
- 窗口证据采集：`scripts/run-rune-smoke.ps1 -Exe <exe> -OutDir <dir> -WindowTitle <title> -Prefix <name>`。
- 截图差异：`python3 scripts/img-diff.py 参考.png 候选.png --out diff.png --threshold 8 --max-ratio 0.02`。

## 证据

| 路径 | 内容 |
|---|---|
| `evidence/hello-window/` | 官方 `hello` 窗口运行：`hello-window.png`、GPU（Dx12）日志、`hello.run.txt` |
| `evidence/hello-window-prior-c-target/` | 上一轮（C 盘 target）同类证据，换 target 前后一致 |
| `evidence/cjk-smoke/` | 中文冒烟：headless PNG、窗口截图、GPU 日志、`--tree` 摘要 |
| `evidence/build/` | 两次构建的原始日志与耗时摘要 |
| `screenshots/` | 0.4.0 实拍 S01–S06；R01–R07 为面板形态参考（非 0.4.0 壳） |

## 边界

不合并主线、不替换安装、不接真实设备/私钥/生产数据、不重启/升级现有 Host。
第一批只做两个画面：S01 空闲主窗、S04/S05 活跃日志。
