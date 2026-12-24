# 变更记录

发布出去的版本以 GitHub release 为准；这里记录每个版本**改了什么、哪一条严重**，写发布说明时直接从这里取。

早于 0.86.14 的版本见 GitHub 上的 release。

发布说明只在这里写：早前随 0.86.14 起草的 `/tmp/pp/release-0.86.14.md` 已并入本文件并删除——同时存在两份时，活着的那份才会被人改，而 `/tmp` 里的那份重启就没了。

## 0.86.15（2026-12-24 已发布）

### 新功能 — `pp renew` / `/pp-renew`：把会话换到一个新的 pi 对话

此前 `pi_session` 一旦绑定就永远续接同一个对话，想换只能手改配置。现在：

- `pp renew <name|#>` 生成新的 UUID 写进 `pi_session:`，其他字段原样保留。正在运行的会话随即重启并带上 `--session-id <新id>`；没在跑的只改绑定，下次 `pp up` 或开机自启打开新对话，之后每次重启都续接新 id。
- 旧对话文件留在磁盘上不删除，命令会输出 `pp bind <name> --id <旧id>` 方便找回。
- 正在跑一轮的会话默认拒绝，`--force` 覆盖；drained 机器需要 `--yes`，guarded 机器需要 `--force`。`--dry-run` 只打印新 id，`--json` 输出 `session`、`old`、`new`、`running`、`restarted`、`started`、`skipped`、`failures`。
- `/pp-renew [会话]` 在 pi 里同样可用。不带参数针对当前会话时，用 detached 后台进程执行，避免重启把 `pp` 本身半途杀掉；指定其他会话时同步执行并输出结果。
- 文档补在 `README.md`、`docs/cli.md`、`docs/extension.md`，测试见 `test/renew.test.js`（dry-run、配置轮换、运行中重启到新 id、非 pi 会话拒绝）。

## 0.86.14（2026-12-21 已发布）

`d25d097`（版本号）加它之后的全部提交，以 `git log --oneline d25d097..HEAD` 为准（不再写死条数——写下的那一刻就少一条）。

### P1 — `pp node ls --group y` 之后，`pp node 1` 登到另一台机器

过滤后的表格从头编号，`pp node <#>` 却按未过滤的节点表取号，于是 `--group` / `--tags` / `--node` 一开，屏幕第 1 行和 `pp node 1` 指向不同主机。**不报错、不提示，直接连上去**：以为自己连的是 b，实际改的是 a。现在表格打印节点在完整列表里的编号（过滤后显示 2、3），和 `pp node <#>` 解析同一张表。`07aa898`

越界（`pp node 9`、`pp attach 9`、`pp role 9 x`、`pp rm 9`）一律报错退出，没有"夹到最近一个"的行为。

### P2 — `pp todo done <#>` 关掉的是另一条

`pp todo ls` 只给未完成的行编号，`pp todo done <#>` 却按含已完成行的全量列表取号，所以只要有一条已完成的行比某条未完成的新，两边必然错位：屏幕上第 1 行没动，看不见的一行被关掉。现在两边都从同一个"未完成列表"取号，已完成行显示 `—`、只能按 id 引用。`46662ca`

### P2 — `pp ls --sort role|idle` 之后，`pp attach <#>` 指到别的会话

编号按显示顺序发，解析按配置顺序取。现在编号与解析共用 `sessionList()`：排序只移动行，不改号（`--sort role` 会打印 2、1、3，每个号都指向自己那行）；`--idle-over` 过滤后保留原号、出现空号；不在配置里的存活会话显示 `—`（它确实没有编号）。`07aa898`

### 其他

- `/pp-ls` 在 tmux 3.4 上显示乱码、回车没反应：tmux 把 `0x1f` 转义成字面 `\037`，扩展按原分隔符切分导致四列挤进名称。先解码再切。`b7aa52e`
- `pp role <name|#> [label]` 与新的 `duty` 字段（会话一句话职责，≤200 字符，`pp status --wide` 的 DUTY 列、`--json` 全值）；`pp new --from` 会继承。`91d2b4e`
- 写入配置的值统一过 `yamlScalar`：含 `:` 的 duty 之前写出的是 PyYAML/yq 读不了的 `duty: 负责 api: 值班`，现在带引号。升级后建议把这类字段重写一遍。`91d2b4e`
- `pp validate` 进入命令表（此前只在 `UNDOCUMENTED` 白名单里）；源码里指向 `pp check` 的死提示改成 `pp validate`。`6116b0d` `59fc136`
- `test/docsverbs.test.js` 扩到扫描 `src/**/*.js` 的字符串字面量，杀掉"建议用户运行已删除命令"的整类问题。`59fc136` `9cbcee1`
- `pp cron add` 在没有 tick 的机器上会警告"这条任务永远不会被触发"。`3bc9442`
- 配置写入守卫：一次写入丢掉一个没被点名的会话时回滚并报错；`pp rename` 补上审计；`test/auditpath.test.js` 断言配置只有一个写入路径。`1cb6b49` `a927ed9`
- `/pp-ls` 里"cannot switch: the attached client is on another session — attach first"：`currentSession()` 调 tmux 时没带 `-t`，tmux 会回答"最近活跃的那个 client"所在的会话；用户把终端切到别的会话后，`pp` 在会话 X 里问到的却是另一个会话，`pickClient` 找不到 X 的 client，于是拒绝切换并提示去 attach 一个错的会话名。现在和其他地方一样用 `$TMUX_PANE` 定位自己的窗格。`04442ff`
- 另注：pi 升级会把扩展重新装成 npm 上的 0.86.13（乱码的旧副本），本地 0.86.14 需重新同步，发布后不再出现。
- `pp rm` 删掉的会话在审计里留下回家的路：`detail` 追加 `resume: <name>=<pi_session>`，输出里也给出 `pp new <name> --save` + `pp bind <name> --id <id>`。此前删掉条目就只剩 pi 自己的会话文件，而 id 只存在于被删的那一行里。
