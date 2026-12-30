# 托管任务接力：队列、适配器和环境核心（尚未完成实机验收）

交接包 09 基于提交 `124989cb3ad690c207454c7e56f67b6650addd0e`，已合入当前工作树。下文保留原交接记录。最新验证情况见 [验收记录](CLOUD-ROADMAP.md)。原「设置 → 远程任务」独立页已移除，远程任务改由 DSH 原生「自动化任务」选择远程 Codex 项目工作区来配置。「工作区托管」复用工作区菜单的 hosted 面板（「托管任务」），「会话托管」显示聊天任务栏的 managed 队列（「项目任务」）。两者分别保存任务和回执。同一任务只在一处提交。若在同一台机器启用两套服务，请将可选的 managed 浏览器控制台改用其他端口，避免占用 hosted 默认的 17891。

任务结束后可在“审阅变更”中按文件查看已提交、已暂存、未暂存和未跟踪的差异。已提交文件固定选中，暂存区有改动时禁止交付。修改选择后需要重新预览。只读权限允许审阅，不授予发布权限。

## 已实现

- `src/hosted/hosted-task-store.js`：远端可部署的 SQLite 元数据队列，Node.js 22.13+（此轮在 Node 24.24.0 验证）。任务 UUID、请求去重、按服务器 FIFO 与并发名额、同一远程线程互斥、原子状态与游标事件记录。提交意图和取消意图先落库。回执丢失保留名额；必须使用匹配线程/轮次的权威终态释放。审批决定只记录一次，不自动重放；数据库不接收原始提示词、密码或完整环境变量。
- `src/hosted/hosted-task-worker.js` 负责调度及重连对账。适配器实现 `prepare(task, checkpoint)`（不发起轮次）、`startTurn(task)`（返回精确 threadId/turnId）、`readTurn(task)`（返回精确身份和权威状态）及 `interrupt(task)`。没有回执时禁止猜测或重放。
- 准备租约有效期为 60 秒，每 20 秒续租。声明 `preparationCheckpoints: true` 的适配器必须在执行环境命令和修改线程前分别调用 `checkpoint('environment')`、`checkpoint('thread')`，调用失败立即停止。只有尚未进入这些步骤且没有提交意图的过期任务可以自动重排，取消请求优先。未声明该能力的适配器、旧记录和结果不明的操作保留名额，面板显示人工核查原因。升级前停止使用同一数据库的旧版 worker，避免旧代码绕过租约校验。
- `src/hosted/hosted-task-service.js`：可驻留的服务循环，连续轮次不依赖 DSH 界面，防止并发 tick；关闭服务不会向远端发起中断。连接和输入载荷由可信适配器负责，记录只使用 requestId 引用。外层服务需要提供可恢复且经授权的请求载荷存储。

- `src/hosted/hosted-app-server.js`：通过宿主机已有的回环 app-server 连接实现准备、精确轮次提交、重连读取、取消。原线程先核对工作区，不改变既有线程的目录，不另开备用线程以重放。适配器要求可信输入加载器和审批处理器；不会自动批准任何请求。
- `src/hosted/hosted-request-store.js`：AES-256-GCM 加密持久化请求载荷，按服务器/项目/请求标识绑定，先存载荷再加入队列，故障时可用相同请求 ID 重试而不多建任务。32 字节密钥需由宿主可信凭据服务提供，代码不安装或创建真实密钥。
- `src/hosted/hosted-environment.js`：版本化环境配置、平台/架构/运行时/配置摘要/锁文件哈希计算缓存键；相同依赖可复用缓存，但不跳过独立工作树的 setup。setup 和 test 分离，测试禁网，拒绝路径逃逸和无隔离的执行器；已提供可选本机 Docker 执行器，真实容器运行尚需验收。

- `src/hosted/hosted-approval-router.js`：仅匹配已确认线程/轮次的命令和文件批准请求；当前请求必须由授权操作者明确同意，记录决定但不重放。失联后旧响应失效，文件变更缺少核实详情时不允许同意，权限扩大类请求不自动处理。
- `src/hosted/hosted-task-host.js`：组合远端任务/加密输入/审批/连接/服务循环。API 每次请求都由注入的可信授权策略校验项目和动作；工作目录由可信服务解析，而非客户端任意传入。不直接监听任何网络端口。

- `src/hosted/hosted-task-http.js` 与 `src/hosted/hosted-task-client.js`：仅监听 127.0.0.1 的受认证任务 API 和 SSH 本机转发后端客户端，支持队列、状态、游标、取消和批准。实际身份认证与凭据提供者由宿主注入。拒绝网页 Origin、非法令牌和任意工作目录。

- `src/hosted/hosted-workspace.js`：由可信项目设置确定 Git 根目录和外部独立工作区，使用请求 ID 持久化工作区及基线，重试原工作树不覆盖修改或切分支。
- `src/hosted/hosted-task-daemon.js`：可显式运行的宿主进程入口，配置只引用密钥/令牌名称，按项目验证不同令牌后检查每项权限，组合隔离工作区、加密请求、调度循环、回环 API。已有 app-server 暂不可用时只在提交意图产生前安全重排；不会自动另开备用 Codex 任务。新协议下 turn/start 携带唯一每轮 clientUserMessageId；丢失回执后只使用权威 thread/read 中唯一匹配的 userMessage.clientId 确认原轮，不根据最近轮次/文本猜测、不重放；不支持该字段的旧版本保持未确认。待取消的已确认轮次在恢复后只发送一次中止请求。
- 任务后续要求通过同一 taskId、threadId、workspace 和 branch 保留多轮记录；旧轮次的提交/取消/审批状态不能影响新轮次。旧版持久队列数据库可迁移。
- `src/hosted/hosted-delivery.js`：只读交付预览、内容指纹、明确确认后选择性提交、外部写入前再次核实实际内容、禁止强制推送并核对 PR 分支/提交。已使用真实临时 Git worktree 验证；实际 GitHub publisher 已实现，只有操作者配置项目目标并通过一次性预览令牌明确确认才允许选择性提交、非强制推送及创建 PR；实际 GitHub 外部写入尚未验收。
- `src/hosted/ui/hosted-task-view.js` / `src/hosted/ui/hosted-task-panel.js`：项目级状态、断线不误标失败、按序补读并要求持久化游标、同任务后续要求、待确认取消、显式审批。React 面板已进行独立 SSR 冒烟检查，已注册进实际 DSH 前端入口。

- `src/hosted/dsh/hosted-dsh-proxy.js`、`src/hosted/dsh/hosted-dsh-registration.js` 与 `src/hosted/dsh/hosted-dsh-panel-registration.js`：提供后端 SSH 本机回环转发、逐次本机工作区授权、可信项目绑定、DSH connection.fetch 认证路由、项目右键菜单及 shell.overlay 面板注册。前端仅传选定工作区和命名操作；不泄露令牌。遇到不确定的修改请求不自动重试。仅在宿主提供可信认证、绑定与游标持久化接口后注册；当前没有默认启用或绕过 DSH 认证。
- `src/hosted/hosted-item-events.js`：匹配线程/轮次的 canonical 工具项和用户可见消息快照，按任务序号加密持久化并在 thread/read 后去重补齐；早期通知有界缓冲。常见秘密格式扩展脱敏（私钥、常见 PAT、API key、JWT、带凭据 URL 等，仍非全面秘密识别）、原始工具输出/参数、推理文本和环境变量不写入日志。面板可查看最近 50 条事件。断线后完整流式工具输出仍未覆盖。

- `src/hosted/dsh/hosted-dsh-configured.js` 现已从插件 `index.js` 实际调用。`client.js` 内嵌生成的浏览器 bundle 实际调用已配置的项目菜单与面板；无需把令牌交给前端。前端按工作区/项目/任务在 IndexedDB 事务内同时持久化事件和游标。已核查官方发布的 DSH Connection 0.4.0-rc.2 源码和类型声明，精确 Fetch route 仅允许 owner Peer，故该版本启用此路径；未知版本默认禁用托管模式而不改变普通会话。

## 宿主进程接入示例（非安装命令）

Linux/Windows 需有 Node 22.13+ 和现有仅监听宿主回环端口的 Codex app-server。由宿主操作者提供安全存放的 32 字节 base64 密钥以及每项目独立长令牌，下面的配置只保存其引用，**不包含真实值**。路径按实际机器填写，不允许任意客户端目录。示例只授予读取、排队、取消权限，不自动授权审批。

```json
{
  "schemaVersion": 1,
  "serverId": "remote-1",
  "stateRoot": "/srv/dsh-hosted/state",
  "port": 17891,
  "appServerPort": 17890,
  "concurrency": 2,
  "keyRef": "DSH_HOSTED_TASK_KEY",
  "projects": [{
    "id": "project-1",
    "sourceRoot": "/srv/projects/project-1",
    "taskRoot": "/srv/dsh-hosted/worktrees/project-1",
    "actor": "owner",
    "tokenRef": "DSH_HOSTED_PROJECT1_TOKEN",
    "actions": ["read", "enqueue", "cancel"]
  }]
}
```

经操作者配置并核对现有回环 app-server 后，使用 `node src/hosted/hosted-task-daemon.js /absolute/path/to/config.json` 显式运行；由 systemd 用户服务或 Windows 任务计划程序按需托管。只通过 SSH 本机转发连接 17891，不开放公开端口。实际部署时需要安全的环境变量/凭据服务，勿将密钥写入仓库、命令行或日志。当前尚未安装该进程。

在 DSH 0.4.0-rc.2 宿主上，设置 `DSH_REMOTE_CODEX_HOSTED_BINDINGS` 为以下配置文件的绝对路径，令牌通过操作者可信凭据服务提供给 DSH 进程环境变量（不能写进配置或发送到浏览器）。workspaceId 为 DSH 工作区 ID，serverId/remotePath 必须匹配插件现有工作区标记，projectId 必须匹配远端 daemon 项目 ID。

```json
{
  "schemaVersion": 1,
  "bindings": [{
    "workspaceId": "DSH_LOCAL_WORKSPACE_ID",
    "serverId": "remote-1",
    "remotePath": "/srv/projects/project-1",
    "projectId": "project-1",
    "remotePort": 17891,
    "tokenRef": "DSH_HOSTED_PROJECT1_TOKEN"
  }]
}
```

托管面板现在通过经过认证的只读项目设置 API 显示服务器并发上限、初始化运行时/版本/网络策略、已授权 PR 目标以及实际提交、取消、审批能力；不返回凭据引用、绝对路径或 setup 命令。权限无法确认时禁用写操作；未授权审批不会遮挡事件历史；绑定发现断线按退避重试、临时 IndexedDB 打开失败后可恢复，无需重启 DSH。配置编辑仍由宿主操作者通过受信配置文件进行。

插件加载时验证实际连接模块版本；配置有效才会注册 owner-only DSH connection.fetch 路由。对应项目右键菜单出现“托管任务”；未配置项目不会显示。现有普通远程会话路径不变。源代码修改面板后可用 esbuild 0.25.12（本地 PATH 或 ESBUILD_BINARY）运行 `node scripts/build-hosted-browser.js` 重建内嵌 bundle，不在插件运行时下载依赖。

### 可选环境与交付配置

经操作者审核，可在项目配置中加入以下可选字段。环境需宿主 Docker 已安装可信 Linux 镜像（按实际 digest 填写），工作树/缓存必须允许指定非 root UID/GID 写入；只允许 setup 阶段按配置联网，test 阶段禁网。不会自动下载镜像或使用远端 Docker。此执行器仅用于环境 setup/test，不是 app-server 本身的隔离沙箱。

```json
{
  "environment": {
    "image": "registry.example.invalid/runtime@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "uid": 1000,
    "gid": 1000,
    "config": {
      "schemaVersion": 1,
      "version": "1",
      "runtime": {"name": "node", "version": "24.24.0"},
      "setup": [["npm", "ci"]],
      "test": [["node", "--test"]],
      "network": "setupOnly"
    }
  },
  "delivery": {
    "repository": "example/repository",
    "baseBranch": "main",
    "githubTokenRef": "DSH_HOSTED_GITHUB_TOKEN"
  },
  "actions": ["read", "enqueue", "cancel", "deliverPreview", "deliver"]
}
```

不配置上述字段或不授权交付操作时不会执行对应行为。Git origin 必须匹配指定 GitHub 仓库，Git CLI 推送身份与 GitHub API 凭据由宿主操作者可信配置。面板先列出所选路径和实际差异，然后明确确认提交、推送及创建 PR。此版未对真实 Docker 服务、GitHub 推送或 PR 创建执行操作。

## 验收记录

在 Linux 隔离副本中 `node --test`：152 项（151 通过，1 项原有跳过），其中新增 85 项全部通过（React SSR、ws、fake-indexeddb 及官方 DSH 0.4.0-rc.2 SDK 为隔离测试依赖）。测试使用真实 SQLite 文件、多个 DB 连接、关闭/重开数据库、子进程异常退出和模拟 app-server 协议；另用 ws 临时测试依赖建立真实本机 HTTP/WebSocket 网络链路连接受控模拟 app-server，验证进程关闭/重启、审批往返及不重放轮次。覆盖 FIFO、同一线程互斥、重启、模糊回执、取消、审批去重、游标和服务循环。此外使用官方 npm DSH 0.4.0-rc.2 CLI 在隔离 Linux 临时 profile 安装实际打包插件并启动 web，验证未认证请求 401、owner 请求 200、真实 DSH client bundle 包含托管 bootstrap、通过原生 workspace/create 注册工作区且重启后绑定正确；实际官方 SDK 拒绝非 owner exact Fetch route（403）。可用 `python scripts/hosted-dsh-runtime-smoke.py /path/to/dsh /path/to/plugin.tgz` 复验。另使用本机真实 Codex CLI 0.172.0-alpha.2 生成官方 JSON schema 校验 clientUserMessageId/userMessage.clientId，经过真实 WebSocket initialize/initialized 握手；可用 `node scripts/hosted-codex-protocol-smoke.js /absolute/path/to/codex` 复验（独立无凭据 profile，不创建线程/轮次）。尝试独立 thread/start 时，环境 bubblewrap app-server socket 目录要求阻止了线程创建，没有关闭或放松沙箱。真实 WebSocket 受控模拟 app-server 额外验证丢失 turn/start 回执、进程重启后唯一匹配客户端消息 ID 恢复、无重放。**未使用用户 DSH 账号、未完成实际远程 Codex Windows/Linux 服务器验收，也未实际点击桌面客户端。**

## 尚需接入

1. 在用户实际 DSH 0.4.0-rc.2 配置与菜单交互实测（隔离真实 DSH web 安装、后端及实际服务的 client bundle 已通过）；原始工具输出完整恢复仍需更细粒度脱敏和服务端事件协议。未知回执仍须权威核对，不能重放。
2. 将可选回环服务、后端客户端与 DSH 任务界面/现有 SSH 转发及宿主认证配置串接，部署经用户授权的远端常驻进程。增量有仅回环的测试服务，但未在真实远端监听、安装服务或访问服务器凭据。
3. Docker 与 GitHub 适配器已实现及模拟边界测试，仍需实际宿主容器权限、镜像、凭据和真实 GitHub 交付验收，以及项目设置编辑及实机操作；完成 Windows/Linux 真实服务器运行、断网、客户端退出与重启、审批恢复等验收。

请勿将此核心库的测试通过标为完整目标完成。
