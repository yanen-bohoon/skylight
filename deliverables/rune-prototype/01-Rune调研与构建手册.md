# Rune 调研与构建手册（明窗前端复刻原型 · 第一单元）

> 写于 2026-12-19（+08:00）。本册只记录**只读调研与冒烟实证**：不改明窗生产代码、不接真实设备。
> 结论先行：Rune 在本机 Windows 上可构建、可开窗、走 **D3D12** 真 GPU；中文文本与输入框在 Rune 里可渲染。
> 所有大产物在 D 盘：`D:\rune-vendor`（源码，410 MB）与 `D:\rune-target`（构建目录）。

## 0. 结论摘要

| 项 | 结果 | 证据 |
|---|---|---|
| Rune 版本 | `dev` 分支，提交 `7fca48d6336c57deee185f34d11bdedbe36d8d48`（2026-12-19 03:23 +1100） | `git -C D:\rune-vendor log -1` |
| 许可证 | MIT | `D:\rune-vendor\LICENSE` |
| 工具链 | cargo 1.100.1 / rustc 1.100.1（x86_64-pc-windows-msvc）；hello 用仓库 `.cargo/config.toml` 的 `rust-lld`，仓内夹具用 MSVC `link.exe`（见 §2） | `cargo --version`；`rune-vendor/.cargo/config.toml` |
| 官方示例构建 | `cargo build -p hello`，**347.3 s**（约 5m47s），exit 0 | `D:\rune-target\logs\build-hello.log` |
| 官方示例运行 | 窗口标题 `Hello`，窗口矩形 `78,78,514,517`，`CloseMainWindow=True`；GPU 日志 4 行 | `evidence/hello-window/hello.run.txt` |
| GPU 后端 | **wgpu / Dx12 / DiscreteGpu**：`AMD Radeon R5 430`；`a surface draws with wgpu Dx12` | `evidence/hello-window/hello.stderr.log` |
| 首帧耗时 | 473 ms（setup 237 / first view 36 / window+GPU 199），debug 构建的 `RUNE_PERF_WARN` 提示 | 同上 |
| 中文冒烟夹具 | 构建 **607.8 s**（含整套 Rune 重编译 + MSVC link）、headless `--snap` 与窗口截图均通过；中文标题/正文/等宽回退/输入框可见 | `evidence/cjk-smoke/`、`evidence/build/build-cjk.log`（见 §4.2） |
| 构建目录 | `CARGO_TARGET_DIR=D:\rune-target`（**必须**；C 盘仅剩约 4.5 GB） | 本册 §2 |
| 文档精读 | README / ARCHITECTURE / ELECTRON / REACT / AGENTS / CLAUDE（仅指向 AGENTS）+ `crates/rune/README.md` / `crates/rune-kit/README.md` / `examples/README.md` / `docs/api-index.md` | §5 |

## 1. 仓库与固定版本

### 1.1 拉取与 SHA

```powershell
git clone https://github.com/anomalyco/rune.git D:\rune-vendor
git -C D:\rune-vendor checkout dev
git -C D:\rune-vendor rev-parse HEAD
# 7fca48d6336c57deee185f34d11bdedbe36d8d48
```

| 字段 | 值 |
|---|---|
| remote | `https://github.com/anomalyco/rune.git` |
| 分支 | `dev`（官方约定 fast-forward-only，不重写；应用必须钉死 rev） |
| 提交 | `7fca48d6336c57deee185f34d11bdedbe36d8d48` |
| 提交时间 | 2026-12-19 03:23:23 +1100 |
| 提交标题 | `perf(render-core,host): re-arm cold unfocused retained damage on >= 4 Hz cadence (#9828)` |
| 本地路径 | `D:\rune-vendor`（工作区外；原在 `C:\Users\Administrator\orca\workspaces\dsh-io-workbench\rune-vendor`，因 C 盘写满已整体搬移） |
| 大小 | 源码 + `.git` 共 410 MB（`du -sh`） |

> 固定依据：Rune README「Pin a rev of `dev`; `dev` is never rewritten」；`crates/rune/README.md` §Depending on Rune。
> 依赖写法二选一：生产工程用 `rune = { git = "https://github.com/anomalyco/rune", rev = "7fca48d6…" }`；
> 本单元夹具为了快速本地复跑，用**绝对路径依赖** `D:/rune-vendor/crates/rune`（见 `cjk-smoke/Cargo.toml`）。

### 1.2 磁盘布局（本单元强制）

| 路径 | 用途 | 备注 |
|---|---|---|
| `D:\rune-vendor` | Rune 源码（固定 SHA） | 不放仓内，避免把 410 MB vendor 提交进 git |
| `D:\rune-target` | **所有** cargo 构建产物 | `CARGO_TARGET_DIR`；两套依赖 + debug 符号当前约 21 GB（`debug/` 约 20 GB） |
| `D:\rune-target\logs` | 构建日志 | `build-hello.log`、`build-cjk.log` |
| `rune-recon\deliverables\rune-prototype` | 交付物、夹具、证据（小文件） | 截图/JSON 证据都在仓内 |

C 盘现状：201 GB 总量、约 4.5 GB 可用（98% 占用）。**任何 cargo 构建都必须显式指定 D 盘 target**
（历史上一次 `os error 112` 就是因为默认 target 写 C 盘）。cargo registry 缓存仍在
`C:\Users\Administrator\.cargo`，本轮已够用；若将来重新拉依赖，下载量通常 < 1 GB。

## 2. 构建环境

| 项 | 值 |
|---|---|
| OS | Windows 11（WSL2 内驱动；Windows 侧执行 cargo） |
| CPU | AMD Ryzen Threadripper 1950X（16C/32T） |
| GPU | AMD Radeon R5 430（支持 D3D12；`DiscreteGpu`） |
| 屏幕 | 1920×1080 |
| rustc / cargo | 1.100.1（MSVC 工具链） |
| 链接 | hello（在 `D:\rune-vendor` 内构建）用仓库 `.cargo/config.toml` 的 `rust-lld`；cjk-smoke 在仓内构建，读不到那份配置，走 MSVC `link.exe`（链接峰值工作集约 13 GB，耗时数分钟） |
| 环境变量 | `CARGO_TARGET_DIR=D:\rune-target`；运行冒烟时 `RUNE_GPU_LOG=1`（脚本内部设置） |

从 WSL 调 Windows 工具：本机 WSL 的 `PATH` 没有 Windows 目录，需用全路径
`/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe`；`cargo.exe` 直接跑会缺 Windows PATH，
统一经 PowerShell 执行。

## 3. 构建与运行步骤（可复跑）

### 3.1 官方示例 `hello`

```powershell
$env:CARGO_TARGET_DIR = 'D:\rune-target'
Set-Location 'D:\rune-vendor'
cargo build -p hello
# 产物：D:\rune-target\debug\hello.exe
```

实测：`BUILD_START 2026-12-19T00:49:32+08:00` → `BUILD_EXIT=0 DURATION_S=347.3`。
日志：`D:\rune-target\logs\build-hello.log`（含 rustc 警告，属 Rune 仓库自身的未使用导入告警，不影响产物）；
仓内 `evidence/build/build-hello.log` 是转码后的 UTF-8 副本（原始文件为混合编码，见 `BUILDS.md`）。

### 3.2 中文冒烟夹具 `cjk-smoke`

夹具在 `deliverables/rune-prototype/cjk-smoke/`，不是产品代码：

- 依赖：`rune = { path = "D:/rune-vendor/crates/rune" }`（见该目录 `Cargo.toml`）。
- 画面：640×360，五行中文/中英混排文本 + 一个带中文初值的 `text_input`（`TextEdit`）。

```powershell
$env:CARGO_TARGET_DIR = 'D:\rune-target'
Set-Location '<repo>\deliverables\rune-prototype\cjk-smoke'
cargo build
# 产物：D:\rune-target\debug\rune-cjk-smoke.exe
```

实测：`BUILD_START 2026-12-19T00:55:53+08:00` → `BUILD_EXIT=0 DURATION_S=607.8`（约 10m08s）。
首轮在独立 workspace 里重新编译整套 Rune（包图与 `rune-vendor` 工作区不同，复用不了 hello 的缓存），
且链接走 MSVC `link.exe`（峰值工作集约 13.8 GB、`rune_cjk_smoke.pdb` 643 MB），这是耗时高于 hello 的主因。
日志：`evidence/build/build-cjk.log`。

### 3.3 运行与证据采集

窗口冒烟脚本：`deliverables/rune-prototype/scripts/run-rune-smoke.ps1`
（启动 exe、按 PID 枚举窗口、置前、截屏、抓 GPU 日志、`CloseMainWindow` 后强杀，写 `*.run.txt`）。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\run-rune-smoke.ps1 `
  -Exe 'D:\rune-target\debug\hello.exe' `
  -OutDir '<repo>\deliverables\rune-prototype\evidence\hello-window' `
  -WindowTitle 'Hello' -Prefix 'hello'
```

夹具另有两条路径：

```powershell
# headless PNG：不需要桌面，使用真实渲染器（Rune 文档 Agent tooling）
D:\rune-target\debug\rune-cjk-smoke.exe --snap '<repo>\deliverables\rune-prototype\evidence\cjk-smoke\cjk-smoke-snap.png' --scale 1
# 窗口截图：复用上面的脚本（-WindowTitle 'Rune CJK Smoke'）
```

### 3.4 失败与替代路径（官方口径）

| 症状 | 处理 | 出处 |
|---|---|---|
| `os error 112`（磁盘满） | `CARGO_TARGET_DIR` 指到 D 盘；删除旧 target；构建日志也写 D 盘 | 本单元实测 |
| 没有 GPU / 驱动缺失 | wgpu 有 WARP 软件回退；Windows 窗口默认 `CpuFirst::Auto` 先 CPU 画首帧；`RUNE_CPU_FIRST` 可强制 | `ARCHITECTURE.md` §GPU backends；`crates/rune/README.md` §Launching fast |
| 企业镜像 / 离线 | 统一改 git URL 的 `insteadOf`；或 `cargo vendor`；`cargo fetch` 预热 `CARGO_HOME` 后 `--offline` | `crates/rune/README.md` §From a mirror or without network |
| 想换 GPU 后端 | `App::gpu_backend(..)` / `RUNE_GPU_BACKEND`；macOS 默认原生 Metal，Windows 走 wgpu D3D12 | `ARCHITECTURE.md` §GPU backends |
| 想加速迭代 | 预热 shader/GPU：`rune::prewarm_gpu()`；慢活放 `App::on_ready`；release 构建默认不含 headless tooling，用 debug | `crates/rune/README.md` §Launching fast / §Agent tooling |

> 说明：官方给出的另一条路径是用 CLI 脚手架（`cargo install --git … rune-cli` → `rune new` / `rune dev`）。
> 本机 C 盘空间紧张且原型需要固定本地 SHA，本轮直接用 `cargo build -p <示例>`，没有安装 CLI。

## 4. 实证结果

### 4.1 官方 `hello` 窗口（D 盘 target）

来自 `evidence/hello-window/hello.run.txt`：

```
START 2026-12-19T00:55:38+08:00
EXE D:\rune-target\debug\hello.exe
WINDOWS_SEEN 7
WINDOW_RECT 78,78,514,517
WINDOW_TEXT Hello
CLOSE_MAIN_WINDOW True
DURATION_MS 8163
SCREEN 1920x1080
GPU_LOG_LINES 4
```

GPU 证据（stderr 4 行）：

```
rune: GPU "AMD Radeon R5 430" (wgpu; Dx12, DiscreteGpu): the GPU driving the primary display
rune: first frame took 473 ms (setup 237 ms, init 0 ms, first view 36 ms, window and GPU 199 ms); ...
rune: GPU "AMD Radeon R5 430" (wgpu; Dx12, DiscreteGpu): the GPU driving the primary display
rune: a surface draws with wgpu Dx12 on AMD Radeon R5 430
```

截图：`evidence/hello-window/hello-window.png`（436×439，含系统标题栏、深色内容、`Lights off` 与开关）。
矩形解释：示例请求 320×200 内容，但 Rune 的默认最小内容尺寸是 **420×400**（`crates/rune/src/window/spec_tests.rs:86`），
被抬到 420×400，加边框/标题栏后恰为 436×439；本机桌面缩放为 100%（截图无放大）。
上一轮（C 盘 target）的同类证据保留在 `evidence/hello-window-prior-c-target/`，用于说明换 target 后结果一致：
两轮的 `hello-window.png`（436×439）用 `scripts/img-diff.py` 比较为 **0 个差异像素**，同机截图流程可复现。

### 4.2 中文冒烟（CJK + `TextEdit`）

实测（全部 exit 0，证据在 `evidence/cjk-smoke/`）：

| 项 | 结果 | 证据 |
|---|---|---|
| headless `--snap --scale 1` | 640×360 PNG；日志确认 `AMD Radeon R5 430 (wgpu; Dx12, DiscreteGpu)`、113 instances、1 frame、gpu init 1551.6 ms | `cjk-smoke-snap.png`、`snap-1x.stderr.log` |
| headless `--scale 2` | 1280×720 PNG（高 DPI 冒烟） | `cjk-smoke-snap-2x.png`、`snap-2x.stderr.log` |
| 窗口运行 | 标题 `Rune CJK Smoke`，矩形 `104,104,760,543`（请求 640×360，被 Rune 默认最小内容 420×400 抬到高 400）；`a surface draws with wgpu Dx12`；首帧 544 ms | `cjk-smoke-window.png`、`cjk-smoke.run.txt` |
| 元素树 | `cjk-tree.json` 含「明窗 Skylight：中文渲染冒烟」「明窗：串口就绪 (COM3 · 115200)」 | `cjk-tree.json` |
| 可复现性 | 同一命令再跑一次，`img-diff.py` 比较为 **0 个差异像素** | 本册 §4.2；命令可复跑 |

画面（`cjk-smoke-window.png`）：五行中文 + 中英混排 + 等宽回退 + 输入框全部正常，中文标点、`℃`、`·`、`→`
都没有方框；等宽行里的中文由脚本回退接管，行高不跳。
同一个日志里 Rune 给了无障碍提醒：「focusable text field has no name … give it El::label」——原型里每个
输入框都要加 `.label(..)`，否则 UI Automation/Narrator 读不出来。

## 5. Rune 文档精读笔记（对明窗复刻有用的部分）

### 5.1 定位与架构

- Rune 是**自绘 GPU UI 框架**：自有渲染器、文本（Parley）、布局（Flexbox/Grid 子集）、弹簧动画；支持
  Windows/macOS/Linux/Web/iOS/Android，每个 app 都能 headless 渲染 PNG、导出元素树、脚本驱动输入。
- 单一状态 `S` + 纯视图 `fn(&S, &mut Cx<S>) -> El`；事件处理器直接 `&mut S`；保留身份靠 `.key(..)`。
- 单线程帧模型：输入、`poll`、view、布局、动画采样、实例构建都在 UI 主线程；慢活通过 `task::spawn` /
  `Latest<T>` / `AppHandle::update` 回推。`RuntimeCore` + `Runtime<S>` 用宏保证前缀布局一致。
- 帧流水：时钟/追帧 → 唤醒/poll/输入 → commit（view→flatten→text→layout）→ motion/paint（平铺
  `Vec<Instance>`，128 B/实例）→ GPU 编码/提交/呈现。空闲窗口不画帧。
- Hosts：原生窗口（winit 替代品 `rune-window`）、overlay、`LayerHost` 嵌入、iOS/Android、Web canvas、
  headless tooling；Windows 有原生 IME（IMM32/TSF）、无障碍（UI Automation）、托盘、菜单、剪贴板/拖放。

### 5.2 渲染与 GPU 后端

- wgpu：Windows **D3D12**（WARP 回退）、Linux Vulkan、Android Vulkan/GLES、Apple Metal、Web WebGPU。
- 一个 instanced uber-quad 管线覆盖圆角矩形、边框、解析阴影、渐变、虚线、矢量线段、图片、字形/轮廓、
  图层合成；`El::backdrop_blur` 有专用 dual-filter 模糊管线（毛玻璃菜单/弹窗可用）。
- Windows 预编译 DXBC（含 ClearType 双源混合变体）；macOS 预编译 metallib。
- 高 DPI 像素稳定性有仓库级规则与测试（小数缩放 1.1×–2.0× 不得 ±1 设备像素抖动，见 `AGENTS.md` §Pixel stability）。

### 5.3 文本、编辑与 IME

- 文本：Parley 整形 + 两级缓存；`FontSmoothing` 可选 `WindfoilChromium`（默认非 macOS）/`ClearType`/
  `DirectWrite` 等；`TextEdit` 支持单行/多行/富文本、Mark/Pill、多光标、有界 undo、HTML 剪贴板。
- **IME**：macOS `NSTextInputClient`、**Windows IMM32 clauses + reconversion**、Wayland `zwp_text_input_v3`、
  Android `InputConnection`、Web `<textarea>` 桥。源码：`crates/rune/src/platform/ime/`（含 Windows 组合/候选
  抑制测试）。组合期间 `Return/Escape` 归输入法（`crates/rune/README.md` §Key routing 第 1 条）。
- `text_input(&state.body, style)` 默认多行；普通 Return 默认走提交/默认按钮，文档编辑器要显式
  `.return_inserts_newline(true)`。
- 只读文本选择：`El::selectable` / `El::selection_group`，`Tx::copy` 复制纯文本（`crates/rune-el/src/clipboard/tx.rs:166`）；
  跨行选择有 `copy_breaks`/`copy_prefix`/`freeze_while_selected` 等细节开关。
- 字体回退：`rune-text` 有脚本级回退（`choose_script_fallbacks`，实现见
  `crates/rune-text-fonts/src/fonts/script_fonts.rs`），等宽字体缺 CJK 时按脚本回退。

### 5.4 组件库（`rune-kit` / `rune-kit-core`）

对明窗直接有用的现成件：

- **App shell**：`shell::Sidebar`（段/行/内联重命名/拖拽 Reorder/`virtual_rows`/Peek/`SidebarToggle`）、
  `SplitView`、`Toolbar`、`Page`（含 Windows 拖拽带与 traffic-light insets）。
- **日志**：`ansi_log::{AnsiLog, AnsiLogView, LogView}`——增量 ANSI SGR 解析、环形缓冲、虚拟行、
  `stick_bottom` 追尾、逐行 memo、行号、多行选择复制（去 ANSI）、搜索高亮。**明确不定位为交互式 PTY 终端**。
- **弹层/菜单**：`Dialog`（模态、固定 footer、可拖头、角落缩放）、`Popover`、`HoverCard`（12 种 placement）、
  `Select`、`Combobox`/`PopupList`（虚拟化模糊过滤）、`Menu`/`context_menu`（子菜单、视口夹取、滚动）、
  `Tooltip`、`Toast`。
- **控件/表单**：`Button`（10 变体 × 5 尺寸）、`IconButton`、`Switch`、`SegmentedControl`、`Checkbox`、
  `RadioGroup`、`Slider`、`TabStrip`（拖拽重排/撕下）、`Card`、`Callout`、`Progress`、`Skeleton`、
  `TextInput`/`TextArea`（`Field` 校验）、`Tree`/`FileTree`（5 万节点 ~0.4 ms p50）、`Table`（10 万+ 行）。
- **主题**：`Kit::from_palette(PaletteSeed { bg, fg, accent })` 用 OKLab 派生语义色；`Kit.metrics` 可改高度/
  圆角/内边距；`PopupBackdrop::frosted(sigma, alpha)` 对应毛玻璃弹层。

### 5.5 Agent / headless 工具（原型的验收基础）

- debug 构建自带 `--snap out.png`、`--tree tree.json`、`--script demo.json`、`--trace`、`--video`、`--html`、
  `--desktop`；`--scene`/`--playground` 选状态；`--size`、`--scale` 控制画布。
- headless 使用**真实渲染器与布局引擎**、固定虚拟时钟，无显示服务器。文档原话：
  「Headless runs use the real renderer and layout engine on a deterministic virtual clock with no display server」。
- `Runtime::new(state, view, size, env)` / `App::headless_runtime` 可在 `cargo test` 里点按、输入、断言布局与
  a11y 树；适合把「1:1 验收」写成回归测试。

### 5.6 从 Electron / React 迁移的要点

- **一个进程替代 main+renderer**：没有 IPC/序列化；UI 处理器直接拿 `&mut S`；后台任务用 `task::spawn` +
  `AppHandle::update`；跨窗口共享状态用 `App::shared_window`。
- 明窗现有 Electron 能力对应：`titleBarOverlay`/frameless → `App::titlebar` + `El::window_drag`（保留 Windows
  缩放边、Aero Snap）；`Menu.popup` → `Tx::popup_menu`（Windows 原生 `TrackPopupMenuEx`）；`clipboard` →
  `Tx::copy`；`nativeTheme` → `Cx::system_dark` / `App::color_scheme`；文件对话框/托盘/通知/全局快捷键均有对应。
- React 习惯坑（直接决定复刻写法）：兄弟 `.key` 重复会被改名；`memo` 无依赖检查；条件渲染会丢滚动/焦点；
  hover 若写进 `S` 会每帧 commit（应使用 `.hover_fill(..)` 等）；Rune 的 flex/grid 布局（Taffy 语义）默认
  `flex-shrink:0`、文本默认不换行、`grow` 容器需要祖先有界高度；聚焦文本框会先吃掉键，
  全局快捷键应放 `.on_key_preview` / `App::on_key_capture`。

## 6. 与明窗复刻直接相关的 API 对照

| 明窗需求 | Rune API | 证据 |
|---|---|---|
| 无边框窗口 + 顶部拖动区 + 系统三键 | `App::titlebar`、`Titlebar`、`El::window_drag`、`WindowOptions::borderless`、`Cx::chrome_insets` | `ELECTRON.md` 功能表第 2 行；`crates/rune-el/src/el/layout/pointer.rs:44` |
| 最小窗口尺寸 1024×640 | `AppSpec { min_size: Some((1024.0, 640.0)), .. }` | `crates/rune/src/flat_core/mod.rs:29` |
| 侧栏 302px + 可拖 | `rune_kit::shell::Sidebar` + `SplitView`，或自绘 `El::window_resize` | `crates/rune-kit/README.md` §App shell |
| 虚拟滚动日志 | `El::virtual_rows` / `El::virtualize`；`rune_kit::ansi_log::LogView` | `crates/rune-el/src/el/virtual_rows/builders.rs:102`（可见行回调 600/620）；`crates/rune-kit-core/src/ansi_log/virtual_view.rs:42` |
| 追尾 / 上方还有 N 行 | `ScrollSpec { stick_bottom }`；`LogView::stick_bottom(true)` + `on_at_bottom` | `crates/rune-kit-core/src/ansi_log/view.rs:256`；`virtual_view.rs:180` |
| 选择复制 | `El::selectable` / `selection_group`；`Tx::copy` | `crates/rune-el/src/el/text/selection.rs`；`clipboard/tx.rs:166` |
| 文本输入 / 中文 IME | `TextEdit` + `text_input`；Windows IMM32 桥 | `crates/rune-el/src/el/input.rs:94`；`crates/rune/src/platform/ime/` |
| 弹窗 / 菜单 / 毛玻璃 | `Dialog`、`Menu`、`HoverCard`；`El::backdrop_blur` | `crates/rune-kit/README.md` §Overlays；`ARCHITECTURE.md` §Shaders |
| SVG 图标 | `Shape::stroke_svg` / `rune-svg`（无图标字体依赖） | `crates/rune-kit/README.md`；`REACT.md` React habit 12 |
| 动画（150/180ms 等） | `rune-motion` 弹簧/补间/`Scene`；系统减弱动效 `Cx::system_reduced_motion()` | `ARCHITECTURE.md` §Zero-Rune-dependency base crates；`crates/rune/src/hot_tests.rs:257` |
| 高 DPI | `Env { scale }`、headless `--scale`；仓库像素稳定规则 | `AGENTS.md` §Pixel stability；`examples/hello` 测试用 `Env { scale: 2.0 }` |
| 性能采样 | `--profile perf`、`examples/perf-bench`；明窗侧 `scripts/bench-log-render.mjs` | `AGENTS.md` §Performance；`rune-vendor/perf/` |

## 7. 卡点、限制与后续

1. **C 盘写满（已解决）**：第一次构建在 `rune-wgsl`/`rune-font` 阶段报 `os error 112`。处置：vendor 搬到
   `D:\rune-vendor`、target 固定 `D:\rune-target`、日志也写 D 盘。此后再未出现。
2. **vendor 不放在仓内**：410 MB 源码 + `.git` 不应提交；文档与夹具用绝对路径 `D:/rune-vendor` 引用。
   若下一 worker 在别的工作区复跑，需要先按 §1.1 克隆到同一路径（或改 `cjk-smoke/Cargo.toml` 的 path）。
3. **调试构建才有 headless 工具**：release 默认不含 `tooling` feature；本原型一律 debug 构建。
4. **GPU 是老款入门卡（R5 430）**：D3D12 可用，但性能数字只代表本机；性能结论需按仓库口径标注硬件。
5. **终端**：Rune 没有 VT 终端组件；`AnsiLog` 只是日志视图。终端方案见 `03-原型实施计划.md` 风险清单。
6. **Host 隔离**：明窗 Host 的管道名按 `os.homedir()` 哈希（`app/announce.mjs:156`），生产入口没有
   `--instance` 开关；`SKYLIGHT_HOME` 只能改存储/发现文件目录，不能避免管道互斥（见 03 §风险）。

## 8. 复跑检查清单

- [ ] `D:\rune-vendor` 在 `7fca48d6…`，`git status` 干净（本单元搬运前已确认干净）。
- [ ] `CARGO_TARGET_DIR=D:\rune-target`；C 盘可用 > 2 GB。
- [ ] `cargo build -p hello` exit 0（本机 ~6 分钟）。
- [ ] `run-rune-smoke.ps1` 输出含 `Dx12`、`DiscreteGpu`、`WINDOW_TEXT Hello`。
- [ ] `cargo build`（cjk-smoke）exit 0；`--snap` 生成 PNG 且含中文。
- [ ] 交付证据在 `deliverables/rune-prototype/evidence/`，含截图/日志/`*.run.txt`。
