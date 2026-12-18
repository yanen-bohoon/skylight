# 第三批实施结果：代表性界面 + 交互/主题/DPI/系统三键

## 范围与结论

已实现并闸门对比：**设置弹窗（深/浅）、新建会话内联卡、设备抽屉、烧录中状态**；全部 Rune 原生控件。
新增能力：浅色主题、高 DPI、IME 组合/提交（headless 模型级）、文本选择复制（真实窗口）、
可拖动滚动条、2000 行虚拟滚动、Rune 标题栏三键（最小化/最大化/关闭）、release 构建与性能采样脚本骨架。

## 构建与运行

```powershell
$env:CARGO_TARGET_DIR = 'D:\rune-target'
Set-Location <repo>\deliverables\rune-prototype\app
cargo build              # 增量；本批最大一次完整构建见 01 手册
cargo build --release    # exit 0，612 s，exe 45,005,824 B
```

场景（`--scene`）：`idle`、`log-active`、`log-scrolled`、`settings`、`settings-light`、
`new-session`、`device-drawer`、`flashing`、`log-light`、`log-2000`。
启动脚本 `scripts/run-prototype.ps1`；说明 `app/README.md`。

## 截图闸门（img-diff，threshold 8 / 32；掩膜 1142,0,138,40）

> 掩膜说明：参考图来自安装版 CDP（**不含** OS 绘制的三个标题栏按钮）；原型用
> `App::titlebar`，Rune 把三键画在内容里。掩膜只排除 138×40 的尾随系统按钮区，业务区域全量比较。
> 参考 S01–S12 均已复制到 `screenshots/`，来源见 `screenshots/README.md`。

| 场景 | 参考 | 原型 | t8 | t32 |
|---|---|---|---|---|
| 空闲主窗 | S01 | `proto-idle.png` | 2.42% | 0.97% |
| 活跃日志顶部 | S04 | `proto-log-active.png` | 9.46% | 3.95% |
| 活跃日志底部 | S05 | `proto-log-scrolled.png` | 8.99% | 3.80% |
| **设置（深）** | S07 | `proto-settings.png` | **6.87%** | 2.31% |
| **设置（浅，空背景）** | S11 | `proto-settings-light.png` | **11.18%** | 2.99% |
| **新建会话（内联）** | S08 | `proto-new-session.png` | **5.38%** | 1.55% |
| **设备抽屉** | S09 | `proto-device-drawer.png` | **3.06%** | 1.46% |
| **烧录中** | S10 | `proto-flashing.png` | **11.55%** | 3.78% |
| 浅色活跃日志 | S12 | `proto-log-light.png` | 8.54% | 5.34% |

并排图 `side-*.png`、热图 `diff-*.png`、机读度量 `metrics-*.txt` 均在本目录。

### 残差归因

- 新界面结构/边界对齐；剩余差异集中在**字形栅格**（Rune 与 Chromium 的 AA/子像素覆盖）与少量
  1px 基线；浅色设置把阈值放宽到 32 后为 2.99%，说明布局/颜色一致。
- 烧录态：安装版 0.4.0 的黄色 `烧录中` 横幅只在前 ~600ms 可见（Host 后续 stats 事件把公共
  state 投影回 `open`，presence=suspended），S10 取 t=600ms 的中间态；原型在 flashing 场景常驻
  横幅/禁用发送，属于按 02 盘点实现的稳定化，需 owner 确认是否视为产品差异。
- 浅色 log 的 t32 偏高（5.34%），主要是浅色 ClearType 彩色边纹与 Rune 灰度 AA 的差异；核心字形
  颜色（#166534 系）与布局一致。

## 交互与状态

| 项 | 结果 | 证据 |
|---|---|---|
| 浅色主题 | 设置/日志两态均实现；浅色空背景设置基准 S11 | `proto-settings-light.png`、`proto-log-light.png` |
| 高 DPI | 1.5×/2× 输出 1920×1230 / 2560×1640；逻辑矩形与 1× 完全一致 | `dpi/` 与 `dpi/README.txt` |
| 安装版高 DPI | 本机 1920×1080 屏幕把窗口钳制：DPR1.5 逻辑 1280×694、DPR2 1023×640；无法取 1280×820 的 DPR>1 基准 | `dpi/installed-*`、`installed-capture-facts.json` |
| IME | headless `ime` 事件：预编辑 `ming` 与提交「明窗」均正确进入 `TextEdit`；**OS 候选窗未验证**（headless 无候选窗，环境无法自动选择候选） | `ime-preedit.png`、`ime-commit.png`、`scripts/interaction-ime-*.json` |
| 选择+复制 | 真实窗口拖选后 Ctrl+C，剪贴板得到 `00000000 xxxxxxxxxxxxxxxxxxxxxxxxx` | `copy-clipboard.txt`、`copy-window.png` |
| 可拖动滚动条 | 拖动轨道 300px，日志滚到 B00000533..552（上方 533 / 下方 447） | `scrollbar-drag.png`、`scripts/interaction-scrollbar.json` |
| 虚拟滚动 | 2000 行模型，元素树只挂载 42 行（视口+overscan） | `log-2000.png`、`log-2000.json`、`virtualization.txt` |
| 系统三键 | `App::titlebar(Titlebar::new(40))`：Rune 画三键，保留缩放边/Aero Snap/Alt+Space；最大化与关闭实测成功 | `titlebar-test.txt`、`titlebar-topbar.png` |
| 设置内切换主题 | 场景 `settings` 点击「浅色」卡片后，对话框/遮罩立即变为浅色 | `settings-after-light.png`、`scripts/interaction-theme.json` |

## 系统三键方案对比（实现默认 + 拍板点）

| 方案 | 视觉 | 行为 | 代价/风险 | 结论 |
|---|---|---|---|---|
| A. 系统原生边框 | 有原生标题栏，内容下移；与参考的 40px 自绘带不一致 | 系统行为完整 | 无法 1:1；顶栏预留区对不上 | 不采用 |
| B. 视图内完全自绘三键 | 可像素级对齐 | 需自己实现拖动/最大化/关闭、命中、Aero Snap 与窗口菜单交互；易丢原生细节 | 代码多、易与系统行为漂移 | 不采用 |
| **C. `App::titlebar`（默认）** | Rune 在标题栏带尾随画 Windows 风格三键，尺寸/位置同 Electron `titleBarOverlay`；参考的 138px 预留区吻合 | 保留原生缩放边、Aero Snap、Alt+Space/右键窗口菜单；`Cx::chrome_insets` 提供 138px 尾随 | 三键由 Rune 绘制，headless 快照会包含（闸门用掩膜公平比较） | **已实现并推荐** |

实测：窗口内容 1280×820 + 8px 边框；点最大化得到 `ISZOOMED=True`（-8,-8,1928,1048）；点关闭进程退出。
最小化未单独测；“还原”脚本用了最大化前的旧坐标，属自动化问题，非产品失败。**最终由 owner/专家确认 C。**

## 性能采样骨架（第四批统一测）

- release：`cargo build --release` exit 0，612 s，exe 45.0 MB；release 不含 Rune headless tooling。
- `scripts/perf-sample.ps1`：
  - 默认：release 窗口 + `SKYLIGHT_PERF_FEED=900`，每 500ms 采 CPU/WorkingSet/Private/线程/句柄到 CSV；
  - `-Headless`：debug + `--frames N --trace`，抓 Rune 帧 CPU（debug 数值只作链路验证）。
- 载荷口径对齐 `scripts/bench-log-render.mjs`（900 行/s、1000 字符/行、33ms 批、16ms 预算）与
  `test/log-render-budget.test.mjs`（8ms 视口预算）；原型按 30 行/33ms 追加、每行约 1000 字符、2000 行环形。
- 已跑一次冒烟：release 窗口 6s，CSV 见 `perf/samples-*.csv`；**正式数值等第四批冻结后测**。

## 未验 / 已知缺口

1. IME **候选窗**位置/样式未验证（headless 无候选窗；自动选择候选不可行）。
2. 系统三键的最小化、还原未完整实测（最大化/关闭已验）；标题栏拖拽/Aero Snap 未自动化。
3. 设备抽屉只有夹具两台设备；未接 Host 的真实设备列表。
4. 设置/新建会话/抽屉/烧录均为静态状态与少量点击交互；保存、创建、连接、删除、过滤等未接 Host。
5. 浅色主题仅覆盖主窗与设置；其余浮层浅色未逐一截图。
6. 2000 行环形上限时用索引 key，溢出后行 identity 会整体平移（与真实 0.4.0 的稳定行号存在差异），
   已记入第四批待办；当前 2000 行场景未触发溢出。
7. 标题栏三键在 headless 快照中可见，旧 p1p2 闸门未掩膜；本目录的 p3 口径已统一掩膜。
8. release 性能数值未测（骨架已就绪）。

## 文件

- 基线：`screenshots/S07–S12`、`evidence/gate-refs/`（实拍 facts）。
- 原型：`app/src/{main.rs,tokens.rs,icons.rs}`、`app/README.md`。
- 证据：本目录（proto/side/diff/metrics、ime-*、copy-*、scrollbar-drag、log-2000、dpi/、perf/、titlebar-test.txt）。
- 脚本：`capture-overlays.mjs`、`capture-flash.mjs`、`capture-dpi.mjs`、`interaction-ime-*.json`、
  `interaction-copy.json`、`interaction-scrollbar.json`、`perf-sample.ps1`、`img-diff.py`（新增 `--mask`）。
