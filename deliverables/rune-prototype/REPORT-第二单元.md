# 第二单元报告（第一批两态：主窗空闲 + 活跃日志）

## ① 分支 / HEAD / 基准 / range / 文件清单

| 项 | 值 |
|---|---|
| 分支 | `rune-recon` |
| 交付提交 | `d31cdb871d8494eff8b25831482d0a36c3864459`（本报告为其后的 1 个提交，最终 HEAD 以 `git log -1` 为准） |
| 基准（main / merge-base） | `73120cf4386108dd919562fcb21afcdbd33b5a5f` |
| git range | `main..HEAD`；本单元新增交付提交 1 个（`d31cdb8`），另有前两单元的 2 个提交 |
| 工作区 | 干净（`git status --short` 空） |
| 变更规模 | 53 files, +23,499 / −32（含原型源码、Cargo.lock、三态证据、截图、脚本、文档） |

文件清单：

- 原型：`deliverables/rune-prototype/app/{Cargo.toml,Cargo.lock,.cargo/config.toml,README.md,src/{main.rs,tokens.rs,icons.rs}}`
- 参考截图（安装版实拍，重拍）：`screenshots/{S01-main-dark-empty-0.4.0.png,S04-log-active-dark-0.4.0.png,S05-log-scrolled-dark-0.4.0.png}`
- 截图来源与修正：`screenshots/README.md`；旧 S04/S05 保留为 `-light`；旧 S03 移为 `R08-dsh-panel-light-ref.png`
- 证据：`evidence/p1p2/{REPORT.md,proto-*.png,side-*.png,diff-*.png,metrics-*.txt,live-*.png,tree-*.json,SHA256SUMS.txt}`、`evidence/gate-refs/{capture-facts.json,SHA256SUMS.txt}`
- 脚本：`scripts/{run-prototype.ps1,capture-refs.mjs,capture-live-window.ps1,interaction-hover.json,interaction-scroll.json,img-diff.py,img-side-by-side.py}`
- 文档：`README.md`、`03-原型实施计划.md`、`02-明窗UI盘点与设计令牌.md`（截图标注修正）、`app/README.md`

## ② Windows 运行与复跑步骤

依赖：Windows 11、Rust 1.100.1 MSVC、PowerShell 5.1；Rune `D:\rune-vendor` @ `7fca48d6…`；
`CARGO_TARGET_DIR=D:\rune-target`；本原型**不需要** npm/网络/端口/服务/Host。

```powershell
$env:CARGO_TARGET_DIR = 'D:\rune-target'
Set-Location <repo>\deliverables\rune-prototype\app
cargo build                                  # 首次成功 223.2 s（复用已编译 Rune）

# 启动（三种场景；不带 --scene 为活跃日志 + 每 350 ms 追加）
powershell -NoProfile -ExecutionPolicy Bypass -File ..\scripts\run-prototype.ps1 -Scene idle
powershell -NoProfile -ExecutionPolicy Bypass -File ..\scripts\run-prototype.ps1 -Scene log-active
powershell -NoProfile -ExecutionPolicy Bypass -File ..\scripts\run-prototype.ps1 -Scene log-scrolled

# headless 闸门截图
$exe = 'D:\rune-target\debug\rune-skylight-prototype.exe'
& $exe --snap idle.png --scene idle --size 1280x820 --scale 1
& $exe --snap log-active.png --scene log-active --size 1280x820 --scale 1
& $exe --snap log-scrolled.png --scene log-scrolled --size 1280x820 --scale 1
```

环境变量：`CARGO_TARGET_DIR` 必须；`RUNE_GPU_LOG=1` 可选（GPU 日志）；无端口/网络依赖。
仓内 `.cargo/config.toml` 指定 `rust-lld`，避免 MSVC `link.exe` 的 ~14 GB 峰值。
交互脚本：`interaction-hover.json`（项目行悬停）、`interaction-scroll.json`（滚轮上滚 1080px）；
窗口实拍：`capture-live-window.ps1`（可抓持续追加的两帧）。

## ③ 可运行原型入口与本单元截图

- 入口：`D:\rune-target\debug\rune-skylight-prototype.exe`；启动脚本 `scripts/run-prototype.ps1`；
  构建/运行/场景/交互说明在 `app/README.md`。
- 参考实拍（安装版 0.4.0，隔离 profile + fixture Host；1280×820、DPR1、深色）：
  `screenshots/S01-main-dark-empty-0.4.0.png`、`S04-log-active-dark-0.4.0.png`、
  `S05-log-scrolled-dark-0.4.0.png`。
- 原型截图：`evidence/p1p2/proto-{idle,log-active,log-scrolled}.png`；
  并排图 `side-*.png`；差异热图 `diff-*.png`；度量 `metrics-*.txt`。
- 差异（threshold 8，单通道差 ≤8 视为相同）：
  - 空闲 S01：25,296 / 1,049,600 = **2.41%**（t32 0.96%）
  - 活跃日志 S04：98,723 = **9.41%**（t32 3.93%）
  - 滚到底 S05：93,898 = **8.95%**（t32 3.78%）
  - 窗口实拍 S04（裁掉原生标题栏）：80,824 = **7.70%**（t32 2.37%）
- 交互证据：`hover.png`（项目行 hover）、`scrolled.png`（`上方还有 40 行` / `下方还有 940 行 · 跳到底部`）、
  `live-1.png`/`live-2.png`（1,007→1,015 行，视口始终贴底）。
- 差异归因：热图显示设备卡/侧栏/树/标签/动作行/日志行线/提示条/发送栏全部对齐；剩余差异集中在
  **文字字形栅格**（Rune 与 Chromium 的抗锯齿/子像素覆盖）及少量图标笔画，不是布局或颜色错位。

## ④ 未验项与 Host 接口缺口

- 本批**未接 Host**：没有 `/rpc`、`/events`、日志 WS、真实串口/SSH；活跃日志是确定性夹具
  （`BENCH-SIMULATED`），界面与真实设备严格区分。
- Host 接口缺口：生产入口只有 `--shell=never|auto`（`app/main.mjs:834-849`），没有 `--instance`；
  管道名按 `os.homedir()` 哈希（`app/announce.mjs:156-161`），单机并行隔离需要测试/新开关；
  `SKYLIGHT_HOME` 只能隔离存储/发现文件目录。原型接 Host 的路径是 discovery `{url, token}` +
  `POST /rpc` + `GET /events` + 私有日志 WS；下一批先只读。
- 未验：设置/新建会话/设备抽屉/右键菜单/悬停卡/历史/退出等界面；浅色主题；125%/150% 缩放；
  IME 候选窗；跨行选择复制；滚动条拖动；自绘系统三键 vs 原生标题栏；无障碍（UIA/Narrator）；
  release 打包；真实设备/烧录。
- 视觉残差：日志两态 t8 约 9%，主因是字体栅格；已用 t32 度量（3.8–3.9%）与热图说明结构一致性，
  是否接受该口径需 owner 拍板。

## ⑤ Rune SHA / GPU / 构建 / target / 文档 / 卡点与建议

| 项 | 值 |
|---|---|
| Rune SHA | `7fca48d6336c57deee185f34d11bdedbe36d8d48`（`dev`，源码 `D:\rune-vendor`） |
| GPU 后端 | wgpu **Dx12** / DiscreteGpu：AMD Radeon R5 430（本单元 headless 构建日志同样确认） |
| 构建耗时 | hello 347.3 s；cjk-smoke 607.8 s；原型首次成功 **223.2 s**（复用 target 中 Rune） |
| target | `D:\rune-target`（约 21+ GB）；vendor `D:\rune-vendor`（410 MB）；C 盘未再写入大产物 |
| 文档 | `01-Rune调研与构建手册.md`、`02-明窗UI盘点与设计令牌.md`、`03-原型实施计划.md`、`app/README.md`、`evidence/p1p2/REPORT.md` |

卡点与建议：

1. 字体栅格无法与 Chromium 逐像素一致；建议把闸门定义为「结构/行线/颜色精确 + 字形阈值分档」，
   或接受 t32 口径，而不是追求整体像素 0 差。
2. 参考截图标注已修正：旧 S03 是 DSH 面板形态（已移 R08），旧 S04/S05 是浅色（已改名 `-light`）；
   0.4.0 浅色空态仍缺实拍，下一步补。
3. 窗口框架待拍板：当前是系统原生标题栏（内容区 1:1）；自绘三键才能与参考的 138px 预留区完全一致。
4. 下一批建议做设置浮层、新建会话（0.4.0 内联侧栏）、设备抽屉与树交互；Host 接入在拿到隔离实例
   开关后先做只读事件/日志。
5. 滚动条目前是视觉同步的轨道+滑块（不可拖动）；若后续要求完全交互，引入 Rune 滚动条组件或补拖动。
