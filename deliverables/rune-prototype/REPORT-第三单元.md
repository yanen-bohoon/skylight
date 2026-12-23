# 第三单元报告（代表性界面 + 交互/主题/DPI/系统三键）

## ① 分支 / HEAD / 基准 / range / 文件清单

| 项 | 值 |
|---|---|
| 分支 | `rune-recon` |
| 交付提交 | `607dba0`（`feat(rune-prototype): 第三批代表性界面与主题/DPI/IME/标题栏能力`）；本报告为其后的 1 个提交 |
| 基准（main / merge-base） | `73120cf4386108dd919562fcb21afcdbd33b5a5f` |
| git range | `main..HEAD`；本单元新增 1 个交付提交 + 本报告 |
| 工作区 | 干净（`git status --short` 空） |
| 变更规模 | 93 files，+27,641 −60（原型源码、S07–S12 实拍、p3 证据、脚本、文档） |

文件清单：

- 源码：`app/src/{main.rs,tokens.rs,icons.rs}`、`app/README.md`（Cargo.toml/.cargo 沿用）
- 参考实拍：`screenshots/S07-settings-dark-0.4.0.png`、`S08-new-session-dark-0.4.0.png`、
  `S09-device-drawer-dark-0.4.0.png`、`S10-flashing-dark-0.4.0.png`、`S11-settings-light-0.4.0.png`、
  `S12-log-active-light-0.4.0.png`；来源见 `screenshots/README.md`
- 证据：`evidence/p3/`（proto/side/diff/metrics、IME、复制、滚动条、2000 行、DPI、标题栏、perf、REPORT.md、SHA256SUMS）
- 脚本：`capture-overlays.mjs`、`capture-flash.mjs`、`capture-dpi.mjs`、`interaction-{theme,ime-preedit,ime-commit,copy,scrollbar}.json`、`perf-sample.ps1`、`img-diff.py`（新增 `--mask`）
- 文档：`02-明窗UI盘点与设计令牌.md`、`03-原型实施计划.md`、`README.md`、`app/README.md`、`screenshots/README.md`

## ② Windows 运行与复跑步骤

依赖同前：Windows 11、Rust 1.100.1 MSVC、PowerShell 5.1、Rune `D:\rune-vendor` @ `7fca48d6…`；
`CARGO_TARGET_DIR=D:\rune-target`；不需要 npm/网络/端口/Host。

```powershell
$env:CARGO_TARGET_DIR = 'D:\rune-target'
Set-Location <repo>\deliverables\rune-prototype\app
cargo build                    # debug；本批最后一次构建 exit 0
cargo build --release          # exit 0；612 s；exe 45,005,824 B

# 场景（窗口）
& D:\rune-target\debug\rune-skylight-prototype.exe --scene settings
& D:\rune-target\debug\rune-skylight-prototype.exe --scene settings-light
& D:\rune-target\debug\rune-skylight-prototype.exe --scene new-session
& D:\rune-target\debug\rune-skylight-prototype.exe --scene device-drawer
& D:\rune-target\debug\rune-skylight-prototype.exe --scene flashing
& D:\rune-target\debug\rune-skylight-prototype.exe --scene log-light
& D:\rune-target\debug\rune-skylight-prototype.exe --scene log-2000

# 闸门（headless，1280×820、DPR1）
& $exe --snap out.png --scene settings --size 1280x820 --scale 1
# 差异（含系统三键掩膜）
python3 scripts/img-diff.py screenshots/S07-settings-dark-0.4.0.png out.png `
  --out diff.png --threshold 8 --mask 1142,0,138,40
```

环境变量/开关：`SKYLIGHT_PERF_FEED=900` 开启 900 行/s 追加载荷；`--window-script` 跑真实窗口输入脚本；
`--script` 跑 headless 输入（含 `ime` 事件）。无端口/网络依赖。
实拍脚本：`capture-overlays.mjs`（设置/新会话/抽屉/浅色）、`capture-flash.mjs`（烧录中间态）、
`capture-dpi.mjs`（安装版 DPR 钳制）；交互脚本与 perf 骨架见上。

## ③ 新界面截图与差异结果

| 界面 | 参考 | 原型 | t8（阈值 8） | t32 | 热图 |
|---|---|---|---|---|---|
| 设置（深） | S07 | `evidence/p3/proto-settings.png` | 6.87% | 2.31% | `diff-settings.png` |
| 设置（浅，空背景） | S11 | `proto-settings-light.png` | 11.18% | 2.99% | `diff-settings-light.png` |
| 新建会话（内联卡） | S08 | `proto-new-session.png` | 5.38% | 1.55% | `diff-new-session.png` |
| 设备抽屉 | S09 | `proto-device-drawer.png` | 3.06% | 1.46% | `diff-device-drawer.png` |
| 烧录中 | S10 | `proto-flashing.png` | 11.55% | 3.78% | `diff-flashing.png` |
| 浅色活跃日志 | S12 | `proto-log-light.png` | 8.54% | 5.34% | `diff-log-light.png` |
| 旧两态复核 | S01/S04/S05 | `proto-{idle,log-active,log-scrolled}.png` | 2.42 / 9.46 / 8.99% | 0.97 / 3.95 / 3.80% | `diff-*.png` |

- 并排图：`side-*.png`；机读统计：`metrics-*.txt`；证据清单：`SHA256SUMS.txt`。
- **掩膜**：参考图来自安装版 CDP，不含 OS 绘制的三键；原型用 Rune `App::titlebar` 在内容里画三键。
  因此所有闸门统一 `--mask 1142,0,138,40`，只排除 138×40 系统按钮区域，业务区域全量比较。
- 残差：结构/边界/行线对齐；差异集中在字形栅格（Rune vs Chromium 的 AA/彩色边纹）。设置浅、
  烧录中、浅色日志的 t32 均 ≤5.4%，说明布局/颜色一致。浅色设置 t8 偏高主要来自浅色字形边纹。
- 烧录态参考是安装版 0.4.0 的**瞬时**黄条（Host 后续 stats 把公共 state 投影回 open，黄条 ~600ms 消失）；
  原型在 flashing 场景常驻，按 02 盘点实现，需 owner 确认是否视为有意差异。

## ④ 交互验证结论与未验项

| 项 | 结论 | 证据 |
|---|---|---|
| 浅色主题 | 设置/日志均实现；设置内点「浅色」卡片立即切换 | `proto-settings-light.png`、`settings-after-light.png`、`interaction-theme.json` |
| 高 DPI | 原型 1.5×/2× 输出 1920×1230/2560×1640，逻辑矩形与 1× 完全一致 | `dpi/` |
| 安装版高 DPI | 本机 1920×1080 屏幕把窗口钳制：DPR1.5 逻辑 1280×694，DPR2 1023×640；取不到 DPR>1 的 1280×820 基准 | `dpi/installed-*`、`installed-capture-facts.json` |
| IME | headless `ime` 事件：预编辑 `ming`、提交「明窗」均正确进入 `TextEdit`；**OS 候选窗未验证** | `ime-preedit.png`、`ime-commit.png` |
| 选择+复制 | 真实窗口拖选 + Ctrl+C，剪贴板 `00000000 xxxxxxxxxxxxxxxxxxxxxxxxx` | `copy-clipboard.txt`、`copy-window.png` |
| 可拖动滚动条 | 拖动 300px → 日志 B00000533..552（上方 533 / 下方 447） | `scrollbar-drag.png` |
| 虚拟滚动 | 2000 行模型，元素树只挂载 42 行（视口+overscan） | `log-2000.json`、`virtualization.txt` |
| 系统三键 | Rune `App::titlebar(Titlebar::new(40))`；最大化 `ISZOOMED=True`、关闭进程退出 | `titlebar-test.txt`、`titlebar-topbar.png` |
| 性能骨架 | release 612s/45MB；窗口采样 CSV 已产出；debug headless 帧 CPU 链路已通 | `perf/` |

未验/缺口：

- IME **候选窗**位置/样式（headless 无候选窗；自动选择候选不可行）。
- 三键最小化/还原未完整自动化（最大化/关闭已验）；标题栏拖拽/Aero Snap 未自动化。
- 设置保存、新建创建、设备连接/删除、搜索/过滤/HEX/暂停未接 Host；设备抽屉仍是夹具两台。
- 浅色仅设置/日志两态；其余浮层浅色未逐屏；旧 p1p2 闸门未加掩膜（p3 已统一）。
- 2000 行环形溢出后索引 key 会整体平移（与真实稳定行号有差异），第四批修。
- Host 接入仍需隔离实例开关；先只读 discovery/rpc/events，SSH/真实设备不在本批。

## ⑤ Rune SHA / GPU / 构建 / target / 文档 / 拍板点

| 项 | 值 |
|---|---|
| Rune SHA | `7fca48d6336c57deee185f34d11bdedbe36d8d48`（`dev`，`D:\rune-vendor`） |
| GPU | wgpu **Dx12** / DiscreteGpu：AMD Radeon R5 430（headless 日志确认） |
| 构建 | debug 增量；release **612 s**、exe 45,005,824 B（rust-lld） |
| target | `D:\rune-target`（release 约 635 MB；总 target 21+ GB）；C 盘未写大产物 |
| 文档 | `01/02/03`、`app/README.md`、`evidence/p3/REPORT.md`、`screenshots/README.md` |

拍板点与建议：

1. **系统三键（建议采纳 C）**：`App::titlebar` 画 Windows 风格三键 + 原生缩放/Aero Snap/Alt+Space，
   与参考的 138px 尾部预留一致；比原生边框（内容下移）和视图内全自绘（重复实现窗口行为）更优。
   已实测最大化/关闭；请 owner/专家确认默认。
2. **烧录黄条瞬时性**：安装版 0.4.0 在 fixture 直接挂起路径下只显示 ~600ms；原型按盘点常驻。
   若认为应 1:1 复刻瞬时行为，需要 Host 侧 state 事件保持一致或第四批专项。
3. **闸门掩膜**：系统三键画在内容里，与 CDP 参考不可比；统一 138×40 掩膜并记录，建议作为后续固定口径。
4. **IME 候选窗**：需真机交互式 IME 自动化或人工验收；Rune 的 IMM32 桥在 vendor 源码/测试中存在。
5. **release 性能**：本批只交付骨架；第四批原型冻结后统一测（release 不含 Rune tooling，窗口采样或加 tooling feature）。
6. **浅色设置**：建议以空背景 S11 为基准（已在 screenshots/ 采用）；活跃日志背景的浅色设置版本不纳入闸门。
