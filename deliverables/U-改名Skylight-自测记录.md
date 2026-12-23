# U-改名 Skylight（item 83 第二步）· 自测记录

- 日期：2026-12-16
- 分支：`yanen-bohoon/glaucus`
- 基线：`main` = `ed55601`（`docs(review): item 83 DSH 插件入口退役红线评审报告`），`git merge-base main HEAD` = `ed55601`（提交前）
- 结论：**通过**。对外可见身份已统一为 **Skylight（明窗）**；launcher 偏好与 Electron userData 首次启动自动迁移且失败不阻断；N-1 变异红证有效；N-2/N-4/N-5 已修正；全量测试总数与红名单符合基线。

## 一、改名映射表（旧 → 新）

### 1. 显示层与产品身份

| 位置 | 旧 | 新 |
|---|---|---|
| `shell/main.mjs` `PRODUCT_NAME` | `dsh-pane` | `Skylight` |
| `shell/main.mjs` `APP_USER_MODEL_ID` | `local.dsh-pane` | `local.skylight` |
| `shell/window.html` `<title>` | `dsh-pane` | `Skylight` |
| `app/lock.mjs` 注释示例 | `dsh-pane.exe` | `Skylight.exe` |
| `client-src/lib/i18n.js` `zh/en.panel`、`title` | `dsh-pane` | `Skylight` |
| `client-src/lib/no-model.js` AI 摘要标题 / 无会话提示 | `dsh-pane AI Summary` / `…in dsh-pane first.` | `Skylight AI Summary` / `…in Skylight first.` |
| `client-src/model/serial-log-model.js` AI 摘要标题 / 无会话提示 | `dsh-pane AI Summary` / `…in dsh-pane first.` | `Skylight AI Summary` / `…in Skylight first.` |
| `locale/en.json`、`locale/zh.json` `meta.title` / `meta.description` | `dsh-pane` / DSH 定位描述 | `Skylight` / 独立设备工作台描述 |
| `scripts/serial-cli.mjs` 启动提示 | `Agent 想用串口插件（…）` | `Agent 想用 Skylight（…）` |
| `scripts/smoke-shell.mjs`、`scripts/u40-live-evidence.mjs`、`scripts/u36/capture/*` 标题 | `dsh-pane` | `Skylight` / `Skylight · U36 截图驱动` |
| `README.md` 标题与定位 | `dsh-pane` / DSH 插件形态 | `Skylight（明窗）` / 独立设备工作台 + 内置 MCP 服务器 |

### 2. 包与安装身份

| 位置 | 旧 | 新 |
|---|---|---|
| `package.json` `name`、`package-lock.json` 顶层与 `packages[""].name` | `@local/dsh-serial-log` | `@local/skylight` |
| `package.json` `productName`、`build.productName` | `dsh-pane` | `Skylight` |
| `package.json` `build.appId` | `local.dsh-pane` | `local.skylight` |
| `package.json` `build.nsis.shortcutName` | `dsh-pane` | `Skylight` |
| `package.json` `description` | DSH 插件描述 | `Skylight（明窗）: observable, interruptible, replayable and interceptable serial and SSH device workbench with a built-in MCP server.` |
| `client.js` 非生成区入口 id | `@local/dsh-serial-log` | `@local/skylight` |
| `client-src/lib/ui-runtime.js` `TAB_ID`（并重建进 `client.js`） | `@local/dsh-serial-log/serial-log` | `@local/skylight/serial-log` |

`repository.url` 保持 `https://github.com/yanen-bohoon/dsh-pane.git` 不变（远程仓库改名待 owner）。

### 3. MCP 身份

| 位置 | 旧 | 新 |
|---|---|---|
| `host/mcp-face.js` `SERVER_INFO.name` | `dsh-pane-serial` | `skylight`（`version` 仍为 `0.3.0`） |
| `README.md` MCP 接入指南入口名 | — | `skylight`（Claude Code `.mcp.json`、Codex `config.toml`、Cursor `.cursor/mcp.json` 示例；`node` + `mcp/proxy.mjs` + `--agent-name`；说明每次工具调用必须显式传 `project`） |

### 4. 运行时路径、管道与接头

| 位置 | 旧 | 新 |
|---|---|---|
| `app/announce.mjs` `HOST_DIRECTORY_NAME` | `io-workbench`（`%LOCALAPPDATA%\io-workbench\`） | `skylight`（`%LOCALAPPDATA%\skylight\`） |
| `app/announce.mjs` `pipePathFor` | `\\.\pipe\io-workbench.<hash>` / `io-workbench.<hash>.sock` | `\\.\pipe\skylight.<hash>` / `skylight.<hash>.sock` |
| `app/announce.mjs`、`host/serial-cli-bridge.js` `resolveStableDiscoveryDirectory` | `dsh-serial-log` | `skylight-cli` |
| `host/serial-cli-bridge.js` 过渡老位置文件名 | `%TEMP%\dsh-serial-log-cli.json` | `%TEMP%\skylight-cli.json` |
| `scripts/serial-cli.mjs` `DISCOVERY_NAME` | `dsh-serial-log-cli.json` | `skylight-cli.json` |
| `app/migrate.mjs` `resolveLauncherPrefsFile` | `%LOCALAPPDATA%\dsh-serial-log\launcher.json` / `~/.dsh-serial-log/launcher.json` | `%LOCALAPPDATA%\skylight-cli\launcher.json` / `~/.skylight-cli/launcher.json` |
| `scripts/u36/capture/*`、`test/*`、`README.md` 对应路径断言与说明 | 旧路径 | 新路径（迁移说明保留旧路径） |

### 5. 环境变量

| 旧 | 新 | 说明 |
|---|---|---|
| `IO_WORKBENCH_HOME` | `SKYLIGHT_HOME` | 新名优先；旧名仅在 `SKYLIGHT_HOME` 未设置/空白时兼容回退（`app/announce.mjs` 注释写明原因） |
| `DSH_IO_WORKBENCH_ALLOWED_PROJECTS` | `SKYLIGHT_ALLOWED_PROJECTS` | 新名优先；旧名仅在新名未设置时兼容回退（`mcp/proxy.mjs`） |

### 6. 内部协议键与 IPC

| 位置 | 旧 | 新 |
|---|---|---|
| `host/protocol.js` `TOKEN_HEADER`（并重建进 `client.js`） | `x-io-workbench-token` | `x-skylight-token` |
| `shell/main.mjs`、`shell/preload-kernel.mjs`、`client.js` IPC 通道 | `io-workbench:window` / `:window-command` / `:titlebar-theme` / `:host-failed` / `:rpc` / `:events` / `:events-query` / `:subscribe` / `:stream:*` / `:host` | `skylight:*` 同名通道 |
| `shell/preload.mjs` 暴露对象 | `window.ioWorkbench` | `window.skylight`（唯一暴露处） |
| `client-src/*`（`lib/transport.js`、`ui/*`、`lib/ssh-terminal-viewport-constants.js` 等）与 `client.js` 读取的接缝 | `window.ioWorkbench` | `window.skylight` |
| `scripts/build-client.mjs` 生成的加载器与 `scripts/u36/capture/*` | `window.ioWorkbench` / `io-workbench:*` | `window.skylight` / `skylight:*` |

### 7. 文档

| 文件 | 改动 |
|---|---|
| `README.md` | 改为独立产品 README：标题 `Skylight（明窗）`；定位为独立设备工作台（串口 + SSH，人与 AI 看同一条字节流，内置 MCP 服务器）；删除整个「DSH 插件形态（保留）」章节及 DSH 插件定位表述；安装/启动写成独立主机 + 桌面壳（`npm start` 窗口标题 Skylight）；新增「MCP 接入指南」；配置与数据路径更新为新名；如实记录 `~/.dsh/storages/io-workbench/` 仍在旧位置；状态行测试数更新为 1649 |
| `CONTEXT.md` | 领域词汇产品名与路径同步为 Skylight / 新目录 |
| `docs/ARCHITECTURE.md` | 环境变量机械同步为 `SKYLIGHT_ALLOWED_PROJECTS`（注明旧名兼容回退） |
| `docs/agents/domain.md` | 包名 `@local/skylight`、独立设备工作台定位、壳入口与宿主入口同步 |
| `docs/DETAIL.md` | 产品名、定位与 DSH 插件入口表述机械同步（旧插件入口标注已退役），保留 manifest 断言所需关键词 |
| `docs/` 历史验收/验证记录 | 未改动 |

## 二、保留的旧键（及原因）

| 旧键 / 旧值 | 位置 | 保留原因 |
|---|---|---|
| `x-serial-log-token` | `host/serial-cli-bridge.js` `DEFAULT_TOKEN_HEADER` | 旧 CLI 鉴权协议兼容，改它需要双端迁移且外部不可见 |
| `io-workbench-default` | `app/migrate.mjs` `LEGACY_PROJECT_KEY`、`host/project-scope.js`、`host/rpc.js`、测试 | 已落盘项目键的迁移旧值，必须保留以完成幂等迁移 |
| `io-workbench-ssh-secret-v1` | `host/ssh-storage.js` | 已落盘 SSH 凭据格式版本 |
| `io-workbench:` SSH 公钥注释 | `host/ssh-bootstrap-service.js` | 已写入 `authorized_keys` 的旧注释格式 |
| `~/.ssh/authorized_keys.io-workbench.$$` 临时文件名 | `host/ssh-bootstrap-service.js` | 旧授权文件临时命名，改它需迁移脚本 |
| `io-workbench-${keyId}` / `io-workbench` 密钥作用域 | `host/ssh-key-store.js`、`host/ssh-storage.js` `DEFAULT_SECRET_SCOPE` | 已落盘托管密钥 id 与凭据作用域 |
| `dsh.serial-log.*` localStorage 键 | `client-src/ui/tree.js` 等、`client.js`、测试 | 浏览器 localStorage 旧数据键；迁移 userData 后必须继续可读 |
| `io-workbench.shell.*` localStorage 键 | `client-src/ui/tree.js`、`shell/host.mjs`、`shell/theme.js`、`client.js`、测试 | 同上（外观、侧栏宽度/折叠、树展开/搜索/排序状态） |
| `data-dsh-serial-log-header` | `client.js` 非生成区 | 内部 DOM 标记属性，外部不可见 |
| `DSH_SERIAL_*`（含 `DSH_SERIAL_RAW_ENABLED`、`DSH_SERIAL_LAUNCHER_PREFS`、`DSH_SERIAL_CLI_*` 等） | 主机/CLI/测试 | 内部旧环境变量，非本卡改名范围 |
| `DSH_AGENT_NAME`、`DSH_RPC_CHANNEL` | MCP 代理/主机 | 内部旧环境变量，非本卡改名范围 |
| `IO_WORKBENCH_HOME` | `app/announce.mjs` | 新名 `SKYLIGHT_HOME` 的兼容回退 |
| `DSH_IO_WORKBENCH_ALLOWED_PROJECTS` | `mcp/proxy.mjs` | 新名 `SKYLIGHT_ALLOWED_PROJECTS` 的兼容回退 |
| `DSH_IO_WORKBENCH_PROJECT` | `mcp/proxy.mjs` | 旧配置来源已忽略（保留告警/忽略测试语义） |
| `IO_WORKBENCH_SHELL_SPAWN` | `app/main.mjs`、壳启动与测试 | 内部壳启动开关旧键 |
| `DSH_HOME`、`~/.dsh/storages/io-workbench/` | `host/ssh-storage.js`、`host/log-archive.js` 等 | 存储根迁出 `.dsh` 属后续卡片，本卡禁止改存储根路径与 `DSH_HOME` 语义 |
| `APP_NAME = 'DeepSeek Harness'` | `scripts/serial-cli.mjs` | CLI host 切换属后续卡片 |
| `repository.url` / GitHub 远程 | `package.json` | 远程仓库改名待 owner，本卡禁止改 |
| 内部全局 `window.__ioWorkbench*`、`window.ioWorkbenchEntries`、`window.ioWorkbenchShell`、`window.ioWorkbenchShellTheme`、`window.requireForIoWorkbench` | `shell/host.mjs`、`shell/theme.js`、`client.js`、`scripts/build-client.mjs` | 内部对象名，外部不可见；本次只改 preload 暴露的 `window.skylight` |
| 测试/截图夹具中的 `dsh-io-workbench`、`io-workbench-default`、`io-workbench-shell` 等 | `test/*`、`scripts/u36/capture/*` | 夹具数据与旧键断言，不代表对外身份 |

## 三、首次启动迁移行为与测试

### 3.1 CLI launcher 偏好（`launcher.json`）

- 实现：`app/migrate.mjs` 导出 `resolveLauncherPrefsFile`、`resolveLegacyLauncherPrefsFile`、`migrateLauncherPrefs`。
- 路径：Windows 新 `%LOCALAPPDATA%\skylight-cli\launcher.json`、旧 `%LOCALAPPDATA%\dsh-serial-log\launcher.json`；其它平台新 `~/.skylight-cli/launcher.json`、旧 `~/.dsh-serial-log/launcher.json`。
- 行为：新文件已存在 → 跳过不覆盖（`skipped-new-exists`）；旧文件不存在 → 跳过（`absent`）；否则先递归建父目录再 rename 移动（`moved`）；rename 失败 → 退化为复制并保留旧文件、记录告警（`copied`）；stat/复制失败 → 记录告警返回 `failed`，**永不抛出、不阻断启动**。旧目录里的 `cli-*.json` 是临时接头文件，不迁移。
- 调用点：
  - `app/main.mjs` `createMainHost`：在 `migrate` 之后、`// ② 锁` 之前调用 `launcherMigration({ env, warn })`；异常捕获后只告警继续启动；测试可注入 `launcherMigration: null`。
  - `scripts/serial-cli.mjs`：`main()` 开头 `await migrateLauncherPrefsOnce()`，在解析参数/读取偏好前调用同一份 `migrateLauncherPrefs`；设置 `DSH_SERIAL_LAUNCHER_PREFS` 覆盖时跳过；失败只告警。
- 单测：`test/skylight-migration.test.mjs` 中 8 条（路径 1、运行时路径/管道/接头目录 1、环境变量 1、迁移移动/跳过/旧缺失/rename 退化复制/copy 失败告警等）。
- 旧 `%LOCALAPPDATA%\io-workbench\`：只含瞬态发现文件，不迁移（旧目录保留不删）。

### 3.2 Electron userData

- 实现：`shell/main.mjs` 导出 `migrateUserDataDirectory({ appData, oldName = 'dsh-pane', newName = PRODUCT_NAME, fs, warn })`。
- 调用：`createElectronShell` 中 `app.setName(PRODUCT_NAME)` 之后、`app.whenReady()` 之前；`app.getPath('appData')` 存在时调用，异常捕获只告警继续启动。
- 行为：新目录已存在 → 跳过不覆盖（`skipped-new-exists`）；旧目录不存在 → 跳过（`absent`）；旧存在新不存在 → 整目录 rename 移动（`moved`，`%APPDATA%\dsh-pane` → `%APPDATA%\Skylight`，其它平台 `appData/dsh-pane` → `appData/Skylight`）；rename 抛错（如 EBUSY/EXDEV）→ 告警并继续（`failed`），**不抛出、不阻断启动**；无效参数 → `skipped-invalid` 并告警。
- localStorage 键名不变（`dsh.serial-log.*`、`io-workbench.shell.*`），迁移后旧数据直接可用。
- 单测：`test/skylight-migration.test.mjs` 5 条（移动成功含真实文件与幂等跳过 / 新目录已存在跳过 / 旧目录不存在跳过 / rename 抛错仅告警不阻断 / 无效 appData 告警跳过）。

### 3.3 迁移单测执行结果

```
node --test --test-isolation=none test/skylight-migration.test.mjs test/mcp-proxy.test.mjs test/manifest.test.mjs test/preload-seam.test.mjs test/host-entry.test.mjs test/client-registry.test.mjs
55 tests, 55 pass, 0 fail
```

（其中 `test/skylight-migration.test.mjs` 13 例全部通过。）

## 四、红线非阻塞项与 N-1 变异红证

### N-1 断言组

`test/manifest.test.mjs` 新增 `已删旧插件入口不得回流`：

- `package.json` 无 `dsh` 段、无 `exports["."]`；`files` 与 `build.files` 不含 `index.js` / `cordis.patch.yml`；
- 仓库根无 `index.js` / `cordis.patch.yml`；
- `.gitattributes` 无 `cordis` 行；
- `host/agent-tool.js`、`host/flash-tool.js`、`host/session-tool.js`、`host/ssh-tool.js` 不导出 `registerSerialLogTool|registerSerialFlashTool|registerSerialSessionTool|registerSshTerminalTool`，也不导出任何 `register*`。

**变异红证**：

1. 临时在 `host/agent-tool.js` 末尾追加 `export function registerSerialLogTool() {}`；
2. 执行 `node --test --test-isolation=none test/manifest.test.mjs` → 退出码 1，`tests 5 / pass 4 / fail 1`，失败断言：
   `AssertionError [ERR_ASSERTION]: host/agent-tool.js 不得再导出 registerSerialLogTool`（`test/manifest.test.mjs:127`）；
3. 删除该追加行回滚；`git diff --exit-code -- host/agent-tool.js` 退出码 0（工作树与暂存一致）；复跑 `test/manifest.test.mjs` → `5 pass, 0 fail`。

### N-2

`deliverables/U-DSH插件退役-自测记录.md` §5.4 的 grep 模式改为真实函数名：

```
registerSerialLogTool|registerSerialFlashTool|registerSerialSessionTool|registerSshTerminalTool
```

对应命中结论改为这四个名字 **0 命中**（注册接线段已清零）。

### N-4

删除 `test/host-rpc.test.mjs:6-7` 残留的 `DSH_SERIAL_CLI_DISCOVERY_FILE` 环境变量赋值与进程退出处理。

### N-5

`deliverables/U-DSH插件退役-自测记录.md` §2.2 端点列修正：

- `test/operation-result.test.mjs`：`ssh/terminal/input`（只调用这三类）；
- `test/close-timeout-copy.test.mjs`：`session/open`、`session/close`、`serialLog/session/list`（`:163` 路由 mock）。

## 五、全量测试

环境说明：本机是 WSL worktree，`.git` 文件指向 Windows 路径，直接 `npm test` 时 `test/encoding.test.mjs` 的 `git` 子进程会退出 128；与 Windows 宿主等价的执行方式是把 `GIT_DIR` / `GIT_WORK_TREE` 指向该 worktree 的 gitdir 与工作树。以下最终全量结果在该环境下取得。另：首次全量暴露 `shell/host.mjs` 误改内部全局 `window.ioWorkbenchShell` 导致 7 条挂载测试失败，恢复内部键名后复跑通过（未改变外部 `window.skylight`）。

执行命令：

```
GIT_DIR=/mnt/c/Users/Administrator/Documents/projects/dsh-io-workbench/.git/worktrees/glaucus \
GIT_WORK_TREE=/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/glaucus \
npm test
```

结果：

| 项 | 改名前基线（卡片） | 改名后 |
|---|---:|---:|
| 总测试数 | 1634 | **1649**（+15：迁移 13 + MCP 旧名回退 1 + N-1 断言组 1） |
| 通过 | — | **1629** |
| 失败 | 10（环境基线） | **10** |
| 跳过 | — | 10（1 条真实子进程用例 + 5 条 Linux 无命名管道用例 + 4 条 `@real-device`/`@real-ssh` 用例） |

失败名单（与基线 10 条完全一致）：

| 文件 | 例数 | 失败用例 |
|---|---:|---|
| `test/ensure-electron.test.mjs` | 4 | 版本一致 + 二进制在 → 不调用安装；dist/version 缺失但包版本对；已装 45.7.0 / 固定 44.12.2；重装后版本仍不对 |
| `test/host-composition.test.mjs` | 2 | `composition: every registered action reaches a real dependency (no *-unavailable)`；`composition: profiles, guard and log settings are real files, not placeholders` |
| `test/intermittent-tools.test.mjs` | 1 | `serial_session open forwards presence options and permits an intermittent open without portPath` |
| `test/serial-cli-launcher.test.mjs` | 2 | `serial-cli unit: 启动宿主用的环境把 TEMP/TMP 还原成稳定目录`；`serial-cli host: 启动宿主时传给它的 TEMP/TMP 是稳定目录，不是会话私有 temp` |
| `test/ssh-profile-client.test.mjs` | 1 | `the SSH draft card offers managed/external/legacy modes and selecting a profile fills the connection fields` |

### 其他验证

- `node scripts/build-client.mjs`：`client.js generated regions already up to date`（改完 `client-src` 后已重建，`client.js` 与 `client-src` 无漂移）。
- 所有改动 `.js` / `.mjs` 通过 `node --check`；`package.json`、`package-lock.json`、`locale/*.json` 通过 JSON 解析。
- `test/encoding.test.mjs` + `test/manifest.test.mjs`（带上述 git 环境）：11 例全部通过。

## 六、残留旧名扫描

命令：

```
git grep -nE 'dsh-pane|dsh-io-workbench|@local/dsh-serial-log|io-workbench' -- ':!deliverables' ':!docs' ':!package-lock.json'
```

结果：**151 行**，逐类说明（无意外残留）：

| 类别 | 行数 | 位置 | 说明 |
|---|---:|---|---|
| 测试夹具与旧键断言 | 81 | `test/*.test.mjs`、`test/client-harness.mjs`、`test/architecture.test.mjs` | `io-workbench-default` 旧项目键、`dsh-io-workbench` 夹具项目名、`io-workbench.shell.*` 键断言、`~/.dsh/storages/io-workbench` 路径、迁移测试旧 `dsh-pane` / `dsh-serial-log` 路径、`io-workbench` 密钥作用域/测试向量 |
| U36 截图驱动夹具 | 36 | `scripts/u36/capture/scenarios.mjs`、`scripted-host.mjs` | 夹具 `projectKey/project: 'dsh-io-workbench'` 与 localStorage 种子键 |
| 文档迁移说明/旧键说明 | 5 | `README.md`、`CONTEXT.md` | 迁移来源旧路径、旧 localStorage 键、存储根 `~/.dsh/storages/io-workbench/`、旧项目键说明 |
| 内部 localStorage 键 | 7 | `client-src/ui/tree.js`（3）、`client.js`（4，含注释） | `io-workbench.shell.*` 保留键 |
| Electron userData 迁移旧名 | 3 | `shell/main.mjs` | 注释、默认参数、调用处 `oldName: 'dsh-pane'` |
| SSH 旧凭据/授权格式 | 10 | `host/ssh-bootstrap-service.js`（4）、`host/ssh-storage.js`（4）、`host/ssh-key-store.js`（2） | `io-workbench:` 公钥注释、`authorized_keys.io-workbench.$$`、`io-workbench-ssh-secret-v1`、`DEFAULT_SECRET_SCOPE`、`io-workbench-${keyId}`、存储根 `~/.dsh/storages/io-workbench/ssh` |
| 旧项目键迁移常量/注释 | 4 | `app/migrate.mjs`（2）、`host/project-scope.js`、`host/rpc.js` | `io-workbench-default` 迁移旧值 |
| 存储根注释 | 1 | `host/log-archive.js` | `.../io-workbench/logs` |
| 内部 localStorage 键（壳） | 3 | `shell/host.mjs`（2）、`shell/theme.js`（1） | `io-workbench.shell.*` |
| 远程仓库 URL | 1 | `package.json` | `repository.url` 未改（待 owner） |

补充检查 `dsh-serial-log`（不在指定正则内）：剩余仅旧迁移路径（`app/migrate.mjs`、`scripts/serial-cli.mjs`、`README.md`、迁移测试）与 `client.js` 内部 DOM 标记 `data-dsh-serial-log-header`，均为保留项。`io-workbench:` 仅剩 SSH 公钥注释三处。`io-workbench:*` IPC 通道已清零。

## 七、后续事项（本卡未做）

1. 存储根从 `~/.dsh/storages/io-workbench/` 迁出（`$DSH_HOME` 语义与现有数据迁移需单独卡片）。
2. CLI host 切换（`scripts/serial-cli.mjs` 的 `APP_NAME = 'DeepSeek Harness'` 与 `host open` 当前依赖 DSH 桌面端的限制）。
3. 远程仓库改名（`package.json` `repository.url` 与 GitHub 远程）待 owner 确认。
4. 打包分支需要 rebase 到改名后的主线，并移除 `index.js` 与旧名字（本卡未触碰打包分支）。
5. N-3（26 个死 RPC 端点清理）不在本卡范围。
