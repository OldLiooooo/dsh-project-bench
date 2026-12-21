# 2026-12-20 隔离实例误用个人目录作为 DSH_HOME：留存记录范围复核

> 结论：**P0 隔离边界事故已由项目内留存记录证实；实际读取/写入的个人文件范围仍未知。**
> 本次只读取项目内日志、项目内路径状态与本机已安装 DSH 的只读源码，没有读取、清理、移动、重置或写入 `C:\Users\oldap\.dsh` 或其他个人 DSH 数据，没有启动真实 DSH／Electron，也没有再用 Computer Use。留存日志含有启动 token，本记录不复制 token、URL 查询串或任何凭据。

## 1. 能由留存记录直接证明的事实

| 项目 | 事实 | 依据 |
|---|---|---|
| 发生时间 | 2026-12-20 15:56 +08（UTC 07:56）首次启动；约 7 秒后被停止 | 日志文件元数据 |
| 被误用的实例 | `pid=35240`、`port=53421`、`stateDir=RUN/ui-state` | `round12-ui-start.log` 的 JSON 输出 |
| DSH_HOME | `C:\Users\oldap`（Windows 用户主目录本身，**不是**默认的 `C:\Users\oldap\.dsh`） | `round12-ui-start.log` 的 `home` 字段 |
| 启动结果/副作用证据 | `status=started`、`health.status=200`、`health.bytes=51442`；输出正常启动 URL（此处略去 token） | `round12-ui-start.log` |
| 启动/停止分界 | 首次 start 日志最后写入 07:56:03.475 UTC；对应 stop 日志写入 07:56:10.224 UTC | 两个日志文件的 LastWriteTimeUtc |
| 停止记录 | `status=stopped`、`pids=[35240]`、`port=52999` | `round12-ui-stop-misconfig.log` |
| 停止记录的口径缺陷 | 实际实例端口是 53421；旧版 `stopInstance` 在省略 `--port` 时按 52999 等待并记录。它凭 `ui-state/instance.json` 中的 PID 结束了 35240，但日志中的端口/端口释放核对不是 53421；因此**不能仅凭该 stop 日志的 port 字段/返回码证明正确端口已释放** | 事故当时的脚本行为；旧版 `stopInstance` 使用 `options.port || DEFAULT_PORT` 而不是 `state.port` |
| 随后确实复位到工作区内 home | 15:56:13–16 UTC 的 `round12-ui-start-fixed.log` 为 `pid=49712`、`port=53421`、`home=RUN/ui-home`、health 200；随后 stop 记录 PID 49712。15:57 起 round13 也是 `RUN/ui-home`、PID 54376 | `round12-ui-start-fixed.log`、`round12-ui-stop.log`、`round13-ui-start.log` |
| 本次复核时的残余 | PID 35240、49712、54376 均不在运行；`netstat -ano` 未见 TCP 53421 或 52999 的 LISTENING 项 | 2026-12-21 16:54–16:59 +08 的只读检查；详见 §5 限制 |

时间均先按日志文件元数据（UTC）保存，再换算为 +08。日志为 UTF-16LE；`round12-ui-start.log` 的 SHA-256 等见 §4。

## 2. 实际启动参数、进程与目标路径（按留存日志 + 当时脚本源码重建）

1. 留存日志的 PowerShell 错误片段保留了调用命令的开头：`node workbench/scripts/dev-instance.mjs start --port 53421 ...`；完整原始命令行/终端历史没有被保存为项目证据。日志 JSON 的 `home`、`pid`、`port`、`stateDir` 证明该次 `startInstance` 收到了 `home=C:\Users\oldap`，并成功把健康实例拉起。
2. 当时脚本的确定行为：`home = resolve(options.home || DEFAULT_HOME)`；虽然不会对已有 home 做 `mkdir`，但会把 `DSH_HOME: home` 覆盖到子进程环境；`spawn(exe, ['--expose-internals', cli, ...patches, '--profile', 'web', '--no-open', '--port', '53421'], { env, detached: true })`，其中 `exe/cli` 默认为本机安装版 `DeepSeek Harness.exe` 与其 `app.asar` 内 CLI，`ELECTRON_RUN_AS_NODE=1`，cwd 继承启动终端。日志结果对象不回显 `exe/cli/profile/patches`，所以不能证明/排除当时是否额外给了 `--patch`；默认 profile 为 `web`。
3. `DSH_HOME` 是 DSH 的**harness home 根目录**。本机安装版（报告记录 `0.3.0-rc.4`）的 `@deepseek-ai/dsh-home-paths` 源码中，`resolveDshHome()` 优先取显式非空 `DSH_HOME` 并 `resolve()` 返回；只有未设置/空白时才回落到 `homedir()/.dsh`。因此这次运行被指向的是 `C:\Users\oldap`，并非 `C:\Users\oldap\.dsh`。
4. 安装版 `@deepseek-ai/dsh-app-boot` 的 `loadProfile()` 在 `$DSH_HOME/profiles/web/package.json` 不存在且 `web` 为内置模板时自动调用 `initProfile(dir, template.bundles)`（web 模板为 `@deepseek-ai/dsh-base` + `@deepseek-ai/dsh-web-app`）。`initProfile` 会 `mkdirSync(dir,{recursive:true})` 并在缺失时写 `package.json`、`cordis.patch.yml`、`pnpm-workspace.yaml`。这是从已安装源码得到的确定代码路径；由于首次启动确实 reached health 200，若这些文件原先不存在，它们会被创建在 **`C:\Users\oldap\profiles\web` 下的用户主目录根层**，而不是 `~/.dsh` 内。
5. 安装版源码还把 `$DSH_HOME/.credentials.yaml`、`$DSH_HOME/.env` 等作为该 home 的凭据/回退读取位置；DSH Web 运行也可能按该 home 创建/读取匿名标识、会话、存储等（工程内自己留存的 `RUN/ui-home` 可见 `profiles`、`sessions`、`storages`、`.anonymous-user-id`、`.credentials.yaml` 这些布局）。**是否实际存在、是否被读/写、被改了哪些文件，本次均未检查，不能确认，也不能排除。** 某些组件若单独按 OS homedir 回落，理论上还可能有 `~/.dsh` 读取路径；留存启动日志无法区分。

## 3. 影响范围判断

- **已证实**：隔离测试脚本把用户主目录根设为 `DSH_HOME`，以当前 Windows 用户权限启动了一个真实 DSH Web 实例，运行到首页健康 200，约 6.75 秒后该 PID 在 stop 日志中被报告结束。这是隔离边界违背；不能用“后来停掉了”证明个人目录没有被读/写。
- **高度确定/条件性写入**：若 `C:\Users\oldap\profiles\web` 原先不存在，DSH 的 web 模板初始化路径会在启动阶段创建该目录及三个模板文件。是否原先已存在、实际创建时间/内容无法在不查看用户目录的前提下证实。
- **未知且不得写成已排除**：实际磁盘差异；是否读取/加载任何个人配置、凭据或会话；是否在 `C:\Users\oldap` 其他派生路径或 `~/.dsh` 留下数据；是否有外部网络效果。留存只有首页健康检查相关输出，没有该误启动实例的请求/模型调用审计，所以既不能证明有外传，也不能证明没有。
- **未扩大处置**：没有执行清理、移动、重置、修复性写入或恢复操作；没有为核实而读取个人目录。需要由用户/有保全条件的一方在独立快照或只读盘点方案下确认实际范围后，再决定是否恢复任何真实 DSH 测试。

## 4. 留存证据指纹（原文件未改）

以下路径均相对 `workbench/tests/e2e/.artifacts/adr-e5cf3395efcc4ba2935f66b953f369f7/`；Time 为 LastWriteTimeUtc。

| 文件 | bytes | Time (UTC) | SHA-256 |
|---|---:|---|---|
| `round12-ui-start.log` | 1640 | 2026-12-20T07:56:03.4753367Z | `d648e5dee7f5120fe9fdd7a85574517dc153493ab56c13328e4708be968e8a25` |
| `round12-ui-stop-misconfig.log` | 452 | 2026-12-20T07:56:10.2244797Z | `b8fd01c2d1ce8890bb102bf1d64955684527a2ecbebe6c56212dd3185ed564e2` |
| `round12-ui-start-fixed.log` | 1864 | 2026-12-20T07:56:16.1416772Z | `3075652d68dd2f9b07509cf74997d1fe1abdad778e00c8a53760993d51938351` |
| `round12-ui-stop.log` | 452 | 2026-12-20T07:57:09.8941599Z | `8020b540352d275ab36285c450a744b8dc66d14524f1176f69cb0a86d8f12299` |
| `round13-ui-start.log` | 1862 | 2026-12-20T07:57:32.0683975Z | `492e3f1c9919b062063187b53a208dba8789c60342ba8b89372a583d2d9fd43c` |
| `round13-ui-stop.log` | 452 | 2026-12-20T07:58:15.5161425Z | `876c1a929656700db23ecb4c1fc2063e8765cb9f1f4d7de0857a92b21018e8c0` |

原日志未修改、未删除；其中 token 不入文档。`ui-state/instance.log` 现为 2026-12-21 15:15 的后续 round29 重启覆盖结果（83 bytes），不能用于还原事故当时的进程日志。`ui-state/instance.json` 已不存在（旧 `stopInstance` 成功后清理 state）。

## 5. 本次只读进程核对及限制

- 指定 PID 35240、49712、54376：`Get-Process -Id` 均返回不存在。
- `netstat -ano`（2026-12-21 16:54 +08）：没有 53421 或 52999 的 LISTENING；16:59 复核仍为无监听。
- 尝试用 `Get-CimInstance Win32_Process` 按命令行排查其他可能的孤儿 DSH/测试进程时，系统返回 **Access denied (HRESULT 0x80041003)**。因此结论只能是“这三个 PID 不在运行、两个端口没有监听”，**不能**据此宣称全机已枚举证明没有任何其他残余子进程。没有尝试提权、杀其他进程或读取其它窗口。

## 6. 本轮已落地的防复发修改（未启动真实 DSH 验证）

1. `workbench/scripts/dev-instance.mjs:61-89` 新增 `assertIsolatedHome`：把 `DSH_HOME` 目标按其最近存在祖先做真实路径解析，只允许位于工作区内部的**严格子目录**；`C:\Users\oldap`、个人 `.dsh`、工作区根目录、外部目录以及指向外部的 junction/symlink 都抛 `UNISOLATED_HOME`。`startInstance` 第 230 行在创建目录、检查可执行文件或启动子进程之前调用它。
2. `workbench/scripts/dev-instance.mjs:307-342` 的 stop/status 改用 `state.port` 作为归属端口；显式 `--port` 与 state 不一致时抛 `STATE_PORT_MISMATCH`，不再“省略 --port→打印 52999→只核对错端口”。这只修复记录/核对逻辑，**不改变事故的实际范围仍未核清这一事实**。
3. `workbench/tests/e2e/dev-instance.test.mjs:112-149` 新增两条纯离线回归（禁止的外部 home/工作区根；state 端口优先、错端口拒绝）。证据：`docs/evidence/bot-delivery-audit-followup-20261221/dev-instance-guard-v22.log`，10/10，通过；该套件使用 fake HTTP/假路径，不启动真实 DSH。
