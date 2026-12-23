# P2 独立复核报告：需返工

- 复核对象：`rune-recon` 分支 `69ca8ca0d0e856c20e2a70f14a47f87eea810577`（基线 `8aabe77`）；只读审计 + 独立复跑，未改产品代码。
- 复核依据：`C:\Users\Administrator\.orca\bots\bot\specs\rune-perf-p2-review.md`、`rune-perf-p2-rune.md`；实现证据 `deliverables/rune-prototype/evidence/perf-p2/README.md` 等。
- **结论：需返工。阻塞问题 1 项（A1 副栏滚动行为偏离），非阻塞风险/建议 4 项（含 A2 极端 400 行/s 墙钟回归）。**
- 复跑摘要：`cargo test` 155 passed / 0 failed / 1 ignored；`cargo build` 47 warnings（与基线持平）；JS 护栏 37/37；独立重跑 static/split/stream/scroll/隔离 m25 及 2 个交互脚本，结构与证据一致；自建副栏滚轮脚本证实 1:1 行为偏离。

---

## A. 实现者自报偏差/边界裁决

### A1【阻塞】副栏新增滚动容器，改变滚轮交互（违反 1:1 与「布局滚动行为保持与改前一致」）

**事实核对**

1. **旧 Rune 基线确实不可滚**：`8aabe77` 的 `display.rs:3078-3124` `split_pane_inner` 仅 `col().key(split-log-{id}).w_full().grow(1.0).min_h(0.0).px(10).pt(6).gap(2)`，无 `.scroll(...)`；直接循环最新 ≤120 行 `text(line.text.to_string()).key(format!("split-line-{id}-{seq}"))`，超出部分由上层裁剪。`605c5f3:3008-3043` 同构。`split_pane` 外壳 memo 仅按版本门卫，不产生滚动视口。
2. **旧 Electron 前端并非「整体不滚」**：`client-src/ui/terminal-view.js:951` 的副栏也走 `renderLogViewport`，`client-src/ui/log-view.js:691-710` 读 `session.logScrollTop`，`client-src/lib/panel-css.js:1003 .dsl-log { overflow: auto }`。因此「旧版不滚」只对旧 Rune `split_pane` 成立；对旧前端应表述为「前端副栏按完整 visibleLines 自滚，Rune 基线只显示最新 120 行且不滚」。实现报告 README §3/§7.3 与 `app/README.md` 的「旧版不滚」需补这个口径。
3. **P2 改动**：`display.rs:3436` 给 `split-log-{id}` 加 `.scroll(ScrollSpec { stick_bottom: false })`，`:3448` 新增 `split-rows-{id}`（`.growth(GrowthSpec::default())` + `.virtual_rows_key_with`）。树中 `split-log-s2` 从 `clips: None` 变为 `clips: true`，并多一层 `split-rows-s2` 包装（rect `[801.5, 92.0, 462.5, 1598.0]`）。
4. **独立复现（自建脚本 `/mnt/d/rune-p2-review/split-wheel-test.json`，两次 `wheel` at `(1000,400), dy=-360`，`--scene r2-split-v --frames 60 --size 1280x820 --scale 1 --tree`）**：
   - 基线 `8aabe77`：主栏可见 `log-0..23`、副栏可见 `split-line-s2-0..36`，滚轮前后**完全不变**。
   - P2 `69ca8ca`：主栏仍 `log-0..23`，副栏可见行变为 `split-line-s2-36..72`（滚动 36 行）。
   - 说明：鼠标在副栏上的滚轮/触控板从「无响应」变为「滚动副栏 ≤120 行窗口」，未串到主栏，但确实是 1:1 交互偏离。

**裁决：阻塞（需返工；若 owner/嵌入式专家书面豁免该交互变化，可降级为非阻塞）。** 违反原始 P2 spec 第 2 条「行 key 语义与布局滚动行为保持与改前一致」及硬性验收「1:1 复刻 / 行为不回归」。实现者已在 `evidence/perf-p2/README.md:166` 自报「需产品确认」，复核者不能在无豁免下判通过。

**最小修复方向（保留虚拟行 + 恢复不滚）**

- Rune 文档 `crates/rune-el/src/el/virtual_rows/builders.rs:24-27` 明确 `virtual_rows` 必须处于 `.scroll(..)` 视口内（否则 layout panic），因此不能直接删 `.scroll()`。
- 在 `display.rs:3436` 的 `split-log-{id}` 上挂消耗型滚轮处理器：`.on_wheel(|_: &mut State, _: WheelEvent, _: &mut Tx| true)`（或 `.on_wheel_any(|_, _| true)`，配合 `.overscroll_behavior(OverscrollBehavior::None)` 阻止向上链式滚动），见 `rune-el/src/input/canvas_input.rs:525-545` 与 `rune-el/src/el/scroll/overscroll.rs:13-40`。这样保留 `.scroll()` 提供的虚拟行视口，但滚轮/触控板在副栏上仍为 no-op，主栏与旧版一致；重新跑上述自定义 wheel 脚本即可证明 `split-line-s2-0..36` 不变。若 Rune 产生可见滚动条需一并隐藏或请求 Rune 侧提供「不滚动的裁剪虚拟视口」。
- 备选：若 owner 确认「副栏可滚 ≤120 行窗口」属于产品允许（与旧 Electron 前端的自滚动语义更接近），则只需把 `app/README.md` 与 `evidence/perf-p2/README.md` 的旧版描述改准确并留档豁免，无需改代码。

### A2【非阻塞，性能风险需跟进】极端 400 行/s 墙钟 64.69→101.16s 回归

**证据与根因**

- 证据 `runtime-host-x400-{base,after}.log` / `runtime-summary.txt`：基线 `64.69s`、mean `360.328ms`、p50 `54.971ms`、p95 `1645.582ms`、at-rest forced p50 `1.202ms`；P2 `101.16s`、mean `564.381ms`、p50 `715.194ms`、p95 `922.079ms`、at-rest forced p50 `696.084ms`；`P2_METRICS log_rows=14173/4119/18292`（main `7485/159`、split `6688/3960`）、content `14842/4132`、`log_cache_len=512/4096`、`log_evict=3607/36`、`log_clears=4`。缓存严格有界，`queue_drops=0/0`，无功能失败/无界增长。
- 根因（代码与指标互证）：
  1. **滑窗全量失效**：子栏窗口 key 随缓冲枚举下标前移（`display.rs:3140 emit_split_key`），400 行/s 下每帧窗口整体替换，split miss `3960` 接近可视行总数；`virtual_rows_version(buffer.lines_revision)`（`display.rs:3482`）每次推进都触发 Rune 全量 rekey/重排，无法命中 `virtual_rows_append_only` 快路径。
  2. **O(n) LRU 淘汰**：`rows.rs:296-330 LruMap::insert` 满容量时用 `self.map.iter().min_by_key(...)` 线性扫描 `512` / `4096` 项；`log_evict=3607/36` 说明高频淘汰，每 miss 额外付 O(capacity) 扫描（`rows.rs:16` 及 README §7.5 已自认）。
  3. **每行缓存键构造 + El 浅克隆**：`display.rs:3173 log_row_el` 每次构造 `RowKey`（含 `Rc<str>` highlight、`RowLineKey`），命中时 `entry.el.clone()`（`El` 160B + `Vec`/`Rc` 浅拷贝，见 `rune-el/src/el.rs:404`）；旧基线副栏是 `text(line.text.to_string())` 直接建 120 行，无 LRU/rekey 簿记，在全窗口替换时反而更省元数据开销。
  4. **测量 feedback loop**：fake Host 用真实时钟推送（`scripts/b2-fake-host.mjs:293-306`），headless `--frames 180` 的虚拟时钟随帧推进；P2 帧变慢 → 墙钟真实时间变长 → 收集更多事件，故后测 `drains 128 / events 226 / lines 19218 / renders 76` vs 基线 `74 / 98 / 9944 / 23`（约 2 倍事件量），放大了 wall 差距。该部分非单帧成本，但 at-rest forced p50 `1.202→696.084ms` 说明**确有真实每帧开销增加**。
- **是否阻塞：非阻塞。** 理由：这是合成 400 行/s + debug/headless 强制离屏绘制的极端压力边界，不是 release/真实窗口收益口径；有界性、P1 队列、功能均正常；实现者已在 README §4.3/§5/§7.4 如实披露，不宣称加速；主体收益场景（stream 900/s mean -40%、scroll 420 帧 -29%、m25 mean/p95 -17%/-16%、static/split 节点 -31%）均成立。
- **最小修复方向**：(a) `LruMap` 换 O(1) 淘汰（双向链表 + HashMap，或懒删除 BinaryHeap），消掉每行 miss 的 O(n) 扫描；(b) 给副栏虚拟列表加 `virtual_rows_prefix_version` 并在滑窗时用 Rune `try_splice_rekey_with_buf`（`rune-runtime/.../measure/virtuals/window.rs:373-420`）替代全量 rekey；(c) 压测改用固定行预算的脚本化 feed 而非真实时间 fake Host，消除 wall-clock 反馈放大。

### A3 其它声明边界核对（均非阻塞）

- **条目数有界非字节级**：属实，`rows.rs:24-26` 容量 512/4096/2048，单条 `Rc<str>` 可为长行；README §7.5 已披露。
- **主题保留内容投影**：属实，`rows.rs:400-410 RowCache::begin_frame` 仅清 `entries`，保留 `contents`；`VtRowCache::begin_frame` 主题变化全清并计入 `theme_clears`（`rows.rs:497-506`）。
- **会话切换/清空全清**：属实，`main.rs:455 clear_log_row_cache` 由 `host_adapter.rs:246/268/279/622` 及 `display.rs:4141` 调用，清 `entries+contents`。
- **400×1000 仅合成快照单测**：属实，仅 `display.rs:9063 vt_row_cache_rebuilds_only_changed_rows_and_reuses_large_grid` 与 `vt.rs:1113` 覆盖，未做真实窗口大网格；README §7.2 已披露。
- **未测 release/真窗口/真硬件/真实串口 SSH/桌面 Host**：属实，全部数字为 debug/headless 强制离屏绘制，README §7.1 已披露。

---

## B. 新实现正确性审计

### B4 `rows.rs` 缓存键、失效、虚拟行、Rc/LRU、P1 衔接

**缓存键完备性**

- `ContentKey {scope, identity, hex, parse, wrap_cols}`（`rows.rs:31-37`）：`identity` 是 `LogLine::new` 分配的全局 `AtomicU64` 唯一修订号（`log_model.rs:48`），覆盖文本/来源/时间戳变化；`build_content`（`:106-187`）保证主题无关投影，主栏普通行 `Rc::clone(&line.text)` 零拷贝，ANSI/ESP/HEX/行高只算一次；副栏直接 `Rc::clone(&line.text)` 且不做 ANSI/ESP 解析，与 `8aabe77` 一致。
- `RowKey {content, line, font, show_time, show_level, dark, selected, highlight}`（`rows.rs:62-75`）：覆盖所有影响行元素的选项。`host_time` 未入键，但 `LogLine::with_host_time` 仅在插入前写入、插入后不可变且 `identity` 唯一，无陈旧风险；hover 用 El `hover_fill/hover_motion` 附着在元素上，不入键，已由 `interaction-hover.json` 树比对验证；字体显式 `RowFont` 防冲突。UI 线程单线程 `RefCell<Rc<...>>`，无跨线程共享，无 Rc 引用环（`RowEntry` 仅持有 `El`，`El` 的 handlers 闭包不捕获 `RowCache`）。

**失效路径**

- `log_key_revision`（`main.rs:233`）：主栏溢出（`log_model.rs:202/218`、`host_adapter.rs:673`）、重置/加载/清空（`display.rs:4141`、`host_adapter.rs:246/268/622`）递增并清缓存；普通 append 不递增，保证 `virtual_rows_append_only()` 前缀稳定。
- `SessionBuffer.lines_revision`（`main.rs:573`）：副栏仅行集合/顺序变化递增（`host_adapter.rs:545/567`、`reset_buffer:278`），状态/缺口更新不递增（`p2_split_lines_revision_tracks_only_line_changes` 有断言）。
- `begin_render_frame(dark)`（`main.rs:449`，`display.rs:34`）：每帧 `view` 调用，主题变才清行元素/VT 缓存。隐藏/最小化时 `poll` 不返回 changed（`main.rs:1924/2205`），不调用 `view`，隐藏开销不增加，恢复时全量对齐重绘，P1 行为保留。
- **非阻塞隐患 1：`virtual_row_heights_version` 漏版本输入**（`display.rs:4548`）：当前为 `(parse_on, hex_view, wrap_cols)`，而高度回调 `display.rs:4539-4547` 依赖 `s.lines[i]` 文本与 `s.visible_count()`，基线 `8aabe77:4399` 为 `(s.log_revision, s.log_wrap_cols, s.hex_view)`。Rune 文档 `virtual_rows/builders.rs:425-432` 要求「hash every input the height callback depends on」。若同长度会话切换/重置且 `log-{seq}` key 不变、`wrap_cols>0` 且行高变化，`same_keys` 可能跳过高度重扫。当前 `log_wrap_cols` 仅初始化 0（`main.rs:819`），未发现有赋值路径，故所有行高恒 27，**当前无实际触发**；属潜在缺陷，建议补 `log_key_revision` 入版本元组（或在启用 wrap 时修正）。
- **过度清空**：主题切换只清行元素、保留内容投影；普通 append/滚动/选中/搜索靠键隔离增量，无过度清空。

**虚拟行映射与 LRU**

- 主栏 `display.rs:4505 virtual_rows_key_with(total_rows, 27.0, |s,i| emit_log_key(seq), ...)`：key 用 `log-{seq}` 而非下标，溢出后前缀变化由 `log_key_revision` 触发全量 rekey；`virtual_document_copy`/`on_visible_rows`/`on_at_bottom`/冻结/追尾保留；`copy_snapshot` 共享冻结的 `Rc<Vec<Rc<str>>>`（`log_model.rs:236`）。
- 副栏 `display.rs:3460`：`split_window(line_count)` 返回 `(len - min(len,120), min(len,120))`，只构建最新 ≤120 行窗口；`RowLineKey::Split{id}` 不带缓冲下标，溢出平移后仍命中行缓存；`emit_split_key` 输出旧语义 `split-line-{id}-{缓冲枚举下标}`，超长 id 回退 `format!`。空态 `split_empty_label`（`:3407`）SSH→`"SSH 终端"`、其它→`"等待该会话日志…"` 保持。
- LRU 有界性：`LruMap` 容量 512/4096/2048，`retain` 仅按代次清理，`clear` 全清；无会话泄漏（后台缓冲移除时虚拟行不再引用）。淘汰 O(n) 扫描见 A2。

### B5 行为等价（树对齐复跑）

- 比对方法真实：`trees/compare-trees.py` 读取基线/P2 的 `--tree` JSON `elements`，按 `log-*` / `split-line-s2-*` 可见行（固定视口 y/x 范围）的 `key` 对齐后，忽略 path 前缀深比较整棵行子树，并比较非行结构元素。
- **独立复跑（自建基线二进制 `8aabe77` 归档解包构建 `/mnt/d/rune-p2-review/rune-base.exe`，P2 为 `rune-p2.exe`）**：
  - 基线 static/split 树与证据 `trees/static-base-tree.json`、`trees/split-base-tree.json` **逐字节相等**（`390312`/`557855` bytes），P2 树与证据 after 树一致（仅 rect/base 诊断字段在 wheel 场景不同）。
  - static `log-2000 --frames 60`：可见行 `25/25`，子树 diff 0，结构 `348→240` missing/changed 0、added 0；P2 指标 `log_rows=63/37/100 main_rows=63/37 content=100/2000 cache_len=37/2000`，与证据一致。
  - split `r2-split-v --frames 120`：可见主行 `24/24`、副栏行 `37/37` 子树 diff 0，结构 `447→321` 唯一变化为 `split-log-s2 clips None→True` + `split-rows-s2` 包装；P2 指标 `log_rows=153/90/243 main_rows=60/35 split_rows=93/55 content=188/1055`，与证据一致。
  - 交互脚本复跑 `r2-interaction-copy-freeze-scroll.json`（180 帧）：`log_rows 25/25 subtree_diffs=0`，结构与 `tree-compare.txt` 完全一致（仅 3 处 `baseline` 滚动诊断字段不同）；wall 基线 `2.02s` → P2 `1.55s`，nodes `485→275`。`r2-interaction-search.json`（180 帧）：`25/25 subtree_diffs=0`，结构 `349→241` 0 diff；wall `1.16s→0.89s`。
  - 副栏 120 行限制、SSH 占位、颜色 `t.success_ink`、字体 `MONO_12`、`max_lines(1)`、`selectable(true)`、`split-line-{id}-{idx}` key 语义：`display.rs:3208-3216/3402-3410/3436-3492` 与 `8aabe77:3078-3124` 逐项对照一致；新增 `split_window_placeholder_and_key_emission_match_p1_semantics` 单测覆盖。
- **唯一行为偏离**：A1 滚动容器导致的副栏滚轮行为，见 A1。

### B6 终端行缓存与 P1 锁外解析

- `vt.rs:67 row_signature_of` 用 FNV-1a 覆盖 `runs.len`、`run.cols`、有效 `fg/bg`（tag+rgb/index）、`bold`、`text.len()+bytes`；在 `snapshot_from_screen`（`vt.rs:230`）对每行计算一次，保存在 `VtSnapshot.row_signatures`。`vt.rs:690-696` 确认 `drop(inner)` 之后才解析和构建 `Arc<snapshot_from_screen(...)>`，签名计算在 VtWorker 锁外，P1 F2 锁外解析/短锁发布未破坏。
- `VtRowKey {pane, generation, row, cols, signature, dark}`（`rows.rs:470-478`），`vt_row(s, pane, snapshot, r, t)`（`display.rs:8163`）含 `note_generation` 代次清理、`dark` 主题失效、容量 2048；`build_vt_row` 保持旧 run/row/字体/颜色结构，仅 `Arc<str>`→`Rc<str>` 一次。P1 的 `serial_vt_pane`（`display.rs:4223`）与 `ssh_terminal`（`:8554/8614`）外壳 memo key 保留。
- 反显/光标：有效颜色在 `snapshot_from_screen` 中已按 `inverse ^ cursor_inverse` 互换（`vt.rs:174-226`），故着色反显/光标落在着色格上会改变签名；默认色下反显互换视觉相同、签名相同属正确；`p2_row_signatures_track_color_cursor_wide_chars_and_alternate_screen` 与 `vt_row_cache_rebuilds_only_changed_rows_and_reuses_large_grid` 覆盖颜色、光标、宽字符、alternate screen、24×80 光标移动（misses 25 / hits 47）与 400×1000 单行变化（misses 401 / hits 799，len ≤ 2048）。
- **非阻塞隐患 2**：`row_signature_of` 不含 `alternate_screen` 布尔字段，但 alternate 切换若改变文本/run 会改变签名；测试已覆盖 `ALT` 场景，未见漏失效。

### B7 删除清单与无残留（硬性验收）

- 独立 grep `cd .../app && grep -R -n "log-row-\|rendered_log_text\|log-extra-\|SessionBuffer.revision\|buffer\.revision\|fn vt_row(snapshot" src` → **exit 1，无输出**；`virtual_rows(`、`text(line.text.to_string())`、`split-line-{id}-{seq}` 亦无残留。
- `SessionBuffer.revision` 已删，`lines_revision` 取代（`main.rs:573`）；`Cargo.toml` 无新依赖；无切换开关/兼容层/新旧并存。
- 顶层外壳 memo 保留 4 处（`display.rs:3419 split-pane-{id}`、`:4275 serial-vt`、`:4458 log`、`:8614 ssh-vt-grid`）：**确有必要**，它们是 P1 局部刷新/按数据版本跳过整棵视图重建的门卫，不承担行构建；行元素只经 `log_row_el`/`vt_row`。`memo("log")` 版本含 `log_key_revision` 等 11 项 + 搜索词，无漏失效。
- 构建 warnings 47（基线独立归档构建亦 47），无新增 dead_code/unused；证据 `build-summary.txt` 与实际一致。
- **非阻塞证据瑕疵 3**：`grep-proof.txt` §2 使用 `git show HEAD:...` 在提交前抓取，§7 为提交前 `git status`；在 `69ca8ca` 上直接重跑 §2/§7 将输出 P2 而非基线，建议改为固定 `8aabe77` 与 `69ca8ca` 以便复核可重现。

### B8 保留项与文档诚实性

- `git diff --name-only 8aabe77..69ca8ca -- host test mcp Cargo.toml deliverables/rune-prototype/app/Cargo.toml deliverables/rune-prototype/app/src/history.rs` 为空；分段 gzip / raw 索引读取路径（history.rs 等）未改；ASCII-only 绘制未引入。
- `app/README.md`、`evidence/perf-p2/README.md` 模块行数（main 3997 / display 9070 / log_model 451 / rows 872 / event_hub 1062 / vt 1154 / host_adapter 965 / host_source 3915）、测试数 155、47 warnings、覆盖边界与未验证项与实测一致；唯一需修订为 A1 的「旧版不滚」口径。

### B9 测试迁移

- 旧测试未删/未放宽：diff 中仅 `as_str()` → `as_ref()`（`Rc<str>` 类型适配）及 `SessionBuffer.revision` → `lines_revision` 断言字段更名；P1 隐藏暂停、EventHub、VT epoch、Raw token 等测试全过。
- 新增 12 个 P2 用例（rows 5 + display p2 4 + vt 1 + main 2）在 `rust-test-summary.txt` 列出且全部通过，覆盖内容投影等价、LRU/容量/主题、副栏零拷贝/槽位平移、主行增量、VT 签名与 24×80/400×1000 复用、溢出/重置/切换/清空失效与 `lines_revision` 语义；`host_adapter` 标脏/分栏/日志更新由既有 P1/P0 测试与新增用例共同覆盖。

---

## C. 独立复跑验证

| 项目 | 命令 | 结果 |
|---|---|---|
| Rust 单测 | `cd deliverables/rune-prototype/app && cargo test --offline --target-dir 'D:\rune-target'` | exit 0，**155 passed / 0 failed / 1 ignored** |
| Rust 构建 | 同上 `cargo build` | exit 0，**47 warnings**（基线独立构建亦 47），无新增 dead_code/unused |
| JS 护栏 | `node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs` | exit 0，**37 pass / 0 fail** |
| static | `rune-p2.exe --scene log-2000 --frames 60 --size 1280x820 --scale 1 --tree` | wall 0.29s，nodes 240 / glyphs 1991，mean 0.850ms；`log_rows=63/37/100`；基线树 348→240，可见行 25/25 diff 0 |
| split | `rune-p2.exe --scene r2-split-v --frames 120 --size 1280x820 --scale 1 --tree` | wall 0.95s，nodes 321 / glyphs 4257；`log_rows=153/90/243`；可见主 24/24、副 37/37 diff 0 |
| stream | `SKYLIGHT_PERF_FEED=900 rune-p2.exe --scene log-active --frames 120 ...` | wall 4.53s，mean 36.188ms；`log_rows=1136/37/1173`（证据 4.61s / 36.799ms，一致） |
| scroll | `rune-p2.exe --scene log-2000 --frames 420 --script scripts/interaction-scroll-loop.json --tree` | wall 13.55s，mean 31.729ms；`log_rows=3983/135/4118`（证据 13.62s / 31.895ms，一致） |
| 隔离 m25 | 独立 fake Host PID 8712（`--home D:\rune-p2-review\home-m25 --instance p2review-m25 --flood-session B --flood-lines 5 --flood-every-ms 200`，仅 loopback），`dual-flood.json` 180 帧 | wall 12.17s，mean 67.221ms，nodes 359；`P1 drains=129 events=84 lines=387 renders=47 queue_drops=0/0`、`projects.list=1`；`P2 log_rows=8894/333/9227 main=4053/83 split=4841/250 content=9076/310 cache=333/310 evict=0/0 clears=4`。与证据 m25（8.96s / events 59 / renders 28 / nodes 344）的差异来自真实时间 fake Host 节拍与机器负载，路径、有界性、无丢弃、无 `projects.list` 回环均一致；测试后精确 `taskkill /PID 8712 /F` 退出 0，未触碰桌面 Host。 |
| 交互树 | `r2-interaction-copy-freeze-scroll.json`、`r2-interaction-search.json` 基线 vs P2 | 可见行 `25/25 subtree_diffs=0`；结构与 `tree-compare.txt` 一致 |
| 自建滚轮 | `split-wheel-test.json` 基线 vs P2 | 基线副栏 `0..36` 不变；P2 副栏 `36..72`，主栏均 `0..23` → **A1 偏离证据** |

证据抽查：`runtime-summary.txt`、`runtime-*.log`、`rust-test-summary.txt`、`js-guard-summary.txt`、`build-summary.txt`、`tree-compare.txt` 与复跑数字一致（wall/mean 毫秒级差异属噪声或真实时间节拍）。证据中的 `split-split-wheel` 场景文件在仓库中不存在，复核以自建等价脚本替代。

---

## D. 结论与问题清单

**结论：需返工。阻塞问题数：1。**

### 阻塞

1. **A1 副栏滚动容器改变 1:1 滚轮行为** — `display.rs:3436,3448`；触发：鼠标/触控板在副栏上滚动（`--scene r2-split-v` + `wheel at (1000,400)`）；后果：副栏从「不滚」变为「滚动 ≤120 行窗口」（可见行 `0..36 → 36..72`），主栏不变；违反 P2 spec 第 2 条「布局滚动行为保持与改前一致」与 1:1 复刻要求；最小修法：保留 `.scroll()` 虚拟行视口，在 `split-log-{id}` 上挂 `.on_wheel(|_: &mut State, _: WheelEvent, _: &mut Tx| true)` + `.overscroll_behavior(OverscrollBehavior::None)` 消耗滚轮，或由 owner/专家书面豁免该交互变化并修正「旧版不滚」口径（旧 Electron 前端副栏实际可滚完整缓冲）。

### 非阻塞风险 / 建议

2. **A2 极端 400 行/s 墙钟回归**：`rows.rs:296-330` O(n) LRU 淘汰、`display.rs:3140,3482` 滑窗全量 rekey + 3960 次 split miss、真实时间 fake Host 反馈放大；建议 O(1) LRU + `virtual_rows_prefix_version`/splice rekey + 固定行预算压测。
3. **`virtual_row_heights_version` 漏 `log_key_revision`**：`display.rs:4548` 对比基线 `8aabe77:4399`；当前 `log_wrap_cols` 恒 0 无实际触发，启用 wrap 后可能高度陈旧；建议补版本输入。
4. **证据可重现性**：`grep-proof.txt` §2/§7 使用 `HEAD` / 提交前状态，建议固定 `8aabe77` 与 `69ca8ca`；README 补充旧 Electron 前端副栏滚动口径。

其余已验证通过：统一行管线与缓存键/失效/有界性、VT 行签名与锁外解析、旧路径彻底删除、P0/P1 行为保持、155/155 单测、47 warnings、37/37 守卫及全部模拟运行指标。
