# DSH Remote Codex 优化计划

基线为 2026-12-31 的 `main@11bdb09`，插件版本 `3.7.1`。部署与操作见 [README](../README.md) 和 [Hosted 服务指南](HOSTED-TASK-SERVICE.md)，历史验收见 [Cloud 路线图](CLOUD-ROADMAP.md)。

**当前进度**　首批三个问题已修复，Hosted 空闲恢复只查询活跃任务。普通会话、Hosted 和 Managed 已加强线程目录校验，恢复时可分页查证轮次。Goal 审批连接已监听直挂撤销。Hosted 交付已按提交、推送、创建 PR 记录进度和只读回执，中断后可核对而不再重复发布。下一步优先处理普通会话丢回执和自动化投递，再优化项目刷新和侧栏订阅。统一部署工具 `dshrd` 放在现有服务通过故障验收之后。

## 1. 当前实现与边界

| 入口 | 当前代码已经支持 | 后续改动要保留的行为 |
| --- | --- | --- |
| 远程工作区 | [Host 入口](../index.js) 接入 DSH 0.4 的 `workspaceFiles`。[远程预览](../src/server/remote-files.js) 支持目录、文件信息、文本分页、字节读取和变更通知 | 本地占位目录只保存绑定。预览读取服务器项目或当前会话的 worktree，切换绑定后丢弃旧响应。预览接口不提供远程写入或终端 |
| 普通会话 | [Codex 适配器](../src/codex/codex-bridge.js) 接入持久 app-server、图片、插话、审批与原生 GoalBar，已知轮次可重连补读 | 查看导入会话保持被动，不因打开页面调用 `thread/resume` 或接管外部审批。提交结果不明时禁止回退到 CLI 重发 |
| 自动化任务 | [调度钩子](../src/schedule/automation.js) 在 DSH 解析目标会话后、提醒入队前调用严格模式配置 | 使用原生“自动化任务”选择运行位置。远程目标不可用时应中止投递，纯本地会话沿用本地模型 |
| Hosted | 工作区菜单“托管任务”打开页内面板。[Host 绑定](../src/hosted/dsh/hosted-dsh-configured.js) 需要显式配置并校验 Connection 版本 `0.4.0-rc.2`。daemon 已有 SQLite 队列、准备租约、按轮续跑、审批和交付 | Host 路由只接受通过 Connection 所有者校验的请求。Host 经 SSH 访问回环服务，浏览器不持有服务令牌。命令和文件审批区分实时、失联、已决定待确认，只有实时请求可答复 |
| Managed | 已启用的服务器可在新会话选择远程托管文本任务，在聊天任务栏“项目任务”查看队列。[worker](../src/managed/managed-worker.mjs) 每 15 秒复查有线程且具备轮次 ID 或消息标记的 `unknown` 记录 | 保留独立队列、事件游标与聊天回填。Managed 与 Hosted 的任务 ID、回执和取消操作各自归属原后端 |
| 本地工作区 | 默认使用 DSH 宿主机原目录。显式授权后，[直挂](../src/projects/live-mapping.js) 通过 SSHFS 和受限 SFTP 让远程 Codex 访问原文件，支持只读、读写、完全访问 | 直挂仅用于普通会话。读写权限不含删除和重命名。撤销授权与删除侧栏行是两个操作。保留旧关联的显式下载和 Git 同步 |

**目录由工作区绑定决定。** 远程项目只操作指定服务器上的目录，本地项目只操作指定设备上的原目录。隔离任务使用该项目对应的独立 worktree，界面同时标明来源和实际工作目录。文件、命令、Git、审批和审阅都按实际目录核对。禁止按同名目录或相同仓库地址自动换端。

**界面优先复用 DSH 原生组件。** 保留工作区、侧栏、上下文菜单、自动化任务、会话工具节点和 GoalBar 的现有入口。新增核查操作放回任务所属面板。切换工作区时关闭失效面板，取消旧订阅，避免一次操作同时打开两个界面。

## 2. P0 第一批修复与回归

以下问题均在基线代码上复现，修复后已通过本机回归。测试使用临时数据库和模拟传输，未连接实际服务器或发布 PR。

### 2.1 Hosted 建连失败后避免重复执行环境命令

原来 [传输层](../src/hosted/hosted-app-server.js) 先完成 setup、test 再连接 app-server。建连失败时，[worker](../src/hosted/hosted-task-worker.js) 直接重排任务，连续两次调度就会让两组命令各执行两次。

[store](../src/hosted/hosted-task-store.js) 现在按租约和准备阶段决定是否重排。环境指纹匹配后，在同一事务内记录本轮 `environmentPrepared` 事件并返回可安全重试的阶段。重启后只复用本轮已确认的结果。[daemon](../src/hosted/hosted-task-daemon.js) 重新核对配置和锁文件，指纹发生变化时停止执行。环境、线程或自定义适配器操作结果不明时保留 `preparationReview` 和并发名额。

[worker 回归](../tests/hosted/hosted-task-worker.test.js) 覆盖连续断线、重启、续轮和不明操作。[daemon 回归](../tests/hosted/hosted-task-daemon.test.js) 验证断线期间锁文件变化后既不再执行 setup，也不提交轮次。

### 2.2 让会话刷新在超时后结束

原来模拟进程只响应初始化时，`thread/read` 超时后仍会发出 `thread/goal/get`，导致后续请求失去超时保护。

[remote-projects.js](../src/remote/remote-projects.js) 的 `withCodexAppServer` 现在在超时、子进程关闭或管道报错时终止整批查询，拒绝新 RPC，清理进程和临时认证资源。[stdio 查询回归](../tests/remote/stdio-query.test.js) 覆盖首次读取、分页补读、Goal 查询以及进程与管道异常。单线程业务错误和旧版本不支持 Goal 时仍可读取其余线程。

### 2.3 将交付确认绑定到具体轮次

原来同一任务两轮的交付指纹与确认参数一致时，第二轮能消费第一轮未用的预览令牌。

[交付接口](../src/hosted/hosted-task-host.js) 现在将取得授权时的任务快照交给 store。生成与消费令牌时，事务内都要复核 `requestId` 和 `round`，两者也计入预览摘要。追加轮次会作废旧预览，升级前签发的令牌需重新预览。[双连接回归](../tests/hosted/hosted-task-store.test.js) 验证拒绝迟到的预览生成、跨轮确认和重复消费。

**交付中断恢复。** [交付实现](../src/hosted/hosted-delivery.js) 已按 `committing`、`committed`、`pushing`、`pushed`、`creatingPR` 记录进度，提交、推送和创建 PR 分别对应可核对的 SHA、目标分支和 PR 地址。进程中止会留下锁，[Host](../src/hosted/hosted-task-host.js) 重启后通过 `checkDelivery` 只读核对当前 HEAD、远端分支和 PR 身份；核对一致才补发回执并解锁，身份不符时拒绝并保持写入限制。结果不明时预览与确认均被拒绝。已用双连接回归验证丢回执后重启不重复创建 PR。

## 3. P0 第二批补齐写入和恢复检查

本节区分已通过本机回归的路径和仍需验证的写入场景。单独部署 Managed worker 时，需把新增的 [thread-history.mjs](../src/managed/thread-history.mjs) 与 worker 一起更新到同一目录，否则模块加载会失败。

### 3.1 每次写入前重新验证目标

已绑定目录的[普通轮次](../src/codex/codex-turns.js)、[Hosted](../src/hosted/hosted-app-server.js) 和 [Managed](../src/managed/managed-worker.mjs) 在恢复已有线程前先读取线程并核对 ID 和绝对路径。启动或恢复响应缺少 `cwd` 时，只读回查同一线程一次。目录冲突或仍缺失时，停止后续轮次提交。Linux 路径区分大小写，Windows 兼容扩展盘符和 UNC 路径。路径比较无法证明挂载仍有效，直挂授权需单独核查。

| 场景与代码依据 | 计划与验收 |
| --- | --- |
| 自动化投递。`index.js` 的 `configureRemoteAgent` 依赖 [模型目录](../src/remote/remote-models.js)，正常缓存可用 30 分钟，过期时也可先返回旧值。启动时 `initialize` 会用默认服务器的模型列表更新已有远程 Agent | 按各会话的实际服务器解析模型，隔离不同端点的缓存与并发查询。严格投递时独立验证目标在线、工作目录可用并复核绑定。用模型列表不同的 A、B 两台服务器，覆盖冷启动、热缓存后断网、切换目录和会话复用。A 的结果不得改写 B，检查失败时不入队、不落到本地 |
| 直挂撤销。[Goal 审批连接](../src/codex/codex-approvals.js) 已监听 `mountSignal`，撤销会关闭连接、取消重试并清除待答请求。[Goal 控制](../src/remote/remote-projects.js) 在写入、恢复线程和审批答复前检查线程 ID 和目录，直挂项目还会[复查原挂载](../src/remote/remote-context.js) | 用真实 SSHFS 测试休眠后挂载消失、目录被替换和双端同时答复。核对空挂载目录无新写入，旧连接不会追随新挂载。记录每次目录读取和 SSH 探测带来的额外延迟 |
| 绑定变化。线程校验依据调用方提供的预期目录 | 在异机环境覆盖同名仓库、旧会话换绑和原目录与 worktree 混用。核对实际修改端，确保过期绑定无法继续写入，保留只读历史查看 |

**Goal 中断处理。** 若 `thread/goal/set` 已成功，但恢复线程前目录或挂载校验失败，先刷新远端 Goal 状态。撤销只阻止后续操作，无法撤回已经发出的请求。连接恢复时只重新订阅，不重发设置或审批决定。[连接测试](../tests/codex/goal-connection.test.js) 覆盖读写期间撤销、等待重连、目录变化和双端答复。[挂载测试](../tests/projects/live-mapping.test.js) 用模拟传输验证探测失败会中止旧授权。

### 3.2 区分未确认入队与未确认执行

| 故障点 | 当前证据 | 待补处理 |
| --- | --- | --- |
| 普通会话发出 `turn/start` 后丢回执 | [普通轮次](../src/codex/codex-turns.js) 先记线程，拿到 ID 后由适配器异步记 `pendingTurnId`，写入失败被忽略 | 发送前持久化本轮意图与唯一消息标记，落盘失败则不发送。远端已接受后若回执落盘失败，保持当前订阅并提示核查。重启按原线程和标记唯一匹配，禁止按文本或最后一轮推断 |
| Managed 本地已有 nonce，远端队列查不到 | [客户端](../src/managed/managed-client.js) 在 SSH 提交前调用 `checkpointSubmission`。[队列](../src/managed/managed-queue.mjs) 已支持同 nonce、同内容去重，但旧请求可能迟到 | 在原队列的同一事务中按项目和 nonce 核查。已入队则返回原回执，否则将该 nonce 标记为作废并拒绝迟到请求。只有确认作废后才可用新 nonce 重新提交。分别在 SSH 发送前、入队后、回执返回前断开，核对最多一条有效记录 |
| Hosted `unconfirmed`、Managed `unknown` 或准备结果待核查 | 两个后端均能按已知轮次或本轮 `clientUserMessageId` 唯一匹配恢复。零匹配、多匹配及缺标记不能证明远端已停止 | 面板列出来源、原目录、线程、核查时间与原因。提供只读复查和有权限的人工处置，记录操作者、证据和预期状态版本。两个客户端同时处理只能生效一次。发起取消后继续查证，确认终态后才释放对应名额 |
| Managed 在 setup 或 testing 时重启 | worker 将步骤记为中断，任务分别转为 `failed` 或 `completed`。[步骤清理](../src/managed/managed-environment.mjs) 依赖原进程，子进程或容器可能仍在写入 | 分开记录 Codex 终态和环境清理结果。验证残留进程或容器归属与退出状态后才允许同目录续跑、清理或交付。强制结束 worker 后验证不重跑命令、不误停其他任务 |

**已支持分页查证。** 当 `thread/read` 未返回轮次或返回空数组时，恢复逻辑按每页 100 条调用 `thread/turns/list`。普通会话核对已知轮次 ID，Hosted 和 Managed 还可按本轮消息标记查找。找到候选后继续读到末页，跨页重复、游标循环、响应异常或中途断线均不能作为补回执的依据。Managed 查到已结束的轮次时直接核对终态，无需恢复线程。普通会话尚未持久化的发送意图仍需按上表处理。

**放行条件**为断线、重启和双端操作均不会重复执行或越过目录绑定。只答复当前连接中的匹配审批请求，历史决定不重发。无法确认结果时保持只读核查入口，不提供绕过核查的“一键重试”。

## 4. P1 降低刷新和后台查询开销

### 4.1 项目刷新只读取该项目的会话

目前 [项目菜单](../client.js) 的 `refreshCodexSessions` 只传 `serverId`。[服务路由](../src/server/server-api.js) 调用 [syncCodexSessions](../src/codex/codex-sessions.js)，由 `runSessionSync` 枚举并读取该服务器的全部已映射线程和候选线程。网络等待也占用模块级 `syncChain`，会阻塞其他会话保存轮次。

1. 从菜单传工作区 ID，Host 按注册信息核对服务器、项目的全部来源目录和关联 worktree。允许先列全服摘要，只读取目标范围的详情与 Goal。显式保留旧版全服同步路径，工作区校验失败时拒绝扩大范围。
2. 参照 `syncManagedReplies`，把网络读取移出写入队列。同一工作区合并并发刷新，写入前重读绑定、轮次和游标。继续按轮次 ID 去重，不能依赖可能不变的 `updatedAt`。
3. **验收时**在同一台服务器的 A、B 两个项目和另一台慢服务器上统计详情 RPC 数与回执落盘延迟。刷新 A 时 B 的详情读取、导入和修改均为零。慢服务器未返回时其他会话仍能保存回执。连续刷新、归档和删除后迟到的结果不会重复导入或恢复已移除项目。

### 4.2 控制远程文件侧栏的 SSH 请求数

`installRemoteFiles` 已将首次 `observe` 的结果交给紧随其后的 `list` 或 `stat`，快照有效期 1 秒、上限 32 条。每个 `changes` 订阅随后每隔 10 秒检查一次，单次 [远程读取](../src/remote/read-workspace.cjs) 经 SSH 启动 Node。

- 先统计展开 1、10、50 个目录和两处同时查看同一路径时的 SSH 启动次数、首屏耗时及变更延迟。按端点、授权范围、实际根目录和相对路径合并相同订阅，限制每台服务器的并发。不同路径的批量检查按实测收益决定。
- **验收**要求初始快照命中时只发一次请求，同范围同路径的重复订阅每轮最多一次检查，最后一个订阅退出后不再轮询。保留删除后重建、相对资源、旧绝对路径、读取上限、链接越界拒绝、切换绑定和插件卸载用例。

### 4.3 Hosted 查询只加载所需记录

[恢复循环](../src/hosted/hosted-task-worker.js) 现在按服务器和活跃状态查询。[事件路由](../src/hosted/hosted-item-events.js) 按服务器、线程和轮次定位，允许补记已结束任务的迟到事件，匹配不唯一时拒绝归属。[审批路由](../src/hosted/hosted-approval-router.js) 只核对指定线程的活跃任务。项目列表已在 SQL 层过滤。

测量使用临时 SQLite 库，仅写入同一服务器的已完成任务，无活跃任务、无网络调用。每组预热 5 次，计时 50 次 `worker.recover(serverId)`。下表单位为毫秒，只衡量本机恢复函数。

| 历史任务数 | 原中位耗时 | 当前中位耗时 | 原 P95 | 当前 P95 |
| ---: | ---: | ---: | ---: | ---: |
| 100 | 0.62 | 0.089 | 0.90 | 0.146 |
| 10,000 | 72.50 | 0.091 | 84.13 | 0.137 |

两组查询计划均命中 `hosted_tasks_queue`、`hosted_tasks_turn` 和 `hosted_tasks_project` 对应索引。空闲恢复返回零条任务。下一步为项目列表增加稳定游标分页，保留旧客户端接口，并在并发追加、跨项目切换和断线补读时验证无遗漏、无重复。

## 5. P2 异机验收与部署演进

先用现有插件和 worker 验证下表。Windows 和 Linux 分开记录，回环、模拟模型和本机驱动验证不能替代异机结果。

| 场景 | 故障注入和检查项 |
| --- | --- |
| 普通会话与原生 UI | 两端打开同一线程，分别在 SSH 转发、WebSocket 初始化、提交前后和获得轮次 ID 后断线。关闭最后一个订阅者，按 Codex 版本记录是否继续执行。检查重连补读、审批归属、旧 app-server 交接和资源释放 |
| 目录与直挂 | 两端创建同名仓库并放入不同内容，核对侧栏、命令 cwd、Git 状态和实际修改端。以服务账号测试 Windows WinFsp/SSHFS-Win 与 Linux SSHFS/FUSE，覆盖三档授权、原子替换、撤销和休眠。旧版记录的 Windows 本机挂载验证只作历史参考 |
| 任务与交付 | 在真实 DSH 走通自动化投递、Hosted 面板和 Managed 聊天回填。关闭 DSH、重启服务、双端同时答复审批。用授权测试仓库验证并行 worktree、Docker 环境、推送与 PR 回执丢失后的核对 |

**部署前先解决端口冲突。** [持久服务](../src/remote/persistent-server.js) 候选端口为 17890–17905。Hosted 默认连接 17890 的 app-server，daemon 与 [Managed 可选控制台](../src/managed/managed-access.mjs) 都默认监听 17891。区分连接目标与监听端口，显式保留服务端口并从自动分配池排除。启动检查端口占用、服务身份、状态目录和版本，遇到未知进程只报告冲突。

**再试点统一管理。** `dshrd` 是后续设计。先提供 Windows Service、Linux systemd 的配置校验、只读诊断和升级回退，再按项目切换新任务。涉及表结构变更时先备份并验证旧版本兼容性，演练恢复后再接单。提交前固定后端，原队列继续处理在途任务、审批和交付。回退只改变后续新任务入口，禁止合库或复制待确认任务。直挂支持隔离任务前，需另行验证设备授权、独立 worktree 和断线写入恢复。

## 6. 回归与交付记录

本次在 Windows 使用 Node.js `22.23.1`。共 **395 项，369 通过，0 失败，26 跳过**。跳过项为依赖真实 Codex、Linux 或未安装可选依赖的集成测试。第 4 节的性能测量为独立实验。

在临时副本中复现本轮测试，保留仓库原有依赖清单和锁文件。

```powershell
npm.cmd ci --ignore-scripts --no-audit --no-fund
npm.cmd install --no-save --package-lock=false --ignore-scripts ws@8 react@19 react-dom@19 fake-indexeddb@6 '@deepseek-ai/dsh-client-connection@0.4.0-rc.2'
$env:DSH_TEST_SSH = '1'
node --test --test-reporter=spec
```

| 改动 | 相关回归文件 |
| --- | --- |
| 线程目录与跨页恢复 | `tests/codex/codex-turns.test.js`、`tests/remote/remote-turn.test.js`、`tests/hosted/hosted-app-server.test.js`、`tests/hosted/hosted-loopback-integration.test.js`、`tests/managed/managed-worker.test.js` |
| 准备、交付与队列查询 | `tests/hosted/` 下的 `hosted-app-server.test.js`、`hosted-task-worker.test.js`、`hosted-task-store.test.js`、`hosted-delivery-host.test.js`、`hosted-item-events.test.js`、`hosted-approval-router.test.js` |
| 查询超时、会话和文件 | `tests/remote/stdio-query.test.js`、`tests/codex/codex-sessions.test.js`、`tests/codex/codex-turns.test.js`、`tests/server/remote-files.test.js` |
| 绑定、撤销和调度 | `tests/projects/live-mapping.test.js`、`tests/codex/goal-connection.test.js`、`tests/remote/remote-models.test.js`、`tests/tasks/schedule-automation.test.js` |
| Managed 入队和清理 | `tests/managed/managed-worker.test.js`、`tests/managed/managed-environment.test.js`、`tests/tasks/task-workspaces.test.js` |

修改 Hosted 浏览器源码后，用 esbuild `0.25.12` 执行 `node scripts/build-hosted-browser.js` 更新 `client.js` 内嵌产物。按 [Cloud 路线图](CLOUD-ROADMAP.md) 补跑可选集成测试，记录提交号、系统与组件版本、故障点、前后状态、实际执行次数和资源释放情况。性能改动同时记录同负载下的前后数据。日志只保留脱敏标识，不写入令牌、提示词或命令正文。
