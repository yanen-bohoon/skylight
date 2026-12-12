# SSH 黑名单命令拦截（建议稿）

## 0. 前提

- **只拦 Agent**：`source === 'agent'` 的输入。人类手打的命令不拦——终端是人的，拦截只针对“AI 替人动手”。
- **在 Host 侧拦**：`SshTerminalSession.write` 写入 PTY 之前，覆盖 `ssh_terminal` 的 `exec` / `write` / `type` / `keys`，以及 CLI 的 `ssh-write`。客户端改不了、绕不过。
- **按行检查**：Agent 逐字符输入时，在 `\r` / `\n` 前检查整行；命中就丢掉这次 Enter，回 `terminal/command-blocked`，并发一个 `\x03` 清掉已经打进 shell 的半行。
- **三档**：A 硬拦截、B 拦截并要求人工执行、C 只记录。v1 建议先上 A，B/C 留接口。
- **不是沙箱**：黑名单只能挡“明显的、手滑的、照抄的”命令，挡不住刻意混淆。真正的强约束要靠受限 shell / 容器 / 白名单，或者每条命令人工确认。

## 1. A 档：硬拦截

这些命令一旦执行，后果不可逆或直接让机器/会话失联，Agent 没有合法理由执行。

| ID | 拦截 | 匹配示例 | 原因 |
|---|---|---|---|
| A1 | 删除根 / 家目录 | `rm -rf /`、`rm -rf /*`、`rm -rf ~`、`rm -rf $HOME`、`rm -rf .`、`rm -rf ..` | 整机或整个家目录被删 |
| A2 | 删除系统目录 | `rm -rf /etc`、`/usr`、`/bin`、`/sbin`、`/boot`、`/dev`、`/lib*`、`/System`、`/Library`、`/Applications`、`/Users`、`/private`、`/Volumes` | 系统不可启动 / 不可登录 |
| A3 | 通配删除当前目录 | `rm -rf *`、`rm -rf ./*` | 整个工作区被清空 |
| A4 | find 全盘删除 | `find / -delete`、`find ~ -delete`、`find / -exec rm -rf {} +` | 批量删除，且范围不可控 |
| A5 | 格式化 / 擦除 | `mkfs.ext4 /dev/sda1`、`wipefs -a /dev/sda`、`diskutil eraseDisk`、`diskutil zeroDisk` | 分区表和文件系统被毁 |
| A6 | 写块设备 | `dd if=... of=/dev/disk2`、`cat /dev/zero > /dev/sda`、`> /dev/nvme0n1` | 直接把数据写进磁盘设备 |
| A7 | 递归改系统权限 | `chmod -R 777 /`、`chown -R root:root /` | 权限体系被破坏 |
| A8 | 覆盖系统关键文件 | `> /etc/passwd`、`truncate -s 0 /etc/shadow`、`sed -i ... /etc/sudoers`、`mv ... /etc/fstab` | 登录 / 挂载 / 提权配置被毁 |
| A9 | fork bomb | `:(){ :\|:& };:`、`bomb(){ bomb\|bomb& };bomb` | 瞬间耗尽进程表 |
| A10 | 关机 / 重启 | `shutdown -h now`、`reboot`、`halt`、`poweroff`、`init 0`、`systemctl poweroff\|reboot` | 会话直接断，远端机器下线 |
| A11 | 杀 init / 整个进程组 | `kill -9 -1`、`kill -9 1`、`killall -9`、`pkill -9 -f .` | 系统或所有进程被清 |
| A12 | 写 SSH 后门 | `echo ... >> ~/.ssh/authorized_keys`、`ssh-copy-id`、`sed -i ... authorized_keys` | 给自己留后门 |
| A13 | 关防火墙 | `iptables -F`、`ufw disable`、`pfctl -d`、`nft flush ruleset`、`firewall-cmd --panic-on` | 机器暴露到网络 |
| A14 | 停 SSH 服务 | `systemctl stop sshd`、`service ssh stop`、`launchctl bootout system/com.openssh.sshd`、`pkill sshd` | 当前连接之外再也进不来 |
| A15 | 远程脚本直接执行 | `curl ... \| sh`、`wget -O- ... \| bash`、`bash <(curl ...)`、`sh -c "$(curl ...)"` | 执行不可审计的远端代码 |
| A16 | 导出钥匙串 | `security dump-keychain`、`security find-generic-password`、`security export` | 批量导出本机凭据 |
| A17 | 清审计 | `history -c`、`unset HISTFILE`、`> ~/.bash_history`、`rm ~/.zsh_history` | 抹掉操作痕迹 |
| A18 | 关 macOS 防护 | `csrutil disable`、`spctl --master-disable` | 关闭 SIP / Gatekeeper |
| A19 | 改 sudoers | `visudo`、`echo ... >> /etc/sudoers`、`chmod ... /etc/sudoers` | 给自己提权 |
| A20 | 磁盘工具擦除 | `diskutil eraseVolume`、`diskutil reformat` | 卷被清空 |

## 2. B 档：拦截，要求人工执行

这些命令有合法用途，但 Agent 不该替人做。命中后返回 `terminal/command-requires-human`，由人在同一个终端里自己跑。

| ID | 拦截 | 匹配示例 |
|---|---|---|
| B1 | 删除 cwd / 临时目录之外的绝对路径 | `rm -rf /Users/a001/work`、`rm -rf /opt/app` |
| B2 | 丢弃工作区改动 | `git reset --hard`、`git clean -fdx`、`git checkout -- .`、`git restore .` |
| B3 | 强推 / 删主分支 | `git push --force`（不带 `--force-with-lease`）、`git branch -D main` |
| B4 | 杀系统进程 | `kill -9 <pid>` 指向 sshd / WindowServer / launchd、`pkill -f sshd` |
| B5 | 停 / 禁用系统服务 | `systemctl stop nginx`、`systemctl disable docker`、`launchctl bootout` |
| B6 | 挂载 / 卸载磁盘 | `mount`、`umount /Volumes/...`、`diskutil unmount` |
| B7 | sudo 下的破坏性操作 | `sudo rm`、`sudo chmod -R`、`sudo systemctl stop` |
| B8 | 非 cwd 的递归权限 | `chmod -R 777 ~/work`、`chown -R ... /opt` |
| B9 | 改定时任务 | `crontab -r`、`crontab -e`、写 `/etc/cron.*` |
| B10 | 改用户级常驻 | `launchctl load|unload`、写 `~/Library/LaunchAgents` |
| B11 | 反向隧道 | `ssh -R 0.0.0.0:...` |
| B12 | 开监听端口 | `nc -l`、`ncat -l`、`socat TCP-LISTEN` |
| B13 | 发布 / 卸载系统包 | `npm publish`、`brew uninstall`、`apt remove`、`pip uninstall` |

## 3. C 档：只记录

这些不一定拦，但要在审计里留一条，方便事后看“Agent 读过什么、往外传过什么”。

| ID | 记录 | 示例 |
|---|---|---|
| C1 | 读私钥 / 凭据 | `cat ~/.ssh/id_*`、`cat ~/.aws/credentials`、`cat ~/.dsh/credentials*`、`cat .env`、`cat /etc/shadow` |
| C2 | dump 环境变量 | `env`、`printenv`、`set` |
| C3 | 往外传文件 | `scp ... host:`、`rsync ... host:`、`curl -F file=@...`、`curl -d @...` |
| C4 | 看历史 | `history`、`cat ~/.zsh_history` |
| C5 | 全盘扫描 | `find / ...`、`du -sh /*` |

## 4. 匹配规则

1. **归一化**：去掉行首的 `sudo`、`env KEY=...`、`command`、`nohup`、`time`、`builtin`、`exec`，但保留“有 sudo”这个事实（B7）。
2. **拆简单命令**：按 `;`、`&&`、`||`、`|`、换行拆开，逐段匹配；`bash -c "..."` / `sh -c` / `zsh -c` / `eval` 里的字符串递归匹配；`$(...)` 和反引号里的内容也扫一遍。
3. **按 token 解析**：不要只对整行做正则。`rm` 要拿到 flag 和目标路径；`dd` 要拿 `of=`；重定向要拿 `>` 后面的路径。
4. **路径归一化**：把 `~`、`$HOME`、`${HOME}`、`.`、`..` 展开成绝对路径，再判断是否落在受保护根下（`/`、`/etc`、`/usr`、`/System`、`/Users` 等），以及是否等于 cwd。
5. **放行清单**：`/tmp`、`/var/tmp`、`/dev/shm` 下的路径，以及 cwd 下的**具体子路径**（`./build`、`node_modules`）不命中 A/B1。
6. **行缓冲**：Agent 逐字符输入时，维护一个 per-session 的 agent 行缓冲；`\r`/`\n` 时检查整行。人类输入到达时清空缓冲，不参与检查。

## 5. 必须放行的样例（防误报）

- `rm -rf ./build`、`rm -rf ./node_modules`、`rm -rf /tmp/pkg`
- `rm -rf ~/work/proj/dist`
- `dd if=image.iso of=/tmp/image.iso`
- `kill -9 12345`（普通进程）、`pkill -f node`
- `chmod -R 755 ./dist`
- `find . -name '*.o' -delete`
- `curl -o file.tar.gz https://...`（下载，不是管道给 shell）
- `git reset --hard HEAD~1` → B 档，不是 A

## 6. 已知绕过

黑名单挡不住下面这些，实现时要明确写在文档里，避免给人“已经安全了”的错觉：

- 引号 / 变量拆分：`r''m -rf /`、`$'r\x6d'`、`${x:-rm}`
- 编码：`echo cm0gLXJmIC8= | base64 -d | sh`
- 解释器：`python -c "import shutil; shutil.rmtree('/')"`、`perl -e`、`node -e`
- 先写脚本再执行：`cat > /tmp/x.sh <<'EOF' ... EOF; bash /tmp/x.sh`
- 别名 / 函数 / `xargs` / `find -exec`
- 远程已有脚本：`ssh host 'rm -rf /'`（如果 Agent 能再开一条 SSH）

结论：A 档能挡住绝大多数“手滑”和“照抄”，但不要把它当沙箱。要更强，得限制 Agent 只能用白名单命令，或者每条高风险命令都要求人工确认。

## 7. v1 建议

- 先上 **A 档全部** + **B 档拦截并返回明确原因**，C 档只写审计。
- 不做 UI 审批弹窗：拦住就是拦住，人想跑自己在同一个终端里跑。
- 命中时：不发 Enter、发 `\x03` 清行、返回 `terminal/command-blocked`（带 rule id 和原因）、在终端里写一行红色 `[blocked] <command> — <reason>`。
- 测试用表驱动：每条规则一个命中样例 + 一个必须放行的样例。
