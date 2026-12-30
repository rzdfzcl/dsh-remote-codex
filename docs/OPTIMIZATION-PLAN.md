# DSH Remote Codex 方案（Codex Cloud 体验 + 本地项目映射）

## 1. 目标

体验对标 Codex Cloud，只额外增加一种项目来源：**本地映射项目**。

- 任意设备提交任务，关闭 DSH 后服务器继续执行；重连后看进度、处理审批、追加指令、审阅并交付代码。
- 项目有两种：
  - **服务器项目**：代码在服务器，任务在服务器执行，使用独立 worktree 隔离。
  - **本地映射项目**：代码始终在用户电脑，服务器直接读写你指定的本地目录，不上传、不生成服务器副本。
- 服务器上只需安装并维护一个软件 **`dshrd`**：安装、配置、启动、自检、修复、升级、卸载都由它完成，Codex 路径/配置/端口等集中在一份配置里，不再散落在脚本和环境变量中。

## 2. 架构（简图）

```mermaid
flowchart LR
    subgraph PC["用户设备"]
        DSH["DSH 插件<br/>提交任务 · 进度 / 审批 · 审阅交付"]
        Agent["dshrd local-agent<br/>仅本地映射项目"]
    end

    subgraph Server["服务器（Windows Server 2025 / Linux）"]
        APP["dshrd<br/>唯一服务端软件"]
        API["任务 API + SSE<br/>127.0.0.1"]
        DB[("SQLite<br/>任务 · 事件 · 审批")]
        Worker["任务执行器"]
        Codex["受管 Codex app-server"]
        WS["工作区 / git worktree"]
        Map["映射挂载"]
        Config["manager.toml<br/>Codex / 端口 / 存储 / 限制"]

        APP --> API
        APP --> Config
        API <--> DB
        Worker <--> DB
        Worker --> Codex
        Worker --> WS
        Worker --> Map
    end

    DSH <-->|"SSH 隧道"| API
    Agent <-->|"反向 SSH 隧道<br/>不开放公网 445"| Map
    Map --- Local["本地项目目录"]
```

## 3. 服务器端唯一软件：`dshrd`

一个自包含可执行程序 `dshrd`，同时是 Windows Service / systemd 服务和命令行工具。

### 3.1 命令行

| 命令 | 作用 |
| --- | --- |
| `dshrd install --config ...` | 预检系统与权限，创建数据目录和 ACL，安装服务并设置开机自启，启动后执行自检；失败回滚系统变更 |
| `dshrd config validate/apply` | 校验并原子应用配置；密钥只存系统凭据库，配置文件只存引用 |
| `dshrd status` | 显示服务、Codex、任务、映射、本地伴侣状态 |
| `dshrd doctor [--json]` | 检测端口冲突、Codex 版本/协议、app-server 健康、SQLite、磁盘、映射挂载、卡住任务 |
| `dshrd repair [--safe-only]` | 默认只预览安全修复：重启异常子进程、重挂映射、清理过期事件/预览/日志、修复无提交意图的过期准备任务；有歧义的任务只标记待确认 |
| `dshrd upgrade --version ...` / `rollback` | 备份、进入 drain、并排升级、启动自检，失败自动回滚 |
| `dshrd uninstall [--purge]` | 停止服务并移除程序；默认保留数据目录 |

### 3.2 一份服务器配置

Codex 相关设置不再写死在各脚本里，统一放在 `manager.toml`：

```toml
schema = 1

[server]
id = "win-2025-01"
listen = "127.0.0.1:17891"

[paths]
state_dir = "C:\\ProgramData\\DSHRemote"
logs_dir = "C:\\ProgramData\\DSHRemote\\logs"

[codex]
executable = "C:\\Program Files\\Codex\\codex.exe"   # 可留空，自动发现后写回
home = "C:\\Users\\svc\\.codex"                       # 可留空，沿用 CODEX_HOME / 默认
version = "0.172.0-alpha.2"                          # 固定版本，升级需显式执行
app_server_port_range = "17890-17905"                # 可由管理器动态分配
extra_args = []

[limits]
concurrency = 2
idle_timeout_min = 30
total_timeout_min = 0
min_free_disk_gb = 5
max_log_mb = 100
task_retention_days = 30

[[projects]]
id = "server-proj"
source = "C:\\work\\app"
mode = "server"                    # server | mapped

[[projects]]
id = "local-proj"
source = "W:\\app"                 # 映射挂载路径
mode = "mapped"
mapping = "laptop-01"
```

`dshrd` 统一解析 Codex 命令、配置目录、端口池、并发、超时、状态目录和项目来源；普通会话与托管任务共用同一套配置。当前代码里写死的 17890–17905 端口池、`~/.dsh-remote-codex` 目录、`DSH_CODEX_BIN`/`DSH_REMOTE_CODEX_TASK_LIMIT` 环境变量，全部收敛到这份配置中，环境变量仅作覆盖兜底。

### 3.3 生命周期与自愈

- **单实例**：启动时取得唯一所有权（数据库 owner lease 或系统互斥）；旧实例进入 drain 后退出，新实例接管。不会出现两个服务同时消费队列。
- **Codex 看护**：管理器负责启动、发现、版本校验、端口池、PID/启动时间/路径核对、健康检查；进程退役复用现有证据链（loaded 线程为空、无活动 Goal、无待审批、两次检查间隔 ≥15 秒），不强制杀无法确认身份的进程。不可用时按退避重启。
- **安全恢复**：任务状态写库后才执行下一步；`turn/start` 前必须持久化提交意图和唯一关联 ID；失去回执、崩溃或断网后只对账，不重放。无法确认的进入“待确认”，保留工作区和证据。
- **资源限制**：任务级 idle/total 超时、并发名额、磁盘水位、日志上限、事件保留期。取消必须等待远端权威终态后才释放名额。
- **备份**：升级前自动备份配置与数据库；`doctor` 检查 SQLite 完整性和 WAL 大小。

## 4. 任务执行（保持 Codex Cloud 体验）

### 4.1 提交与离线执行

- DSH 通过 SSH 隧道调用 `dshrd` 的回环 API 提交任务；请求写入 SQLite 后立即返回 `taskId`，之后 DSH 关闭、断网、切换设备都不影响服务器继续执行。
- 任务属于服务器项目或映射项目。代码与凭据都不进入任务数据库；请求载荷单独加密存储。
- 重连后按事件序号补读缺失事件和审批，不要求重放任务。

### 4.2 状态与恢复

```text
queued → preparing → submitting → running ↔ waitingApproval → completed
                         │            │
                         │            ├→ failed / cancelled / interrupted
                         ├→ cancelled
                         └→ needsAttention（需人工核对）
```

- `requestId` 作为提交/追加幂等键；每轮带唯一 `clientUserMessageId`；只有权威 `thread/read` 唯一匹配时才能修复丢失的回执。
- 准备阶段使用租约/心跳；过期且没有提交意图的准备任务可安全重排；有提交意图的只能对账。
- 连接状态与任务状态分开；SSH 断开、本地电脑离线只显示“连接中断/等待本地”，不判任务失败。
- 审批持久化：待审批、决定和答复意图都落库；回复前确认原请求仍有效，断线/重启后旧请求失效的标记为“待确认”，不能发送旧答复。

### 4.3 线程与写者

- 同一线程同一时间只允许一个写者；托管任务、普通会话、后续轮次和交付先取得线程/工作区租约。
- 外部桌面 Codex/CLI 通过 app-server 的 loaded/writer 状态和进程证据检测；检测到外部写者时拒绝并提示，不抢占。
- 普通会话也逐步经 `dshrd` 代理 app-server，避免 DSH 自己再启动一套持久服务；兼容开关保留旧直连路径直到实机验证完成。

### 4.4 追加、审批、审阅与交付

- 运行中可通过 `turn/steer` 追加指令，带 requestId 并匹配当前线程/轮次。
- 审批的命令、文件修改、权限请求展示在 DSH；决定记录操作者与时间。
- 变更审阅基于任务基线/分支/工作区；选择性提交、无强推推送、PR 创建幂等，断线重试前先查询已有分支/PR。

## 5. 本地项目映射

### 5.1 原则

- 映射模式下服务器上的 Codex 直接读写映射路径，**不调用上传，不生成服务器副本**。
- 本地电脑离线时映射不可用，任务进入“等待本地”，本地恢复后继续。
- 公网只暴露 SSH；不开放 445，不依赖用户手工配置防火墙。

### 5.2 组件

- **`dshrd local-agent`**（用户电脑）：只暴露配置授权的本地目录，主动连接服务器反向 SSH 隧道。
- **`dshrd`**（服务器）：管理映射配置、挂载（WinFsp/SSHFS 兼容方式）、健康探测和自动重挂；在 DSH 中显示为普通项目。
- 配对：一次性配对码/设备公钥，可随时撤销；伴侣不提供 shell 或任意命令能力。

### 5.3 工作方式

- 映射项目在服务器上表现为本地路径（如 `W:\project`）；普通会话、托管任务和 Codex 工具都把它当普通目录。
- 并行任务时，由本地伴侣在授权根目录内创建本地 `git worktree`，服务器按任务挂载对应路径，修改仍落在本地，不复制到服务器。
- 映射状态独立于任务：`connecting → mounted → degraded/offline → error`；断线任务暂停在网络/映射层，不产生错误终态。
- 路径白名单、只读/读写权限、符号链接和路径穿越校验；所有映射文件操作可由管理器记录元数据审计。
- 性能边界要明确：跨公网的文件系统对大量小文件、频繁编译较慢；第一版优先保证正确性和断线恢复，后续可评估本地执行委派或原生 WinFsp 协议。

## 6. DSH 客户端集成

- 设置页配置服务器与项目；每台服务器通过 SSH 隧道访问 `dshrd` 回环 API。令牌由 DSH Host 持有，浏览器不接触。
- 连接后先获取能力信息（管理器版本、Codex 版本/能力、映射支持）；不兼容时在提交前拒绝。
- 任务视图显示状态、阶段、耗时、token、审批、diff、PR、服务器在线/Codex 版本/映射状态；请求中追加指令、取消、审阅和交付。
- 事件游标存在客户端本地；SSE 实时推送失败时回退按游标轮询，不丢事件、不重复消费。
- 普通会话与任务视图共享同一服务端状态；旧 hosted/managed UI 在迁移完成后下线或只读。

## 7. 迁移与需修复的基线问题

现有仓库没有 `dshrd`，本地映射也不存在；以下按优先级处理：

1. **审批持久化**：当前 hosted 审批只在进程内 Map（`hosted-approval-router.js:16, 60-79`），重启后数据库有未决行但不可见不可答；需要改为持久状态并按上述“待确认”规则处理。
2. **准备阶段崩溃**：hosted 对 `preparing` 直接跳过（`hosted-task-worker.js:83-85`）且仍占并发（`hosted-task-store.js:9, 286-298`）；增加认领租约、超时回收与安全重排。
3. **managed 提交回执前崩溃**：`managed-worker.mjs:296-306` 先写 `submitting` 后拿 `turn`，恢复只查 `turn IS NOT NULL`（322 行）；新任务改走统一服务，旧任务只读迁移，修复或标待确认。
4. **Codex 配置分散**：当前端口池、可执行文件叫 `codex.exe`、状态目录 `~/.dsh-remote-codex`、并发等分散在脚本、环境变量和代码常量中（`persistent-server.js:4-5`、`persistent-server.ps1:16-17,46`、`managed-worker.mjs:346`、`remote-projects.js:139-196`）；由 `manager.toml` 统一。
5. **服务端未统一**：`hosted-task-daemon.js:162-176`、`managed-worker.mjs:344-349` 只是显式脚本，无安装、自启、单实例、升级；由 `dshrd` 接管，hosted 逻辑作为任务引擎基础复用。
6. **本地项目仍是上传同步**：`local-projects.js:305-331` 用 tar 上传/下载，marker 只记录 `localPath`/`remotePath`（`server-config.js:304-357`）；新增映射模式，二者互斥，切换时显式迁移。

## 8. 实施阶段与验收

| 阶段 | 内容 | 验收 |
| --- | --- | --- |
| 1. 单一服务骨架 | `dshrd install/status/doctor/repair/upgrade/uninstall`、配置校验、Windows Service/systemd、单实例与 drain、Codex 路径/版本/端口/配置统一管理 | 干净 Windows Server 2025 / Linux 一条命令安装；开机自启；升级失败回滚；`doctor` 能发现人为注入的问题 |
| 2. 任务可用与恢复 | 任务 API、SQLite、事件游标、SSE、审批持久化、准备租约、超时、取消确认、worktree、diff/交付基础；普通会话经代理 | 关闭 DSH 后任务继续；断网/重启/杀进程不重复执行、不占名额；审批不丢失 |
| 3. 本地映射 MVP | `local-agent` 配对、反向 SSH 隧道、WinFsp 挂载、路径权限、状态机、自动重连、本地 worktree | 服务器映射路径改文件即改本地原文件；无服务器副本、无公网 445；本机离线后任务等待并可恢复 |
| 4. 体验完善 | 任务列表与审批页面、追加指令、通知、服务器/映射状态、doctor/repair 完善、性能与存储维护 | 完成完整远程任务体验；长时间运行日志/数据库稳定 |

## 9. 明确不做或后置

- 不做多套并行服务端软件：`dshrd` 之外不再安装其他服务器管理程序。
- 不把本地映射做成上传/下载的变体；不需要服务器副本。
- 不自动重放不确定的提交、审批或带副作用步骤。
- 不默认开放公网管理端口或 445。
- 优先级队列、复杂批量操作、多服务器调度、容器隔离和定时任务等体验增强放到核心流程稳定之后。

## 10. 验收原则

- 所有“完成”必须有真实 Windows/Linux 远端验收证据，模拟测试不能替代。
- 公网只暴露 SSH；管理 API 和映射反向端口只监听回环。
- 关闭客户端、断网、重启服务、升级版本、本地电脑离线后恢复，都不应重复执行、丢失审批可见性或永久占用资源。
