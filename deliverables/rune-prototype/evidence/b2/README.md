# B2 证据：会话模型与分栏

本目录是 B2（会话模型与分栏）在真实 Rune 二进制 + 隔离假 Host 上的取证。
全部动作只发往隔离假 Host（`SKYLIGHT_SOURCE=host`、`SKYLIGHT_HOME=D:\rune-b2\home`、
`SKYLIGHT_INSTANCE=b2fake`，假 Host 只监听 127.0.0.1 并受实例标记/发现文件约束），
没有接真实设备、没有触碰稳定版 Host/DSH/Orca，也没有发串口/SSH 写动作。

> 按仓库瘦身口径：`deliverables/rune-prototype/evidence/` 不随合入进 main，分支原件保留至归档验收；
> 本目录是分支证据，后续合入清单见 `deliverables/U-Rune替代前端-实施报告.md`。

## 环境与命令

- 二进制：`D:\rune-target\debug\rune-skylight-prototype.exe`（B2 工作树构建）
- 假 Host：`scripts/b2-fake-host.mjs --home D:\rune-b2\home --instance b2fake`
  （3 个会话：A=COM7 串口/开放/active，B=COM11 串口/开放，S=SSH 远端 shell/error；
  各串口会话有独立日志快照与 tick 追加）
- 窗口驱动：`scripts/b2-window-e2e.ps1`（真实窗口 + Rune `--window-script`；脚本事件用 `wait_s`
  等待动态 key，避免首帧/会话加载时序竞态）
- 验证命令与结果：
  - `cargo test --target-dir D:\rune-target` → **47 passed; 0 failed**（`cargo-test.txt`）
  - `cargo build --target-dir D:\rune-target` → **Finished**（`cargo-build.txt`，仅既有 7 条 warning）
  - `node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs` → **37/37 pass**（`guards.txt`）
- 窗口脚本（`scripts/`）：
  - `b2-evidence-actions.json`：切到 B → 开分栏 → 点分栏 A 激活 → 改名 A（输入 + 保存）→ 重试 S → 关闭 B
  - `b2-evidence-close.json`：重启 Rune 后开分栏 → 关闭 B（验证关闭后分栏回退到 S）
- 实跑命令（两轮；时间单位为启动后毫秒）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\b2-window-e2e.ps1 `
  -Exe D:\rune-target\debug\rune-skylight-prototype.exe -HostHome D:\rune-b2\home -Instance b2fake `
  -ScriptPath D:\rune-b2\b2-evidence-actions.json -OutDir D:\rune-b2\e2e\run1 `
  -ShotMs '2600,5400,7600,9600'
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\b2-window-e2e.ps1 `
  -Exe D:\rune-target\debug\rune-skylight-prototype.exe -HostHome D:\rune-b2\home -Instance b2fake `
  -ScriptPath D:\rune-b2\b2-evidence-close.json -OutDir D:\rune-b2\e2e\run2 `
  -ShotMs '2400,5000,6600'
```

（脚本实际在 `D:\rune-b2` 生成，此处只记录命令形状；关键产物已复制到本目录。）

## 截图逐项说明（`screenshots/`）

| 文件 | 对应状态 | 证明点 |
|---|---|---|
| `01-initial-three-sessions.png` | 首次启动：三会话、按项目分组（demo=板卡 A/B，hardware=远端 shell）、标签 A/B/S、A 活跃 | 多会话列表/项目分组/标签栏；串口 A/B 标「已订阅」，SSH 显示「重试」；无设备摘要栏 |
| `02-switch-to-b-full-pane.png` | 点击标签 B 后 | `sessions.activate B`；B 成为活跃会话，整页显示 B 自己的日志（`B boot`/`B tick`），与 A 缓冲隔离 |
| `03-split-a-active-b-buffer-rename-edit.png` | 开分栏 + 点击分栏 A 激活 + 打开改名卡并粘贴 | 分栏左右各自显示 A/B 独立日志；点击分栏 A 使 A 成为活跃；改名卡输入框显示「板卡 A-主控」草稿 |
| `04-rename-saved-split-a-b.png` | 保存改名 + 重试 S 后 | `sessions.rename A → 板卡 A-主控` 回显到侧栏/标签；S 从 error 变 open（重试按钮消失）；分栏 A+B 保持 |
| `05-restore-after-restart.png` | 关闭 Rune 后重新启动（假 Host 仍在） | 会话模型从 Host 恢复：改名保留、S 保持 open、三标签自动重新订阅；A 日志由新订阅快照恢复（tick 继续、上方行数计数） |
| `06-split-before-close-b.png` | 重启后开分栏（A 活跃 + B 分栏） | 新进程多订阅/分栏重新建立，B 日志同样是恢复后的快照+追加 |
| `07-close-b-fallback-split-ssh.png` | 关闭 B 后 | `sessions.close B`；B 标签/缓冲移除，分栏自动回退到 SSH 会话（显示「SSH 终端（B4 接入）」占位），侧栏 demo 只剩 A |

## 动作日志（`actions.log`）

隔离假 Host 收到的全部 RPC 仅：

- `host.status` ×9、`sessions.list` ×14（启动/刷新）
- `sessions.activate {"sessionId":"B"}`、`sessions.activate {"sessionId":"A"}`
- `sessions.rename {"sessionId":"A","name":"板卡 A-主控"}`
- `sessions.retry {"sessionId":"S"}`
- `sessions.close {"sessionId":"B"}`

没有任何 `serial.*` / `ssh.*` / `host.shutdown` / `host.restart` 动作；与 `host_source.rs` 白名单守卫
（仅 `host.status` 与 `sessions.*` 7 个动作、写动作词禁入生产源码）一致。

## 已覆盖 / 未覆盖（B2 验收边界）

已覆盖（本目录 + Rust 单测）：

- 多会话模型、项目分组、标签栏、活动会话切换；
- 每会话独立日志缓冲/订阅/快照恢复，跨会话切换回放保存的缓冲；
- 分栏（仅两个 pane；分栏点击可激活；活跃与分栏自动归一；关闭分栏目标后回退）；
- 会话控制命令 `activate/rename/retry/close`（真实假 Host 收到并回显；UI 改名编辑+保存端到端）；
- 应用重启后从 Host 恢复会话/订阅/缓冲；
- 过期 generation/未知会话日志丢弃、取消订阅、ActionError 不打断连接（Rust 单测）；
- 动作白名单与写动作禁入（Rust 守卫测试）。

未覆盖 / 留待后续批次：

- 与正式 Host 生命周期 + 真实多会话数据的联合 E2E：B1 已覆盖正式入口/生命周期与单会话只读，
  B2 UI 证据用隔离假 Host 驱动（不接硬件、不碰真实 Host），B7/B8 再在正式入口做整体回归；
- Host 断连重连期间多会话订阅重建：Rust `plan_subscriptions/reconcile_subscriptions` 单测覆盖，
  B1 覆盖生命周期重连；尚未做「真窗口+假 Host 被杀重启」的实拍，列为 B8 回归项；
- SSH 终端内容/输入（B4）、发送/输入仲裁（B5）、烧录/Agent Debug（B6）不在本批范围，当前仅占位。
