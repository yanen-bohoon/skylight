# P2 性能改造证据：主副栏共用行渲染管线/共享行渲染（非功能对等：副栏仍限 120 行、滚轮 no-op、SSH 占位；Rune 侧，含 A1 返工）

- 分支：`rune-recon`；基线：`8aabe77`（P1 r2 最终 + P1 复核 + Host P0 合入）；P2 初版提交：`69ca8ca`；返工提交：`8abc25c`（独立复核 `REVIEW-p2.md`）之后新增提交（新 SHA 见 `worker_done`，`REVIEW-p2.md` 未修改）。
- 范围：仅 Rune 侧 `deliverables/rune-prototype/app/src/{rows.rs,display.rs,main.rs,log_model.rs,vt.rs,host_adapter.rs}`、`app/README.md`、根 `README.md`、`scripts/b2-fake-host.mjs`（可选洪泛参数，默认行为不变）与 `evidence/perf-p2/**`；未改 `host/**`、`test/**`、`mcp/**`，未改 `Cargo.toml`（无新依赖），未改归档/分段 gzip/raw index；未动任何 REVIEW 文件。
- 约束：`cargo build/test` 均 `--offline --target-dir D:\rune-target`；无推送/合并/改历史；不接真实串口/SSH/硬件/桌面 Host；不杀桌面进程；不截图；ASCII-only 绘制按要求延期。
- 证据口径：**debug/headless 离屏强制绘制**（`--frames`），不是 release/真实窗口/硬件帧耗时；基线二进制由 `git archive 8aabe77` 独立解包到仓外临时目录后以相同源码/依赖构建到同一 target，再切回当前树重新编译返工二进制（`touch src/*.rs` 确认目标不命中基线缓存，两 exe 哈希不同）；前后对均在同一时段、同一台机器、同一命令下重跑。

## 0. 结论摘要

- 口径：本 P2 只是主副栏共用行渲染管线/共享行渲染（共用 `RowCache` 与行入口），**不是主副栏功能对等**：副栏仍限最新 ≤120 行、滚轮 no-op、SSH 副栏仍为占位「SSH 终端」。
- 新增 `rows.rs` 共用行渲染管线：`RowContent`（主题无关、普通行共享 `LogLine.text: Rc<str>`）、`ContentKey`/`RowKey`/`RowLineKey`、`RowCache`（行元素 512 / 内容 4096，本轮把 `LruMap` 从 O(n) 扫描改为哈希索引 + 侵入式双向链表 O(1) LRU）、`VtRowCache`（2048 LRU）；主日志与副栏共用同一 `RowCache` 和同一行入口 `log_row_el`。
- 主日志与副栏都改为可见行 + overscan 虚拟行（`virtual_rows_key_with`，overscan 0.5/0.25）；副栏仍限制最新 ≤120 行、保留文案/样式/`split-line-{id}-{idx}` key 语义；旧逐行 `memo(format!("log-row-{seq}"), ...)`、`rendered_log_text`、`log-extra`、副栏直接循环与 `buffer.revision` 已删除。主栏行高缓存版本补入 `log_key_revision`（`(parse_on, hex_view, wrap_cols, key_revision)`），同长度重置/会话切换后离屏行改高会重算。
- **A1 返工**：保留 `split-log-{id}` 的 `.scroll()` 虚拟行视口（树中仍为 `clips:true` + `split-rows-{id}` 包装），在视口根部挂消耗型 `.on_wheel(split_wheel_noop)`（返回 `true`）、`.overscroll_behavior(OverscrollBehavior::None)`、`.scroll_drag_pointer_kinds(std::iter::empty::<rune::PointerKind>())`；无新增可见/可拖拽滚动条。滚轮在副栏上恢复 Rune 基线 no-op、不串滚；`r2-split-v` + `split-wheel.json`（两次 wheel at `(1000,400)` dy=-360）复跑：基线 8aabe77 与 P2 返工滚轮前后副栏可见行均 `split-line-s2-0..36`（37 行）、主栏均 `log-0..23`（24 行），行 rect/key/顺序不变。
- 终端网格：后台 `VtSnapshot` 增加每行 FNV-1a 签名，UI 经 `vt_row`/`VtRowCache` 只重建变化行；24×80 光标移动仅重建 1 行（misses 25 / hits 47），400×1000 大网格初始 400 行后单行变化仅重建 1 行（misses 401 / hits 799）；UI 线程不解析。
- 验证结果：`cargo test --offline --target-dir D:\rune-target` **158 passed / 0 failed / 1 ignored**（基线 143，初版 155，本轮 +3）；`cargo build` exit 0、**47 warnings**（基线 47，未增加）；JS 护栏 **37/37**；树对齐 static/split/scroll/17 个交互场景**可见行子树 diff 0**（`copy-freeze-scroll`/`follow-back` 仅既有 `baseline` 诊断字段差异，行 rect/内容相同）。
- 前后对比（debug/headless，本轮重跑）：log-2000 静态挂载行 **73→37**、布局节点 **348→240**；900 行/s stream 帧 cpu 均值 **61.2→37.1 ms**、墙钟 **7.55→4.68 s**；滚动 420 帧均值 **44.9→32.3 ms**、墙钟 **19.11→13.79 s**；双栏 25 行/s 洪泛均值 **59.2→52.1 ms**、p95 **133.9→124.3 ms**、挂载节点 **457→350**、墙钟 **10.74→9.45 s**。极端 400 行/s 在 O(1) LRU 后仍为回归（基线 62.05s vs 返工 96.98s），如实列于 §4.3/§5/§7，不宣称加速。单测/静态小样本与真实窗口性能边界见 §7。

## 1. 设计与新入口/数据流（主副栏/VT 共享）

### 1.1 共享行内容与行缓存（`app/src/rows.rs`，995 行）

- `RowScope{Main,Split}` / `ContentKey{scope,identity,hex,parse,wrap_cols}`（`rows.rs:30-47`）：内容投影只依赖行 `identity` 与投影选项，与主题、选中、搜索无关。
- `RowContent`（`rows.rs:89-99`）：`display: Rc<str>`、`color_spans: Rc<[ColorSpan]>`（ANSI 颜色码偏移，主题映射留到行元素构建）、`parsed: Option<ParsedRow>`（ESP `device_time`/`tag` 只解析一次）、`level`、`source`、`row_height`、`hex`、`scope`。`build_content`（`rows.rs:106-187`）：
  - Split 分支直接 `Rc::clone(&line.text)` 返回原文（不剥 ANSI、不解析），行高 0；
  - Main 分支普通行 `Rc::clone(&line.text)` 零拷贝；有控制字符时走 `ansi_segments` 一次生成去转义文本 + 颜色区间；ESP 解析一次；HEX 展开一次；行高 `log_row_height` 只算一次。
- `RowKey`（`rows.rs:62-75`）：`content`、`line: RowLineKey`（`Main{seq}` / `Split{id}`，无缓冲下标，行在溢出窗口平移后仍命中）、`font`、`show_time`、`show_level`、`dark`、`selected`、`highlight: Option<Rc<str>>`；所有影响行元素绘制/交互的选项都进入键。
- `LruMap`（`rows.rs:266-422`）：固定容量 O(1) LRU（`HashMap<K,usize>` + `Vec<Option<LruNode<K,V>>>` 槽位 + 空闲表 + 侵入式双向链表 head/tail）；`get_touch`/`insert`（替换踢到表头、满容量淘汰表尾并复用槽位）/`retain`/`clear` 均为 O(1) 或与条目数线性无关的链表操作，不再全表扫描 `min_by_key`。`RowCache`（`rows.rs:439-552`）沿用容量 512（行元素）/4096（内容），`get_row`/`insert_row`/`get_content`/`insert_content` 分别统计主/副栏与内容命中/未命中/淘汰；`begin_frame(dark)` 仅在深浅主题变化时清行元素（`theme_clears`，保留内容投影）；`clear()` 同时清行元素与内容（`row_clears`），会话切换/清空/重置调用。
- `VtRowCache`（`rows.rs:566-650`）：`VT_ROW_CACHE_CAPACITY=2048`；键 `{pane: Serial|Ssh, generation, row, cols, signature, dark}`；`note_generation` 只清该面板旧代次条目（`generation_purges`），`begin_frame` 主题变化清空，`clear` 重置代次；命中/未命中分面板统计。

### 1.2 主日志/副栏共用行入口（`app/src/display.rs`，9250 行）

- 共用入口 `log_row_el`（`display.rs:3173-3206`）：先 `cached_content`（`display.rs:3162`）拿 `Rc<RowContent>`；主栏计算搜索命中区间（`highlight_ranges`，命中才把词条放入 `RowKey.highlight`）；按 `RowKey` 查 `s.row_cache.borrow_mut().get_row`，命中直接 `entry.el.clone()`；未命中按 `RowScope` 调 `build_split_row_el`（`display.rs:3208`）或 `build_main_row_el`（`display.rs:3218`）并入缓存。行根 key **不再**在 builder 内写死，统一由虚拟行 key 回调写入（见下）。
- 主栏流程：`view` 每帧先 `s.begin_render_frame(dark)`（`main.rs:449`）→ `log_area` → `log_viewport` 视图外壳 memo（`display.rs:4443`，键含 `log_revision`、`visible_count`、`log_key_revision`、`log_wrap_cols`、hex/parse/timestamps/levels/pin/selected/dark/搜索词）→ `log_viewport_inner`（`display.rs:4470`）→ `col#log-rows` 的 `.virtual_rows_key_with(total_rows, 27.0, key emit_log_key(seq), build RowSpec Main)`（`display.rs:4521`）：
  - `emit_log_key`（`display.rs:3130`）用栈上 `StackKey`（128B）写 `log-{seq}`，无堆分配；
  - `virtual_row_heights` 直接读 `cached_content(...).row_height`（不再每行 `rendered_log_text` + `log_row_height` 重算）；hex 固定 27；
  - `virtual_row_heights_version((parse_on, hex_view, wrap_cols, key_revision))`（`display.rs:4559`）：新增 `key_revision`（`s.log_key_revision`）进入高度版本，同长度重置/会话切换改变行内容但 key 前缀不变时强制重算高度；
  - 保留 `virtual_rows_append_only()`、`virtual_rows_version(log_key_revision)`、`virtual_document_copy(revision, copy_texts)`（`CopySnapshot` 为 `Rc<Vec<Rc<str>>>`，切片只拷贝选中区间）、`on_visible_rows`、`on_at_bottom`、冻结/追尾/滚动逻辑。
- 副栏流程：`split_pane` 外壳 memo（`display.rs:3411`，键 `(lines_revision, line_count, is_ssh, dark)`）→ `split_pane_inner`（`display.rs:3432`）→ `split_window`（`display.rs:3402`）取最新 `min(line_count, 120)` 行；`split-rows-{id}` 的 `.virtual_rows_key_with(window_count, 18.0, key emit_split_key(id, window_start+i), build RowSpec Split)`；`emit_split_key`（`display.rs:3140`）用 128B 栈缓冲生成旧语义 `split-line-{id}-{缓冲枚举下标}`，超长 id 才回退 `format!`；`virtual_rows_version(buffer.lines_revision)`、`virtual_overscan(0.5,0.25)`；行 builder `build_split_row_el` 保持 `MONO_12`、`t.success_ink`、`max_lines(1)`、`selectable(true)`、原始 `Rc<str>` 文本；空缓冲文案 `split_empty_label`（`display.rs:3407`）：SSH → `"SSH 终端"`，否则 `"等待该会话日志…"`。
- 视口/行共享：主栏与副栏使用同一个 `State.row_cache`；`RowKey.content.scope` 隔离作用域，`RowLineKey` 隔离身份；副栏普通行内容直接共享 `LogLine.text` 的 `Rc`，没有 `to_string()` 整行复制。
- **副栏容器与滚轮 no-op（A1 返工）**：`split-log-{id}` 保留 `.scroll(ScrollSpec{stick_bottom:false})`（`virtual_rows` 布局必需）与 `split-rows-{id}` 包装；视口根部新增消耗型 `.on_wheel(split_wheel_noop)`（`split_wheel_noop` 在 `display.rs:3428` 返回 `true`，`.on_wheel` 在 `3450`）、`.overscroll_behavior(OverscrollBehavior::None)`（`3451`）、`.scroll_drag_pointer_kinds(std::iter::empty::<rune::PointerKind>())`（`3452`）。树中 `split-log-s2` 仍为 `clips:true`、新增 `split-rows-s2` 包装，但无新增滚动条/拖拽条元素（元素树与 accessibility 均无副栏 `scrollbar`），滚轮事件被副栏消耗且不链式滚动/不串主栏。口径修正：**旧 Electron 前端副栏按完整 visibleLines 自滚（`client-src/ui/terminal-view.js:951` + `log-view.js:691-710` + `panel-css.js:1003 .dsl-log{overflow:auto}`）；Rune 基线只显示最新 120 行且不滚，本 P2 保持 Rune 基线交互不变**。

### 1.3 失效与生命周期

- `s.log_key_revision`（`main.rs:233`，初值 `0`）：仅在活动日志行身份拓扑变化时推进：溢出丢弃最旧行（`log_model.rs` append/append_perf_line 的 `pop_front`）、活动 apply_log_reset、load/clear_host_log、pane-clear（`display.rs:4135/4150` 附近）；普通 append 不推进；`save_active_buffer` 写入 `lines_revision: s.log_key_revision`（`host_adapter.rs:220`）。
- `SessionBuffer.lines_revision`（`main.rs:573`）：仅在背景/副栏缓冲行集合/顺序变化时推进：`apply_buffer_log_reset`/`apply_buffer_log_append`（`host_adapter.rs:545/567`）、`reset_buffer`（`host_adapter.rs:275`）；`apply_buffer_log_state` 仅改状态不推进；旧 `SessionBuffer.revision` 已删除。
- `clear_log_row_cache`（`main.rs:455`）：load_active_buffer/clear_host_log/reset_buffer（针对分栏会话）/活动 reset/pane-clear 调用，清空主副栏行元素与内容；`begin_render_frame(dark)`（`main.rs:449`）每帧同步主题，深/浅变化清行元素保留内容并清 VT 行缓存；同主题不重复清。
- 行级增量失效：追加新行只对新可见窗口未命中行构建（`virtual_rows_append_only` + `log_key_revision` 不变时 key 稳定）；滚动只重挂新进入窗口的行；选中/搜索/主题/时间级别/折行/hex/parse 改变进入 `RowKey` 或内容键导致对应失效，未变行复用；hover 样式附着在 El 的 hover_fill/hover_motion/光标上，不进入 RowKey（脚本验证 hover 树相等）；状态/缺口横幅在视口外由 P1 脏区域处理，不触发副栏行重建（`p2_split_lines_revision_tracks_only_line_changes` 断言状态更新不推进 `lines_revision`）。高度缓存版本另受 `log_key_revision` 约束（§1.2/§4.1 测试）。
- 视图外壳 memo：保留 `memo("log", ...)`（`display.rs:4467`）、`memo("split-pane-{id}", ...)`（`display.rs:3419`）、`memo("serial-vt", ...)`（`display.rs:4284`）、`memo("ssh-vt-grid", ...)`（`display.rs:8623`），仅作为“这些输入未变则复用整棵视图外壳”的门卫；它们不构建行内容/行元素，行元素全部只经 `log_row_el`/`RowCache`，VT 行全部只经 `vt_row`/`VtRowCache`。旧逐行 memo 与旧行构建路径已删（§2）。

### 1.4 终端网格（串口 VT / SSH）

- 后台：`VtRun.text` 改为 `Arc<str>`（`VtSnapshot` 需跨 `VtWorker` 线程）；`snapshot_from_screen`/`VtSnapshot::blank` 在后台计算 `row_signatures: Vec<u64>`（FNV-1a 覆盖每个 run 的列数、样式 fg/bg/bold 与文本；光标未隐藏且位于单元格时反色参与样式，故签名随光标/颜色/反显/宽字符/文本变化）；`row_signature(row)` 读取（`vt.rs:67/110/137/149/174/230`）；`#[cfg(test)] snapshot_for_test` 复用同一后台构建路径（`vt.rs:246`）。UI 仍然只消费不可变 `VtSnapshot`，不在 UI 线程解析 VT 字节或 screen。
- UI：`vt_row(s, pane, snapshot, r, t)`（`display.rs:8172`）以（面板、代次、行号、列数、行签名、主题）查 `s.vt_row_cache`；命中返回已构建 El；未命中 `build_vt_row`（`display.rs:8192`，保持旧 run/row/text/颜色/字体结构，仅将 `Arc<str>` 转 `Rc<str>` 一次）并入缓存。串口 `serial_vt_pane`（`display.rs:4232`）与 SSH 网格（`display.rs:8623` 循环内 `vt_row(s, VtPane::Ssh, &s.ssh.screen, r, t)`）共用同一缓存但按 `pane` 隔离；窗口/代次变化由 `note_generation` 清理旧代次，主题变化清空。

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
| 副栏行缓存键误带缓冲下标（初版返工中修正） | 固定为 `RowLineKey::Split { id }`；溢出下标前移仍复用同一行内容/元素，根 key 仍输出旧下标语义 | `rows.rs:52-60` 注释与 `split_rows_use_shared_row_cache_and_zero_copy_raw_text` 断言槽位平移后仍 hit |
| 主栏行高缓存版本缺 `log_key_revision`（复核非阻塞 1） | `virtual_row_heights_version((parse_on, hex_view, wrap_cols, key_revision))`（`display.rs:4559`）；同长度重置/切换强制重算高度 | `row_heights_version_includes_log_key_revision_for_same_length_reset`：50 行 wrap10 末行离屏改长，总高 1350→1528.2；去掉 `key_revision` 时失败 |
| `LruMap` 满容量 O(n) 扫描淘汰（复核非阻塞 3/A2） | 换哈希索引 + 侵入式双向链表 O(1) LRU（`rows.rs:266-422`），容量/顺序语义不变 | `lru_map_refreshes_on_get_and_update_evicts_tail_in_constant_order` + 既有容量/淘汰测试/大负载测试全过 |
| 副栏 `.scroll()` 后滚轮由 no-op 变为滚动 0..36→36..72（复核阻塞 A1） | 保留视口；`split-log-{id}` 挂消耗型 `on_wheel` + `OverscrollBehavior::None` + 清空拖拽 pointer kinds；无可见/可拖拽滚动条 | `split_wheel_is_consumed_and_keeps_visible_rows_unchanged` + `split-wheel.json` 树复跑：副栏仍 `0..36`、主栏 `0..23`；无 handler 时单测失败（80..109→115..145） |

- 警告：基线独立构建 `47 warnings`，P2 返工最终构建 `47 warnings`（bin `rune-skylight-prototype`，exit 0）；测试构建 43 warnings；无新增 dead_code/unused；证据见 [`build-summary.txt`](build-summary.txt)、[`rust-test-summary.txt`](rust-test-summary.txt)、[`js-guard-summary.txt`](js-guard-summary.txt)。
- grep 完整命令与输出见 [`grep-proof.txt`](grep-proof.txt)。可重现口径：基线旧路径固定用 `git show 8aabe77:...`，P2 初版新入口/类型固定用 `git show 69ca8ca:...`，返工新增（`split_wheel_noop`/`on_wheel`/`overscroll_behavior`/`scroll_drag_pointer_kinds`/`virtual_row_heights_version` 元组/`LruNode`/`LruMap` O(1) 方法）用当前树 `grep -nE`（clean checkout 即最终提交树）；不使用动态提交引用或提交前 `git status`。禁区未改动用固定引用 `git diff --name-only 8aabe77..69ca8ca` 与 `git diff --cached --name-only 8abc25c`（提交内容对复核提交，覆盖返工提交后）核对 `host test mcp Cargo.toml deliverables/rune-prototype/app/Cargo.toml`，均为空。

## 3. 行为等价性（树对齐、无截图）

方法：同一场景分别跑基线与 P2 返工二进制，`--tree` 导出元素树；`evidence/perf-p2/trees/compare-trees.py` 按可见行根 `key` 匹配并深比较行子树（忽略绝对 path 前缀，保留 `key`/`rect`/颜色/文本/样式/子结构），并比较非行结构元素（允许副栏新增虚拟行包装）。完整输出见 [`tree-compare.txt`](tree-compare.txt)，树文件见 `trees/static-{base,after}-tree.json`、`trees/split-{base,after}-tree.json`、`trees/split-before-wheel-{base,after}-tree.json`、`trees/split-wheel-{base,after}-tree.json`。

- **static `--scene log-2000 --frames 60`**：可见日志行 `25/25`，可见行 key 顺序一致，**行子树 diff 0**；非行结构 `missing_or_changed=0 added=0`；挂载日志行 **73→37**（视口+overscan），布局节点 **348→240**，glyph 1991 不变，instances 2760 不变。
- **split `--scene r2-split-v --frames 120`**：可见日志行 `24/24`、可见副栏行 `37/37`，行子树 diff 均 0；挂载日志行 69→35、副栏行 80→55；结构仅两处预期差异：`split-log-s2` 新增 `clips:true`，新增 `split-rows-s2` 包装（`rect=[801.5,92.0,462.5,1598.0]`、key `split-rows-s2`）；`split-pane-s2`/`split-log-s2`/首屏行 rect 与旧完全相同（首行 `[801.5,92.0,462.5,18.0]`），无新增滚动条元素/accessibility 节点。副栏约束（最新 120、`SSH 终端`/`等待该会话日志…`、`success_ink`、`MONO_12`、`max_lines(1)`、`selectable(true)`、`split-line-s2-{idx}` key）由 `split_window_placeholder_and_key_emission_match_p1_semantics`、`split_rows_use_shared_row_cache_and_zero_copy_raw_text` 与树对齐共同验证。
- **split wheel 复现（A1 验收）**：`--scene r2-split-v --frames 60 --size 1280x820 --scale 1 --script scenarios/split-wheel.json --tree`（t=0.2/0.6 wheel at `(1000,400)` dy=-360）。基线 8aabe77 与 P2 返工各自「无滚轮树 vs 滚轮后树」：可见主栏均 `log-0..23`（24 行，子树 diff 0）、可见副栏均 `split-line-s2-0..36`（37 行，key/rect/顺序一致），`split_rows subtree_diffs=1` 且双方同为指针落在 `split-line-s2-15` 引起的 `cursor: None→text` 悬停字段（非滚动），结构 `missing_or_changed=0 added=0`；基线 wheel vs P2 wheel：主栏 24 行 diff 0、副栏 37 行 diff 0，结构仅 `clips:true` + `split-rows-s2` 预期两处。四棵树的元素树与 accessibility 均无副栏 `scrollbar`；仅主栏既有 `log-scrollbar`/`log-thumb` 保留。P2 子元素 `split-line-s2-15` 在滚轮后仅 cursor 变化，rect 不变。
- **scroll `--scene log-2000 --frames 420 --script interaction-scroll-loop.json`**：可见日志行 `25/25`、行子树 diff 0；结构 `missing_or_changed=0 added=0`（348→240）。
- **交互脚本**（本轮用返工二进制重跑；`--scene log-2000 --frames 180`，脚本来自仓库 `scripts/r2-interaction-*.json`、`interaction-hover.json`、`select.json`；`--scene log-overflow` 用于 overflow-copyall；`--scene settings` + `interaction-theme.json` 用于 theme）：`clear`、`copy-crossline`、`copy-freeze-scroll`、`copy-selectall`、`copy-toolbar`、`follow-back`、`follow-off`、`freeze-roundtrip`、`hex`、`pause`、`resume`、`search`、`hover`、`select`、`theme`、`overflow-copyall`、`scroll`（420 帧、`interaction-scroll-loop.json`）全部 exit 0，**可见日志行子树 diff 0**；`copy-freeze-scroll` 仅 `baseline` 诊断字段（滚动偏移）不同（3 处），`follow-back` 仅 `baseline` 诊断字段不同（2 处，行 rect/内容相同），其余结构字段 0 diff。覆盖：HEX、ESP 解析/时间戳/级别（默认行渲染路径）、搜索高亮、暂停/继续、复制全文/跨行/工具栏/冻结、2000 上限/溢出复制、选中、hover、主题、滚轮/追尾与回底。
- **VT 行为**：既有 VT 测试全过；新增 `p2_row_signatures_track_color_cursor_wide_chars_and_alternate_screen` 覆盖着色反显、光标移动、宽字符、alternate screen 对签名与快照 run 的影响；`vt_row_cache_rebuilds_only_changed_rows_and_reuses_large_grid` 覆盖 24×80 与 400×1000。宽字符 run 列数与文本保持旧行为（`中` 起始，列数含续格）；反向色在默认色下视觉相同（签名相同），着色反显会变化。

## 4. 增量、有界与双栏洪泛验证

### 4.1 单元/集成测试

- 基线测试：143 passed / 0 failed / 1 ignored；初版 P2：155 passed / 0 failed / 1 ignored；本轮返工：**158 passed / 0 failed / 1 ignored**（159 tests，测试名见 [`rust-test-summary.txt`](rust-test-summary.txt)）。新增 15 用例（初版 12 + 本轮 3）：
  - `rows::tests::content_projection_matches_p1_main_and_split_semantics`：普通行/副栏 `Rc::ptr_eq` 零拷贝、ANSI 去转义与颜色区间、ESP 解析、HEX、来源级别、折行高度与内容键变化；
  - `rows::tests::row_cache_reuses_entries_and_isolates_render_options`、`row_cache_is_bounded_lru_and_theme_clear_keeps_contents`：同一 `RowKey` 复用 Rc/El、选中/搜索/主题隔离、LRU 淘汰顺序、主题清行元素保留内容、`clear` 全清、`row_clears/theme_clears` 计数；
  - `rows::tests::caches_respect_configured_capacity_under_large_workloads`：行 512/内容 64 配置下 562 次插入严格保持 512/64 且 eviction 精确；VT 2048 插入 2058 保持 2048、`evictions=10`；
  - `rows::tests::lru_map_refreshes_on_get_and_update_evicts_tail_in_constant_order`（本轮）：capacity 3，`get_touch` 刷新使原最旧项成为淘汰对象；替换已有键更新值并移到最新不淘汰；满容量插入淘汰表尾、`retain` 回收槽位、容量 0 不存、`clear` 全清；
  - `display::p2_tests::split_rows_use_shared_row_cache_and_zero_copy_raw_text`：副栏裸 ANSI 原文零拷贝、与主栏作用域隔离、槽位/下标平移后同一行仍命中（命中 2/未命中 2 等断言）；
  - `display::p2_tests::split_wheel_is_consumed_and_keeps_visible_rows_unchanged`（本轮）：`split_wheel_noop` 直接返回 true；Runtime `wheel_event` 两次 -360 并跑 60 帧后 `split-line-B-80` 起始可见窗口、可见 key 列表、行 rect 均不变，且无可见 `role.contains("scrollbar")` 元素；已验证去掉 `.on_wheel` 时失败（可见行由 80..109 跳到 115..145）；
  - `display::p2_tests::main_row_cache_is_incremental_across_selection_search_and_theme`：选中/搜索命中行重建而搜索不重建内容、主题清行元素不重建内容（`theme_clears=1`、`content_misses` 不增）；
  - `display::p2_tests::row_heights_version_includes_log_key_revision_for_same_length_reset`（本轮）：50 行、wrap_cols=10、同长度/同 seq 重置，仅末尾离屏行 short→long 且推进 `log_revision`/`log_key_revision`，`log-rows` 总高由 1350 重算为 1528.2；已验证去掉 `key_revision` 时失败（保持 1350）；
  - `display::p2_tests::vt_row_cache_rebuilds_only_changed_rows_and_reuses_large_grid`：24×80 光标移动只有 1 行签名变化，SSH 行缓存 `misses 25 / hits 47`；400×1000 初始 `serial_misses=400`、重绘 `hits=400`、单行变化后 `misses 401 / hits 799`，`len <= 2048`；
  - `vt::tests::p2_row_signatures_track_color_cursor_wide_chars_and_alternate_screen`；
  - `tests::p2_log_key_revision_and_row_cache_clear_on_overflow_reset_switch_clear`、`tests::p2_split_lines_revision_tracks_only_line_changes`：溢出/reset/load/clear/会话切换的 key 版本与缓存清理；状态变化不推进副栏行版本；
  - 原有隐藏/最小化回归用例 `hidden_window_pauses_redraw_keeps_applying_and_resyncs_on_show`、`hidden_overflow_is_accounted_and_reported_after_show` 等全过（无回归）。
- 既有功能测试（143 个）全部保持通过：包括 2000 上限、溢出、暂停/复制/HEX/搜索、Host 适配、只读守卫、事件总线、VT worker 等。
- JS 护栏：`node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs` **37/37**（本轮更新证据/文档后重跑；转义/LF/BOM/所有权/架构全部通过）。

### 4.2 运行时缓存复用（P2_METRICS，`SKYLIGHT_P1_METRICS=1` 追加）

指标格式 `P2_METRICS ... log_rows=命中/未命中/总 main_rows=命中/未命中 split_rows=命中/未命中 content=命中/未命中 log_cache_len=行/内容 log_evict=行/内容 log_clears=N row_theme_clears=N vt_rows=命中/未命中/总 serial_rows=命中/未命中 ssh_rows=命中/未命中 vt_len=N vt_evict=N vt_gen_purges=N vt_theme_clears=N`。本轮返工实际运行（完整日志见 `runtime-*-after.log`；wheel 见 `runtime-split-wheel-*.log`）：

| 场景 | log_rows hit/miss/total | main | split | content hit/miss | cache len(row/content) | evict | 说明 |
|---|---:|---:|---:|---:|---:|---:|---|
| static log-2000 | 63/37/100 | 63/37 | 0/0 | 100/2000 | 37/2000 | 0/0 | 初始 37 行构建，后续重复请求命中；内容 2000 行只构建一次 |
| stream 900/s | 1136/37/1173 | 1136/37 | 0/0 | 2653/1870 | 37/1870 | 0/0 | 滚动追加只重建新行，新内容行按需投影 |
| scroll 420帧 | 3983/135/4118 | 3983/135 | 0/0 | 4118/2000 | 135/2000 | 0/0 | 滚动窗口平移只新建 135 行/内容，其余 3983 次命中 |
| split 静态 / split-wheel 60帧 | 153/90/243 | 60/35 | 93/55 | 188/1055 | 90/1055 | 0/0 | 副栏虚拟窗口挂载 55 行（≤120），主栏 35 行；wheel 事件不改 metrics |
| host-normal（dual-flood 脚本） | 1614/64/1678 | 1236/47 | 378/17 | 1694/57 | 64/57 | 0/0 | 双会话正常流 + 脚本交互；P1 `queue_drops=0/0`, `renders=11` |
| host-m25 洪泛 | 5719/159/5878 | 2524/55 | 3195/104 | 5807/149 | 159/149 | 0/0 | 双栏 25 行/s + 脚本交互；P1 `queue_drops=0/0`、`renders=34` |
| host-x400 洪泛 | 14130/4113/18243 | 7476/153 | 6654/3960 | 14771/4125 | 512/4096 | 3601/29 | 400 行/s；触达容量上限并持续淘汰（有界）；仍为性能压力边界，见 §4.3 |

### 4.3 双栏洪泛（同时另一侧滚动/输入）与 A2 处置

- 场景脚本 [`scenarios/dual-flood.json`](scenarios/dual-flood.json)：t=0.8 `layout-toggle` → 1.0 wheel 上滚 → 1.2 `pane-copy` → 1.4 wheel 下滚 → 1.6/1.7 点搜索并粘贴 `A tick` → 2.0/2.2 搜索粘贴空格/滚动 → 2.5/2.7 大幅上下滚 → 2.8 mark。host-normal 使用同一脚本与默认 fake Host 流（A 400ms tick + B 偶 tick，无 flood）；host-m25 的 fake Host 追加 `--flood-session B --flood-lines 5 --flood-every-ms 200`（25 行/s B 会话持续灌入）；180 帧、`--size 1280x820 --scale 1 --tree`。
- host-normal 结果（本轮：基线 vs 返工，完整日志 `runtime-host-normal-{base,after}.log`）：基线 wall **5.41s**、frame cpu mean **29.589** / p50 **32.567** / p95 **62.502 ms**、布局节点 **314** / glyphs 441 / instances 1292、P1 renders 11 / drains 129 / events 31 / lines 57；返工 wall **5.51s**、mean **30.185** / p50 **32.848** / p95 **61.085 ms**、布局节点 **291** / glyphs 441 / instances 1292、P1 renders 11 / drains 129 / events 31 / lines 57、`queue_drops=0/0`；P2 行 1614/64/1678（main 1236/47、split 378/17），content 1694/57，cache len 64/57，evict 0/0。与初版证据差异来自 fake Host 实时节拍/机器负载（本轮显式重跑，旧数字不再沿用）。
- host-m25 结果（基线 vs 返工，完整日志 `runtime-host-m25-{base,after}.log`）：基线 wall **10.74s**、mean **59.230** / p50 **44.500** / p95 **133.930 ms**、布局节点 **457** / glyphs 2700 / instances 3553、P1 renders 39 / drains 129 / events 71 / lines 254；返工 wall **9.45s**、mean **52.069** / p50 **39.881** / p95 **124.329 ms**、布局节点 **350** / glyphs 2694 / instances 3547、P1 renders 34 / drains 129 / events 62 / lines 214、`queue_drops=0/0`；P2 行 **5719/159/5878**（main 2524/55、split 3195/104），content **5807/149**，cache len 159/149、evict **0/0**。双方脚本全部执行、无 panic、无 P1 队列丢弃；返工渲染/事件数略低来自更短墙钟与实时 tick 相位，非丢事件（drains 相同）。
- 极端压力边界（400 行/s）：`--flood-lines 20 --flood-every-ms 50` 同脚本 180 帧（`runtime-host-x400-{base,after}.log`）：基线 wall **62.05s**、mean **345.632** / p50 **52.180** / p95 **1595.236 ms**、布局节点 619 / glyphs 2825 / instances 3700、P1 drains 74 / events 95 / lines 9758 / renders 22、`queue_drops=0/0`、pressure=High；返工 wall **96.98s**、mean **541.069** / p50 **681.905** / p95 **856.565 ms**、布局节点 **360** / glyphs 2759 / instances 3634、P1 drains 128 / events 223 / lines 18147 / renders 76、coalesced 35、max_batch 282、`queue_drops=0/0`、pressure=High；P2 行 **14130/4113/18243**（main 7476/153、split 6654/3960）、content 14771/4125、`log_cache_len` **512/4096**、evict **3601/29**、clears 4、row_theme_clears 0。
- A2 处置与根因（如实）：本轮已实现成本小的 O(1) LRU（`rows.rs:266-422`）并补测试，容量/淘汰/复用语义保持不变；重跑后仍**不宣称加速**：极端场景返工 wall 96.98s 仍高于基线 62.05s（初版 P2 101.16s，差异含运行噪声），mean 541.1 vs 基线 345.6ms（初版 564.4），p50 681.9 vs 52.2ms，p95 856.6 vs 1595.2ms（有改善）。根因不在 LRU 淘汰扫描（已 O(1)）：B 会话按 50ms 批次每批 20 行持续灌入，副栏窗口固定为最新 120 行且视口停在窗口顶部，新批次使 `window_start` 前移、可见 37 行 + overscan 几乎整窗被新行替换，`RowLineKey::Split{id}` 虽按会话身份隔离但行内容 identity 已变，故每帧仍大量 miss（split miss 3960 / 76 renders ≈52 行/渲染）；同时 headless 每帧强制离屏绘制、真实时间 fake Host 节拍使更慢的返工运行收集到更多事件/drains/renders（223 events vs 95、76 renders vs 22），进一步拉长 wall。边界：这是 400 行/s 整窗替换 + debug headless 强制重绘压力边界，不是收益场景；缓存容量严格有界（512/4096/2048，evict 3601/29，无队列丢弃、无无界增长）。后续若要优化需产品/架构取舍（例如批量合并重绘或改变副栏顶部锚定跟随策略），不能在保持当前可见语义/交互与不新增开关的前提下由行缓存层消除。
- 结论：中速双栏洪泛（m25）下返工 wall 10.74→9.45s、mean 59.2→52.1ms、p95 133.9→124.3ms，副栏重挂行 104 次 miss（旧版每帧 120 行重建），有界缓存、无队列丢弃；极端 400 行/s 下墙钟仍高于基线，原因如上述，不宣称加速（§7.4）。

## 5. 前后开销对比（debug/headless，仅作相对参考）

| 场景 | 基线 wall / cpu mean / p50 / p95 | P2 返工 wall / cpu mean / p50 / p95 | 节点 / glyph / 实例（基→后） | 行挂载（基→后） |
|---|---|---|---|---|
| static log-2000 | 0.36s / 1.069 / 0.458 / 0.820 ms | 0.29s / 0.855 / 0.358 / 0.670 ms | 348→240 / 1991→1991 / 2760→2760 | 73→37 |
| stream 900行/s（120帧） | 7.55s / 61.186 / 52.614 / 141.371 ms | 4.68s / 37.106 / 44.747 / 70.901 ms | 348→240 / 1991→1991 / 2758→2758 | — |
| scroll 420帧 | 19.11s / 44.878 / 38.565 / 94.346 ms | 13.79s / 32.297 / 27.741 / 63.156 ms | 348→240 / 1991→1991 / 2760→2760 | 窗口平移 |
| split r2-split-v | 1.28s / 0.989 / 0.595 / 0.882 ms（首帧 1089.9） | 0.93s / 0.914 / 0.562 / 0.903 ms（首帧 768.1） | 447→321 / 4325→4257 / 5105→5037 | 80→55 副栏，69→35 主栏 |
| split-wheel（60帧；脚本两次 wheel） | 1.21s / 1.411 / 0.574 / 1.115 ms | 1.02s / 2.950 / 0.611 / 38.788 ms（无滚轮 0.89s/1.249） | 447→321 / 4325→4257 / 5105→5037 | 可见行不变（0..36 / 0..23） |
| host-normal（180帧，dual-flood） | 5.41s / 29.589 / 32.567 / 62.502 ms | 5.51s / 30.185 / 32.848 / 61.085 ms | 314→291 / 441→441 / 1292→1292 | — |
| host-m25（180帧） | 10.74s / 59.230 / 44.500 / 133.930 ms | 9.45s / 52.069 / 39.881 / 124.329 ms | 457→350 / 2700→2694 / 3553→3547 | — |
| host-x400（180帧，压力边界） | 62.05s / 345.632 / 52.180 / 1595.236 ms | 96.98s / 541.069 / 681.905 / 856.565 ms（仍回归，见 §7.4） | 619→360 / 2825→2759 / 3700→3634 | — |

说明：

- 口径为 debug 二进制 headless 离屏 `--frames`（Rune 虚拟时钟、每帧强制离屏绘制），不是 release/真实窗口/真机帧耗时；`wall` 与 CPU mean/p50/p95 受机器噪声影响，毫秒级静态/分栏场景仅看趋势与结构量（节点/挂载行/首帧）。stream（900 行/s 长行）与 scroll（420 帧）是主要可量化收益：均值约 **-39%** 与 **-28%**，p95 约 **-50%** 与 **-33%**。
- 与 P1 关系：P1 解决事件总线/局部脏区域与后台 VT 解析（`P1_METRICS` 字段不变，本证据仍输出）；P2 在其上把行构建从“每帧重建/逐行 memo”换成有界行缓存 + 虚拟行，并复用副栏/VT 行。P1 队列/渲染指标未被破坏：host-normal `renders=11`、`queue_drops=0/0`；host-m25 返工 `queue_drops=0/0`、`drains=129`（与基线相同）；x400 `queue_drops=0/0`、pressure=High 可见。注意 host-m25 双方 `renders/events` 差异来自真实时间 fake Host 与更快墙钟，不作为独立 P2 因果指标。
- 基线构建警告 47 与返工最终 47 相同；`cargo test` 4 组测试全过（158 passed）；JS 护栏 37/37。

## 6. 复跑命令与证据文件

```bash
# 工作区（Windows cargo 路径示例；在 deliverables/rune-prototype/app）
cargo build --offline --target-dir 'D:\rune-target'
cargo test  --offline --target-dir 'D:\rune-target'

# 基线（只读归档到仓外临时目录，不切分支/不改历史）
git archive 8aabe77 | tar -x -C /mnt/d/rune-base-src
cd /mnt/d/rune-base-src/deliverables/rune-prototype/app
cargo build --offline --target-dir 'D:\rune-target'   # 之后切回仓内 touch src/*.rs 重编返工 exe，避免共享 target 缓存误命中

# headless 场景（示例；完整矩阵见 README §4/§5 与 runtime-summary.txt）
rune-after.exe --scene log-2000 --frames 60  --size 1280x820 --scale 1 --tree static-tree.json
SKYLIGHT_PERF_FEED=900 rune-after.exe --scene log-active --frames 120 --size 1280x820 --scale 1
rune-after.exe --scene log-2000 --frames 420 --size 1280x820 --scale 1 \
  --script <repo>\deliverables\rune-prototype\scripts\interaction-scroll-loop.json --tree scroll-tree.json
rune-after.exe --scene r2-split-v --frames 120 --size 1280x820 --scale 1 --tree split-tree.json
# A1 wheel 复现（基线与返工均跑；数据见 runtime-split-{before-,}wheel-*.log 与 trees/split-*-wheel-*-tree.json）
rune-after.exe --scene r2-split-v --frames 60 --size 1280x820 --scale 1 \
  --script <repo>\deliverables\rune-prototype\evidence\perf-p2\scenarios\split-wheel.json --tree split-wheel-tree.json
SKYLIGHT_P1_METRICS=1 rune-after.exe ...   # 需同时把 SKYLIGHT_P1_METRICS 加入 WSLENV（WSL 调 Windows exe）

# fake Host（隔离 home/instance；Windows Node；仅 loopback）
node b2-fake-host.mjs --home D:\rune-p2-rework\home-host-m25-after --instance p2rework-host-m25-after \
  --flood-session B --flood-lines 5 --flood-every-ms 200
# host-normal：不传 --flood-*（默认流）
node b2-fake-host.mjs --home D:\rune-p2-rework\home-host-normal-after --instance p2rework-host-normal-after
# host-x400：--flood-lines 20 --flood-every-ms 50
# 原型环境：SKYLIGHT_SOURCE=host SKYLIGHT_HOME=... SKYLIGHT_INSTANCE=... SKYLIGHT_P1_METRICS=1
# 参数：--frames 180 --size 1280x820 --scale 1 --script dual-flood.json --tree host-*-tree.json
# 取证后按 fake host 输出/发现的 pid 精确停止；未触碰桌面 Host。
```

- 证据文件：`runtime-{static,stream,scroll,split,host-normal,host-m25,host-x400}-{base,after}.log`、`runtime-split-before-wheel-{base,after}.log`、`runtime-split-wheel-{base,after}.log`（完整 stderr，含 P1/P2 指标与 frame cpu 统计）；`runtime-summary.txt`（表格式汇总）；`trees/compare-trees.py`、`trees/static-{base,after}-tree.json`、`trees/split-{base,after}-tree.json`、`trees/split-before-wheel-{base,after}-tree.json`、`trees/split-wheel-{base,after}-tree.json`、`tree-compare.txt`；`scenarios/dual-flood.json`、`scenarios/select.json`、`scenarios/split-wheel.json`；`grep-proof.txt`；`build-summary.txt`、`rust-test-summary.txt`、`js-guard-summary.txt`。
- 复跑临时目录（`/mnt/d/rune-p2-rework`）在取证后清理；fake Host 进程按 pid 停止；本证据只保留必要的日志/树/摘要。

## 7. 边界、风险与未验证项

1. **性能口径未验证**：未在真实窗口/release/真实硬件测量 P2；全部运行时数字为 debug/headless 强制绘制，`--frames` 不等同真实帧调度；静态/分栏毫秒级差异可能落入噪声。真实窗口的 `--window-script`/人工交互/GPU 帧时间未在 P2 重跑（按任务要求不以截图作验收）。
2. **VT 大网格**：400×1000 仅用 `snapshot_for_test` 合成快照 + `vt_row` 行缓存单测验证（400 行、单行变化复用 799 次）；未在真实窗口以 400×1000 渲染，真实窗口终端仍为既有 80×24 / 100×30 尺寸切换；后台 `VtWorker` 路径未改，仍由后台生成快照，UI 无解析。
3. **副栏滚动（A1 已修复）**：为使 Rune 虚拟行工作，副栏保留 `ScrollSpec{stick_bottom:false}` 视口（`clips:true` + `split-rows-{id}` 包装），并在 `split-log-{id}` 根部挂消耗型 `on_wheel`（返回 true）+ `OverscrollBehavior::None` + 清空拖拽 pointer kinds；无可见/可拖拽滚动条。基线 8aabe77 与 P2 返工在 `split-wheel.json` 两轮 wheel 后副栏可见行均 `0..36`、主栏 `0..23`，行位置/内容不变（仅指针悬停 cursor 字段双方同样变化）；滚轮为 no-op、不串滚。口径：旧 Electron 前端副栏按完整 visibleLines 自滚（`client-src/ui/terminal-view.js:951` + `log-view.js:691-710` + `panel-css.js:1003 .dsl-log{overflow:auto}`）；Rune 基线只显示最新 120 行且不滚，本 P2 保持 Rune 基线交互不变。仍需注意 `.scroll` 容器保留 `clips:true` + `split-rows-*` 是虚拟行布局的必要结构差异，已通过 `static/split/wheel` 树证明可见行/位置 1:1。
4. **极端洪泛与 A2 边界**：400 行/s 场景返工 wall 96.98s / mean 541.1ms 仍高于基线 62.05s / 345.6ms（已做 O(1) LRU；初版 101.16s/564.4ms；p95 856.6ms 优于基线 1595.2ms，仍然不宣称加速）。根因/边界见 §4.3：B 批次 50ms×20 行使最新 120 行顶部锚定窗口几乎整窗被新行替换（split miss 3960、main miss 153），headless 强制重绘 + 真实时间 fake Host 让更慢运行收集更多事件/drains/renders；缓存仍严格有界（512/4096/2048，evict 3601/29，queue_drops=0/0）。后续优化需产品/架构层取舍（批量合并重绘或副栏顶部锚定跟随策略），未在本轮擅自改变可见/交互语义。
5. **有界性粒度与 LRU**：容量为“条目数”有界（行元素 512 / 内容 4096 / VT 2048），单条内容可包含长文本（例如 990 字符/行），不是字节级上限；本轮已将 `LruMap` 从满容量 O(n) 扫描改为 O(1) 哈希索引 + 侵入式双向链表（`rows.rs:266-422`，`retain` 仍按现存条目遍历一次），主题切换保留内容投影（长文本内容仍占 4096 条上限内），会话切换/清空/重置调用 `clear()` 全清。
6. **未覆盖功能/未实现项**：过滤浮层仍是既有本地草稿（不参与行过滤；搜索仅高亮不筛选，既有行为），侧栏树 collapse 不在日志行管线；侧栏/顶栏/状态栏未纳入 P2 视图 memo（仍按 P1 方式构建，P2 不宣称覆盖）；OS 剪贴板/真实键盘鼠标/真实文件归档未在 P2 实测（交互脚本验证树与 `tx.copy` 路径，既有 R2 真实交互证据见 `../r2/`）；ASCII-only 绘制按要求延期；未接真实串口/SSH/设备/桌面 Host；未改归档格式/分段 gzip/raw index 与历史读取。
7. **测试/构建**：`cargo test` **158 passed / 0 failed / 1 ignored**（1 ignored 为既有 ignored 测试；初版 155 + 本轮 3）；构建 **47 warnings** 与基线持平（测试构建 43），exit 0；JS 37/37；未运行完整 npm/Electron 套件（超出本任务范围）。
