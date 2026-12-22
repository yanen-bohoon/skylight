# P2 返工复核报告：通过

- 复核对象：`rune-recon` 分支 `4f6540f9f79fd3bc9409f1f1f8efbe5bf21968a7`（在 `8abc25c` 之后，基线 `8aabe77`，初版 `69ca8ca`）；只读审计 + 独立复跑，未修改产品代码与既有 REVIEW 文件。
- 复核依据：`C:\Users\Administrator\.orca\bots\bot\specs\rune-perf-p2-review.md`、`rune-perf-p2-rune.md` 与本轮返工任务；核对 `git diff 8abc25c..4f6540f`（33 个文件：`app/src/display.rs`、`app/src/rows.rs`、`app/README.md` 与 `evidence/perf-p2/**`；`REVIEW-p2.md`、`host/**`、`test/**`、`mcp/**`、`Cargo.toml`、`history.rs` 均未改）。
- **结论：通过。阻塞问题 0 项。** A1 已按最小修法恢复 Rune 基线副栏滚轮 no-op，且单测为真红；`virtual_row_heights_version`、O(1) LRU、固定 SHA grep 证明与文档口径均已落实；A2 极端 400 行/s 回归仍如实披露为非阻塞边界，不宣称加速。

---

## ① A1 返工验证：副栏滚轮 no-op 与滚动条

**代码核对**

- `display.rs:3428` 新增 `split_wheel_noop(_, _, _) -> bool { true }`；`display.rs:3446-3452` 在 `split-log-{id}` 的 `.scroll(ScrollSpec{stick_bottom:false})` 后追加：
  - `.on_wheel(split_wheel_noop)`（`display.rs:3450`）
  - `.overscroll_behavior(OverscrollBehavior::None)`（`:3451`）
  - `.scroll_drag_pointer_kinds(std::iter::empty::<rune::PointerKind>())`（`:3452`）
- 仍保留 `.scroll()` 视口与 `split-rows-{id}` 包装（`virtual_rows` 布局必需）；滚轮事件在视口根部被消耗且不向外链式传递，拖拽 pointer kinds 为空。

**独立复跑（自建基线二进制：`git archive 8aabe77` 解包至仓外，`cargo build --offline --target-dir D:\rune-target`，47 warnings；P2 二进制为 `4f6540f` 构建）**

- 脚本：证据 `evidence/perf-p2/scenarios/split-wheel.json`，`--scene r2-split-v --frames 60 --size 1280x820 --scale 1 --tree`，两次 `wheel at (1000,400) dy=-360`；另跑无脚本 60 帧 before 树。
- 基线 `8aabe77`：
  - before：主栏可见 `log-0..23`（24 行），副栏可见 `split-line-s2-0..36`（37 行）
  - after wheel：主栏仍 `log-0..23`，副栏仍 `split-line-s2-0..36`，行 rect/key/顺序不变；before vs after 仅 `split-line-s2-15` 的 `cursor: None→text`（指针悬停字段，双方一致）。
- P2 返工 `4f6540f`：
  - before：主栏 `log-0..23`，副栏 `split-line-s2-0..36`
  - after wheel：主栏仍 `log-0..23`，副栏仍 `split-line-s2-0..36`，rect/key/顺序不变；before vs after 同样仅 `cursor: None→text`。
- 基线 wheel vs P2 wheel：`log_rows 24/24 subtree_diffs=0`、`split_rows 37/37 subtree_diffs=0`；结构唯一差异为 `split-log-s2 clips None→True` + 新增 `split-rows-s2` 包装（与初版返工前一致、非新增交互差异）。
- 滚动条/拖拽条：四棵 split/wheel 树（base before/wheel、P2 before/wheel）的元素树与 accessibility 中均只有主栏既有 `log-scrollbar`/`log-thumb`，**无副栏 scrollbar 元素/角色**；P2 树节点数 321（基线 447），glyphs 4257（基线 4325）。
- 证据文件自洽：证据 `trees/split-{before-,}wheel-{base,after}-tree.json` 与本次独立树逐项 compare 结果一致；`tree-compare.txt` 对 `cursor` 字段与结构的说明准确。

**单测真红检查（隔离临时副本，不改仓库）**

- 将 `app` 复制到仓外临时目录并仅去掉 `.on_wheel(split_wheel_noop)` 一行，运行 `cargo test ... split_wheel_is_consumed_and_keeps_visible_rows_unchanged`：
  - FAILED：可见行从 `split-line-B-80..` 变为 `split-line-B-115..`（`assertion left == right failed: 副栏可见行保持 80.. 窗口起点不变`）；证明该单测在移除 handler 时会变红，不是空转测试。
- 完整树上的该测试断言：`split_wheel_noop` 返回 true；初始可见行从 80（200 行取最新 120）开始；两次 wheel + 60 帧后可见行列表与首行 rect 不变；无可见 `role.contains("scrollbar")` 元素。

**文档口径**

- `app/README.md` 与 `evidence/perf-p2/README.md` §0/§1.2/§7.3 已修正：旧 Electron 前端副栏按完整 `visibleLines` 自滚（`client-src/ui/terminal-view.js:951`、`log-view.js:691-710`、`panel-css.js:1003 .dsl-log{overflow:auto}`）；Rune 基线只显示最新 120 行且不滚；P2 保持 Rune 基线交互不变。口径准确，不再以「旧版不滚」笼统表述。

---

## ② 非阻塞项返工核对

### 2.1 `virtual_row_heights_version` 补 `log_key_revision`

- `display.rs:4559` 现为 `.virtual_row_heights_version((parse_on, hex_view, wrap_cols, key_revision))`，与基线 `8aabe77:4399` 的 `(log_revision, log_wrap_cols, hex_view)` 信息对齐并覆盖同长度重置/切换时行身份改写（`log_key_revision` 由溢出/重置/清空/切换推进）。
- 高度回调（`display.rs:4543-4558`）依赖 `parse_on`、`hex_view`、`wrap_cols`、`key_revision`（行内容）、`visible_count()`（经 `total_rows`/count 变化由 Rune 检测）、append-only 后缀由 Rune 单独查询；当前依赖版本已完整。
- 新增单测 `row_heights_version_includes_log_key_revision_for_same_length_reset`：隔离副本去掉 `key_revision` 后运行该测试 **FAILED**（`离屏行改高后总高度应重算为 1528.2，实际 1350`）；保留修复时 158 测试全过。证明断言真实覆盖。

### 2.2 O(1) LRU（`rows.rs:266-422`）

- 结构：`HashMap<K,usize>` + `Vec<Option<LruNode<K,V>>>` 槽位 + `free` 空闲表 + 侵入式双向链表 `head/tail/len`；`get_touch`（`:338`）命中后 `touch` 移表头；`insert`（`:349`）现有键更新值并移表头、不淘汰；满容量时 `tail` 摘链、回收旧键、复用槽位且 `len` 不变；未满时从 `free` 取槽或追加槽并 `len+1`；`retain`（`:387`）收集已死节点，逐个 `unlink`、`map.remove`、`free.push` 回收槽位、`len-1`；`clear` 清空 map/nodes/free/head/tail/len；容量 0 不存储。
- 语义与旧 tick LRU 等价：访问/更新后移至最新，满容量淘汰最久未用；替换不淘汰；`retain` 删除不保留项；槽位复用且 `nodes.len()/free.len()` ≤ 容量，`Option::take` 释放 key/value，无泄漏/无无界增长；`Rc` 仅 UI 线程，不新增循环引用。`min_by_key`/`next_tick`/`tick` 已 grep 无残留。
- 测试：新增 `lru_map_refreshes_on_get_and_update_evicts_tail_in_constant_order` 覆盖 get 刷新、尾部淘汰顺序、更新不淘汰、retain 槽位复用、满容量再淘汰、容量 0、clear；既有 `caches_respect_configured_capacity_under_large_workloads`、`row_cache_is_bounded_lru_and_theme_clear_keeps_contents`、`vt_row_cache_is_bounded_and_purges_old_generation_only` 仍通过。该测试验证语义与淘汰顺序，不测渐近时间（结构静态确认 O(1)）；非阻塞说明。
- 无新增 `dead_code/unused` 告警：P2 返工构建 47 warnings，与基线独立构建的 47 条 warning 消息多重集完全一致（脚本比对 diff 0）。

### 2.3 `grep-proof.txt` 固定 SHA 与残留

- 已固定引用 `8aabe77`（基线）、`69ca8ca`（初版）、`8abc25c`（复核提交），不再使用动态 `HEAD`/提交前 `git status`。实际复跑：
  - `git diff --cached --name-only 8abc25c -- host test mcp Cargo.toml deliverables/rune-prototype/app/Cargo.toml` → 空；
  - `git diff --cached --name-only 8abc25c -- deliverables/rune-prototype/app/src` → `display.rs`、`rows.rs`；
  - 旧路径 grep（`rendered_log_text|log-extra-|memo(format!("log-row-|virtual_rows(|text(line.text.to_string())|split-line-{id}-{seq}|buffer.revision|fn vt_row(snapshot`）→ exit 1 无输出；
  - `next_tick|min_by_key|tick: u64` → 无输出；
  - `git diff --cached --name-only 8abc25c` 33 个文件与提交 diff 一致（需索引处于 4f6540f 干净状态，本次复核即如此）。

### 2.4 x400 / m25 独立重跑（隔离 fake Host，仅 loopback；精确杀 PID）

- 启动 `b2-fake-host.mjs` 独立 home/instance（`D:\rune-p2-r2\home-*`，`--flood-session B`），运行 `dual-flood.json` 180 帧 `1280x820 scale 1`；`SKYLIGHT_SOURCE=host SKYLIGHT_HOME/INSTANCE/P1_METRICS/APPEARANCE_FILE` 经 `WSLENV` 转发；每个运行独立 fresh Host（避免 host 日志缓冲污染）；运行后 `taskkill /PID ... /F`，无残留 node 进程。
- **m25（`--flood-lines 5 --flood-every-ms 200`）**：
  - 基线：wall **12.48s**，mean **68.235ms**，p50 53.504，p95 160.102，nodes/glyphs/instances **472/2755/3615**，P1 `drains=128 events=80 lines=272 renders=46 queue_drops=0/0`。
  - P2：wall **10.41s**，mean **56.698ms**，p50 45.646，p95 139.360，nodes/glyphs/instances **348/2634/3486**，P1 `drains=129 events=67 lines=231 renders=35 queue_drops=0/0`；P2 `log_rows=6089/176/6265 main=2601/56 split=3488/120 content=6177/166 cache=176/166 evict=0/0 log_clears=4`。
  - 与 README `runtime-summary.txt`（基线 10.74s/59.230/457，P2 9.45s/52.069/350；P2 5719/159/5878）方向一致、差异来自机器负载与真实时间 tick 相位；P2 更快、节点更少、`queue_drops=0/0`、缓存无淘汰。非阻塞口径一致。
- **x400（`--flood-lines 20 --flood-every-ms 50`）**：
  - 基线：wall **62.86s**，mean **349.615ms**，p50 59.172，p95 1611.106，nodes/glyphs/instances **622/2825/3700**，P1 `drains=74 events=89 lines=9700 renders=21 queue_drops=0/0`。
  - P2：wall **97.15s**，mean **541.190ms**，p50 684.628，p95 882.384，nodes/glyphs/instances **360/2759/3634**，P1 `drains=128 events=216 lines=18147 renders=74 queue_drops=0/0`；P2 `log_rows=13809/4113/17922 main=7248/153 split=6561/3960 content=14448/4125 cache=512/4096 evict=3601/29 log_clears=4`。
  - 与 README（基线 62.05s/345.632/52.180/1595.236/nodes619；P2 96.98s/541.069/681.905/856.565/nodes360；P2_METRICS log_rows 14130/4113/18243、split miss 3960、evict 3601/29）高度吻合（墙钟差 0.2~0.8s、事件数随真实时间节拍波动）。
  - README §4.3/§5/§7.4 如实写「O(1) LRU 后仍为回归（62.05 vs 96.98s），不宣称加速」，并说明根因（滑窗整窗替换、headless 强制绘制 + 真实时间 fake Host 反馈、缓存严格有界、无丢弃）；**A2 保持非阻塞边界，本轮未改变可见/交互语义，接受**。

---

## ③ 文档、数字与边界核对

- `app/README.md` 模块行数与当前树 `wc -l` 一致：`display.rs 9250`、`rows.rs 995`、`main.rs 3997`、`log_model.rs 451`、`vt.rs 1154`、`host_adapter.rs 965`；测试数 `158 passed / 0 failed / 1 ignored`、构建 47 warnings、JS 37/37 均与独立复跑一致。
- `evidence/perf-p2/README.md` 已更新 A1 返工、O(1) LRU、高度 key 版本、旧 Electron 前端滚动口径（`client-src/ui/terminal-view.js:951` + `log-view.js:691-710` + `panel-css.js:1003`）、`split-wheel` 场景/tree 证据与 §7 边界；`grep-proof.txt`、`tree-compare.txt`、`runtime-summary.txt`、`runtime-split-{before-,}wheel-*.log`、四棵 wheel 树已同步；无夸大宣称。
- 未改禁区：`git diff --name-only 8abc25c..4f6540f -- host test mcp Cargo.toml deliverables/rune-prototype/app/Cargo.toml deliverables/rune-prototype/app/src/history.rs deliverables/rune-prototype/evidence/perf-p2/REVIEW-p2.md` 为空；分段 gzip/raw 索引读取路径未动；ASCII-only 绘制仍暂缓；`REVIEW-p2.md` 原样保留。

---

## ④ 独立复跑汇总

| 项目 | 命令 | 结果 |
|---|---|---|
| Rust 单测 | `cd deliverables/rune-prototype/app && cargo test --offline --target-dir 'D:\rune-target'` | exit 0，**158 passed / 0 failed / 1 ignored**（0.68s）；含 15 个 P2 相关用例 |
| Rust 构建 | 同上 `cargo build --offline --target-dir 'D:\rune-target'` | exit 0，**47 warnings**（与独立基线构建 47 条 warning 多重集 diff 0；无新增 dead_code/unused） |
| JS 护栏 | `node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs` | exit 0，**37 pass / 0 fail** |
| static | P2 `--scene log-2000 --frames 60 --size 1280x820 --scale 1 --tree` | exit 0，0.31s，mean 0.962ms，nodes/glyphs 240/1991；树 compare 基线 `25/25 diff0`，结构 348→240 |
| split | P2 `--scene r2-split-v --frames 120 --size 1280x820 --scale 1 --tree` | exit 0，0.97s，mean 1.110ms，nodes/glyphs 321/4257；可见主 24/24、副 37/37 diff 0；结构仅 clips + split-rows 包装 |
| wheel | 基线/P2 `--scene r2-split-v --frames 60 --size 1280x820 --scale 1 --script scenarios/split-wheel.json --tree` | 基线/P2 滚轮前后主栏均 `log-0..23`、副栏均 `split-line-s2-0..36`；无副栏 scrollbar；基线 wheel vs P2 wheel 行 diff 0 |
| stream | P2 `SKYLIGHT_PERF_FEED=900 --scene log-active --frames 120 ...` | exit 0，4.59s，mean 36.566ms，`log_rows=1136/37/1173`（README 4.68s/37.106ms，一致） |
| scroll | P2 `--scene log-2000 --frames 420 --script interaction-scroll-loop.json --tree` | exit 0，13.80s，mean 32.311ms，`log_rows=3983/135/4118`（README 13.79s/32.297ms，一致） |
| m25 | 独立 fresh fake Host + `dual-flood.json` 180 帧 | 基线 12.48s/68.235ms/nodes472 → P2 10.41s/56.698ms/nodes348；P2 `queue_drops=0/0`、`evict=0/0`；与 README 一致（噪声内） |
| x400 | 独立 fresh fake Host `--flood-lines 20 --flood-every-ms 50` + `dual-flood.json` 180 帧 | 基线 62.86s/349.615ms/nodes622 → P2 97.15s/541.190ms/nodes360；P2 `log_rows=13809/4113/17922`、`split miss 3960`、`evict=3601/29`、`queue_drops=0/0`；与 README 96.98s/541.069ms 高度一致，仍如实非阻塞 |
| 真红测试 | 隔离副本移除 `.on_wheel(split_wheel_noop)` / 移除 heights `key_revision` | 对应 wheel 单测 FAILED（可见行 80.. → 115..）；heights 单测 FAILED（期望 1528.2 实际 1350） |
| 回归边界 | `git diff --name-only` 禁区 & 旧路径 grep | 禁区无改动；旧路径 grep exit 1 无输出；无新死代码/未使用告警 |

---

## 结论与非阻塞备注

**通过（阻塞数 0）。** A1 的 1:1 滚轮行为已在保留 `.scroll()` 虚拟行视口的前提下恢复：baseline 与返工副栏滚轮均无滚动、无副栏 scrollbar、可见行/结构仅预期差异；新增单测在移除 handler 时真红。高度版本与 O(1) LRU 正确性/有界/语义及真红测试均验证；文档口径和数字已修正；A2 x400 回归仍如实列为非阻塞极端边界并附根因/边界说明，没有隐藏或夸大。

非阻塞备注：
1. `LruMap` 新单测验证语义与淘汰顺序，不直接度量常数时间（O(1) 由代码结构确认）；`retain` 仍按现有条目遍历，仅在代次清理时发生，可接受。
2. `virtual_row_heights_version` 当前覆盖 `key_revision`/`wrap_cols`/parse/hex；若未来启用其他影响行高的视图状态（如折叠/字号缩放），需同步纳入版本。
3. `.scroll()` + `clips:true` + `split-rows-*` 仍是 Rune 虚拟行的结构性必要差异；副栏保留程序化滚动能力，但无可见滚动条/滚轮/拖拽入口，用户交互与 Rune 基线一致。A2 极端 400 行/s headless 数字仍非 release/真实窗口口径，未宣称加速，后续如需改善应走批量合并/顶部锚定策略评审。
