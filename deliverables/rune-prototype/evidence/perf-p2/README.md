# P2 性能改造证据：主副栏统一增量渲染（Rune 侧）

- 分支：`rune-recon`；基线：`8aabe77`（P1 r2 最终 + P1 复核 + Host P0 合入）；P2 提交：基于 `8aabe77` 的新提交（SHA 见 `git log -1` 与 `worker_done`）。
- 范围：仅 Rune 侧 `deliverables/rune-prototype/app/src/{rows.rs,display.rs,main.rs,log_model.rs,vt.rs,host_adapter.rs}`、`app/README.md`、根 `README.md`、`scripts/b2-fake-host.mjs`（可选洪泛参数，默认行为不变）与 `evidence/perf-p2/**`；未改 `host/**`、`test/**`、`mcp/**`，未改 `Cargo.toml`（无新依赖），未改归档/分段 gzip/raw index；未动任何 REVIEW 文件。
- 约束：`cargo build/test` 均 `--offline --target-dir D:\rune-target`；无推送/合并/改历史；不接真实串口/SSH/硬件/桌面 Host；不杀桌面进程；不截图；ASCII-only 绘制按要求延期。
- 证据口径：**debug/headless 离屏强制绘制**（`--frames`），不是 release/真实窗口/硬件帧耗时；基线二进制由 `git archive 8aabe77` 独立解包后以相同源码/依赖构建到同一 target 再切回，避免历史临时日志的环境污染；前后对均在同一时段、同一台机器、同一命令下重跑。

## 0. 结论摘要

- 新增 `rows.rs` 统一行管线：`RowContent`（主题无关、普通行共享 `LogLine.text: Rc<str>`）、`ContentKey`/`RowKey`/`RowLineKey`、`RowCache`（行元素 512 / 内容 4096 LRU）、`VtRowCache`（2048 LRU）；主日志与副栏共用同一 `RowCache` 和同一行入口 `log_row_el`。
- 主日志与副栏都改为可见行 + overscan 虚拟行（`virtual_rows_key_with`，overscan 0.5/0.25）；副栏仍限制最新 ≤120 行、保留文案/样式/`split-line-{id}-{idx}` key 语义；旧逐行 `memo(format!("log-row-{seq}"), ...)`、`rendered_log_text`、`log-extra`、副栏直接循环与 `buffer.revision` 已删除。
- 终端网格：后台 `VtSnapshot` 增加每行 FNV-1a 签名，UI 经 `vt_row`/`VtRowCache` 只重建变化行；24×80 光标移动仅重建 1 行（misses 25 / hits 47），400×1000 大网格初始 400 行后单行变化仅重建 1 行（misses 401 / hits 799）；UI 线程不解析。
- 验证结果：`cargo test --offline --target-dir D:\rune-target` **155 passed / 0 failed / 1 ignored**（基线 143）；`cargo build` exit 0、**47 warnings**（基线 47，未增加）；JS 护栏 **37/37**；树对齐 static/split/17 个交互场景可见行子树 **0 diff**。
- 前后对比（debug/headless）：log-2000 静态挂载行 **73→37**、布局节点 **348→240**；900 行/s stream 帧 cpu 均值 **61.5→36.8 ms**、墙钟 **7.58→4.61 s**；滚动 420 帧均值 **44.9→31.9 ms**、墙钟 **19.13→13.62 s**；双栏 25 行/s 洪泛均值 **59.5→49.4 ms**、p95 **143.9→121.0 ms**、挂载节点 **460→344**。单测/静态小样本与真实窗口性能边界见 §7。

## 1. 设计与新入口/数据流（主副栏/VT 共享）

### 1.1 统一行内容与行缓存（`app/src/rows.rs`）

- `RowScope{Main,Split}` / `ContentKey{scope,identity,hex,parse,wrap_cols}`（`rows.rs:30-47`）：内容投影只依赖行 `identity` 与投影选项，与主题、选中、搜索无关。
- `RowContent`（`rows.rs:89-99`）：`display: Rc<str>`、`color_spans: Rc<[ColorSpan]>`（ANSI 颜色码偏移，主题映射留到行元素构建）、`parsed: Option<ParsedRow>`（ESP `device_time`/`tag` 只解析一次）、`level`、`source`、`row_height`、`hex`、`scope`。`build_content`（`rows.rs:106-187`）：
  - Split 分支直接 `Rc::clone(&line.text)` 返回原文（不剥 ANSI、不解析），行高 0；
  - Main 分支普通行 `Rc::clone(&line.text)` 零拷贝；有控制字符时走 `ansi_segments` 一次生成去转义文本 + 颜色区间；ESP 解析一次；HEX 展开一次；行高 `log_row_height` 只算一次。
- `RowKey`（`rows.rs:62-75`）：`content`、`line: RowLineKey`（`Main{seq}` / `Split{id}`，无缓冲下标，行在溢出窗口平移后仍命中）、`font`、`show_time`、`show_level`、`dark`、`selected`、`highlight: Option<Rc<str>>`；所有影响行元素绘制/交互的选项都进入键。
- `RowCache`（`rows.rs:355-430`）：`ROW_CACHE_CAPACITY=512`（行元素）、`CONTENT_CACHE_CAPACITY=4096`（内容）、`LruMap` tick LRU；`get_row`/`insert_row`/`get_content`/`insert_content` 分别统计主/副栏与内容命中/未命中/淘汰；`begin_frame(dark)` 仅在深浅主题变化时清行元素（`theme_clears`，保留内容投影）；`clear()` 同时清行元素与内容（`row_clears`），会话切换/清空/重置调用。
- `VtRowCache`（`rows.rs:482-565`）：`VT_ROW_CACHE_CAPACITY=2048`；键 `{pane: Serial|Ssh, generation, row, cols, signature, dark}`；`note_generation` 只清该面板旧代次条目（`generation_purges`），`begin_frame` 主题变化清空，`clear` 重置代次；命中/未命中分面板统计。

### 1.2 主日志/副栏统一行入口（`app/src/display.rs`）

- 统一入口 `log_row_el`（`display.rs:3173-3206`）：先 `cached_content`（`display.rs:3162`）拿 `Rc<RowContent>`；主栏计算搜索命中区间（`highlight_ranges`，命中才把词条放入 `RowKey.highlight`）；按 `RowKey` 查 `s.row_cache.borrow_mut().get_row`，命中直接 `entry.el.clone()`；未命中按 `RowScope` 调 `build_split_row_el`（`display.rs:3208`）或 `build_main_row_el`（`display.rs:3218`）并入缓存。行根 key **不再**在 builder 内写死，统一由虚拟行 key 回调写入（见下）。
- 主栏流程：`view` 每帧先 `s.begin_render_frame(dark)`（`main.rs:449`）→ `log_area` → `log_viewport` 视图外壳 memo（`display.rs:4434`，键含 `log_revision`、`visible_count`、`log_key_revision`、`log_wrap_cols`、hex/parse/timestamps/levels/pin/selected/dark/搜索词）→ `log_viewport_inner`（`display.rs:4461`）→ `col#log-rows` 的 `.virtual_rows_key_with(total_rows, 27.0, key emit_log_key(seq), build RowSpec Main)`（`display.rs:4505` 附近）：
  - `emit_log_key`（`display.rs:3130`）用栈上 `StackKey`（128B）写 `log-{seq}`，无堆分配；
  - `virtual_row_heights` 直接读 `cached_content(...).row_height`（不再每行 `rendered_log_text` + `log_row_height` 重算）；hex 固定 27；
  - 保留 `virtual_rows_append_only()`、`virtual_rows_version(log_key_revision)`、`virtual_row_heights_version(...)`、`virtual_document_copy(revision, copy_texts)`（`CopySnapshot` 为 `Rc<Vec<Rc<str>>>`，切片只拷贝选中区间）、`on_visible_rows`、`on_at_bottom`、冻结/追尾/滚动逻辑。
- 副栏流程：`split_pane` 外壳 memo（`display.rs:3411`，键 `(lines_revision, line_count, is_ssh, dark)`）→ `split_pane_inner`（`display.rs:3426`）→ `split_window`（`display.rs:3402`）取最新 `min(line_count, 120)` 行；`split-rows-{id}` 的 `.virtual_rows_key_with(window_count, 18.0, key emit_split_key(id, window_start+i), build RowSpec Split)`；`emit_split_key`（`display.rs:3140`）用 128B 栈缓冲生成旧语义 `split-line-{id}-{缓冲枚举下标}`，超长 id 才回退 `format!`；`virtual_rows_version(buffer.lines_revision)`、`virtual_overscan(0.5,0.25)`；行 builder `build_split_row_el` 保持 `MONO_12`、`t.success_ink`、`max_lines(1)`、`selectable(true)`、原始 `Rc<str>` 文本；空缓冲文案 `split_empty_label`（`display.rs:3407`）：SSH → `"SSH 终端"`，否则 `"等待该会话日志…"`。
- 视口/行共享：主栏与副栏使用同一个 `State.row_cache`；`RowKey.content.scope` 隔离作用域，`RowLineKey` 隔离身份；副栏普通行内容直接共享 `LogLine.text` 的 `Rc`，没有 `to_string()` 整行复制。
- 副栏容器边界（有意）：为使 Rune 虚拟行获得滚动视口，`split-log-{id}` 改为 `.scroll(ScrollSpec{stick_bottom:false})`；树中 `split-log-s2` 新增 `clips:true` 并插入 `split-rows-s2` 包装；旧树为直接子行、由上层裁剪。可见行文本/颜色/字体/rect/key 与旧树逐一相等（§3），但滚轮在副栏上可滚动这 ≤120 行窗口（旧版副栏滚轮不滚动）。

### 1.3 失效与生命周期

- `s.log_key_revision`（`main.rs:233`，初值 `0`）：仅在活动日志行身份拓扑变化时推进：溢出丢弃最旧行（`log_model.rs` append/append_perf_line 的 `pop_front`）、活动 apply_log_reset、load/clear_host_log、pane-clear（`display.rs:4146` 附近）；普通 append 不推进；`save_active_buffer` 写入 `lines_revision: s.log_key_revision`（`host_adapter.rs:220`）。
- `SessionBuffer.lines_revision`（`main.rs:573`）：仅在背景/副栏缓冲行集合/顺序变化时推进：`apply_buffer_log_reset`/`apply_buffer_log_append`（`host_adapter.rs:545/567`）、`reset_buffer`（`host_adapter.rs:275`）；`apply_buffer_log_state` 仅改状态不推进；旧 `SessionBuffer.revision` 已删除。
- `clear_log_row_cache`（`main.rs:455`）：load_active_buffer/clear_host_log/reset_buffer（针对分栏会话）/活动 reset/pane-clear 调用，清空主副栏行元素与内容；`begin_render_frame(dark)`（`main.rs:449`）每帧同步主题，深/浅变化清行元素保留内容并清 VT 行缓存；同主题不重复清。
- 行级增量失效：追加新行只对新可见窗口未命中行构建（`virtual_rows_append_only` + `log_key_revision` 不变时 key 稳定）；滚动只重挂新进入窗口的行；选中/搜索/主题/时间级别/折行/hex/parse 改变进入 `RowKey` 或内容键导致对应失效，未变行复用；hover 样式附着在 El 的 hover_fill/hover_motion 上，不进入 RowKey（脚本验证 hover 树相等）；状态/缺口横幅在视口外由 P1 脏区域处理，不触发副栏行重建（`p2_split_lines_revision_tracks_only_line_changes` 断言状态更新不推进 `lines_revision`）。
- 视图外壳 memo：保留 `memo("log", ...)`（`display.rs:4458`）、`memo("split-pane-{id}", ...)`（`display.rs:3419`）、`memo("serial-vt", ...)`（`display.rs:4275`）、`memo("ssh-vt-grid", ...)`（`display.rs:8614`），仅作为“这些输入未变则复用整棵视图外壳”的门卫；它们不构建行内容/行元素，行元素全部只经 `log_row_el`/`RowCache`，VT 行全部只经 `vt_row`/`VtRowCache`。旧逐行 memo 与旧行构建路径已删（§2）。

### 1.4 终端网格（串口 VT / SSH）

- 后台：`VtRun.text` 改为 `Arc<str>`（`VtSnapshot` 需跨 `VtWorker` 线程）；`snapshot_from_screen`/`VtSnapshot::blank` 在后台计算 `row_signatures: Vec<u64>`（FNV-1a 覆盖每个 run 的列数、样式 fg/bg/bold 与文本；光标未隐藏且位于单元格时反色参与样式，故签名随光标/颜色/反显/宽字符/文本变化）；`row_signature(row)` 读取（`vt.rs:67/110/137/149/174/230`）；`#[cfg(test)] snapshot_for_test` 复用同一后台构建路径（`vt.rs:246`）。UI 仍然只消费不可变 `VtSnapshot`，不在 UI 线程解析 VT 字节或 screen。
- UI：`vt_row(s, pane, snapshot, r, t)`（`display.rs:8163`）以（面板、代次、行号、列数、行签名、主题）查 `s.vt_row_cache`；命中返回已构建 El；未命中 `build_vt_row`（`display.rs:8183`，保持旧 run/row/text/颜色/字体结构，仅将 `Arc<str>` 转 `Rc<str>` 一次）并入缓存。串口 `serial_vt_pane`（`display.rs:4223`）与 SSH 网格（`display.rs:8614` 循环内 `vt_row(s, VtPane::Ssh, &s.ssh.screen, r, t)`）共用同一缓存但按 `pane` 隔离；窗口/代次变化由 `note_generation` 清理旧代次，主题变化清空。

## 2. 删除清单、grep 证明与警告

| 旧内容（基线 `8aabe77`） | 处置 | 当前验证 |
|---|---|---|
| `display.rs:4170-4171` 逐行 `memo(format!("log-row-{seq}"), ...)` | 删除；行元素只走 `RowCache`（行键含身份+选项） | `grep-proof.txt` §3 无 `memo(format!("log-row-` / `log-row-` 残留 |
| `display.rs:4150-4440` 旧主栏内联行构建（每帧 `line.text.as_str()` 拼 `display: String`、重复 `ansi_segments`/ESP 解析/行高）与 `display.rs:4441 rendered_log_text` | 删除；内容投影移到 `rows.rs::build_content`，行构建只走 `log_row_el`/`build_main_row_el` | `grep-proof.txt` §3 无 `rendered_log_text`；`build_content`/`build_main_row_el` 各仅 1 处定义 |
| `display.rs:4159/4164` 旧 `log-extra-{i}` 虚拟占位分支（基线 `total_rows` 与可见行不等才会触发） | 删除；`total_rows` 与可见行一致，越界直接空 `row().h(0.0)` | 无 `log-extra-` 残留 |
| `display.rs:3095-3096` 副栏每帧直接循环全部行 `text(line.text.to_string()).key(format!("split-line-{id}-{seq}"))` | 删除；改为 `split_window` ≤120 + `virtual_rows_key_with` + `log_row_el(Split)`，文本 `Rc::clone` 零拷贝，根 key 由 `emit_split_key` 写入 | `grep-proof.txt` §3 无 `text(line.text.to_string())` / `split-line-{id}-{seq}`；`display.rs` 无 `log-row-` |
| `display.rs:3068` 旧副栏 memo 版本 `buffer.revision.wrapping_add(1)`；`main.rs:557/576` `SessionBuffer.revision` 及 `host_adapter.rs` 多处写入 | 删除 `SessionBuffer.revision` 字段与全部写入；副栏 memo/虚拟行改用 `lines_revision`（仅行变化推进） | 当前 grep `buffer.revision`/`revision: u64` 无残留；`p2_split_lines_revision_tracks_only_line_changes` 覆盖状态变化不推进行版本 |
| 基线终端 `display.rs:8025 fn vt_row(snapshot, r, t)` 直接构建、调用点 3858/8462 无缓存 | 改为 `vt_row(s, pane, snapshot, r, t)` 缓存入口 + 单独 `build_vt_row` 未命中路径；UI 线程不解析 | `grep-proof.txt` §4 `vt_row` 仅 `serial_vt_pane`/`ssh_terminal`（+测试）调用；旧签名 `fn vt_row(snapshot` 无残留 |
| 行 builder 内 `.key(format!("log-row-{seq}"))`、fallback `.key(format!("log-row-{i}"))` | 删除；行根 key 统一由虚拟行 key 回调写，缓存 El 不含临时 key | 树中 static 行 key 仍为 `log-0..`；`grep-proof.txt` §3 无 `log-row-` |
| 副栏行缓存键误带缓冲下标（返工中修正） | 固定为 `RowLineKey::Split { id }`；溢出下标前移仍复用同一行内容/元素，根 key 仍输出旧下标语义 | `rows.rs:52-58` 注释与 `split_rows_use_shared_row_cache_and_zero_copy_raw_text` 断言槽位平移后仍 hit |

- 警告：基线独立构建 `47 warnings`，P2 最终构建 `47 warnings`（bin `rune-skylight-prototype`，exit 0）；无新增 dead_code/unused；证据见 [`build-summary.txt`](build-summary.txt)、[`rust-test-summary.txt`](rust-test-summary.txt)、[`js-guard-summary.txt`](js-guard-summary.txt)。
- grep 完整命令与输出见 [`grep-proof.txt`](grep-proof.txt)；其中 §6 `git diff --name-only HEAD -- host test mcp` 为空；`Cargo.toml` 未在 `git status` 中；归档/分段 gzip/raw index 相关文件未改动。

## 3. 行为等价性（树对齐、无截图）

方法：同一场景分别跑基线与 P2 最终二进制，`--tree` 导出元素树；`evidence/perf-p2/trees/compare-trees.py` 按可见行根 `key` 匹配并深比较行子树（忽略绝对 path 前缀，保留 `key`/`rect`/颜色/文本/样式/子结构），并比较非行结构元素（允许副栏新增虚拟行包装）。完整输出见 [`tree-compare.txt`](tree-compare.txt)，树文件见 `trees/static-{base,after}-tree.json`、`trees/split-{base,after}-tree.json`。

- **static `--scene log-2000 --frames 60`**：可见日志行 `25/25`，可见行 key 顺序一致，**行子树 diff 0**；非行结构 `missing_or_changed=0 added=0`；挂载日志行 **73→37**（视口+overscan），布局节点 **348→240**，glyph 1991 不变，instances 2760 不变。
- **split `--scene r2-split-v --frames 120`**：可见日志行 `24/24`、可见副栏行 `37/37`，行子树 diff 均 0；挂载日志行 69→35、副栏行 80→55；结构仅两处预期差异：`split-log-s2` 新增 `clips:true`，新增 `split-rows-s2` 包装（`rect=[801.5,92.0,462.5,1598.0]`、key `split-rows-s2`）；`split-pane-s2`/`split-log-s2`/首屏行 rect 与旧完全相同（首行 `[801.5,92.0,462.5,18.0]`）。副栏约束（最新 120、`SSH 终端`/`等待该会话日志…`、`success_ink`、`MONO_12`、`max_lines(1)`、`selectable(true)`、`split-line-s2-{idx}` key）由 `split_window_placeholder_and_key_emission_match_p1_semantics`、`split_rows_use_shared_row_cache_and_zero_copy_raw_text` 与树对齐共同验证。
- **交互脚本**（`--scene log-2000 --frames 180`，脚本来自仓库 `scripts/r2-interaction-*.json`、`interaction-hover.json`、`select.json`；`--scene log-overflow` 用于 overflow-copyall；`--scene settings` + `interaction-theme.json` 用于 theme）：`clear`、`copy-crossline`、`copy-freeze-scroll`、`copy-selectall`、`copy-toolbar`、`follow-back`、`follow-off`、`freeze-roundtrip`、`hex`、`pause`、`resume`、`search`、`hover`、`select`、`theme`、`overflow-copyall`、`scroll`（420 帧、`interaction-scroll-loop.json`）全部 exit 0，**可见日志行子树 diff 0**；`copy-freeze-scroll` 仅 `baseline` 诊断字段（滚动偏移）不同，`follow-back` 仅 `baseline` 诊断字段不同（行 rect/内容相同），其余结构字段 0 diff。覆盖：HEX、ESP 解析/时间戳/级别（默认行渲染路径）、搜索高亮、暂停/继续、复制全文/跨行/工具栏/冻结、2000 上限/溢出复制、选中、hover、主题、滚轮/追尾与回底。
- **VT 行为**：既有 VT 测试全过；新增 `p2_row_signatures_track_color_cursor_wide_chars_and_alternate_screen` 覆盖着色反显、光标移动、宽字符、alternate screen 对签名与快照 run 的影响；`vt_row_cache_rebuilds_only_changed_rows_and_reuses_large_grid` 覆盖 24×80 与 400×1000。宽字符 run 列数与文本保持旧行为（`中` 起始，列数含续格）；反向色在默认色下视觉相同（签名相同），着色反显会变化。

## 4. 增量、有界与双栏洪泛验证

### 4.1 单元/集成测试

- 基线测试：143 passed / 0 failed / 1 ignored；P2 后：**155 passed / 0 failed / 1 ignored**（测试名见 [`rust-test-summary.txt`](rust-test-summary.txt)）。新增 12 用例：
  - `rows::tests::content_projection_matches_p1_main_and_split_semantics`：普通行/副栏 `Rc::ptr_eq` 零拷贝、ANSI 去转义与颜色区间、ESP 解析、HEX、来源级别、折行高度与内容键变化；
  - `rows::tests::row_cache_reuses_entries_and_isolates_render_options`、`row_cache_is_bounded_lru_and_theme_clear_keeps_contents`：同一 `RowKey` 复用 Rc/El、选中/搜索/主题隔离、LRU 淘汰顺序、主题清行元素保留内容、`clear` 全清、`row_clears/theme_clears` 计数；
  - `rows::tests::caches_respect_configured_capacity_under_large_workloads`：行 512/内容 64 配置下 562 次插入严格保持 512/64 且 eviction 精确；VT 2048 插入 2058 保持 2048、`evictions=10`；
  - `display::p2_tests::split_rows_use_shared_row_cache_and_zero_copy_raw_text`：副栏裸 ANSI 原文零拷贝、与主栏作用域隔离、槽位/下标平移后同一行仍命中（命中 2/未命中 2 等断言）；
  - `display::p2_tests::main_row_cache_is_incremental_across_selection_search_and_theme`：选中/搜索命中行重建而搜索不重建内容、主题清行元素不重建内容（`theme_clears=1`、`content_misses` 不增）；
  - `display::p2_tests::vt_row_cache_rebuilds_only_changed_rows_and_reuses_large_grid`：24×80 光标移动只有 1 行签名变化，SSH 行缓存 `misses 25 / hits 47`；400×1000 初始 `serial_misses=400`、重绘 `hits=400`、单行变化后 `misses 401 / hits 799`，`len <= 2048`；
  - `vt::tests::p2_row_signatures_track_color_cursor_wide_chars_and_alternate_screen`；
  - `tests::p2_log_key_revision_and_row_cache_clear_on_overflow_reset_switch_clear`、`tests::p2_split_lines_revision_tracks_only_line_changes`：溢出/reset/load/clear/会话切换的 key 版本与缓存清理；状态变化不推进副栏行版本；
  - 原有隐藏/最小化回归用例 `hidden_window_pauses_redraw_keeps_applying_and_resyncs_on_show`、`hidden_overflow_is_accounted_and_reported_after_show` 等全过（无回归）。
- 既有功能测试（143 个）全部保持通过：包括 2000 上限、溢出、暂停/复制/HEX/搜索、Host 适配、只读守卫、事件总线、VT worker 等。
- JS 护栏：`node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs` **37/37**（修改 `b2-fake-host.mjs` 后重跑；转义/LF/BOM/所有权/架构全部通过）。

### 4.2 运行时缓存复用（P2_METRICS，`SKYLIGHT_P1_METRICS=1` 追加）

指标格式 `P2_METRICS ... log_rows=命中/未命中/总 main_rows=命中/未命中 split_rows=命中/未命中 content=命中/未命中 log_cache_len=行/内容 log_evict=行/内容 log_clears=N row_theme_clears=N vt_rows=命中/未命中/总 serial_rows=命中/未命中 ssh_rows=命中/未命中 vt_len=N vt_evict=N vt_gen_purges=N vt_theme_clears=N`。最终树实际运行（完整日志见 `runtime-*-after.log`）：

| 场景 | log_rows hit/miss/total | main | split | content hit/miss | cache len(row/content) | evict | 说明 |
|---|---:|---:|---:|---:|---:|---:|---|
| static log-2000 | 63/37/100 | 63/37 | 0/0 | 100/2000 | 37/2000 | 0/0 | 初始 37 行构建，后续重复请求命中；内容 2000 行只构建一次 |
| stream 900/s | 1136/37/1173 | 1136/37 | 0/0 | 2653/1870 | 37/1870 | 0/0 | 滚动追加只重建新行，新内容行按需投影 |
| scroll 420帧 | 3983/135/4118 | 3983/135 | 0/0 | 4118/2000 | 135/2000 | 0/0 | 滚动窗口平移只新建 135 行/内容，其余 3983 次命中 |
| split 静态 | 153/90/243 | 60/35 | 93/55 | 188/1055 | 90/1055 | 0/0 | 副栏虚拟窗口挂载 55 行（≤120），主栏 35 行 |
| host-normal | 1774/65/1839 | 1335/48 | 439/17 | 1856/57 | 65/57 | 0/0 | 双会话正常流；P1 `queue_drops=0/0`, `renders=10` |
| host-m25 洪泛 | 5039/175/5214 | 2268/57 | 2771/118 | 5130/164 | 175/164 | 0/0 | 双栏 25 行/s + 脚本交互；P1 `queue_drops=0/0`、`renders=28` |

### 4.3 双栏洪泛（同时另一侧滚动/输入）

- 场景脚本 [`scenarios/dual-flood.json`](scenarios/dual-flood.json)：t=0.8 `layout-toggle` → 1.0 wheel 上滚 → 1.2 `pane-copy` → 1.4 wheel 下滚 → 1.6/1.7 点搜索并粘贴 `A tick` → 2.0/2.2 搜索粘贴空格/滚动 → 2.5/2.7 大幅上下滚 → 2.8 mark。fake Host `--flood-session B --flood-lines 5 --flood-every-ms 200`（25 行/s B 会话持续灌入），A 会话 400ms tick 同时流；180 帧、`--size 1280x820 --scale 1 --tree`。
- 结果（基线 vs 最终，完整日志 `runtime-host-m25-{base,after}.log`）：基线 wall **10.80s**、frame cpu mean **59.546** / p50 **44.719** / p95 **143.922 ms**、布局节点 **460**、glyphs 2701、instances 3556、P1 renders 35、drains 129、events 71、lines 277；最终 wall **8.96s**、mean **49.393** / p50 **38.378** / p95 **121.025 ms**、布局节点 **344**、glyphs 2693、instances 3545、P1 renders 28、drains 129、events 59、lines 231、`queue_drops=0/0`；P2 行命中 5039 / 未命中 175 / 总 5214（main 2268/57、split 2771/118），内容命中 5130/未命中 164，缓存 len 175/164、evict 0/0。双方脚本全部执行、无 panic、无 P1 队列丢弃；最终少 8 次渲染/事件数差来自更快墙钟与真实时间 fake Host tick 节奏，非丢事件（drains 相同）。
- 极端压力边界：`--flood-lines 20 --flood-every-ms 50`（B 会话 400 行/s）同脚本 180 帧（`runtime-host-x400-{base,after}.log`）：基线 wall **64.69s**、frame cpu mean **360.328** / p50 **54.971** / p95 **1645.582 ms**、布局节点 622 / glyphs 2825 / instances 3700、P1 drains 74 / events 98 / lines 9944 / renders 23、`queue_drops=0/0`、pressure=High；最终 wall **101.16s**、mean **564.381** / p50 **715.194** / p95 **922.079 ms**、布局节点 **360** / glyphs 2759 / instances 3634、P1 drains 128 / events 226 / lines 19218 / renders 76、coalesced 35、max_batch 361、`queue_drops=0/0`、pressure=High；P2 log_rows **14173/4119/18292**（main 7485/159、split 6688/3960）、content 14842/4132、log_cache_len **512/4096**、evict **3607/36**（行/内容）、clears 4、row_theme_clears 0。最终树严格触达容量上限并持续淘汰（无无界增长），但墙钟/帧耗时显著高于基线；主要原因是该极端下每帧视口几乎全为变化行（split miss 3960、主栏可重复请求）且 headless 每帧强制绘制、真实时间 fake Host 节拍使最终运行更久收集更多事件（drains/events 远高于基线）；这是压力边界而非收益场景。
- 结论：中速双栏洪泛下 P2 显著减少副栏每帧重建（split miss 118 对比旧版每帧 120 行重建）并保持有界缓存、无队列丢弃；极端 400 行/s 下最终墙钟高于基线，原因是 headless 强制绘制/真实时间事件节奏与每秒整窗替换（可视窗口每帧几乎全为新行），缓存容量仍严格有界（见 §7），不宣称该极端场景加速。

## 5. 前后开销对比（debug/headless，仅作相对参考）

| 场景 | 基线 wall / cpu mean / p50 / p95 | P2 最终 wall / cpu mean / p50 / p95 | 节点 / glyph / 实例（基→后） | 行挂载（基→后） |
|---|---|---|---|---|
| static log-2000 | 0.34s / 1.050 / 0.462 / 0.732 ms | 0.28s / 0.834 / 0.360 / 0.613 ms | 348→240 / 1991→1991 / 2760→2760 | 73→37 |
| stream 900行/s（120帧） | 7.58s / 61.521 / 54.170 / 145.227 ms | 4.61s / 36.799 / 45.022 / 71.938 ms | 348→240 / 1991→1991 / 2758→2758 | — |
| scroll 420帧 | 19.13s / 44.920 / 38.584 / 94.302 ms | 13.62s / 31.895 / 27.616 / 60.102 ms | 348→240 / 1991→1991 / 2760→2760 | 窗口平移 |
| split r2-split-v | 1.27s / 0.935 / 0.503 / 0.837 ms（首帧 1088.6） | 0.95s / 0.941 / 0.585 / 0.932 ms（首帧 780.5） | 447→321 / 4325→4257 / 5105→5037 | 80→55 副栏，69→35 主栏 |
| host-normal（180帧） | 4.16s / 22.653 / 28.029 / 58.118 ms | 4.33s / 23.592 / 27.360 / 57.273 ms | 306→290 / 425→432 / 1285→1293 | — |
| host-m25（180帧） | 10.80s / 59.546 / 44.719 / 143.922 ms | 8.96s / 49.393 / 38.378 / 121.025 ms | 460→344 / 2701→2693 / 3556→3545 | — |

说明：

- 口径为 debug 二进制 headless 离屏 `--frames`（Rune 虚拟时钟、每帧强制离屏绘制），不是 release/真实窗口/真机帧耗时；`wall` 与 CPU mean/p50/p95 受机器噪声影响，毫秒级静态/分栏场景仅看趋势与结构量（节点/挂载行/首帧）。stream（900 行/s 长行）与 scroll（420 帧）是主要可量化收益：均值约 **-40%** 与 **-29%**，p95 约 **-50%** 与 **-36%**。
- 与 P1 关系：P1 解决事件总线/局部脏区域与后台 VT 解析（`P1_METRICS` 字段不变，本证据仍输出）；P2 在其上把行构建从“每帧重建/逐行 memo”换成有界行缓存 + 虚拟行，并复用副栏/VT 行。P1 队列/渲染指标未被破坏：host-normal `renders=10`、`queue_drops=0/0`；host-m25 最终 `queue_drops=0/0`、`drains=129`（与基线相同）；P1_METRICS 每行仍保留。注意 host-m25 双方 `renders/events` 差异来自真实时间 fake Host 与更快墙钟，不作为独立 P2 因果指标。
- 基线构建警告 47 与最终 47 相同；`cargo test` 4 组测试全过；JS 护栏 37/37。

## 6. 复跑命令与证据文件

```bash
# 工作区（Windows cargo 路径示例；在 deliverables/rune-prototype/app）
cargo build --offline --target-dir 'D:\rune-target'
cargo test  --offline --target-dir 'D:\rune-target'

# 基线（只读归档到仓外临时目录，不切分支/不改历史）
git archive 8aabe77 | tar -x -C /mnt/d/rune-base-src
cd /mnt/d/rune-base-src/deliverables/rune-prototype/app
cargo build --offline --target-dir 'D:\rune-target'   # 之后再在仓内重跑最终构建，确保最终 exe 为当前树

# headless 场景（示例；完整矩阵见 run-headless 日志/README 表格）
rune-final.exe --scene log-2000 --frames 60  --size 1280x820 --scale 1 --tree static-tree.json
SKYLIGHT_PERF_FEED=900 rune-final.exe --scene log-active --frames 120 --size 1280x820 --scale 1
rune-final.exe --scene log-2000 --frames 420 --size 1280x820 --scale 1 \
  --script <repo>\deliverables\rune-prototype\scripts\interaction-scroll-loop.json --tree scroll-tree.json
rune-final.exe --scene r2-split-v --frames 120 --size 1280x820 --scale 1 --tree split-tree.json
SKYLIGHT_P1_METRICS=1 rune-final.exe ...   # 需同时把 SKYLIGHT_P1_METRICS 加入 WSLENV（WSL 调 Windows exe）

# fake Host（隔离 home/instance；Windows Node；仅 loopback）
node b2-fake-host.mjs --home D:\rune-p2-final\home-p2-final-m25 --instance p2-final-m25 \
  --flood-session B --flood-lines 5 --flood-every-ms 200
# 原型环境：SKYLIGHT_SOURCE=host SKYLIGHT_HOME=... SKYLIGHT_INSTANCE=... SKYLIGHT_P1_METRICS=1
# 参数：--frames 180 --size 1280x820 --scale 1 --script dual-flood.json --tree host-m25-tree.json
# 取证后按 fake host pid 精确停止；未触碰桌面 Host。
```

- 证据文件：`runtime-{static,stream,scroll,split,host-normal,host-m25,host-x400}-{base,after}.log`（完整 stderr，含 P1/P2 指标与 frame cpu 统计）；`runtime-summary.txt`（表格式汇总）；`trees/static-{base,after}-tree.json`、`trees/split-{base,after}-tree.json`、`trees/compare-trees.py`、`tree-compare.txt`；`scenarios/dual-flood.json`、`scenarios/select.json`；`grep-proof.txt`；`build-summary.txt`、`rust-test-summary.txt`、`js-guard-summary.txt`。
- 运行前的临时目录（`/mnt/d/rune-p2-final`、`/mnt/d/rune-base-src`、旧 `/mnt/d/rune-p2-base`）在取证后清理；fake Host 进程按 PID 停止；本证据只保留必要的日志/树/摘要。

## 7. 边界、风险与未验证项

1. **性能口径未验证**：未在真实窗口/release/真实硬件测量 P2；全部运行时数字为 debug/headless 强制绘制，`--frames` 不等同真实帧调度；静态/分栏毫秒级差异可能落入噪声。真实窗口的 `--window-script`/人工交互/GPU 帧时间未在 P2 重跑（按任务要求不以截图作验收）。
2. **VT 大网格**：400×1000 仅用 `snapshot_for_test` 合成快照 + `vt_row` 行缓存单测验证（400 行、单行变化复用 799 次）；未在真实窗口以 400×1000 渲染，真实窗口终端仍为既有 80×24 / 100×30 尺寸切换；后台 `VtWorker` 路径未改，仍由后台生成快照，UI 无解析。
3. **副栏滚动**：为使 Rune 虚拟行工作，副栏新增 `ScrollSpec{stick_bottom:false}` 滚动容器（`clips:true` + `split-rows-{id}` 包装）；前 37 可见行与旧树完全一致，但滚轮在副栏可滚动 ≤120 行窗口，旧版副栏滚轮不滚动——这是有意行为差异，需产品确认是否可接受（若要求完全禁止副栏滚动，需要 Rune 虚拟行提供不可滚动裁剪容器的替代方案）。`split-split-wheel` 场景因此不参与树等价对比（旧树无滚动）。
4. **极端洪泛**：400 行/s 场景 headless 墙钟/帧耗时高于基线，已如实列入 §4.3/§5；缓存容量严格有界（行 512/内容 4096/VT 2048），无队列丢弃但 headless 强制重绘/真实时间节拍使该压力下吞吐不具代表性；未做 release 验证。
5. **有界性粒度**：容量为“条目数”有界（512/4096/2048），单条内容可包含长文本（例如 990 字符/行），不是字节级上限；`LruMap` 满容量淘汰为 O(n) 扫描（未用堆），极端频繁替换时会有额外 CPU，换得实现简单且内存不无界；主题切换保留内容投影（长文本内容仍占 4096 条上限内），会话切换/清空/重置调用 `clear()` 全清。
6. **未覆盖功能/未实现项**：过滤浮层仍是既有本地草稿（不参与行过滤；搜索仅高亮不筛选，既有行为），侧栏树 collapse 不在日志行管线；侧栏/顶栏/状态栏未纳入 P2 视图 memo（仍按 P1 方式构建，P2 不宣称覆盖）；OS 剪贴板/真实键盘鼠标/真实文件归档未在 P2 实测（交互脚本验证树与 `tx.copy` 路径，既有 R2 真实交互证据见 `../r2/`）；ASCII-only 绘制按要求延期；未接真实串口/SSH/设备/桌面 Host；未改归档格式/分段 gzip/raw index 与历史读取。
7. **测试/构建**：`cargo test` 155 passed/0 failed/1 ignored（1 ignored 为既有 ignored 测试）；构建 47 warnings 与基线持平；JS 37/37；未运行完整 npm/Electron 套件（超出本任务范围）。
