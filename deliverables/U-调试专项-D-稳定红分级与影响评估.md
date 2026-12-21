# 候选版稳定失败分级与链路复测

基线 main 7242901，Windows，Node 24.15.0，DSH_REAL_SERIAL_PORT=COM_DOES_NOT_EXIST。五个文件用 node --test 联跑复现 115/120。两项迁移回归保护缺口已在 e1cebdf 修复，只改测试。其余三项独立跟踪。五项均未发现需要改动产品的证据。本次没有跑全量、安装升级、版本降级或硬件验证，不能据此宣布候选版全绿。

## 高优先级，启动迁移与数据回滚

| 用例 | 失败机制与影响 | 修复与证据 |
| --- | --- | --- |
| skylight-migration:611 | shell/userdata-migration.mjs:147–192 在目标空壳被占用后用 join 逐项合并。测试用正斜线匹配源路径，在 Windows 漏过第二次搬移，正常返回 moved。此前未覆盖启动迁移中途拒绝访问时用户偏好和本地存储的回滚。 | 改用 sep。先让空壳改名报 EPERM，再让第二项报 EACCES。现在命中两次，返回 failed 并告警一次，旧 Preferences 和 LevelDB 内容完整，新目录只剩原缓存，无备份残留。 |
| storage-root-migration:1196 | platform 参数无法改变宿主文件系统权限。0555 未拦住死锁退役，随后模拟跨卷正常 copied。app/migrate.mjs:531–533、631–635 用独立的 nodeRename 退役锁，数据 rename 钩子不控制它。原用例漏验启动清锁失败时对旧档案和日志的保护。 | 在本测试进程只对锁到 stale 路径的 rename 注入 EACCES，finally 恢复内置绑定。SSH 和 logs 均 failed，告警且不抛出，旧文件内容不变，目标只留原锁，无完成标记，无需撤回数据。主机启动集成也覆盖失败后继续启动。 |

两个迁移文件与 architecture.test.mjs 联跑，首轮 114/115（见下文祖先目录），随后连续三轮 115/115。修后原五文件联跑先 116/120（另有并发锁波动），再 117/120，仅余下表三项。

## 低风险，独立跟踪

三项均未涉及启动或迁移写入，也没有改变用户数据和回滚行为。用 node:module 的 registerHooks 仅在内存调整下列三个测试文件，36/36 通过。仓库保留原断言，以下措施待独立提交。

| 用例 | 原因、影响和复核方式 |
| --- | --- |
| encoding:156 | 第 63 行将所有跟踪路径展开到 argv，Windows spawnSync 在 Git 启动前报 ENAMETOOLONG。影响仓库属性守卫。用 check-attr -z --stdin 和 NUL 分隔输入重跑原属性断言通过（当时 git ls-files 共 2934 项）。落地时兼顾禁用管道的沙箱。 |
| host-composition:161 | 第 220 行只给项目令牌，params 为空。host/actions.js:2161 要求 MCP 同时提交匹配的 projectKey，代理 mcp/proxy.mjs 将 project 映射到提示。拒绝发生在列会话前。补 C:/work/a 后通过，后续应同时保留缺提示拒绝的负例。 |
| intermittent-tools:95 | 假服务收到的 open 参数多出 host/session-tool.js:324、356–359 传递的 agent 和 scope。空执行上下文对应 dsh、project、uncategorized、dshSessionId 为 null。补全预期后通过，waiting-device 断言不变。保留作用域检查。 |

## 波动项，保持开放

以下六个 test/*.test.mjs 用 node --test 一起运行三轮，每轮 43/43，无跳过。

- shell-smoke、shell-launch、shell-window-show。真 Electron 标题均为 Skylight，冒烟用例分别约 9.36、6.47、8.58 秒。scripts/smoke-shell.mjs:69–82、154–170 通过 PowerShell 轮询 MainWindowTitle，查询异常也返回空串。原 45 秒空标题更倾向探测或启动时序，无法排除壳未显示。影响启动可见性，未见迁移、数据写坏或回滚失败证据。再现时分别记录查询异常、进程存活、主机发现文件和窗口显示事件，不能只放宽超时。
- source-backpressure、dropped-ledger、stream-backpressure。第 1071 行用例模拟 5 Mbaud、恢复后 150 ms 不交货，按墙钟每约 5 ms 补发。告警可能先于补发，假驱动计数只含已投递量。host/serial-session.js:1391 起按速率和时间估算，再扣已读和余量。原 125238 对 87808 B 超过 25% 容差，倾向采样时序，缺当次速率和补发时间，不能排除估算偏高。影响运行期丢失告警、账本和 raw 缺口偏移，未证明额外数据丢失，不涉及启动迁移或回滚。后续用同一可控时钟对齐告警与设备到达量并核对偏移，保留容差。

### 复测中新见的两项波动

storage-root-migration 用 --test-name-pattern='ancestor storage|the migration lock keeps' 重复十轮。

- 第 833 行非重叠祖先目录 10/10 通过。首次联跑只保留失败名，具体断言未捕获，原因未决。再现需保留迁移状态、告警、源目标内容与标记，启动迁移风险仍需关注。
- 第 1044 行并发锁 9/10 通过。复现时第 1116 行 A.logs 得到 completed-by-other，预期 copied。app/migrate.mjs:790–798、995–1013 分目录加锁，A 先取得 SSH 锁不保证也先取得日志锁。此前持锁排他断言已通过，倾向测试固定了赢家。独立跟踪按目录核对双方结果，并先断言目标内容、旧源清理和锁释放，避免状态断言提前中断数据核验。
