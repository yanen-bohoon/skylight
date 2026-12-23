# 截图基准与来源（screenshots/）

## 第一批闸门（S01 / S04 / S05，深色，同一次实拍）

| 文件 | 状态 | 内容 |
|---|---|---|
| `S01-main-dark-empty-0.4.0.png` | 主窗空闲 | 空树、无会话、设备状态卡「未发现设备」、空终端图标 |
| `S04-log-active-dark-0.4.0.png` | 活跃日志（顶部） | 1,000 行、贴底前的顶部态、「下方还有 979 行 · 跳到底部」 |
| `S05-log-scrolled-dark-0.4.0.png` | 活跃日志（底部） | 滚到底、「上方还有 979 行」、最后 20 行 |

实拍条件（2026-12-19 +08:00）：

- **安装版** Skylight `0.4.0`（`C:\Users\Administrator\AppData\Local\Programs\Skylight\Skylight.exe`，
  FileVersion 0.4.0），内容区 **1280×820**、`devicePixelRatio=1`、窗口 100% 缩放、深色主题。
- 截图方式：CDP `Page.captureScreenshot`（`fromSurface:true`），直接拍 `shell/window.html` 渲染视口，
  不含原生标题栏；与旧闸门图的客户端区域口径一致。
- **UI 是安装版**；Host 是隔离的 0.4.0 源码快照 fixture（commit `73120cf`，`client.js` SHA
  `5dbeba5d73755141c4c94b223a8325f4254e2b6200e3c6055df0b93092a8b309`，与安装版/旧快照 B 逐字节相同）。
  fixture 用模拟串口（`BENCH-SIMULATED` · 921600，会话名 `log viewport simulated serial`，
  1,000 行 × 80 字节，每行 2 ms），**没有接真实设备**。
- 安装版通过命名管道 hello 附着到 fixture Host：运行期间没有安装版自己的 Host 子进程
  （`ownHostChildren: []`），未触碰现有 Host（本机当时没有 Host 在运行）。
- 隔离：`--user-data-dir=D:\rune-ref-profile\ud`、`SKYLIGHT_HOME=D:\skylight-retest-round-ref`；
  未覆盖 `HOME/USERPROFILE`（壳与 fixture Host 必须用同一个 `os.homedir()` 管道名）。
  真实用户数据前后一致：`%APPDATA%\Skylight` 82 文件 / 15,298,862 字节，`%LOCALAPPDATA%\skylight` 0 文件。
- 主题：新 profile 默认跟随系统（本机为浅色），用 `localStorage['io-workbench.shell.appearance']='dark'`
  强制深色后重载再拍。全过程证据：`../evidence/gate-refs/capture-facts.json`。

复跑（Windows Node 24）：

```powershell
# 1) 导出 0.4.0 源码快照（fixture Host 用；UI 仍用安装版）
node scripts\runtime-perf\prepare.mjs --commit 73120cf --label G --out D:\rune-ref-snapshot `
  --node-modules <repo>\node_modules
# 2) 启动 fixture Host + 安装版、建模拟会话、注入 1000 行、拍 S01/S04/S05
node deliverables\rune-prototype\scripts\capture-refs.mjs
# 输出：D:\rune-ref-work\shots\（脚本里写死，可按需改）
```

> 说明：`capture-refs.mjs` 依赖本机路径（仓库、快照、安装目录），是取证脚本不是产品代码。

## 第三批新增（S07–S12，安装版 0.4.0）

| 文件 | 内容 | 实拍条件 |
|---|---|---|
| `S07-settings-dark-0.4.0.png` | 设置弹窗（深，空背景） | 安装版 CDP，1280×820，DPR1，隔离 profile + fixture Host |
| `S08-new-session-dark-0.4.0.png` | 新建会话内联卡（深） | 同上；0.4.0 壳把新会话卡放在侧栏，不是居中弹窗 |
| `S09-device-drawer-dark-0.4.0.png` | 设备抽屉（深，COM20/COM19） | 同上；设备记录是隔离 profile 的 localStorage 夹具 |
| `S10-flashing-dark-0.4.0.png` | 烧录中（深，黄条 + 烧录日志 + 发送禁用） | 同上；fixture 模拟烧录，进度步进 800ms；0.4.0 黄条只在前 ~600ms 出现，取 t=600ms |
| `S11-settings-light-0.4.0.png` | 设置弹窗（浅，空背景） | 同上，light 主题 |
| `S12-log-active-light-0.4.0.png` | 活跃日志（浅，底部，1,000 行） | 同上，light 主题 |

> **闸门掩膜**：安装版参考图来自 CDP，不含 OS 绘制的标题栏三键；原型用 Rune `App::titlebar`
> 把三键画在内容里。img-diff 统一用 `--mask 1142,0,138,40` 排除尾随系统按钮区。

## 其他参考图

| 文件 | 来源 | 说明 |
|---|---|---|
| `S02-settings-dark-0.4.0.png` | 安装版 0.4.0 隔离冒烟（`deliverables/evidence/stable-install-20261218/06-smoke/`） | 设置浮层，深色 |
| `S04-log-active-light-0.4.0.png` | `runtime-gpu-log-viewport` 快照 B（commit `f1630e0`，UI 与 0.4.0 逐字节相同） | 浅色，1,000 行，同 fixture（旧 S04，主题标注已修正） |
| `S05-log-scrolled-light-0.4.0.png` | 同上 | 浅色，滚到底（旧 S05，主题标注已修正） |
| `S06-log-active-light-0.4.0.png` | `runtime-gpu-diagnose`（快照 B） | 浅色，2,000 行，`GPU diag simulated serial` |
| `R01`–`R07` | 12-14 DSH 面板形态 | 控件/状态参考，不是 0.4.0 壳 |
| `R08-dsh-panel-light-ref.png` | 旧 `S03`（1440×900，DSH 面板形态，英文界面） | **不是 0.4.0 壳截图**；上一单元误标为「0.4.0 浅色空态」，本轮移入 R 系列 |

## 口径提醒

- S01/S04/S05 的 1280×820 是**客户端内容区**，不是含边框的窗口外框（外框约 1296×828）。
- 旧 S04/S05 是浅色，不是文件名里的「dark」；本轮已用安装版深色实拍替换为 S04/S05，
  旧图保留为 `-light` 版本。
- S03 旧图是 DSH 面板形态，不能作为 0.4.0 闸门；0.4.0 浅色空态已由 S11 补上（空背景设置）。
