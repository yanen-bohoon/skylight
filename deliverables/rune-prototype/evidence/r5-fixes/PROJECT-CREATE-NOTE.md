
## 项目文件夹与「未分组」（2026-12-22）

相对旧版（无项目源文件夹概念）的**有意偏离**：新增持久化项目注册表与「创建项目」对话框，使单个注册项目可绑定 1–32 个本机绝对源文件夹，供 MCP 的 `project` 参数按路径复用项目键。

- 文案：树组头、归档分组、新建会话项目选项、分支末位与会话悬停卡统一显示「未分组」；仅清空未分类的清理文案保留「未分类」。空键与保留键 `uncategorized` 均归一为「未分组」，界面永不画原始 `uncategorized`。
- 注册表：数据根 `<SKYLIGHT_HOME>` / `%LOCALAPPDATA%\skylight` 下的 `projects.json`（与 SSH 档案同根、0600 原子写），字段 `{key, name, folders}`。显示名与键解耦；中文/空格名称生成稳定 slug + 序号键。会话/SSH 记录中已有 `projectKey` 只读合并展示，`uncategorized` 永不作为普通项目；旧档案不改写。
- 壳专用动作：`projects.list` / `projects.create` / `projects.delete` 仅经 `dispatchShell`（root + `client.kind=shell`），不属于冻结的公开 41 动作，也没有新增 MCP 工具。
- MCP 路径复用规则：绝对文件夹路径与注册项目源文件夹匹配时，优先级为「精确成员」>「输入位于项目文件夹内（最深匹配）」>「注册项目文件夹位于输入路径下（仅唯一项目）」；多项目歧义或无匹配时保持原字面值。MCP 仍要求与项目键匹配的有效项目级令牌，鉴权未放宽。

验证：`node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs`（37/37）；`test/project-registry.test.mjs`、`test/project-shell-mcp.test.mjs` 与相关 Host 套件；`cargo test --offline --target-dir D:\rune-target`（含 `projects` 纯逻辑、标签映射、解析与只读守卫测试）。
