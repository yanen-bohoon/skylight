# Rune 一比一复刻整改 R1 报告（壳 / 侧栏 / 工作区树 / 新建会话）

日期：2026-12-21（Asia/Shanghai）
分支：`rune-recon`；基线旧版：main `527168d`；开工 HEAD：`c254698`。
范围：`D:/rune-frontend-diff.md` 第 1–4 节 条目 1–23；协作新增 F1–F9 同批收口。

## 结论

| 项 | 结果 |
|---|---|
| 条目 1–23 | 23/23 已对齐（平台无法 1:1 的另列，见 §3） |
| `cargo test --target-dir D:\rune-target` | **76 passed / 0 failed**（含新增 `r1_host_status_label_covers_all_old_states`） |
| `cargo build --target-dir D:\rune-target` | 成功 |
| 编码+架构守卫 | **37 passed / 0 failed** |
| 截图 | `shots/r1-shell-dark-1280x820.png`、`shots/r1-shell-light-1280x820.png`（深/浅）、`shots/r1-new-session-1280x820.png`（新建会话展开）、`shots/r1-tree-hover-1280x820.png`（树 hover/菜单/浮窗）、`shots/r1-startup-1280x820.png`（启动骨架）、`shots/r1-new-modal-1280x820.png`（480 模态） |
| 工作区 | 已提交，`git status` 干净 |

截图取自真实 Rune 窗口（`D:\rune-target\debug\rune-skylight-prototype.exe --scene …`，1280×820 客户区；原 1296×828 含窗口透明描边，裁 8/4 后另存 `-1280x820`，原图同目录保留）。

## 逐条对照（条目 → 旧版依据 → Rune 改动 → 截图 → 结论）

| 条目 | 旧版依据（file:line / 值） | Rune 改动（file:line / 值） | 截图 | 结论 |
|---|---|---|---|---|
| 1 窗口/标题栏 | `shell/main.mjs:771-781` 1280×820/min1024×640、`titleBarStyle:hidden`；`shell/main.mjs:115-124` titleBarOverlay color=sidebar / symbolColor=text2 / height=39；标题 `Skylight` | `main.rs:804,814,816` 同 1280×820/min1024×640/`AppSpec::new("Skylight")`；`display.rs:26-30` `cx.caption_color(t.text2)`、`cx.titlebar_height(39.0)` | r1-shell-dark/light | 已对齐（平台差 §3） |
| 2 顶栏 | `shell/window.html:214-268` 高40/左右12/右留138/gap12；开关28×28 圆角8、图标17；设置 26/px12/r6/14 | `display.rs:77-118` 同；开关 `radius(8.0)`（原6→8） | r1-shell-dark/light | 已对齐 |
| 3 左上圆角缺口 | `window.html:494` `.sh-main` 铺侧栏底 + `:820-822` 内容区 r16 | `display.rs:33-45` body row `.fill(t.sidebar)`；`display.rs:1751-1752` 内容区 corners 16 | r1-shell-dark/light | 已对齐 |
| 4 侧栏收起 | `window.html:496-511,733-739` 302、padding 6/8/0、180ms 宽度过渡、子项 visibility:hidden | `display.rs:127-166` `animated_width(0.18 ease_in_out)`、`inner.opacity(0/1)`、收起 border0 | r1-shell-dark | 已对齐（用 opacity 等价 visibility） |
| 5 侧栏拖宽 | `window.html:513-535` 右缘6px 带、hover/拖动1px accent 线、双击302、MIN240 MAX560 | `display.rs:172-208` 同；`display.rs:176-184` line absolute(5,0) w1、`opacity_motion 80ms` | —（源码） | 已对齐 |
| 6 侧栏滚动区 | `window.html:704` `.sh-sidebar-body` overflow-y:auto | `display.rs:154-166` `sh-sidebar-body` col + `.scroll(ScrollSpec{stick_bottom:false})`，grow/min_h；底行 `sidebar_bottom` 固定 | r1-shell-dark/light | 已对齐 |
| 7 启动骨架 | `tree.js:1910-1928` 6行（h46/左8/6点+8条 bg3）；`window.html:909-911`+`panel.js:1357-1361`「正在启动主机…」 | `display.rs:481-503` tree_skeleton；`1861-1868` startup_placeholder；`637-639` is_startup_loading | r1-startup-1280x820 | 已对齐 |
| 8 侧栏底部行 | `window.html:743-809` 设备入口36/r12/bg2/px8/gap6/14；布局键36圆/0.5边框、三态循环（单→左右→上下） | `display.rs:1200-1270`；`host_adapter.rs:228-260` 三态循环 + `host_split_vertical`；margin `.mt(4).mb(6)` | r1-shell-dark | 已对齐 |
| 9 品牌行 | `window.html:368-393` 图标24、gap5、chip 再+2、pl16（词标 142×24 按例外 item144 保留） | `display.rs:209-224` gap5/pl16、pill `.ml(2)`；`icons::skylight_cn_en(24)` 保持 | r1-shell-dark/light | 已对齐（品牌例外见 §3） |
| 10 HOST 胶囊 | `shell-wiring.js:85-112`+`i18n.js:602-607`：已连接/正在启动主机…/正在重连（N/3）/主机异常/已停止；success/warn/warn/danger/bg3+text3 | `display.rs:226-270` `host_status_label` 五态 + pill 配色（无 HOST 前缀，重连 N/3） | r1-shell-dark | 已对齐 |
| 11 胶囊形状 | `window.html:478-488` h18/px7/pill/500 11/1 | `display.rs:245-270` 同（radius9=h18 pill、UI_11_TIGHT） | r1-shell-dark | 已对齐（原样） |
| 12 新会话大按钮 | `window.html:410-432` 278×38/r12/bg4/0.5 border3/14-500-22/gap6；`panel.js:769-779` Host 未运行 disabled+opacity.6 | `display.rs:296-333` w278（原277）/opacity.6+disabled(`host_can_new_session`) | r1-new-session | 已对齐 |
| 13 大按钮→侧栏卡 | `panel.js:752-780`→`cards.js:354-503` choose→COM（项目/名称/端口/存在策略/波特率/返回/创建）→SSH；`panel-css.js:1949-1975` | `display.rs:3927-4137` 新卡 choose/COM/SSH 三阶段；`4190-4268` submit 走 `serial.open`/`ssh.open`（Host 已有动作，无伪造权限）；原 `serial_tools` 保留仅辅助 | r1-new-session | 已对齐（有差距：下拉仍为文本/输入型） |
| 14 fixture 卡样式 | `cards.js:490-502` r12/0.5 border-strong/bg1；summary 44/px10/蓝点/12-500；body 7/10/10；无 accent 框、无灰 header、高度自适应、选项可点、取消右对齐 30 | `display.rs:3927-4137` 原 285×162 固定/accent 框/灰 header 全改；`new_session_choice` 可点；取消 `new_session_action` 右对齐 h30 | r1-new-session | 已对齐 |
| 15 480px 新建模态 | `new-session.js:811-823,1085-1117` fixed 遮罩/12vh/480 卡/r28/bg2/head/body/foot/类型二选一/表单/高级/名称/创建 | `display.rs:4269-4387` new_session_modal；`display.rs:425` 树头入口设置 `new_session_modal=true`（原只切 `new_session_open`） | r1-new-modal-1280x820 | 已对齐（分支下拉为静态文案） |
| 16 类型卡内部 | `cards.js:381-391` 图标18 accent + <b>12/500、padding9 gap4 | `display.rs:4138-4158` new_session_choice gap4/px9/py9/icon18/UI_12_MED | r1-new-session | 已对齐 |
| 17 树头 | `tree.js:1892-1908` h36/pad 0 4 0 12/gap4/14 text3；图标28×28 r8；搜索可展开输入(1817-1849)、历史/新建可用(1850-1878) | `display.rs:335-463` 同（pr12、icon radius8）、搜索输入/关闭/Escape/过滤；历史+新建可用 | r1-tree-hover | 已对齐 |
| 18 项目行 | `tree.js:1975-2008`+`window.html:441-449` h32/indent9/r12/pad0 8/gap6/hover8%/folder16（hover→三角、展开旋90）/count11/⋯/仅子选中 accent（:474-475） | `display.rs:730-791` host_project_row 全项（hover 三角、rot-90、count、⋯、child_active accent、折叠） | r1-tree-hover | 已对齐 |
| 19 会话行 | `tree.js:1616-1642` h46/indent31/r12/gap6；16×16 来源徽标+6点+14/500 名；12/text3 第二行；hover/选中8% | `display.rs:792-1022` host_session_row 全项 + origin_badge/ session_state_dot | r1-tree-hover | 已对齐 |
| 20 行内附加 | `tree.js:1500-1508` 拖拽 .45+2px accent 线；`1550,1573-1580` 打开中 .7；`1549` 失败左 danger 竖条；行尾关闭/重试（Rune 原有）可移 hover | `display.rs:792-1060` `on_drag` 拖拽/`host_drop_id` 2px、`host_optimistic` .7 胶囊、failed 左 border、hover 才显示关闭/重试 | r1-tree-hover | 已对齐 |
| 21 悬停详情浮窗 | `window.html:542-631` 244/pad12-16/r16/深色面/标题14-20/路径时间12-16/状态+10点/详情分隔线；`tree.js:1366-1428` 0.8s/200ms/多向翻转 | `display.rs:1122-1199` host_hovercard；`main.rs:710-737` 计时（0.8s/200ms） | r1-tree-hover | 已对齐 |
| 22 右键菜单+F2 | `window.html:634-699` 4pad/r16/min144/max360/ rgba(48,49,54,.64)+blur40 sat150%/行34/r12/13-20/14图标/11-16 F2/40ms；`rename.js:443-460` 240×22 1px accent虚线 r4 | `display.rs:1061-1105` host_context_menu；`display.rs:792-1022` `on_secondary_press`+`on_key F2` 行内 text_input 240×22、border_dash；tab 改名按钮已删 | r1-tree-hover | 已对齐 |
| 23 树空态 | `tree.js:2020-2036` padding 16/12、留新建动作（壳里重复入口隐藏） | `display.rs:505-527` tree_empty；`464-480` 不再返回空列（fixture 也保留树） | —（源码） | 已对齐 |

## 协作新增差异（D:/rune-parity-loop.md）

F1–F9 均由只读找不同 worker 提出、逐条复核通过并已关闭：F1 caption_color/titlebar_height（顶栏右上窗口操作栏）、F2 弹层 z-order、F3 悬停前景色+hover 过渡、F4 搜索语义、F5 窗口图标、F6 光标、F7 拖宽高亮线、F8 侧栏底部留白、F9 新会话按钮 hover 过渡。详见 `D:/rune-parity-loop.md` 已关闭区与 `display.rs` 中 `R1 F*` 注释。

## 3. 无法 1:1 的平台差异（最近似实现）

- **Electron `titleBarOverlay` vs Rune 自绘 caption buttons**：旧版由 Windows 原生 Chromium overlay 画（`shell/main.mjs:115-124`：color=sidebar/symbol=text2/height=39）；Rune 用 `Titlebar::new(40.0)` 的自绘 caption（`rune-el/src/runtime_pods/titlebar/caption`），现已用 `cx.caption_color(t.text2)`+`cx.titlebar_height(39.0)` 对齐 symbolColor 与高度、顺序、46 宽 3×138。Windows 11 原生按钮 hover/press 的精确像素（Windows 自身绘制，无源码）只能取 Rune 的 Windows11 画法近似。
- **原生标题栏其它平台**：macOS/Linux 不适用 Windows titleBarOverlay；Rune 的 `Titlebar` 平台分支不同（保留 `Titlebar::new(40.0)` 默认），非本轮 scope。
- **字体命中差异**：旧版字体栈 Inter→HarmonyOS→PingFang→YaHei，Rune 主程序直接指 Microsoft YaHei/Consolas（`main.rs:616-619`）；本机无 Inter 时等价，属环境差。

## 4. 残余差距（明列）

- 13：侧栏 COM 的 端口/波特率 旧版是原生 select（端口有设备候选），Rune 为 text_input；项目为静态「不分组」；「高级项」展开是简化字段。视觉结构/文案/动作路径已按旧版。
- 15：480 模态分支下拉为静态文案，未做系统级分支 options 数据（无数据源）。
- 21：浮窗时间列用 `openedAt` 相对时间（scene 假值可显示），细节项（端口/串口参数/存在策略/来源）为近似摘要。

## 证据文件

- `cargo-test.txt`（76 passed）、`cargo-build.txt`、`guards.txt`（37/37）
- `shots/*.png`：原图 1296×828 + `-1280x820` 裁剪版
- 读前：`D:/rune-frontend-diff.md`（82 条）；`D:/rune-parity-loop.md`（F1–F9 全关闭）
