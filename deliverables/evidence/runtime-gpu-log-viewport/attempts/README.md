# 保留的无效轮（不计入 3 次重复）

- `ov0-r2-focus-false/`：原 cycle 2 的 ov0 轮。`facts/*.json` 显示 `ready` 后窗口失焦（`focused=false`，页面 `hasFocus=false`），
  不满足“前台可见”固定条件；保留原始数据，另以同名 `ov0-r2` 重跑（`run.json.replacedAttempt` 记录）。
- `repeat-r1-focus-false/`：原 cycle 1 的 repeat 轮。`scroll-measure-end`/`run-end` 时失焦；虽然前序阶段为前台，
  为保持所有轮前台一致，保留原始数据并另以同名 `repeat-r1` 重跑。

这些目录不在 `runs/` 下，不进入 `summary.json` 的配对；仍纳入证据 SHA256 清单。
