# rune-prototype（明窗 × Rune 复刻原型）

明窗（Skylight 0.4.0）× Rune 的一比一复刻原型。不改明窗生产代码、不接真实设备。
第一单元完成调研/构建冒烟/UI 盘点；第二单元实现第一批两态（主窗空闲 + 活跃日志）；
第三单元实现设置/新建会话/设备抽屉/烧录中、浅色主题、系统三键、高 DPI、IME/复制/滚动条；
**第四单元修复 2000 行溢出、接入 Host 只读隔离、完成 release 性能采样**；
**第五单元收口隔离护栏/只读守卫/解析收紧并产出最终交付清单（`FINAL-DELIVERY.md`）**；
**R1–R4 整改完成（`rune-recon` 分支，最终冻结见 `FINAL-DELIVERY.md`）**：
R1（`f04ac09`）会话一致性/断线与缺口/代理对/回环/隔离脚本归属；
R2（`5284fe8`）S2 视觉重对照与真实差异修复、S3 真实交互、最小 TerminalScreen 回放；
R3（`c0f3457`/`2bf13dd`）S1 负载声明更正、性能工具修正、冻结后同负载交替复测；
R4（最终 HEAD）Standards 2 拆分（`display`/`log_model`/`host_adapter`）、`host.status` 投影去重、逐项处理表（`整改处理表.md`）与复验清单。

## 先读什么

1. [`01-Rune调研与构建手册.md`](01-Rune调研与构建手册.md) —— Rune 固定 SHA、构建命令/耗时、GPU 证据、文档精读。
2. [`02-明窗UI盘点与设计令牌.md`](02-明窗UI盘点与设计令牌.md) —— 全部界面→控件→状态→难度、设计令牌、中文/IME。
3. [`03-原型实施计划.md`](03-原型实施计划.md) —— 阶段拆分、第一批验收、风险清单与第二批实施结果。
4. [`app/README.md`](app/README.md) —— 原型的构建、运行、场景、交互与设计映射。

## 复跑（Windows，所有产物在 D 盘）

```powershell
$env:CARGO_TARGET_DIR = 'D:\rune-target'
# 原型（主窗两态）
Set-Location '<repo>\deliverables\rune-prototype\app'
cargo build                                                   # 约 223 s（复用已编译 Rune）
D:\rune-target\debug\rune-skylight-prototype.exe --scene log-active
D:\rune-target\debug\rune-skylight-prototype.exe --scene settings
D:\rune-target\debug\rune-skylight-prototype.exe --scene new-session
D:\rune-target\debug\rune-skylight-prototype.exe --scene device-drawer
D:\rune-target\debug\rune-skylight-prototype.exe --scene flashing
D:\rune-target\debug\rune-skylight-prototype.exe --scene log-light
D:\rune-target\debug\rune-skylight-prototype.exe --scene log-overflow
D:\rune-target\debug\rune-skylight-prototype.exe --snap log-active.png --scene log-active --size 1280x820 --scale 1

# 第一单元冒烟（按需）
Set-Location 'D:\rune-vendor'; cargo build -p hello
D:\rune-target\debug\hello.exe
Set-Location '<repo>\deliverables\rune-prototype\cjk-smoke'; cargo build
D:\rune-target\debug\rune-cjk-smoke.exe --snap cjk.png --scale 1
```

- Rune：`dev` @ `7fca48d6336c57deee185f34d11bdedbe36d8d48`；源码在 `D:\rune-vendor`（工作区外，别提交）。
- C 盘只剩约 4.5 GB：**不要**用默认 target 目录。
- 窗口证据采集：`scripts/run-rune-smoke.ps1 -Exe <exe> -OutDir <dir> -WindowTitle <title> -Prefix <name>`。
- 截图差异：`python3 scripts/img-diff.py 参考.png 候选.png --out diff.png --threshold 8 --max-ratio 0.02`
  （系统三键闸门加 `--mask 1142,0,138,40`）。
- Host 只读隔离：`scripts/host-isolated.ps1 start|status|stop -Clean`，原型用 `SKYLIGHT_SOURCE=host` + `SKYLIGHT_HOME` + `SKYLIGHT_INSTANCE`（与 `--instance` 一致，校验隔离标记与回环）；
  性能：`scripts/perf-p4.ps1 -Mode idle|stream|scroll|startup`。

## 证据

| 路径 | 内容 |
|---|---|
| `evidence/hello-window/` | 官方 `hello` 窗口运行：`hello-window.png`、GPU（Dx12）日志、`hello.run.txt` |
| `evidence/hello-window-prior-c-target/` | 上一轮（C 盘 target）同类证据，换 target 前后一致 |
| `evidence/cjk-smoke/` | 中文冒烟：headless PNG、窗口截图、GPU 日志、`--tree` 摘要 |
| `evidence/build/` | Rune hello / cjk-smoke 构建的原始日志与耗时摘要 |
| `evidence/p1p2/` | 第一批两态的 headless 截图、并排图、差异热图、差异度量、窗口实拍与交互证据；说明见 `REPORT.md` |
| `evidence/p3/` | 设置/新建会话/设备抽屉/烧录中与浅色日志的闸门图/热图/度量；IME、复制、滚动条、2000 行、DPI、标题栏与 release/perf 骨架证据；说明见 `REPORT.md` |
| `evidence/p4/` | 溢出稳定性复现/回归、Host 只读隔离接入（产品空 Host + fixture 流）与 release 性能原始数据；说明见 `REPORT.md` 与 `perf/README.md` |
| `evidence/p5/` | 第五批收口证据：隔离护栏测试、隔离外目录前后快照、脚本所有权拒绝、只读守卫绿/变异红、全量测试；说明见 `REPORT.md` |
| `evidence/r1/` | R1 整改：S4 会话一致性/断线缺口、S5 代理对/回环/discovery 隔离、隔离脚本精确归属与只读/溢出复跑；说明见 `REPORT.md` |
| `evidence/r2/` | R2 整改：S2 视觉重对照/分类度量、S3 交互回放、最小终端回放；说明见 `REPORT.md` |
| `evidence/r3/` | R3 整改：S1 声明更正、性能工具修正、冻结后同负载交替复测（Electron 0.4.0 安装版 vs Rune release，4 对 8 轮原始 CSV/摘要/方法/缺口）；说明见 `REPORT.md`、`METHOD.md` |
| `evidence/r4/` | R4 整改：Standards 2 分层拆分与投影去重、逐项复验（cargo/node/img-diff/npm、专家反例前后、S01 命令前后、纯色区、哈希清单、快照/交互抽查）；说明见 `REPORT.md`、`复验清单.md` |
| `evidence/perf-p0/` | P0 隔离：慢 WS 消费者/落盘积压不暂停串口采集；设计、删除/审计、隔离回归与前后基准；说明见 `perf-p0/README.md` |
| `evidence/perf-p1/` | P1 性能改造（含独立复核返工 F1–F4/N1–N9）：每会话有界事件总线/公平调度与溢出记账/代次重置/空队列回收、局部刷新实际边界、后台 VT 锁外解析与代次校验/非阻塞投递、控制/SSH 溢出可见与 Raw 恢复、自适应合帧、隐藏暂停绘制；含设计/删除清单/grep 证明、单测与隔离 fake Host headless 运行指标；说明见 `README.md` |
| `evidence/perf-p2/` | P2 性能改造：主副栏共用行渲染管线/共享行渲染（非功能对等：副栏仍限 120 行、滚轮 no-op、SSH 占位）与旧行路径删除、终端网格行签名与缓存、失效/容量/双栏洪泛/树对齐/前后对比与边界；含设计、删除清单与 grep 证明、单测/构建/护栏摘要、前后运行日志与静态/分栏树；说明见 `README.md` |
| `evidence/perf-final/` | 合并树最终独立复核（item 156，done-means ④）：交付链与前置复核闭合、旧逻辑独立 grep 残留审计、全量/守卫/cargo/warnings/headless/真实 Host+Rune 联合复跑与未验边界；结论见 `perf-final/README.md` |
| `screenshots/` | S01/S04/S05 安装版 0.4.0 实拍（深色闸门）；S02/S06 及 `-light` 为对照；R01–R08 为面板形态参考（非 0.4.0 壳） |

## 最终交付

- [`FINAL-DELIVERY.md`](FINAL-DELIVERY.md) —— 按联合评审五项组织的最终交付清单（路径/版本、复跑步骤、入口与截图/性能索引、未验项、边界与证据索引；已含 R1–R4 整改与冻结提交）。
- [`整改处理表.md`](整改处理表.md) —— R1–R4 逐项处理表（复核原文→提交→证据→失败转通过→保留边界），覆盖 Standards 1–2、Spec S1–S5 与「已核实证据与交付边界」全部小项。
- [`REPORT-第五单元.md`](REPORT-第五单元.md) —— 第五批逐项收口与验证记录；第四批评审意见见 `REVIEW-第四单元.md`。

## 边界

不合并主线、不替换安装、不接真实设备/私钥/生产数据、不重启/升级现有 Host。
第一批两态（S01 空闲主窗、S04/S05 活跃日志）已由 `app/` 实现；其余界面在后续批次。

## 项目文件夹与「未分组」（2026-12-22）

相对旧版（无项目源文件夹概念）的**有意偏离**：新增持久化项目注册表与「创建项目」对话框，使单个注册项目可绑定 1–32 个本机绝对源文件夹，供 MCP 的 `project` 参数按路径复用项目键。

- 文案：树组头、归档分组、新建会话项目选项、分支末位与会话悬停卡统一显示「未分组」；仅清空未分类的清理文案保留「未分类」。空键与保留键 `uncategorized` 均归一为「未分组」，界面永不画原始 `uncategorized`。
- 注册表：数据根 `<SKYLIGHT_HOME>` / `%LOCALAPPDATA%\skylight` 下的 `projects.json`（与 SSH 档案同根、0600 原子写），字段 `{key, name, folders}`。显示名与键解耦；中文/空格名称生成稳定 slug + 序号键。会话/SSH 记录中已有 `projectKey` 只读合并展示，`uncategorized` 永不作为普通项目；旧档案不改写。
- 壳专用动作：`projects.list` / `projects.create` / `projects.delete` 仅经 `dispatchShell`（root + `client.kind=shell`），不属于冻结的公开 41 动作，也没有新增 MCP 工具。
- MCP 路径复用规则：绝对文件夹路径与注册项目源文件夹匹配时，优先级为「精确成员」>「输入位于项目文件夹内（最深匹配）」>「注册项目文件夹位于输入路径下（仅唯一项目）」；多项目歧义或无匹配时保持原字面值。MCP 仍要求与项目键匹配的有效项目级令牌，鉴权未放宽。

验证：`node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs`（37/37）；`test/project-registry.test.mjs`、`test/project-shell-mcp.test.mjs` 与相关 Host 套件；`cargo test --offline --target-dir D:\rune-target`（含 `projects` 纯逻辑、标签映射、解析与只读守卫测试）。
