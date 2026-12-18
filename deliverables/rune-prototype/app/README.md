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

# 主窗两态（窗口）
& $exe --scene idle
& $exe --scene log-active
& $exe --scene log-scrolled

# 第三批代表性界面
& $exe --scene settings          # 设置（深）
& $exe --scene settings-light    # 设置（浅）
& $exe --scene new-session       # 侧栏内联新建会话卡
& $exe --scene device-drawer     # 设备抽屉（夹具 COM20/COM19）
& $exe --scene flashing          # 烧录中（黄条 + 烧录行 + 发送禁用）
& $exe --scene log-light         # 浅色活跃日志（底部）
& $exe --scene log-2000          # 2000 行虚拟滚动
& $exe --scene log-overflow      # 2005 行丢 5 行后的稳定 seq/key（回归用）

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
| `idle` | 空树、无会话、设备状态卡「未发现设备」、空终端图标（S01） |
| `log-active` | 树选中、标签栏、动作行、1000 行顶部态、`下方还有 979 行 · 跳到底部`、发送栏（S04） |
| `log-scrolled` | 滚到底、`上方还有 979 行`、最后 20 行（S05） |
| `settings` / `settings-light` | 设置弹窗；外观卡片可切换深浅，勾选/下拉可点（S07 / S11） |
| `new-session` | 侧栏内联新建会话卡；COM/SSH 类型可切换，取消关闭（S08） |
| `device-drawer` | 侧栏设备抽屉（夹具 COM20/COM19，连接/删除为视觉按钮）（S09） |
| `flashing` | 烧录中：黄条、蓝色标签点、烧录来源行、发送禁用（S10；0.4.0 黄条只在前 ~600ms 出现） |
| `log-light` | 浅色主题、底部 1000 行、上方 979 行（S12） |
| `log-2000` | 2000 行虚拟滚动，元素树只挂载视口+overscan（42 行） |
| `log-overflow` | 2005 行丢 5 行后挂载 key 仍是 `log-5..`（seq 身份不随窗口平移） |

默认（无 `--scene`）是活跃日志 + 持续追加；日志计数随追加增长，自动滚动保持贴底。

## 交互

- 侧栏开关（顶栏左侧）收起/展开 302px 侧栏。
- 项目行/会话行 hover 可见；点击会话行选中并保留会话页。
- 日志区滚轮滚动；自动滚动药丸可开关；底部提示条点击回到底部并恢复自动滚动；右侧滚动条可拖动。
- 发送框 / 搜索框是真实 Rune `text_input`（`TextEdit`）；日志文本可拖选，真实窗口 Ctrl+C 写系统剪贴板。
- 设置：外观三卡切换深浅；范围/发送方式循环；解析/时间戳/级别/黑名单勾选；数字框可输入；关闭 X/遮罩。
- 新建会话：COM/SSH 类型切换、取消；设备抽屉由底部「设备管理」开关；烧录场景由场景切换。
- 标题栏使用 Rune `App::titlebar(Titlebar::new(40))`：Rune 画最小化/最大化/关闭三键，保留原生缩放边、
  Aero Snap、Alt+Space 窗口菜单；`Cx::chrome_insets().trailing` 为 138px 系统按钮预留。
- 无头工具：`--scene` / `--snap` / `--tree` / `--script`；IME 脚本事件 `{"type":"ime","preedit"/"commit":…}`。
- 性能骨架：`SKYLIGHT_PERF_FEED=900` 开启 900 行/s、33ms 批、~1000 字符/行的追加载荷；脚本见
  `../scripts/perf-sample.ps1` / `perf-p4.ps1`。本批 release 已启用 Rune tooling（正式发布可关）。

## 设计映射

- 令牌：`src/tokens.rs`（颜色/字号/行高，来自 02 号文档；深/浅两套，`--scene` 或设置外观卡片切换）
- 图标：`src/icons.rs`（`client-src/ui/glyphs.js` 的 24×24 描边路径）
- 布局：顶栏 40 / 侧栏 302 / 内容卡 93 / 标签栏 41 / 动作行 35 / 日志行 27 / 提示条 20 / 发送栏 37
- 字体：`Microsoft YaHei UI/Microsoft YaHei/Segoe UI` + `Cascadia Mono/Consolas/Courier New`
- 文本平滑：`App::font_smoothing(ClearType)`（headless 下与默认一致；窗口路径生效）

## Host 只读接入（第四批）

数据源默认是夹具；用环境变量切到 **真实 Host 的只读通路**（不改默认行为）：

```powershell
# 1) 启动隔离 Host（实例 p4；默认生产管道/存储不受影响）
powershell -File ..\scripts\host-isolated.ps1 start
powershell -File ..\scripts\host-isolated.ps1 status

# 2) 原型只读接入（discovery → /rpc host.status/sessions.list → /events + /serialLog/stream）
$env:SKYLIGHT_SOURCE = 'host'
$env:SKYLIGHT_HOME = 'D:\skylight-p4-host\home'   # 或 SKYLIGHT_DISCOVERY=<host-*.json>
& D:\rune-target\debug\rune-skylight-prototype.exe

# 3) 清理
Remove-Item Env:SKYLIGHT_SOURCE, Env:SKYLIGHT_HOME
powershell -File ..\scripts\host-isolated.ps1 stop -Clean
```

- 原型只调用 `host.status`、`sessions.list`，订阅 `/events` 与 `/serialLog/stream`；**不发 open/write/close**。
  第五批把这条边界固化成 `host_source.rs` 的运行期白名单 + `readonly_guard` 测试（静态扫调用点、禁用词、动态拒绝写动作）。
- 当前只读接入把**第一个串口会话**的日志流画进现有日志页；多个会话时切换行只是视觉选中（日志仍是第一条），
  已在 `evidence/p4/REPORT.md` 列为限制。
- Host 模式状态药丸显示 `HOST 只读` / `HOST 连接中` / `HOST 错误`；新会话按钮、发送栏、只读按钮均禁用。
- 隔离 Host 的 `--instance` 只给管道名加后缀；存储/发现文件仍由 `SKYLIGHT_HOME` 隔离；无 `--instance` 时行为不变
  （`test/host-instance.test.mjs` + 既有 `host-lock`/`host-rpc` 测试）。
- **第五批护栏**：只带 `--instance` 而存储根仍是平台默认时，入口直接拒绝启动（否则会共享并在退出时删除生产
  `host.lock.json`）；隔离实例跳过存储根/launcher 偏好迁移，启动期不写 `SKYLIGHT_HOME` 之外。
  见 `test/host-isolation.test.mjs` 与 `REPORT-第五单元.md`。

## 性能采样（第四批骨架）

```powershell
# 先构建 release（本批含 Rune tooling，供 --frames/--trace）
cargo build --release   # 本批 Rune 依赖启用 tooling，支持 --frames/--trace
# 空闲：真实隔离 Host（空会话）
powershell -File ..\scripts\perf-p4.ps1 -Mode idle -HostHome D:\skylight-p4-host\home -Seconds 10
# 持续日志：fixture Host 以 900 行/s 喂（等价负载；需先启动 host-fixture-load.mjs）
powershell -File ..\scripts\perf-p4.ps1 -Mode stream -HostHome D:\skylight-retest-round-p4 -Seconds 20
# 滚动帧：release headless，2000 行 + 80 次滚轮
powershell -File ..\scripts\perf-p4.ps1 -Mode scroll -Seconds 10
# 启动：窗口可见 + on_ready 的 FIRST_SCREEN_MS
powershell -File ..\scripts\perf-p4.ps1 -Mode startup -HostHome D:\skylight-p4-host\home
```

口径：CPU 为进程累计 CPU 秒差/墙钟（100% = 单核）；内存为单进程 `PrivateMemorySize64`/`WorkingSet64`；
GPU 取 `GPUProcessMemory` 的 Dedicated/Shared；滚动抓 Rune `frame cpu` p50/p95。数值见 `evidence/p4/perf/`。

## 与参考的已知差异

- 标题栏是 Rune 自绘三键（App::titlebar）；参考图来自 CDP 不含 OS 三键，闸门用 138×40 掩膜。
- 文字栅格与 Chromium 不是逐像素一致（见 `../evidence/p1p2/REPORT.md`、`../evidence/p3/REPORT.md` 的阈值 8/32 对比）。
- 滚动条支持拖动；点击轨道空白处不跳转。
- 默认数据源是确定性夹具（`BENCH-SIMULATED`）；`SKYLIGHT_SOURCE=host` 时改为真实 Host 只读接入（见上节），
  仍不接真实设备/写动作。
