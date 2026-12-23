# U36 返工第 2 轮截图核对记录 — S01–S48 + P12 双路径（真 Electron）

> 单元：U36（返工第 2 轮：评审 K1–K7 收口）
> 分支：`u36`　基点：`d9c3e44`（首轮交付）；合并 main：`6e10d58`；第 1 轮：`a9e160d` / `f8f11dc`
> 产物：`deliverables/U-standalone-host-截图/`（**51 张 PNG**）＋ 本记录
> 评审：`deliverables/U36-评审报告.md`（`fdc66fc`）——**K1–K7 全部按评审目标态收口**（§11）。
> 结论：**三条硬检查 ①②③ 全部通过**（§4；② 有「可见性 + 计算值」双证据）；B3 的生产接缝
> 已接上（生产 `preload.connect()` 形状）、§5 只剩 S46 空码与 S42 闸门两条诚实边界；
> 全量测试 0 失败（§7），未删任何既有测试。

---

## 1. 环境、安装与启动命令

| 项 | 值 |
|---|---|
| 系统 | Windows 10 x64 22H2（10.0.19044），系统缩放 100%，深色主题 |
| Electron | **45.7.0**（Chromium 156.0.8078.129 / Node 24.23.0） |
| 运行方式 | 真 Electron 主进程 `scripts/u36/capture/main.mjs`，窗口用 `shell/window.html` 原样加载、`shell/preload.mjs` 同形接缝（主机那一侧是剧本替身） |
| 截图数 | **51 张**（S01–S48，S32/S39/S47 各拆两张） |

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

- 三个启动开关（`--user-data-dir` 落工作区、`--disable-gpu`、关 `CalculateNativeWinOcclusion`）与首轮相同，仍是本机跑得起来的硬前提。
- 本轮新增两类**驱动侧**事实（不改产品语义）：
  1. **每张图从干净的 localStorage 开始**：驱动复用同一个窗口（Electron 关闭最后一个窗口就拆事件循环），
     file:// 同源下上一张的设备表 / 历史 / 树展开记忆会活到下一张——S47a 的「空」被上一轮残留污染过。
     `main.mjs` 现在每张图先 `localStorage.clear()` 再种种子。
  2. **`measure` 探针**：场景可声明选择器，驱动在拍图前读 `getComputedStyle` 与 `getBoundingClientRect`，
     把圆角 / 外框 / 视口中心偏移写进报告（§4 ②、§4 B7 的数字就来自这里，不靠目测）。
  3. **开拍前清一次 Chromium 缓存**（`session.defaultSession.clearCache()`）：同一个 `--user-data-dir`
     跨运行会缓存 `../client.js`，代码改了页面还跑旧脚本——U36 收尾实测踩到过（§10）。
- 每张图都是 `BrowserWindow.capturePage()` 的整窗内容，视口按 §10 卡到 1440×900 / 1920×1080 / 1024×640，
  并在 `MutationObserver` 静默 **1 秒**后落盘。

**哪些图是「有意同屏」**（md5 相同是合理的，不是证据失效；按本轮实际字节分组重列，N2 订正）：

| 组 | md5（前 8 位） | 为什么同屏 |
|---|---|---|
| S01 / S08 / S11 | `4f556820` | 同一树态：S11 只是把「未分类」节点纳入 P1 正常态，树/内容区画法不变；P0 正常与 P1 正常共用同一条激活会话（S01 是本轮实测加入本组，此前只列了 S08/S11） |
| S12 / S17 / S28 | `9c654e51` | 同一次提交后的瞬间：S12 是树行 opening、S17 是 P2 骨架「正在打开中」、S28 是 P3 弹层提交中，三者都把同一乐观行置为「打开中」 |
| S18 / S48 | `92cae311` | 跨页令牌一致性：S48 只换令牌抽样页，画面与 S18 的正常串口页同一份 DOM |
| S09 / S47a | `0b1ecf5a` | 壳内空内容区同一份：P1 分支空与 P13 设备区（空）的会话内容区都落到「图标 + 选择一个会话 + 副文」（N3），设备区在上方 |

**本轮已不同**（第 1 轮曾字节相同，本轮已拆开；不再属于「有意同屏」）：

- **S04 / S36**：本轮已不同（`S04` `323bb50b` / `S36` `09185a3f`）——K3 让 P6 剪断清单与进度按公共态
  `open` 计数，S36 的弹层与 S04 的只读 P0 不再同帧。
- **S22 / S33**：本轮已不同（`S22` `2722fb1a` / `S33` `bff52f86`）——K4 让 S22 的发送栏/动作行按只读禁用，
  只有 S33 还停在旧画面。

**本轮重拍**（=`db1583a` 相对 `a9e160d` 字节有变化的行，共 **35 张改字节 + S19 一张改名**）：

- 依据：`git -c core.quotepath=false diff --name-status a9e160d:c5327bf435894e81a7f9afd7bf52956973a8d589
  db1583a:941cdf7f894eeac1e15cbc2dcd65473d4dc65f2a`（即 `deliverables/U-standalone-host-截图/` 两棵子树；
  两端都在 `c9033ae..db1583a` 区间内）。输出 **36 条**：`M` 35 条、`D` 1 条（`S19-P2-SSH(未挂载)-1440x900.png`）、
  `A` 1 条（`S19-P2-SSH-1440x900.png`，N1 改名）。
- 35 张 `M` 文件名（顺序编号）：S01、S03、S04、S05、S07、S09、S10、S12、S13、S16、S17、S20、S22、S23、
  S24、S25、S26、S27、S28、S29、S30、S34、S35、S36、S37、S38、S39a、S39b、S40、S41、S42、S43、S46、
  S47a、S47b（各 `Sxx-<页面>-<状态>-<视口>.png`）。
- **未变字节**：S02、S06、S08、S11、S14、S15、S18、S19（文件名改了，像素不变）、S21、S31、S32a、S32b、
  S33、S44、S45（换了生产 kernel 路径但渲染结果不变）、S48。
- **之前漏列的 15 张**（评审 8.5 观察 1，本次补入）：S01、S04、S05、S07、S10、S12、S13、S17、S20、S24、
  S40、S41、S42、S43、S46——K3 的公共态 `open`（绿点）/只读发送栏等公共改动会波及所有会话图。
- **补错一处**：老版清单把 **S45** 写成「本轮重拍」，实际字节与 `a9e160d` 一致（K1 换的是生产 kernel 路径，
  渲染结果不变），本表按实测不再列它；但 S45 的**证据仍成立**（走生产 `createPreloadKernel`，§11.1）。

---

## 2. S01–S48 清单（51 张）

文件名 = `<编号>-<页面>-<状态>-<视口>.png`，全部位于 `deliverables/U-standalone-host-截图/`，PNG 实测尺寸与视口一致。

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
| S19 | P2 | SSH（xterm 渲染 + 守卫条） | 1440×900 | `S19-P2-SSH-1440x900.png` |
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
| S41 | P9 | 历史（含未分类分组） | 1440×900 | `S41-P9-历史(含未分类分组)-1440x900.png` |
| S42 | P10 | 查看器（打开） | 1440×900 | `S42-P10-查看器-1440x900.png` |
| S43 | P11 | 设置（未设置保留天数） | 1440×900 | `S43-P11-设置(未设置保留天数)-1440x900.png` |
| S44 | P11 | 守卫规则弹层 | 1440×900 | `S44-P11-守卫规则弹层-1440x900.png` |
| S45 | P12 | 启动失败 | 1440×900 | `S45-P12-启动失败-1440x900.png` |
| S46 | P12 | 已停止（崩溃后） | 1024×640 | `S46-P12-已停止(崩溃后)-1024x640.png` |
| S47a | P13 | 设备区（空） | 1440×900 | `S47a-P13-设备区(空)-1440x900.png` |
| S47b | P13 | 设备区（占用） | 1440×900 | `S47b-P13-设备区(占用)-1440x900.png` |
| S48 | 跨页 | 令牌一致性 | 1440×900 | `S48-跨页-令牌一致性-1440x900.png` |

与前一轮的差别（逐行）：

- S19：从「P2 停在 s1」变成 **P2 切到 s3（SSH 页签被选中、pane=s3）且 xterm 真的渲染**：屏幕上是
  `$ uptime / $ ls /srv / $ tail -f …` 的会话内容，红色「Blocked reboot — B 类：重启主机」守卫条在
  xterm 之上不遮画面；`ssh/terminal-load-failed` 不再出现（资产来自同源 `shell/vendor/xterm/`，§10）。
- S41：历史面板的「未分类」分组里真的有 `人工临时 / COM5`（B10 修好）；过滤条「仅显示未分类」+ [显示全部] 同屏。
- S42：从「查看器没打开」变成 **P10 查看器打开**：行号区间、来源过滤（RX）、「过滤只作用于已加载的 5 行」常驻提示、
  长行 nowrap 省略号（DOM 里仍是全文，可复制）。
- S45：P12 卡的 `code · message` 位有值：`host/start-failed · boot: cannot bind COM3（端口被别的程序占用）`；
  本轮这张图走的是**生产 preload kernel**（§11.1），不再是驱动自造的接缝。
- S47a / S47b：设备区真的挂在侧栏下层（高 180px）；空内容区按 S03 改成「图标 + 选择一个会话 + 副文」，
  **无按钮**（N3）。
- 本轮重拍集与「有意同屏」清单见 §1；未列出的行沿用上一版（本轮改动只在生产 preload kernel、
  空态文案、弹层挂载与只读发送栏，均不影响它们），没有把旧图当新证据。

---

## 3. P12 双路径（两张）

| 路径 | 文件 | 画面 |
|---|---|---|
| 主机启动失败 | `S45-P12-启动失败-1440x900.png` | 主进程 `host/start-failed` 经 **`io-workbench:host-failed`** 通道到渲染层 → P12「主机启动失败」+ 副文「串口与 SSH 由主机提供；主机未启动时无法打开会话。」+ `code · message` 等宽位有值 + [重试]/[退出]。卡片 420×221，**视口中心偏移 (0, 0)**。 |
| 运行中崩溃 | `S46-P12-已停止(崩溃后)-1024x640.png` | 真崩溃（替身整台下线 → 壳自己的重连退避 3 次用尽 → `crashed`）后进 P12：顶栏 chip「主机异常」（红）、danger 横幅「主机已停止：5 个会话已断开」+ [重试]、树全行灰、内容只读；卡片 420×185，**1024×640 下中心偏移 (0, 0)**。 |

S46 的 `code · message` 位**仍为空**：崩溃是连接先断、主机从未给出错误码，这里如实留空（不是 B3 的那条
启动失败路径）。B3 要的是「启动失败能显示码与消息」，由 S45 证明；两条路径的标题/副文明细见 §4/§6。

---

## 4. 三条硬检查（逐张口径 + 结论）

### ① 任一截图里 `--sh-*` 之外的颜色为 0 —— **通过**

- `shell/window.html` 的 `<style>` 颜色字面量只在 `@sh-tokens:generated … @sh-tokens:end` 区间；
  `test/shell-tokens.test.mjs` 的「no literal color outside --sh-*」实扫通过。
- 本轮新增「令牌桥非自引用」静态断言（防 B1 回潮）：`SHELL_TOKEN_CSS` 的每条声明不许在值里引用自己
  （循环引用会让计算值作废）；跨令牌引用（阴影引用 `--sh-border-2`）合法，不属于自引用。
- 真窗口抽查：`body` 底色 `rgb(14,16,19)` = `--sh-bg-0`，`--sh-titlebar-h=48px`，`--sh-control-h=28px`。

### ② 任一弹层圆角 16、外框 `.5px` —— **通过**（真 Electron 计算值 + 源码）

真窗口 `measure` 探针实测（`getComputedStyle` + `getBoundingClientRect`）：

| 弹层 | 截图 | 实测 `borderRadius` | 作者值（inline）外框 | 说明 |
|---|---|---|---|---|
| P3 新建会话 | S25 | **16px** | `.5px solid var(--sh-border-2)` | 原本就是 16 |
| P6 关闭主机 | S34 | **16px** | `.5px solid var(--sh-border-2)` | 本轮 10px → `var(--sh-radius-5)` |
| P7 未分类清理 | S38 | **16px** | `.5px solid var(--sh-border-2)` | 本轮 10px → `var(--sh-radius-5)` |
| P12 启动失败 / 已停止 | S45 / S46 | **16px** | `.5px solid var(--sh-border-2)` | 本轮 10px → `var(--sh-radius-5)` |
| P4 浮层（失败 toast） | S32b | **16px** | 无（C19 toast 无外框） | 本轮 8px → `var(--sh-radius-5)` |
| P10 查看器外壳 | S42 | **16px** | 由 `--dsl-radius-panel` → `--sh-radius-5`（桥接） | 沿用 `dsl-sheet`，不是本轮改动 |

口径说明（重要，避免误读）：`getComputedStyle().borderTopWidth` 在 DPR=1 的窗口里报 **1px**——这是 Chromium
把 `.5px` 对齐到设备像素的**used value**；作者值与样式表里都是 `.5px`（报告里同时记录了 `inlineBorder`）。
`.5px` 外框的判定以声明值为准，所有弹层都是 `--sh-hairline` 系。

**可见性是另一条证据，P7 以前不成立**（评审 K2）：S38/S39a/S39b 的 `measure` 现在给出
`[data-sh-uncat-prune-overlay]` rect **1440×900 /（S39b 同）**、卡片中心偏移 **(0, 0)**、S39b 的
`[data-sh-uncat-error="failed"]` 在视口内；截图里能同时看到统计句、`[清空]` 与 danger 错误条。
P3 的 `sh-new-overlay` 同样测得 1440×900、卡片中心偏移 x=0、距顶 `12vh`（§11.7）。

源码级：`shutdown.js` / `uncat-prune.js` / `rename.js` 的卡片圆角都取 `var(--sh-radius-5)`，无 `10px` / `8px`
字面量（`test/u36-shell-fixes.test.mjs` 断言，K2 另断言 P7 的 fixed/dialog 层）。P4 无「整卡」——它是
C13 行内编辑器；其浮层（失败 toast）统一到 16。

### ③ 任一 pending 行同时具备半透明 + pill + 操作禁用 —— **通过**

- 源码：`close.js` pending 行 40% / opening 70%、`[data-sh-close-pill]`、「关闭中/打开中」pill、
  `[data-sh-tree-close]` 与 `⋯` 在 pending 期间 `disabled`；`rename.js` 的 pending 虚线底 + 行不可再编辑。
- 截图证据：S12（打开中，黄点+pill+⋯禁用）、S13（关闭中，40%+灰点+pill+× 禁用）、
  S32a（保存中，1px 虚线底）、S33（P5 关闭中，行灰仍在树内）。
- **不再引用 S22**：S22 是 P2 只读（关闭中），不是树行 pending 三件套；K4 后它的证据是
  「发送栏禁用 + 6/6 动作按钮 disabled + placeholder 说明原因」。
- 每张图在 1 秒静默后落盘，pill 没有被回执提前清掉。

---

## 5. 不可复现 / 降级清单（**只剩 2 条诚实边界**）

当前没有任何「目标态不可达」的行。S19 的 xterm 与 P3 的页内块都已在第 2 轮关闭（§10/§11）。

注记（不是缺陷，写清口径）：

1. **P12 崩溃态的 `code · message` 位为空**（S46）：连接先断、主机没给错误码——如实留空，不编一个码。
2. **S42 只有「过滤只作用于已加载的 N 行」这一道提示可见**：另一道是行数/字节驻留闸门（`coverageLimited`），
   只有真的撞到 40000 行 / 16 MiB 才出现；本轮用 5 行页面拍目标态，两道闸门的文案与阈值由
   `test/log-viewer-ui.test.mjs` 分别逼出来（不靠截图）。

N4（两条待 owner 判定的集成口径，**不阻塞**）：P9/P10 的弹层遮罩只盖内容区、壳侧栏仍可点（S42 中
`x=60` 不随弹层变暗）；S04 要求的「顶栏进度文案」在 `shellQuitSeparate=true` 时没有顶栏落点。
两条都是「沿用页面 + 新壳分区」的归属问题，先由 P6 按钮进度（S36 实测 `正在退出…（0/5）`）承担可见性。

**N4 已定（owner 委托协调者拍板，本批落记录）**：

| 项 | 决定 | 落地口径 |
|---|---|---|
| P9/P10 遮罩是否覆盖壳侧栏 | **是**（按 C15：弹层遮罩盖整窗） | 当前 S42 只盖内容区（`x=60` 不随弹层变暗），记为与 C15 的目标差；本轮不改代码，留作后续接入 |
| S04 顶栏进度文案 | **由 P6 按钮进度承载** | 壳顶栏**不画** `dsl-quit-banner`，S04 的「顶栏进度」**记为偏差**（不是缺陷）；证据是 S36 的 `正在退出…（0/5）` |
| S39a 空态文案「没有可清理的内容」 | **接受不改** | UI 规格 §10 的 S39 只要求「空态 [清空] 禁用」，统计句不是硬要求；S39a 现状合规 |

---

## 6. 缺陷清单（B1–B11 逐条状态 + 证据）

| 编号 | 缺陷 | 本轮状态 | 证据 |
|---|---|---|---|
| **B1** | 令牌桥自引用 → 真窗口里所有 `--sh-*` 全空 | 首轮已修；**本轮补静态回归** | `SHELL_TOKEN_CSS` 直接给值；`shell-tokens.test.mjs` 新增自引用断言 |
| **B2** | 壳模式 rail 空列 → 会话页只占 302px | 首轮已修 | `dsl-workspace-solo`；S01/S06/S07 内容区满宽 |
| **B3** | 启动失败不可达，P12 的 `code · message` 恒空 | **已修（生产接缝已接）** | 生产 kernel 抽到 `shell/preload-kernel.mjs`，`connect()` 返回的对象**直接带** `onHostFailed`（委托同一份「最后一帧补发」）；`shell/preload.mjs` 与驱动 preload 都只是 `createPreloadKernel(ipcRenderer)` 的暴露者。`shell/main.mjs` 失败时开窗并经 `io-workbench:host-failed` 发送 `{code,message}`（`did-finish-load` 后）。S45 走生产 kernel 复拍：`host/start-failed · boot: cannot bind COM3（端口被别的程序占用）`。回归：`test/preload-seam.test.mjs` 直接用生产工厂断言 `connect().onHostFailed` 与最后一帧补发；`u36-shell-fixes` 的挂载层也已改成用生产 kernel |
| **B4** | `setTimeout` detached 调用 → P3/P4 的 RPC 发不出 | 首轮已修；**本轮补回归** | `scheduleOf` / `renameScheduleOf` 闭包；`u36-shell-fixes.test.mjs` 用「非全局 `this` 即抛」的全局定时器夹具实测 15s / 3s 都挂得上 |
| **B5** | 壳总装同样 detached → 重连停在第一跳 | 首轮已修；**本轮补回归** | `shell-wiring.js` 闭包；同一夹具实测断线排上 1s 退避 |
| **B6** | `onFrame` 取错层 → `host.state=error` 进不了 P12 | 首轮已修 | 先认 `type` 再退回 `raw.data`；S46 崩后 P12 可见 |
| **B7** | P6/P12 卡片不居中（fixed 包含块 / 缺 overlay 样式） | **已修** | ① `renderP12` 原来**根本没有** overlay 样式（P6 有），于是成了 `.dsl-panel` 的 flex 子项——本轮补 `style: STYLE.overlay`；② 容器查询的 `container-type` 从 `.dsl-panel` 下移到新 `.dsl-panel-inner`，P6/P12 浮层挂在该层**之外**，包含块回到视口。实测 S45 卡中心偏移 (0,0)、S46 (0,0)、S34 (0,0)、P12 overlay 1440×900 |
| **B8** | §10 硬检查②：圆角只有 P3=16 | **已修** | P6/P12、P7 → `var(--sh-radius-5)`；P4 浮层 8→16；P3 原 16。实测四类弹层计算值 16px、外框作者值 `.5px`（§4②） |
| **B9** | 树激活不驱动 P2（点 SSH 行 pane 仍是 s1） | **已修（含 xterm 渲染）** | `tree.js` 的 `onSelect` 增加 `props.onActivate`；壳侧栏槽把它接到 `logModel.activateSession`；另经 `shellWiring.onFrame` 消费 E12 `session.active`（别的窗口/agent 选中也切）。S19：SSH 页签选中、`pane=s3`，**xterm 画面与红色守卫条都在**（同源资产，见 §10）；挂载测试实测点 s2 行后 `[data-dsl-pane="s2"]` 出现 |
| **B10** | 历史/归档：`unrecorded`、未分类分组不出现、查看器打不开 | **已修** | 产品侧：历史**浏览器投影**在 `project` 作用域补回未分类桶（`recentHistory` 等其它消费者保持既有隔离断言）；查看器长行被 `dsl-history-log` 的 `pre-wrap` 盖掉 → 加 `.dsl-log-viewer-body .dsl-log-msg.dsl-log-clip` 的 nowrap 省略号。驱动侧：S42 改走「[显示全部] → 行内『查看』」真实入口并选来源过滤；每张图清空 localStorage。S41 未分类组有 `人工临时`；S42 查看器打开、N 行提示、长行省略 |
| **B11** | 壳窗口没有设备区挂载点 | **已修** | `shell/window.html` 新增分割条 + `#sh-device-slot`（高 180、可拖 120–320）；`shell/host.mjs` 挂 `shell.sidebar.devices`；`client.js` 注册 `ShellDevicesSlot`；列表/空态/占用/行内 [连接] 复用会话页的 `renderDevicesPane`（同一份 `reusableDevices`）。S47a「No devices」一行；S47b 两行、COM3 的 [连接] 显示「Connected」且 disabled；实测槽 239×180 |

> B4/B5/B6 仍是「只有真窗口才暴露」的缺陷类别；本轮给 B4/B5 补了可判定的定时器夹具，避免它们再悄悄回来。

---

## 7. 全量回归（Windows）

`npm test`（`node --test --test-isolation=none "test/*.test.mjs"`），**无沙箱的宿主会话**：

- **tests 1467 / pass 1462 / fail 0 / skipped 5 / cancelled 0**，`exit=0`，耗时约 188s。
- 基线（合并 main 后、两轮改动前）：**1440 / 1435 / 0 / 5**。两轮新增 **27 条**测试（§9 的 12 条 +
  §10 的 5 条 xterm 资产 + §11 的 10 条 K1–K7），无删除、无跳过、无放宽既有断言。
- 5 条 skipped 与首轮同源（POSIX 文件模式 / 平台条件），不是本轮改动。
- 说明：这套用例里的 `lock:` 组需要真命名管道与真子进程，在**工作区沙箱**里会 `spawn EPERM`；上表数字来自
  无沙箱会话（与 CI 口径一致）。

构建与守卫：

- `node scripts/build-client.mjs`：**零 diff**（构建产物与源码一致；运行后 `git status` 无变化）。
- `git diff --diff-filter=D c9033ae..HEAD -- test/`：**空**（没有删除任何既有测试）。
- `client-src` 每个模块仍可独立 import；`inspectClientBundle` 的借用者守卫通过。

---

## 8. 复跑与清理

- 复跑：直接执行 §1 的命令；`--only S01,S02` 只拍指定行。驱动每次写临时页到 `shell/`（`drive-u36-*.html`、
  `drive-boot.js`、`drive-seed.html`），已在 `.gitignore` 里按文件名忽略，跑完 `git status` 仍干净。
- 本轮清理：`.u36-probe/`、`.u36-shots/`、`.u36-*.json/.log`、`shell/drive-u36-*.html`、`shell/drive-boot.*`、
  `shell/drive-seed.html`；上一轮的 `S42-P10-查看器(未打开)-*.png` 已删除（新文件名为 `S42-P10-查看器-*.png`）。
- 截图清单、每张的步骤/调用记录与计算值：`.u36-final-shots.json` / `.u36-final-shots.log`（运行产物，不入库；
  结论已落盘到本记录）。

---

## 9. 本轮新增回归测试（17 条，`test/` 下；原表编号有笔误，见本节末注）

| 文件 | 用例 | 守的缺陷 |
|---|---|---|
| `test/u36-shell-fixes.test.mjs` | B4 new-session 默认定时器闭包（15s 真的挂上） | B4 |
| 同上 | B4 rename 默认定时器闭包（3s 真的挂上） | B4 |
| 同上 | B5 shell-wiring 默认退避闭包（断线排上 1s） | B5 |
| 同上 | B8 四个文件无 10px/8px 卡片圆角、卡片取 `--sh-radius-5` | B8 |
| 同上 | B8 渲染出的 P6 卡片圆角 = `var(--sh-radius-5)`、外框 `.5px` | B8 |
| 同上 | B3 主进程：失败也开窗并把 `{code,message}` 发到 `host-failed`；`--shell=never` 不开窗 | B3 |
| 同上 | B3 模型层：`startFailed` → 标题「主机启动失败」+ `code · message` + 不请求关窗 | B3 |
| 同上 | B10 项目作用域下历史投影给出未分类桶，其它项目仍隔离 | B10 |
| 同上 | B9 真挂载：点树行后 P2 切到该会话 | B9 |
| 同上 | B11 真挂载：设备区挂载点、空态一行、占用行 [连接] 禁用 | B11 |
| 同上 | B3 真挂载：`host-failed` 到渲染层后 P12 显示 `code · message` | B3 |
| `test/shell-tokens.test.mjs` | 令牌桥非自引用（B1）静态断言 | B1 |
| `test/u36-shell-xterm.test.mjs` | 插件路径仍是 `/serialLog/vendor/*`（未注入） | B9 收尾 |
| 同上 | 壳基址解析成同源绝对 URL（import 与 link 共用） | B9 收尾 |
| 同上 | 四个 vendored 文件存在、与安装包逐字节一致、ESM 真导出 Terminal/FitAddon/SearchAddon | B9 收尾 |
| 同上 | CSP 只放宽同源样式：`style-src 'self'`、`script-src 'self'`、`connect-src 'none'`、无远程源 | B9 收尾 |
| 同上 | 三处接缝（preload/host/驱动页）提供同一个 `vendorBase` | B9 收尾 |

另：`test/u36-shell-fixes.test.mjs` 的挂载层用**真 React UMD + 真 `shell/host.mjs` + 真 `client.js` + jsdom**，
与 `shell-mount.test.mjs` 同一套真挂载，不是叉形替身。

> 笔误注（本批只记不改）：上表共 **18 行**，不是 17 条——`u36-shell-fixes` 实际 12 行、`shell-tokens` 1 行、
> `u36-shell-xterm` 5 行；§7 的「§9 的 12 条」是对的。条数以 `test/` 文件本身为准。

---

## 10. 同轮收尾：S19 壳内 xterm 资产落地（关闭最后一个缺口）

### 10.1 资产（随仓库提交，附上游许可证）

| 文件 | 字节 | 来源 |
|---|---|---|
| `shell/vendor/xterm/xterm.mjs` | 344,970 | `@xterm/xterm@6.0.0/lib/xterm.mjs` |
| `shell/vendor/xterm/xterm.css` | 7,112 | `@xterm/xterm@6.0.0/css/xterm.css` |
| `shell/vendor/xterm/addon-fit.mjs` | 1,967 | `@xterm/addon-fit/lib/addon-fit.mjs` |
| `shell/vendor/xterm/addon-search.mjs` | 39,031 | `@xterm/addon-search/lib/addon-search.mjs` |
| `LICENSE` / `LICENSE.addon-fit` / `LICENSE.addon-search` | 1,261 / 1,103 / 1,103 | 三个包的上游 MIT 许可证 |

与 `host/xterm-assets.js` 的四个精确路由是**同一份 npm 包的两个出口**：`test/u36-shell-xterm.test.mjs`
逐字节比对，包一升级而 vendor 没跟就会红。走同源文件，不跨源 HTTP（壳 CSP `connect-src 'none'` 不动）。

### 10.2 基址接缝（插件路径一个字没改）

- `window.ioWorkbench.assets.vendorBase = './vendor/xterm'`：**权威**在 `shell/preload.mjs` 的 kernel；
  `shell/host.mjs` 给旧 preload 兜底；截图驱动页（`drive-boot.js`）同形注入。
- `client-src/lib/ssh-terminal-viewport-constants.js` 的 `xtermVendorBase()` 把它按 `document.baseURI`
  解析成**同源绝对 URL**。为什么必须绝对：同一个基址要喂两个解析器——动态 `import()` 按**脚本**
  （`client.js` 在仓库根）解析，样式 `link` 按**文档**（`shell/window.html`）解析；相对路径会分裂成
  `u36/vendor/…` 与 `shell/shell/vendor/…` 两个错地址（本轮实测踩过）。
- `terminal-runtime.js` 的三个 `import()` 与 `terminal-view.js` 的样式 `link` 都从 `xtermAssetPath()` 取；
  插件（无注入）仍是 `/serialLog/vendor/xterm.mjs|addon-fit.mjs|addon-search.mjs|xterm.css`，行为不变。
- `shell/window.html` CSP：`style-src 'self' 'unsafe-inline'`（外链 xterm.css 需要 `'self'`）；
  `script-src 'self'`、`connect-src 'none'` 原样，**没有**任何远程源，也没有 `webSecurity:false`。

### 10.3 真 Electron 证据（S19，1440×900）

- `.xterm-screen` 实测 **1115×660**、`display:block`；`document.styleSheets` 里能查到
  `file:///…/shell/vendor/xterm/xterm.css` → 样式真的生效（不再是「无 CSS 的裸文本」）。
- 画面是 SSH 会话内容（`$ uptime` / `$ ls /srv` / `$ tail -f /srv/logs/app.log` … `[14:32:09] INFO healthz ok`），
  红色「Blocked reboot — B 类：重启主机」守卫条在 xterm 之上不遮画面。
- 渲染层不再出现 `ssh/terminal-load-failed`，也没有 CSP violation；只有 Electron 自带的
  dev-mode security warning（与资产无关）。
- 驱动侧修了一个会让「代码改了图没变」的坑：同一个 `--user-data-dir` 跨运行会缓存 `../client.js`，
  `main.mjs` 现在开拍前 `session.defaultSession.clearCache()`（§1）。
- 复拍：整套 **51/51** 又跑了一遍（验证新 CSP 不影响任何页面），**只替换 S19 这一张**；其余 50 张的
  可见状态不变（改动只在 CSP 头、资产基址与驱动缓存清理，均不可见）。

### 10.4 回归（`test/u36-shell-xterm.test.mjs`，5 条）

壳基址解析到 `shell/vendor/xterm/*`（绝对 URL）/ 插件仍是 `/serialLog/vendor/*`、四个 vendored 文件存在
且与安装包逐字节一致并真能 `import()` 出 `Terminal/FitAddon/SearchAddon`、CSP 只放宽同源样式（脚本仍
`'self'`、连接仍 `'none'`、无远程源）、基址只住在生产 kernel（preload/驱动 preload 复用工厂）。全量数字见 §7。

> 收尾提交：**`f8f11dc`**（资产 + 基址接缝 + CSP + 测试 + S19 复拍 + 本记录，21 files changed）；
> 本记录的补记在紧随其后的 docs 提交里（`git log -1`）。

---

## 11. 评审第 2 轮：K1–K7 收口（逐条证据）

评审报告：`deliverables/U36-评审报告.md`（`fdc66fc`，🔴 7 阻塞）。本轮按条修，全部有复拍或测试证据。
本轮提交：**`db1583a`**（55 files changed：生产接缝 + 客户端修复 + 51 张复拍 + 测试 + 本记录）；
记录补记在紧随其后的 docs 提交里（`git log -1`）。

### 11.1 K1：B3 的生产接缝（真壳可达）

- **洞**：`onHostFailed` 只挂在 `window.ioWorkbench` 顶层，`connect()` 返回的接缝对象里没有；而
  `build-client` 用 `connect()` 当 `windowBridge`，`shutdown.js` 只认 `windowBridge.onHostFailed`。
- **修**：把生产 kernel 抽成 `shell/preload-kernel.mjs` 的 `createPreloadKernel(ipcRenderer)`：
  `connect()` 返回的对象**直接带** `onHostFailed`（委托同一份「最后一帧补发」，不复制逻辑）；
  `shell/preload.mjs` 与 `scripts/u36/capture/preload-u36.mjs` 都只做
  `contextBridge.exposeInMainWorld('ioWorkbench', createPreloadKernel(ipcRenderer))`；
  `drive-boot.js` **不再构造 `window.ioWorkbench`/`onHostFailed`**。截图驱动的 `main.mjs` 实现同一组
  `io-workbench:rpc` / `io-workbench:subscribe` IPC（内部映射到剧本主机的 `u36:*` 记账通道）。
- **测试**：`test/preload-seam.test.mjs` 直接用生产工厂断言 `connect().onHostFailed` 是函数、最后一帧
  补发/退订、rpc/events/stream 的 IPC 形状；`test/u36-shell-fixes.test.mjs` 的挂载层改成用
  `createPreloadKernel(fakeIpc)` 当 `window.ioWorkbench`（B3 挂载用例走生产 kernel）。
- **复拍**：S45 用生产 kernel 路径重拍，`code · message` = `host/start-failed · boot: cannot bind COM3（端口被别的程序占用）`。

### 11.2 K2：P7 弹层在视口里

- **根因**（评审的「fixed 包含块」现象）：P7 从树槽（侧栏 React 根）里画，overlay 是 `position:fixed`
  但**没有 z-index**，于是在侧栏的绘制顺序里被后面的 `.sh-content`（`position:relative`）盖住：
  遮罩只出现在 264px 侧栏、卡片中心落在内容区下面（S38/S39a 甚至字节相同）。
- **修**：`UNCAT_PRUNE_STYLE.overlay` 加 `zIndex: 'var(--sh-z-dialog, 30)'`（§7.4 的 dialog 层）。
- **证据**：`measure` 实测 `[data-sh-uncat-prune-overlay]` = **1440×900**、卡片中心偏移 **(0, 0)**
  （S38 400×151、S39a 400×133、S39b 400×195）；S39b 的 danger 错误条 `[data-sh-uncat-error="failed"]`
  rect 366×36 在视口内，截图里同时有统计句/`[清空]`/错误条。测试 `K2` 断言 fixed + dialog 层 + 错误条在弹层内。

### 11.3 K3：P6 剪断清单不再是空的

- **根因**：场景夹具用了内部态 `state:'connected'`，而 `CUT_STATES` 只认公共态 `opening/open/closing`。
- **修**：`NORMAL` 投影改用公共态 **`open`**；`dotClassForState` 把 `open` 归绿、`closing/closed` 归灰
  （否则公共态在树/标签上会落成琥珀）。S35 另置 `CUT_LIST`（s1 `openedBy=agent`、s2 `flashing:true`），
  三处列表来源（sessions.list / serialLog/session.list / host.status）一起换；S36 的 `host.shutdown`
  total = 会话数并在树上展开所有分支。
- **证据**：S34 有 5 行剪断清单（`[data-sh-quit-row]` rect 406×24）；S35 warning 条 +
  `[data-sh-quit-agent]` 69×16 与 `[data-sh-quit-flash]` 45×16 两枚徽标；S36 进度 **`正在退出…（0/5）`**，
  `cutRows=5`、`treeSessions=5`（eval 实测）。测试 `K3` 断言 `cutListOf` 只收公共态、P6 渲染出两枚徽标。

### 11.4 K4：S22 只读发送栏

- **根因**：pane 的只读只认全局 `readOnly`（崩溃/停止）；关闭中的 `disconnecting`（模型
  `#freezeForClose`）没有接到动作行/发送栏；另外 2s 一次的 session/list 轮询会用旧 `open` 把
  `disconnecting` 冲掉（真 Host 在关闭在飞时报公共态 `closing`，夹具没照抄）。
- **修**：`paneReadOnly = readOnly || state === 'disconnecting'`，动作行全部按钮（copy/pause/clear/
  filter/autoscroll/hex + search）统一 disabled；`sendBlocked` 含只读；placeholder 改成
  `sendPlaceholderClosing`（「会话关闭中，不能再发送」）等**原因文案**；`[发送]` 的 disabled 样式从
  「55% 不透明的一片蓝」改成 muted 底/字（评审按像素判过）。夹具：S22 改点**标签页 ×**（模型自己的
  关闭出口），并让关闭后的 session/list 返回 `closing`。
- **证据**：S22 eval = `{sendDisabled:true, placeholder:'Session is closing; sending is disabled',
  actionButtons:6, actionDisabled:6}`；截图上 [发送] 变暗、placeholder 说明原因、冻结横幅在。测试 `K4`
  在真挂载里点标签 × 后断言同样三件套。

### 11.5 K5：S03/S09/S16 不再残留 pane（含 N3）

- **根因**：三个列表来源没同步置空，树空了但会话模型还收养着 NORMAL。
- **修**：S03/S09 的 `sessions.list` / `serialLog/session/list` / `host.status` 全置空；S16 的树列表用
  `NO_ACTIVE`、会话模型列表置空（否则模型会自动选中第一条）。N3：壳里 P2 空内容区改成
  「图标 44px + 「选择一个会话」+ 副文」，**无按钮**（唯一主按钮在 P1 空态卡）；插件模式保留原按钮
  （既有 `port-list` 用例仍按它开新建卡片）。
- **证据**：S03/S09/S16 截图上没有标签页/日志墙残留，S03 内容区只有图标+标题+副文；S47a/S47b 的空内容区
  同口径、也没有按钮。测试 `K5/N3` 在真挂载里断言 title/hint 存在、空内容区 button 数 = 0。

### 11.6 K6：S23 烧录态

- **根因**：`state:'flashing'` 帧其实被消费了（标签点变蓝），但 ① UI 没有烧录中的顶部黄条、发送栏也不
  禁用；② 2s 的 session/list 轮询用旧 `open` 把 flashing 冲掉（真 Host 的 serial 会话在烧录时就是
  `flashing`，夹具没照抄）。
- **修**：`isWriteBlockedState` 认 `flashing`（发送/再烧录都禁用）；P2 增加
  `.dsl-presence-flashing` 顶部黄条（`stateFlashing` + `flashHint`）；placeholder 用
  `sendPlaceholderFlashing`；S23 的列表来源返回 `FLASHING`。
- **证据**：S23 eval = `{flashingBanner:true, bannerRect:1144×49, flashRows:1, sendDisabled:true,
  placeholder:'Flashing; the serial port is paused'}`；截图上黄条 + `flash` 来源行 + 变暗的 [发送]。测试 `K6`。

### 11.7 K7：P3 是 C15 弹层

- **根因**：`SHEET_STYLE.overlay`（fixed/inset/12vh/居中）定义了却从未应用到包裹层；且弹层原本挂在
  `.dsl-panel-inner`（`container-type` 的包含块）里，只是一个页内块。
- **修**：P3 包裹层加 `style: SHEET_STYLE.overlay`，并把 `renderNewSessionSheet` 移到
  `.dsl-panel-inner` **之外**（与 P6/P12 同一处）；遮罩覆盖整窗。
- **证据**：`measure` 实测 `.sh-new-overlay` = **1440×900**（S30 为 1024×640），`.sh-dialog` 宽 **480**、
  中心 x 偏移 **0**、y=108（=12vh×900；S30 为 77 ≈ 12vh×640）；S25–S30 全部重拍。测试 `K7` 断言
  overlay 是 fixed/inset0/12vh/flex-start + 卡片 480。记录 §5 的 P3 注记已删除。

### 11.8 N1 / N4

- **N1**：`S19-P2-SSH(未挂载)-1440x900.png` 改名为 **`S19-P2-SSH-1440x900.png`**（状态列同步「SSH」），
  旧文件删除，不再与「xterm 已渲染」自相矛盾。
- **N4**：两条 owner 判定项写进 §5（P9/P10 遮罩是否覆盖壳侧栏、S04 顶栏进度落点），不阻塞；
  当前 S36 的按钮进度 `正在退出…（0/5）` 是可核对的进度证据。**第 2 轮后已定**（§5「N4 已定」表）：
  遮罩**要**盖壳侧栏（按 C15，现状记为与 C15 的目标差）；S04 顶栏进度**由 P6 按钮进度承载**、壳顶栏不画
  `dsl-quit-banner`（记为偏差）；S39a 空态文案「没有可清理的内容」**接受不改**（§10 S39 只要求空态 [清空] 禁用）。

### 11.9 本轮新增回归测试（10 条）

| 文件 | 用例 | 守的评审项 |
|---|---|---|
| `test/preload-seam.test.mjs` | 生产 `connect()` 带 `onHostFailed` | K1 |
| 同上 | 启动失败最后一帧补发 / 退订即停 | K1 |
| 同上 | `connect()` 的 rpc / events / stream IPC 形状 | K1 |
| 同上 | preload 与驱动 preload 共用工厂、驱动页不自造接缝 | K1 |
| `test/u36-shell-fixes.test.mjs` | P7 弹层 fixed + dialog 层 + 失败态错误条在弹层内 | K2 |
| 同上 | 公共态 open 进剪断清单 / 标签点 open 绿、closing 灰 | K3 |
| 同上 | 关闭中 pane：动作行全 disabled、发送栏禁用、placeholder 说明原因 | K4 |
| 同上 | 壳里空内容区 = 图标+标题+副文、无按钮 | K5/N3 |
| 同上 | flashing：顶部黄条、发送栏禁用、placeholder 说明烧录 | K6 |
| 同上 | P3 overlay 是 fixed/12vh/480px 的 C15 弹层 | K7 |

（`test/u36-shell-xterm.test.mjs` 的接缝用例同步改成「基址只住在生产 kernel」，仍是同一条断言口径。）
