# 2000 行溢出：复现、根因、修复

## 复现（旧实现，HEAD 607dba0）
- `State.lines: Vec<String>`；虚拟行 key 是**下标**：`format!("log-{i}")`，行内容取 `lines[i]`。
- `append_line` 在超过 `MAX_LINES = 2000` 时 `lines.remove(0)`（丢最旧行）。
- 溢出后所有存活行下标 -1：同一行内容从 key `log-10` 变成 `log-9`；对齐的 memo / 焦点 / 选择 /
  滚动锚点会错误复用，视觉上表现为行号/内容整体跳位。

## 根因
行身份（key）与可变的数组下标绑定；把环形缓冲的“窗口位置”误当成了“行身份”。

## 修复（本批）
- `LogLine { seq, text }`；`next_seq` 单调递增，`remove(0)` 只丢最旧行，不改存活行 seq。
- 虚拟行 key 用 `log-{seq}`；行内容取 `lines[i].text`。
- 回归单测：`overflow_keeps_stable_line_keys`（`cargo test --bin rune-skylight-prototype`）。

## 回归证据
- 单测通过日志：`test-overflow.log`。
- `log-overflow` 场景：预置 2005 行后丢 5 行；元素树挂载行 key 为 `log-5..log-46`（不是
  `log-0..`），首行文本仍是 B00000005；见 `log-overflow.json` / `log-overflow.png`。
