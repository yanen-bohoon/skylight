# U-壳内 SSH 端到端验收记录（验收项 一）

日期：2026-12-14　验收人：刘照鑫（bot）　环境：本机 Windows + 真壳（Electron）+ 独立主机

## 一、环境与入口

- frpc 隧道：`C:\Users\Public\dsh-frpc.ini`（stcp visitor，server_name `ssh-mac`，bind 127.0.0.1:12222），进程 pid 62100。
- 远端：Mac Studio `001deMac-Studio`（Darwin 15.6），用户 `a001`，密钥 `C:\Users\Administrator\.ssh\mac_id_ed25519`。
- 壳：`node_modules\electron\dist\electron.exe --remote-debugging-port=9222 shell/main.mjs`（仓库根目录）。
- 主机：由壳按正常路径拉起（`host.lock.json` → discovery 文件含 url+token）。
- 验收脚本与截图：`deliverables/evidence/ssh-final-*.png`、`ssh-retry-*.png`、`ssh-e2e-*.png`；临时脚本在 `%LOCALAPPDATA%\Temp\ssh-*.mjs`。

## 二、通过的链路（端到端，不是工具面冒烟）

| # | 路径 | 证据 |
|---|---|---|
| 1 | 面板/壳外打开 SSH（根令牌 `ssh.open`，等价 MCP `ssh_open`）→ `/events` 实时帧（opening→opened→active）→ 会话树立刻出现带名称/AI 标记的行 | `ssh-e2e-02-row-live.png` |
| 2 | 真实鼠标点树行 → xterm 面板挂载 → 主机 `screen` 快照恢复登录横幅与提示符 | `ssh-e2e-03-terminal.png` |
| 3 | 在面板里键入 `touch /tmp/io_wb_e2e_marker && echo TYPED-OK`：远端 PTY 收到命令，根令牌 `ssh.exec` 验证标记文件存在（exit 0） | `ssh-e2e-typed-terminal.png`（仅快照；实时回显当时未渲染，见缺陷 2） |
| 4 | 壳内弹层「新建会话 → SSH 远程登录」：填表 → 创建 → 树行（openedBy=human）→ 点行出终端 | `ssh-final-dialog.png`、`ssh-final-terminal.png` |
| 5 | 终端实时输出：键入 `echo SHELL-E2E-OK`，219ms 内回显并显示 `SHELL-E2E-OK` | `ssh-final-terminal.png` |
| 6 | 关标签页 = 关会话（`sessions.close`），树行随之实时消失 | 脚本记录（`ssh-retry-remount.mjs`） |

计时（终验）：行 32ms 出现；宿主侧 open 476ms；点行后提示符 667ms；键入到回显 219ms。

## 三、本轮发现并修复的缺陷

### 缺陷 1：MCP/壳外打开的 SSH 会话不在会话树里实时出现

- 根因：`SerialLogService.openSshTerminal` 不像串口那样发布 `session.opening/opened/error` 事件；壳树只在下一次重连/重置时才看见新会话。
- 修复：`host/serial-service.js` 在受理、连上、失败三个点分别发布（失败先发事件再移除记录）。
- 测试：`test/serial-service.test.mjs` 新增 2 条（opening→opened 帧；失败发 session.error 且不留会话）。

### 缺陷 2：壳内终端永远看不到实时输出（只显示订阅时的快照）

- 现象：ssh-9/ssh-10 等新会话的终端只显示订阅瞬间的屏幕；此后键入的命令、回显、输出全部不显示（远端实际执行成功，快照里能看到历史输出）。
- 根因：`shell/preload-kernel.mjs` 的 `createChannel` 把主进程转发的二进制帧 `JSON.stringify` 成 `{"0":101,"1":8,...}` 索引对象；`SshTerminalModel` 只认 ArrayBuffer/类型化数组，于是所有 PTY 字节被丢弃（DSH 插件路径走真 WebSocket，所以只有壳里坏）。
- 修复：`binaryFrameOf` 把 ArrayBuffer/视图（含带偏移的子视图）还原成 ArrayBuffer 再交给接缝，形状与浏览器 WebSocket `binaryType='arraybuffer'` 一致。
- 测试：`test/preload-seam.test.mjs` 新增 1 条（二进制帧、带偏移视图、文本帧、关闭信封）。

### 缺陷 3：终端流 close 1008 永久判死

- 根因：面板可能比主机登记会话更早挂上终端，主机回 close 1008（session not found）时模型永久放弃，只有重新挂载面板才能恢复。
- 修复：`client-src/model/ssh-terminal-model.js` 对任何 close 都走有界重连（3 次 × 800ms），`#reconnectMaxAttempts` 用尽即停。
- 测试：`test/ssh-terminal-reconnect-client.test.mjs` 新增 1 条（1008 重试后可恢复；预算用尽停手）。

## 四、产品行为观察（待 owner 决策，未擅自改）

1. **壳内新建的会话归属永远是「未分类」**。打开动作的 project 只从令牌来（K3 契约），壳的 root 令牌没有项目，因此弹层里的「新建于 分支」选择不影响主机归属。要改需允许 `ssh.open/serial.open` 带可选 `projectKey` 提示（契约变更），或接受壳内会话一律未分类。
2. **新建后不自动打开终端，且乐观行上的第一次点击无效**。弹层提交后行立刻出现（乐观行），此时点行没有任何反应；要等真行替换后再点一次才会打开终端。是否改成「创建成功即自动打开」需要产品确认。

## 五、留档：新增的默认分支选择（UI §1.5）

`client-src/ui/new-session.js` 新增 `selectedBranchOf(sessions)`，弹层「新建于」默认跟随会话树当前选中行（`active===true` 的会话）；没有选中会话时退回「未分类」。`panel.js` 的两处 `onNewSession` 传入该选择。测试：`test/shell-new-session.test.mjs` 新增 1 条。

## 六、回归

- `node --test --test-isolation=none "test/*.test.mjs"`（Windows node，宿主已停）：**1542 条，1537 通过，0 失败，5 跳过**。
- 注：同一命令用 WSL 的 Linux node 跑有 8 条平台相关失败（udevadm ENOENT、electron 版本检测、TEMP 大小写），与本轮改动无关；本仓库口径是 Windows node。

## 七、环境现状

主机与壳均在运行（CDP 9222），会话树为空；frpc 12222 保持在线，供验收项 二 人肉测试使用。
