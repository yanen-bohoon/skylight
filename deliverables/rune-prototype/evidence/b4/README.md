# B4 SSH 终端与输入仲裁

## 复跑

从仓库根目录开 PowerShell。测试和构建都使用 D 盘指定目录。每轮脚本使用独立随机 home、仅监听 127.0.0.1 的临时端口、b4fake 实例及隔离发现标记。窗口为真实 Rune debug 二进制，复用 B2 驱动和采集器，文件名前缀仍为 b2，数字为启动后毫秒数。

~~~powershell
Push-Location deliverables/rune-prototype/app
cargo test --target-dir D:\rune-target
cargo build --target-dir D:\rune-target
Pop-Location
node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs
powershell -NoProfile -ExecutionPolicy Bypass -File deliverables/rune-prototype/scripts/b4-window.ps1 -Round 1
powershell -NoProfile -ExecutionPolicy Bypass -File deliverables/rune-prototype/scripts/b4-window.ps1 -Round 2
~~~

Rust 52/52、构建成功、编码与架构 37/37。详见 cargo-test.txt、cargo-build.txt、guards.txt。两轮均通过脚本断言，正常关闭。每轮保留 actions.log、fake.log、stderr.log、progress.log、窗口记录与截图。

## 证据定位

| 检查 | 可复核结果 |
|---|---|
| 档案和主机密钥 | 两轮先查档案、主机密钥变更，demo 返回 ssh/host-key-verification-failed。第一轮换 demo-ok 成功。第二轮改为托管首次连接请求，参数 managedKey=true，日志密码为 [redacted]。见 round2/b2-9500ms.png 和两份 actions.log。 |
| 归属与撤销 | 正式 TerminalInputArbiter 分配 agent 租约并排队一项，round1/b2-11500ms.png 显示 Agent、排队 1。人工发送 hello 加 CR，出现 agent-revoked、queuedRejected=terminal/busy、revoked=true，round1/b2-13600ms.png 显示人工、排队 0。 |
| 守卫与黑名单 | ssh.guard.get 只读。两轮 ssh.exec 先后命中正式 SshCommandGuard 的 custom:blocked-demo 与 A10，返回 terminal/command-blocked，见 round2/b2-19000ms.png。允许的 pwd 由替身返回固定结果，日志可查租约取得与释放。 |
| PTY | screen=1 恢复后接收二进制回显。80×24 改 100×30，快照、记录、等待各一次，中断字节 03，随后 sessions.close 关闭 X。 |
| 单测 | 五种 ssh-failure.js 码与守卫、忙码映射，连接请求 Debug 脱敏，过期代际丢弃、跨帧 UTF-8、屏幕和归属恢复。 |

## 测试边界

原生窗口走 host_source 的 RPC 白名单和 SSH 终端流。b4-ssh-fixture.mjs 只构造内存 PTY、返回档案及校验响应、调用仲裁器和守卫。没有执行测试命令、启动 SSH 进程、解析远端地址、安装密钥或打开串口。动作日志无 serial.*，也无策略写入。未访问 12222、Mac、硬件、OpenOCD。以上依据是隔离配置、替身源码与动作日志，未做系统级抓包。

替身未验证生产 Host 完整身份认证、真实网络重连、远端密钥安装、主机指纹比对或所有 xterm 扩展。窗口的输入归属来自 ready/input-state；无独立租约申请或撤销 RPC。档案、密钥变更和守卫查询为只读摘要，快照与记录显示末行。使用两个尺寸预设，当前视图最多绘制 60 行。未做专项性能实验。按报告 §6.6，整个 evidence/b4 仅留分支原件。
