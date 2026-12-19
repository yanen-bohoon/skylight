# R5 证据：移除 Rune 原型终端顶部常驻设备摘要栏

> 日期：2026-12-19　工作区：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/rune-recon`　分支：`rune-recon`
> 基线 HEAD：`bd477ee921f811129065b79c8225fcab0c5ddfe7`（开工核对干净）
> 构建 target：`D:\rune-devicebar-target`（首次空 target 19m37s；增量 46.75s；未触碰 `D:\rune-target`）
> 本目录为 R5 新证据；`evidence/p1p2..r4`、`screenshots/` 未改。

## 1. 结论

- `content()` 顶部无条件挂载的 95px `device-card` 删除；在线/离线/无设备都不再有常驻摘要或占位。
- `host_stream_banner` 改为按需：正常「已连接」与未订阅不渲染；连接中/重连中（stale）/Host 错误/缺口/截断/归档/重基线/重连计数/重复/忽略帧/服务端与客户端丢行/队列溢出时显示，text 完整保留。
- 1280×820 下日志区 rect `y 210→115`、`h 573→668`（+95px）；日志视口 `h 553→648`；`device-card` 键/路径在 after 树 0 次。
- 虚拟滚动仍只挂载视口+overscan：`log-2000` 42→49 行（视口 +95px → 可见 21→24 行，overscan 随视口增加；未挂 2000 行；非断言放宽，见 §4）。
- 定向测试：34 passed / 0 failed（新增 1）；readonly 4/4；overflow 1/1。

## 2. 构建与产物

| 项 | before（基线 `bd477ee`） | after（本项修复） |
|---|---|---|
| 构建命令 | `cargo build --target-dir "D:\rune-devicebar-target"` | 同左（增量） |
| 耗时 | 19m 37s（空 target） | 46.75s |
| 退出码 | 0 | 0 |
| 警告 | 7（原型 crate，既有） | 7（同集合，无新增） |
| exe | `D:\rune-devicebar-target\debug\rune-skylight-prototype.exe` | 同左 |
| 大小 | 96,131,584 B | 96,129,024 B |
| SHA256 | `10C975FA48F5CC407E39155C2B7E02A71E9905471CE27B42A30B5C028ED8B98C` | `473B32255069875FBC1EB9FE9285DB4DBDB0D3E3067835E502E68CE1EDDF1142` |

原始日志：`build-before.txt`、`build-after.txt`；产物指纹：`exe-before.txt`、`exe-after.txt`。

启动预览（修复版）：
```powershell
D:\rune-devicebar-target\debug\rune-skylight-prototype.exe --scene log-active
D:\rune-devicebar-target\debug\rune-skylight-prototype.exe --scene idle
D:\rune-devicebar-target\debug\rune-skylight-prototype.exe --scene device-drawer
D:\rune-devicebar-target\debug\rune-skylight-prototype.exe --scene log-2000
# 无头截图/树（1280×820, DPR1）：
D:\rune-devicebar-target\debug\rune-skylight-prototype.exe --snap out.png --tree out.json --scene log-active --size 1280x820 --scale 1 --settle
```

## 3. 前后截图

全部 1280×820、`--scale 1`、同场景同参数；before 用 `bd477ee` 构建，after 用修复后构建。

| 场景 | before | after |
|---|---|---|
| log-active | `before/log-active.png` | `after/log-active.png` |
| idle | `before/idle.png` | `after/idle.png` |
| device-drawer | `before/device-drawer.png` | `after/device-drawer.png` |
| log-2000 | `before/log-2000.png` | `after/log-2000.png` |
| 异常提示（额外） | — | `after/host-error-banner.png` |
| 补充（README 口径复核） | — | `after/flashing.png`、`after/log-scrolled.png`、`after/log-light.png` |

## 4. 元素树与高度测量

测量脚本：`measure.py`；输入树：`trees/before-*.json`、`trees/after-*.json`；原始输出：`measurements.txt`。

### 4.1 log-active（核心场景）

| 元素 | before rect (x,y,w,h) | after rect | 差 |
|---|---|---|---|
| `sh-content` 首子元素 | `device-card` (302,40,978,95) | `tabs` (302,40,978,41) | 摘要卡消失，tab 栏居顶 |
| `tabs` | (302,135,978,41) | (302,40,978,41) | dy −95 |
| `pane-actions` | (302,176,978,34) | (302,81,978,34) | dy −95 |
| `log-area` | (302,210,978,573) | (302,115,978,668) | dy −95，**h +95** |
| `log` 视口 | (302,210,968,553) | (302,115,968,648) | dy −95，**h +95** |
| `send-bar` | (302,783,978,37) | (302,783,978,37) | 不变 |
| 挂载虚拟行 | 42 行（seq 0..41） | 49 行（seq 0..48） | +7（视口 648px / 27px = 24 可见 + overscan；仍非全量） |
| 文本「设备状态」/「未发现设备」 | 1 / 1 | 0 / 0 | 消失 |
| `device-card` 路径命中 | 5 | 0 | 消失 |
| 底部提示 | `… 下方还有 979 行 · 跳到底部` | `… 下方还有 976 行 · 跳到底部` | 可见行 21→24 |

### 4.2 idle

| 元素 | before | after | 差 |
|---|---|---|---|
| content 子元素 | `device-card` (302,40,978,95) + `empty-state` (302,135,978,685) | 仅 `empty-state` (302,40,978,780) | 卡片消失，空态占满内容区（h +95） |
| 文本「未发现设备」/「设备状态」 | 1 / 1 | 0 / 0 | 无占位、无新增常驻行 |

### 4.3 device-drawer

| 元素 | before | after | 结果 |
|---|---|---|---|
| `device-drawer` | (6,452,289,320) | (6,452,289,320) | 原样 |
| `device-COM20` / `device-COM19` | (11,459,279,44) / (11,511,279,44) | 同左 | 原样 |
| `device-manage` | (8,778,245,36) | (8,778,245,36) | 原样 |
| content `empty-state` | (302,135,978,685) | (302,40,978,780) | 仅卡片移除 |

### 4.4 log-2000

与 log-active 相同：`log-area` (302,210,978,573)→(302,115,978,668)；`log` 视口 553→648；挂载 42→49 行（seq 0..48）；`device-card` 命中 5→0；底部提示 `… 下方还有 1979 行 · 跳到底部`→`… 下方还有 1976 行 · 跳到底部`（可见行 21→24）。

> **挂载行数差异说明（有据）**：旧基线 42 行来自 553px 视口（21 可见 + 21 overscan）。移除 95px 卡片后视口变 648px，可见行随之为 24，`El::virtual_rows` 的 overscan 随视口增到 49 行挂载；2000 行模型仍只挂载 49 行。强行维持 42 行会减少可见行覆盖，不是本次意图；未放宽任何测试断言（cargo 测试无行数断言，树对比为新基线）。

### 4.5 异常提示（按需）

- 正常（4 个夹具场景树）：`host-stream-banner` 均 MISSING；`host_stream_banner_state` 在 `Streaming` 且无证据时返回 `None`（单测）。
- 异常态树：`trees/after-host-error-banner.json`（`SKYLIGHT_SOURCE=host`、隔离空 `SKYLIGHT_HOME=D:\rune-devicebar-hosthome-r5`、`SKYLIGHT_INSTANCE=r5-devicebar`，无 Host 可连，未接触任何 Host/生产数据）：
  - `host-stream-banner` 1 个，rect (302,40,978,24)，文本 `Host 连接失败：隔离校验失败：D:\rune-devicebar-hosthome-r5 缺少隔离标记 .host-isolated.json（只接受 host-isolated.ps1 start 创建的隔离 Host）`；
  - `device-card` 0 个。
- 单测 `host_banner_is_on_demand_and_keeps_abnormal_evidence`：覆盖连接中、未订阅（收起）、正常 Streaming（收起）、Reconnecting（带 reason/重连 1）、snapshot 截断/归档/缺口/重复/忽略帧/服务端丢行/客户端丢行/队列溢出全部证据、Host 错误（Danger）。

## 5. 附带审计：Rune 原型 UI 人工调试入口（v1.3 请求）

原文：`debug-entry-audit.txt`。

- 源码扫描：无 `调试/attach/breakpoint/launch/dap/gdb/lldb/openocd/jtag/swd` 入口；命中仅为 `Debug` derive、`flashing` 夹具（`烧录中` 文案/行）与日志模型。无 `menu/context_menu/shortcut/hotkey/on_key/右键` 等菜单/快捷键/右键入口；`AppSpec` 无菜单/快捷键注册。
- 元素树/无障碍树：after 4 场景 + host 错误态中调试/附加/断点/重试/烧录字样 0 命中；`flashing` 场景仅非交互文本「烧录中/烧录」，可聚焦控件仍为侧栏/设置/树/抽屉/搜索/复制/日志暂停/清空/HEX/自动滚动/发送输入/模式键，无发起/附加/重试/代发调试控件。
- 「重试/重连」：原 `device-card` 内禁用的「重试（原型未实现）」按钮随卡片删除；无 UI 重试入口。唯一自动重连是只读 `/serialLog/stream` 订阅的断线重连（`host_source::start_log`，1s 间隔，只读，不可由用户点击触发），它产出 stale/缺口/重连证据，本项保留并只在异常态显示提示。
- 串口/SSH 手动输入：发送框（`send-input`）保留；发送按钮在原型中本就禁用并标「原型未实现」，新会话 COM/SSH 类型卡同为禁用视觉；本次未改动。
- 未改 Host 仓库、未移植 Debug UI、未新增硬件/性能实验。

## 6. 测试

| 命令 | 结果 | 原文 |
|---|---|---|
| `cargo test --offline --target-dir "D:\rune-devicebar-target" --bin rune-skylight-prototype` | **34 passed; 0 failed**（基线 33 + 新增 1） | `tests/cargo-all.txt` |
| `cargo test --offline --target-dir "D:\rune-devicebar-target" --bin rune-skylight-prototype readonly` | **4 passed; 0 failed**（30 filtered） | `tests/cargo-readonly.txt` |
| `cargo test --offline --target-dir "D:\rune-devicebar-target" --bin rune-skylight-prototype overflow_keeps_stable_line_keys` | **1 passed; 0 failed**（33 filtered） | `tests/cargo-overflow.txt` |
| `node --test test\encoding.test.mjs`（仅编码守卫，定向） | **6 passed; 0 failed**（新证据文本均被 .gitattributes 钉住且入库 LF） | `tests/node-encoding.txt` |

未跑仓库全量 `npm test`（任务卡要求避免与 Debug 线并发全量测试互相干扰）；未跑 release 构建（debug 预览足够）；未跑真实 Host 端到端。

## 7. 边界与旧窗口观察

- 本任务未运行 `D:\rune-target` 下的 exe、未写入该目录：`find /mnt/d/rune-target -newermt '2026-12-19 01:30:00'` 结果 0 个文件；旧 exe 大小 96,131,584 B / mtime `2026-12-19 01:05:06 UTC` 不变。
- 旧窗口观察（`old-window-before.txt` / `old-window-after.txt`）：01:40:10 UTC 记录到 PID 25016（`D:\rune-target\debug\rune-skylight-prototype.exe`，9:10:01 启动）；01:59:11 UTC 收尾复核时该进程已不在运行（PID 25016 查询为空，系统无 `rune-skylight-prototype*` 进程，无 `*Skylight*` 窗口）。本任务未执行任何 `taskkill`/`Stop-Process`/kill，也未触碰该进程或其 exe；原因未能从本机事件日志确认（Application 无相关事件，Security 4688 不可用）。如需追查，请核对用户/其他会话是否关闭了该窗口。
- 未合 `main`、未 push、未替换安装、未碰 Electron 仓与 `debug-d0`、未跑 `git worktree`、未接真实设备/生产数据、未改 `host_source.rs` 的 discovery 校验/只读白名单/回环限制、未把 Debug UI 移植进 Rune。

## 8. 文件索引

- `REPORT.md`（本文件）
- `build-before.txt` / `build-after.txt`、`exe-before.txt` / `exe-after.txt`
- `before/*.png`、`after/*.png`
- `trees/before-*.json`、`trees/after-*.json`
- `measure.py`、`measurements.txt`
- `before-capture-*.log`、`after-capture-*.log`
- `tests/cargo-*.txt`
- `debug-entry-audit.txt`
- `old-window-before.txt`、`old-window-after.txt`
- `SHA256SUMS.txt`
