# 明窗正式包重建与覆盖安装（界面修正 + 会话编辑/项目原地改名，sourceHead 65a8c1d）

- 日期：2026-12-23（Windows 本地时间 10:33–10:35 +08:00）
- 工作区：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/rune-recon`，分支 `rune-recon`
- 开工基线 HEAD：`65a8c1d08f29de521c84f9bfdbdde3d0b8773bc5`（`git status --short` 为空）
- 本单只做打包/安装/静态核对，未修改产品代码、测试、脚本或配置；未 push、未合 main、未动其它工作区/分支。
- **运行验证未做（owner 要求不自动弹窗），待 owner 手动打开验证。** 未通过快捷方式或任何方式启动 `明窗.exe` / 安装版 / 真实窗口，未杀任何进程，未接真机/串口/SSH，未截图。

## 一、正式包重建（b7-build-release.ps1）

命令：

```
powershell.exe -NoProfile -ExecutionPolicy Bypass -File deliverables\rune-prototype\scripts\b7-build-release.ps1
```

使用默认参数：`-OutRoot 'D:\rune-b7-release'`、`-TargetDir 'D:\rune-target'`、`-NodeRuntime 'D:\rune-b1-release\明窗 发布验证\runtime'`（构建前确认 `node.exe`、`LICENSE` 存在）。cargo release 编译成功（`Finished release profile [optimized] target(s) in 1m 02s`，49 warnings，均为既有 dead-code/unused 警告），`npm ci --omit=dev` 成功（`added 37 packages in 25s`），脚本整体 `seconds=112.234`，退出码 0。构建期间无 `明窗.exe` 运行；既有 DSH MCP proxy 进程（PID 33600/40636/7640）未触碰。`D:\rune-target` 未被锁定，未使用临时 target。

### b7-build.json（`D:\rune-b7-release\b7-build.json`）

| 字段 | 值 |
| --- | --- |
| `ok` | `true` |
| `sourceHead` | `65a8c1d08f29de521c84f9bfdbdde3d0b8773bc5` |
| `sourceDirty` | `false` |
| `exeSha256` | `bb3fa9d590a789e71e8924d5e1aa5d2bb0040eb1473b0f21b10a8dbf8b429d69` |
| `fileCount` | `1049` |
| `totalBytes` | `182730144` |
| `productionModules` | `19` |
| `nodeVersion` | `v24.15.0` |
| `nodeExeSha256` | `3331e1ffe19874215472217c5e94f5a0c6d8e18c4ac7111d3937aa0ad5e9b4a5` |
| `packageRoot` | `D:\rune-b7-release\明窗 0.4.0 正式包` |

### payload 内 `VERSION`

```
product=Skylight
version=0.4.0
sourceHead=65a8c1d08f29de521c84f9bfdbdde3d0b8773bc5
sourceDirty=False
builtAt=2026-12-23T10:33:55.0345557+08:00
nodeVersion=v24.15.0
nodeExeSha256=3331e1ffe19874215472217c5e94f5a0c6d8e18c4ac7111d3937aa0ad5e9b4a5
nodeLicenseSha256=8efdacdc1cfa3460aeb7fe98e3c54337b971d5da70e6eee292b73b981acb220c
```

`VERSION` SHA-256 = `f717aed3430d0d4c5a7f76be77cff0127bce847789262e72453c2ffbd7e9ceb7`（与安装目录一致）。

### package-manifest.json

- `sourceHead=65a8c1d08f29de521c84f9bfdbdde3d0b8773bc5`，`sourceDirty=false`
- `version=0.4.0`，`nodeVersion=v24.15.0`，`exeName=明窗.exe`
- `fileCount=1049`（`files` 条目数 1049），`totalBytes=182730144`
- 实际计数：包目录含 1050 个文件（payload 1045 个文件 + 4 个包级脚本/README + `package-manifest.json`，manifest 自身不计入条目）= `fileCount=1049`，一致。
- 目录内无 `_node-prod` staging 残留（`D:\rune-b7-release` 下仅有 `b7-build.json` 与 `明窗 0.4.0 正式包`）。

### exe 校验（`payload\明窗.exe`）

- SHA-256 = `bb3fa9d590a789e71e8924d5e1aa5d2bb0040eb1473b0f21b10a8dbf8b429d69`，与 `b7-build.json` 的 `exeSha256` 一致。
- PE 头核对（Python 解析 PE）：`e_lfanew=0x78`，PE 签名 `PE\0\0`，Machine `0x8664`（x64），Optional Header Magic `0x20b`（PE32+）；`Subsystem = 2`（Windows GUI，非控制台）。
- 内嵌图标核对：解析 `.rsrc` 段，`RT_GROUP_ICON`（id 1）含 7 帧，`RT_ICON` ids 1–7；逐帧与仓库 `build\icon.ico` 的 7 帧字节完全一致（尺寸 16/24/32/48/64/128/256，帧字节数 719/1155/1624/2437/3311/7000/14280，`ALL_MATCH=True`）。`build\icon.ico` 与 `payload\icon\icon.ico` SHA-256 均为 `e46ac652e93a88c25245727f95860c9f297913d0576568d6980c3729630085e4`。

### payload 代码与仓库 HEAD 一致性 / 新改动进包抽查

- `diff -r payload\host 仓库 host`、`diff -r payload\app 仓库 app`、`diff -r payload\mcp 仓库 mcp` 均为空；`scripts\serial-cli.mjs` 与仓库同名文件逐字节一致。
- 新改动进包确认（git blob 哈希仓库/payload 一致）：
  - `host/serial-session.js` = `7bd107c96bb662105018377d7633347760b3d563`（含 `configure()` 与 framing 变更时的受控重开 `reopen`，grep 命中 `configure`、`session/configure-failed`、`cannot reopen now`）
  - `host/serial-service.js` = `eb6a6c618842e16959a327b9ce338d82cf89ebb1`（含在线修改串口会话线路参数入口）
  - `host/serial-open-options.js` = `12e32b97d336d4139e99c80b3d9411775bb11bb7`（含 `serial.configure payload ...` 参数校验）
  - `host/drivers/serial-configure.js` = `4481fa554a8fce4746edb2d73914c9deba75143d`（新增驱动，`host/driver-catalog.js` 引用；顶层无 `host/serial-configure.js`，该文件不存在，configure 逻辑位于上述文件）
  - `host/driver-catalog.js` = `5642e99aec1096ffb09f14c5e37587463d5e066d`（含 `serial.configure` 壳入口注释/注册）
  - `host/project-registry.js` = `b18c0a378b7a28cda92a7a108a2d4a2d13f903ce`（含 `RENAME: 'projects.rename'`）
  - `host/project-actions.js` = `16348421ec6bcc6313c1779ed18f8e84f95bc853`（projects.rename 动作）
  - `host/actions.js` = `3261fd1931eb0c72845298f7b1e8e82b31deaf40`
  - `app/main.mjs` = `77cad080e4864e2c0c548583de26e5e8dee80c1f`
  - `mcp/proxy.mjs` = `2eeaab7da6e864e41ca6d2f770f42c063e0f3f06`
  - `scripts/serial-cli.mjs` = `9f1b2d21006377248b8cc8641fa48d6f92a08387`
- payload 顶层仅有 `app host icon mcp node_modules package.json runtime scripts VERSION 明窗.exe`，不含 `deliverables/`、`test/`、`docs/`、`.git` 等开发文件；无 `read-backpressure.js`、无 `electron`/`electron-builder`、无临时 staging 残留。
- `payload\node_modules` 顶层 19 个模块，无 `electron`/`electron-builder`。

## 二、覆盖安装到桌面

命令：

```
powershell.exe -NoProfile -ExecutionPolicy Bypass -File 'D:\rune-b7-release\明窗 0.4.0 正式包\install.ps1' -Target 'C:\Users\Administrator\AppData\Local\Programs\Skylight' -Force
```

安装输出（退出码 0）：

```json
{
    "ok":  true,
    "target":  "C:\\Users\\Administrator\\AppData\\Local\\Programs\\Skylight",
    "version":  "0.4.0",
    "backup":  "C:\\Users\\Administrator\\AppData\\Local\\Programs\\Skylight.rune-backup-20261223-103449",
    "shortcuts":  [
                      "C:\\Users\\Administrator\\Desktop\\明窗.lnk",
                      "C:\\Users\\Administrator\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\明窗.lnk"
                  ],
    "files":  1045,
    "manifest":  "C:\\Users\\Administrator\\AppData\\Local\\Programs\\Skylight\\install-manifest.json"
}
```

（安装时既有 DSH MCP proxy 进程在运行，但未导致 Move-Item/Copy-Item 失败，未触碰这些进程。）

### 备份与安装结果

- 新备份目录存在：`C:\Users\Administrator\AppData\Local\Programs\Skylight.rune-backup-20261223-103449`；其中旧 `VERSION`：`sourceHead=8513788582caa620f58f63438ba27e0ea78f54ab`、`sourceDirty=False`、`builtAt=2026-12-23T02:26:56.5660937+08:00`；旧 `明窗.exe` SHA-256 = `cb24824d63e559f46e062e9d26ab13a77c098c37f41c8eaf07a9ab8825111181`（与上一版 `b7-build.json` 一致）。
- 安装目录 `install-manifest.json`：`installedAt=2026-12-23T10:34:51.8008772+08:00`，`sourcePackage=D:\rune-b7-release\明窗 0.4.0 正式包`，`backup` 同上，`files=1045`。安装目录实际含 1046 个文件（1045 个 payload 文件 + `install-manifest.json`），与 manifest 相符。
- 安装目录 `VERSION`：`sourceHead=65a8c1d08f29de521c84f9bfdbdde3d0b8773bc5`、`sourceDirty=False`、`nodeVersion=v24.15.0`（SHA-256 `f717aed3430d0d4c5a7f76be77cff0127bce847789262e72453c2ffbd7e9ceb7`，与包内 `VERSION` 逐字节一致）。
- 安装目录 `明窗.exe` SHA-256 = `bb3fa9d590a789e71e8924d5e1aa5d2bb0040eb1473b0f21b10a8dbf8b429d69`，与 b7-build `exeSha256` 及包内 exe 一致；`runtime\node.exe` SHA-256 = `3331e1ffe19874215472217c5e94f5a0c6d8e18c4ac7111d3937aa0ad5e9b4a5` 一致。
- 安装目录与包内 payload 全目录逐文件对比（`diff -rq`）：`host`、`app`、`mcp`、`icon`、`scripts`、`runtime`、`node_modules`、`package.json` 全部一致；`host/serial-session.js`、`host/actions.js`、`host/project-actions.js`、`host/project-registry.js`、`app/main.mjs`、`mcp/proxy.mjs` 的 git blob 哈希与仓库 HEAD / 包内相同；`host/read-backpressure.js` 不存在。
- 快捷方式（WScript.Shell 解析）：
  - 桌面 `C:\Users\Administrator\Desktop\明窗.lnk` → TargetPath `C:\Users\Administrator\AppData\Local\Programs\Skylight\明窗.exe`，WorkingDirectory `C:\Users\Administrator\AppData\Local\Programs\Skylight`，IconLocation `C:\Users\Administrator\AppData\Local\Programs\Skylight\icon\icon.ico,0`。
  - 开始菜单 `C:\Users\Administrator\AppData\Roaming\Microsoft\Windows\Start Menu\Programs\明窗.lnk` 同上。

### 备份列表（均保留，未删除）

```
Skylight.rune-backup-20261222-095147
Skylight.rune-backup-20261222-104853
Skylight.rune-backup-20261222-110258
Skylight.rune-backup-20261222-125447
Skylight.rune-backup-20261222-150021
Skylight.rune-backup-20261222-155203
Skylight.rune-backup-20261222-164904
Skylight.rune-backup-20261223-022749
Skylight.rune-backup-20261223-103449  (本次新建)
```

## 三、未验证项与异常

- **运行验证未做（owner 要求不自动弹窗），待 owner 手动打开验证**：未启动 `明窗.exe` / 安装版 / 真实窗口，未做 health/RPC/关窗/发现文件检查。
- 未接真机/真实串口/SSH，未截图（按任务限制）。
- 无安装异常：`D:\rune-target` 未被锁，未使用临时 target；`_node-prod` staging 已由脚本清理；未强杀或触碰任何既有进程（DSH MCP proxy 仍为 PID 33600/40636/7640）；未留下本次启动的进程；工作树在提交前仅有本证据文件与 `perf-final/README.md` 改动。
