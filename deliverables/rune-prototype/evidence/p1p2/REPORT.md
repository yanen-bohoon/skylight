# 第一批实施结果：主窗空闲态 + 活跃日志态

原型入口：`deliverables/rune-prototype/app/`（Rune 原生控件，无整图贴图）。
闸门参考：`screenshots/S01-main-dark-empty-0.4.0.png`、`S04-log-active-dark-0.4.0.png`、
`S05-log-scrolled-dark-0.4.0.png`（安装版 0.4.0 实拍，1280×820、DPR1、深色，来源见 `screenshots/README.md`）。

## 构建与运行

```powershell
$env:CARGO_TARGET_DIR = 'D:\rune-target'
Set-Location <repo>\deliverables\rune-prototype\app
cargo build
# 产物：D:\rune-target\debug\rune-skylight-prototype.exe
```

- 首次成功构建 **223.2 s**（复用 `D:\rune-target` 里已编译的 Rune；主要是 rust-lld 链接，exe 约 95 MB）。
  若 target 为空，按 01 手册的 Rune 全量构建时间预估（约 6–10 分钟）。
- app 自带 `.cargo/config.toml`，在仓内构建也使用 `rust-lld`（避免 MSVC `link.exe` 的 ~14 GB 峰值）。
- 场景截图：

```powershell
$exe = 'D:\rune-target\debug\rune-skylight-prototype.exe'
& $exe --snap idle.png --scene idle --size 1280x820 --scale 1
& $exe --snap log-active.png --scene log-active --size 1280x820 --scale 1
& $exe --snap log-scrolled.png --scene log-scrolled --size 1280x820 --scale 1
```

- 交互窗口：`& $exe --scene log-active`（静态）或 `& $exe`（默认活跃日志 + 每 350 ms 追加一行）。
- 窗口截图（含系统标题栏，内容区 1280×820）：`scripts/capture-live-window.ps1`。

## 截图闸门（img-diff.py，threshold 8 = 单通道差 ≤8 视为相同）

| 场景 | 参考 | 候选 | 差异像素 | 占比 t8 | 占比 t32 | 热图 |
|---|---|---|---|---|---|---|
| 空闲主窗 | S01 | `proto-idle.png` | 25,296 / 1,049,600 | **2.41%** | 0.96% | `diff-idle.png` |
| 活跃日志（顶部） | S04 | `proto-log-active.png` | 98,723 | **9.41%** | 3.93% | `diff-log-active.png` |
| 活跃日志（底部） | S05 | `proto-log-scrolled.png` | 93,898 | **8.95%** | 3.78% | `diff-log-scrolled.png` |
| 窗口实拍（顶部，裁掉原生标题栏） | S04 | `windowed-log-active-content.png` | 80,824 | **7.70%** | 2.37% | `diff-windowed-log-active.png` |

并排图：`side-idle.png`、`side-log-active.png`、`side-log-scrolled.png`、`side-windowed-log-active.png`
（左参考、右原型，中间 4px 分隔）。

### 差异归因（热图复核）

- **没有大片结构错位**：设备卡、侧栏、树、标签栏、动作行、日志区、提示条、发送栏的边界与行分隔线
  在热图里都是对齐的（行分隔线为黑，即相同）；差异集中在**文字字形边缘**与少量图标笔画。
- 参考图是 Chromium 的 DirectWrite/ClearType 文本栅格；Rune headless 走自己的字形覆盖/定位管线，
  即使字号、字重、字族（Microsoft YaHei / Consolas）和行高一致，抗锯齿边缘也不会逐像素相同。
  把阈值放宽到 32（约 12.5% 通道差）后，日志两态降到 3.8–3.9%，空闲态 0.96%，说明差异主要是
  细小的栅格差，而不是布局/颜色差。
- 窗口实拍（`--scene log-active` + 系统截图裁剪）比 headless 更接近参考（7.73%），因为两者都走
  窗口合成路径；headless 的优势是可复现（同命令两次 0 像素差，已在第 1 单元验证）。

### 上一单元截图的修正

- 旧 `S03-main-light-empty-0.4.0.png` 实际是 **DSH 面板形态（1440×900，英文）**，不是 0.4.0 壳，
  已移为 `screenshots/R08-dsh-panel-light-ref.png`。
- 旧 `S04/S05` 实际是**浅色**，已改名 `S04-log-active-light-0.4.0.png` / `S05-log-scrolled-light-0.4.0.png`；
  新的 `S04/S05` 是安装版深色实拍。
- 0.4.0 **浅色空态**仍缺实拍；第一批闸门只用深色三态。

## 交互证据

| 证据 | 说明 |
|---|---|
| `hover.png` | `--script interaction-hover.json`：指针移到项目行，行底色变亮（悬停态可见）；会话行保持选中 |
| `scrolled.png` | `--script interaction-scroll.json`：滚轮上滚 1080px，显示 `上方还有 40 行` / `下方还有 940 行 · 跳到底部`，计数随滚动更新 |
| `live-1.png` / `live-2.png` | 默认窗口（持续追加）间隔 3s：可见行从 B00000087–1006 / `上方还有 986 行` 推进到 B00000095–1014 / `上方还有 994 行`，视口始终贴底 → 追尾有效 |
| `live.run.txt` | 窗口矩形 1296×859（内容 1280×820 + 原生标题栏/边框），CloseMainWindow=True |

- 自动滚动药丸可点：关闭后 `stick_bottom` 解除；再点会滚回底部。
- 底部提示条是真实按钮：点击滚到底并恢复自动滚动。
- 发送输入框是 Rune `text_input`（真实 `TextEdit`），可输入/选择；尚未接 Host 发送。
- 搜索框同为真实 `text_input`，过滤逻辑未实现（下一批）。

## 本批未做 / 已知缺口

1. **窗口框架**：原型用系统原生标题栏；参考图的 138px 系统按钮预留区保留为空。自绘三键仍待拍板。
2. 设置 / 新建会话 / 设备抽屉 / 菜单 / 悬停卡 / 历史 / 退出等界面不在第一批。
3. 滚动条是**视觉同步**的轨道+滑块（随滚动位置更新），但不能拖动；未接 Rune 额外滚动条组件。
4. 日志只读、固定夹具；没有 Host 接入、搜索/过滤/HEX/暂停/清空的实际动作。
5. 浅色主题、高 DPI（125%/150%）、IME、文本选择复制、无障碍未在本批验收。
6. 顶部「设置」、侧栏搜索/历史/新建、设备管理、布局键等按钮只有悬停/按压视觉，无后续界面。

## 文件

- 原型：`app/{Cargo.toml,.cargo/config.toml,src/{main.rs,tokens.rs,icons.rs}}`
- 脚本：`scripts/{capture-refs.mjs,capture-live-window.ps1,interaction-hover.json,interaction-scroll.json,img-diff.py,img-side-by-side.py}`
- 证据：本目录（`proto-*.png`、`side-*.png`、`diff-*.png`、`metrics-*.txt`、`live-*`、`hover/scrolled`）
