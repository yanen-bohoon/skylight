# UI 即表达 · 解释性文案整体清理报告

- 任务：task_f9005c782063 / dispatch ctx_d38aecd8db77
- 分支：strip-explainer-copy（未 push、未合 main、未重启 DSH/宿主、未动 host/）
- 提交：`aaaac1d fix(ui): 整体清掉解释性文案，UI 即表达`（单提交，11 文件，+85/−300）
- 测试：Windows Node 全量 `node --test --test-isolation=none "test/*.test.mjs"` → exit 0，tests 1520 / pass 1515 / fail 0 / skipped 5（新增 1 条防回归用例）。

## 一、删除清单（zh 原文 + 键名，zh/en 同步删除，共 49 键）

| 键名 | zh 原文 |
| --- | --- |
| description | 设备操作，全程可见。串口与 SSH，在 DSH 里实时观察、随时接手。 |
| emptyTitle | dsh-pane 里还没有会话 |
| emptyBody | 接一块开发板，或登录一台远程主机——操作会实时出现在这里。 |
| step1 | 用 USB 线连接开发板。 |
| step2 | 确认 Windows 设备管理器中出现了新的 COM 口。 |
| step3 | 在下方端口表中选择该端口，然后点击「连接」。 |
| status | Pane View · 实时观察 |
| limitation | 会话与设备由 Host 托管；dsh-pane 只负责观察，发送与烧录仍在 Host 执行。 |
| selectHint | 选择端口后可连接；连接期间不能切换端口。 |
| externalSessionHint | 人工视图保持实时；暂停、过滤和复制 AI 摘要仍然可用。 |
| flashHint | AI 正在通过这个串口会话烧录；烧录输出实时显示，串口只是临时暂停，并未断开。 |
| resumeFlashHint | 烧录已完成，正在恢复串口会话；人工观察保持中。 |
| baudIgnored | USB CDC，波特率忽略。 |
| shortcutsHint | 快捷键：Ctrl/Cmd+K 搜索 · Ctrl/Cmd+Shift+P 暂停/继续 · Ctrl/Cmd+Shift+L 清空 · Ctrl/Cmd+S 保存 · Ctrl/Cmd+Enter 连接/断开 |
| shortcutSearch | 搜索（Ctrl/Cmd+K） |
| shortcutPause | 暂停（Ctrl/Cmd+Shift+P） |
| shortcutResume | 继续（Ctrl/Cmd+Shift+P） |
| shortcutClear | 清空（Ctrl/Cmd+Shift+L） |
| shortcutSave | 保存（Ctrl/Cmd+S） |
| shortcutConnect | 连接（Ctrl/Cmd+Enter） |
| shortcutDisconnect | 断开（Ctrl/Cmd+Enter） |
| disconnectToSwitch | 请先断开连接再切换端口。 |
| sshLoginHint | 支持密钥或密码登录；密码仅用于本次会话，不保存。登录视图由「设置 → SSH 终端模式」决定：终端模式使用交互式终端，旧行日志模式以普通转录行显示；都不启动本地 shell。 |
| sshNotSet | 未设置（使用 SSH 默认密钥） |
| sshTerminalRawHint | 原始按键输入：Tab、方向键、Enter 和 Ctrl 组合会原样发送。 |
| sshTerminalAiLegend | 紫色 = AI 输入 |
| sshTerminalHumanLegend | 橙色 = 人工输入 |
| presencePolicyHint | 间歇设备睡眠时离线是正常状态；会话与日志保留，设备按稳定 ID 自动恢复。 |
| presenceStableIdAuto | 已从端口自动读取稳定 ID，无需手动输入。 |
| presenceReconnectBackoff | 重连退避：250ms → 500ms → 1s → 2s → 5s → 10s |
| noSessionsBody | 连接开发板并刷新端口，或使用 SSH 登录；然后选择端口或会话。 |
| selectSessionHint | 选择左侧会话，或新建终端。 |
| emptyTerminalHint | 也可以使用「SSH 登录」连接远程主机。 |
| disconnectFrozenBody | 关闭请求已发出，等待宿主回「已断开」。冻结期间到达的数据不再追加到这里，画面与速率都停在最后一帧；宿主侧仍保留归档，需要时可重拉快照。 |
| settingsLogRetentionUnset | 未设置（跟随 Host 当前生效值：{days} 天） |
| settingsLogRetentionUnsetUnknown | 未设置（跟随 Host 当前生效值；当前读不到） |
| settingsLogRetentionInvalid | 设置值无效（跟随 Host 当前生效值：{days} 天） |
| settingsLogRetentionInvalidUnknown | 设置值无效（跟随 Host 当前生效值；当前读不到） |
| settingsLogRetentionUnreadable | 设置读不到（跟随 Host 当前生效值：{days} 天） |
| settingsLogRetentionUnreadableUnknown | 设置读不到（跟随 Host 当前生效值；当前读不到） |
| settingsLogRetentionEffective | Host 生效值：{days} 天（0 = 不按天删，仍受容量上限约束） |
| settingsLogRetentionUnknown | 读不到 Host 的生效设置，暂不显示生效天数。 |
| settingsLogRetentionNextOpen | 改动保存后，下次打开历史面板生效。 |
| pruneReasonNone | 没有需要删除的目录 |
| pruneDaysApplied | 按 {days} 天保留。 |
| pruneDaysDisabled | 不按天删除（仍受容量上限约束）。 |
| pruneDaysUnset | 未设置保留天数（按 Host 当前生效值 {days} 天）。 |
| pruneDaysUnknown | 保留天数未知。 |
| pruneDaysMismatch | 你设置的是 {requested} 天，Host 实际按 {applied} 天执行。 |

### 渲染代码内的解释性文案（非 i18n 键）
- `new-session.js`：「未分类（不借枝）」→「未分类」；删 `noBranchHint`「Agent 还没有铺过项目分支」、`noPortHint`「没有检测到串口」、`nameOption`「留空则自动命名」；`fieldRow` 的 hint 行与 `SHEET_STYLE.hint` 删除；策略/认证选项去掉英文值与括注：strict（设备消失即错误）→ 严格在线、intermittent（间歇设备）→ 间歇设备、managed（主机托管密钥）→ 托管密钥、external（身份文件）→ 已有密钥、legacy（密码）→ 临时密码；高级按钮去掉「（数据位 / 校验 / 停止位 / 流控 / RTS / DTR）」。
- `tree.js`：删 `emptyTreeBody`「Agent 打开会话时会自动出现在这里」及整树空态副文节点。
- `panel.js`：壳模式空内容区删 `selectSessionHint` 副文行（保留标题「选择一个会话」，仍无按钮）。
- `panel-css.js`：删失效样式 `.dsl-terminal-empty-hint`、`.dsl-field-hint`。

### 占位符简化（保留，只去行为解释）
- `sshCliPlaceholder`「输入 SSH 命令，回车发送（CRLF）」→「输入 SSH 命令」
- `cliPlaceholder`「输入命令，回车发送」→「输入命令」
- `sshTerminalRawPlaceholder`「在此输入；Tab 原样发送」→「在此输入」
- `sshPasswordPlaceholder`「服务器密码（仅本次会话使用）」→「服务器密码」
- `sshPasswordOncePlaceholder`「首次连接密码，用后即清除」→「首次连接密码」
- `guardCustomHint`「输入一条完整命令，回车添加」→「输入一条完整命令」
- `excludePlaceholder`「匹配任一关键字即排除」→「多个关键字用逗号分隔」

## 二、边界未删清单与理由

- **严格会话静默横幅（红线）**：`streamSilentTitle/Body`、「重新加载」按钮、`streamGap*`、`streamLost*`、`streamStateStaleHint` —— 任务红线，原样未动。
- **错误/警告**：`error-copy.js` 全部错误文案；`sshRepairNeeded`、`sshTerminalLoadFailed`、`sshTerminalUnavailable`、`presenceStableIdRequired`、`sshPasswordRequired`、`sshIdentityRequired`、`sshKeyNotAuthorized*`、`disconnectFailedTitle/Body`、日志覆盖/状态帧丢弃警告 —— 属于错误与警告，保留。
- **危险操作确认**：`shutdown.js`「退出后所有会话会被剪断…」「正在进行的烧录会被中断。」、`uncat-prune.js`「将删除 … 树里的会话行不会因此关闭。」 —— 确认文案必须忠实，保留。
- **状态文案**：`reconnectHint`、`disconnecting`、`disconnectingFrozen`、`disconnectFrozenSkipped`、`deviceOfflineEvent`、`presenceOfflineExpected`、`presenceReconnecting`、烧录/恢复状态、连接/断开过程提示 —— 状态语义，保留；间歇设备 `waiting-device` 语义未动。
- **标签/按钮/表头**：全部保留。
- **SSH/安全提示**：保留。

## 三、验证

- zh/en 键集合完全对齐，各 455 键；`client.test.mjs` 新增「explanatory copy stays out of the dictionaries」断言 49 个删除键在 en/zh 均不存在。
- `grep` 确认 `client-src/` 无任何已删键残留引用。
- `client.js` 已由 `scripts/build-client.mjs` 重新生成（lib/i18n、lib/panel-css、ui/terminal-view、ui/tree、ui/new-session、ui/panel）。
- 全量测试：tests 1520 / pass 1515 / fail 0 / skipped 5；定向 10 文件回归 157/157。
