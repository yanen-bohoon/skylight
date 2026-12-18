# rune-skylight-prototype

明窗（Skylight 0.4.0）主窗的第一批 Rune 复刻原型：**主窗空闲态 + 活跃日志态**。
所有可见元素都是 Rune 原生控件 / `Shape` 矢量图标，没有整图贴图。

## 依赖

- Windows 11、Rust 1.100.1 MSVC（cargo/rustc 在 Windows 侧）
- Rune `dev` @ `7fca48d6336c57deee185f34d11bdedbe36d8d48`，源码在 `D:\rune-vendor`
- 构建产物必须落 D 盘：`CARGO_TARGET_DIR=D:\rune-target`（C 盘只剩 ~4.5 GB）
- 不需要 `npm install`、不需要网络（依赖已在本机 target 缓存）

## 构建

```powershell
$env:CARGO_TARGET_DIR = 'D:\rune-target'
Set-Location <repo>\deliverables\rune-prototype\app
cargo build
# 产物：D:\rune-target\debug\rune-skylight-prototype.exe
```

- 仓内 `.cargo/config.toml` 指定 `rust-lld`；否则会退回 MSVC `link.exe`（峰值 ~14 GB、链接数分钟）。
- 首次成功构建约 223 s（复用 target 中已有的 Rune 依赖）；空 target 约 6–10 分钟。

## 运行

```powershell
$exe = 'D:\rune-target\debug\rune-skylight-prototype.exe'

# 静态两态（窗口）
& $exe --scene idle
& $exe --scene log-active
& $exe --scene log-scrolled

# 交互态：默认打开活跃日志，每 350 ms 追加一行，自动贴底
& $exe
```

无头截图（验收口径：1280×820、DPR1、深色）：

```powershell
& $exe --snap idle.png        --scene idle        --size 1280x820 --scale 1
& $exe --snap log-active.png  --scene log-active  --size 1280x820 --scale 1
& $exe --snap log-scrolled.png --scene log-scrolled --size 1280x820 --scale 1
```

对比：

```bash
python3 ../scripts/img-side-by-side.py ../screenshots/S04-log-active-dark-0.4.0.png log-active.png side.png
python3 ../scripts/img-diff.py ../screenshots/S04-log-active-dark-0.4.0.png log-active.png --out diff.png --threshold 8
```

## 场景

| scene | 内容 |
|---|---|
| `idle` | 空树、无会话、设备状态卡「未发现设备」、空终端图标（对齐 S01） |
| `log-active` | 项目/会话树选中、标签栏、pane 动作行、1000 行日志顶部态、`下方还有 979 行 · 跳到底部`、发送栏（对齐 S04） |
| `log-scrolled` | 滚到底、`上方还有 979 行`、最后 20 行（对齐 S05） |

默认（无 `--scene`）是活跃日志 + 持续追加；日志计数随追加增长，自动滚动保持贴底。

## 交互

- 侧栏开关（顶栏左侧）收起/展开 302px 侧栏。
- 项目行/会话行 hover 可见；点击会话行选中并保留会话页。
- 日志区滚轮滚动；自动滚动药丸可开关；底部提示条点击回到底部并恢复自动滚动。
- 发送框 / 搜索框是真实 Rune `text_input`（`TextEdit`），可输入、选择、Ctrl+A/C。
- 设置、搜索/历史/新建、设备管理、布局键目前只有视觉与 hover，没有后续界面（下一批）。

## 设计映射

- 令牌：`src/tokens.rs`（颜色/字号/行高，来自 02 号文档；深色一套）
- 图标：`src/icons.rs`（`client-src/ui/glyphs.js` 的 24×24 描边路径）
- 布局：顶栏 40 / 侧栏 302 / 内容卡 93 / 标签栏 41 / 动作行 35 / 日志行 27 / 提示条 20 / 发送栏 37
- 字体：`Microsoft YaHei UI/Microsoft YaHei/Segoe UI` + `Cascadia Mono/Consolas/Courier New`
- 文本平滑：`App::font_smoothing(ClearType)`（headless 下与默认一致；窗口路径生效）

## 与参考的已知差异

- 窗口用系统原生标题栏；参考图是客户端区域，右侧 138px 系统按钮预留区为空（自绘三键待 owner 拍板）。
- 文字栅格与 Chromium 不是逐像素一致（见 `../evidence/p1p2/REPORT.md` 的阈值 8/32 对比）。
- 滚动条是视觉同步的轨道/滑块，不可拖动。
- 只使用确定性夹具（`BENCH-SIMULATED`），未接 Host / 真实设备。
