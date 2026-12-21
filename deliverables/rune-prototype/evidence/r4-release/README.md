# Rune 一比一复刻 R4 收尾报告（正式包重建 / 包级 E2E / 安装前验收）

日期：2026-12-21（Asia/Shanghai）
分支：`rune-recon`；开工 HEAD：`869108f`（`git status` 干净）；R4 源码/脚本提交：`51ae34d`。
范围：把 R1–R3 全量收敛（`869108f`，82/82 + F1–F20 全部关闭）后的源码重新打正式包，并跑通包级 E2E；不安装、不覆盖本机。

## 1. 结论

| 项 | 结果 | 证据 |
|---|---|---|
| `cargo test --target-dir D:\rune-target` | **80 passed / 0 failed** | `cargo-test.txt` |
| `cargo build --release --target-dir D:\rune-target` | exit 0，Finished release（40 warning，既有） | `cargo-build.txt` |
| 编码 + 架构守卫 | **37 passed / 0 failed** | `guards.txt` |
| 正式包 `D:\rune-b7-release\明窗 0.4.0 正式包` | **1045 文件 / 182,221,341 B**；`payload\明窗.exe` SHA-256 `6c09a435a62ffd21ed65707a008a9aa5904b0436785672be747f786ffcf22c3d` | `package-build.json`、`package-manifest.json`、`package-verify.txt` |
| 包内 `payload/VERSION` / `package.json` | `product=Skylight`, `version=0.4.0`, `sourceHead=51ae34d…`, `sourceDirty=false`；`main=app/main.mjs` | `package-verify.txt` |
| 随包 Node / LICENSE | Node **v24.15.0**，`node.exe` SHA-256 `3331e1ff…b4a5`，`LICENSE` `8efdacdc…220c` | `package-verify.txt` |
| B7 包级 E2E | **87/87 checks passed** | `e2e/b7/b7-e2e.json` |
| 全量隔离 E2E（九项） | 全通过：B2 2 轮、B3 2 轮、B4 2 轮、B5 2 轮、B6 19/19 + 36/36、B7 87/87 | `e2e/`、`e2e-summary.json` |
| 真实应用回归修复 | 3 处（display.rs）：行内改名/搜索输入、SSH 表单入口、SSH 表单字段 on_edit；见 §4 | `display.rs` 51ae34d |
| 工作区 | 提交后干净；临时产物已清 | 见 §7 |

复跑命令（Windows PowerShell，均从仓库根）：

```powershell
# 构建前验证
Set-Location deliverables\rune-prototype\app
cargo test --target-dir D:\rune-target
cargo build --release --target-dir D:\rune-target
Set-Location ..\..\..
node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs

# 正式包重建（覆盖 D:\rune-b7-release\明窗 0.4.0 正式包）
powershell -NoProfile -ExecutionPolicy Bypass -File `
  deliverables\rune-prototype\scripts\b7-build-release.ps1

# B7 包级 E2E（自带隔离安装/卸载/回滚）
powershell -NoProfile -ExecutionPolicy Bypass -File `
  deliverables\rune-prototype\scripts\b7-e2e.ps1 -InstallRoot D:\rune-r4-install `
  -EvidenceOut <repo>\deliverables\rune-prototype\evidence\r4-release\e2e\b7

# 其余隔离 E2E（R4 适配脚本）
powershell -NoProfile -ExecutionPolicy Bypass -File `
  deliverables\rune-prototype\scripts\r4-run-b2.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File `
  deliverables\rune-prototype\scripts\b3-window.ps1 -Round 1 -EvidenceRoot <repo>\deliverables\rune-prototype\evidence\r4-release\e2e\b3
powershell -NoProfile -ExecutionPolicy Bypass -File `
  deliverables\rune-prototype\scripts\b3-window.ps1 -Round 2 -EvidenceRoot <repo>\deliverables\rune-prototype\evidence\r4-release\e2e\b3
powershell -NoProfile -ExecutionPolicy Bypass -File `
  deliverables\rune-prototype\scripts\r4-run-b4.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File `
  deliverables\rune-prototype\scripts\b5-window.ps1 -Round 1 -EvidenceRoot <repo>\deliverables\rune-prototype\evidence\r4-release\e2e\b5
powershell -NoProfile -ExecutionPolicy Bypass -File `
  deliverables\rune-prototype\scripts\b5-window.ps1 -Round 2 -EvidenceRoot <repo>\deliverables\rune-prototype\evidence\r4-release\e2e\b5
node deliverables\rune-prototype\scripts\b6-e2e.mjs --round 1 --out <repo>\deliverables\rune-prototype\evidence\r4-release\e2e\b6
node deliverables\rune-prototype\scripts\b6-e2e.mjs --round 2 --out <repo>\deliverables\rune-prototype\evidence\r4-release\e2e\b6
```

---

## 2. 构建前验证

开工先核 `git log -1` = `869108fa39c234fa85e28dbc0f2410bdb49b857f`、`git status` 干净。逐项输出：

- `cargo test --target-dir D:\rune-target` → `test result: ok. 80 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out`（`cargo-test.txt`）
- `cargo build --release --target-dir D:\rune-target` → exit 0，`Finished release profile [optimized] target(s)`（`cargo-build.txt`）
- 编码+架构守卫 `node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs` → `tests 37 / pass 37 / fail 0`（`guards.txt`）

> 说明：本节 3 份 log 为最终（含 §4 应用修复）源码重跑后写盘的最终值；修复前首轮结果同样是 80/0、37/37（记录一致）。

## 3. 正式包重建（B7 口径）

`b7-build-release.ps1` 按原 B7 流程重打并**覆盖**旧包（无时间备份目录、无旧包副本）：先 `cargo build --release`，再 `npm ci --omit=dev` 暂存生产 node_modules（19 个顶层包），随包 Node v24.15.0 + LICENSE，安装/卸载/回滚脚本与 README 原样放包级。构建在提交 `51ae34d` 的干净工作树上执行（`sourceHead=51ae34d21c1557608aa0b7366ae2147f838517ad`, `sourceDirty=false`）。

核对结果（`package-build.json`、`package-verify.txt`）：

- 包路径：`D:\rune-b7-release\明窗 0.4.0 正式包`；`package-manifest.json` `fileCount=1045`、`totalBytes=182221341`，盘上实际 1046 个文件 = 1045 manifest 条目 + manifest 自身。
- `payload\明窗.exe`：51,918,848 B，SHA-256 `6c09a435a62ffd21ed65707a008a9aa5904b0436785672be747f786ffcf22c3d`；与 `D:\rune-target\release\rune-skylight-prototype.exe` 一致。
- `payload\VERSION`：`product=Skylight`、`version=0.4.0`、`sourceHead=51ae34d…`、`sourceDirty=False`、`nodeVersion=v24.15.0`；`payload\package.json` `version=0.4.0`、`main=app/main.mjs`、`productName=Skylight`。
- manifest 逐文件 SHA-256：**0 mismatch**；`payload/runtime/node.exe` SHA-256 `3331e1ff…b4a5`，`payload/runtime/LICENSE` `8efdacdc…220c`。
- 旧 Electron 前端正常分发路径：`payload/shell`、`payload/client.js`、`payload/client-src`、`payload/node_modules/electron`、`payload/node_modules/electron-builder`、`payload/scripts/build-client.mjs` 全部 absent，`electron.exe` 0。
- 包内为收敛后的 Rune（继承 869108f 的 R1–R3 + 本轮 display.rs 修复）：exe 含「设置已保存」「只读观测记录」「正在退出」等 R3 新文案；`Skylight Prototype` 计数 0、`Skylight` 1（窗口标题）。

## 4. B7 包级 E2E 修复与复跑（关键）

### 4.1 真实应用回归（E2E 暴露，已修 + 已补测）

R1–R3 的 UI 改版中有 3 处是应用自身缺陷（不是选择器问题），在 `display.rs` 修复并重跑对应 E2E 验证：

1. **行内改名 / 搜索框的 Enter/Escape 收不到**：R1 的 `host-rename-inline` 是 `text_input`，却把 Enter/Escape 的 `.on_key` 绑在 text field 上（Rune 文档：typed keys stay the field's，不进 on_key）。`display.rs:881` 改 `.on_input_key`（同型 `display.rs:408` 树搜索 Escape 同改）。补测：B2 run1 修复前无 `sessions.rename`，修复后动作日志出现 `sessions.rename {"sessionId":"A","name":"板卡 A-主控"}`（`e2e/b2/run1/actions.log`）。
2. **R2 把 SSH 表单搬回侧栏 `ssh_form_card` 后没有任何入口**（`s.ssh.form` 没有 UI 赋值）：R1 的 `new_session_choice(1)` 仍设 `new_session_stage=2`（旧简化表单）。`display.rs:5319-5325` 改：kind==1 → `s.ssh.form=true; s.new_session_open=false`。补测：B4 两轮原样恢复 `ssh.profiles.list` / `ssh.hostkey.changes` / `ssh.hostkey-verification-failed` 全 marker。
3. **`ssh_form_card` 的字段 `on_edit` 挂在 row 包装上而非 `text_input`**（输入不生效）：`display.rs:6043` field 闭包加 `on_edit: fn(&mut State)->&mut TextEdit` 并挂到 text_input；4 个调用点（host/user/port/profile）传入。补测：B4 两轮全过（含 `ssh.open`）。

### 4.2 脚本侧适配（不是放宽断言，按当前 1:1 界面改选择器/流程）

| 文件 | 改动 |
|---|---|
| `b7-e2e.ps1` | 新增 `b7-startup-shutdown.json` 窗口脚本（t30 点 `shutdown-quit` → t38 点 `shutdown-p12-exit`）并随正常入口启动传入；历史窗口脚本追加同样 30/38 两击；`Stop-Rune` 等待 25→60。覆盖 R3 50 的 P6 确认→进度→P12 全流程（原脚本在 CloseMainWindow 后停在确认弹层）。 |
| `b2-window-e2e.ps1` | 在 OutDir 写 `b2-window-exit.json` = 原脚本 + `shutdown-quit`（lastShot+3s）/`shutdown-p12-exit`（lastShot+11s）两 tap，`--window-script` 用副本启动。所有 b2/b3/b4/b5 调用器共享。 |
| `r4-b2-actions.json` / `r4-b2-close.json`（新） | 按当前界面重编：`tab-B`→`layout-toggle`→`tab-A`（取代已删 `split-head-A`）→右键 `host-session-A` → `tree-context-menu-rename` → `host-rename-inline-A` 贴「-主控」→ Enter → `move host-session-A/S` 逼 hover → `host-retry-S` → `tab-close-B`。 |
| `b3-window.json` | 新建会话走侧栏内联卡：`new-session`→`new-session-choice-0`→`new-session-port` 贴 FAKE-RX→`new-session-create`（取代 `serial-path`/`serial-open`）；`serial-read`… 改走 `serial-tools-menu` 开 420 弹层；删 `serial-size`（R2 后无入口）。 |
| `b4-window.json`→`r4-b4-actions.json` / `b4-managed.json`→`r4-b4-managed.json`（新） | 只把已删 `ssh-new` 改成 `new-session-choice-1`（经 §4.1 修复后打开 `ssh_form_card`）；其余 100% 原 B4 流程（profile 失败→demo-ok，managed 分支）。`b4-window.ps1` 加 `-EvidenceRoot`/`-ScenarioPath`。 |
| `b5-round1.json` / `b5-round2.json` | `serial-flash` 前插 `serial-tools-menu`（R2 串口 38px 条→串口弹层），之后时间整体 +0.5s；round1 在 lost 后加 `tap x=500,y=700` 两次（先关 flash 全屏 scrim，再关仍开的串口菜单 scrim）→ `move host-session-A` → `host-retry-A` → 重开 `serial-flash`；避开 topbar 的 (20,20)。 |
| `b6-e2e.mjs` | `b6-strip-*`→`b6-chip-*`（R2 33 胶囊在工具栏）；round1 `history-session-*` 27→29、`history-close` 34→36；round2 `history-session-*` 77→79、`tab-${SESSION_B}`→`b6-chip-${SESSION_B}`；去 `history-archive-get-*`（R2/R3 后无此 UI 入口，见 §4.4）；shutdown 尾 tap 55/63、105/113；`scriptDone` 检查移到 `finishRune` 之后并加等 11s/12s（尾 tap 在 CloseMainWindow 后）。 |
| `b3-window.ps1` / `b5-window.ps1` | 加可选 `-EvidenceRoot`（默认原 evidence 路径不变），R4 输出不覆盖旧证据。 |

新增 runner：`r4-run-b2.ps1`（B2 两轮）、`r4-run-b4.ps1`（B4 两轮）。`b4-window.ps1` 的 `-ScenarioPath` 修过拼接（原 `$PSScriptRoot\$scenario`）。

### 4.3 复跑结果（终态，包级）

| 验收项 | 驱动 | 结果 | 证据 |
|---|---|---:|---|
| 正式入口启动 / Host / MCP / CLI / 历史回看 / 窗口关闭 Host 清理 / 安装卸载回滚 | `b7-e2e.ps1` | **87/87** | `e2e/b7/b7-e2e.json` |
| 会话 / 分栏 / 改名 / 重试 / 关闭 | `r4-run-b2.ps1` | 2/2 轮（run1+run2） | `e2e/b2/` |
| 串口发送 / 仲裁 / VT | `b3-window.ps1 -Round 1|2` | 2/2 轮 | `e2e/b3/` |
| SSH 输入 / 仲裁 / 守卫 / 黑名单 | `r4-run-b4.ps1` | 2/2 轮 | `e2e/b4/` |
| 烧录（计划/确认/取消/设备丢失） | `b5-window.ps1 -Round 1|2` | 2/2 轮 | `e2e/b5/` |
| Debug 只读观测（窗口零 `debug.*`） | `b6-e2e.mjs --round 1|2` | **19/19 + 36/36** | `e2e/b6/round{1,2}/summary.json` |

合计：B7 **87/87**，B6 **55/55**，B2–B5 8 轮全过（各脚本内置断言 exit 0，无 fail）。`e2e-summary.json` 为机器读数。
窗口关闭路径均走 R3 的 P6 确认→进度→P12：`b7-e2e.json` `startup.close={closed:true,exited:true}`, `hostExited:true`；`b2/b3/b4/b5` 的 `b2-window.json` 同 `Exited:true`；B6 `rune.exited:true`, `scriptDone:true`。

### 4.4 未修 / 残余（如实）

- **R2/R3 的旧版清理留下的无入口项**（本轮 E2E 适配中确认，未修，不声称覆盖）：`history-archive-get-*` / `ssh.archive.get` 的 SSH 归档入口在 R3 的 history 弹层清理后无 UI 调用点（`history::archive_get` 无调用方）；`serial-size` 仅存在于已不挂载的 `serial_tools`。因此 B6 的 history 断言按当前 1:1 界面只保留 `logs.sessions`+`logs.read`（原断言里 `ssh.archive.get` 一项已随入口移除，不伪造），B3 不再点 `serial-size`。旧 `client-src/ui/terminal-view.js` 有 `onArchive` 入口，与 R3 报告 §45「旧版无 SSH 归档区」的判读不一致，**建议下轮复核**。
- 平台/实现无法 1:1 的差距：**引用 R1–R3 报告 §3**（`../r1-recon/README.md` §3、`../r2-recon/README.md` §3、`../r3-recon/README.md` §3），本批不复述。R1 报告 §4 的残余、R2 §4、R3 §4 同引。
- 未接真实硬件/串口/SSH/OpenOCD；未覆盖本机现有安装；未 push、未合 main。
- 全量 `npm test` 未在本批重跑（B8 已跑 2039 tests）；本批只跑 cargo 80 + 守卫 37 + 上述 E2E。

## 5. 安装前核对（不覆盖本机）

- 隔离目录安装/启动/卸载/回滚均已在 `b7-e2e.ps1` 内：安装 1042 文件（payload 1041 + install-manifest）、快捷方式 `D:\rune-r4-install\desktop\明窗.lnk`、卸载保留用户数据、`-Force` 备份旧树→`rollback.ps1` 恢复消费（`e2e/b7/{rollback,uninstall}.json`、`install-file-list.txt`）。
- 已只读确认本机目标 `C:\Users\Administrator\AppData\Local\Programs\Skylight` 现状存在旧安装（`install-manifest.json` 16:43，1041 文件），**没有触碰**；协调者随后覆盖。`install.ps1` 必须显式 `-Target`，非空无 `-Force` 拒绝（防误覆盖），`-Force` 先搬旧树到 `.rune-backup-<时间戳>`；安装会写 `明窗.exe` 与桌面/开始菜单 `明窗.lnk`（B7 原样保留，协调者统一桌面快捷方式）。
- 建议安装命令（协调者执行，本批未执行）：
  `powershell -NoProfile -ExecutionPolicy Bypass -File "D:\rune-b7-release\明窗 0.4.0 正式包\install.ps1" -Target "C:\Users\Administrator\AppData\Local\Programs\Skylight" -Force`

## 6. 证据文件

```
README.md 本文件
cargo-test.txt / cargo-build.txt / guards.txt      构建前验证 80/0、release、37/37
package-build.json / package-build.log             最终 b7-build-release 输出（sourceHead=51ae34d, sourceDirty=false）
package-manifest.json  package-verify.txt          包清单与独立复核（hash 0 mismatch、禁项、R1–R3 marker）
e2e-summary.json                                    机器可读 E2E 汇总
e2e/b7/b7-e2e.json …                                 B7 包级 87/87 全原件
e2e/b2/run{1,2}/ … e2e/b3/round{1,2}/ … e2e/b4/round{1,2}/ … e2e/b5/round{1,2}/ … e2e/b6/round{1,2}/ …
```

## 7. 提交与清理

- R4 源码/脚本提交 `51ae34d`（rune-recon）：`display.rs` 3 处真实缺陷修复 + 9 个既有 E2E 脚本改动 + 6 个新脚本（r4 动作/runner）。
- 本报告及 `evidence/r4-release/**` 见同批证据提交（`git log -- deliverables/rune-prototype/evidence/r4-release`）。
- 工作区最终 `git status` 干净。
- 清理：`D:\rune-r4-install`（E2E 隔离）与 `D:\rune-b3|b4|b5|b6` 下本批新建的临时根均删（按 11:30 后 mtime）；`D:\rune-b7-release\_node-prod` 构建暂存已由脚本删除；未建时间备份目录；无遗留 rune/Host 进程。
- 未做的时间备份/旧包副本：无（旧包被原地覆盖）。
