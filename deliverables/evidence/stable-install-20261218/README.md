# stable-install-20261218 证据索引

安装/打包记录正文：`../../../U-Skylight稳定版打包安装记录.md`

| 目录/文件 | 说明 |
|---|---|
| `01-frozen-baseline.txt` | 冻结提交 `af059f4`、产品 diff 为空、源码哈希、工作区初始 `f50b2bc` 偏差与快进记录 |
| `02-build/npm-ci-windows-first.*` | 首次 Windows `npm ci` 日志（exit 0，42.6 s） |
| `02-build/npm-ci-windows-second-after-wsl.*` | 跑完 WSL 口径测试后还原 Windows 依赖的 `npm ci` 日志（npm 日志完整；包装层句柄挂起，退出码未捕获，见正文 §2.2） |
| `02-build/npm-dist-win.log` | `npm run dist:win` 完整日志（exit 0，105.8 s） |
| `02-build/artifacts-hashes.txt` | 安装包/`Skylight.exe`/`app.asar`/blockmap 大小与 SHA256、VersionInfo、D: 复制校验 |
| `02-build/asar-check.json` | asar 机器可读核对（身份、关键文件哈希、禁止内容，verdict=CLEAN） |
| `02-build/asar-entries.txt` | asar 955 条目完整清单 |
| `03-tests/summary.md` | 权威口径与 Windows 原生补充轮的逐条对账/归因 |
| `03-tests/npm-test-baseline-config-wsl.log` | 权威口径全量日志（WSL Node + Windows electron，1872/1855/7/10） |
| `03-tests/npm-test-baseline-config-wsl.summary.txt` | 权威口径计数 |
| `03-tests/npm-test-windows-native.log` | Windows 原生 Node 补充轮全量日志（1872/1858/8/6） |
| `04-backup/backup.txt` | 备份执行、源/目标计数、关键文件哈希比对、清单生成 |
| `04-backup/old-state-and-installer-search.txt` | 覆盖前旧版身份、用户数据顶层、旧安装包搜索、卸载注册表项 |
| `04-backup/manifest-app-sha256.txt` | 旧应用目录 418 文件逐文件 SHA256 |
| `04-backup/manifest-userdata-roaming-sha256.txt` | 旧用户数据 82 文件逐文件 SHA256 |
| `04-backup/backup-location-and-hashes.txt` | D: 备份位置、清单哈希、旧安装包缺失说明、回退步骤 |
| `05-install/install.txt` | 安装前检查、静默安装 exit 0/25,136 ms、安装后哈希/版本/快捷方式/注册表/真实数据 diff |
| `06-smoke/smoke.txt` | 隔离冒烟主日志（窗口/进程树/发现/health/MCP/CDP/优雅关窗/真实数据/PID） |
| `06-smoke/smoke-ui-config-proof.txt` | 第二轮 UI 配置读取复跑（设置面板截图路径、关窗 307 ms/exit 0、真实数据 diff 0） |
| `06-smoke/cdp-main-renderer.json` | 渲染层 localStorage/设置/设备/历史读取结果 |
| `06-smoke/cdp-ui-result.json` | 设置面板与设备抽屉的 CDP 结果（设备抽屉点击早于 load 未生效；设置面板为有效证据） |
| `06-smoke/mcp-summary.txt`、`mcp-initialize-response.json`、`mcp-tools-list-response.json` | MCP initialize/tools-list HTTP 200、12 工具、令牌脱敏 |
| `06-smoke/smoke-window-main.png` | 主窗口截图（深色界面，品牌字标 `DSH PANE` 为冻结源码既定实现） |
| `06-smoke/smoke-window-settings.png` | 设置面板截图（深色选中、时间戳开启、日志上限等来自复制 profile） |
| `07-realdata/realdata-*.txt` | 真实用户数据/`~/.dsh` 安装与冒烟前后的顶层及 storages 全量清单；storages 三份 sha256 相同 |
| `08-processes/pid-sets.txt` | DSH/Orca PID 集合、串口/SSH 进程检查、文件系统快照与全程不变结论 |

说明：`06-smoke/smoke-window-devices.png`（第二轮早期点击设备抽屉时的空白/加载中截图）未纳入证据，
避免误读；设备记录证据使用 `cdp-main-renderer.json`（COM20/COM19）与设置面板截图。
`06-smoke/smoke-ui-config-proof.txt` 的 `CDP-UI-OUTPUT` 行是 PowerShell 控制台编码造成的显示性乱码，
权威 UTF-8 结果以同目录 `cdp-ui-result.json` 与 `smoke-window-settings.png` 为准（截图显示深色选中、
时间戳开启，与 profile 存储值一致）。

本目录全部文件的大小与 SHA256 见 `SHA256SUMS.txt`。
