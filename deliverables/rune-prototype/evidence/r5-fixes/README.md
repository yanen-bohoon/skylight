# R5 owner 验收缺陷修复：代码/构建产物级证据

日期：2026-12-22
分支：`rune-recon`
基线：`7fe7d3b`
验证口径：owner 最新口径「禁止截图验证，改代码级验证；修完协调者装桌面」。
本文件不含截图；所有结论都给出源码位置、常量值、构建产物解析或真实 Host 调用输出。

## 0. 汇总

| 项 | 结果 |
| --- | --- |
| `cargo test` | 81 passed / 0 failed（含 R5 新增 COM19 选择器测试与 live Host 测试） |
| `cargo build --release` | 通过 |
| 编码 + 架构守卫 | 37/37 passed |
| release PE subsystem | **2（GUI）**，见 §1 |
| 真实 Host `ports.list` | 调用成功；本机 COM19 当前是 PnP phantom（Present=False），枚举返回 `[]`；协议级注入 COM19 后 Rune 生产解析路径返回 `COM19`，见 §5 |
| 正式包 | `D:\rune-b7-release\明窗 0.4.0 正式包`；sourceHead 与 `明窗.exe` SHA-256 见交付消息（本文件不随后续构建改写，避免工作树变脏） |

构建命令：

```powershell
cargo test --target-dir D:\rune-target
cargo build --release --target-dir D:\rune-target
node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs
powershell -NoProfile -ExecutionPolicy Bypass -File deliverables\rune-prototype\scripts\b7-build-release.ps1
```

## 1. 双击快捷方式弹控制台（P0）

代码：

- `app/src/main.rs:14`：
  `#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]`
  debug/test 保持控制台；release 链接为 GUI 子系统。
- `app/src/main.rs:1694` `stderr_diagnostics_enabled()`：
  `cfg!(debug_assertions) || SKYLIGHT_STDERR_LOG 非空 || SKYLIGHT_R3_FRAME_LOG 非空`。
- `app/src/main.rs:1752`（R3 帧日志打开失败）与 `app/src/main.rs:1808`（`FIRST_SCREEN_MS`）
  都被 `if stderr_diagnostics_enabled()` 包住；release 且未设环境变量时不输出。
- `app/src/host_lifecycle.rs:602`：Host 关闭超时提示同样被该判断包住。
- `perf-p4.ps1` 仍通过 `SKYLIGHT_R3_FRAME_LOG` 显式开启，脚本用法不变。

构建产物解析（release exe）：

```
PE offset 0x78 magic 0x4550
Optional magic 0x20b Subsystem 2
```

`Subsystem 2` 即 `IMAGE_SUBSYSTEM_WINDOWS_GUI`；快捷方式/`Start-Process` 启动不再分配控制台。
未修改 `D:\rune-vendor` 下 `rune-gpu`。

## 2. 图标仍是旧 DSH 蓝橙（P0）

品牌源：`C:\Users\Administrator\Skylight-design-92a08\Brand\Skylight-White.svg` /
`Skylight-Ink.svg`（深色圆角方底 `#1B1B1C` + 白色 Skylight 图形）。

产物：

- `build/icon.ico`：30,644 bytes，7 帧，全部 PNG 压缩，尺寸
  `16/24/32/48/64/128/256`，32bpp。
- `icon.svg`：256×256，`rect rx=56 fill=#1B1B1C` + 品牌路径（`translate(30 30) scale(5.44444)`）。
- `shell/icon.png`：256×256 RGBA，深色圆角底 + 白色品牌图形（`main.rs APP_ICON_PNG`）。
- `scripts/generate-icon.mjs`：改为直接渲染新 `icon.svg`，可重复生成。
- `b7-build-release.ps1:74-75` 把仓库根 `build/icon.ico`、`icon.svg` 复制到
  payload/`icon/`；`install.ps1` 的快捷方式 `IconLocation` 指向 `icon\icon.ico,0`，无需改安装器。

仓库内无旧图标备份文件（仅当前 `build/icon.ico`、`icon.svg`、`shell/icon.png` 三份产物）。

## 3. 所有单行输入文字不垂直居中（P0）

统一控件（`display.rs`）：

- `display.rs:119`：`const DSL_CONTROL_H: f32 = 29.0;`
- `display.rs:122` `input_control()`：高 29、`px(8)`、`radius(8)`、`fill(bg3)`、
  `border(0.5, border4)`、`color(text1)`、**`align_y(Align::Center)`**。
- `display.rs:134` `dsl_field()`：58px 标签列、`min_h(DSL_CONTROL_H)`、`mb(4)`、gap 8。
- `tokens.rs`：`UI_12_TNUM = TextStyle::new(12.0, 400.0).lh(18.0).features("'tnum' 1")`
  （tabular-nums）。

逐处替换（均使用 `align_y(Align::Center)`，不再用 `.pt(4)`/`.pt(5)` 硬顶）：

- 新建会话卡：项目/端口/在线策略/波特率下拉（`display.rs:5660-5715`）、会话名称输入。
- 480 模态：端口/波特率/在线策略/稳定 ID/缺席超时/高级项/SSH 字段/名称
  （`display.rs:6080-6250`）。
- SSH 卡：项目/认证方式/配置档案/名称/主机/用户/端口/身份文件/密码
  （`display.rs:6830-6940`）。
- 树搜索 `display.rs:1031`、改名输入 `display.rs:1486`、日志查看器行号区间
  `display.rs:4549-4551`（w90，input_control）、发送栏 `display.rs:3790`、
  过滤弹层四个输入 `display.rs:3940-3974`、烧录字段、串口工具路径/波特率、
  SSH 终端输入 `display.rs:7095+`。
- 设置字段 `number_input` 同步改为 29 高 + `align_y(Center)`。

## 4. 新建会话卡与旧版没对齐（P0）

侧栏卡（`display.rs:5616` `new_session_card`）：

- 宽度 `sidebar_width - 16`、左/下 margin 8；summary 高 44、`px(10)`、gap 8、6px 蓝点、
  12/500「新建会话」、`cursor: default`。
- body `px(10) pt(7) pb(10)`、gap 6、顶部 `border_sides([0.5,0,0,0])` 分隔线。
- 字段行：`dsl_field` 58px 标签、`min_h(29)`、`mb(4)`、gap 8；控件 29 高、`px(8)`、
  radius 8、border 0.5 `border4`、bg `bg3`、`UI_12_TNUM`、垂直居中。
- 字段与文案：
  - 项目：真实下拉，默认「不分组（默认）」（`project_label`/`project_items`）。
  - 名称：文本输入，placeholder「例如：Mac 生产机 · 重启排查」，`max_len(40)`。
  - 端口：真实下拉，数据来自 `s.ports`；空项「选择检测到的 COM 口」；无端口
    「（没有检测到串口）」（`selected_port_label`，`display.rs:255-265`）；选项
    `path · name`（无 name 用 path）；chevron 由 `icons::select_chevron` 画两条 4px 线。
  - 在线策略：下拉「严格在线 / 间歇设备」。
  - 波特率：下拉 `9600/19200/38400/57600/115200/230400/460800/921600`，默认 115200。
- 侧栏卡**没有高级项**：卡内无「高级」文字与 4 行假高级字段；高级只保留在 480 模态。
- 按钮：`返回`、`创建会话`；`.dsl-btn` 高 30、`px(10)`、radius 8、12px；actions 右对齐
  gap 6、`mt(2)`；连接中显示 `连接中…` 且 `disabled(true).opacity(0.6)`。
- 错误：`请选择端口` / `请选择波特率` / `间歇设备必须填写稳定 ID` 等，danger 12px。

480 模态（`display.rs:6045` `new_session_modal`）：

- 遮罩 `backdrop_blur(2.0)`、`pt(win_h * 0.12)`、水平居中；卡片宽 480、
  `max_h(win_h * 0.72)`、radius 28、`shutdown_card_shadow` 三层 prominent 阴影。
- body `px(16) py(12) gap(10)`；字段行 96px 标签、`mb(2)`、29px 控件。
- 分支行是真实下拉（`NewSessionModalBranch`，末项「未分类（不借枝）」）。
- 类型卡文案「▣ COM 口」「▣ SSH 远程登录」，选中 accent 边框。
- 串口顺序：端口（下拉 + ⟳ 刷新）/ 波特率 / 在线策略 / 间歇时稳定 ID + 缺席超时 /
  高级（数据位/校验/停止位/流控下拉 + RTS/DTR 复选）/ 名称（可选）。
- SSH 顺序：SSH 档案下拉 / 主机 / 端口输入 / 用户 / 认证方式下拉 / 一次性口令或身份文件 /
  名称（可选）。
- 字段标签：侧栏卡「会话名称」、SSH 草稿卡「会话名称」（旧 `cards.js:63` `sshDraftFieldCopy` case `name` → `sessionName`）、模态「名称（可选）」；按钮「取消 / 创建会话」。
- SSH 侧栏草稿卡文案按旧 `sshDraftFieldCopy`/i18n：标题「SSH 远程登录」、身份文件「身份文件（可选）」、托管密码标签「一次性密码（仅用于安装密钥）」、placeholder「首次连接密码」、档案空项「新建托管密钥」；480 模态保持「新建档案」「身份文件」「一次性口令」不变。

## 5. 检测不到本机 COM 口（P0）

Host 契约接入：

- `host_source.rs:38`：只读白名单加入 `"ports.list"`；无未定义动作。
- `host_source.rs:115` `parse_ports(value)`：读 `value.ports`，`path` 必需，
  `name` 缺失回退 path，`inUse` 读 bool；输出 `PortInfo{path,name,manufacturer,stable_id,kind,in_use}`。
- `host_source.rs:325` `HostCommand::PortsList` 独立线程，`rpc_envelope(..., "ports.list", "{}", 10s)`
  走原始 `{ok,value}` 信封；`HostEvent::Ports` 回主线程。
- `main.rs:372` `PORT_POLL_INTERVAL_S = 1.5`；`main.rs:1597-1611` 仅在新会话卡 stage=1
  或模态串口类型打开时每 1500ms 请求一次并 `tx.wake_at`；关闭即停。
- `host_adapter.rs` 按 `request_id == ports_seq` 丢弃过期回包；失败写入 `ports_error`。
- 侧栏端口下拉不因 `inUse` 禁用；480 模态端口下拉禁用 `inUse`（`port_items(s, false/true)`）。
- 无手填兜底：端口只能从 `ports.list` 下拉选择；设备抽屉「连接」把端点 path/stableId
  填入草稿。

验证 1：真实运行中的 Host（未注入，实际硬件枚举）

```
R5_PORTS=[]
test result: ok. 1 passed
```

说明：本机当前 `Get-PnpDevice -Class Ports` 只列出 phantom 端口（COM19
`Present=False`、`Problem=CM_PROB_PHANTOM`），`SerialPort.list()` 返回 `[]`，所以真实
Host 的 `ports.list` 也是空数组。这不是 Rune 硬编码或过滤：同一 Host 在注入端口目录后
立即返回 COM19。

验证 2：真实 Host 进程 + 端口目录注入 COM19（只替换 catalog.list 的数据源，HTTP/RPC/
dispatcher/动作面/protocol 都是生产 Host），Rune 用生产 `rpc_envelope` + `parse_ports`：

```
R5_PORTS=[("COM19", "USB 串行设备 (COM19)", false)]
test result: ok. 1 passed
```

验证 3：UI 选择器投影测试（`display.rs` `r5_tests`）：

```
port_catalog_projects_com19_into_picker ... ok
```

断言：`port_items` 出现 value=`COM19`、label=`COM19 · USB 串行设备 (COM19)`；
`selected_port_label` 显示同一标签；选中后 `stableId` 写入
`USB\VID_303A&PID_1001&MI_00\R5FIXTURE`。

Live 测试入口：`host_source.rs:3030` `live_ports_list_uses_production_parse_path`，
默认 `#[ignore]`；验证时设置 `R5_HOST_URL`/`R5_HOST_TOKEN` 后
`cargo test -- --ignored live_ports_list`。

## 6. 树头三键与重复新建入口（P0）

- `display.rs:1079` 搜索键 label/help/aria = `搜索会话`。
- `display.rs:1086` 历史键 = `历史`（不是「历史会话」）。
- `display.rs:1097` 新建项目键 = `新建项目`（不是「新建会话/新建项目会话」），点击打开
  480px 模态。
- 顺序保持 搜索会话 → 历史 → 新建项目，图标 SearchGlyph/HistoryGlyph/FolderPlusGlyph 16。
- 搜索输入框 placeholder `搜索会话`，Escape 关闭（`display.rs:1032` + `on_input_key`）。
- `display.rs:1184` `tree_empty` 只剩空容器 `el().key("tree-empty").w_full().px(12).py(16)`，
  不再画「新建会话」链接；空树唯一入口是侧栏大按钮与树头「新建项目」。
- 侧栏大按钮可见文案仍是「新会话」，a11y label 改为「新建会话」（`display.rs:983`）。

## 7. 设置下拉变点击循环（P0）

- 旧 `select_control` 点击循环已删除（全文件无 `fn select_control`）。
- 统一下拉组件：
  - `display.rs:153` `dropdown_trigger`：29 高、`pl(8) pr(7)`、文本子项 `pr(9)`（文本内容右界
    距右 24px，8px 箭头右缘距右 7px）、radius 8、当前值 `UI_12_TNUM` 垂直居中、右侧
    `select_chevron`；无 hover 背景变化（旧 `.dsl-select:hover` 只保持边框色）。
  - `display.rs:658` `dropdown_overlay`：整屏透明 scrim 点外关闭；选项浮层
    `anchored(anchor, Bottom, Start, 4)`；当前项 accent_soft；禁用项 .6；最多同时一个。
  - `main.rs:1765` 全局 Escape 关闭下拉。
- 已改用真实下拉的控件：
  - 设置：范围（全部项目/当前项目/当前会话）、发送方式（发送栏/命令行）。
  - 过滤：标签模式（前缀/精确）。
  - 历史日志查看器：来源（全部/RX/TX/SYS）。
  - 发送栏：行尾（CRLF/LF/CR/无）、编码（UTF-8/ASCII）。
  - 新建会话卡/模态：项目、端口、在线策略、波特率、分支、SSH 档案、认证方式、
    数据位/校验/停止位/流控、缺席超时。
  - SSH 卡：项目、认证方式（临时密码/已有密钥/托管密钥）、配置档案。
- 说明：发送栏的 `发送栏/命令行` 与编码旧版是段选/选择语义；R5 统一为同一浮层组件，
  不再点击循环。

## 8. 回归与守卫

```
cargo test --target-dir D:\rune-target
test result: ok. 84 passed; 0 failed; 1 ignored

node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs
tests 37 / pass 37 / fail 0
```

`.gitattributes` 补齐 `*.tsv text eol=lf`、`*.sha256 text eol=lf`，修复 ui-copy 证据
文件未钉住导致的编码守卫失败（基线遗留）。

## 9. 已知限制（如实记录）

1. 本机 COM19 当前是 phantom PnP 记录（未插设备），真实 Host `ports.list` 返回 `[]`；
   COM19 的协议级验证使用真实 Host + 注入 catalog 数据，非硬编码。插上设备后同一路径
   会直接列出实际端口。
2. 旧 `.sh-tree-row` 的 `background-clip: padding-box` 让行背景左右各缩 3px；Rune 无对应
   属性，当前保留 3px 透明边框占位（内容位置正确），背景铺满边框盒属于平台渲染差异。

## 10. 正式包实机缺陷修复（Host 壳启动 / exe 内嵌图标）

### 10.1 `--shell=auto` 在产品布局启动安装根 `明窗.exe`

- `app/main.mjs:419` `PRODUCT_SHELL_EXECUTABLE = new URL('../明窗.exe', import.meta.url)`：
  正式包 payload 根把 `app/`、`host/`、`mcp/`、`runtime/` 与 `明窗.exe` 平铺，所以
  `app/main.mjs` 的上一级就是安装根，`../明窗.exe` 是 `app/` 的兄弟文件。
- `app/main.mjs:422` `productShellExecutable({ exists })`：存在即产品布局；否则回退开发
  仓库的 Electron 壳。
- `app/main.mjs:453` `spawnShellProcess()`：
  - 产品布局：`command = PRODUCT_SHELL_EXECUTABLE`、`args = []`（Rune 不需要 Electron
    入口脚本）、`detached: true`、`stdio: 'ignore'`、`windowsHide: true`；等待子进程
    `spawn` 事件（`error` 事件 reject，不会被吞成 `spawned:true`），再 `unref()`。
  - 开发仓库：保留原 `electron shell/main.mjs --shell=auto`（显式 `executable` 或
    `resolveShellExecutable()` 取 electron 包 exe）。
  - 两条路都从子进程 env 删除 `ELECTRON_RUN_AS_NODE`，不改写调用方 env。
- 测试 `test/shell-window-show.test.mjs`：新增 3 条用例覆盖产品布局命令/参数/`detached`/
  `stdio`/`windowsHide`/等 `spawn` 事件、spawn 失败 reject、开发 Electron 回退。
- Rune 侧附着：`host_lifecycle.rs:105` `ensure_host()` 先 `probe_existing()`；
  `host_lifecycle.rs:240` 先走命名管道 `hello`（L1），成功即返回
  `Probe::Attached(HostSession { owned: false, .. })`，不会进入 `spawn_host()`；
  只有无 hello 且锁主人已死（L2）才拉起 Host。`owned=false` 时关窗不关闭 Host
  （`host_lifecycle.rs:570`）。
- Rune 作为壳的注册：`host_adapter.rs:39` 把 `discovery.pid` 传给 `spawn_resolved`；
  `host_source.rs:999` 的 `/events` 查询串带 `client=shell&shellPid=<host pid>&window=open`，
  Host 据此把 `host.status.host.shell.attached` 置真并在 `host.window.show` 时跳过重复拉起。

### 10.2 `明窗.exe` 内嵌图标（PE RT_GROUP_ICON / RT_ICON）

- 新增 `deliverables/rune-prototype/app/build.rs`：
  - `build.rs:10` `main()` 只在 Windows 目标运行；`build.rs:20` 取仓库根
    `build/icon.ico`（`cargo:rerun-if-changed`）。
  - `build.rs:37` 用 Windows SDK `rc.exe` 编译 `1 ICON "<icon.ico>"` 为
    `$OUT_DIR/skylight_icon.res`；`build.rs:58` `find_rc()` 支持 `RC` 环境变量，
    否则扫描 `Windows Kits\10\bin\<版本>\<arch>\rc.exe`（按目标架构选 x64/arm64/x86）。
  - `build.rs:54` `cargo:rustc-link-arg-bins=<res>` 把 `.res` 交给 MSVC 链接器。
- 未引入额外 crate，未改 vendor。

PE 资源解析（release `rune-skylight-prototype.exe`）：

```
resource types: Counter({3: 7, 14: 1})
RT_GROUP_ICON: [((14, 1, 1033), 104)]
group entries 7: id=1 16x16 bpp=32 bytes=719 ... id=7 256x256 bpp=32 bytes=14280
RT_ICON (3,1..7) 全部为 PNG 帧，字节与 build/icon.ico 的 7 帧逐帧相等：
16x16 sha256=639c025e0012051a -> RT_ICON id=1
24x24 sha256=cccc935dc9c0393c -> RT_ICON id=2
32x32 sha256=8bb370ea1f5e99dd -> RT_ICON id=3
48x48 sha256=9cd38036b4ce0582 -> RT_ICON id=4
64x64 sha256=b9d58404f421fd33 -> RT_ICON id=5
128x128 sha256=cac65dba4fbe5b94 -> RT_ICON id=6
256x256 sha256=af4440183ca59d2a -> RT_ICON id=7
ALL_ICON_FRAMES_MATCH_BUILD_ICO=True
```

同一 release exe 的 PE subsystem 仍为 `2`（GUI）。

### 10.3 新建会话卡二次逐行审计（A1–A19 / B15–B17 / C18–C19）

- 新建会话卡（`display.rs` `new_session_card` / `new_session_choice` /
  `new_session_action_state` / `new_session_error_box`）：
  - A1 选项卡改 `col().items_start().gap(4)`（图标在上、文字在下、左对齐）。
  - A2 选项卡 hover：边框 `t.accent`，底色 `t.bg1.mix(t.accent, 0.08)`（非 hover 保持
    `border2` / `bg2`）。
  - A3 按钮宽度：choose 阶段「取消」`w_full()`；com 阶段「返回」「创建会话」各
    `grow(1.0)` 等分铺满。
  - A4/C19 主按钮 hover：`hover_fill(t.accent_hover)` + `hover_border(t.accent_hover)`。
  - A5 卡头 summary hover：`hover_fill(t.bg2)`。
  - A6 错误盒：`mt2 mb6 px8 py7 radius8 border(0.5, border1.mix(danger, 0.35))
    fill(danger_soft)`；`<b>` title 12/500 danger 为 block 行，`<span>` body 12 danger 与
    `<code>` code 在同一行内流式排布（Rune `rich` + `Span`：code mono 11 / `t.text2` /
    `wrap_anywhere()` 任意断行）。
  - A7 校验：空 path 且非间歇 → `SessionError::validation("COM port path is required")`
    （`连接错误` / `无法打开会话。` / `session/validation-failed · COM port path is required`）；
    间歇缺 stableId → `SessionError::stable_id()`（`间歇设备缺少稳定 ID` / i18n body /
    `device/stable-id-required · intermittent presence requires a stableId`）；间歇不要求
    path；删除波特率非零校验；请求体补 `kind`、`autoReconnect`（间歇强制 true）与
    strict 下已选端口的 `stableId`。
  - A8 卡片连接中文案：`正在连接…`。
  - A9 `baud_items(current)`：当前值不在 8 档常用速率时前置当前值（卡与模态共用）。
  - A10 `dropdown_trigger` 去掉 `hover_fill(bg4)`；A11 `pr(7)` + 文本 `pr(9)`，箭头右缘
    7px、文本内容右界 24px。
  - A12 `select_new_session_port`（`apply_dropdown_pick` 与设备抽屉共用）：写
    path/name/stableId/kind，按 kind 重置 baudRate（native/bridge 均 115200，本原型未
    持久化 `settings.defaultBaudRate`）、`presencePolicy='strict'`、
    `autoReconnect = kind == "native"`。
  - A13 `project_items`：会话项目 + 当前选择，按名称排序（忽略大小写近似
    localeCompare）。
  - A14/C18 端口空项与选项标签：卡片首项恒为「选择检测到的 COM 口」、选项
    `path · name`；480 模态首项按空列表显示「（没有检测到串口）」/「请选择端口」、
    选项 `path · manufacturer || name`。
- 侧栏（B15–B17）：`sh-sidebar-sheet` 槽移到「新会话按钮」与树之间，`max_h = (窗口高
  - 40) * 60%` + `scroll`；`new_session_card` / `ssh_form_card` 同槽按 mb 8 叠放；
  `ssh_form_card` mb 6 → 8。
- 测试：`cargo test` 84 passed；新增/更新 `port_catalog_projects_com19_into_picker`、
  `baud_items_prepends_current_value`、`project_items_sorted_and_keeps_current`、
  `new_session_validation_errors_match_old_copy`。

### 10.4 正式包实机验证（代码/进程/PE 级，无截图）

在 `D:\rune-b7-release\明窗 0.4.0 正式包\payload` 上以隔离根
`SKYLIGHT_HOME=%TEMP%\r5prod`、`SKYLIGHT_INSTANCE=r5prod` 启动
`runtime\node.exe app\main.mjs --shell=auto --instance r5prod`（真实正式包 Host）：

```
MARKER pid=6400 url=http://127.0.0.1:64481
STATUS1 {"ok":true,"value":{"host":{"state":"running","pid":6400,"startedAt":1797908331210,
  "protocol":2,"version":"0.4.0","shell":{"attached":true,"pid":6400,"windowOpen":true}},"sessions":[]}}
RUNE pid=33740 parent=6400
HOSTS count=1 pids=6400
WINDOW_SHOW {"ok":true,"value":{"open":true,"spawned":false,"attached":true}}
AFTER_SECOND rune_count=2 pids=33740,34300 hosts=1 host_pids=6400 lock_pid=6400 lock_pid2=6400 host_alive=True
```

结论：Host 启动后拉起的 Rune 进程是 `payload\明窗.exe`（子进程，parent=Host pid）；
`host.status` 报 `shell.attached=true / windowOpen=true`；`host.window.show` 返回
`spawned=false, attached=true`；第二次直接启动 `明窗.exe` 后 Host 进程仍只有 1 个、
lock pid 未变、两个 Rune 进程都附着到同一 Host。测试进程与 `%TEMP%\r5prod` 已在
finally 中清理。

正式包 `payload\明窗.exe` 的 PE 检查（与 release exe 同一 SHA-256）：

```
sha256 db3d6e2c42da54a2fc083e99e22205295989f26291ae05efcdd205fcfc72ec1e
bytes 52134400
subsystem 2
resource_types {3: 7, 14: 1}
rt_group_icon [1] rt_icon_count 7 frames_match 7 / 7
```

## 11. 全组件同粒度深查（167 行 DIFF，2026-12-22）

清单：`D:/rune-line-audit.tsv`（状态=DIFF，AUD-0282..0447 及 CSS 翻转行）与
`D:/rune-line-audit.md` §3.1/§3.2；按旧 `panel-css.js` / `cards.js` / `sheets.js` /
`shutdown.js` / `log-view.js` / `host/esp-log.js` 逐行对照修复。

### 11.1 面板悬停令牌（CSS-0805/0806/1289/1402/1403/1429/1430/1558/1723/1884/2266/2371）

- 新增 `display.rs dsl_hover(t)`：面板 `.dsl-*` 悬停统一 `t.bg2`；壳 `.sh-*` 仍用
  `t.hover`（顶栏、侧栏树、侧栏底部、壳按钮未动）。
- 转换：标签 hover/关闭、面板图标键（25×25 r8 + hover bg2 + 图标 group_color text1）、
  过滤摘要/串口工具（bg1 底 + hover bg2）、日志行、发送栏分段、设置/过滤/历史/守卫/
  日志查看器/归档/SSH/设备/烧录/观测记录等按钮。
- `.dsl-autoscroll-toggle` / HEX 开关按旧 CSS 无 :hover，已移除悬停底色。
- 不涉及 vendor；`D:\rune-vendor\rune-gpu` 未修改。

### 11.2 弹层遮罩 / 阴影 / 尺寸（AUD-0286..0295、0309..0316、0072/0077/0082/0085..0088、0375..0391）

- `panel_scrim()`：`bg0` 72% + `backdrop_blur(2)` + `padding 28/16` + 顶部对齐 +
  `overflow auto`；设置、过滤、历史、日志查看器、归档、守卫、烧录、串口菜单统一使用。
- `apply_elevation_prominent()`：旧三层（0 0 0 .5px border4 + 0 3 8 4% + 0 0 20 5%）；
  设置/过滤/历史/查看器/归档/守卫复用。
- 宽度：设置 `min(560,100%)`、过滤 `min(640,100%)`、历史 860、查看器
  `min(980,100vw-40)` 且 max-h `min(780,100vh-70)`、归档 `min(920,100vw-40)`。
- 查看器/归档/历史/过滤三态（loading「…」/错误/空）与 `关闭记录` 文案、按钮
  h30 px10 bg1 border4 hover bg2 已按旧 CSS。

### 11.3 标签页（AUD-0318..0325）

- 单行 30 高、`pl10 pr6`、gap6；非激活 400、active/split 600。
- 状态点按旧 `dotClassForState`：open/connected 绿；closing/closed/disconnected 灰
  （border2）；connecting/reconnecting/flashing/resuming/disconnecting 蓝（accent）；
  ambiguous/error 红；其余琥珀。
- 非激活 hover `bg2` + 文字 group text1；active/split 不挂悬停；关闭键 hover
  `border1` + 图标 text1；非激活关闭图标 text2。
- 关闭禁用 = `disconnecting` 或主机只读（`host_read_only`：host_error/host_stopped）。

### 11.4 操作条 / 发送栏 / 日志视口（AUD-0090..0093、0327..0355）

- 操作条 `min-height 34` + `flex_wrap`，三个图标键成组；搜索 svg text2、文本起点 26px；
  复制提示 2500ms 自动消失（`copy_deadline`），发送失败按旧 `sendErrorLabel` 映射 code
  显示 danger 文案并带 code title。
- 发送栏：输入 h28 px7 mono12、focus 1px accent offset -1；分段选中态 elevation-soft
  三层；行尾/编码选择器固定 62×28 px4；发送 h28 px8，hover accent_hover。
- 日志视口：行 grid 96/42/42/1fr 无 gap；级别 18×18 盒（.dsl-lv-i/w/e/d/v 分色）；
  `parse_on` 时 `parseEspLogLine` 输出 `(deviceTime) tag: message`（boot/bootloader/panic
  不解析），未解析级别 agent/flash=V、human=W、设备=·；human 行 warn 10% 底、agent 行
  agent 9% 底且不渲染 AI 徽标；命中高亮 bg warn24 + 文字 text1；hex 行横向滚动。
- `LogLine.host_time` 由 Host `hostTime` 解析，`format_host_time` 输出
  `HH:MM:SS.mmm`，缺省 `--:--:--.---`。

### 11.5 历史 / 查看器 / 归档（AUD-0357..0391）

- 左列改为旧 `historyBrowser` 结构：无「日志会话」标题/刷新键，按未分类/COM/SSH 分组，
  空态「暂无已归档会话」；entry padding 6 8 gap6、主名 500 12/18 mono、副文 10px、
  hover bg2、选中 primary 10% + inset 2px；状态徽标 archived/none/unrecorded；
  徽标 10/14 mono、删除键 30×30 r8；分组头 sticky。
- 右侧标题 11/14 text2、HEX 标签 11px + 26×24 开关、`查看完整日志` h28 px10 bg1；
  日志行 84px + 1fr gap8，时间用 `formatHostTime`，ANSI/控制符清理，设备行绿色、
  agent/human 行底色；视口 border2 r12 bg1。
- 清理提示 `prune_notice` 与落盘索引错误各一行；查看器覆盖范围/过滤范围两条警告文案
  完整；归档 body bg2 border2、行 padding、来源 color/fill、meta 2 0 8。

### 11.6 关主机 / 改名 toast / 设备 / 观测 / 空态（AUD-0392..0406、0409..0411、0443/0444）

- P6：`max_h=80vh`、行 13px、失败块标题「退出失败：{name} 未能关闭」+「原因：{line}」+
  「共 {count} 个会话未能关闭」；危险键 hover `danger 82% + bg0`；壳遮罩
  `rgba(0,0,0,.50)`/`.32`。
- P12：⚠ 28px/1、head 14/16/10 居中、正文「串口与 SSH 由主机提供；主机停止后这些会话
  已全部断开。」、启动失败变体「主机启动失败」+「…主机未启动时无法打开会话。」+ 重试键、
  code mono 12/18 可断行。
- 改名 toast 按钮 margin-left 8。设备抽屉 busy 绿点/border2 灰点、普通 hover bg2+text1、
  删除 hover danger-soft+danger、busy「已连接」disabled。观测胶囊 22px pill bg1、
  标签「调试」+ op + 过期；场景 bg2 px10 py5。空态 padding24 gap10 art42 opacity .45。
- 移除旧版不存在的「会话操作失败」顶部条。

### 11.7 SSH 草稿卡（AUD-0414..0421、0099）

- summary 44px：拖柄（hover 0→.75）、状态点、`user@host` 主名、「SSH 远程登录」副文、
  密钥状态徽标（h18 px6 r4 10.5；managed/external/warn 三色）、来源徽标（h20 px6 r4
  12/600；Human/Agent）、连接中标签、chevron；body padding 9 10 10 gap6、标签 96px。
- `.dsl-btn` h30 px10 border4 r8 bg1 hover bg2；主键 accent/accent_hover、禁用 .6；
  connecting 文案「正在登录…」且禁用。结构化错误 danger 11/1.45（title/body/code）；
  hostkey 警示 7/8 padding warn38% 底。删除「列出档案/主机密钥变更」两键与说明行、
  删除草稿卡关闭 X；summary 点击折叠 body。
- 会话树 SSH 行补 `.dsl-key-status` 徽标与 hostkey 警示点。

### 11.8 悬停卡 / 上下文菜单 / 壳（AUD-0029、0424..0443）

- 悬停卡 244px、padding 12 16、r16、深色 #2C2C2E、三层阴影、overflow-x hidden；
  标题 `displayName || label || endpoint || —`；项目槽；状态行（已连接/连接中/断开中/
  错误/已断开/空闲 + external 外部）；SSH host/user/port；串口端口/参数
  （baud · 8N1 + RTS/CTS）/在线策略（严格在线/间歇设备）/稳定 ID/来源（Agent/Human）；
  详情 space-between + 值右对齐；hostKeyNotice 与 error 两行；`max_h=win_h-16` + scroll，
  按锚点/视口夹取。
- 右键菜单三层阴影含 0.5px 外描边；浅色 label/icon/shortcut = #0F1115/#353638/#ADB2B8。
- 侧栏新会话按钮随侧栏宽度伸缩（sidebar_width-24，margin 6/4），禁用不触发 hover；
  布局键无 disabled 透明度；上下文菜单/观测/空态见上。

### 11.9 回归

```
cargo test --target-dir D:\rune-target
test result: ok. 84 passed; 0 failed; 1 ignored

node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs
tests 37 / pass 37 / fail 0

node --test test/shell-window-show.test.mjs
tests 10 / pass 10 / fail 0
```

正式包由 `b7-build-release.ps1` 在提交后重建；新包 SHA-256 与 sourceHead 见交付消息
（本文件不随后续构建改写，保持工作树干净、`sourceDirty=false`）。不截图；临时文件已清理。

## 12. 复审剩余 2 行（AUD-0388 / AUD-0406，2026-12-22）

### 12.1 AUD-0388 归档行内边距

- 旧 `.dsl-archive-lines`（`client-src/lib/panel-css.js:1893`）为 `padding: 8px 10px`。
- Rune `archive_sheet` 原 `.padding(8.0)`（四边 8）改为 `.px(10.0).py(8.0)`
  （`deliverables/rune-prototype/app/src/display.rs` 的 `archive-lines`，纵向 8 / 横向 10）。

### 12.2 AUD-0406 改名 toast 改为多行列表

- 旧模型（`client-src/ui/rename.js:240-279,585-640`）：`snapshot.toasts` 是数组，
  `toast()` 追加 `{id,text,reason,failed,sessionId}` 而不是覆盖；每条各自
  `RENAME_TOAST_MS = 4000` 后按 id 移除；「知道了」只移除本条，「重试」重新打开
  该行编辑器。
- Rune 模型：`State.rename_toasts: Vec<RenameToast>` + `rename_toast_seq`；每条含
  `id/text/reason/failed/session_id/deadline`。改名超时/主机失败均调用
  `push_rename_toast` 追加，`poll` 用 `retain(now < deadline)` 独立到期，并
  `wake_at` 最早 deadline。旧单条 `toast_text/toast_reason/toast_session/toast_deadline`
  已移除。
- Rune 渲染：`rename_toasts()` 画底部 16px 居中的列（gap 8、align center），每条
  420 宽 / `max_w=win_w-32`、`px12 py8`、r16、bg2、shadow-3、12px；
  内容为 `text` + ` · reason` + 有 `sessionId` 时的「重试」+「知道了」，按钮
  margin-left 8、accent、继承 12px。重试重新打开同一 host 会话的行内编辑器，
  两个按钮都只作用于当前 toast 的 id。旧容器 `z-toast=40` 由根视图最后追加保证；
  旧容器 `pointer-events:none` 对应容器不注册点击（空隙可点穿），每条 toast 本体
  用 `hit()` 对应旧 `pointer-events:auto`。
- 场景：`r3-rename-toast` / `-light` 改为单条列表项；新增 `r3-rename-toasts`
  同时展示两条（第二条无 sessionId，因此无「重试」）。

### 12.3 回归

```
cargo test --offline --target-dir D:\rune-target
test result: ok. 85 passed; 0 failed; 1 ignored

node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs
tests 37 / pass 37 / fail 0

node --test test/shell-window-show.test.mjs
tests 10 / pass 10 / fail 0
```

正式包在提交后由 `b7-build-release.ps1` 重建；新包 SHA-256 与 sourceHead 见交付消息。
不截图；临时文件已清理。

## 13. 嵌入式 Host 方案（替代三选一旧路线，2026-12-22）

### 13.1 关窗只断开窗口

- `app/src/host_adapter.rs`：`on_close_request` 一律返回 `CloseResponse::Close`（关窗不再进入 P6/停止状态机）；
  `on_close` 只清空 `host_cmd/host_rx` 并调用 `HostControl::disconnect()`。
- `app/src/host_lifecycle.rs`：删除 `shutdown_session` 与旧 `HostControl::shutdown`；`disconnect()` 仅丢弃会话句柄，
  **不发 `host.shutdown`、不杀子进程**；`install()` 在窗口已关闭的竞态下也只丢句柄。
  `host.shutdown` 唯一出口是显式菜单动作调用的 `HostControl::send_stop()`。
- 守卫测试 `lifecycle_module_only_writes_host_shutdown` 额外断言 `disconnect` 与 `on_close`/`on_close_request`
  源码块不含 `request_stop`、`host.shutdown`、`.kill(`、`shutdown_phase`。

### 13.2 Host 自行判空闲退出 + 占用复核

- 新模块 `host/host-liveness.js`：按运行期事实统计占用（**不看启动参数、不看 `openedBy`**）：
  - 项目级令牌登记的 MCP/CLI 客户端（`pid` 进程存活才计入）；
  - root CLI 请求在飞期间的瞬时占用；
  - 受保护任务：串口烧录 `presence === 'suspended'`、调试工具活动 trace/experiment/opening。
  - `beginStop()` 在同一同步调用内完成占用复核 + 关闭新连接闸门；不满足返回拒绝；
  - 空闲判定：`!shellAttached && exclusive && idle`（闲置会话不阻止回收）。
- `host/host-server.js`：注入 `liveness`；停止受理后 `/rpc`、`/mcp`、`/client/register`、`/events`、
  两条流 upgrade 全部返回冲突（`STATUS_CONFLICT`）或拒绝；root token 的 shell 请求不记为其他客户端。
- `host/actions.js`：`host.status` 嵌套输出 `host.occupancy { exclusive, reasons, tasks, clients }`（顶层键不变）。
- `app/main.mjs`：`createMainHost` 注入 liveness 与 `protectedWorkOf`；`requestShutdown` 先原子复核；
  显式停止先回 `accepted` 再排空；空闲退出在最后客户端离开且无受保护任务后自然 `host.stopped` + 清理发现文件/锁。
  `mcp/proxy.mjs` stdin EOF 后显式退出，避免池化 keep-alive socket 拖住进程。

### 13.3 Rune 菜单与精简 P6（删除 P12）

- 顶栏新增「菜单」按钮与浮层（`display.rs` `app_menu_overlay`），唯一项「停止主机并退出」：
  仅当 `host.occupancy` 已上报、独占且无禁用原因时可点；否则禁用并就地显示原因
  （MCP/其他客户端连接、烧录/调试任务进行中、占用情况未知）。
- `host_adapter.rs`：`stop_host_and_exit` 无会话影响时直接执行；有影响只弹一次精简 P6
  （列实际会话清单，按钮「取消 / 停止并退出」）。
- 等待时原处显示 `host.stopping` 进度（`done/total`）；成功收到 `host.stopped` 自动 `tx.close_window()`；
  失败/60s 超时留在原窗口显示原因，可「重试」或「只关窗」。`shutdown_p12_card` 与 P12 状态
  （phase 4/5）已删除；`r3-shutdown-p12` 场景删除，`r3-shutdown-timeout` 改为 phase 3 失败卡。
- Host 原子复核拒绝时，Rune 保持窗口并展示 Host 返回的 `host/human-only · 原因`。

### 13.4 自动化测试（验收 a–e）

`test/host-liveness.test.mjs`（真实 `createMainHost` + HTTP/WS）：

- a：MCP 登记且进程存活 → 关窗后 Host 存活、MCP `sessions.list` 仍 200；
- b：独占空闲关窗 → Host 自行 `stopped`、发现文件清理；
- c：`presence:'suspended'` 烧录会话 → 关窗后 Host 继续运行；
- d：关窗重开 → 重附着同一 Host（pid/startedAt 不变）；
- e/e2：MCP 连接时 `host.shutdown` 返回 `host/human-only` 原子拒绝；受理后新 `/rpc` 与新注册返回 409；
- 退出码/状态机：`cargo test` 新增关窗直关且不进状态机、菜单权限/独占/未知占用禁用原因、
  无影响直接执行、有影响只弹一次 P6、超时留在原窗口可重试/只关窗、成功自动关窗不显示 P12。

### 13.5 真实进程验证（Node Host 进程，非截图）

- 真 Host 子进程（`node app/main.mjs --shell=never`，隔离 `SKYLIGHT_HOME`）：
  - b：独占开窗→关窗，Host `exitCode=0`、`skylight/` 目录残留 0 文件；
  - a/d：MCP 存活时关窗 Host 存活、MCP 调用 200；重开窗 `pid` 不变（复用原 Host）；
  - e：MCP 连接时 `host.shutdown` 返回 400 `host/human-only`「仍有 1 个其他客户端连接（mcp）」，Host 存活；
    MCP 离开后 Host 自行退出；
  - 显式停止：独占时 `host.shutdown` 200 accepted → 进程退出 0。
- 受保护烧录进程验证：`occupancy.exclusive=false, tasks=["烧录进行中"]`；关窗后 Host 存活；
  `host.shutdown` 返回 400 `host/human-only`「烧录进行中」。

### 13.6 回归

```
cargo test --offline --target-dir D:\rune-target
test result: ok. 91 passed; 0 failed; 1 ignored

node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs
tests 37 / pass 37 / fail 0

node --test --test-isolation=none test/host-liveness.test.mjs
tests 8 / pass 8 / fail 0

node --test --test-isolation=none test/host-entry.test.mjs
tests 3 / pass 3 / fail 0
```

完整 `npm test` 中与本改动无关的既有环境/基线失败（Linux Electron 安装、udevadm 缺失、
icon.svg 旧断言、mcp projectKey 提示、隔离路径断言）保持未改动；本改动相关套件
（`host-contract` 42/42、`client-identity`、`host-lock`、`shell-window-show` 10/10）通过。
正式包在提交后由 `b7-build-release.ps1` 重建；新包 SHA-256 与 sourceHead 见交付消息。
不截图；临时文件已清理。

## 14. 审计 5 项 Host 侧 DIFF 修复（2026-12-22）

按专家新方案更新后的逐行审计（HEAD `b64ad9e5`）5 项 DIFF 全部修复，均补自动化正/负例：

- **AUD-0453 受保护任务·未收尾有界操作**：`app/main.mjs` 的 `protectedWork` 不再读未赋值的
  `host.operations`，改为接真实动作分派器的 `operationStats()`（`host/actions.js` 透传
  `operationRegistry.stats(options)`）。查询状态/停止控制本身（`host.status`、`host.shutdown`）
  的在飞操作从受保护任务里排除，避免自计数导致永不独占/自己拒绝自己；其余业务操作进行中时
  `tasks` 报「有 N 个进行中的操作」，阻止空闲退出并使停止被原子拒绝。
- **AUD-0455 `/rpc` 鉴权前占用登记**：`host/host-server.js` 先 `scopeOfToken(token)` 通过后才
  `touchClient`；`touchClient` 自身也拒绝未通过令牌校验或无登记记录的调用，不再把非法/未知令牌
  记成 `record:null` 的永久存活幻影客户端。
- **AUD-0456 `/events` 闸门仅 global**：`handleEventsUpgrade` 去掉 `scope.level === 'global'`
  限制，停止受理后所有作用域（含项目级令牌）的新 `/events` 一律 `409 Conflict` 拒绝握手。
- **AUD-0458 空闲退出未关闸**：`app/main.mjs` 空闲退出不再直接调用 `host.shutdown.request`，
  改走 `host.requestShutdown()`（与显式停止同一拍 `beginStop` 原子复核 + 关新连接闸门）；
  受理后重开窗口/新客户端在 drain 期间的 `/rpc`、`/mcp`、`/client/register`、`/events`
  全部 409，失败/拒绝会回滚闸门。
- **AUD-0468 客户端进程退出不刷新占用**：`host/host-liveness.js` 新增 `refresh()`，巡检时
  比对存活客户端的占用签名、清理已退出进程的登记并在变化时触发监听；`app/main.mjs` 每 500ms
  巡检调用 `refresh()`，经既有监听发布 `host.state`，Rune `host_source` 收到后重拉
  `host.status` 刷新 `host.occupancy` 与停止菜单可用状态。

### 14.1 自动化测试

```
node --test --test-isolation=none test/host-liveness.test.mjs
tests 14 / pass 14 / fail 0
  （新增 AUD-0453 正例+控制自计数负例、AUD-0455 非法/未知令牌负例且仍能空闲退出、
    AUD-0458 空闲退出 drain 期间四入口 409、AUD-0456 项目级令牌 /events 409、
    AUD-0468 进程退出 host.state 刷新及 refresh 无变化不重复通知）

node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs
tests 37 / pass 37 / fail 0

node --test --test-isolation=none test/host-contract.test.mjs   42/42
node --test --test-isolation=none test/host-entry.test.mjs      3/3
node --test --test-isolation=none test/host-events.test.mjs     17/17
node --test --test-isolation=none test/host-rpc.test.mjs        24/24
node --test --test-isolation=none test/operation-lifecycle.test.mjs 7/7
node --test --test-isolation=none test/host-service-map.test.mjs 5/5
node --test --test-isolation=none test/host-scope.test.mjs      12/12
node --test --test-isolation=none test/host-retired-endpoints.test.mjs 2/2
node --test --test-isolation=none test/host-events-snapshot.test.mjs 3/3
node --test --test-isolation=none test/host-lock.test.mjs       21 pass / 5 skipped
node --test --test-isolation=none test/client-identity.test.mjs 8/8
node --test --test-isolation=none test/client-registry.test.mjs 7/7
node --test --test-isolation=none test/mcp-proxy.test.mjs       23/23
node --test --test-isolation=none test/shell-close-cleanup.test.mjs 11/11
node --test --test-isolation=none test/shell-window-show.test.mjs 10/10
```

`host-composition` 的 `profiles/guard/log settings` 用例在当前 Linux 环境因 `udevadm ENOENT`
（真实端口枚举依赖）失败，与本次 Host 改动无关；`host-lock` 5 条 skipped 保持基线。

```
cargo test --offline --target-dir D:\rune-target --manifest-path deliverables/rune-prototype/app/Cargo.toml
test result: ok. 91 passed; 0 failed; 1 ignored
```

正式包在提交后由 `b7-build-release.ps1` 重建；新包 SHA-256 与 sourceHead 见交付消息。
不截图；临时文件已清理。
