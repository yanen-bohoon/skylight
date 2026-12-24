# 明窗 0.5.0 正式包（B7）

这是 Rune 前端的正式替代包（便携目录 + 安装脚本）。安装产物只包含 Rune 前端、Host、MCP/CLI
入口与随包 Node 运行时；**不包含**旧 Electron 前端（`shell/`、`client.js`、`client-src/`、
`node_modules/electron`）。

## 安装

在 PowerShell 中执行（目标目录必须为空或不存在；**不会覆盖**已有安装）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -Target 'D:\明窗 0.5.0'
```

可选参数：

- `-DesktopShortcutDir <目录>` / `-StartMenuShortcutDir <目录>`：把快捷方式放到指定目录（默认桌面与开始菜单）。
- `-NoShortcuts`：不创建快捷方式。
- `-Force`：目标目录非空时，先把旧目录整体移动到 `<目标>.rune-backup-<时间戳>`，再安装本版；这是回滚的前提。

安装脚本会在目标目录写入 `install-manifest.json`（版本、文件数、快捷方式、旧版备份路径）。

## 启动

双击快捷方式或直接运行安装目录下的 `明窗.exe`。正常入口就是 Rune，无任何开关；Host 由随包
`runtime\node.exe` 拉起（`app\main.mjs --shell=never`）。数据根沿用 Skylight 既有存储：
`%LOCALAPPDATA%\skylight`（或 `SKYLIGHT_HOME`）。

## 卸载

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1 -Target 'D:\明窗 0.5.0'
```

卸载会删除安装目录与 `install-manifest.json` 记录的快捷方式；**不删除**用户数据目录。
如确认不再需要旧版备份，可加 `-PurgeBackup`。

## 回滚到旧版

用 `-Force` 安装时，旧版本被整体保留在 `<目标>.rune-backup-<时间戳>`。回滚：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\rollback.ps1 -Target 'D:\明窗 0.5.0'
```

脚本会删除当前安装目录与快捷方式，并把旧版备份移回目标目录。也可用 `-Backup <备份目录>`
指定备份。

## 边界

- 不修改用户既有安装；本包只安装到显式指定的目标目录。
- 不触碰 `%APPDATA%\Skylight`（旧 Electron 渲染层数据）；旧版设置与历史保持原样，便于回滚。
- Host 数据（SSH 档案、日志、归档、审计）仍在原存储根，由 Rune 通过同一 Host 无损读取。
