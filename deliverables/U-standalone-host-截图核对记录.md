# U36 截图核对记录 — S01–S48 + P12 双路径

> 单元：U36（截图证据）
> 分支：`u36`　基点：`d6a5a0b`
> 产物：`deliverables/U-standalone-host-截图/`（51 张 PNG）+ 本记录
> 结论：**48 行全部产出（51 张，S32/S39/S47 各两张），但其中 4 行是"最接近证据"而非目标态**（S19 / S41 / S42 / S47），另有 1 行（S45）P12 卡的 `code · message` 位为空。原因见 §5；三条硬检查里 ①③ 通过、② **不通过**（见 §4）。

---

## 1. 环境、安装与启动命令

| 项 | 值 |
|---|---|
| 系统 | Windows 10 x64 22H2（10.0.19044），系统缩放 100%，深色主题 |
| Electron | **45.7.0**（Chromium 156.0.8078.129 / Node 24.23.0） |
| 安装方式 | `npm install --save-dev electron`（写进 `package.json` 的 `devDependencies` 与 `package-lock.json`，一并提交） |
| 运行方式 | 真 Electron 主进程 `scripts/u36/capture/main.mjs`，窗口用 `shell/window.html` 原样加载、`shell/preload.mjs` 同形接缝（只把主机那一侧换成剧本替身） |
| 驱动脚本 | `scripts/u36/capture/`：`main.mjs`（主进程/开窗/截图）、`scenarios.mjs`（S01–S48 剧本）、`steps.mjs`（点/敲/等）、`scripted-host.mjs`（主机替身）、`drive-boot.js`（驱动页接缝）、`preload-u36.mjs` |

实跑命令（仓库根目录，Windows PowerShell）：

```powershell
.\node_modules\electron\dist\electron.exe `
  --no-sandbox --disable-gpu `
  --disable-features=CalculateNativeWinOcclusion,UseEcoQoSForBackgroundProcess `
  --user-data-dir="$PWD\.u36-probe\ud" --disable-breakpad `
  scripts/u36/capture/main.mjs `
  --out "deliverables/U-standalone-host-截图" `
  --report .u36-final-shots.json --log .u36-final-shots.log
```

三个启动开关不是"让截图好看"，是本机跑得起来的前提（都失败复现过）：

- `--user-data-dir` 必须落在工作区内：Electron 默认把 userData 写 `%LOCALAPPDATA%`，在本会话的沙箱下 Chromium 起不来（`STATUS_BREAKPOINT` / 访问冲突）。指到工作区后 `app.whenReady` 正常。
- `--disable-gpu`：本机没有可用 GPU 合成器。
- `--disable-features=CalculateNativeWinOcclusion`：窗口被系统判为"被遮挡"后 `capturePage()` 抛 `UnknownVizError`（已实测），关掉原生遮挡计算才能拿到整窗像素。

每张图都是 `BrowserWindow.capturePage()` 的整窗内容、`setContentSize` 卡到 §10 的视口（1440×900 / 1920×1080 / 1024×640），并在 `MutationObserver` 静默 **1 秒**后落盘。主机那一侧是**剧本替身**（`scripted-host.mjs`，真窗口/真组件/真渲染/真 Electron），替身只回答冻结动作表里的动作；P12 的崩溃判定跑的是壳自己的重连退避与崩溃状态机（替身整台下线，不伪造事件）。

---

## 2. S01–S48 清单（51 张，含拆分）

文件名 = `<编号>-<页面>-<状态>-<视口>.png`，全部位于 `deliverables/U-standalone-host-截图/`，PNG 实测尺寸与视口一致（逐张核过 `capturePage().getSize()`，见 `.u36-final-shots.json` 的 `width/height`）。

| # | 页面 | 状态 | 视口 | 文件名 |
|---|---|---|---|---|
| S01 | P0 | 正常 | 1440×900 | `S01-P0-正常-1440x900.png` |
| S02 | P0 | 加载（启动中） | 1440×900 | `S02-P0-加载-1440x900.png` |
| S03 | P0 | 空 | 1440×900 | `S03-P0-空-1440x900.png` |
| S04 | P0 | 只读（退出中） | 1440×900 | `S04-P0-只读(退出中)-1440x900.png` |
| S05 | P0 | 错误（主机崩溃） | 1440×900 | `S05-P0-错误(主机崩溃)-1440x900.png` |
| S06 | P0 | 正常 | 1920×1080 | `S06-P0-正常-1920x1080.png` |
| S07 | P0 | 正常 | 1024×640 | `S07-P0-正常-1024x640.png` |
| S08 | P1 | 正常 | 1440×900 | `S08-P1-正常-1440x900.png` |
| S09 | P1 | 空 | 1440×900 | `S09-P1-空-1440x900.png` |
| S10 | P1 | 分支空 | 1440×900 | `S10-P1-分支空-1440x900.png` |
| S11 | P1 | 未分类（有内容） | 1440×900 | `S11-P1-未分类(有内容)-1440x900.png` |
| S12 | P1 | 打开中（乐观） | 1440×900 | `S12-P1-打开中(乐观)-1440x900.png` |
| S13 | P1 | 关闭中（乐观） | 1440×900 | `S13-P1-关闭中(乐观)-1440x900.png` |
| S14 | P1 | 会话错误 | 1440×900 | `S14-P1-会话错误-1440x900.png` |
| S15 | P1 | 菜单（会话 ⋯） | 1440×900 | `S15-P1-菜单(会话 ⋯)-1440x900.png` |
| S16 | P2 | 未选中 | 1440×900 | `S16-P2-未选中-1440x900.png` |
| S17 | P2 | 加载（打开中） | 1440×900 | `S17-P2-加载(打开中)-1440x900.png` |
| S18 | P2 | 正常（串口） | 1440×900 | `S18-P2-正常(串口)-1440x900.png` |
| S19 | P2 | SSH（未挂载）⚠ | 1440×900 | `S19-P2-SSH(未挂载)-1440x900.png` |
| S20 | P2 | 断流三提示 | 1440×900 | `S20-P2-断流三提示-1440x900.png` |
| S21 | P2 | 错误 | 1440×900 | `S21-P2-错误-1440x900.png` |
| S22 | P2 | 只读（关闭中） | 1440×900 | `S22-P2-只读(关闭中)-1440x900.png` |
| S23 | P2 | 烧录中 | 1440×900 | `S23-P2-烧录中-1440x900.png` |
| S24 | P2 | 设备离线 | 1440×900 | `S24-P2-设备离线-1440x900.png` |
| S25 | P3 | 默认（COM） | 1440×900 | `S25-P3-默认(COM)-1440x900.png` |
| S26 | P3 | SSH 表单 | 1440×900 | `S26-P3-SSH 表单-1440x900.png` |
| S27 | P3 | 校验失败 | 1440×900 | `S27-P3-校验失败-1440x900.png` |
| S28 | P3 | 提交中 | 1440×900 | `S28-P3-提交中-1440x900.png` |
| S29 | P3 | 提交失败 | 1440×900 | `S29-P3-提交失败-1440x900.png` |
| S30 | P3 | 无端口 | 1024×640 | `S30-P3-无端口-1024x640.png` |
| S31 | P4 | 编辑中 | 1440×900 | `S31-P4-编辑中-1440x900.png` |
| S32a | P4 | 保存中 | 1440×900 | `S32a-P4-保存中-1440x900.png` |
| S32b | P4 | 回滚 | 1440×900 | `S32b-P4-回滚-1440x900.png` |
| S33 | P5 | 关闭中 | 1440×900 | `S33-P5-关闭中-1440x900.png` |
| S34 | P6 | 默认 | 1440×900 | `S34-P6-默认-1440x900.png` |
| S35 | P6 | agent 在用 + 烧录中 | 1440×900 | `S35-P6-agent 在用 + 烧录中-1440x900.png` |
| S36 | P6 | 退出中 | 1440×900 | `S36-P6-退出中-1440x900.png` |
| S37 | P6 | 退出失败 | 1440×900 | `S37-P6-退出失败-1440x900.png` |
| S38 | P7 | 默认 | 1440×900 | `S38-P7-默认-1440x900.png` |
| S39a | P7 | 空 | 1440×900 | `S39a-P7-空-1440x900.png` |
| S39b | P7 | 失败 | 1440×900 | `S39b-P7-失败-1440x900.png` |
| S40 | P8 | 归档（未分类键） | 1440×900 | `S40-P8-归档(未分类键)-1440x900.png` |
| S41 | P9 | 历史（含未分类分组）⚠ | 1440×900 | `S41-P9-历史(含未分类分组)-1440x900.png` |
| S42 | P10 | 查看器（未打开）⚠ | 1440×900 | `S42-P10-查看器(未打开)-1440x900.png` |
| S43 | P11 | 设置（未设置保留天数） | 1440×900 | `S43-P11-设置(未设置保留天数)-1440x900.png` |
| S44 | P11 | 守卫规则弹层 | 1440×900 | `S44-P11-守卫规则弹层-1440x900.png` |
| S45 | P12 | 启动失败 | 1440×900 | `S45-P12-启动失败-1440x900.png` |
| S46 | P12 | 已停止（崩溃后） | 1024×640 | `S46-P12-已停止(崩溃后)-1024x640.png` |
| S47a | P13 | 设备区（空）⚠ | 1440×900 | `S47a-P13-设备区(空)-1440x900.png` |
| S47b | P13 | 设备区（占用）⚠ | 1440×900 | `S47b-P13-设备区(占用)-1440x900.png` |
| S48 | 跨页 | 令牌一致性 | 1440×900 | `S48-跨页-令牌一致性-1440x900.png` |

⚠ = 最接近证据（目标态本轮不可达，原因见 §5）。

对照 §10 逐项的可打勾项（顶栏 48 / 侧栏 264 / 内容区 `flex:1` 1176 / 日志行高 27 / 行为来源色 / tabs 横向滚动 / 表单 label 列宽 / 树三层缩进等）已在本轮真窗口里核过；例如 S01 的实测：`--sh-titlebar-h:48px`、`#sh-sidebar` 264px、`#sh-content-slot` 1176px、`.dsl-workspace` 1148px。截图里"内容区只剩 302px"是缺陷 B2，已修（见 §6）。

---

## 3. P12 双路径（两张）

| 路径 | 文件 | 画面 |
|---|---|---|
| 主机启动失败 | `S45-P12-启动失败-1440x900.png` | 宿主 `host.status` 报 `state:error`，点 ⏻ 进 P12：标题「主机已停止」+ 副文 + `[重试]`/`[退出]`。**`code · message` 位为空**——`host/start-failed` 从未送到渲染层（缺陷 B3，见 §6）。 |
| 运行中崩溃 | `S46-P12-已停止(崩溃后)-1024x640.png` | 真崩溃（替身整台下线 → 壳自己的重连退避 3 次用尽 → `crashed`）后再进 P12：顶栏 chip「主机异常」（红）、内容区 danger 横幅「主机已停止：5 个会话已断开」+ [重试]、树全行灰、内容只读，P12 卡覆盖在上面。 |

补充：§11.8 的崩溃态本身另有 S05（P0 错误）同一套判据，S46 是在它之上再进 P12。P12 的事件在崩溃后没有"活连接"可收（缺陷 B6 修好后 `host.state` 才能进 P12；崩溃后连接已断），S46 的 `host.state=error` 是驱动在主进程侧按剧本投递的一条系统事实，**P12 卡与底下的崩溃态都是真组件渲染**；这条按"最接近证据"处理并在 §5 写明。

---

## 4. 三条硬检查（逐张口径 + 结论）

### ① 任一截图里 `--sh-*` 之外的颜色为 0 —— **通过（源码级 + 计算值抽查）**

- `shell/window.html` 的 `<style>` 里，颜色字面量只允许出现在 `@sh-tokens:generated … @sh-tokens:end` 区间；`test/shell-tokens.test.mjs` 的 `tokens: no literal color outside --sh-* in shell styles` 实扫通过。
- 面板（P2/P3/P6/P7/P8…）的颜色全部走 `--dsl-*`，而 `--dsl-*` 在 `client-src/lib/panel-css.js` 里逐个定义为 `var(--dsw-*)`；令牌桥再把 `--dsw-*` 落回 `--sh-*`（`client-src/lib/shell-tokens.js`，本轮修了缺陷 B1 后每个 `--sh-*` 都真的算得出来）。
- 真窗口抽查：`getComputedStyle(body).backgroundColor = rgb(14,16,19)` = `--sh-bg-0 #0E1013`；`--sh-titlebar-h=48px`、`--sh-border-3=rgba(255,255,255,.16)`、`--sh-control-h=28px` 均非空。
- 保留：截图是像素，做不成"零个非令牌色像素"的机器证明；本结论是"样式来源只有令牌"的源码级结论 + 关键计算值抽查。

### ② 任一弹层圆角 16、外框 `.5px` —— **不通过**

实测（源码值，非目测）：

| 弹层 | `borderRadius` | 外框 |
|---|---|---|
| P3 新建会话（`new-session.js`） | **16px** | `.5px solid var(--sh-border-2)` |
| P6/P12（`shutdown.js`） | **10px** | `.5px solid var(--sh-border-2)` |
| P7 未分类清理（`uncat-prune.js`） | **10px** | `.5px solid var(--sh-border-2)` |
| P4 改名编辑器（`rename.js`） | **8px** | 行内 1px（编辑器）/ 无整卡外框 |

`.5px` 外框全部满足；**圆角只有 P3 是 16px**，P6/P12/P7 是 10px、P4 是 8px。按 §10「任一弹层圆角 16」的通行判定，这一条不过，记缺陷 **B8**。

### ③ 任一 pending 行同时具备半透明 + pill + 操作禁用 —— **通过**

- 源码：`close.js` 的 pending 行 40% / 打开中 70%（`.dsl-row-pending` 行内 `opacity`）、`close.js` 的 `[data-sh-close-pill]`、「关闭中/打开中」pill、`[data-sh-tree-close]` 与 `⋯` 在 pending 期间 `disabled`；`rename.js` 的 `[data-sh-rename-state="pending"]` 虚线底 + 行不可再编辑。
- 截图证据：S12（打开中，黄点+pill+⋯禁用）、S13（关闭中，40%+灰点+pill+× 禁用）、S22（P2 只读，动作行全 disabled + 发送栏禁用）、S32a（保存中，1px 虚线底）、S33（P5 关闭中，行灰仍在树内）。
- 每张图都在 1 秒静默后落盘，pill 没有被回执提前清掉（早期版本 `sessions.close` 动作名写错会秒回 ok，pill 一闪就没；本轮已改成冻结动作表里的真名并复拍）。

---

## 5. 不可复现 / 降级清单（不 P 图、不挪用）

| 行 | 目标态 | 本轮实际 | 原因 / 证据 | 替代证据 |
|---|---|---|---|---|
| S19 | P2 SSH 守卫命中（红色「已拦截」条、输入仲裁、时间线） | P2 仍停在串口 pane，树里 SSH 会话可见 | 点树行确实发了 `sessions.activate`（主机记录：`calls=["…","sessions.activate",…]`），但 P2 的 pane 仍是 `data-dsl-pane="s1"`：壳模式下树的激活没有落到日志模型的当前会话（`serialLog/session/current` 返回 s3 也不改 pane）。记缺陷 **B9**。 | `S19-P2-SSH(未挂载)-1440x900.png`：树里 `dev@dev1.local:22`（SSH）可见、pane 仍是 COM3 —— 就是缺陷现场。 |
| S41 | P9 历史，含"未分类"分组 | P9 归档/历史弹层，过滤条为"未分类"，列表为空 | 取消过滤（`history-filter-clear`）后分组只剩 `COM`（`data-dsl-history-group="com"`），未分类组不出现；保留过滤时条目也不渲染（列表空）。历史条目在壳里的载入与未分类分组不可达。 | `S41-P9-历史(含未分类分组)-1440x900.png`：归档/历史弹层的过滤条与"未分类"键（`data-dsl-history-filter=uncategorized`）。 |
| S42 | P10 查看器（两道闸门、N 行说明、长行复制） | 归档/历史弹层（查看器没打开） | 历史行的「查看」按钮只在 `logs/sessions` 报 `archived` 时出现；替身已按真形状回答（`fileKind:'ndjson'`），索引仍落成 `unrecorded`（`data-dsl-log-state=unrecorded`），`[data-dsl-action="log-view-open"]` 不出现；驱动改用 `logModel.openLogViewer(...)` 也打不开（`[data-dsl-log-viewer]` 超时）。记缺陷 **B10**。 | `S42-P10-查看器(未打开)-1440x900.png`：归档/历史弹层（入口所在处）。 |
| S47a/S47b | P13 设备区（空 / 占用，行内 [连接]） | 侧栏滚到底，"设备"小节只有标题、没有列表 | `shell/window.html` 的侧栏只有 `#sh-tree-slot` 与一个 `设备` 小节标题，**没有设备区挂载点**；壳模式又不画插件 rail，设备列表整块没有落点。记缺陷 **B11**。 | `S47a-P13-设备区(空)-1440x900.png`、`S47b-P13-设备区(占用)-1440x900.png`：侧栏底部"设备"小节（无行）。 |
| S45 | P12 启动失败卡（`code · message` 等宽） | P12 卡出现，code 行为空 | `host/start-failed` 只在 `shell/main.mjs` 里生成，从未通过任何通道送到渲染层；P12 的 `snapshot.error` 永远是 null。缺陷 **B3**。 | 同文件：卡、标题、副文、[重试]/[退出] 都在，空的行就是证据。 |
| S46 | P12 已停止（崩溃后） | 崩溃态 + P12 卡（code 行为空） | 崩溃后 `/events` 已断，`host.state` 没有活连接可收；P12 的事件由驱动在主进程侧投递（§3 已写明）。 | 同文件：chip「主机异常」、danger 横幅、灰树、只读内容 + P12 卡。 |

---

## 6. 前工人源码改动甄别 + 缺陷清单

### 6.1 跟踪内的既有改动（前工人留下，逐条写明"截图链路为什么需要它"）

| 文件 | 改动 | 为什么截图链路需要它 | 定性 |
|---|---|---|---|
| `client-src/ui/panel.js` | `SerialLogPanel` 里新增 `props.control.attach({logModel, portModel})`（正常启动 `control` 为 null） | 驱动页要把"设置 / 历史 / 查看器"的**模型句柄**拿到手，才能像真按钮一样调同一个方法（P10/P11 的入口在壳里没有独立按钮，S42/S43/S44 靠它） | 驱动接缝，非缺陷修复；不挂驱动包时不生效 |
| `scripts/build-client.mjs` | `CLIENT_LOADER` 新增 `window.__ioWorkbenchDrive` 的 `render`/`control` 注入；把 `/events` 连接句柄存到 `window.__u36EventSocket` | 树快照（P1 三层结构）与"拔掉主机"（崩溃模拟）都只能在驱动页做；生产路径 `drive === null` 时键不出现 | 驱动接缝 |
| `client.js` | 上述两处生成区的产物 + 本轮缺陷修复的重建 | `client.js` 是构建产物，必须与 `client-src` 同步（`test/client-src-drift.test.mjs` 会查） | 构建产物 |
| `shell/host.mjs` | `?drive=1` 时多挂一棵**同组件同 props** 的探针树（`#sh-tree-probe`），`render` 换成 JSON 快照 | 驱动读树的真实模型（分组/排序/缩进）用；探针在屏幕外，不进截图 | 驱动接缝 |
| `package.json` / `package-lock.json` | 新增 `devDependencies.electron ^45.7.0` | 真 Electron 窗口是 §10 的硬要求 | 环境依赖 |
| `scripts/u36/capture/*`（新文件） | 驱动本体 | — | 新交付脚本 |

结论：前工人的跟踪内改动**全部是截图驱动接缝**，没有"改 UI 冒充修复"；但它们的产物不可用（40 张里 9 张是同一张 P0 正常图、S45 其实是 P0 空态、P12 根本没拍），本轮已全部重拍并替换。

### 6.2 本轮发现的真实缺陷（每条都有证据）

| 编号 | 缺陷 | 证据 | 处理 |
|---|---|---|---|
| **B1** | 令牌桥自引用：`SHELL_TOKEN_CSS` 里 `--sh-x: var(--sh-x, 值)` 是循环引用，CSS 规定循环里的自定义属性在计算值阶段作废 → 真窗口里**所有 `--sh-*` 全空**（顶栏 25px、body 底色透明、正文黑色） | 真窗口实测：`tokens` 全为空串、`bodyBg=rgba(0,0,0,0)`；逐张禁用样式表后发现**只禁用第 3 张（1 条规则 = 令牌桥）**时 `--sh-titlebar-h` 变回 `48px` | 已修：桥改成直接给值（`--sh-x: 值`，值仍来自 `shell/tokens.mjs`）。`client-src/lib/shell-tokens.js` |
| **B2** | 壳模式树在壳侧栏，插件 rail 不画，但 `.dsl-workspace` 仍留 302px rail 列 → 会话页只占 302px、右边整片空白（§10「内容区多出的宽度给日志区」失败） | 修复前 S01 截图：内容仅 288–580px；`.dsl-workspace` 宽 1148 却只有第一列有内容 | 已修：壳模式加 `dsl-workspace-solo`（只换列模板）。`panel.js` / `panel-css.js` |
| **B3** | 启动失败不可达：`host/start-failed` 不送到渲染层，P12 的 `code · message` 永远空 | P12 渲染只认 `host.state`/`host.stopped`/超时；`shell/main.mjs` 的 failure 没有窗口通道；S45 的 code 行为空 | **未修**（要装配处/协议定通道），记录 |
| **B4** | `scheduleOf` / `renameScheduleOf` 把 `setTimeout` 本体存进对象再 `schedule.set(...)` 调 → 浏览器抛 `Illegal invocation`，**P3 创建 / P4 改名的 RPC 根本没发出** | 渲染层栈：`TypeError: Illegal invocation at Object.watch (client.js:22110) ← submit ← create ← onClick`；主机调用记录里没有 `serial.open`/`sessions.rename` | 已修：闭包包一层（保留注入假计时器的 `this`）。`new-session.js` / `rename.js` |
| **B5** | `shell-wiring` 的默认定时器同样是 detached `setTimeout` → 第一次断线就抛 `Illegal invocation`，**重连退避与崩溃判定永远停在第一跳** | S05/S46 跑 60 秒不出现崩溃横幅；渲染层 `Uncaught Error: Illegal invocation` | 已修：闭包包一层。`shell-wiring.js` |
| **B6** | `shutdown.js` 的 `onFrame` 一律取 `raw.data`，而壳级总装给的是已解析帧（`{type,data}`）→ 取到内层 data（没有 `type`）→ `host.state=error` / `host.stopped` **永远进不了 P12** | 修后 S46 才出现 P12；修前 20 秒/host.state 事件都无 `[data-sh-p12]` | 已修：先认 `type`，再退回 `raw.data`。`shutdown.js` |
| **B7** | P6/P12 卡片不居中：`.dsl-panel { container-type: inline-size }` 给固定定位建立了包含块，卡片落在内容区底部（S45/S46 可见），且圆角 10px（非 16） | S45/S46 截图：卡在内容区底部左侧；源码 `STYLE.card.borderRadius: '10px'` | 记录（B8 一并） |
| **B8** | §10 硬检查②不通过：弹层圆角只有 P3=16px，P6/P12=10px、P7=10px、P4=8px | §4 ②的表 | 记录 |
| **B9** | 壳模式下树的激活没有驱动 P2 的 pane（点 SSH 行发了 `sessions.activate`，pane 仍是 s1） | S19 的调用记录与 `data-dsl-pane="s1"` | 记录 |
| **B10** | 壳里历史/归档：未分类分组不出现、`logs/sessions` 落成 `unrecorded`、查看器打不开 | S41/S42 的 DOM 探针（`data-dsl-history-group=com`、`data-dsl-log-state=unrecorded`、`[data-dsl-log-viewer]` 超时） | 记录 |
| **B11** | P13 设备区在壳窗口里没有挂载点（`window.html` 侧栏只有 `#sh-tree-slot` + `设备` 标题） | S47a/S47b 截图与 `shell/window.html` 结构 | 记录 |

> B4/B5/B6 是"只有真窗口才暴露"的缺陷（jsdom/Node 的 `setTimeout` 不检查 `this`，测试替身也不检查），正是本单元存在的意义。修复只动了这三处 + B1/B2，均为最小改动，未改任何 UI 契约/文案/令牌值。

---

## 7. 全量回归（Windows）

`npm test`（`node --test --test-isolation=none "test/*.test.mjs"`）：

- **tests 1408 / pass 1407 / fail 0 / skipped 1 / cancelled 0**，`exit=0`，耗时 186.8s。
- 唯一 skipped 是 `audit: file is 0600`（POSIX 文件模式，Windows 上 stat 报 666、chmod 只有只读位；用例自带跳过说明，非本轮改动）。
- 本轮改动的三处源码（B1/B2/B4/B5/B6）都在这套全量里跑过；没有删除或跳过任何既有测试。
- 备注：这套用例里有一条 `lock: …` 需要真命名管道，在**工作区沙箱**里会挂起/失败（日志会写"本进程连不上命名管道（沙箱禁止）"）；上表数字是在无沙箱的宿主会话里跑出来的（与 CI 口径一致）。

---

## 8. 复跑与清理

- 复跑：直接执行 §1 的命令；`--only S01,S02` 可只拍指定行。驱动每次会写几份临时页到 `shell/`（`drive-u36-*.html`、`drive-boot.js`、`drive-seed.html`），它们是 `window.html` 的逐字副本，已在 `.gitignore` 里按文件名忽略，跑完 `git status` 仍干净。
- 本次清理：`.dbg3.txt`、`.e2e/`、`.electron-cache/`、`.npm-cache/`、`.slice.mjs`、`.u36-probe/`、`.u36-*` 运行产物、`shell/drive-u36-*.html`、`shell/drive-boot.*`、`shell/drive-seed.html`、上一轮的 `.u36-shots/`（已被 `deliverables/` 的新图取代）。
- 截图清单与每张的步骤/调用记录：`.u36-final-shots.json` / `.u36-final-shots.log`（运行产物，不入库；本记录的 §2 已把结论落盘）。
