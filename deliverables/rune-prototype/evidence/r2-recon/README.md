# Rune 一比一复刻整改 R2 报告（终端 / 串口 / 标签分栏 / 历史与日志查看器）

日期：2026-12-21（Asia/Shanghai）
分支：`rune-recon`；基线旧版：main `527168d`；开工 HEAD：`635a4ad`。
范围：`D:/rune-frontend-diff.md` 第 5、6 节 条目 24–45；协作新增 F10–F17 同批收口。

## 结论

| 项 | 结果 |
|---|---|
| 条目 24–45 | 22/22 已按旧版源码对齐（平台/实现差距见 §3、§4） |
| R2 新差异 F10–F17 | 8/8 已修（见 §2） |
| `cargo test --target-dir D:\rune-target` | **76 passed / 0 failed**（与 R1 相同基线，未新增单测） |
| `cargo build --target-dir D:\rune-target` | 成功 |
| 编码+架构守卫 | **37 passed / 0 failed** |
| 截图 | `shots/r2-*.png`（1296×828 原图 + `-1280x820` 裁剪版，深/浅各 10 个场景） |
| 工作区 | 已提交，`git status` 干净 |

截图取自真实 Rune 窗口（`D:\rune-target\debug\rune-skylight-prototype.exe --scene <scene>`，1280×820 客户区；
原 1296×828 含窗口透明描边，裁 8/4 后另存 `-1280x820`，原图同目录保留）。场景：`r2-tabs-log`（标签条+日志多行）、
`r2-log-empty`（空态）、`r2-filter`（过滤弹层）、`r2-split-v`（左右分栏）、`r2-split-h`（上下分栏）、
`r2-banner`（状态横幅）、`r2-ssh-form`（SSH 表单）、`r2-history`（历史弹层）、`r2-log-viewer`（独立日志查看器）、
`r2-archive-view`（归档查看器）；每个场景另有 `-light` 深/浅对照。

## 逐条对照（24–45）

| 条目 | 旧版依据（file:line / 值） | Rune 改动（file:line / 值） | 截图 | 结论 |
|---|---|---|---|---|
| 24 标签条 | `panel-css.js:680-699`：min-height 40、padding 5/8、gap 6、底边 0.5；`.dsl-tab-scroll` gap 4、overflow-x auto、scrollbar-width thin；`panel.js:230-301`：标签 30、padding 0 6/0 10、圆角 8、激活 bg3 + `inset 0 -2px primary`、分栏标签 accent 边框/底色/下划线 | `display.rs:2236-2458`：`tabs()` 改 `.min_h(40)` + pt/pb 5 + pl/pr 8 + gap6；新增 `.scroll_x()` 的 `tab-scroll` 容器（gap4）；激活改 `box_shadow(Shadow{ y:-2, inset:true, color:t.accent})` 内阴影（删除独立 2px 色条）；`host_split` 标签套 accent 混色边框/10% 底色/accent-ink 名/底内阴影；无「改名」入口；`display.rs:2216 tab_name()` 支持 `user@host` | r2-tabs-log / light | 已对齐 |
| 25 标签内容 | `panel.js:230-301`：6px 点 + 名称 8em 截断 + 11px 关闭 24×24 r4；激活名称 primary 600 | `display.rs:2236-2458`：`max_w(96)`=8em（`truncate_tab_name`）、`UI_12_STRONG` 600、激活名 `t.accent`（primary）、close 24×24 r4 + 11px icon；F14 关闭键按 `state=="disconnecting"`/flashing 禁用 | r2-tabs-log | 已对齐 |
| 26 日志工具栏 | `panel-css.js:920-950,1013-1030`：高 34、padding 0 6、gap 3、surface-muted；指标 12 + mono 600；自动滚动 11px padding 2/8；过滤键 25px；图标键 25×25；搜索 26px、flex 150–240 | `display.rs:2461-2716 pane_actions()`：去 pt/pb→padding 0 6；自动滚动/HEX 改 `UI_11` + px8/py2 + 按下 opacity .55 + success-35% 边框；搜索 `grow(1).min_w(150).max_w(240)`；过滤键 25 高 px6、`on_press` 打开 filter_sheet、计数 `filter_active_count`；图标键维持 25×25 | r2-tabs-log | 已对齐 |
| 27 日志行 | `panel-css.js:1036-1064`：行高 27、padding 3/10、0.5 底边、网格 96/42/42/1fr；hover 8% 白、选中 8% primary；ANSI 着色；量宽后折行；未量到单行省略；HEX success-ink；时间/级别列默认关；`log-view.js:610-689` 的 tag 行内样式（flash accent-soft/accent-ink，ai ai-soft/ai-ink） | `display.rs:2870-3140 log_viewport()`：`.py(3).pl(10).pr(10)`、`MONO_12_LOG` lh 19.8；`.hover_fill(t.hover)` + `log_selected` 时 `.fill(bg1.mix(accent,0.08))`；`ansi_segments`→`Span` 着色（30-37/90-97 全表）；`log_wrap_cols>0` 时 `wrap_anywhere` + `virtual_row_heights` 折行，否则 `max_lines(1)`；HEX 用 `t.success_ink`；`timestamps_on`→96px 时间列、`levels_on`→42px 级别列；Flash tag 改 `accent_soft/accent_ink`（F16） | r2-tabs-log | 已对齐 |
| 28 日志空态 | `terminal-view.js:405-418` + `panel-css.js:1030-1035`：居中 padding 28/16、12/1.6 muted；文案随状态（连接后开始查看日志。/暂停中还有 N 行/没有符合当前过滤条件的日志。/等待设备唤醒/多设备匹配歧义/正在等待日志数据…） | `display.rs:2717-2800 log_area()` 加 `log-empty`（`.center().pt(28).pb(28).pl(16).pr(16)`、UI_12 text2）；`log_empty_text()` 按 paused/pending/lineCount/state 分派六种文案 | r2-log-empty | 已对齐 |
| 29 上下滚动提示条 | `panel-css.js:1069-1096`：高 20、padding 0 10、mono 12/19、muted、上下 0.5 线；底部条 hover 文字变 primary | `display.rs:2717-2800`：两条改 `MONO_12_LH19`；底部条去 hover_fill，改 `hover_group()` + 文本 `.group_color(t.accent)`；上下 0.5 线保留 | r2-tabs-log | 已对齐 |
| 30 日志滚动条 | `panel-css.js:1003-1012`：overflow auto + scrollbar-width thin，颜色随 color-scheme/深浅主题 | `display.rs:2821-2868 log_stack()`：删 10px 灰轨（改 6px 透明轨+6px 滑块，dark #6B6B6F / light #BFC2C8）；Rune 无 CSS scrollbar-width，按旧版主题色自绘（§3 说明） | r2-tabs-log / light | 已对齐（平台限制） |
| 31 发送栏 | `panel-css.js:1165-1237`：min-height 36、padding 4/6、gap 5；输入 28 mono12；分段 24；行尾/编码 62px 原生 select；发送 28 primary；禁用 = 18% primary + muted | `display.rs:3142-3332 send_bar()`：`.min_h(36)` + pt/pb 4、gap5、items_center；分段去 73 宽、按钮 px5/h24；`tc_select` 改点击展开 `send_select_popup` 列表（`send_select: u8`）；发送 `UI_12`；禁用 `bg1.mix(accent,0.18)` + text2（去固定灰蓝）；F17 | r2-tabs-log | 已对齐 |
| 32 连接/串流状态横幅 | `panel-css.js:1278-1436` + `terminal-view.js:451-704`：十余种双行彩色条，padding 6/9、12px/1.45、标题+副文、按 warn/danger/primary/success 混色（flashing/offline/ambiguous/reconnecting/restored/stream-gap/stream-silent/stream-lost/frozen/close-failed/debug-waiting…） | `display.rs:1396-1500 presence_banner()` + `host_presence_banners()`：双行结构（标题 UI_12_STRONG + 副文 12/17.4）px9/py6；5 种 tone 混色表；覆盖 flashing/waiting-device/ambiguous/reconnecting/stream-gap/stream-lost/stream-silent/frozen/close-failed/debug-waiting 文案；`host_stream_banner` 也改双行 | r2-banner | 已对齐（部分状态为夹具字段） |
| 33 只读观测 | `device-status.js:255-330,974-1000` + `panel-css.js:1353-1551`：工具栏内 22px 圆角 999 胶囊 + 可展开记录区（max-height 240、bg2、4/8 padding、展开最高 min(60vh,560)） | `display.rs:1537-1573 observe_chip()`（22px 胶囊：px6 radius999 border0.5、只读观测 warn + 设备 + 条数、on_press toggle）并移入 `pane_actions` 行内；`observation_block` 改记录区（bg2、px8/py4、max_h240、scroll）+ 头部「只读观测记录」；删 30px 紫色全宽条 | r2-tabs-log | 已对齐（功能留） |
| 34 分栏 | `panel-css.js:880-919`：split-v 两列/split-h 两行、外 padding 6、gap 6、次级 pane accent 边框、分栏标签绿色标识；`window.html:837` 壳里 gap 1px | `display.rs:2023-2210 split_pane()` 重写：删 34px 头/24px 脚/点击激活；pane border accent 45% 混色 + radius12；`content()` split 容器 `.padding(6).gap(1).fill(bg0)`（按壳组合）；分栏 tab 已上色（24）；上下/左右由 `host_split_vertical` 选择 | r2-split-v / r2-split-h | 已对齐 |
| 35 SSH 终端 | `terminal-runtime.js:111-141`：xterm 13px、ui-monospace/SFMono/Consolas/Liberation Mono、光标闪烁、scrollback；`log-view.js:831-880`+`terminal-view.js:246-279`：30px 控制条、人类接管左侧 3px 琥珀竖条 | `display.rs:5701-5800 ssh_terminal()` 工具条 h38→h30 + px6 bg2 + 底线；`vt_row`（5476）字宽 7.25→7.8、行高16→18、`MONO_13`（tokens.rs:162）；`p.owner=="human"` 时左 3px #F59E0B；仍用自绘 VT，xterm 全扩展见 §3 | r2-ssh-form（侧栏）、无 SSH 终端场景 | 部分对齐（§3） |
| 36 SSH 表单 | `cards.js:87-338`：侧栏内联 SSH 草稿卡（字段带标签、档案、认证模式、主机密钥变更提示） | `display.rs:5539-5673 ssh_form_card()`：侧栏 `sidebar()` 内挂（`s.ssh.form`）；纵向字段行 96px 标签列（主机/用户/端口/密码、档案）、认证模式切换、档案按钮、主机密钥提示；删内容区 36px 横向行表单 | r2-ssh-form | 已对齐（简化字段见 §4） |
| 37 串口工具条 | 旧无对应（旧版只在侧栏卡和卡片） | 删 `content()` 的 `serial_tools()` 38px 常驻条（display.rs content ~1750）；`display.rs:3462 serial_menu_sheet()` + `pane_actions` 的「串口」按钮：读取/快照/等待状态/烧录/VT；连接/波特率/取消仍走 R1 侧栏新建会话卡；发送/HEX/CRLF 走 send_bar | r2-tabs-log（无工具条） | 已对齐 |
| 38 烧录面板 | 旧只有 presence-flashing 黄条 + 日志「烧录」tag | 删 `content()` 的 `flash_panel` 常驻块；`display.rs:5675 flash_sheet()`：旧版风格居中弹层（560/r28）内承载原烧录表单（最小偏离，§4）；烧录中走 presence 黄条（32）+ 日志烧录 tag（27） | r2-banner/ r2-tabs-log | 已对齐（最小偏离） |
| 39 过滤弹层 | `sheets.js:337-455`：640px sheet，级别复选框行、tag/包含/排除/搜索字段、重置/关闭；入口工具栏 25px「过滤 N」 | `display.rs:3334-3460 filter_sheet()`：640 宽 sheet（标题「过滤与搜索」+ path、5 级别复选项、TAG、匹配方式、包含/排除/搜索、重置/关闭）、`filter_open` 状态、工具栏按键恢复可点+计数 | r2-filter | 已对齐 |
| 40 历史弹层框架 | `sheets.js:807-909`+`panel-css.js:1639-1646`：宽 min(860,100%)、max-height min(760,100vh-80)、内容高 min(60vh,600)、左列 240、gap 10、圆角 28、elevation-prominent；scrim flex 居中+padding 28 | `display.rs:3519-3640 history_overlay/history_dialog()`：改居中 scrim（padding28 center）、`w(860).max_h(min(760,win-80))`、`content_h=min(60vh,600).max(320)`、左列 240、gap10、radius28；无绝对 (210,56) | r2-history | 已对齐 |
| 41 历史列表 | `panel-css.js:1679-1714,1803-1838`+`sheets.js:757-792`：分组列表（sticky 组头 layer）、行 padding 6/8+底边线、active 10% primary+左2px内阴影；时间徽标+删除×；落盘状态小标签+目录名 | `display.rs:3597-3980 history_dialog()` sessions 行：组头「未分类」layer 底、行 py6/px8+border-bottom；active fill bg0.mix(accent,.10)+左 inset；时间戳徽标、删除×、`有文件 · N` 小标签 + directory_name | r2-history | 已对齐 |
| 42 历史右侧 | `panel-css.js:1768-1801`：0.5 边框/圆角12/mono11/1.6/padding8 日志容器、行网格 84px+1fr；详情头 HEX 滑块 26×16/10px 旋钮 +「查看完整日志」按钮 | `display.rs:3983-4106 history_viewer()`：`history-log-box` border .5/radius12/bg1/scroll；行 w84 时间列 + 正文；`history_hex_switch()` 26×16 轨+10 旋钮、`hex_keys` 状态；`history-log-open` 按钮 | r2-history | 已对齐 |
| 43 独立日志查看器 | `sheets.js:921-1062`：宽 min(980,100vw-40)、行号区间+来源过滤、保留期/坏行元信息、两条常驻覆盖范围黄条、行号/时间/来源/正文四列、底部加载更多/关闭 | `display.rs:4108-4203 log_viewer_sheet()`：`w=min(980,win-40)`、行号区间两输入+来源循环、保留期/坏行 meta、warning 黄条（warn-soft+3px 左条）、4 列（56/88/42/1fr）、底部「加载下一页」「关闭」、`viewer_open` | r2-log-viewer | 已对齐 |
| 44 归档查看 | `sheets.js:541-592`：独立 920px sheet、meta 行、xterm 归档视图高 min(560,100vh-230) | `display.rs:4205-4290 archive_sheet()`：`w(920)` 独立 sheet、head「会话记录 · name」、`user@host:port · time` meta 行、`h=min(560,win-230)` 的归档行视图、底部关闭 | r2-archive-view | 已对齐（xterm→文本视图 §3） |
| 45 标题/文案 | `i18n.js:186`「历史会话」；`sheets.js:817-830` 头 16/500 + 关闭 30×30；无底部说明行 | `history_dialog`: 标题改「历史会话」、`UI_16_MED`、关闭 30×30；删 `只读历史查看…` 常驻说明行、删「项目：」副文 | r2-history | 已对齐 |

## 2. R2 新差异 F10–F17（找不同 worker 提出，同轮已修）

| ID | 修正 | 位置 |
|---|---|---|
| F10 | `host_tabs.is_empty()` 不画 41px 条与假 HOST tab（旧 panel.js:211-217 return null） | `display.rs:2236 tabs()` 早返 `tabs-empty` |
| F11 | 外层 bar gap6，`.dsl-tab-scroll` 内 gap4（旧 panel-css.js:691-699） | `display.rs:2236 tabs()` `tab-scroll.gap(4)` |
| F12 | 标签条可拖拽重排（旧 panel.js:249-274） | `tabs()` `on_drag` + `host_tab_drag/host_tab_drop` |
| F13 | SSH tab 名 `user@host`、无名串口 kindLabel 兜底 | `display.rs:2216 tab_name()`；`host_source::SessionInfo` 新 `user/host` 字段（host_source.rs:55-70,1517+；main/observe 测试夹具同步） |
| F14 | 关闭键 `disconnecting`/flashing 时 disabled | `tabs()` close_disabled |
| F15 | 日志行 line-height 1.65=19.8（原 MONO_12 18） | `tokens.rs:157 MONO_12_LOG` + `log_viewport` |
| F16 | Flash「烧录」徽标 accent-soft/accent-ink（原 success） | `log_viewport` flash_tag_bg/ink |
| F17 | 发送按钮字号 12（原 UI_13） | `send_bar` `.font(tokens::UI_12)` |

## 3. 无法 1:1 的平台/实现差异（逐项列出）

- **30 日志滚动条**：旧版 `overflow:auto; scrollbar-width:thin` 是 Chromium 原生的细滚动条并随 `color-scheme` 深浅。Rune 无 `scrollbar-width` 声明面，唯有自绘：已删 10px 常驻灰轨，改 6px 透明轨 + 6px 主题色滑块（深 `#6B6B6F` / 浅 `#BFC2C8`），滑块仍按 `thumb_top` 可拖。与原生滚动条仍有 1–2px 宽度差、不随系统 theme 自动换色（由 `s.dark` 选）。
- **35 SSH 终端**：Rune 是自绘 VT（`vt100` 屏幕），旧版是真 xterm 13px（ui-monospace/SFMono/Consolas/Liberation Mono）。已尽力对齐：字号 13（`MONO_13`）、字符格 7.8×18、行高 18。**不具备**：光标闪烁（xterm `cursorBlink:true`）、滚动回看/scrollback、xterm 的搜索 addon/selection 高亮/右键选词、滚动敏感度等扩展；`xterm.css` 的字符重排、Unicode 宽度曲线也不等同。**不装懂：这些均未实现**。
- **27 量宽折行**：旧版量 DOM 消息列宽后 `logLineWrapRows` 折行（`--dsl-log-row-h` 变高）。Rune 无 DOM 量宽，用 `State.log_wrap_cols` 模拟列数（`log_wrap_row_count` + `virtual_row_heights` 变高）；默认 0（未量到→单行省略）与旧版「未量到」一致。
- **44 归档查看**：旧版 xterm 归档视图是 `xterm` 终端渲染（含 ANSI 颜色）；Rune 用 `archive.lines` 等宽文本列表（`archive_sheet`），高度 `min(560,win-230)`、920px sheet、meta 都对齐；ANSI 着色/xterm 逐格不是 1:1。
- **32 状态横幅**：`restored` 的 `restoredAt`/`restoredFromPath` 无 Host 投影字段，未做；`close-failed` 仅简化布尔（无 code 文案分支）；`debug-*` 细类只做 debug-waiting/默认。其余状态（flashing/waiting-device/ambiguous/reconnecting/stream-gap/stream-lost/stream-silent/frozen/close-failed/debug-waiting）已按旧文案与色调。
- **36 SSH 表单**：字段数量按旧版最小集（host/user/port/password/profile/authMode），旧版的 project 下拉、`devices` 档案列表、host-key 旧/新指纹双行未完全照搬；布局为侧栏纵卡（已对齐）。
- **38 烧录面板**：旧版无整块面板；保留原最小烧录表单在旧版风格居中弹层 `flash_sheet`（560/r28）=**最小偏离**。入口为「串口」工具弹层→烧录；烧录中走 32 的黄条 + 27 的日志「烧录」tag。
- **37 串口工具条**：旧版没有的常驻 38px 条已删；读取/快照/等待状态/烧录/VT 放进 `pane_actions` 的「串口」工具弹层（R2 新增最小入口，标题及 8px 行高是旧版没有的轻量妥协），连接/波特率/取消在 R1 侧栏新建会话卡。
- **43 独立日志查看器**：UI 全按旧版尺寸/文案；分页「加载下一页」在 Rune 只是按钮（复用 `s.history.lines` 全量，不做 `logs.read` 分页）；来源过滤/行号区间仅 UI state（未接过滤逻辑）。
- 其余小项：45 后仍保留 R2 前已有的 prune 行/设置行/SSH 归档区/Debug 引用区左列内容（不是旧版 sheet 的内容，未删，作为功能保留）；40 的动态 `100vh` 用 `cx.window_size()` 计算。

## 4. 证据文件

- `cargo-test.txt`（76 passed / 0 failed）、`cargo-build.txt`、`guards.txt`（37/37）
- `shots/`：`r2-tabs-log`、`r2-tabs-log-light`、`r2-log-empty`、`r2-filter`、`r2-split-v`、`r2-split-h`、`r2-banner`、`r2-ssh-form`、`r2-history`、`r2-log-viewer`、`r2-archive-view` 及各自 `-light`/`-1280x820` 变体
- 复核：`D:/rune-parity-loop.md` 已修待复核（24–45 + F10–F17）
