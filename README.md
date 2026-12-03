# Slurm 服务器资源监控面板

在自己的电脑上打开面板，即可查看 Slurm 计算节点还有多少空闲核、哪些作业在排队，以及登录节点上各用户的 CPU 和内存用量。服务默认监听 `http://127.0.0.1:8765/`，每 30 秒刷新一次。首次试用可以直接选择离线演示。

## 运行条件

- 本地安装 Python 3.7 或更高版本，仅使用标准库。连接真实集群还需 OpenSSH 客户端和可免交互登录的 SSH 账户。
- 远端登录节点需要 Linux、procfs、Bash、Python 3，以及当前账户可执行的 `scontrol`、`squeue` 和 `ps`。`sstat` 可选，用于查询当前账户运行中作业的 RSS。
- 首次连接请在终端使用 `ssh my-cluster` 核对主机指纹，再用 `ssh -o BatchMode=yes my-cluster hostname` 验证免密登录。将示例别名替换为自己在 OpenSSH 中配置的别名或 `user@host`。跳板、端口和密钥选择沿用 OpenSSH 配置。

## 启动

**Windows**　双击 **一键启动监控面板.bat**。首次使用会在终端提示输入一次 SSH 目标并写入同目录的 `config.local.json`。配置保存后，双击即可在后台启动服务并自动打开默认浏览器。

使用启动脚本时，关闭全部已打开的监控网页标签页后，后台服务会在约 4 秒后自动停止退出。按 F5 刷新或将标签页切到后台不会中断监控。如果浏览器异常退出，服务会在最后一次心跳约 150 秒后停止。如果启动后一直没有打开面板，服务会在约 90 秒后停止。需要持续运行时，PowerShell 脚本可加 `-NoAutoShutdown`，Shell 脚本可加 `--no-auto-shutdown`。

也可以在本目录的 PowerShell 中运行：

```powershell
.\start_monitor.ps1 -Mock -OpenBrowser
.\start_monitor.ps1 -SshTarget my-cluster -Port 8800 -Interval 15 -RecommendRatio 0.5
.\start_monitor.ps1 -Once
```

**Linux / macOS**　在本目录运行以下任一命令。首次启动的提示和保存方式与 Windows 相同。脚本会打印访问地址，按 Ctrl+C 可停止服务。

```sh
sh start_monitor.sh --open-browser
sh start_monitor.sh --mock
sh start_monitor.sh --ssh-target my-cluster --once
```

**自动化或直接运行 Python**　`python3 -B backend/server.py --mock --once` 可直接输出离线快照。在 Windows 使用 `python` 或 `py -3`。一次性采集输出 UTF-8 JSON，采集成功退出 0，采集失败退出 1。缺少 SSH 目标时退出 2。命令行和无交互终端可通过 `--ssh-target` 或本地配置指定目标。

直接运行 `backend/server.py` 启动服务时默认持续运行。加 `--auto-shutdown` 可启用上述自动退出行为。

## 本地配置

将同目录的 `config.example.json` 复制为 `config.local.json`，按需编辑并保存为 UTF-8 JSON，也可使用首次启动提示生成。命令行显式参数优先于本地配置，省略的字段使用默认值。调整设置后请重启正在运行的服务。

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `ssh_target` | 空 | 集群 SSH 别名或 `user@host`。真实采集前须替换示例中的占位符。|
| `host` | `127.0.0.1` | 本机 HTTP 监听地址，对应 `--host` 或 PowerShell 的 `-Host`。 |
| `port` | `8765` | 本机 HTTP 端口，对应 `--port` 或 `-Port`。 |
| `interval` | `30` | 采集间隔，单位为秒，接受正整数。 |
| `recommend_ratio` | `0.4` | 推荐核数为计算节点空闲核总数乘以该比例后向下取整。范围为 0 到 1，可用 `--recommend-ratio` 或 `-RecommendRatio` 覆盖。 |
| `custom_tool_patterns` | `{}` | 分类名到工具名列表的映射。例如 `{"VCS 仿真": ["my_runner"]}` 会将该脚本归入 VCS 仿真。名称按字面匹配，忽略大小写，使用词边界，自定义分类优先。 |

## 指标与接口

计算节点显示 Slurm 已分配的 CPU 和申请内存，操作系统报告的空闲内存另列。作业列表取队列中的活跃作业；运行、完成中和挂起的作业计入已分配资源，排队作业只增加排队计数。可获取 RSS 时，面板显示作业步骤中最大的 MaxRSS。

登录节点 CPU 核数来自普通用户进程的 `ps %CPU` 之和除以 100，是进程生命周期的平均值。登录节点已用内存按 MemTotal 减 MemAvailable 计算。用户内存按进程 RSS 累加，共享页可能被多次计入。用户汇总包含符合账户筛选的全部进程，任务明细展示 EDA 进程、CPU ≥ 5% 或 RSS ≥ 256 MB 的进程。面板显示有活跃作业、登录 CPU ≥ 0.05 核或 RSS ≥ 100 MB 的用户。

| 请求 | 返回内容 |
| --- | --- |
| `GET /api/snapshot` | 最近一次快照，包括节点、用户、任务和集群概览。首次采集失败时 `ok` 为 false，已有成功快照时保留该快照并设置 `stale`、`error`。 |
| `GET /api/history` | 最近 120 次成功采集的指标，按时间升序排列。重启后重新累计。 |
| `POST /api/refresh` | 请求立即采集，返回快照及 `refreshed`。并发请求共享一次采集，距上次成功不足 5 秒时返回缓存。 |
| `POST /api/heartbeat` | 用 JSON 请求体 `{"client_id":"tab-1"}` 续租标签页，返回 `ok` 和当前活跃标签页数 `active_clients`。 |
| `POST /api/client_leave` | 用相同格式的请求体释放标签页租约，返回 `ok` 和剩余活跃标签页数 `active_clients`。 |
| `GET /api/health` | 服务运行时间、数据源和是否已有成功快照。 |

## 隐私与安全边界

真实采集以 SSH 账户已有的权限在远端内存中运行只读探针。快照和历史保存在本机服务内存中。实时 API 会返回账户可见的用户名、节点名、作业命令、命令行参数和工作目录，数据源也包含 SSH 目标。离线模式仅生成虚构数据，适合截图、录屏和公开演示。

面板没有身份验证，API 允许跨域读取。保持默认回环监听，运行期间仅打开可信网页。改为局域网监听会向可连接该端口的客户端开放上述数据。请在分享快照、错误输出或截图前检查其中的集群信息。本目录的 `.gitignore` 排除 `config.local.json`、日志与 `.env`。密钥留在 OpenSSH 管理的位置。

## 独立发布到 GitHub

先将本工具目录复制到原仓库之外的新目录（包含 `.gitignore`），进入副本，确认文件清单仅包含准备公开的内容。以下三个步骤适用于已登录 GitHub CLI 的 Git Bash、Linux 或 macOS 终端；将 `slurm-server-monitor` 改成想使用的仓库名。

```sh
git init -b main
git add . && git commit -m "Initial release"
gh repo create slurm-server-monitor --public --source=. --remote=origin --push
```

## 测试

```sh
python3 -B -m unittest discover -s backend -p test_monitor.py -v
```
