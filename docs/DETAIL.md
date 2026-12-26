# Skylight（明窗）

**Every device operation, in plain sight. / 设备操作，全程可见。**

Skylight（明窗） is a standalone device workbench for local serial ports and SSH remote-login sessions, with a built-in MCP server. Its desktop shell (Rune) presents the panel in a sidebar with a compact header utility button; the panel unifies local serial ports and SSH remote-login sessions in one session list. The sidebar entry opens the panel; there is no left-sidebar "more" entry.

## UI

The right-sidebar panel is a multi-session workbench: a collapsible left rail lists serial and SSH sessions in one mixed accordion; each card carries an Agent/Human/External origin badge and collapses after a successful connection. **History** beside **+** opens reusable past sessions, and the settings panel controls session scope (all sessions or the current project). The right side has terminal tabs, single / side-by-side / stacked pane layouts, a terminal-internal one-row composer for serial, an inline CLI mode for all sessions, and a per-pane fixed action bar. SSH sessions are ordinary cards in the same session list, not a separate SSH list. All colors use theme aliases, so light and dark modes follow the shell theme; no external images or fonts are loaded.

## Current status

This release (v0.4.0) provides port discovery, multiple concurrent serial sessions, serial transmit (text/HEX), bounded raw logging, ESP-IDF parsing, filters/search/copy, settings persistence, read-only AI log access, AI session connection parity, no-approval serial flashing, persistent offline-tolerant serial sessions, and shared SSH remote-login sessions:

- a standalone desktop workbench (Rune shell) plus a Host process and a client bundle;
- an empty state with connection guidance when no serial ports are available;
- a refreshable list of COM ports with VID, PID, serial number, PNP device ID, stable identity, and native-USB/UART-bridge/unknown classification;
- multiple concurrent serial sessions, each with independent logs, tabs, streams, and per-pane controls;
- 5–8 data bits, none/even/odd parity, 1–2 stop bits, none/RTS-CTS flow control, and configurable DTR/RTS; default DTR/RTS stay low so ESP32 boards are not reset;
- shell-only session editing (`sessions.rename` plus `serial.configure`): baudRate-only changes on an open serial session apply in place via `port.update`, framing changes (data bits/parity/stop bits/flow) commit the validated fields and perform a controlled close + reopen through the reconnect machinery (same session id, ring buffer and log meta; state shows `reconnecting → connected`), offline sessions store values for the next open, and SSH sessions only rename; not part of the public 30 actions or MCP tools;
- a one-row terminal-internal send composer with text/HEX, CRLF/LF/CR/none, UTF-8/ASCII, and a CLI mode with an inline `❯` prompt;
- Host-side serial transmit (`session/write`) with human/agent source labels and TX lines in the same shared buffer;
- SSH remote login in the same session list/tabs/panes, backed by one persistent terminal session and a shared transcript;
- AI/human-equal `ssh_terminal` Agent tool (`open|list|snapshot|write|read|wait|interrupt|close`) and the `ssh.open` action for the human form;
- SSH input markers labelled human/agent, remote output labelled device, and the same per-pane search/filter/pause/clear/save/AI controls;
- automatic reconnect for native USB ports by stable identity, retrying from 500 ms up to a 2-second interval;
- a bounded log stream with host timestamps, preserved ANSI colors, CR/LF handling, and streaming UTF-8 decoding;
- bounded line assembly: a pending line is capped at 64 KiB and emitted as a `truncated` fragment, so binary or newline-less streams cannot grow an unbounded buffer or rescan the whole buffer per read; received lines are then coalesced into 33 ms frames before they reach subscribers, so a flood cannot turn into one frame per read;
- ESP-IDF `I/W/E/D/V (time) TAG: message` parsing, raw/parsed views, level/TAG/include/exclude filters, case-insensitive search highlighting, row selection, and copy;
- pause/resume with a hidden backlog, clear-without-disconnect, UTF-8 save, auto-scroll, byte/line rates, and dropped-line counts;
- persisted settings for default baud, Host buffer limits, auto-reconnect, raw mode, auto-scroll, and last port/baud; and
- a read-only Agent tool (`serial_log`) for bounded `ports`, `tail`, `search`, and `wait` access to the same buffer;
- an AI/human-equal `serial_flash` Agent tool for `probe`/`plan`/`flash`/`erase` (no approval prompt), with esptool output written back to the same live session and a `suspendForFlash()` → `resumeAfterFlash()` handoff so the human panel never loses observation;
- an MCP v3 surface (`MCP_SERVER_VERSION` 0.3.0) of 12 tools — `serial_status`, `serial_list`, `serial_open`, `serial_write`, `serial_read`, `serial_close`, `ssh_open`, `ssh_exec`, `ssh_close`, `serial_flash`, `serial_wait`, `serial_raw_read` — with a required explicit `project` on every tool, project-scoped tokens exchanged by the stdio proxy, and no implicit `--project`/env/cwd fallback;
- `serial_read` returning a normalized `events` array alongside `text` (same lines as the response, absolute line `cursor`, UTC `timestamp`/`hostTime`/`clock:"host"`, `kind` covering `rx`/`tx`/`flash`/`online`/`offline`/`ambiguous`/`suspended`/`event`, `port`, `source`), with whole-line `maxBytes` budgeting, optional `maxLines`, and optional `include` (`"text"`/`"events"`/`"both"`, default `"both"` keeps the old response byte-for-byte; `"text"` drops `events`, `"events"` drops the top-level `text` while `events[].text` still carries each line); and
- `serial_wait` (action `serial.wait`) waiting for presence events (`online`/`offline`/`ambiguous`/`suspended`) on an existing session selected by explicit `devSessionId`, with an independent presence event cursor (`afterCursor`), `timeoutMs` 1..60000, and distinct `event`/`timeout`/`session-closed` outcomes without ever creating a session, plus `event:"line"` keyword waiting (`match.contains` 1..128, line cursor `afterCursor`, `timeoutMs`) that survives disconnect/reconnect, reports dropped-line gaps, and never creates a session or writes the device;
- cross-cycle evidence (stage 3): a persistent, bounded, append-only per-device `DeviceTimeline` keyed by `{projectKey, strong stableId}` (never COM) with a global monotonic `seq`, event kinds `online`/`offline`/`migrated`/`boot`/`sleep-enter`/`wake-boot`/`flash`/`reset`/`ambiguous`/`gap`/`session-closed`, validity `observed`/`unverified`/`ambiguous`/`expired`, stored in the `device-timeline.json` document slot and readable across Host restarts; retention is explicit (30 days, 500 events/device, 64 devices) with `expired`/`truncated`/`earliestSeq`/`expiredThroughSeq`; `BootCycle` `cycles.wakeups` counts only device-side-evidenced deep-sleep wakes (`sleep-enter` RX log → physical `offline` → same-device reconnect, same port or migrated port, with `wake-boot` `rst:0x5 (DEEPSLEEP_RESET)` / `wakeup from deep sleep`), `physicalSleep` is derived from that evidence (first connect, ordinary unplug/port change, USB re-enumeration, flash suspend/reset never count as wakes), `complete` requires a confirmed real wake plus complete online/offline/boot logs and no covering `gap`/`ambiguous`; single-sided or absent evidence stays incomplete in `unverified` (`deep-sleep`: `missing-wake-boot-evidence`/`missing-sleep-enter-evidence`/`no-deep-sleep-evidence`), and catalog-scan-failure gaps cover overlapping cycles by interval (`startSeq`/close seq) even when closed after offline; `serial_status` with `deviceId`/`stableId`/`stableIds` (+ `from`/`to`/`sinceSeq`) returns the read-only cross-cycle report (single device or up to 8 devices; zero transport/catalog/process requests; default response unchanged), and its `evidenceRefs` (unified single-shape `log`/`raw` refs with `kind`/`archiveId`/`channelId`/`sessionId`/`source`/`lineCursor`+`offsetBytes` or logical `byteOffset`/`length`/`sha256`/`at`, no host paths) can be read back using `serial_read.offsetBytes` (archive page) and `serial_raw_read.byteOffset`; and
- `serial_raw_read` (action `serial.raw.read`) paging the raw RX byte file (`raw.bin`) by **file offset** (`byteOffset` ≥ 0, `maxBytes` 1..1048576) with an opaque `raw://<sessionId>/raw.bin` fileRef, `nextOffset`/`eof`, loss counters (`streamBytes`/`persistedBytes`/`lostBytes`/`lostChunks`/`gaps`), active and closed sessions resolved only through the project scope, and no client-supplied paths; the default `mode:"base64"` response and every error never contain host absolute paths, while an explicit `mode:"file"` returns host-local absolute `paths` (`rawBin`/`rawIndex`/`rawMeta`) for a local agent to read the files directly with zero MCP payload bytes; and
- a **Copy AI summary** action in the panel.

Port discovery is **read-only**. Skylight enumerates ports and does not write during discovery. For each connected session it opens only the selected port, reads its byte stream, and writes only when the human explicitly submits a composer/CLI payload or a flash operation runs. Manual **Disconnect** stops automatic reconnect and releases the port. Binary recording and panic address decoding are **not enabled** in this version.

## Intermittent devices

There is one persistent serial session kind: a device disappearing from USB is a recoverable offline state, not an error. Agents never choose a presence policy. `stableId` is optional but recommended to bind the session to device identity instead of a COM path so returning devices are reclaimed and reused within their project scope; unknown or conflicting identity is never auto-taken over or flashed.

- Transport loss moves the session to `waiting-device`, preserving its id, bounded logs, subscribers, filters, selected lines, and active UI view.
- Discovery uses `stableId` with unref'd backoff delays (`250ms → 500ms → 1s → 2s → 5s → 10s`), updates `session.path` when the device reappears on a different COM, and writes human-visible workflow lines for offline/recovery.
- `absenceTimeoutMs: 0` waits indefinitely; a positive value ends the wait with `device/timeout` while keeping the transcript.
- Multiple stable-id matches enter `ambiguous` and are never auto-picked.
- Offline open returns a pending `waiting-device` session with `waitForDeviceMs=0`, or waits for the device with a positive value.
- The UI disables send/flash while offline with a reason and re-enables on recovery; `serial_log` keeps reading the retained buffer, `serial_session wait-online` waits for the next wake-up, `serial_wait` waits for presence transitions on an existing session without creating one, and `serial_flash` returns `device/offline` immediately unless `waitForDeviceMs` is supplied.
- During flashing, a disappearing device maps to `flash/device-lost`; the session remains in `waiting-device` instead of hanging.

## Usage

Start the standalone workbench (`npm start`), then click the Skylight header button beside the sidebar controls (or open the **Skylight** panel in the sidebar). Use **Refresh ports** after connecting or removing a device. Click **+** in the rail to open the new-session card, then choose **COM port** (from detected ports only) or **SSH remote login**. Select a port, choose the baud rate for a UART bridge, and click **Connect**. For human SSH login, provide an identity file or an optional password; the password is held in memory for that live session only and is never persisted. Use the filter bar, raw/parsed toggle, search, copy/save, pause, clear, and settings controls as needed. **History** beside **+** opens past sessions. Keyboard shortcuts include `Ctrl/Cmd+K` (search), `Ctrl/Cmd+Shift+P` (pause/resume), `Ctrl/Cmd+Shift+L` (clear), `Ctrl/Cmd+S` (save), and `Ctrl/Cmd+Enter` (connect/disconnect).

The **Copy AI summary** button produces a bounded, human-readable excerpt for pasting into an AI conversation. The Agent `serial_log` tool exposes the same read-only semantics directly to the model.

## Serial access and privacy

Port discovery reads local device metadata through the operating system's serial-port enumeration. When you connect, Skylight opens only the port you selected on the local machine and reads its byte stream to display logs. DTR and RTS are held low during open to avoid resetting the board. Serial data stays on the local machine unless you explicitly save or share it; Skylight does not upload serial data to a network service. Settings use local browser storage, not a network service. Skylight runs with the same local user permissions as the current user.

## AI boundary

The `serial_log` tool is read-only: it never opens, closes, reconnects, or writes a serial port. It returns bounded excerpts with session/port/time-range/truncated/dropped metadata; the full log stays in the workbench buffer. Writing is a separate `serial_session` action: it reuses an existing session (never opens a port), records `source: 'agent'`, and is visible to the human in the shared buffer. Hardware connection and flashing remain shared human/AI actions through `serial_session open` and `serial_flash`.

`serial_flash` can prepare a probe/plan, and `flash`/`erase` run directly with the same rights as a human; there is no approval prompt. The Host temporarily suspends the same logical session, streams esptool output into the same log buffer with a `flash` source marker, and resumes the session in a `finally` path. The human panel stays open and observes the same session throughout; AI and human read the same buffer. AI never opens a separate COM port. Firmware must be one raw `.bin` image with an explicit `offset` (no `.elf`/`.hex`, no merging or offset inference). `verify` defaults to true; `verify:false` omits `--verify` (esptool default behavior; no invalid `--no-verify` flag) and reports `verification:"skipped"` (an esptool without `--verify` support fails `flash/invalid-plan`). There is no separate Host reset option: esptool's default reset runs after `flash`/`erase`, then the Host reopens the shared session. The MCP `serial_flash` tool uses the same parameters from `host/flash-parameters.js`, requires `project`, and returns `{ok:true, ...flashResult}`.

`serial_read` keeps its existing fields and adds `events`: one event per returned line (`events.length === lineCount`), using the same line cursor space as `nextCursor`; it also adds a `raw` summary (`available`/`fileRef`/`streamBytes`/`persistedBytes`/`lostBytes`/`lostChunks`/`gaps`, or `available:false` + `reason`) that must agree with `serial_raw_read`. Optional `include` (`"text"`/`"events"`/`"both"`, default `"both"`) trims only at the response edge: `"text"` omits `events`, `"events"` omits the top-level `text` (each `events[].text` stays), and `"both"` is the unchanged old response; invalid values fail with `tool/invalid-arguments` at the MCP tool and `session/validation-failed` at the action. `serial_raw_read` defaults to `mode:"base64"`; an explicit `mode:"file"` returns no base64 bytes but host-local absolute `paths` (`rawBin`/`rawIndex`/`rawMeta`) plus the same counters, for a local agent to read the files directly. Host paths appear only with an explicit `mode:"file"`; the default/base64 response and every error message never contain them. `serial_wait` uses a separate presence-event cursor (`event.cursor`, starting at 1 per session, independent of log lines), and its `afterCursor` must come from a previous `serial_wait` result rather than `serial_read.nextCursor`. Presence events are recorded on state transitions only (`connected`→online, offline states→offline, `ambiguous`→ambiguous, flashing/resuming→suspended) and never append text lines. Every MCP tool requires an explicit `project` key; the proxy exchanges it for a project-scoped token via `/client/register`, and the Host rejects missing or mismatched `mcp` project hints with `session/scope-required`. `uncategorized` remains only as the non-MCP (shell/CLI) compatibility default.

Stage 3 adds read-only cross-cycle evidence without adding any write/reset/flash side effect to the new interfaces. Serial presence transitions, migration, log lines/boot evidence, dropped-line/persist gaps, catalog-failure gaps, and stage-2 flash/reset/boot outcomes are appended to the per-device `DeviceTimeline`; persisted `FlashRecord`s remain correlated by `flashId` (same firmware SHA repeated flashes stay separate; different SHAs stay distinct; `outcome:"unknown"` is `unverified` and never counted as success). `serial_status` with report parameters (or `deviceId`/`stableId`/`stableIds`) reads only the timeline and flash records, never transport/catalog/processes, and reports `cycles`, `flashes`, `firmware`, `unverified`, `evidenceRefs`, `events`, `gaps`, `expired`, `truncated`, `evidenceRefsTruncated` and `flashesTruncated` (`true` when the persistent FlashRecord total exceeds the 200 returned limit); multi-device reports are capped at 8 and project-isolated, and a single device report can be read after Host restart. `serial_wait` `event:"line"` uses the same waiter/timer/abort/close primitive as presence waits, matching only device RX lines (`match.contains`, case-sensitive) and annotating dropped-line gaps; `serial_read.offsetBytes` pages the persisted archive at a `log` `evidenceRefs[].offsetBytes` offset (reusing `ChannelArchiveWriter.read`), and `serial_raw_read.byteOffset` reads raw RX bytes at the raw evidence ref's logical `byteOffset` (matching the file offset when there are no gaps). On reconnect, `state:'connected'` is emitted before buffered `open()`/`setSignals()` data frames so ROM wake banners land in the new `bootEpoch`; `device-evidence` also buffers `offline`/`session-closed`-window boot/sleep lines (checked by `sessionId`/`generation`/`attempt`, so failed initial-open retry and reconnect attempts never leak into the eventual session) and flushes them under the new `bootEpoch`; a session switch (`sessionId` change or a new session after `session-closed`) resets the device evidence runtime state so the new session's boot/wake-boot use the new `bootEpoch`. `deriveTimelineCycles` confirms an adjacent pre-online `wake-boot` only for the immediately following reconnect (never across an extra disconnect/reset/session-closed/sleep-enter/gap/ambiguous boundary) and `session-closed` also closes out any pending wake awaiting confirmation, so a later session can never confirm a pre-boundary sleep cycle. The MCP tool set remains 17 names; after stage-3 schema/description additions `JSON.stringify(TOOLS)` measures 18,205 B / 18,432 B (227 B margin after owner-approved 18KB guard and full five-tool per-action oneOf).

`ssh_terminal` follows the same no-approval, equal-rights rule for SSH only. It opens a persistent remote-login session with key/agent authentication, writes with `source:'agent'`, and can interrupt/close it. `snapshot` and `read` (default `mode:"screen"`) return a bounded headless-screen view (visible rows, cursor, dimensions, `altScreen`, `title`) from the same `SshTerminalSession` that feeds the human xterm.js view; `read` with `mode:"transcript"` returns the shared bounded line log. AI never opens a second SSH connection. The human uses the same Host session through the Skylight rail/tabs; a human-opened session may authenticate with an identity file or an in-memory password. The transcript holds remote output only; human and agent input is recorded as a separate event list and returned with the archive, so who typed what stays auditable. There is no local shell/local PTY path.

## Limitations

- The panel supports multiple concurrent serial sessions, but only one esptool flash may run at a time and flash uses the most recently opened active session.
- Cross-cycle evidence is bounded, not a complete forever history: 30-day retention, 500 events per device and 64 devices, with explicit `expired`/`truncated` markers. The panel UI is unchanged in stage 3; reports are read through `serial_status`/`serial_wait` and the persisted timeline. Cross-cycle behavior was verified only with isolated fake transport/catalog/process/clock fixtures, not real hardware, real COM migration, real esptool flashing or long-duration real cross-cycle runs.
- Automatic reconnect applies to native USB sessions; UART bridge sessions reconnect only when opened manually.
- Binary byte-level recording and panic/backtrace address decoding are not available.
- This release does not include a local shell, local PTY, or ConPTY. SSH remote login is supported; there is no local-terminal path.
- Human SSH login supports key/agent authentication and an optional in-memory password; the password is never written to settings or logs. The AI `ssh_terminal` tool remains key/agent only: it never supplies a password, so no interactive prompt is exposed to model calls.
- SSH host keys use the Host's own verifier with a `dev-auto` policy: first contact records the SHA256 fingerprint, a matching fingerprint passes, and a changed fingerprint is accepted and published as an `ssh/host-key-auto-updated` event. `strict` rejects a changed fingerprint instead. This is independent of `~/.ssh/known_hosts`.
- Every SSH session keeps a bounded line transcript and a headless xterm screen (visible rows, cursor, altScreen, title). The screen represents vim/htop/less and backs both the human xterm.js view and AI `snapshot`; the transcript backs `read` with `mode:"transcript"` and flattens full-screen TUIs.
- The target platform is Windows 10/11 x64 with a **standalone Host process**: `node app/main.mjs` owns serial/SSH/log/audit behind loopback HTTP + WebSocket, AI clients reach it through the stdio proxy (`mcp/proxy.mjs` → `POST /rpc`), and the desktop shell is Rune (`明窗.exe`), which spawns that host; the legacy Electron shell (`shell/main.mjs`) and its devDependency have been retired. DSH Desktop is no longer a prerequisite. The legacy DSH plugin entry (`index.js`) has been retired.

---

# Skylight（明窗）

**Every device operation, in plain sight. / 设备操作，全程可见。**

Skylight（明窗）是独立的设备工作台：提供本机串口与 SSH 远程登录会话以及内置 MCP 服务器。桌面壳（Rune）在侧栏呈现面板，并在标题栏添加紧凑入口按钮；面板把本机串口与 SSH 远程登录会话整合进同一个会话列表。侧栏入口打开面板；不使用左侧栏「更多」里的入口。

## 界面

面板采用多会话工作台：左侧可收起会话列表，串口与 SSH 会话手风琴式混合排列；每张卡片带 Agent / Human / External 来源徽标，连接成功后自动收起。**+** 旁的历史按钮打开可复用的历史会话，设置面板控制会话范围（全部会话或当前项目）。右侧是终端标签、单终端/左右/上下分栏、串口终端内单行发送栏、所有会话可用的内联命令行模式和每个 pane 固定的操作条。SSH 不是单独列表，而是同一会话列表中的普通卡片。所有颜色使用主题别名，自动跟随壳的浅色/深色主题；不加载外部图片或字体。

## 当前状态

当前版本提供端口发现、多个并发串口会话、SSH 远程登录会话、串口发送（文本/HEX）、有界原始日志、ESP-IDF 解析、过滤/搜索/复制、设置持久化和只读 AI 日志访问：

- 独立桌面工作台（Rune 壳）、Host 进程与客户端 bundle；
- 可刷新的 COM 口列表，含 VID、PID、序列号、PNP 设备 ID、稳定身份及原生 USB/UART 桥/未知分类；
- 多个并发串口会话，每个会话有独立日志、标签、数据流和 pane 操作条；
- 5–8 数据位、无/偶/奇校验、1–2 停止位、无/RTS-CTS 流控，以及可配置 DTR/RTS；默认保持低电平，避免 ESP32 复位；
- 壳专用会话编辑（`sessions.rename` 与 `serial.configure`）：已打开串口只改波特率时走 `port.update` 在线生效；改数据位/校验/停止位/流控时先提交校验后的字段，再经重连机制受控关闭并按新参数重开（同一 session id、环形缓冲与日志 meta 连续，状态呈 `reconnecting → connected`）；离线会话只存值待重开；SSH 只支持改名；不属于公开 30 动作或 MCP 工具；
- 终端内单行发送栏：文本/HEX、CRLF/LF/CR/无、UTF-8/ASCII；另有内联 `❯` 命令行模式；
- Host 串口发送（`session/write`），TX 行带 human/agent 来源，写回同一共享缓冲区；会话创建时会从端口目录补全设备身份（`kind`、`chip`，例如 `native` / `ESP32 USB Serial/JTAG`），写入策略据此选择；
- SSH 远程登录与串口共用同一会话列表、标签和分栏，由持久终端会话和共享转录支撑；
- AI 与人类同权的 `ssh_terminal` 工具（open/list/snapshot/write/read/wait/interrupt/close）及人类表单使用的 `ssh.open` 动作；
- SSH 输入标记带 human/agent 来源，远端输出标 device；每个 pane 的搜索/过滤/暂停/清空/保存/AI 操作同样适用；
- 原生 USB 按稳定身份自动重连，从 500ms 起退避到 2 秒；
- 有界日志流，带主机时间戳、ANSI 颜色、CR/LF 处理和流式 UTF-8 解码；
- ESP-IDF `I/W/E/D/V (time) TAG: message` 解析、原始/解析视图、级别/TAG/包含/排除过滤、大小写不敏感搜索高亮、行选中和复制；
- 暂停/继续（隐藏积压）、不清空会话的清空视图、UTF-8 保存、自动滚动、字节/行速率和丢弃行统计；
- 持久化设置：默认波特率、Host 缓冲上限、自动重连、raw 模式、自动滚动、上次端口/波特率；以及
- 只读 Agent 工具 `serial_log`（ports/tail/search/wait）读取同一缓冲区；
- 与人类同权的 `serial_flash` Agent 工具（probe/plan/flash/erase，无审批），esptool 输出写回同一实时会话，并通过 `suspendForFlash()` → `resumeAfterFlash()` 保持人类观察；
- MCP v3 工具面（`MCP_SERVER_VERSION` 0.3.0，17 个工具：`serial_status`、`serial_list`、`serial_open`、`serial_write`、`serial_read`、`serial_close`、`ssh_open`、`ssh_exec`、`ssh_close`、`serial_flash`、`serial_wait`、`serial_raw_read`），每个工具都必填显式 `project`，由 stdio 代理按项目换项目级令牌，不再有 `--project`/env/cwd 隐式回退；
- `serial_read` 在既有 `text` 之外返回归一的 `events`（只覆盖本次返回的行，含绝对行游标 `cursor`、UTC `timestamp`/`hostTime`/`clock:"host"`、`kind`（`rx`/`tx`/`flash`/`online`/`offline`/`ambiguous`/`suspended`/`event`）、`port`、`source`），`maxBytes` 按整行预算、可选 `maxLines`，以及可选 `include`（`"text"`/`"events"`/`"both"`，默认 `"both"` 与旧回包逐字节相同；`"text"` 去 `events`，`"events"` 去顶层 `text`、`events[].text` 仍逐行保留）；以及
- `serial_raw_read`（动作 `serial.raw.read`）：按 `raw.bin` 的**文件偏移**分页读原始 RX 字节（`byteOffset` ≥ 0，`maxBytes` 1..1048576），返回不透明 `fileRef`、`nextOffset`/`eof`、丢失计数与 `gaps`；活跃/已关闭会话都只按项目作用域解析，客户端不能传路径；默认 `mode:"base64"` 响应与所有错误不含宿主绝对路径，显式 `mode:"file"` 不返回 base64 字节，返回该会话 `raw.bin`/`raw.index.ndjson`/`raw.meta.json` 的宿主本地绝对路径 `paths`（`rawBin`/`rawIndex`/`rawMeta`）与同一份摘要，供本地 agent 直接读文件、MCP 载荷零字节；以及
- `serial_wait`（动作 `serial.wait`）：按显式 `devSessionId` 等待既有串口会话的 presence 事件（`online`/`offline`/`ambiguous`/`suspended`），使用独立的 presence 事件游标（`afterCursor`），`timeoutMs` 1..60000，区分 `current`/`event`/`timeout`/`session-closed` 四种结局（立即命中带 `observedAt`，不伪造 `event`）且从不创建会话；并支持 `event:"line"` 关键字等待（`match.contains` 1..128 字符、行游标 `afterCursor`、`timeoutMs`），断线/重连期间继续等待同一会话与游标，按 `gaps` 标注丢行缺口，同样不建会话、不扫描目录、不写设备；以及
- 跨周期证据（第三阶段）：按 `{projectKey, 强稳定身份}`（绝不按 COM）持久化有界只追加的每设备 `DeviceTimeline`，全局单调 `seq`，事件 `online`/`offline`/`migrated`/`boot`/`sleep-enter`/`wake-boot`/`flash`/`reset`/`ambiguous`/`gap`/`session-closed`，`validity` 为 `observed`/`unverified`/`ambiguous`/`expired`，存于 `device-timeline.json` 文档槽位并在 Host 重启后可读；保留窗口显式（30 天、每设备 500 条、最多 64 台），返回 `expired`/`truncated`/`earliestSeq`/`expiredThroughSeq`；`BootCycle` 的 `cycles.wakeups` 只统计设备侧深睡证据唤醒（`sleep-enter` RX 日志 → 物理 `offline` → 同设备重连（同端口或迁移端口）并观测 `wake-boot` `DEEPSLEEP_RESET`/`wakeup from deep sleep`），`physicalSleep` 由该证据推导（首次连接、普通拔插/换口、USB 重枚举、烧录挂起/复位不计唤醒），`complete` 需已确认真实唤醒 + 完整上下线/启动日志 + 无覆盖 `gap`/`ambiguous`；单侧或缺失证据保持不完整并列入 `unverified`（`deep-sleep`：`missing-wake-boot-evidence`/`missing-sleep-enter-evidence`/`no-deep-sleep-evidence`），catalog 扫描失败 gap 按区间覆盖其间周期（含离线后闭合仍保持 incomplete），缺启动日志/缺口/歧义/未观察事件与 unknown 烧录列入 `unverified`（`verified:false`），未知烧录永不记为成功；`serial_status` 带 `deviceId`/`stableId`/`stableIds`（可配 `from`/`to`/`sinceSeq`）时返回只读跨周期报告（单设备或最多 8 台；零传输/目录/进程请求；缺省回包不变），证据引用为统一 `log`/`raw` 单形状（`archiveId`/`channelId`/`sessionId`/`source`/偏移/`length`/`sha256`/`at`，旧双形状字段已删除）且不含宿主路径，可用 `serial_read.offsetBytes` 读归档页、按 raw 引用的逻辑 `byteOffset` 取原始字节核验；以及
- 面板「复制 AI 摘要」。

端口发现是**只读**的：枚举阶段不会向端口写入数据。每个连接会话只打开所选端口、读取字节流；仅在人类明确提交发送栏/命令行内容或执行烧录时写入。手动「断开」会停止自动重连并释放端口。写回执以**操作系统接收字节**为准，不等待 USB CDC 的 flush 回调——ESP32 USB Serial/JTAG 上该回调可能永不返回，等待它会造成 `session/write-timeout`。原始 RX 字节录制（`raw.bin`/`raw.index.ndjson`/`raw.meta.json`，默认开启）已启用，可通过 `DSH_SERIAL_RAW_ENABLED=0` 关闭；panic 地址还原在当前版本**尚未启用**。

## 持久在线会话

设备从 USB 消失属于可恢复的离线状态，不是故障；Agent 不需选择在线策略。`stableId` 可选，建议用它把会话绑定到设备身份，以便按项目作用域优先复用、跨 COM 号自动恢复；身份不明或冲突时禁止自动接管或烧录。主动 `close()` 才停止自动重连。

- transport 丢失后进入 `waiting-device`，保留 session id、有界日志、订阅者、过滤器、选中行和当前 UI 视图。
- 发现循环按 `stableId` 匹配，使用不 busy-loop 的退避（`250ms → 500ms → 1s → 2s → 5s → 10s`）；设备在另一个 COM 出现时更新 `session.path`，并写入人类可见的离线/恢复事件。
- `absenceTimeoutMs: 0` 无限等待；正值超时后转 `device/timeout` 并保留转录。
- 多个 stableId 匹配时进入 `ambiguous`，绝不自动挑选。
- 离线时 open 且 `waitForDeviceMs=0` 返回 pending `waiting-device` 会话；正值则等待设备出现。
- UI 离线时禁用发送/烧录并显示原因，恢复后重新启用；`serial_log` 继续读取缓冲，`serial_session wait-online` 等待下一次唤醒，`serial_wait` 在既有会话上等待 presence 迁移且不创建会话，`serial_flash` 离线立即返回 `device/offline`（除非传 `waitForDeviceMs`）。
- 烧录期间设备消失映射为 `flash/device-lost`；会话保留在 `waiting-device`，不会挂死。

## 使用方式

启动独立工作台（`npm start`）后，在标题栏侧栏控件旁点击 Skylight 按钮（或在侧栏打开 Skylight 面板）。连接或移除设备后点击「刷新端口」；点击 rail 顶部「+」打开新建会话卡，再选择「COM 口连接」（仅限检测到的端口）或「SSH 远程登录」。选择端口、为 UART 桥选择波特率，然后点击「连接」。点击 **+** 旁的历史按钮可查看并复用之前的会话；设置面板可切换全部会话/当前项目范围。人工 SSH 登录支持身份文件或可选密码；密码仅在该次活动会话的内存中使用，不写入设置或日志。可使用过滤栏、原始/解析切换、搜索、复制/保存、暂停、清空和设置。快捷键包括 `Ctrl/Cmd+K`（搜索）、`Ctrl/Cmd+Shift+P`（暂停/继续）、`Ctrl/Cmd+Shift+L`（清空）、`Ctrl/Cmd+S`（保存）和 `Ctrl/Cmd+Enter`（连接/断开）。

「复制 AI 摘要」会生成有界、可读的日志摘要，便于粘贴给 AI；Agent 的 `serial_log` 工具直接提供同样语义的只读访问。

## 串口访问范围与隐私

端口发现只通过操作系统的串口枚举读取本机设备元数据。连接时，Skylight 只打开你在本机选择的端口，并读取其字节流以显示日志；打开时保持 DTR/RTS 低电平，避免复位开发板。串口数据只保留在本机，除非你主动保存或分享，否则不会离开 Skylight；Skylight 不会将串口数据上传到网络服务。设置使用本地浏览器存储，不走网络。Skylight 使用与当前用户相同的本机权限运行。

## AI 边界

`serial_log` 工具是只读的：不会打开、关闭、重连或写入串口。它返回有界片段，并携带会话/端口/时间范围/截断/丢弃信息；完整日志留在工作台缓冲区。写串口是独立的 `serial_session write` 动作：复用已有会话（不会新开端口），记录 `source: 'agent'`，人类在同一缓冲区可见。连接与烧录仍是人类/AI 共用的 `serial_session open` 和 `serial_flash`。

`serial_flash` 可以生成探测/烧录计划；`flash`/`erase` 与人类同权直接执行，没有审批弹窗。Host 临时挂起同一个逻辑会话，把 esptool 输出以 `flash` 来源写回同一日志缓冲区，并在 `finally` 中恢复会话；人类面板全程保持打开并观察同一会话，AI 和人类读取同一缓冲区。AI 不另开 COM 口。固件必须是单个 raw `.bin` 镜像加显式 `offset`（不支持 `.elf`/`.hex`、多段合并或 offset 推断）。`verify` 默认 `true`；`verify:false` 省略 `--verify`（esptool 默认行为，不传无效的 `--no-verify`）并报 `verification:"skipped"`（esptool 不支持 `--verify` 时 `plan`/`flash` 返回 `flash/invalid-plan`）。没有独立的 Host reset 选项：`flash`/`erase` 后采用 esptool 默认复位行为，随后 Host 恢复共享会话。MCP 工具 `serial_flash` 与动作层共用 `host/flash-parameters.js` 的字段定义，必填 `project`，成功结果为 `{ok:true, ...flashResult}`。

`serial_read` 保留既有字段并新增 `events`：每行一个事件（`events.length === lineCount`），与 `nextCursor` 使用同一行游标空间；可选 `include`（`"text"`/`"events"`/`"both"`，默认 `"both"`）只在出口裁剪——`"text"` 去 `events`，`"events"` 去顶层 `text`（`events[].text` 不变），`"both"` 与旧回包逐字节相同，非法值在 MCP 工具层 `tool/invalid-arguments`、动作层 `session/validation-failed`。`serial_wait` 使用独立的 presence 事件游标（每会话从 1 起，与日志行无关），`afterCursor` 必须来自上一次 `serial_wait` 的 `event.cursor`，不是 `serial_read.nextCursor`。presence 事件只在状态迁移时记录（`connected`→online、离线状态→offline、`ambiguous`→ambiguous、flashing/resuming→suspended），不追加任何文本行。`serial_read` 同时返回 `raw` 摘要（`available`/`fileRef`/`streamBytes`/`persistedBytes`/`lostBytes`/`lostChunks`/`gaps`），与 `serial_raw_read` 的计数必须一致。`serial_raw_read` 默认 `mode:"base64"`（旧分页行为）；显式 `mode:"file"` 不返回 base64 字节，返回该会话 `raw.bin`/`raw.index.ndjson`/`raw.meta.json` 的宿主本地绝对路径 `paths`（`rawBin`/`rawIndex`/`rawMeta`）与同一份摘要，供本地 agent 直接读文件、MCP 载荷零字节；宿主路径只在显式 `mode:"file"` 时出现，默认/base64 响应与所有错误消息绝不包含。所有 MCP 工具都必填显式 `project`；代理通过 `/client/register` 换取项目级令牌，Host 对缺失或不匹配的 `mcp` 项目提示返回 `session/scope-required`。`uncategorized` 仅作为非 MCP（shell/CLI）的兼容默认保留。

第三阶段新增只读跨周期证据，接口本身不新增写入/复位/烧录副作用。串口 presence 迁移、端口迁移（`migrated`）、日志行与启动证据、丢行/落盘缺口、目录枚举失败区间，以及阶段二烧录/复位/启动日志结果都会追加到每设备 `DeviceTimeline`；持久 `FlashRecord` 按 `flashId` 关联（同固件 SHA 多次烧录分别保留、不同 SHA 区分、`outcome:"unknown"` 记 `unverified` 且绝不计入成功）。`serial_status` 带报告参数（或 `deviceId`/`stableId`/`stableIds`）时只读时间线与烧录记录，零传输/目录/进程请求，返回 `cycles`/`flashes`/`firmware`/`unverified`/`evidenceRefs`/`events`/`gaps`/`expired`/`truncated`/`evidenceRefsTruncated`/`flashesTruncated`（持久 FlashRecord 总数超过返回上限 200 时真实置位）；多设备一次最多 8 台且按项目隔离，单设备报告在 Host 重启后仍可读。`serial_wait` 的 `event:"line"` 复用 presence 等待的 waiter/timer/abort/close 原语，只匹配设备 RX 行（`match.contains`，区分大小写）并标注丢行缺口；`serial_read.offsetBytes` 按 `evidenceRefs[]` 的 `log.offsetBytes` 偏移分页读取持久归档（复用 `ChannelArchiveWriter.read`），`serial_raw_read.byteOffset` 读取原始 RX 字节（对应统一 `raw.byteOffset` 逻辑流偏移；无缺口时与文件偏移一致）。重连 `open()`/`setSignals()` 窗口内早于 `connected` 到达的 ROM 唤醒横幅，先投递新代次 `state:'connected'` 再投递窗口数据帧；证据层对 `presence:'offline'` 与 `presence:'session-closed'` 窗口的启动/深睡行按 `sessionId`/`generation`/`attempt` 暂存并在新 `bootEpoch` 补记（初开 `waitForDeviceMs` 重试与重连的失败尝试、异会话均不残留），会话切换（`sessionId` 变化或 `session-closed` 后新会话打开）重置该设备证据运行时状态，新会话 `boot`/`wake-boot` 归新 `bootEpoch`/新 `sessionId`；`session-closed` 收口未确认的等待唤醒周期，周期推导只确认与前置 `offline` 紧邻（中间无 `session-closed`/`sleep-enter`/`reset`/额外 `offline`/`gap`/`ambiguous` 等边界）的 `wake-boot`，不跨边界/多次断线偷接。MCP 工具名仍为 17 个；第三阶段扩展 schema/描述并压缩腾位后，`JSON.stringify(TOOLS)` 实测 18,205 B / 18,432 B（余 227 B，owner 放宽 18KB 守卫并落五工具完整逐 action oneOf）。

`ssh_terminal` 对 SSH 范围同样无审批、人机同权：它用 key/agent 认证打开持久远程会话，以 `source:'agent'` 写入，并可 interrupt/close。`snapshot` 和 `read`（默认 `mode:"screen"`）从与人类 xterm.js 视图相同的 `SshTerminalSession` 返回有界 headless 屏幕（可见行、光标、尺寸、`altScreen`、`title`）；`read` 使用 `mode:"transcript"` 时返回共享的有界行日志。AI 不会另开第二条 SSH 连接。人类通过 Skylight 同一会话卡和标签使用同一个 Host 会话；人工打开的会话可用身份文件或内存密码认证。转录只含远端输出；人工与 Agent 的输入另存为独立事件列表，随归档一起返回，因此谁输入了什么仍可审计。没有本机 shell/local PTY 路径。

## 限制

- 面板支持多个并发串口会话，但同一时间只允许一个 esptool 烧录，烧录使用最近打开的 active 会话。
- 跨周期证据有界而非永久全史：默认保留 30 天、每设备 500 条、最多 64 台，过期/截断显式标记；第三阶段不改变面板 UI，报告通过 `serial_status`/`serial_wait` 与持久时间线读取。跨周期行为仅用隔离的 fake transport/catalog/process/虚拟时钟夹具验证，未接真机、未做真实 COM 迁移、真实 esptool 烧录或长时间真实跨周期运行。
- 自动重连适用于原生 USB 会话；UART 桥会话仍需手动打开。
- 不提供二进制字节级录制和 panic/backtrace 地址还原。
- 本版本不包含本机终端、local PTY 或 ConPTY；只支持 SSH 远程登录，不做本机终端路径。
- 人工 SSH 登录支持 key/agent，也可使用可选的内存密码；密码绝不写入设置或日志。AI `ssh_terminal` 工具仍仅支持 key/agent：它从不提供密码，因此不会把交互式提示暴露给模型调用。
- SSH 主机密钥由 Host 自己的校验器按 `dev-auto` 策略处理：首次连接记录 SHA256 指纹，指纹一致则通过，指纹变化会被接受并发布 `ssh/host-key-auto-updated` 事件；`strict` 策略则拒绝变化的指纹。该机制独立于 `~/.ssh/known_hosts`。
- 每个 SSH 会话同时维护有界行转录和 headless xterm 屏幕（可见行、光标、altScreen、title）。屏幕用于呈现 vim/htop/less，并同时支撑人类 xterm.js 视图和 AI `snapshot`；转录支撑 `read` 的 `mode:"transcript"`，并会把全屏 TUI 压平。
- 目标平台为 Windows 10/11 x64 上的**独立主机**：`node app/main.mjs` 一个进程拥有串口 / SSH / 日志 / 审计，对外只开回环 HTTP + WebSocket；AI 客户端经 stdio 代理 `mcp/proxy.mjs` 打到 `POST /rpc`；桌面壳是 Rune（`明窗.exe`），由它拉起该主机；旧 Electron 壳（`shell/main.mjs`）及其 devDependency 已退役。不再依赖 DSH 桌面端。旧 DSH 插件入口（`index.js`）已退役。
