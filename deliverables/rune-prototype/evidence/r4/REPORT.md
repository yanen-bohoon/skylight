# R4 整改报告：Standards 2 分层拆分 + 逐项处理表 + 复验清单 + 冻结

> 日期：2026-12-19　工作区：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/rune-recon`　分支：`rune-recon`
> 基线 HEAD：`2bf13dd`（R3 证据提交）　R4 冻结提交：本报告所在提交（`git rev-parse HEAD`；提交信息「整改 R4：Standards 拆分 + 逐项处理表 + 复验清单」）
> 范围：只做 **Standards 2 拆分（行为不变）**、**整改逐项处理表**、**复验全清单**、**文档最终一致**、**冻结提交**。
> 约束：不追加任何性能实验/矩阵复跑（R3 数据原样保留/引用）；不合 `main`、不替换安装、不接真实设备/私钥/生产数据、不重启生产 Host；
> 所有 cargo 命令显式 `--offline --target-dir "D:\rune-target"`。

## 0. 结论摘要

1. **Standards 2 已拆分（行为零变化）**：`main.rs` 由 R3 后 3388 行（复核冻结版 2009 行，R1–R3 增长后）降至 **982 行**；
   新增 `display.rs`（**2042 行**，展示层）、`log_model.rs`（**190 行**，日志模型）、`host_adapter.rs`（**202 行**，Host 适配）；
   `host_source.rs` 抽取唯一 `project_host_status` 统一两处 `host.status` JSON 投影并加回归单测（2163→2168 行，净增 helper+单测）。
2. **行为不变已复验**：cargo **30 passed / 0 failed**（既有 29 + 投影单测 1；readonly 4/4、overflow 1/1）；9 场景 PNG+JSON 与
   R2 proto 逐字节 SHA256 一致、terminal-replay 一致、5 个确定性交互树与 r2 一致；log-2000/log-overflow 挂载仍 42 行。
3. **逐项处理表**：`deliverables/rune-prototype/整改处理表.md` 共 **39 条**（Standards 2 条 + Spec S1 6 + S2 5 + S3 5 + S4 5 + S5 4 +
   已核实证据与交付边界 12），每条含复核原文/处理提交/证据/失败转通过/保留边界；明确区分已做、保留边界、未做。
4. **复验全清单**：`evidence/r4/复验清单.md` + `tests/` + `split/` + `recheck/`；含专家离线反例前后、S01 命令退出码前后、纯色区 1520 像素、
   既有测试与哈希清单；R4 未新增任何性能实验。
5. **文档一致**：`FINAL-DELIVERY.md`、`03-原型实施计划.md`、`README.md`、`app/README.md` 已更新 R1–R4 状态/证据/性能口径（只引用 R3）；
   新增 R4 `SHA256SUMS.txt` 并复算既有清单。

## 1. Standards 2 拆分明细

### 1.1 分层与职责（`deliverables/rune-prototype/app/src/`）

| 文件 | R4 前 | R4 后 | 职责 |
|---|---:|---:|---|
| `main.rs` | 3388 | **982** | crate 文档/`mod`、`Scene`、`State` 聚合结构、`HostSubscription`、常量、场景夹具 `fixture_*`、`impl Default for State`、`SCENES`、`poll`、R3 env-gated `R3FrameLog`/帧日志辅助、`main()`、`#[cfg(test)] mod tests` |
| `display.rs` | — | **2042** | 展示层：`view`、顶栏/侧栏/品牌/状态药丸/新会话/工作区段头/树（夹具与 Host）/侧栏底/`host_stream_banner`/内容区/设备卡/空态/终端回放视图/标签栏/动作行/日志区（`selection_group`/`freeze_while_selected`/`virtual_document_copy`）/发送栏/设置弹层/外观卡/字段/守卫/复选框/数字框/新建会话卡/设备抽屉；`on_press` 闭包原样移动 |
| `log_model.rs` | — | **190** | 日志模型：`LogLine`（稳定 `seq`/`text`）、`fixture_line*`/`fixture_lines`、`impl State` 的 `visible_count`/`total_rows`/`line_total_rows`/`append_line`/`append_perf_line`/`row_text`/`copy_payload`/`search_term`/`send_placeholder`；`match_ranges`/`format_hex_bytes`/`with_commas`/`format_rate`/`truncate_tab_name` |
| `host_adapter.rs` | — | **202** | Host 适配：`setup_host`、`host_event_is_current`、`host_subscribed_to`、`select_host_session`、`clear_host_log`、`apply_host_event`（源/代次/连接过滤、LogState/LogReset/LogAppend、2000 裁剪、snapshot 不打断查看）、`take_host_events`（批上限） |
| `host_source.rs` | 2163 | **2168** | 只读协议/discovery/解析；新增 `project_host_status(&Json) -> (bool, String)`，两处 `rpc(host.status)` 调用改用它；新增 `project_host_status_reads_running_and_version` 测试 |

源文件：`split/line-counts.txt`、`split/module-map.txt`、`split/projection-dedup.txt`。
去重验证：`grep -nE 'fn project_host_status|host\.get\("state"\)|host\.get\("version"\)|project_host_status\('` 仅 1 处 helper 读取
（`host_source.rs:804–817`）与 2 处调用（`:241` 初始状态、`:291` `/events` 后刷新）。

### 1.2 行为零变化的实现与验证

- 纯结构移动：函数体/常量/测试断言未改；`State` 聚合结构保留在 `main.rs`（避免字段重排改变行为），模块函数通过 `pub(crate)` 暴露；
  未改 UI 逻辑、协议、数据源、脚本；除 `host_source.rs` 投影 helper + 单测外无算法改动。
- 编译：Windows cargo test/build 通过，`cargo build --offline --target-dir "D:\rune-target"` 重建 debug exe（R4 验证用）。
- 测试：`tests/cargo-all.txt` 30 passed / 0 failed；既有 29 全绿（列表见文件）。
- 视觉/树字节：`split/snapshot-hashes.txt` — 9 个场景 PNG 与 JSON tree 对 `evidence/r2/proto/` **逐字节 MATCH**；
  `terminal-replay` PNG/JSON 对 `evidence/r2/terminal-replay/` **MATCH**；`split/virtualization-check.txt` log-2000 42 行（seq 0–41）、
  log-overflow 42 行（seq 5–46）。
- 交互：`split/interactions-check.txt` search/hex/clear/crossline-headless/freeze-roundtrip 树 SHA256 对 `evidence/r2/interactions/`
  **MATCH**；copy-overflow-all exit 0。
- 拆分风险与保留边界：⚠️ 未拆 `State` 字段子结构、未把 `R3FrameLog` 移出 `main.rs`、未再细拆 `host_source.rs`（`sessions.list` 投影原本仅一处）；
  视为最小可行分层拆分，满足评审“至少抽日志模型 + 投影去重”的底线并额外拆出展示/Host 适配层。

## 2. 复验全清单结果（详情见 `evidence/r4/复验清单.md`）

| 项 | 结果 | 证据 |
|---|---|---|
| cargo 全量（offline） | **30 passed / 0 failed**（既有 29 + 投影单测 1） | `tests/cargo-all.txt` |
| cargo readonly / overflow | **4 passed** / **1 passed** | `tests/cargo-readonly.txt`、`tests/cargo-overflow.txt` |
| Node host-instance + host-isolation | **10 passed / 0 failed** | `tests/node-host-instance-isolation.txt` |
| Node host-lock + host-rpc | **50 passed / 0 failed** | `tests/node-host-lock-rpc.txt` |
| Node encoding | **6 passed / 0 failed** | `tests/node-encoding.txt` |
| Node host-entry + architecture + architecture-guard-mutations | **65 passed / 0 failed** | `tests/node-host-entry-architecture-mutations.txt` |
| python img-diff 单测 | **13 passed / OK**（EXIT=0） | `tests/python-img-diff.txt` |
| npm test 全量 | **1882 tests / 1874 pass / 4 fail / 4 skipped**（4 既有红，无新增红；与 R3/任务基线一致） | `tests/npm-test.txt` |
| 专家离线反例（TEMP rustc harness，无窗口/Host/网络） | before `0 passed; 2 failed`（exit 101）→ after `2 passed; 0 failed`（exit 0） | `recheck/expert-{before,after}-test.txt` |
| S01 专家 img-diff 命令 | before `CHANGED 25296 = 2.4228%` EXIT=1 → after `CHANGED 3117 = 0.2985%` EXIT=0 | `recheck/s01-command-{before,after}.txt`、`recheck/s01-idle-{before,after}-diff.png` |
| 纯色区 1520 像素（x24..99,y100..119） | before changed=1520 delta=28 → after changed=0 delta=0 | `recheck/pure-color-region.txt` |
| 既有 SHA256SUMS | p1p2 25/26（自引用失败）、p3 66/66、p4 32/32、p5 12/12、r3 104/104、gate-refs（screenshots 根）13/13 | `recheck/hash-checks.txt` |
| 拆分后快照/交互抽查 | 9 场景 PNG+JSON MATCH + terminal-replay MATCH + 5 交互树 MATCH；log-2000/overflow 42 行 | `split/snapshot-hashes.txt`、`split/interactions-check.txt`、`split/virtualization-check.txt` |

### 2.1 失败转通过汇总（专家反例逐条）

| 反例 | 整改前 | 整改后（R4 重跑） | 提交 |
|---|---|---|---|
| `parse_json("\"\\uD83D\\uDE00\"")` → `Some("😀")` | `Some("")` FAILED（R1 前，`8f05439`；R4 TEMP 复跑 exit 101） | ok（R4 TEMP `2 passed`；cargo 用例通过） | R1 / R4 复验 |
| `split_url("http://192.0.2.1:1234").is_err()` | FAILED（未 Err） | ok | R1 / R4 复验 |
| 新会话按钮纯色区 1520px | changed 1520、max delta 28（p3 原型） | changed 0、delta 0（R2 原型；R4 复算） | R2 / R4 复验 |
| S01 专家复验命令退出码 | EXIT=1（2.4228%） | EXIT=0（0.2985%） | R2 / R4 复跑 |

> S2 暂定阈值未改：整体 ≤2% 仍有 4 个日志密集场景 4.57–5.22% 未过；非文字 ≤0.1% 仍有 5 场景 0.1168–0.1895% 未过；
> 已逐项拆解（`evidence/r2/REPORT.md` §1.3/§1.4），待 owner 明确是否调阈值/将图标 AA 单列。R4 未重算全场景度量（PNG/JSON 与 R2 字节一致）。

## 3. 整改处理表与文档一致化

- `deliverables/rune-prototype/整改处理表.md`：39 条；覆盖复核记录 **Standards 1–2**、**Spec S1–S5 各组子项**、以及
  **「已核实证据与交付边界」58–73 每小项**（离线测试、独立负例、哈希清单/gate-refs、像素工具/S01/1520、数据同态、渲染/虚拟时钟/帧复算、
  CPU/内存端点/启动可见、进程范围/GPU、第五批/变异审计/p4 历史隔离、脚本归属/预校验/只读 vs fixture 写动作、缓冲/恢复/soak 边界、
  中文/挂载/IME/DPI、Ghostty-VT/最小回放/完整终端延期、正式替换边界），每条含复核原文→处理提交→证据→失败转通过→保留边界/未做。
- `FINAL-DELIVERY.md`：更新状态为五批交付 + R1–R4 整改完成并冻结；新增 R3 冻结提交/最终 HEAD 行、13 提交序列（含 R1–R4）、
  R4 拆分模块/证据索引；测试结果更新为 R4 复跑（cargo 30、node 10/6/65/50、python 13、npm 1882/1874/4/4）；性能表与口径只引用 R3（不新增实验）；
  未验项补充 R1–R4 保留边界；校验命令加 r3/r4/gate-refs。
- `03-原型实施计划.md`：新增 §0.6 R4 实施状态；§6 更新为“截至 R4”并追加 R1–R4 未覆盖/保留边界；原 §0.4/§0.5 R2/R3 记录保留。
- `README.md`（`deliverables/rune-prototype/README.md`）：简介/证据索引/最终交付链接加入 R1–R4、`evidence/r1`/`evidence/r4`、`整改处理表.md`。
- `app/README.md`：Host 只读接入示例更新为必须同时设置 `SKYLIGHT_HOME` + `SKYLIGHT_INSTANCE`（并注明标记/回环）；新增“第八批（R4）”分层表与验证摘要。
- 历史证据（p1p2/p3/p4/p5/r1/r2/r3）未改；R3 性能数据原样保留（r3 清单 104/104 OK）。

## 4. 哈希清单

- 既有：`recheck/hash-checks.txt`（p1p2 25/26 自引用、p3 66/66、p4 32/32、p5 12/12、r3 104/104、gate-refs 从 screenshots 根 13/13）。
- 新增：`evidence/r4/SHA256SUMS.txt` 列出本目录全部证据文件（不含清单自身与复算日志 `recheck/r4-manifest-check.txt`，与 r3 排除自身同口径）；生成后复算结果存 `recheck/r4-manifest-check.txt`。
- `FINAL-DELIVERY.md` 校验命令已加入 r4 及 gate-refs 根目录说明。

## 5. 证据索引（`deliverables/rune-prototype/evidence/r4/`）

```
REPORT.md                    本报告
复验清单.md                  专家可复验命令/反例逐项重跑清单
tests/
  cargo-all.txt              30 passed (EXIT=0)
  cargo-readonly.txt         4 passed  (EXIT=0)
  cargo-overflow.txt         1 passed  (EXIT=0)
  node-host-instance-isolation.txt          10 passed (EXIT=0)
  node-host-lock-rpc.txt                    50 passed (EXIT=0)
  node-encoding.txt                         6 passed  (EXIT=0)
  node-host-entry-architecture-mutations.txt 65 passed (EXIT=0)
  python-img-diff.txt        13 tests OK (EXIT=0)
  npm-test.txt               1882 tests / 1874 pass / 4 fail / 4 skipped (EXIT=1，既有 4 红)
split/
  line-counts.txt            R4 前后行数
  module-map.txt             模块职责映射
  projection-dedup.txt       project_host_status 抽取与调用点
  snapshot-hashes.txt        11 场景+terminal-replay 哈希与基线对照
  virtualization-check.txt   log-2000 / log-overflow 挂载 42 行与 seq 范围
  interactions-check.txt     确定性 headless 交互树与 r2 基线对照
recheck/
  expert-before-test.txt     TEMP 独立反例（8f05439 host_source）：0 passed 2 failed
  expert-after-test.txt      TEMP 独立反例（R4 host_source）：2 passed 0 failed
  s01-command-before.txt     S01 命令 before：2.4228% EXIT=1
  s01-command-after.txt      S01 命令 after：0.2985% EXIT=0
  s01-idle-before-diff.png   before 热图
  s01-idle-after-diff.png    after 热图
  pure-color-region.txt      1520 像素纯色区前后复算
  hash-checks.txt            既有 SHA256SUMS 复算与摘要
  r4-manifest-check.txt      R4 清单复算输出
SHA256SUMS.txt               R4 证据逐文件清单
```

## 6. 未做 / 剩余风险 / 保留边界

1. **S2 阈值**：未改暂定阈值；4 个日志密集场景整体 ≤2% 未过、5 个场景非文字 ≤0.1% 未过，待 owner 决策；R4 未重算全场景度量或重拍图。
2. **终端**：完整终端（PTY/VT 解析、输入、altScreen/resize、光标、scrollback、SSH 页、选择/复制终端语义、FFI/ABI 选型验证）未做/延期；仅最小固定录制一行只读回放。
3. **Host/交互**：固定订阅首串口，无多会话切换/SSH 流/写动作/`since` 回放；无真实断网/双会话端到端/soak；队列按事件数非字节；搜索无结果计数、暂停 pending 文案、HEX 复制特殊语义、选择期溢出并发未做；真实 IME 候选窗/高 DPI 系统缩放/无障碍/托盘/拖拽重排/`rune bundle` 未做。
4. **性能**：只引用 R3（单机/单 GPU/1280×820/DPR1/20 s、4 对 8 轮、保留异常值、口径不等价、不给节省比例/60Hz 流畅）；R4 未追加任何测量。
5. **测试**：npm 4 既有红未修/未因果隔离；Windows 外平台未跑全量；只读守卫为静态+运行期白名单非网络写入审计。
6. **R4 拆分边界**：行为分层完成；`State` 聚合结构、`R3FrameLog`、场景定义仍留 `main.rs`；未重排字段/进一步拆 UI 组件。
7. **冻结/交接**：本提交为 `rune-recon` 最终冻结 HEAD；不合 `main`、不替换安装、不接真实设备/私钥/生产数据、未重启生产 Host；R4 完成后工作区冻结交接，不再写入。

## 7. 冻结与工作区状态

- 提交信息：`整改 R4：Standards 拆分 + 逐项处理表 + 复验清单`
- 提交后校验（在仓库根执行）：`git status --short` 为空、`git ls-files --others --exclude-standard` 为空；
  `git rev-parse HEAD` 为 R4 冻结提交完整 SHA（由执行者/最终报告记录）；`git log --oneline -6` = R4、2bf13dd、c0f3457、5284fe8、f04ac09、8f05439。
- 临时文件：TEMP 复验目录 `rune-r4-audit`/`rune-r4-snaps`/`rune-r4-inter`/`r4-check` 已清理；`scripts/__pycache__` 已删除；
  仓库 untracked 仅为本次应入档的 R4 新文件（提交后为空）。
