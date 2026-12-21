# Rune 一比一复刻整改 R3 报告（设置 / 主题 / 设备 / token / 交互 / 缺失补齐）

日期：2026-12-21（Asia/Shanghai）
分支：`rune-recon`；基线旧版：main `527168d`；开工 HEAD：`e957ed9`。
范围：`D:/rune-frontend-diff.md` 第 7–12 节 条目 46–82（37 条）+ R3 新差异 F18–F20。

## 结论

| 项 | 结果 |
|---|---|
| 条目 46–82 | 37/37 逐条对照并有结论（见 §1） |
| R3 新差异 F18–F20 | 3/3 已修（见 §2） |
| `cargo test --target-dir D:\rune-target` | **80 passed / 0 failed**（R2 76 + R3 新增 4 个单测） |
| `cargo build --target-dir D:\rune-target` | 成功 |
| 编码+架构守卫 | **37 passed / 0 failed** |
| 截图 | `shots/r3-*.png`（1296×828 原图 + `-1280x820` 裁剪版，深/浅关键屏与专题） |
| 工作区 | 已提交（见末尾 commit），`git status` 干净 |

截图取自真实 Rune 窗口（`D:\rune-target\debug\rune-skylight-prototype.exe --scene <scene>`，窗口外框 1296×828，
裁 8/4 后另存 `-1280x820`；原图同目录保留）。

## 1. 逐条对照（46–82）

| 条目 | 旧版依据（file:line / 值） | Rune 改动（file:line / 值） | 截图 | 结论 |
|---|---|---|---|---|
| 46 设置弹层框架 | `sheets.js:67-207` + `panel-css.js:1593-1616`：560、圆角 28、bg2、padding 14、elevation-prominent；scrim `backdrop-filter: blur(2px)` + flex 垂直居中 | `display.rs:4138-4154 settings_overlay`：absolute 全窗 + `.padding(28.0).center().backdrop_blur(2.0).fill(t.scrim)` → `settings_dialog(s,t,win_h)`（`display.rs:4155`）去掉 `.absolute(360,92)`，`.w(560).max_h(win_h-56).radius(28).fill(t.bg2).px/pt/pb(14)` 三层 elevation-prominent | r3-settings / r3-settings-light | 已解决（R3） |
| 47 外观三选一 | `panel-css.js:501-550`：3 列 grid gap 8；卡片 padding 20/12、垂直居中、gap 4、14/22、圆角 20；选中 #43454A + #979DA6 | `display.rs:4405-4449 appearance_card`：`.px(12).pt(20).pb(20)`、`.justify_center()`、`.gap(4)`、`UI_14_LH22`；删除 `.h(81)` 与顶对齐；三卡 `grow(1)` 等宽 + gap 8；外观区 pb 16（F19） | r3-settings / r3-settings-light | 已解决（R3） |
| 48 设置控件 | `panel-css.js:1608-1609` 156px 标签列、min 29、mb 4；下拉/数字 29/r8/control；复选框系统原生；保存为可用 primary；`sheets.js:188-194` 状态文字 | `display.rs:4451-4731`：field_row/check_field_row `.min_h(29)`、label w156、mb4；select/number h29/r8/bg3/border4；`checkbox` 改 Windows 11 原生形态（13×13、1px、accent 填充+勾，无固定蓝）；`settings_save`（`display.rs:4401`）按钮 `.on_press`、`settings_status_line` 显示「设置已保存。」/「设置保存失败。 …」；F20 loadErrors 红字。Host 只有 `logs.settings` 只读，无设置写契约（如实记录，不改 Host） | r3-settings / r3-settings-loaderror | 已解决（R3，Host 写契约缺） |
| 49 守卫设置 | `sheets.js:220-335`：A/B/C/自定义文字链接 + 复选框；点链接二级弹层（规则表、sticky 表头、使用计数、自定义增删） | `display.rs:4508-4554 guard_section` 文字链接 on_press → `s.guard_class`；`.flex_wrap()`（F18）；`display.rs:4556-4713 guard_sheet`：560 宽、max-height min(640,win-80)、表头固定行、规则行/用途/计数、自定义列表+输入+添加+删除（`guard.rs:1-83` 解析 `ssh.guard.get` 快照，`ssh.rs:298` 写入） | r3-guard-rules / r3-guard-custom | 已解决（R3） |
| 50 关主机确认 | `shutdown.js:436-491,549-647`：遮罩 + 440px 卡（r28 bg1）、warning 条、分组会话清单、Agent/烧录徽标、danger 按钮；退出中进度；P12 420px 失败/停止卡 | `display.rs:4780-5018 shutdown_confirm_card/shutdown_p12_card/shutdown_sheet`（440/r28、warning、分组、两徽标、danger、progress、P12 420/r28）；`host_adapter.rs:64-132 on_close_request/shutdown_begin/shutdown_poll`：`App::on_close_request` 先 Defer 弹确认（`main.rs:1460`），确认后 host.shutdown 状态机：`HostEvent::HostStopping/Stopped`（`host_source.rs:197,951`）→ stopping 进度 → P12 → [退出] `tx.close_window()`；正常 `on_close` Host 清理保留 | r3-shutdown-confirm / r3-shutdown-stopping / r3-shutdown-p12 / r3-shutdown-timeout | 已解决（R3） |
| 51 改名反馈 | `rename.js:443-460` 行内 240×22 1px accent 虚线 r4（R1 已有）；`:461-487` toast 420 宽 padding 8/12 r16 bg2 shadow-3 12px 含重试/知道了；失败行左 2px danger 竖条 | 行内输入沿用 R1（`display.rs:839-865`，w240/h22/border_dash）；新增 `rename_toast`（`display.rs:5020-5120`，`.w(420).max_w(win-32).px12.py8.radius16.fill(bg2)` + shadow-3；重试/知道了）；`rename_failed` → `border_sides([0,0,0,2], danger)`（`display.rs:1000-1004`）；超时/失败在 `poll` 与 `host_adapter` 触发 | r3-rename-toast / light | 已解决（R3） |
| 52 设备行 | `panel.js:54-96` + `panel-css.js:295-335`：min-h44 p0 10 r12 0.5 border-strong bg1；6px 状态点（连接绿/余灰）；标题 mono 500 12/18；副标题 12 muted；连接/删除 24px px7 11px 透明小按钮；连接中 surface-muted + primary 32% 边框 | `display.rs:5609-5665 device_row/device_action`：`.min_h(44).pl/pr(10).radius(12).border(.5,border3).fill(bg1)`；`icons::dot(6, success/text3)`；`MONO_12_MED` 标题、`UI_12` text2 副标；按钮 h24 px7 UI_11 透明、可点；connected → bg2 & `border3.mix(accent,.32)` | r3-device-drawer | 已解决（R3） |
| 53 设备抽屉 | `window.html:743-809`：320 高、max-height 52vh、距侧栏 6（左右超出 2）、r16、0.5 边框、shadow-1、padding 4；打开 translateY(8px) scale(.98)+淡入 180ms；贴设备入口上方 | `display.rs:5559-5607 device_drawer`：`h=min(320,win*.52)`，`y=win-6-36-6-h`（820 → 452 同旧，矮窗不裁），`w=sidebar_width-12`，x6，padding4，r16，shadow-1（浅色单独）；`.origin(.5,1)` + `Transition::offset(0,8).combined(scale(.98)).combined(opacity())` 180ms | r3-device-drawer / light | 已解决（R3） |
| 54 设备空态/数据 | `panel.js:116-122`：空列表不画任何内容 | `display.rs:5559` 遍历 `s.observe.devices`（Host `devices.list` 的 `observe::Store`，`observe.rs`）→ 空则空列；`device-drawer` 场景由 `r3_device_fixture` 测试入口注入（`main.rs`），生产视图无 COM20/COM19 硬编码 | r3-device-drawer | 已解决（R3） |
| 55 壳色板 | `shell/tokens.mjs:19-159 / 166-227` | `tokens.rs:55-135` 逐值一致（复核未改） | — | 已解决（复核） |
| 56 面板派生色 | `panel-css.js:22-35`：success-ink = success 68% + label，accent-ink 同源（RX/HEX/历史共用） | `tokens.rs` success_ink #67D690/#1C6232、accent_ink #A3C4FE/#234FAD = 68% 混色复算一致；`display.rs:2891,2999` HEX 用 success_ink（R2 改）；历史 rx/success_ink 对齐 | — | 已解决（复核） |
| 57 字体栈 | `shell/tokens.mjs:101-102`：UI Inter → HarmonyOS Sans SC → PingFang SC → Microsoft YaHei → system-ui；mono Cascadia Mono → JetBrains Mono → Consolas | `main.rs:1432-1436 families` 改为同一串；**缺失字体说明**：本机 Windows Fonts 只有 Microsoft YaHei、Consolas（无 Inter/HarmonyOS/PingFang/Cascadia/JetBrains），逐级回退终点仍为 YaHei/Consolas，观感与旧版同机回退一致 | — | 已解决（R3，字体缺失已说明） |
| 58 字号阶梯 | `shell/tokens.mjs:88-100`：18/24 等；`panel-css.js:1996,2003,2046`：10.5/11.5px | `tokens.rs:141,156-160` 补 `UI_10_5`、`UI_18_24`、`UI_18_24_STRONG`、`MONO_11_5`；复核其余仍落 10/11/12 的已对齐 | — | 已解决（R3） |
| 59 圆角与阴影 | 项目/会话行 12、弹层 28、toast 16、三键 8 | 复核：host 项目行 12（display.rs host_project_row）、历史/设置 28、toast 16、header 图标键 8 全一致；无改动 | — | 已解决（复核） |
| 60 浅色主题固定色 | 旧全部走 `--sh-*`/color-mix | `display.rs:2161` 烧录 warn 边框 #7D581B → `t.warn.mix(t.bg2,.4)`；`checkbox` 无固定 #99C8FF/#0075FF/#3B3B3B（改 t.accent/bg0）；日志滑块 R2 已改 theme 值；新会话分隔/复选框等复核无硬编码 | r3-settings-light / r3-device-drawer-light 等 | 已解决（R3） |
| 61 主题状态与持久化 | `theme.js:13-14,34-40,46-58,75-84,117-132` + `window.html:142-198,64-73`：三态、localStorage、prefers-color-scheme、color-scheme、标题栏 overlay | 新增 `theme.rs`：mode light/dark/system、`load_mode/save_mode`（`io-workbench.shell.appearance` 同名文件，`SKYLIGHT_APPEARANCE_FILE` 可覆盖）、`cx.system_dark()` 等价系统查询（view 每帧读）、`tx.set_color_scheme` 切换、`App::color_scheme(initial)` 启动读、`cx.caption_color(t.text2)` 标题栏符号色随主题（`display.rs:24-37`）；`State::default` startup 读（main.rs:337） | — | 已解决（R3） |
| 62 浅色两套值 | `window.html:142-196` 浅色覆盖（含菜单/浮窗状态点） | 复核浅色 token 全；`display.rs:1181-1187` hovercard dot error→#EC1313/ idle→#D4D4D4；菜单 theme fill/菜单项 hover 已按 is_dark 分 | r3-*-light | 已解决（R3） |
| 63 焦点环 | `window.html:210` :focus-visible 2px --sh-focus offset2；按钮 offset1（251,268,306）；panel 2px primary60%（panel-css.js:105-108） | `display.rs:24-37 view`：`cx.focus_ring(2.0,1.0,t.focus)` 全场默认（Rune focus_ring 只在键盘焦点出现 = :focus-visible 等价），`let _panel_focus = t.accent.alpha(0.6)`；说明见 §3 | r3-focus-ring（键盘焦点） | 已解决（R3） |
| 64 禁用态 | 按钮 opacity .6、图标键 .6+bg1、输入 .75、自动滚动 .55、发送特殊淡蓝（1232-1237） | `display.rs` 逐控件显式：按钮/图标键 `.opacity(if enabled{1.0}else{0.6})`（353/495/1294/2405/3577 等）、输入 `.75`（3215/6435）、auto_scroll .55（2535）、发送 18% primary 淡蓝（R2 已改）；无依赖框架默认 | r3-disabled | 已解决（R3） |
| 65 Toast/横幅 | `rename.js:461-487` 改名失败 toast；`shutdown.js:481-489` 关主机错误条 | `rename_toast`（display.rs:5020）底部居中 r16/bg2/shadow-3/12px（同 51）；shutdown 失败条按旧版 danger 条（display.rs 4800+） | r3-rename-toast | 已解决（R3） |
| 66 空态图标 | `panel.js:307-310`+`panel-css.js:653-679`：42px 终端图标 opacity.45 居中 | `display.rs:2196` 复核一致 | — | 已解决（复核） |
| 67 侧栏拖宽/双击复位/收起 180ms | `window.html:508-535,733-739` | R1 已做：sidebar_resizer / animated_width 0.18（display.rs:174） | — | 已解决（R1） |
| 68 启动骨架 +「正在启动主机…」 | `tree.js:1910-1928`、`window.html:909-911` | R1 已做：tree_skeleton / startup_placeholder | — | 已解决（R1） |
| 69 悬停浮窗/右键菜单/F2 改名/拖拽排序 | `window.html:542-699` | R1 已做：host_hovercard / host_context_menu / host_rename_inline / host_drag_* | — | 已解决（R1） |
| 70 日志 hover/选中/ANSI/时间级别列/折行/空态 | `log-view.js:610-689` | R2 已做（R2 报告 27/28 条） | — | 已解决（R2） |
| 71 过滤弹层、独立日志查看器 | `sheets.js:337-455,921-1062` | R2 已做：filter_sheet / log_viewer_sheet | — | 已解决（R2） |
| 72 历史分组/徽标/删除/落盘状态/HEX 开关/查看完整日志 | `sheets.js:757-905` | R2 已做（R2 40–45） | — | 已解决（R2） |
| 73 关主机 P6/P12 | `shutdown.js:436-647` | 本批 50 同（R3） | r3-shutdown-* | 已解决（R3） |
| 74 改名 toast + 失败竖条 | `rename.js:443-487,585-640` | 本批 51 同（R3） | r3-rename-toast | 已解决（R3） |
| 75 守卫规则二级表 | `sheets.js:220-335` | 本批 49 同（R3） | r3-guard-rules | 已解决（R3） |
| 76 只读观测紫条+记录+现场 | — | R2 33 已按旧版敛成工具栏 22px 胶囊+记录区（R2 报告） | — | 已解决（R2） |
| 77 串口工具条 | — | R2 37 已删常驻条 → 工具栏「串口」弹层（R2 报告） | — | 已解决（R2） |
| 78 烧录面板 | — | R2 38 已删常驻块 → flash_sheet 弹层（R2 报告） | — | 已解决（R2） |
| 79 SSH 横向表单+自绘 VT | — | R2 35/36 已改侧栏纵卡+13px VT（R2 报告） | — | 已解决（R2） |
| 80 历史/归档/调试引用合一弹层 | 旧 `renderHistoryBrowser`（sheets.js:807-909）只有历史列表+详情，无 settings 行/prune 行/SSH 归档区/Debug 引用区 | 复核后删除 `history_dialog` 左列的 settings 行、prune 行、SSH 归档区、Debug 只读引用区（display.rs 3640-3905 对应块）；R2 已拆出历史 860/日志查看器 980/归档 920 三层；其余旧结构一致 | r2-history（沿用） | 已解决（R3 清理） |
| 81 会话行尾关闭/错误重试/分栏头脚/标签条改名 | — | R1/R2 已删分栏头脚与标签条改名（display.rs:2059）；行尾关闭/重试为 R1 有意保留（旧无，判例外）→ 见 §4 | — | 已解决（R1/R2） |
| 82 自绘日志滚动条/自绘复选框/Host 连接操作错误横幅 | — | R2 滚动条 6px 主题滑块；本批复选框改系统原生形态（48/60）；host_stream_banner/host_action_error_banner 按旧 32/65 复核 | r3-settings / r3-disabled | 已解决（R2/R3） |

## 2. R3 新差异 F18–F20（同轮已修）

| ID | 修正 | 位置 |
|---|---|---|
| F18 | guard options 加 `.flex_wrap()`（旧 panel-css.js:1612 `flex-wrap:wrap; gap:8px 14px`） | `display.rs:4508-4554 guard_section` |
| F19 | 外观区 `.pb(17.0)` → `.pb(16.0)`（旧 padding 16 0） | `display.rs:4165`（appearance 段） |
| F20 | 设置弹层补 settings_load_errors 红字行（旧 sheets.js:188）：`settings_status_line` 「N 项本地设置无效，已恢复默认值。」 | `display.rs:4337-4366` |

## 3. 无法 1:1 的平台/实现差异（如实列出）

- **63 焦点环**：Rune 没有 CSS；用 `Cx::focus_ring` 的键盘聚焦态 = `:focus-visible` 等价（仅键盘焦点画，不 pointer 聚焦画）。全局默认 2px offset1（覆盖按钮）；旧 hover 可 hover 圆环等无法区分；`panel-css.js:105-108` 的 2px primary60% 用 `accent.alpha(0.6)` 记录，未逐控件挂。见 `display.rs:24-37` 注释。
- **48 复选框**：Rune 无原生 `<input type=checkbox>` 控件；按 Windows 11 系统原生形态（13×13、1px 边框、accent 填+白勾，全走 theme token）实现等效；并非 OS 原生绘制。
- **48 保存设置**：Host 只有 `logs.settings` 只读动作（host/actions.js:2028-2035，无写入参数），无设置写契约；旧版 saveSettings 本身是 localStorage 的本地设置存储（serial-log-settings-store.js）。Rune 以本地草稿校验 + 状态文字实现（成功「设置已保存。」/失败「设置保存失败。 …」），不伪造 Host 写。字段无 Host 契约如实记录。
- **49 守卫自定义增删**：`ssh.guard.set` 在 Rune 只读守卫的 FORBIDDEN 名单里（host_source.rs:2705），不能调用；二级表数据来自 `ssh.guard.get` 快照（`guard.rs`）。custom 的增删只改本地 state，不写 Host（报告）。
- **50 关主机**：旧 window× 的真实 electron path 是 2026-12-15 「关窗即退出不弹确认」的特例；本批按任务口径接回 P6 确认/进度/P12 流程（`App::on_close_request` Defer→confirm→stopping→stopped/timeout→tx.close_window）。真实 host.shutdown 调用仍走 host_lifecycle::HostControl::shutdown（1.5s HTTP + 5s wait）；`host.stopping/stopped` 事件经 /events 解析（host_source.rs:951）。提示：现有 E2E 脚本若直接 CloseMainWindow 会停在确认弹层（需按新流程点「退出主机」）——正常退出路径与 Host 清理保持。
- **53 设备抽屉动画**：`Transition::offset/scale/opacity` 180ms，`origin(.5,1)`；Rune 过渡非 CSS transform 精确等价、快速关闭可能瞬时；不适用 reduced-motion 的处理同框架。
- **57 字体**：本机缺 Inter/HarmonyOS Sans SC/PingFang SC/Cascadia Mono/JetBrains Mono（Windows Fonts 只有 YaHei/Consolas），栈已按旧串改，实际回退到 Microsoft YaHei + Consolas（与旧 Chromium 在缺字体机器上一致）。
- **58 字号**：新增的 10.5/11.5 只补 token 常量（旧使用点在本实现里无对应 DOM 文本可挂）；18px 品牌旧版为矢量未用文本。
- **61 主题持久化**：无 localStorage → `%LOCALAPPDATA%/skylight/io-workbench.shell.appearance` 同名文件（`SKYLIGHT_APPEARANCE_FILE` 可覆盖测试）；system 用 `cx.system_dark()` 等价 prefers-color-scheme；`tx.set_color_scheme` + `cx.caption_color` 同步 Windows 标题栏（等价 titleBarOverlay 的符号色，背景顶栏=t.sidebar）。无 Electron 原生 titleOverlay API；Rune 自己绘的标题栏随 t 变化。
- **80**：`history_dialog` 删除旧版没有的 settings 行/prune 行/SSH 归档区/Debug 引用区后，底层 state/action 仍在（只无入口），功能不丢。

## 4. 汇总复核的例外/非缺陷

- 81：会话行尾关闭/重试是 R1 有意加的闭口（旧版靠右键/悬停做法，R1 已判）；分栏头脚、标签条改名已删（R2）。
- 76–79：R2 已按旧版收编（见 R2 报告）；本批只复核。

## 5. 证据文件

- `cargo-test.txt`（80 passed / 0 failed）、`cargo-build.txt`（成功）、`guards.txt`（37/37）
- `shots/`（1296×828 原图 + `-1280x820` 裁剪）：
  - `r3-settings` / `r3-settings-light`：设置弹层（含外观三选一/控件/保存按钮）
  - `r3-guard-rules` / `-light`、`r3-guard-custom` / `-light`：守卫规则二级表/自定义
  - `r3-shutdown-confirm` / `-light`、`r3-shutdown-stopping`、`r3-shutdown-p12`、`r3-shutdown-timeout`：关主机确认/进度/P12
  - `r3-device-drawer` / `-light`：设备抽屉（状态点/按钮/动画后态）
  - `r3-rename-toast` / `-light`：改名失败 toast + 失败竖条
  - `r3-focus-ring`：键盘焦点环；`r3-disabled`：禁用态
  - `r3-settings-loaderror`：F20 设置加载错误行
  - `r3-main-dark` / `r3-main-light`：浅色主题主屏对照
- 校验证实：`cargo test` 新增 4 单测（theme 2、settings_save、on_close_request）；theme 持久化用 `SKYLIGHT_APPEARANCE_FILE` 实跑（tap appearance-0 → file=light → 重启 scene idle 像素白=light）。
- 复核：`D:/rune-parity-loop.md` 已关闭（复核 2026-12-21，找不同 worker 逐条读源码抽查通过，全 12 区域复扫 0 新增 → 全量收敛）

提交：`56d9633`（rune-recon，R3 整改；HEAD `497abbe` 只补 README 一行）；工作树干净。
