# R5 报告：移除 Rune 原型终端顶部常驻设备摘要栏

> 日期：2026-12-19　工作区：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/rune-recon`　分支：`rune-recon`
> 基线 HEAD：`bd477ee921f811129065b79c8225fcab0c5ddfe7`（开工核对干净；未重写既有优化与旧证据）
> 提交：本项提交（`git log -1 --format=%H -- deliverables/rune-prototype/REPORT-设备摘要栏移除.md`）
> 构建 target：`D:\rune-devicebar-target`（未使用/未写入 `D:\rune-target`）
> 证据目录：`deliverables/rune-prototype/evidence/r5-devicebar/`（新目录；旧 `evidence/p1p2..r4`、`screenshots/` 只读未改）

## 0. 结论

1. **整块常驻设备摘要已删除**：`display.rs` 的 `content()` 不再挂 `device_card`（95px）；在线/离线/无设备状态均不占常驻行、无边栏替身、无换位保留。`--scene idle` 也不再有「未发现设备」占位。
2. **`host_stream_banner` 改为按需**：正常「已连接」与未订阅不渲染；连接中/重连中（stale）/Host 错误/缺口/截断/归档/重基线/重连计数/重复/忽略帧/服务端丢行/客户端丢行/队列溢出时显示，文本证据完整保留。
3. **高度回收可量化**（1280×820、`--scale 1`、元素树 rect）：`log-active` / `log-2000` 的 `log-area` `(302,210,978,573)` → `(302,115,978,668)`，**上移 95px、高 +95px**；日志视口 553→648；`device-card` 路径命中 5→0。`idle` 空态 `empty-state` (302,135,978,685) → (302,40,978,780)（+95）。
4. **虚拟滚动仍为虚拟**：`log-2000` 挂载行 42→49（视口 648px / 27px = 24 可见 + overscan；旧 42 对应 553px 视口 21 可见）。未挂全量 2000 行；**该 42→49 差异为视口增长的有据变化**，未放宽任何断言（cargo 测试本无行数断言，树基线在本项显式更新）。
5. **定向测试全绿**：全量 34 passed / 0 failed（基线 33 + 新增 1）；`readonly` 4/4；`overflow_keeps_stable_line_keys` 1/1。
6. **保留项逐条核对通过**：tab 栏、在线圆点、悬浮 label/help、按需异常提示、设备抽屉、快速连接/删除（原型既有禁用视觉）、发送/搜索/复制/暂停/HEX/滚动/追尾。原型不支持项（多会话切换、真实分栏、布局键等）继续如实标注；LoRa 收发双会话分栏「原型不支持，由 Electron 现版覆盖双栏实测」，未伪造。
7. **v1.3 附审计**：Rune 原型 UI 无人工调试入口（无菜单/快捷键/右键/源码行号/历史重试/调试发起/附加/代发）；`flashing` 场景是静态夹具，无控制。未改 Host、未移植 Debug UI。

## 1. 改动文件

| 文件 | 改动 |
|---|---|
| `deliverables/rune-prototype/app/src/display.rs` | ① 删除 `device_card()`（原 95px 卡、标题/副标题/禁用重试按钮）及 `content()` 中无条件挂载；② `host_stream_banner()` 返回 `Option<El>`，新增 `HostBannerTone` 与 `pub(crate) fn host_stream_banner_state(&State)` 纯判定：正常 `Streaming` 且无证据、运行中未订阅 → `None`；`host_error` → Danger；`!host_running` → 连接中；连接中/重连中/各类证据计数 → 显示；③ `content()` 两处 host 分支改为 `if let Some(banner)`。 |
| `deliverables/rune-prototype/app/src/main.rs` | 新增单测 `host_banner_is_on_demand_and_keeps_abnormal_evidence`（正常收起、连接中/重连中、全部证据字段、Host 错误）。 |
| `deliverables/rune-prototype/app/README.md` | 修正 idle/log-active/log-scrolled/log-2000 场景与布局描述；文末追加 R5 说明。 |
| `deliverables/rune-prototype/REPORT-设备摘要栏移除.md` | 本报告。 |
| `deliverables/rune-prototype/evidence/r5-devicebar/` | 新证据目录（`REPORT.md`、前后 PNG/树、`measurements.txt`、测试原文、调试入口审计、SHA256SUMS）。 |
| `deliverables/rune-prototype/FINAL-DELIVERY.md` | 仅在文末追加 R5 索引一节；历史章节未改。 |

未改：`host_source.rs`（discovery 校验 / 只读白名单 / 回环限制）、`host_adapter.rs`、`log_model.rs`、Electron 仓、`client-src/`、`shell/`、`debug-d0`、旧证据目录。

## 2. 前后对照（截图 + 元素树/高度）

- 口径：同场景、同尺寸 `1280x820`、同 `--scale 1`、同 `--settle`；before = 基线 `bd477ee` 在新 target 首次构建；after = 修复后增量构建。
- 截图绝对路径：
  - before：`C:\Users\Administrator\orca\workspaces\dsh-io-workbench\rune-recon\deliverables\rune-prototype\evidence\r5-devicebar\before\{log-active,idle,device-drawer,log-2000}.png`
  - after：`C:\Users\Administrator\orca\workspaces\dsh-io-workbench\rune-recon\deliverables\rune-prototype\evidence\r5-devicebar\after\{log-active,idle,device-drawer,log-2000}.png`
  - 异常提示（额外）：`...\evidence\r5-devicebar\after\host-error-banner.png`；补充：`after\{flashing,log-scrolled,log-light}.png`
- 元素树：`evidence/r5-devicebar/trees/{before,after}-<scene>.json`；测量脚本 `measure.py`；原始输出 `measurements.txt`。

| 场景 | 指标 | before | after | 差 |
|---|---|---|---|---|
| log-active | `sh-content` 首子元素 | `device-card` (302,40,978,95) | `tabs` (302,40,978,41) | 摘要卡消失，tab 栏在顶部 |
| log-active | `log-area` | (302,210,978,573) | (302,115,978,668) | **dy −95 / h +95** |
| log-active | `log` 视口 | (302,210,968,553) | (302,115,968,648) | dy −95 / h +95 |
| log-active | 挂载行 | 42（seq 0..41） | 49（seq 0..48） | +7（视口 +95px，仍虚拟） |
| log-active | 「设备状态」/「未发现设备」文本 | 1 / 1 | 0 / 0 | 无摘要/占位 |
| log-active | `device-card` 路径命中 | 5 | 0 | 键不存在 |
| log-active | 底部提示 | `下方还有 979 行 · 跳到底部` | `下方还有 976 行 · 跳到底部` | 可见行 21→24 |
| idle | content 子元素 | `device-card` + `empty-state` (302,135,978,685) | 仅 `empty-state` (302,40,978,780) | 无「未发现设备」；空态 +95 |
| device-drawer | `device-drawer` / `device-COM20` / `device-COM19` / `device-manage` | (6,452,289,320) / (11,459,279,44) / (11,511,279,44) / (8,778,245,36) | 完全一致 | 抽屉原样 |
| log-2000 | `log-area` / 视口 / 挂载行 | (302,210,978,573) / 553px / 42 | (302,115,978,668) / 648px / 49 | 同 log-active |
| 异常态 | `host-stream-banner` | — | 1 个 (302,40,978,24)，文本 `Host 连接失败：…` | 仅异常显示；`device-card` 0 |
| 正常 4 场景 | `host-stream-banner` | 0 | 0 | 已连接/未订阅收起 |

**旧基线变化说明（显式更新）**：本次有意改版，旧快照/树基线变化点 = ① 顶部 95px `device-card` 消失，内容区子元素由 5 个变 4 个（idle/drawer 由 2 个变 1 个）；② `tabs`/`pane-actions`/`log-area`/`log` 上移 95px、日志区与视口高度 +95px；③ `log-2000` 挂载行 42→49、底部提示数字随可见行变化；④ `idle` 树中不再有「设备状态/未发现设备」文本与 `device-card` 路径。cargo 测试中原本不包含这些快照断言，无静默放宽；新基线即 `evidence/r5-devicebar/trees/after-*.json` 与 `measurements.txt`。旧证据原样保留。

## 3. 保留能力核对

| 能力 | 状态 | 核对依据 |
|---|---|---|
| 标准会话栏（tab 栏） | 保留 | after 树 `sh-content/tabs` (302,40,978,41) 为内容区首元素；`tab-active` 存在 |
| 会话在线标识（圆点） | 保留 | `tabs`/`session-row` 源码未改；夹具 `tab-active` 内点图标仍在（树/截图） |
| 悬浮详情（title/aria label/help） | 保留 | 控件 `.label()/.help()` 未改；after 树 `accessibility`/`label` 仍在（如 `tab-close`、`send-button`、`autoscroll-toggle`） |
| 按需离线/异常提示 | 保留且收敛 | 正常 4 场景 0 个 banner；异常态树 1 个 24px banner；单测覆盖全部证据字段；Host 树行圆点（online/offline/error/suspended）未改 |
| 多会话分栏 / LoRa 收发双会话分栏 | 原型不支持 | 如实标注：原型只固定订阅首个串口会话；LoRa 双栏由 Electron 现版覆盖实测，本原型未伪造 |
| 多会话切换 / 真实分栏 / 布局键 | 原型不支持 | `layout-toggle` 等仍禁用并标「原型未实现」；未改 |
| 左下历史设备管理（`device-drawer`） | 保留 | after 树 `device-drawer`、`device-COM20`、`device-COM19` rect 与 before 一致；截图可见 |
| 快速连接 / 删除 / 设备复用 | 保留（原型现有能力） | 抽屉内「连接/删除」在基线即禁用并标「原型未实现」；本次未改 |
| 发送/搜索/复制/暂停/继续/清空/HEX/自动滚动/滚动条/追尾 | 保留 | 源码未改；全量测试 34 passed（含 copy/overflow/pause/search/hex/poll 等） |
| 烧录中场景（`flashing`） | 保留 | 场景夹具，无调试入口；见 §6 审计 |

## 4. 不支持/未验清单

- 原型不支持：多会话切换、真实分栏（含 LoRa 收发双栏）、布局键；SSH 终端页、完整终端/PTY/VT、过滤浮层、历史/归档查看器、写动作/发送/连接/删除/保存设置（均保持禁用并标「原型未实现」）。
- 未验：真实设备/Host 端到端、完整终端、真实 IME 候选窗、无障碍 Narrator/UIA、高 DPI 全矩阵（沿用既有边界）；本次未跑真实 Host。
- 未跑仓库全量 `npm test`：任务卡明确不要跑（Debug 线并发全量测试，避免互相干扰）。
- 未构建 release（debug 可预览即可）；未替换安装、未 push、未合 `main`。

## 5. 无用 UI 轮询审计

结论：**设备摘要卡本身不驱动任何定时器/轮询**；它只读取 Host 事件流已更新的状态字段。移除后没有仅服务于该卡的轮询需要删除，也没有新增轮询或常驻栏。

| 轮询/唤醒 | 消费者 | 处理与原因 |
|---|---|---|
| `poll()` 每帧 drain `host_rx`（≤64 事件/帧） | 日志行、会话树、状态药丸、按需 banner | 保留：只读 Host 日志流与来源/代次/连接过滤需要 |
| `pending_bottom` → `scroll_to_bottom_instant` | 跟随贴底 | 保留：日志追尾交互 |
| `SKYLIGHT_PERF_FEED`（默认 0 关闭） | 性能采样追加载荷 | 保留：环境变量显式开启，默认不跑 |
| 夹具 `live` 每 350ms 追加 | 默认交互演示 | 保留：原型既有行为，与设备卡无关 |
| Host 后台线程 1s discovery/重连 | 只读接入/流恢复 | 保留：连接协议需要；非用户可点调试入口 |

字段消费复核：`host_status`/`host_error`/`host_running` 仍被状态药丸、tab 与按需 banner 消费；`gap_lines`/`duplicate_seq`/`ignored_frames`/`snapshot_*`/`server_dropped_lines`/`host_dropped_lines`/`queue_dropped_*`/`reconnects` 等证据计数仍被按需 banner 消费并单测锁定，未出现无消费者字段。

## 6. 附带审计：Rune 原型 UI 人工调试入口（v1.3 追加请求）

审计原文：`evidence/r5-devicebar/debug-entry-audit.txt`（静态扫描 + 元素树/无障碍树扫描；范围 `app/src`，未改 Host）。

- **无人工调试入口**：源码无 `调试/attach/breakpoint/launch/dap/gdb/lldb/openocd/jtag/swd` 入口；无菜单/快捷键/右键/上下文菜单（`shortcut/hotkey/on_key/context_menu/右键/menu` 0 命中）；`AppSpec` 未注册菜单或快捷键；无源码行号/历史重试入口。
- **原「重试」按钮**：唯一命中是已随 `device_card` 删除的禁用「重试（原型未实现）」；现无 UI 重试入口。
- **元素树扫描**：after 4 场景 + host 错误态 0 命中调试/重试/烧录字样；`--scene flashing` 仅非交互文本「烧录中/烧录」，可聚焦控件为侧栏/设置/树/抽屉/搜索/复制/日志暂停/清空/HEX/自动滚动/发送输入/模式键，无发起/附加/重试/代发调试控件（`after/flashing.png`、`trees/after-flashing.json`）。
- **自动重连**：仅 `host_source::start_log` 对只读 `/serialLog/stream` 的断线重连（1s，只读，不可由用户点击触发），产出 stale/缺口/重连证据；不是明窗 Debug 入口，保留并在异常态显示提示。
- **手动输入**：发送框保留；发送按钮与新建会话 COM/SSH 类型卡在原型中本就禁用并标「原型未实现」；本次未改。
- **未改 Host、未移植 Debug UI（v1.2/v1.3）**。

## 7. 构建与测试

| 项 | 结果 |
|---|---|
| before 构建 | `cargo build --target-dir "D:\rune-devicebar-target"` → exit 0，19m 37s（空 target），7 既有警告；exe 96,131,584 B，SHA256 `10C975FA48F5CC407E39155C2B7E02A71E9905471CE27B42A30B5C028ED8B98C` |
| after 构建 | 同命令增量 → exit 0，46.75s，7 同集合警告（无新增）；exe 96,129,024 B，SHA256 `473B32255069875FBC1EB9FE9285DB4DBDB0D3E3067835E502E68CE1EDDF1142` |
| exe 路径 | `D:\rune-devicebar-target\debug\rune-skylight-prototype.exe` |
| 全量测试 | `cargo test --offline --target-dir "D:\rune-devicebar-target" --bin rune-skylight-prototype` → **34 passed; 0 failed**（基线 33 + 新增 `host_banner_is_on_demand_and_keeps_abnormal_evidence`） |
| 只读守卫 | `... readonly` → **4 passed; 0 failed**（30 filtered） |
| 溢出回归 | `... overflow_keeps_stable_line_keys` → **1 passed; 0 failed**（33 filtered） |
| 编码守卫（定向） | `node --test test\encoding.test.mjs` → **6 passed; 0 failed**（新证据文本被钉为 LF） |

测试原文：`evidence/r5-devicebar/tests/cargo-{all,readonly,overflow}.txt`、`tests/node-encoding.txt`。未跑 `npm test` 全量（原因见 §4）。

预览启动：
```powershell
D:\rune-devicebar-target\debug\rune-skylight-prototype.exe --scene log-active
D:\rune-devicebar-target\debug\rune-skylight-prototype.exe --scene idle
D:\rune-devicebar-target\debug\rune-skylight-prototype.exe --scene device-drawer
D:\rune-devicebar-target\debug\rune-skylight-prototype.exe --scene log-2000
```

## 8. 边界声明与旧窗口观察

- **未合 `main`、未 push、未替换安装、未改 Electron 仓/`debug-d0`、未跑 `git worktree`、未接真机/生产数据、未接入生产 Host、未移植 Debug UI、未改 `host_source.rs` 的 discovery/白名单/回环限制**。
- **未触碰 `D:\rune-target`**：本任务所有构建/运行均用 `D:\rune-devicebar-target`；`find /mnt/d/rune-target -newermt '2026-12-19 01:30:00'` 为 0 个文件；旧 exe 大小 96,131,584 B / mtime `2026-12-19 01:05:06 UTC` 不变。本任务命令中没有任何 `taskkill`/`Stop-Process`/kill。
- **旧窗口进程观察（如实）**：开工后 01:40:10 UTC 记录到旧窗口 PID 25016（`D:\rune-target\debug\rune-skylight-prototype.exe`，9:10:01 启动）；收尾 01:59:11 UTC 复核时该 PID 已不在运行，系统无 `rune-skylight-prototype*` 进程、无 `*Skylight*` 窗口（Windows Application 日志无相关事件，Security 4688 不可用，无法从本机确认关闭原因）。本任务未结束/重启/写入该进程或 exe；如需追查，请核对用户或其他会话是否关闭了该窗口。记录见 `evidence/r5-devicebar/old-window-before.txt` / `old-window-after.txt`。
- 旧证据 `evidence/p1p2..r4`、`screenshots/` 未改；`FINAL-DELIVERY.md` 仅文末追加索引。

## 9. 证据索引

| 路径（`deliverables/rune-prototype/evidence/r5-devicebar/`） | 内容 |
|---|---|
| `REPORT.md` | 证据报告（构建、前后测量、异常树、调试审计、测试） |
| `before/*.png`、`after/*.png` | 同场景前后 1280×820 PNG；含 `after/host-error-banner.png` 与补充场景 |
| `trees/before-*.json`、`trees/after-*.json` | Rune `--tree` 元素树（含 accessibility） |
| `measure.py`、`measurements.txt` | 高度/挂载行/键命中测量脚本与原文 |
| `build-before.txt`、`build-after.txt`、`exe-before.txt`、`exe-after.txt` | 构建原文与 exe 指纹 |
| `tests/cargo-all.txt`、`tests/cargo-readonly.txt`、`tests/cargo-overflow.txt` | 测试原文 |
| `debug-entry-audit.txt` | v1.3 调试入口审计原文 |
| `old-window-before.txt`、`old-window-after.txt` | 旧窗口/PID/exe 元数据前后记录 |
| `SHA256SUMS.txt` | 本目录校验清单（`sha256sum -c SHA256SUMS.txt`） |
