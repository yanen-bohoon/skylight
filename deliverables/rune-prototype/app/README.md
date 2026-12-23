# rune-skylight-prototype

明窗（Skylight 0.4.0）主窗的第一批 Rune 复刻原型：**主窗空闲态 + 活跃日志态**。
所有可见元素都是 Rune 原生控件 / `Shape` 矢量图标，没有整图贴图。

## B4 SSH 操作

在 Host 模式点击新会话 → SSH。默认按档案 ID 连接，点击“已有档案”可改为首次安装托管密钥。只有“安装并连接”会请求 Host 执行首次安装。主机密钥策略由 Host 决定，校验失败先核实指纹。档案列表和密钥变更查询使用 Host 默认项目。

终端显示当前输入所有者和排队数。点击屏幕后按键或在底部输入后按 Enter 可发送人工输入。中断发送 Ctrl+C。受守卫执行通过 ssh.exec 路径，命令受 Host 规则约束。尺寸在 80×24 和 100×30 之间切换。守卫与密钥变更均为只读摘要。

## B3 串口操作

正式 Host 模式下点击新会话，填串口路径和波特率连接。仅在线串口可发送。点击结束符或编码循环切换，Enter 或发送按钮提交，HEX 忽略空白且不附加结束符。关闭标签走 sessions.close。发送结果显示 Host 回执，日志中的 RX 来自 Host 订阅。

点击 VT 终端从 raw.bin 起点分页回放并跟读，点击屏幕后输入按键。终端尺寸只改变本地网格。原始归档不可用时返回日志并提示错误。独立假 Host 验证见 scripts/b3-window.ps1（从上级目录运行），不需要硬件。旧原型章节保留为基线。

## 依赖

- Windows 11、Rust 1.100.1 MSVC（cargo/rustc 在 Windows 侧）
- Rune `dev` @ `7fca48d6336c57deee185f34d11bdedbe36d8d48`，源码在 `D:\rune-vendor`
- 构建产物必须落 D 盘：`CARGO_TARGET_DIR=D:\rune-target`（C 盘只剩 ~4.5 GB）
- 不需要 `npm install`、首次构建需能取得 Cargo.lock 中的 vt100、base64 等依赖

## 构建

```powershell
$env:CARGO_TARGET_DIR = 'D:\rune-target'
Set-Location <repo>\deliverables\rune-prototype\app
& ../scripts/dx12/prepare.ps1
cargo build
# 产物：D:\rune-target\debug\rune-skylight-prototype.exe
```

首次运行 Cargo 前先执行上面的准备脚本。脚本从本地 Rune 仓库导出指定提交到同级 `.rune`，仅调整明窗的 DX12 视图堆。切换补丁版本时将旧的生成目录移走再运行。正式打包和带构建的启动、采样脚本会自动准备。见 [DX12 预算与复测](../scripts/dx12/README.md)。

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
| `idle` | 空树、无会话、空终端图标（S01；R5 起顶部不再有设备摘要卡） |
| `log-active` | 树选中、标签栏、动作行、1000 行顶部态、`下方还有 976 行 · 跳到底部`、发送栏（S04） |
| `log-scrolled` | 滚到底、`上方还有 976 行`、最后 24 行（S05） |
| `settings` / `settings-light` | 设置弹窗；外观卡片可切换深浅，勾选/下拉可点（S07 / S11） |
| `new-session` | 侧栏内联新建会话卡；COM/SSH 类型可切换，取消关闭（S08） |
| `device-drawer` | 侧栏设备抽屉（夹具 COM20/COM19，连接/删除为视觉按钮）（S09） |
| `flashing` | 烧录中：黄条、蓝色标签点、烧录来源行、发送禁用（S10；0.4.0 黄条只在前 ~600ms 出现） |
| `log-light` | 浅色主题、底部 1000 行、上方 979 行（S12） |
| `log-2000` | 2000 行虚拟滚动，元素树只挂载视口+overscan（R5 后视口 648px → 49 行；不挂 2000 行） |
| `log-overflow` | 2005 行丢 5 行后挂载 key 仍是 `log-5..`（seq 身份不随窗口平移） |

默认（无 `--scene`）是活跃日志 + 持续追加；日志计数随追加增长，自动滚动保持贴底。

## 交互

- 侧栏开关（顶栏左侧）收起/展开 302px 侧栏。
- 项目行/会话行 hover 可见；点击会话行选中并保留会话页。
- 日志区滚轮滚动；自动滚动药丸可开关；手动滚离底部会关闭自动滚动，回到底部恢复追尾；
  底部提示条点击回到底部并恢复自动滚动；右侧滚动条可拖动。
- 发送框 / 搜索框是真实 Rune `text_input`（`TextEdit`）；搜索对可见日志做大小写不敏感高亮（不筛选）；
  日志文本可拖选、Ctrl+A 选全文（虚拟文档模型按逻辑行拼全文，跨未挂载行不丢字），真实窗口 Ctrl+C 写系统剪贴板；
  工具栏支持复制全文 / 暂停（冻结可见行并累计待显示）/ 继续 / 清空，HEX 切换为 UTF-8 字节十六进制视图。
- 设置：外观三卡切换深浅；范围/发送方式循环；解析/时间戳/级别/黑名单勾选；数字框可输入；关闭 X/遮罩。
  这些表单仅是本地草稿（不写 Host/不持久化）；「保存设置」明确禁用并标「原型未实现」。
- 新建会话：类型卡为未实现动作（禁用并标「原型未实现」），取消可关闭；设备抽屉由底部「设备管理」开关，
  抽屉内「连接/删除」禁用；烧录场景由场景切换（发送栏禁用）；过滤/历史/布局循环/标签关闭等一律禁用并标注。
- 未支持动作（过滤浮层、归档/历史/查看器、退出主机、SSH 终端页）在原型中不提供可点假按钮。
- 标题栏使用 Rune `App::titlebar(Titlebar::new(40))`：Rune 画最小化/最大化/关闭三键，保留原生缩放边、
  Aero Snap、Alt+Space 窗口菜单；`Cx::chrome_insets().trailing` 为 138px 系统按钮预留。
- 无头工具：`--scene` / `--snap` / `--tree` / `--script`；IME 脚本事件 `{"type":"ime","preedit"/"commit":…}`。
- 性能骨架：`SKYLIGHT_PERF_FEED=900` 开启 900 行/s、33ms 批、990 字符/行的内存追加载荷；脚本见
  `../scripts/perf-sample.ps1` / `perf-p4.ps1`。本批 release 已启用 Rune tooling（正式发布可关）。
  注意：第四批 `host-fixture-load.mjs` 的历史 stream 实际是 80 B/行短行（见 `evidence/p4/perf/README.md`）；
  R3 起持久化长行配置为 `scripts/runtime-perf/runtime-perf.longline.config.json`（1000 字符 + CRLF =
  1002 B/行）并用于 `evidence/r3/` 的同负载复测。

## 设计映射

- 令牌：`src/tokens.rs`（颜色/字号/行高，来自 02 号文档；深/浅两套，`--scene` 或设置外观卡片切换）
- 图标：`src/icons.rs`（`client-src/ui/glyphs.js` 与 `shell/window.html` 原文路径；展开/闭合文件夹分别为填充/描边两态）
- 布局：顶栏 40 / 侧栏 302 / 标签栏 41 / 动作行 35 / 日志行 27 / 提示条 20 / 发送栏 37（R5 起内容区顶部不再有 95px 设备摘要卡）
- 字体：`Microsoft YaHei UI/Microsoft YaHei/Segoe UI` + `Cascadia Mono/Consolas/Courier New`
- 文本平滑：`App::font_smoothing(ClearType)`（headless 下与默认一致；窗口路径生效）

## Host 只读接入（第四批）

数据源默认是夹具；用环境变量切到 **真实 Host 的只读通路**（不改默认行为）：

```powershell
# 1) 启动隔离 Host（实例 p4；默认生产管道/存储不受影响）
powershell -File ..\scripts\host-isolated.ps1 start
powershell -File ..\scripts\host-isolated.ps1 status

# 2) 原型只读接入（discovery → /rpc host.status/sessions.list → /events + /serialLog/stream）
#    必须同时设 SKYLIGHT_HOME（隔离 home）与 SKYLIGHT_INSTANCE（与隔离 Host --instance 一致）；
#    只接受该 home 下 .host-isolated.json 标记 pid 对应的 discovery 与回环 URL（R1）。
$env:SKYLIGHT_SOURCE = 'host'
$env:SKYLIGHT_HOME = 'D:\rune-p4-host\home'
$env:SKYLIGHT_INSTANCE = 'p4'
& D:\rune-target\debug\rune-skylight-prototype.exe --scene idle

# 3) 清理
Remove-Item Env:SKYLIGHT_SOURCE, Env:SKYLIGHT_HOME, Env:SKYLIGHT_INSTANCE
```

- 原型只调用 `host.status`、`sessions.list`，订阅 `/events` 与 `/serialLog/stream`；**不发 open/write/close**。
  第五批把这条边界固化成 `host_source.rs` 的运行期白名单 + `readonly_guard` 测试（静态扫调用点、禁用词、动态拒绝写动作）。
- 当前只读接入固定订阅**首个串口会话**的日志流并显式标注订阅源 ID；未订阅的其他会话行禁用并标「未订阅」，
  不能把其他会话的日志挂在错误标题下（R1 整改；见 `evidence/p5/REPORT.md` 与隔离测试）。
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

## 第六批（R2）：S2 视觉重对照 + S3 真实交互 + 最小终端回放

- 视觉：令牌/字体（实际命中的 `Microsoft YaHei` + `Consolas`，区分面板 `#67D690`/`#1C6232` 与壳
  `#4ED17E`/`#166534` 成功墨色）、全部 SVG 图标恢复 `glyphs.js`/`window.html` 原文路径、壳/弹层/抽屉/
  新建会话/烧录态盒模型按 0.4.0 CSS 对齐（含 scrim `backdrop-filter: blur(2px)`、禁用态 opacity .7、
  native checkbox 颜色、按钮/输入字体继承 13px 的真实效果）。度量与拆解见 `../evidence/r2/REPORT.md`。
- 交互（`scripts/r2-interaction-*.json`，headless `--script` + 真实窗口 `--window-script` 证据在
  `../evidence/r2/interactions/`）：
  - 搜索框对可见日志做大小写不敏感高亮（不筛选，对齐 0.4.0）；HEX 切换为 UTF-8 字节十六进制视图；
  - 暂停/继续冻结可见行并继续累计待显示行（头部行数含待显示）、清空缓冲但保持行号单调；
  - 日志 `selection_group(true)` + `freeze_while_selected(true)` + `virtual_document_copy` + 稳定行 key：
    跨行拖选、Ctrl+A 全文（1000 行）、工具栏复制、滚离后冻结复制、2000 行溢出跨虚拟挂载复制；
  - 手动滚离底部关闭 `auto_scroll`，回底恢复追尾（`on_at_bottom` 实现）；「跳到底部」恢复追尾。
- 未支持动作显式禁用并标「原型未实现」（过滤浮层、历史/归档/查看器、发送/保存/创建/连接/删除、
  布局分栏、标签关闭、SSH 终端页等）；这些表单控件仅本地草稿，不写 Host。发送键/下拉保留参考视觉
  但 `disabled`，不产生任何网络/串口写。
- **最小终端回放**：`--scene terminal-replay` 读取固定 `TerminalScreen` 录制
  `app/fixtures/terminal-screen-recording.json`（由 `scripts/make-terminal-recording.mjs` 用产品
  `host/terminal-screen.js` 对固定字节生成），只读绘制一行；文本与像素断言见
  `../evidence/r2/terminal-replay/assertions.txt`。**完整终端/PTY/VT/输入/altScreen 明确延期**。
- 节流/阈值现状：t8 整体差异 idle 0.30%、设置 0.71%/0.75%、新建会话 0.46%、设备抽屉 0.49% 达标（≤2%）；
  日志类 4.57%–5.22% 未过（几乎全为文字子像素栅格），非文字 0.057%–0.190% 部分略超 0.1%；
  **未放宽暂定阈值，待 owner 拍板**，逐项拆解见 `../evidence/r2/REPORT.md` §1.3/§1.4。


## 第八批（R4）：Standards 2 拆分（行为不变）

`app/src/` 按评审建议拆为分层模块（纯结构移动 + 投影去重，视觉/交互/协议行为零变化）：

| 模块 | 行数 | 职责 |
|---|---:|---|
| `main.rs` | 3997 | 共享 `State` 聚合格、场景/夹具、`poll`、P1 事件泵送/隐藏状态、P2 行缓存/VT 行缓存与 key 版本、R3 env-gated 帧日志、`main`、测试 |
| `display.rs` | 9250 | 展示层：`view`、顶栏/侧栏/树/日志视口/弹层/抽屉；P2 主/副栏共用行入口与虚拟行、副栏滚轮 no-op 视口、VT 行缓存入口、视图外壳 memo |
| `log_model.rs` | 451 | 日志模型：稳定 `seq` 行（`Rc<str>` 行文本）、追加/溢出、暂停/复制/搜索/HEX 投影与格式化、夹具行 |
| `rows.rs` | 995 | P2 共用行渲染管线：不可变 `RowContent` 投影、`RowKey`/`RowLineKey`、有界 O(1) LRU `RowCache`（行元素 512 / 内容 4096）、`VtRowCache`（2048）与统计 |
| `event_hub.rs` | 1062 | P1 总线：每会话独立有界队列 + 控制队列、公平轮转/自适应合帧、按会话溢出记账/代次重置/空队列回收 |
| `vt.rs` | 1154 | P1/P2 后台 VT：独立解析线程、有界输入队列（UI 非阻塞投递）、锁外解析/快照构建、代次校验快照、`VtRun.text: Arc<str>` 与每行 FNV-1a 签名（item 159 起仅 SSH 终端使用） |
| `host_adapter.rs` | 965 | Host 适配：事件来源/代次/连接过滤、日志/状态投影、按区域脏标记、`lines_revision`/行缓存清理、订阅 drops 清理/ProjectsList latch |
| `host_source.rs` | 3915 | Host 只读协议/发现/解析；`project_host_status` 统一 `host.status` JSON 投影（两处调用去重）；事件直接发布到 `EventSink`（已删除 LogEmitter 薄包装） |

验证：当前树（P2 返工后）`cargo test --offline --target-dir "D:\rune-target"` 158 passed / 0 failed / 1 ignored（R4 历史 30 passed 见 `../evidence/r4/REPORT.md`）；
readonly/overflow 等既有守卫与 P1/P2 新增用例全过；JS 护栏 37/37。P1 返工证据与运行指标见 `../evidence/perf-p1/README.md`，P2 见 `../evidence/perf-p2/README.md`。

## R5：移除终端顶部常驻设备摘要栏

- 删除 `content()` 顶部 95px `device_card`（在线/离线/无设备均不再占常驻行）；1280×820 下日志区高度 +95px。
- `host_stream_banner` 改为按需：正常「已连接」与未订阅收起；连接中/重连中（stale）/Host 错误/缺口/截断/归档/重基线/重连计数/重复/忽略帧/服务端与客户端丢行/队列溢出仍显示，证据不丢。
- 保留 tab 栏、在线圆点、悬浮 label/help、设备抽屉、发送/搜索/复制/暂停/HEX/滚动/追尾；多会话分栏等仍标「原型未实现」。
- 证据：`../evidence/r5-devicebar/`；报告：`../REPORT-设备摘要栏移除.md`。


## P1 性能改造（2026-12-22，含独立复核返工）

- 事件总线：`event_hub.rs` 按会话独立有界队列（事件 256 / 行 4096，尾部 Append 分块合并 256 行）与控制队列 256；轮转公平批取，单轮总预算/单会话配额有界；溢出累计 `queue_dropped_events/lines` 合并进 `LogStatus` 并显示在既有缺口横幅；控制队列溢出与 SSH 会话队列溢出也有用户可见出口（横幅/SSH note，不依赖日志 stream 订阅）。`Subscription` 新代次 / `Unsubscribed` 清对应会话队列与 drop；Host 端点切换（`Subscription{None}`）清空所有会话队列、控制队列与控制 drop 账本，UI 同步清 `host_queue_drops`/`host_control_drops` 与旧溢出 note/error；SSH 非订阅会话在 `ssh::sync` 切走/切回/重连时按 id 清 `host_queue_drops` 与 EventHub 会话队列；空且无 drop 的 SessionQueue 在 drain 时回收并同步修正轮转游标。
- 局部刷新：`poll` 仅在 `pending_dirty`/定时器/交互变化或数据版本变化时返回重绘；实际按数据版本 memo 的区域为日志视口、分栏副栏、SSH 终端网格；后台会话日志只推进缓冲版本，不再使活动日志失效。`dirty_bits`/`region_rev` 已删除，不再宣称未接入的侧栏/顶栏/状态栏 memo（P2 范围为主副栏日志行与 VT 网格，侧栏/顶栏/状态栏仍未 memo，留待后续）。`ProjectsList` 仅在启动/重连/创建后单次请求并保持 latch，响应只在列表变化时标脏，避免空闲每帧重绘。
- 后台 VT：vt100 解析与 SSH 终端字节/屏幕快照全部在 `vt.rs` 线程；后台只在取批/发布时短锁，解析与快照构建（含大尺寸 1000 列样式构建）在锁外完成；UI 只消费不可变 `VtSnapshot`（预分组样式 run），`take_new_snapshot` 使用 `try_lock`。UI 投递（`send_bytes`/`screen_snapshot`/`resize`）完全非阻塞，队列满时立即返回 false 并由调用方设置可见错误状态/重同步；无 5 秒等待。SSH `screen` 回放推进 VT epoch 并重建 worker/清旧命令，旧 epoch 在途结果作废。item 159 已整块移除串口工具按钮/弹层、串口 VT 终端与 raw 轮询（`Op::Read`/`Snapshot`/`Wait`/`Raw`、`serial.raw.read` 及串口 raw 后台解码）与烧录面板（`flash::toggle`、`serial.flash` 前端 RPC 链路）；日志视图的 `source:"flash"` 行与会话 presence 状态显示保留。
- 隐藏/最小化：`on_visibility` + `Tx::window_visible`；隐藏时继续收事件/解析/追加缓冲但不提交绘制，恢复时一次全量对齐重绘；隐藏期间队列溢出照常记账并在恢复后可见。
- 自适应到达率：`poll` 的到达率时间窗下限为 1/60s，避免相邻帧把 1 个事件算成 1000/s 的假尖峰。
- 隔离复跑：`SKYLIGHT_P1_METRICS=1` 输出 `P1_METRICS ...` 指标行；r2 复跑 fake Host headless `renders=27/240`（r1 返工 29/240，修复回环前 183/240），`projects.list=1`、`queue_drops=0/0`，静态场景 `renders=0`；证据与 R-F1/R-F2/非阻塞项逐条处置见 `../evidence/perf-p1/README.md`。

## P2 性能改造（2026-12-22）：主副栏共用行渲染管线（共享行渲染；非功能对等）

- 口径：主副栏只共用行渲染管线/行缓存（共享行渲染），**不是主副栏功能对等**：副栏仍限最新 ≤120 行、滚轮 no-op、SSH 副栏仍为占位「SSH 终端」。
- 共用行渲染管线（`rows.rs` + `display.rs::log_row_el`）：主日志与分栏副栏共用同一 `RowCache` 实例和同一行入口 `log_row_el`，行内容先经 `cached_content`（`RowContent`，主题无关；普通文本直接 `Rc::clone(&line.text)` 零拷贝，ANSI 颜色码/ESP 解析/折行高度只算一次）。`RowKey` 包含作用域、`ContentKey`（行 `identity`/hex/parse/wrap_cols）、`RowLineKey`（主日志 `seq`、副栏会话 `id`）、字体、时间/级别列、深浅主题、选中、搜索词；`RowCache` 为固定容量 O(1) LRU（哈希索引 + 侵入式双向链表，访问/替换/淘汰/retain 均 O(1)）：行元素 512、内容 4096；主题变化只清行元素保留内容，会话切换/清空/重置/pane-clear 清空全部。
- 虚拟行与 key：主日志 `log_viewport_inner` 改用 `virtual_rows_key_with`（key 回调 `emit_log_key` 输出 `log-{seq}`，栈缓冲无分配）并保留 `virtual_rows_append_only` / `virtual_rows_version(log_key_revision)` / `virtual_row_heights_version((parse_on, hex_view, wrap_cols, log_key_revision))` / `virtual_document_copy`；副栏 `split_pane_inner` 仍取最新 ≤120 行窗口，改用 `virtual_rows_key_with`（key 回调 `emit_split_key` 输出旧语义 `split-line-{会话}-{缓冲枚举下标}`），`virtual_rows_version(lines_revision)`，不再每帧构建全部 120 行。行根 key 由虚拟行运行时按回调写入（缓存行不内嵌 key）。
- 失效拓扑：`log_key_revision` 只在行身份拓扑变化时递增（活动日志溢出丢弃、reset/load/clear、pane-clear；普通 append 不递增），`SessionBuffer.lines_revision` 只在副栏行集合/顺序变化时递增（不随状态更新）；行高缓存版本同时包含 `parse_on`/`hex_view`/`log_wrap_cols`/`log_key_revision`，同长度重置/会话切换改变行文本后高度会重算；`begin_render_frame(dark)` 在主题切换时清行元素/VT 行缓存；`clear_log_row_cache` 在会话切换/清空/重置时清主副栏行缓存。旧 `SessionBuffer.revision` 已删除。
- 视图外壳 memo：保留 `memo("log", ...)`、`memo("split-pane-{id}", ...)`、`memo("ssh-vt-grid", ...)` 仅作为“输入未变则复用整棵视图外壳”的门卫；旧逐行 `memo(format!("log-row-{seq}"), ...)`、旧 `rendered_log_text`、旧 `log-extra` 分支、旧副栏直接循环 `text(line.text.to_string())` 已全部删除，行元素统一只经 `log_row_el`/`RowCache`（VT 只经 `vt_row`/`VtRowCache`）。
- 终端网格：`VtRun.text` 改为 `Arc<str>`（后台线程共享），`VtSnapshot` 在后台 `VtWorker` 生成时计算每行 FNV-1a 签名（颜色/反显/粗体/列宽/文本）；UI 线程 `vt_row(s, snapshot, r, t)` 以（代次、行号、列数、行签名、主题）查 `VtRowCache`（容量 2048），命中直接复用 El，未命中才 `build_vt_row`；代次变化清旧代次条目，主题变化清空；UI 线程不解析 VT 字节/屏幕。
- 副栏行为边界（A1 已修复，保持 Rune 基线交互）：为使 Rune 虚拟行拥有滚动视口，副栏 `split-log-{id}` 保留 `ScrollSpec{stick_bottom:false}` 视口（树中 `clips:true` + `split-rows-{id}` 包装），但在视口根部挂消耗型 `.on_wheel(|_: &mut State, _: WheelEvent, _: &mut Tx| true)`、`.overscroll_behavior(OverscrollBehavior::None)` 并清空 `.scroll_drag_pointer_kinds(...)`；无可见/可拖拽滚动条或新增交互。滚轮在副栏上为 no-op、不串滚，前 37 个可见行文本/颜色/字体/rect/key 与旧树逐一相等（`split-wheel` 脚本复跑可见副栏仍 `0..36`、主栏 `0..23` 不变）。口径：**旧 Electron 前端副栏按完整 visibleLines 自滚（`client-src/ui/terminal-view.js:951` + `log-view.js:691-710` + `panel-css.js:1003 .dsl-log{overflow:auto}`）；Rune 基线只显示最新 120 行且不滚，本 P2 保持 Rune 基线交互不变**。
- 指标与测试：`SKYLIGHT_P1_METRICS=1` 除既有 `P1_METRICS` 外追加 `P2_METRICS`（`log_rows=命中/未命中/总`、`main_rows`/`split_rows`、`content`、`log_cache_len=行/内容`、`log_evict`、`log_clears`、`row_theme_clears`、`vt_rows`/`ssh_rows`、`vt_len`/`vt_evict`/`vt_gen_purges`/`vt_theme_clears`）。新增 15 个 P2 单测（初版 12 + 返工 3：`split_wheel_is_consumed_and_keeps_visible_rows_unchanged`、`row_heights_version_includes_log_key_revision_for_same_length_reset`、`lru_map_refreshes_on_get_and_update_evicts_tail_in_constant_order`）覆盖内容投影等价、行缓存复用/选项隔离/O(1) LRU/主题/容量、副栏零拷贝/槽位平移复用、副栏滚轮消耗 no-op/无滚动条、主行高度版本/增量/搜索/选中/主题、VT 签名（颜色/光标/宽字符/alt screen）与 24×80 光标移动、400×1000 网格单行变化复用；当前树 158 passed / 0 failed / 1 ignored，构建 47 warnings（与基线相同）。
- 覆盖边界/未验证：本批只在 debug/headless 离屏（强制绘制）验证，不是 release/真实窗口/真机帧耗时；400×1000 大网格通过合成 `VtSnapshot` 单测验证，未在真实窗口 400×1000 尺寸运行；OS 剪贴板与真实鼠标未测（沿用脚本树比对）；ASCII-only 绘制按要求延期；侧栏/顶栏/状态栏未纳入 P2 视图 memo；过滤器浮层仍是本地草稿（不筛选行，既有行为），搜索只高亮不筛选；极端洪泛（400 行/s）已改 O(1) LRU 但受 headless 强制重绘与副栏整窗替换影响墙钟仍高于基线（返工实测 96.98s vs 62.05s、mean 541 vs 346ms），不宣称加速，见 `../evidence/perf-p2/README.md` 边界。完整前后数据、树对齐、双栏洪泛与未验项见 [`../evidence/perf-p2/README.md`](../evidence/perf-p2/README.md)。
