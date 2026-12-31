// @local/dsh-remote-codex — browser half.
// Settings → Codex 服务器: maintain standalone remote Codex servers (no
// dsh-remote dependency, no timeout/output configuration). Also injects the
// transparent Codex glyph onto server rows, hides the native row actions, and
// provides the server-menu add-workspace dialog and the native GoalBar
// for remote Codex goals whose actions are sent back to the remote app-server.

window.__ModuleLoader__.load({
  id: '@local/dsh-remote-codex',
  factory(require) {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const h = React.createElement
    const { createPortal } = require('react-dom')

    let primitives = {}
    try { primitives = require('@deepseek-ai/dsh-client-ui-primitives/client') || {} } catch {}
    let GoalBar = null
    try {
      const goalClient = require('@deepseek-ai/dsh-client-ui-goal/client')
      GoalBar = goalClient && goalClient.GoalBar
    } catch (error) {
      console.warn('remote-codex: the DSH native GoalBar component is unavailable', error)
    }

    const NS = 'remoteCodex'
    const SERVERS_PATH = '/dsh-remote-codex/servers'
    const SERVER_QUOTA_PATH = '/dsh-remote-codex/server-quota'
    const SYNC_PATH = '/dsh-remote-codex/sync'
    const SESSIONS_SYNC_PATH = '/dsh-remote-codex/sessions/sync'
    const SESSION_GOAL_PATH = '/dsh-remote-codex/session-goal'
    const SESSION_APPROVALS_PATH = '/dsh-remote-codex/session-approvals'
    const TEST_PATH = '/dsh-remote-codex/test'
    const WORKSPACE_FOLDERS_PATH = '/dsh-remote-codex/workspace/folders'
    const ADD_WORKSPACE_PATH = '/dsh-remote-codex/workspace'
    const LOCAL_PROJECT_SYNC_PATH = '/dsh-remote-codex/local-project/sync'
    const LOCAL_PROJECT_GIT_SYNC_PATH = '/dsh-remote-codex/local-project/git-sync'
    const WORKSPACE_DIALOG_EVENT = 'remote-codex-workspace-dialog'
    const SESSIONS_SYNCED_EVENT = 'remote-codex-sessions-synced'
    const QUOTA_UPDATED_EVENT = 'remote-codex-quota-updated'
    const QUOTA_POPUP_EVENT = 'remote-codex-quota-popup'

    const CODEX_LOGO_B64 = 'iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAYAAABXAvmHAAAEVklEQVR4nNWaf8xXUxzHX/d5emxNIUVPSYuNYqRmTJlGP7DWHkxr/cBmzGZFVmqmjBl/kXk2+ifK5MdarfwYpilTRibz42EYY0lISzGSRtc+9r7t7HZ/nPPcez31/uec773nnvP5/fmcc75Rv/bhHM1oCRwfNURHt9cIZSCmecRNMnDEoeUIMJlGGfg/TKYSmjShs4HdwN/AhKYWiTLCaFSD5HsD+1LPhgHbKs4bpWlrachsbnYWTPzo2RrmjdMPejUgfcPbalcA36l/MfAxcB41olcDxBs+BJYA8/X7OWA58AbwETCq4vxRQmviA3USnyUkc2TDZOAVYAHwcMV5/6M5y4mbxhrg2rpyTEs3JXobsBH4CdgDfAW8BMwq+bYdWKz+40CHQu3rwO2KXkEI1YBFkpnO73+AP4E+7pwZ+eBB4Gr97pIzXydTeig1fj1wRRMa2C7iHwHaRKhpo68TLl3ib5FffSbi39H3I4G7NOYD57tW4D7g8hB/9NXAnZLUGGCLRw5Ypv4vkvRrGeOMyM+lIRenKvQ+6eSTygzYYjuAIQVjRoggw9fAeGktDxaNJuc4s5nRJB9HDzGhdQXvnnCINxM5o4R4wzNqT8x4t9aXvhAGBhRo5ybgAUnMnNQHb6kdm/Gun9qDdTHwOzA9ozhLnO104B7C8IPaizLezfCdxJeBxSktnA98q37k9LuDkRnPzgWeqpOBTrUvKIRuVQIqc7JjgONKxgxL/V6q9lYfwkJ84BpgE3CgxCcSXAD8BfwKTC0Y19/pHy/Cnwb2N5GJrXQY6FnHWOy/Uv2dKiPSOAD85ggj8SnvOilEA3eLeKtZVnmOp8Qc2pxKNUlagwNoCtJA7NQp1v8jVQPlCai3xubN2eU4cqvqK+rWwNxUeDsLONajZjlYQHyCb5x+EPEhDFiSSmobwxeOquOMeiYEXRW+9Wagj/a3Ln6Us+1Xxflo4NqD1L5Lwwwkm4wbnRol/b5TZmbauNBz7UvVWpntYrnm2e0Rqr0YsIkMq5ULLJmlcYeTkN5TmXBmybzJxmiv86xTglqvIm9XHQyYhOcA04A3gatyxm2TSc2UeXypOJ+XxKZojIvZyhkW6S7Rs5PLGPBJGo8BC4HLVEakETvbwOcdRtqkOXv/qWJ9u5MbxqbmaVWuuRfYrGc/F9AV+eSBU4Dv1bcaf2gOA3nZ9jRtFW/AD3uBE9S3Q7BPigbXdS40W1oarOiUB8sd41RiWEV7kg4F7FTjZW1ySvcAeedCVZmIJb1kM5KHlcA5wOgKax2i1XXiqidzE6V6twZKo0Ob/FcrrhXnRaEqp2UblOzsDGheDvEvKggsqrBO1PT9wEpJ2XC/9gQLpJ33AxJdFg6jLS8KVWVigk6iXVzvnER0B5HP/UCCuCITG2q+IIzyaCnKxAkTPY2oSJA+t5Q9yURUZgU+tVBPMRH5mLDvfqAn7ovjo/GvBlHoB1UYSN8H1DFPsKb/BSpm4FoCh0kvAAAAAElFTkSuQmCC'
    const CODEX_LOGO_URL = 'data:image/png;base64,' + CODEX_LOGO_B64
    let cachedWorkspaceRoot = ''
    let cachedWorkspaceIds = []
    let cachedServers = []
    let cachedLocalProjects = []
    let cachedGitProjects = []
    let serverWorkspaceOwners = new Map()
    let projectWorkspaceOwners = new Map()
    let mappingByWorkspace = new Map()
    const mappingRequest = body => api('POST',
      window.location?.protocol === 'dsh-app:' ? '/dsh-remote-codex/mapping' : '/api/dsh-remote-codex/mapping', body)
    async function disconnectMapping(mapping,t) {
      if (!window.confirm(t('menu.unmapConfirm'))) return false
      await mappingRequest({action:'remove',workspaceId:mapping.workspaceId,id:mapping.id})
      mappingByWorkspace.delete(mapping.workspaceId)
      window.dispatchEvent(new CustomEvent('remote-codex-workspaces-changed'))
      showRemoteCodexToast(t('toast.unmapped'),'success')
      return true
    }
    let runtimeCtx = null
    let runtimeT = (key) => key

    function apiPath(path) {
      if (window.location && window.location.protocol === 'dsh-app:') return '/api' + path
      const base = typeof document !== 'undefined' ? document.baseURI : ''
      if (!base) return path
      try {
        const baseUrl = new URL(base)
        if (baseUrl.protocol !== 'http:' && baseUrl.protocol !== 'https:') return path
        return new URL('.', baseUrl).pathname + path.replace(/^\/+/, '')
      } catch {
        return path
      }
    }

    async function api(method, path, body, signal) {
      const opts = { method, headers: {}, ...(signal ? { signal } : {}) }
      if (body !== undefined) {
        opts.headers['Content-Type'] = 'application/json'
        opts.body = JSON.stringify(body)
      }
      const res = await fetch(apiPath(path), opts)
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        const error = new Error((data && (data.error || data.message)) || ('HTTP ' + res.status))
        error.code = data && data.code
        error.status = res.status
        throw error
      }
      return data
    }

    const zh = {
      'task.managed': '远端托管（仅文本）',
      'task.offline': '托管服务离线，任务记录已保留',
      'task.queued': '远端排队中',
      'task.submitting': '正在提交，等待回执',
      'task.running': '远端运行中',
      'task.waiting': '等待审批',
      'task.approvalExpires': '审批截止时间',
      'task.setup': '准备环境',
      'task.testing': '运行测试',
      'task.environment': '任务环境',
      'task.check': '本轮测试',
      'task.passed': '通过',
      'task.checkFailed': '未通过',
      'task.credentialUnavailable': '步骤凭据不可用，请检查项目和步骤授权',
      'task.timeout': '超时',
      'task.checkStopped': '已中断',
      'task.inputsChanged': '依赖已变更，需重新准备环境',
      'task.invalidProfile': '服务端环境配置无效，请检查版本和权限',
      'task.profileMismatch': '无法复现提交时的环境，请检查配置、锁文件和权限',
      'task.warm': '复用缓存',
      'task.cold': '新缓存',
      'task.network': '网络',
      'task.exitCode': '退出码',
      'task.completed': '远端已完成',
      'task.syncing': '正在补读远端记录',
      'task.syncRetry': '暂未读到答复，将自动重试',
      'task.synced': '答复已同步',
      'task.recent': '近期活动',
      'task.overview': '项目任务',
      'task.activity': '执行记录',
      'task.olderEvents': '更早的记录',
      'task.latest': '返回最新',
      'task.cancelTurn': '取消此轮次',
      'task.approvalExpired': '审批已过期',
      'task.cancelRequested': '已请求取消',
      'task.decision': '审批决定',
      'task.actionUnknown': '操作结果尚未确认，请检查最新记录后再操作。',
      'task.noJobs': '此项目还没有托管任务',
      'task.fetching': '正在读取远端队列…',
      'task.older': '更早的轮次',
      'task.newer': '更新的轮次',
      'task.approvalCount': '{n} 项待审批',
      'task.current': '当前轮次',
      'task.close': '关闭',
      'task.commandExecution': '命令',
      'task.fileChange': '文件修改',
      'task.agentMessage': '回复',
      'task.reasoning': '推理',
      'task.tokens': '输入 {input} · 输出 {output} tokens',
      'task.cancelled': '已取消排队',
      'task.stopping': '已请求取消，等待远端确认',
      'task.cancel': '取消',
      'task.accept': '允许一次',
      'task.decline': '拒绝',
      'task.hint': '首次发送时从远端 Git HEAD 创建独立分支，不带入未提交的修改。后续消息沿用该分支。',
      'task.wait': '等待首次发送',
      'task.queue': '排队中 · 第 {n} 位',
      'task.preparing': '准备工作树',
      'task.executing': '处理本轮请求',
      'task.idle': '工作树已创建',
      'task.retry': '准备未完成，发送消息重试',
      'task.done': '本轮已完成',
      'task.review': '查看变更',
      'task.delivering': '正在处理变更',
      'task.workspace': '未提交',
      'task.staged': '已暂存',
      'task.unstaged': '未暂存',
      'task.history': '已提交',
      'task.total': '相对基线',
      'task.binary': '二进制文件',
      'task.restore': '撤销未暂存修改',
      'task.commit': '提交选中文件',
      'task.publish': '推送并创建 PR',
      'task.message': '提交说明',
      'task.confirm': '确认操作',
      'task.back': '返回',
      'task.commitHint': '提交以下文件当前的完整内容，包括未暂存的修改。其余文件保留原状。',
      'task.restoreHint': '用暂存区版本覆盖以下文件。未暂存的修改将丢失。',
      'task.publishHint': '向下列 GitHub 仓库推送任务分支的全部提交，并创建或更新 PR。未提交的文件不会上传。',
      'task.readOnly': '当前为只读审阅。提交操作需要远端 Node.js。',
      'task.receipt': '已完成',
      'task.openPR': '打开 PR',
      'task.deliveryPending': 'PR 已发布，正在重试同步交付记录',
      'task.hide': '收起',
      'task.refresh': '刷新',
      'task.new': '未跟踪文件',
      'task.clean': '相对基线暂无变更',
      'task.loading': '正在读取变更…',
      'task.unknown': '状态待确认',
      'task.receipt.pending': '尚未收到轮次回执，等待执行器核查。',
      'task.receipt.legacy': '旧任务缺少消息标记，请手动核对原线程。',
      'task.receipt.none': '原线程中暂未找到匹配消息，执行器会再次核查。',
      'task.receipt.duplicate': '多条消息使用同一标记，请手动核对原线程。',
      'task.receipt.mismatch': '线程或工作目录不匹配，请检查任务绑定。',
      'task.receipt.unavailable': '暂时无法核实回执，请检查执行器和原线程。',
      'task.receipt.thread': '线程',
      'task.unconfirmed': '远端状态待确认，请先刷新会话',
      'task.interrupted': '远端已停止',
      'task.failed': '远端执行失败',
      'quota.title': '剩余额度',
      'quota.primary': '5 小时额度',
      'quota.secondary': '7 天额度',
      'quota.reset': '刷新时间',
      'quota.updated': '更新于',
      'quota.unavailable': '暂无额度数据',
      title: 'Codex 服务器',
      intro: '在这里维护远程 Codex 服务器。插件不依赖 dsh-remote：每台服务器下的 Codex 项目会各自成为一个工作区，项目的源文件夹会作为该工作区的目录，在 DSH 中编辑工作区的名称或源文件夹会写回远程 Codex 项目，侧栏工作区树显示 服务器 → Codex 项目 → 会话。服务器菜单的“刷新项目工作区”刷新项目工作区；项目工作区的右键菜单提供“刷新会话”，导入 Codex 项目目录下的交互式会话并同步远程新增的可见消息；在 DSH 中继续对话会回写到同一个 Codex 线程。服务器行不显示原生 + 按钮，添加工作区请用服务器菜单的“添加工作区…”。点击 Codex 图标打开服务器菜单。远程 Codex 的 Goal 以 DSH 原生目标组件显示，可在 DSH 中继续、暂停、编辑或清除；它由远程 Codex app-server 执行，DSH 不创建本地 Goal。命令、文件修改和权限审批会显示在 DSH 中并回传给远程 app-server。',
      loading: '正在读取服务器…',
      loadFailed: '读取失败：{msg}',
      empty: '还没有 Codex 服务器。点击“添加服务器”开始。',
      add: '添加服务器',
      remove: '删除',
      save: '保存',
      saving: '保存中…',
      saved: '已保存。',
      saveFailed: '保存失败：{msg}',
      test: '测试连接',
      testing: '测试中…',
      testOk: '连接成功。',
      testFailed: '连接失败：{msg}',
      newServer: '新服务器',
      edit: '编辑',
      cancel: '取消',
      removeConfirm: '确定删除服务器「{name}」？已创建的工作区和会话不会被删除。',
      'status.unknown': '未检测',
      'status.testing': '检测中…',
      'status.ok': '连接正常',
      'status.err': '连接失败',
      removeNote: '删除服务器不会删除已创建的工作区和会话；删除会立即保存。',
      'field.name': '服务器名称',
      'field.host': '主机地址',
      'field.port': '端口',
      'field.username': '用户名',
      'field.privateKeyPath': '私钥路径（可选）',
      'field.password': 'SSH 密码',
      'hint.name': '显示为侧栏中的 Codex 服务器名称。',
      'hint.host': 'SSH 主机地址，或 ~/.ssh/config 中定义的 Host 别名。',
      'hint.port': 'SSH 端口，默认 22。',
      'hint.username': 'SSH 登录用户名。',
      'hint.privateKeyPath': '不填则使用密码或本机 SSH agent。',
      'hint.password': '保存在 DSH 凭据存储中；留空表示不修改。',
      'password.configured': '✓ 密码已保存',
      'password.notConfigured': '尚未保存密码',
      'password.clear': '清除密码',
      'password.clearPending': '保存后将清除密码',
      'password.placeholder': '输入新的 SSH 密码（留空不修改）',
      'password.inServerFields': '服务器名称、主机地址、用户名或私钥路径不能填写 SSH 密码，请检查输入框。',
      'menu.refreshProjects': '刷新项目工作区',
      'menu.refreshSessions': '刷新会话',
      'menu.testSsh': '测试 SSH 连接',
      'menu.openSettings': '服务器设置',
      'menu.copyServer': '复制服务器信息',
      'menu.addWorkspace': '添加工作区…',
      'menu.downloadLocalProject': '从服务器同步到本地',
      'menu.gitSync': 'Git 同步',
      'approval.waitingForDecision': '有待处理的审批或问题',
      'input.submit': '提交回答',
      'input.text': '输入回答',
      'remoteGoal.status.active': '远程执行中',
      'remoteGoal.status.paused': '已暂停',
      'remoteGoal.status.blocked': '受阻',
      'remoteGoal.status.usageLimited': '额度受限',
      'remoteGoal.status.budgetLimited': '预算受限',
      'remoteGoal.status.complete': '已完成',
      'remoteGoal.status.unknown': '状态未知',
      'remoteGoal.error.threadBusy': '其他客户端正在运行此会话。可在那里继续操作，或等它释放线程后重试。',
      'remoteGoal.error.noMapping': '此会话尚未映射到远程 Codex 线程。',
      'remoteGoal.error.failed': '远程目标操作失败。',
      'approval.title.command': '远程 Codex 请求执行命令',
      'approval.title.fileChange': '远程 Codex 请求修改文件',
      'approval.title.permissions': '远程 Codex 请求权限',
      'approval.command': '命令',
      'approval.cwd': '工作目录',
      'approval.details': '详情',
      'approval.permissions': '请求的权限',
      'approval.decision.accept': '批准本次',
      'approval.decision.acceptForSession': '本会话内批准',
      'approval.decision.acceptWithExecpolicyAmendment': '批准并记住此命令',
      'approval.decision.applyNetworkPolicyAmendment': '应用此网络规则',
      'approval.decision.decline': '拒绝',
      'approval.decision.cancel': '拒绝并停止回合',
      'approval.bridgeBusy': '此会话由其他客户端运行，请在那里处理审批。',
      'approval.bridgeFailed': '远程 Codex 审批通道连接失败：{msg}',
      'approval.error.notFound': '审批请求已失效，请等待状态刷新。',
      'approval.error.invalid': '该审批选项不可用。',
      'approval.error.failed': '审批操作失败：{msg}',
      'approval.detailsUnavailable': '未能获取文件修改详情，但可以继续批准或拒绝。',
      'toast.refreshing': '正在刷新项目工作区…',
      'toast.refreshed': '已刷新：{count} 个工作区',
      'toast.refreshingSessions': '正在刷新 Codex 会话…',
      'toast.sessionsRefreshed': '会话已刷新：新增 {imported} 个、更新 {updated} 个',
      'toast.sessionsUpToDate': '会话已是最新',
      'toast.sessionRefreshFailed': '刷新会话失败：{msg}',
      'toast.sessionRefreshPartial': '会话刷新有 {failed} 项失败：{msg}',
      'toast.refreshFailed': '刷新失败：{msg}',
      'toast.testing': '正在测试 SSH 连接…',
      'toast.testOk': 'SSH 连接成功',
      'toast.testFailed': 'SSH 连接失败：{msg}',
      'toast.copied': '已复制服务器信息',
      'toast.copyFailed': '复制失败',
      'toast.settingsUnavailable': '请在 设置 → Codex 服务器 中编辑',
      'toast.downloading': '正在从服务器同步：{name}',
      'toast.downloaded': '已同步到本地：{name}',
      'toast.downloadFailed': '下载失败：{msg}',
      'toast.gitSyncing': '正在通过 Git 同步：{name}',
      'toast.gitSynced': 'Git 同步完成：{name}',
      'toast.gitConflictLocal': '本地仓库有合并冲突，请先解决后再同步。冲突文件为 {paths}',
      'toast.gitConflictRemote': '远程工作区有合并冲突，请先解决后再同步。冲突文件为 {paths}',
      'toast.gitSyncFailed': 'Git 同步失败：{msg}',
      'toast.gitNotSameRepository': '本地和远程目录已不是同一个 Git 仓库，请刷新后重试。',
      'toast.gitBranchMismatch': '本地和远程仓库的当前分支不一致，请先让两端位于同一分支。',
      'dialog.addTitle': '添加工作区',
      'dialog.close': '关闭',
      'dialog.local': '本地',
      'dialog.permissions': '本地文件夹权限',
      'dialog.permsNone': '仅本地',
      'dialog.permsHint': '可多选，按最高权限生效',
      'dialog.permsRead': '只读',
      'dialog.permsWrite': '读写',
      'dialog.permsFull': '完全访问',
      'dialog.permsClear': '不授权（仅本地）',
      'dialog.accessHint.read': '只读：可查看和读取本地文件和文件夹，不能修改、删除或重命名。',
      'dialog.accessHint.write': '读写：可读取、新建和修改本地文件和文件夹，不能删除或重命名。',
      'dialog.accessHint.full': '完全访问：可读取、新建、修改、删除和重命名本地文件和文件夹。',
      'dialog.mapHint': '仅授权可信服务器。授权操作会直接作用于本地原文件，映射期间请保持 DSH 主机在线。',
      'menu.unmap': '断开本地文件夹映射',
      'menu.unmapConfirm': '断开后，服务端将无法继续读写此文件夹。正在执行的任务可能中断。确定断开？',
      'toast.unmapped': '已断开映射，工作区已恢复为本地模式。',
      'dialog.online': '已挂载',
      'dialog.offline': '未挂载，下次发送消息时重连',
      'dialog.remote': '远程',
      'dialog.browse': '选择远程文件夹',
      'dialog.home': '主目录',
      'dialog.filter': '筛选当前目录',
      'dialog.folderColumn': '名称',
      'dialog.folderSelection': '文件夹',
      'dialog.loadingFolders': '正在读取远程文件夹…',
      'dialog.emptyFolders': '此目录下没有可选的子文件夹。',
      'dialog.retry': '重试',
      'dialog.openFolder': '打开',
      'dialog.newFolder': '新建文件夹',
      'dialog.folderName': '文件夹名称',
      'dialog.createFolder': '创建',
      'dialog.selectFolder': '选择文件夹',
      'dialog.up': '上一级',
      'dialog.createFailed': '新建失败，请检查名称和写入权限。',
      'dialog.listFailed': '无法列出远程文件夹，可手动输入路径。',
      'dialog.localPath': '本地文件夹地址',
      'dialog.chooseFolder': '选择文件夹',
      'dialog.picking': '正在选择文件夹…',
      'dialog.remotePath': '服务器上的目录',
      'dialog.chooseUnavailable': '无法打开系统文件夹选择器，请手动输入路径。',
      'dialog.cancel': '取消',
      'dialog.add': '添加工作区',
      'dialog.adding': '正在添加…',
      'dialog.added': '已添加工作区：{name}',
      'dialog.addFailed': '添加失败：{msg}',
    }

    const en = {
      'task.managed': 'Managed remotely (text only)',
      'task.offline': 'Worker offline. Task record retained.',
      'task.queued': 'Queued remotely',
      'task.submitting': 'Awaiting acknowledgement',
      'task.running': 'Running remotely',
      'task.waiting': 'Awaiting approval',
      'task.approvalExpires': 'Approval expires',
      'task.setup': 'Preparing environment',
      'task.testing': 'Running tests',
      'task.environment': 'Task environment',
      'task.check': 'Turn tests',
      'task.passed': 'Passed',
      'task.checkFailed': 'Failed',
      'task.credentialUnavailable': 'Step credential unavailable. Check project and stage grants.',
      'task.timeout': 'Timed out',
      'task.checkStopped': 'Interrupted',
      'task.inputsChanged': 'Dependencies changed. Prepare the environment again.',
      'task.invalidProfile': 'Invalid server environment. Check version and permissions.',
      'task.profileMismatch': 'Cannot reproduce the queued environment. Check the profile, lockfiles and permissions.',
      'task.warm': 'Reused cache',
      'task.cold': 'New cache',
      'task.network': 'Network',
      'task.exitCode': 'Exit code',
      'task.completed': 'Completed remotely',
      'task.syncing': 'Catching up on remote activity',
      'task.syncRetry': 'Reply unavailable. Retrying automatically.',
      'task.synced': 'Reply synced',
      'task.recent': 'Recent activity',
      'task.overview': 'Project tasks',
      'task.activity': 'Activity',
      'task.olderEvents': 'Earlier events',
      'task.latest': 'Back to latest',
      'task.cancelTurn': 'Cancel this turn',
      'task.approvalExpired': 'Approval expired',
      'task.cancelRequested': 'Cancellation requested',
      'task.decision': 'Approval decision',
      'task.actionUnknown': 'Action unconfirmed. Check the latest activity before retrying.',
      'task.noJobs': 'No managed tasks for this project',
      'task.fetching': 'Reading remote queue…',
      'task.older': 'Older turns',
      'task.newer': 'Newer turns',
      'task.approvalCount': '{n} pending approvals',
      'task.current': 'Current turn',
      'task.close': 'Close',
      'task.commandExecution': 'Command',
      'task.fileChange': 'File change',
      'task.agentMessage': 'Reply',
      'task.reasoning': 'Reasoning',
      'task.tokens': '{input} input · {output} output tokens',
      'task.cancelled': 'Cancelled before start',
      'task.stopping': 'Cancellation requested, awaiting confirmation',
      'task.cancel': 'Cancel',
      'task.accept': 'Allow once',
      'task.decline': 'Decline',
      'task.hint': 'First send creates a branch from remote Git HEAD without uncommitted edits. Follow-ups reuse it.',
      'task.wait': 'Waiting for first message',
      'task.queue': 'Queued · #{n}',
      'task.preparing': 'Preparing worktree',
      'task.executing': 'Processing request',
      'task.idle': 'Worktree created',
      'task.retry': 'Setup incomplete. Send a message to retry.',
      'task.done': 'Turn completed',
      'task.review': 'Review changes',
      'task.delivering': 'Updating changes',
      'task.workspace': 'Uncommitted',
      'task.staged': 'Staged',
      'task.unstaged': 'Unstaged',
      'task.history': 'Committed',
      'task.total': 'Since base',
      'task.binary': 'Binary file',
      'task.restore': 'Discard unstaged edits',
      'task.commit': 'Commit selected files',
      'task.publish': 'Push and create PR',
      'task.message': 'Commit message',
      'task.confirm': 'Confirm action',
      'task.back': 'Back',
      'task.commitHint': 'Commit the current contents of these files, including unstaged edits. Other files keep their current state.',
      'task.restoreHint': 'Overwrite this file with its staged version. Unstaged edits will be lost.',
      'task.publishHint': 'Push all commits on the task branch to this GitHub repository and create or update a PR. Uncommitted edits stay in the worktree.',
      'task.readOnly': 'Read-only review. Delivery requires Node.js on the server.',
      'task.receipt': 'Completed',
      'task.openPR': 'Open PR',
      'task.deliveryPending': 'PR published. Retrying receipt sync.',
      'task.hide': 'Collapse',
      'task.refresh': 'Refresh',
      'task.new': 'Untracked files',
      'task.clean': 'No changes from base',
      'task.loading': 'Loading changes…',
      'task.unknown': 'Status unconfirmed',
      'task.receipt.pending': 'Missing turn receipt. Waiting for the worker to check.',
      'task.receipt.legacy': 'This older job has no message marker. Check the original thread manually.',
      'task.receipt.none': 'No matching message yet. The worker will check again.',
      'task.receipt.duplicate': 'Multiple messages share this marker. Check the original thread manually.',
      'task.receipt.mismatch': 'Thread or working directory mismatch. Check the task binding.',
      'task.receipt.unavailable': 'Receipt unavailable. Check the worker and original thread.',
      'task.receipt.thread': 'Thread',
      'task.unconfirmed': 'Remote status unknown. Refresh sessions first.',
      'task.interrupted': 'Stopped remotely',
      'task.failed': 'Remote turn failed',
      'quota.title': 'Quota left',
      'quota.primary': '5-hour quota',
      'quota.secondary': '7-day quota',
      'quota.reset': 'Refreshes',
      'quota.updated': 'Updated',
      'quota.unavailable': 'Quota unavailable',
      title: 'Codex servers',
      intro: 'Maintain remote Codex servers here. This plugin does not depend on dsh-remote: every Codex project on a server becomes its own workspace, its source folders become that workspace\'s directories, and editing the workspace name or source folders in DSH is written back to the remote Codex project. The sidebar workspace tree shows server → Codex project → sessions. The server menu\'s Refresh project workspaces action refreshes project workspaces; the project workspace context menu offers Refresh sessions, which imports interactive conversations from the Codex project folders and appends new remote visible messages to the matching DSH sessions. Continuing a conversation in DSH writes to the same Codex thread. Server rows no longer show the native + button; add a workspace from the server menu\'s Add workspace… action. Click the Codex glyph to open the server menu. Remote Codex goals use DSH\'s native GoalBar and can be continued, paused, edited or cleared from DSH; a remote Codex app-server executes them and DSH never creates a local Goal for them. Command, file-change and permission approvals are shown in DSH and answered back to the remote app-server.',
      loading: 'Loading servers…',
      loadFailed: 'Failed to load: {msg}',
      empty: 'No Codex servers yet. Choose Add server to begin.',
      add: 'Add server',
      remove: 'Remove',
      save: 'Save',
      saving: 'Saving…',
      saved: 'Saved.',
      saveFailed: 'Failed to save: {msg}',
      test: 'Test connection',
      testing: 'Testing…',
      testOk: 'Connection succeeded.',
      testFailed: 'Connection failed: {msg}',
      newServer: 'New server',
      edit: 'Edit',
      cancel: 'Cancel',
      removeConfirm: 'Delete server "{name}"? Existing workspaces and sessions are kept.',
      'status.unknown': 'Not checked',
      'status.testing': 'Checking…',
      'status.ok': 'Connected',
      'status.err': 'Connection failed',
      removeNote: 'Removing a server keeps its workspaces and sessions; the removal is saved immediately.',
      'field.name': 'Server name',
      'field.host': 'Host',
      'field.port': 'Port',
      'field.username': 'Username',
      'field.privateKeyPath': 'Private key path (optional)',
      'field.password': 'SSH password',
      'hint.name': 'Shown as the Codex server name in the sidebar.',
      'hint.host': 'SSH host address, or a Host alias defined in ~/.ssh/config.',
      'hint.port': 'SSH port, default 22.',
      'hint.username': 'SSH login user.',
      'hint.privateKeyPath': 'When empty, the password or the local SSH agent is used.',
      'hint.password': 'Stored in DSH credential storage; leave blank to keep the current value.',
      'password.configured': '✓ Password saved',
      'password.notConfigured': 'No password saved',
      'password.clear': 'Clear password',
      'password.clearPending': 'Password will be cleared on Save',
      'password.placeholder': 'Enter a new SSH password (blank keeps the current one)',
      'password.inServerFields': 'The server name, host, username or private key path must not contain the SSH password. Check the input fields.',
      'menu.refreshProjects': 'Refresh project workspaces',
      'menu.refreshSessions': 'Refresh sessions',
      'menu.testSsh': 'Test SSH connection',
      'menu.openSettings': 'Server settings',
      'menu.copyServer': 'Copy server info',
      'menu.addWorkspace': 'Add workspace…',
      'menu.downloadLocalProject': 'Sync server changes to local',
      'menu.gitSync': 'Git sync',
      'approval.waitingForDecision': 'An approval or question needs your attention',
      'input.submit': 'Submit answers',
      'input.text': 'Enter an answer',
      'remoteGoal.status.active': 'Running remotely',
      'remoteGoal.status.paused': 'Paused',
      'remoteGoal.status.blocked': 'Blocked',
      'remoteGoal.status.usageLimited': 'Usage limited',
      'remoteGoal.status.budgetLimited': 'Budget limited',
      'remoteGoal.status.complete': 'Complete',
      'remoteGoal.status.unknown': 'Unknown',
      'remoteGoal.error.threadBusy': 'Another client is running this thread. Continue there or retry after it releases the thread.',
      'remoteGoal.error.noMapping': 'This session is not mapped to a remote Codex thread.',
      'remoteGoal.error.failed': 'Remote goal operation failed.',
      'approval.title.command': 'Remote Codex requests command approval',
      'approval.title.fileChange': 'Remote Codex requests file changes',
      'approval.title.permissions': 'Remote Codex requests permissions',
      'approval.command': 'Command',
      'approval.cwd': 'Working directory',
      'approval.details': 'Details',
      'approval.permissions': 'Requested permissions',
      'approval.decision.accept': 'Approve once',
      'approval.decision.acceptForSession': 'Approve for this session',
      'approval.decision.acceptWithExecpolicyAmendment': 'Approve and remember',
      'approval.decision.applyNetworkPolicyAmendment': 'Apply network rule',
      'approval.decision.decline': 'Deny',
      'approval.decision.cancel': 'Deny and stop turn',
      'approval.bridgeBusy': 'Handle approvals in the client running this thread.',
      'approval.bridgeFailed': 'Remote Codex approval channel failed: {msg}',
      'approval.error.notFound': 'The approval request is no longer pending. Wait for the state to refresh.',
      'approval.error.invalid': 'That approval decision is not available.',
      'approval.error.failed': 'Approval action failed: {msg}',
      'approval.detailsUnavailable': 'File change details could not be loaded. You can still approve or deny.',
      'toast.refreshing': 'Refreshing project workspaces…',
      'toast.refreshed': 'Refreshed: {count} workspaces',
      'toast.refreshingSessions': 'Refreshing Codex sessions…',
      'toast.sessionsRefreshed': 'Sessions refreshed: imported {imported}, updated {updated}',
      'toast.sessionsUpToDate': 'Sessions are up to date',
      'toast.sessionRefreshFailed': 'Session refresh failed: {msg}',
      'toast.sessionRefreshPartial': '{failed} session sync operation(s) failed: {msg}',
      'toast.refreshFailed': 'Refresh failed: {msg}',
      'toast.testing': 'Testing SSH connection…',
      'toast.testOk': 'SSH connection succeeded',
      'toast.testFailed': 'SSH connection failed: {msg}',
      'toast.copied': 'Server info copied',
      'toast.copyFailed': 'Copy failed',
      'toast.settingsUnavailable': 'Edit this server in Settings → Codex Servers',
      'toast.downloading': 'Syncing from server: {name}',
      'toast.downloaded': 'Synced to local: {name}',
      'toast.downloadFailed': 'Download failed: {msg}',
      'toast.gitSyncing': 'Syncing through Git: {name}',
      'toast.gitSynced': 'Git sync complete: {name}',
      'toast.gitConflictLocal': 'Resolve the local merge conflict before syncing again. Files: {paths}',
      'toast.gitConflictRemote': 'Resolve the remote workspace merge conflict before syncing again. Files: {paths}',
      'toast.gitSyncFailed': 'Git sync failed: {msg}',
      'toast.gitNotSameRepository': 'The local and remote directories are no longer clones of the same Git repository. Refresh and try again.',
      'toast.gitBranchMismatch': 'The local and remote repositories are on different branches. Put both workspaces on the same branch first.',
      'dialog.addTitle': 'Add workspace',
      'dialog.close': 'Close',
      'dialog.local': 'Local',
      'dialog.permissions': 'Local folder permissions',
      'dialog.permsNone': 'Local only',
      'dialog.permsHint': 'Select several; the highest applies',
      'dialog.permsRead': 'Read only',
      'dialog.permsWrite': 'Read/write',
      'dialog.permsFull': 'Full access',
      'dialog.permsClear': 'No access (local only)',
      'dialog.accessHint.read': 'Read only: view and read local files and folders; nothing can be changed, deleted, or renamed.',
      'dialog.accessHint.write': 'Read/write: read, create, and modify local files and folders; nothing can be deleted or renamed.',
      'dialog.accessHint.full': 'Full access: read, create, modify, delete, and rename local files and folders.',
      'dialog.mapHint': 'Trust this server before granting access. Granted operations affect the original files. Keep the DSH host online.',
      'menu.unmap': 'Disconnect local folder mapping',
      'menu.unmapConfirm': 'Disconnect server access to this folder? Active work may be interrupted.',
      'toast.unmapped': 'Mapping removed. This workspace is local again.',
      'dialog.online': 'Mounted',
      'dialog.offline': 'Offline. Reconnects on the next message',
      'dialog.remote': 'Remote',
      'dialog.browse': 'Choose remote folder',
      'dialog.home': 'Home',
      'dialog.filter': 'Filter this directory',
      'dialog.folderColumn': 'Name',
      'dialog.folderSelection': 'Folder',
      'dialog.loadingFolders': 'Loading remote folders…',
      'dialog.emptyFolders': 'No selectable subfolders here.',
      'dialog.retry': 'Retry',
      'dialog.openFolder': 'Open',
      'dialog.newFolder': 'New folder',
      'dialog.folderName': 'Folder name',
      'dialog.createFolder': 'Create',
      'dialog.selectFolder': 'Select folder',
      'dialog.up': 'Up',
      'dialog.createFailed': 'Cannot create folder. Check the name and permissions.',
      'dialog.listFailed': 'Cannot list remote folders. Enter a path manually.',
      'dialog.localPath': 'Local folder path',
      'dialog.chooseFolder': 'Choose folder',
      'dialog.picking': 'Choosing folder…',
      'dialog.remotePath': 'Directory on the server',
      'dialog.chooseUnavailable': 'The system folder chooser is unavailable; type the path manually.',
      'dialog.cancel': 'Cancel',
      'dialog.add': 'Add workspace',
      'dialog.adding': 'Adding…',
      'dialog.added': 'Workspace added: {name}',
      'dialog.addFailed': 'Failed to add: {msg}',
    }

    const dictionaries = { zh, en, ja: en, es: en, fr: en, de: en, ru: en, pt: en }

    const S = {
      page: { maxWidth: 820, margin: '0 auto', padding: '20px 2px 28px', display: 'flex', flexDirection: 'column', gap: 12, color: 'var(--dsw-alias-label-primary)' },
      h2: { margin: 0, fontSize: 20, lineHeight: 1.3, fontWeight: 600 },
      intro: { margin: 0, fontSize: 13, lineHeight: 1.6, color: 'var(--dsw-alias-label-secondary)' },
      hint: { margin: 0, fontSize: 12, lineHeight: 1.6, color: 'var(--dsw-alias-label-secondary)' },
      empty: { border: '1px dashed var(--dsw-alias-border-l2)', borderRadius: 10, padding: '20px 14px', textAlign: 'center', color: 'var(--dsw-alias-label-secondary)', fontSize: 13 },
      card: { border: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-layer-1)', borderRadius: 10, padding: 14, display: 'flex', flexDirection: 'column', gap: 10 },
      cardHeader: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
      cardTitle: { fontSize: 14, fontWeight: 600, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      keyPathLine: { minHeight: 18, fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-secondary)', wordBreak: 'break-all' },
      statusDot: { width: 11, height: 11, borderRadius: '50%', flex: 'none', boxShadow: '0 0 0 2px var(--dsw-alias-border-l1)' },
      rowInline: { display: 'flex', gap: 10, alignItems: 'flex-start', flexWrap: 'wrap' },
      row: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' },
      col: { flex: '1 1 180px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 4 },
      col2: { flex: '2 1 260px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 4 },
      colPort: { flex: '0 0 100px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 4 },
      label: { fontSize: 12, fontWeight: 500, color: 'var(--dsw-alias-label-primary)' },
      input: { width: '100%', boxSizing: 'border-box', padding: '7px 9px', borderRadius: 7, border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-primary)', fontSize: 13, fontFamily: 'inherit', outline: 'none' },
      button: { border: 'none', borderRadius: 8, padding: '7px 13px', background: 'var(--dsw-alias-brand-primary)', color: '#fff', fontSize: 12, fontWeight: 500, cursor: 'pointer', fontFamily: 'inherit', whiteSpace: 'nowrap' },
      secondary: { border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 8, padding: '7px 13px', background: 'transparent', color: 'var(--dsw-alias-label-primary)', fontSize: 12, fontWeight: 500, cursor: 'pointer', fontFamily: 'inherit', whiteSpace: 'nowrap' },
      danger: { border: '1px solid var(--dsw-alias-state-error-primary)', borderRadius: 8, padding: '7px 13px', background: 'transparent', color: 'var(--dsw-alias-state-error-primary)', fontSize: 12, fontWeight: 500, cursor: 'pointer', fontFamily: 'inherit', whiteSpace: 'nowrap' },
      footer: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
      ok: { fontSize: 12, color: 'var(--dsw-alias-state-success-primary)' },
      err: { fontSize: 12, color: 'var(--dsw-alias-state-error-primary)' },
      passwordRow: { display: 'flex', flexDirection: 'column', gap: 4 },
      passwordLine: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' },
    }

    const A = {
      card: {
        boxSizing: 'border-box',
        width: 'calc(100% - var(--dsh-composer-side-clearance) - var(--dsh-composer-side-clearance) - var(--dsh-composer-dock-inset) - var(--dsh-composer-dock-inset) - var(--dsh-composer-dock-inset) - var(--dsh-composer-dock-inset))',
        maxWidth: 'calc(var(--dsh-composer-card-max-width) - 4 * var(--dsh-composer-dock-inset))',
        margin: '0 auto 8px',
        padding: '10px 12px',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 10,
        background: 'var(--dsw-alias-bg-layer-1)',
        boxShadow: 'var(--dsw-elevation-panel)',
        color: 'var(--dsw-alias-label-primary)',
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        fontSize: 13,
        lineHeight: '20px',
      },
      title: { fontSize: 13, fontWeight: 600 },
      secondaryText: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
      meta: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary)', wordBreak: 'break-all' },
      pre: {
        margin: 0,
        padding: '6px 8px',
        borderRadius: 7,
        background: 'var(--dsw-alias-bg-base)',
        color: 'var(--dsw-alias-label-secondary)',
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        fontSize: 11,
        lineHeight: '16px',
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
        maxHeight: 160,
        overflow: 'auto',
      },
      actions: { display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end', marginTop: 2 },
      button: { ...S.button, padding: '5px 11px' },
      secondary: { ...S.secondary, padding: '5px 11px' },
      danger: { ...S.danger, padding: '5px 11px' },
      error: { ...S.err, whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
      stack: { display: 'flex', flexDirection: 'column', gap: 8 },
    }

    const D = {
      overlay: {
        position: 'fixed', inset: 0, zIndex: 10000, padding: 16,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        background: 'rgba(0, 0, 0, 0.38)',
      },
      panel: {
        width: 'min(560px, 100%)', maxHeight: 'calc(100vh - 32px)', overflow: 'auto',
        padding: 18, borderRadius: 12, display: 'flex', flexDirection: 'column', gap: 12,
        background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)',
        border: '1px solid var(--dsw-alias-border-l2)',
        boxShadow: '0 18px 48px rgba(0, 0, 0, 0.3)',
      },
      header: { display: 'flex', alignItems: 'center', gap: 8 },
      title: { margin: 0, flex: '1 1 auto', minWidth: 0, fontSize: 16, lineHeight: 1.35, fontWeight: 600 },
      close: {
        border: 'none', background: 'transparent', color: 'var(--dsw-alias-label-secondary)',
        fontSize: 20, lineHeight: '20px', padding: '2px 6px', borderRadius: 6,
        cursor: 'pointer', fontFamily: 'inherit',
      },
      field: { display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 },
      label: { fontSize: 12, fontWeight: 500, color: 'var(--dsw-alias-label-primary)' },
      row: { display: 'flex', gap: 8, alignItems: 'center' },
      hint: { margin: 0, fontSize: 12, lineHeight: 1.6, color: 'var(--dsw-alias-label-secondary)' },
      warning: { margin: 0, fontSize: 12, lineHeight: 1.6, color: 'var(--dsw-alias-state-warn-primary)' },
      error: { margin: 0, fontSize: 12, lineHeight: 1.6, color: 'var(--dsw-alias-state-error-primary)' },
      checkRow: {
        display: 'flex', gap: 8, alignItems: 'center',
        fontSize: 14, lineHeight: '20px', color: 'var(--dsw-alias-label-primary)',
      },
      footer: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 },
    }

    const WORKSPACE_DIALOG_CSS = `
      .rc-workspace-dialog.rc-workspace-dialog { width: min(560px, 100%); max-height: 100%; }
      .rc-workspace-dialog.rc-remote-picker { width: min(900px, 100%); }
      .rc-folder-pane { display: grid; grid-template-columns: minmax(120px, 23%) minmax(0, 1fr); height: clamp(180px, 43vh, 440px); border: 1px solid var(--dsw-alias-border-l3); border-radius: 6px; overflow: hidden; }
      .rc-folder-pane nav, .rc-folder-list { overflow: auto; padding: 6px; }
      .rc-folder-pane nav { background: var(--dsw-alias-bg-layer-2); border-right: 1px solid var(--dsw-alias-border-l3); }
      .rc-folder-label, .rc-folder-row { display: block; box-sizing: border-box; width: 100%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; padding: 7px 10px; text-align: left; }
      .rc-folder-label { font-size: 12px; color: var(--dsw-alias-label-secondary); border-bottom: 1px solid var(--dsw-alias-border-l2); margin-bottom: 4px; }
      .rc-folder-row { font: inherit; font-size: 13px; color: inherit; background: transparent; border: 0; border-radius: 4px; cursor: pointer; }
      .rc-folder-row:hover { background: var(--dsw-alias-interactive-bg-hover); }
      .rc-folder-row[aria-pressed=true] { background: rgba(58,146,244,.19); }
      .rc-folder-list .rc-folder-row::before { content: ''; display: inline-block; width: 16px; height: 13px; margin-right: 9px; vertical-align: -1px; background: linear-gradient(#e9a52d 30%,#ffd56b 30%); clip-path: polygon(0 0,40% 0,53% 19%,100% 19%,100% 100%,0 100%); border-radius: 2px; }
      .rc-workspace-dialog .rc-workspace-dialog-content { min-height: 0; overflow-y: auto; }
      .rc-workspace-dialog .rc-workspace-tabs [role="tab"] { align-items: center; justify-content: center; text-align: center; }
      .rc-workspace-dialog .rc-workspace-path-input { flex: 1 1 180px; min-width: 0; height: 36px; box-sizing: border-box; }
      .rc-workspace-dialog .rc-workspace-path-field { flex: none; width: 100%; }
      .rc-workspace-dialog .rc-workspace-path-input input { width: 100%; }
      .rc-workspace-dialog .rc-workspace-path-group { display: flex; align-items: stretch; min-width: 0; border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-1); }
      .rc-workspace-dialog .rc-workspace-path-group:focus-within { border-color: var(--dsw-alias-state-business-primary); }
      .rc-workspace-dialog .rc-workspace-path-group .rc-workspace-path-input { flex: 1 1 180px; min-width: 0; height: 36px; border: 0 !important; border-radius: 0 !important; background: transparent !important; box-shadow: none !important; }
      .rc-workspace-dialog .rc-workspace-path-group .rc-workspace-path-input:focus-within { border-color: transparent; }
      .rc-workspace-dialog .rc-workspace-perm { flex: none; display: inline-flex; }
      .rc-workspace-dialog .rc-workspace-perm-trigger { display: inline-flex; align-items: center; justify-content: space-between; gap: 6px; min-width: 96px; height: 36px; padding: 0 10px 0 12px; box-sizing: border-box; border: 0; border-left: 0.5px solid var(--dsw-alias-border-l3); border-radius: 0 var(--dsw-radius-md) var(--dsw-radius-md) 0; background: transparent; color: var(--dsw-alias-label-primary); font-family: inherit; font-size: 13px; line-height: 20px; white-space: nowrap; cursor: pointer; }
      .rc-workspace-dialog .rc-workspace-perm-trigger:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
      .rc-workspace-dialog .rc-workspace-perm-trigger:disabled { cursor: not-allowed; opacity: 0.5; }
      .rc-workspace-dialog .rc-workspace-perm-trigger:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: -2px; }
      .rc-workspace-dialog .rc-workspace-perm-chevron { font-size: 10px; line-height: 1; color: var(--dsw-alias-label-tertiary); }
      .rc-workspace-perm-list { min-width: min(200px, calc(100vw - 24px)); }
      .rc-workspace-dialog .rc-workspace-perm-fallback { position: relative; display: inline-flex; }
      .rc-workspace-dialog .rc-workspace-perm-fallback > summary { list-style: none; }
      .rc-workspace-dialog .rc-workspace-perm-fallback > summary::-webkit-details-marker { display: none; }
      .rc-workspace-dialog .rc-workspace-perm-pop { position: absolute; top: calc(100% + 4px); right: 0; z-index: 20; display: flex; flex-direction: column; gap: 2px; min-width: 200px; padding: 6px; box-sizing: border-box; border: 1px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-md, 8px); background: var(--dsw-alias-bg-layer-1); box-shadow: var(--dsw-elevation-prominent, 0 8px 24px rgba(0, 0, 0, 0.18)); }
      .rc-workspace-dialog .rc-workspace-perm-hint { padding: 4px 8px; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-tertiary); }
      .rc-workspace-dialog .rc-workspace-perm-option { display: flex; align-items: center; gap: 8px; padding: 6px 8px; border-radius: 6px; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-primary); cursor: pointer; }
      .rc-workspace-dialog .rc-workspace-perm-option:hover { background: var(--dsw-alias-interactive-bg-hover); }
      .rc-workspace-dialog .rc-workspace-perm-clear { margin-top: 4px; padding: 6px 8px; border: 0; border-top: 0.5px solid var(--dsw-alias-border-l3); border-radius: 0 0 6px 6px; background: transparent; color: var(--dsw-alias-label-secondary); font-family: inherit; font-size: 12px; line-height: 18px; text-align: left; cursor: pointer; }
      .rc-workspace-dialog .rc-workspace-perm-clear:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
      .rc-workspace-dialog .rc-workspace-folder { display: flex; flex-direction: column; justify-content: center; gap: 10px; height: 114px; padding: 12px; box-sizing: border-box; border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-lg, 12px); }
      .rc-workspace-dialog .rc-workspace-choose { display: flex; align-items: center; justify-content: center; gap: 6px; box-sizing: border-box; width: 100%; height: 42px; padding: 0 14px; border: 1px dashed var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-md, 8px); background: transparent; color: var(--dsw-alias-label-primary); cursor: pointer; font-family: inherit; font-size: 14px; line-height: 20px; font-weight: 500; text-align: center; white-space: nowrap; }
      .rc-workspace-dialog .rc-workspace-choose:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
      .rc-workspace-dialog .rc-workspace-choose:disabled { cursor: not-allowed; opacity: 0.4; }
      .rc-workspace-dialog .rc-workspace-choose:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
    `

    function Field(props) {
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 } },
        h('span', { style: S.label }, props.label),
        props.children,
        props.hint ? h('span', { style: S.hint }, props.hint) : null)
    }

    function adoptServer(server) {
      return {
        ...(server || {}),
        password: '',
        clearPassword: false,
        testing: false,
        testMessage: null,
        status: 'unknown',
      }
    }

    function serverPayload(server) {
      const payload = {
        name: server.name || '',
        host: server.host || '',
        port: Number(server.port) || 22,
        username: server.username || '',
        privateKeyPath: server.privateKeyPath || '',
      }
      if (server.id) payload.id = server.id
      if (server.password) payload.password = server.password
      if (server.clearPassword) payload.clearPassword = true
      return payload
    }

    function statusColor(status) {
      if (status === 'ok') return 'var(--dsw-alias-state-success-primary)'
      if (status === 'err') return 'var(--dsw-alias-state-error-primary)'
      if (status === 'testing') return 'var(--dsw-alias-brand-primary)'
      return 'var(--dsw-alias-label-tertiary)'
    }

    function serverAccount(server) {
      const user = String(server.username || '')
      const host = String(server.host || '')
      const port = Number(server.port) || 22
      return (user ? user + '@' : '') + host + (port !== 22 ? ':' + port : '')
    }

    function ServerSummaryCard(props) {
      const t = props.t
      const s = props.server
      const i = props.index
      const status = s.status || (s.testing ? 'testing' : 'unknown')
      const statusTitle = status === 'err' && s.testMessage?.text ? s.testMessage.text : t('status.' + status)
      return h('section', { style: S.card },
        h('div', { style: S.cardHeader },
          h('span', { style: S.cardTitle }, serverAccount(s) || s.name || t('newServer')),
          h('span', {
            role: 'img',
            title: statusTitle,
            'aria-label': statusTitle,
            style: { ...S.statusDot, background: statusColor(status) },
          })),
        h('div', { style: S.keyPathLine }, s.privateKeyPath ? String(s.privateKeyPath) : ''),
        h('div', { style: S.footer },
          h('button', {
            type: 'button',
            style: { ...S.secondary, opacity: props.disabled ? 0.55 : 1 },
            disabled: props.disabled,
            onClick: () => props.onEdit(i),
          }, t('edit')),
          h('button', {
            type: 'button',
            style: { ...S.danger, opacity: props.disabled ? 0.55 : 1 },
            disabled: props.disabled,
            onClick: () => props.onRemove(i),
          }, t('remove'))))
    }

    function ServerEditor(props) {
      const t = props.t
      const s = props.server
      const i = props.index
      const update = (key, value) => props.onUpdate(i, key, value)
      return h('section', { style: S.card },
        h('div', { style: S.cardHeader },
          h('span', { style: S.cardTitle }, s.name || t('newServer')),
          s.clearPassword ? h('span', { style: S.err }, t('password.clearPending')) : null),
        h('div', { style: S.rowInline },
          h('div', { style: S.col }, h(Field, { label: t('field.name'), hint: t('hint.name') },
            h('input', { name: 'rc-server-name', style: S.input, type: 'text', value: s.name || '', spellCheck: false, autoComplete: 'off', placeholder: 'TencentCloud', onChange: (e) => update('name', e.target.value) }))),
          h('div', { style: S.col2 }, h(Field, { label: t('field.host'), hint: t('hint.host') },
            h('input', { name: 'rc-server-host', style: S.input, type: 'text', value: s.host || '', spellCheck: false, autoComplete: 'off', placeholder: 'example.com', onChange: (e) => update('host', e.target.value) }))),
          h('div', { style: S.colPort }, h(Field, { label: t('field.port'), hint: t('hint.port') },
            h('input', { name: 'rc-server-port', style: S.input, type: 'number', min: 1, max: 65535, value: s.port || 22, autoComplete: 'off', onChange: (e) => update('port', e.target.value) })))),
        h('div', { style: S.rowInline },
          h('div', { style: S.col }, h(Field, { label: t('field.username'), hint: t('hint.username') },
            h('input', { name: 'rc-server-username', style: S.input, type: 'text', value: s.username || '', spellCheck: false, autoComplete: 'off', placeholder: 'Administrator', onChange: (e) => update('username', e.target.value) }))),
          h('div', { style: S.col2 }, h(Field, { label: t('field.privateKeyPath'), hint: t('hint.privateKeyPath') },
            h('input', { name: 'rc-server-private-key', style: S.input, type: 'text', value: s.privateKeyPath || '', spellCheck: false, autoComplete: 'off', placeholder: 'C:\\Users\\you\\.ssh\\id_ed25519', onChange: (e) => update('privateKeyPath', e.target.value) })))),
        h('div', { style: S.passwordRow },
          h('span', { style: S.label }, t('field.password')),
          h('div', { style: S.passwordLine },
            h('input', { name: 'rc-server-password', style: { ...S.input, flex: '1 1 240px', width: 'auto' }, type: 'password', value: s.password || '', autoComplete: 'off', spellCheck: false, placeholder: t('password.placeholder'), onChange: (e) => update('password', e.target.value) }),
            s.hasPassword && !s.clearPassword ? h('button', { type: 'button', style: S.secondary, onClick: () => props.onClearPassword(i) }, t('password.clear')) : null),
          h('span', { style: s.hasPassword && !s.clearPassword ? S.ok : S.hint }, s.clearPassword ? t('password.clearPending') : (s.hasPassword ? t('password.configured') : t('password.notConfigured'))),
          h('span', { style: S.hint }, t('hint.password'))),
        h('div', { style: S.footer },
          h('button', { type: 'button', style: { ...S.secondary, opacity: s.testing || props.saving || !s.host ? 0.55 : 1 }, disabled: s.testing || props.saving || !s.host, onClick: () => props.onTest(i) }, s.testing ? t('testing') : t('test')),
          h('button', { type: 'button', style: { ...S.button, opacity: props.saving ? 0.55 : 1 }, disabled: props.saving, onClick: () => props.onSave() }, props.saving ? t('saving') : t('save')),
          h('button', { type: 'button', style: S.secondary, disabled: props.saving, onClick: () => props.onCancel() }, t('cancel')),
          s.testMessage ? h('span', { style: s.testMessage.kind === 'err' ? S.err : S.ok }, s.testMessage.text) : null))
    }

    function RemoteCodexSettingsPage(props) {
      const t = props.t
      const [servers, setServers] = React.useState([])
      const [loading, setLoading] = React.useState(true)
      const [loadError, setLoadError] = React.useState('')
      const [saving, setSaving] = React.useState(false)
      const [message, setMessage] = React.useState({ kind: '', text: '' })
      const [editing, setEditing] = React.useState(null)

      React.useEffect(() => {
        let alive = true
        api('GET', SERVERS_PATH).then((data) => {
          if (!alive) return
          if (typeof data.workspaceRoot === 'string') cachedWorkspaceRoot = data.workspaceRoot
          if (Array.isArray(data.workspaceIds)) cachedWorkspaceIds = data.workspaceIds
          if (Array.isArray(data.servers)) cachedServers = data.servers
          if (Array.isArray(data.localProjects)) cachedLocalProjects = data.localProjects
          if (Array.isArray(data.gitProjects)) cachedGitProjects = data.gitProjects
          const adopted = (data.servers || []).map(adoptServer)
          setServers(adopted)
          setLoading(false)
          adopted.forEach((server, index) => {
            if (server.id) void test(index, server)
          })
        }).catch((error) => {
          if (!alive) return
          setLoadError(t('loadFailed', { msg: String(error && error.message ? error.message : error) }))
          setLoading(false)
        })
        return () => { alive = false }
      }, [])

      const update = (index, key, value) => {
        setServers((previous) => previous.map((server, i) => {
          if (i !== index) return server
          const next = { ...server, [key]: value }
          if (key === 'password' && value) next.clearPassword = false
          return next
        }))
      }

      const add = () => {
        if (editing || saving) return
        const index = servers.length
        setServers((previous) => [...previous, {
          id: '', name: '', host: '', port: 22, username: '', privateKeyPath: '',
          password: '', hasPassword: false, clearPassword: false, testing: false, testMessage: null,
          status: 'unknown',
        }])
        setEditing({ index, original: null, isNew: true })
        setMessage({ kind: '', text: '' })
      }

      const startEdit = (index) => {
        const server = servers[index]
        if (!server || editing || saving) return
        setEditing({ index, original: { ...server }, isNew: !server.id })
        setMessage({ kind: '', text: '' })
      }

      const cancelEdit = () => {
        if (!editing || saving) return
        if (editing.isNew) {
          setServers((previous) => previous.filter((_, i) => i !== editing.index))
        } else {
          setServers((previous) => previous.map((server, i) => i === editing.index ? editing.original : server))
        }
        setEditing(null)
        setMessage({ kind: '', text: '' })
      }

      const remove = async (index) => {
        const server = servers[index]
        if (!server || saving) return
        if (server.id && typeof window.confirm === 'function') {
          const label = serverAccount(server) || server.name || ''
          if (!window.confirm(t('removeConfirm', { name: label }))) return
        }
        const previous = servers
        const next = previous.filter((_, i) => i !== index)
        setServers(next)
        const ok = await persist(next)
        if (!ok) setServers(previous)
      }

      const clearPassword = (index) => {
        setServers((previous) => previous.map((server, i) => i === index
          ? { ...server, password: '', clearPassword: true }
          : server))
      }

      const test = async (index, target) => {
        const server = target || servers[index]
        if (!server) return
        const id = server.id || ''
        const patch = (fields) => setServers((previous) => previous.map((item, i) => (
          i === index && (!id || item.id === id) ? { ...item, ...fields } : item
        )))
        patch({ testing: true, status: 'testing', testMessage: null })
        try {
          const data = await api('POST', TEST_PATH, { server: serverPayload(server), password: server.password || undefined })
          patch({
            testing: false,
            status: data.ok ? 'ok' : 'err',
            testMessage: data.ok
              ? { kind: 'ok', text: t('testOk') }
              : { kind: 'err', text: t('testFailed', { msg: data.output || data.error || 'exit ' + data.exitCode }) },
          })
        } catch (error) {
          patch({
            testing: false,
            status: 'err',
            testMessage: { kind: 'err', text: t('testFailed', { msg: String(error && error.message ? error.message : error) }) },
          })
        }
      }

      const persist = async (list) => {
        const secretInServerFields = list.some((server) => {
          const secret = typeof server.password === 'string' ? server.password.trim() : ''
          if (!secret) return false
          return [server.name, server.host, server.username, server.privateKeyPath]
            .some((value) => typeof value === 'string' && value.trim() === secret)
        })
        if (secretInServerFields) {
          setMessage({ kind: 'err', text: t('saveFailed', { msg: t('password.inServerFields') }) })
          return false
        }
        setSaving(true)
        setMessage({ kind: '', text: '' })
        try {
          const data = await api('POST', SERVERS_PATH, { servers: list.map(serverPayload) })
          if (typeof data.workspaceRoot === 'string') cachedWorkspaceRoot = data.workspaceRoot
          if (Array.isArray(data.workspaceIds)) cachedWorkspaceIds = data.workspaceIds
          if (Array.isArray(data.servers)) cachedServers = data.servers
          if (Array.isArray(data.localProjects)) cachedLocalProjects = data.localProjects
          if (Array.isArray(data.gitProjects)) cachedGitProjects = data.gitProjects
          const adopted = (data.servers || []).map(adoptServer)
          setServers(adopted)
          setMessage({ kind: 'ok', text: t('saved') })
          try {
            window.dispatchEvent(new CustomEvent('remote-codex-workspaces-changed'))
          } catch {}
          adopted.forEach((server, index) => {
            if (server.id) void test(index, server)
          })
          return true
        } catch (error) {
          setMessage({ kind: 'err', text: t('saveFailed', { msg: String(error && error.message ? error.message : error) }) })
          return false
        } finally {
          setSaving(false)
        }
      }

      const saveEdit = async () => {
        if (!editing || saving) return
        const ok = await persist(servers)
        if (ok) setEditing(null)
      }

      if (loading) return h('div', { style: S.page }, h('h2', { style: S.h2 }, t('title')), h('p', { style: S.intro }, t('loading')))
      if (loadError) return h('div', { style: S.page }, h('h2', { style: S.h2 }, t('title')), h('p', { style: S.err }, loadError))

      return h('div', { style: S.page },
        h('h2', { style: S.h2 }, t('title')),
        h('p', { style: S.intro }, t('intro')),
        servers.length === 0 && !editing
          ? h('p', { style: S.empty }, t('empty'))
          : servers.map((server, index) => (
              editing && editing.index === index
                ? h(ServerEditor, {
                    key: server.id || ('new-' + index),
                    server,
                    index,
                    t,
                    saving,
                    onUpdate: update,
                    onTest: test,
                    onClearPassword: clearPassword,
                    onSave: saveEdit,
                    onCancel: cancelEdit,
                  })
                : h(ServerSummaryCard, {
                    key: server.id || ('new-' + index),
                    server,
                    index,
                    t,
                    disabled: Boolean(editing) || saving,
                    onEdit: startEdit,
                    onRemove: remove,
                  }))),
        h('div', { style: S.footer },
          h('button', { type: 'button', style: { ...S.secondary, opacity: editing || saving ? 0.55 : 1 }, disabled: Boolean(editing) || saving, onClick: add }, t('add')),
          message.text ? h('span', { style: message.kind === 'err' ? S.err : S.ok }, message.text) : null),
        h('p', { style: S.hint }, t('removeNote')))
    }

    function normalizeWorkspacePath(value) {
      return String(value || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    }

    function basenameAny(value) {
      const trimmed = String(value || '').replace(/[\\/]+$/, '')
      const parts = trimmed.split(/[\\/]/).filter(Boolean)
      return parts[parts.length - 1] || ''
    }

    function openWorkspaceDialog(server) {
      if (!server || !server.id) return
      try {
        window.dispatchEvent(new CustomEvent(WORKSPACE_DIALOG_EVENT, { detail: { server } }))
      } catch {}
    }

    function localProjectForTarget(target) {
      const value = target && typeof target === 'object' ? target : {}
      const workspaceId = value.workspaceId
      const path = value.path
      for (const project of cachedLocalProjects || []) {
        if (!project) continue
        if (workspaceId && project.workspaceId && project.workspaceId === workspaceId) return project
        if (path && project.workspacePath
          && normalizeWorkspacePath(project.workspacePath) === normalizeWorkspacePath(path)) return project
      }
      return undefined
    }

    function gitSyncProjectForTarget(target) {
      const value = target && typeof target === 'object' ? target : {}
      const workspaceId = value.workspaceId
      const path = value.path
      for (const project of cachedGitProjects || []) {
        if (!project) continue
        if (workspaceId && project.workspaceId && project.workspaceId === workspaceId) return project
        if (path && project.workspacePath
          && normalizeWorkspacePath(project.workspacePath) === normalizeWorkspacePath(path)) return project
      }
      const local = localProjectForTarget(target)
      if (local && local.git && local.git.sameRepo) return local
      return undefined
    }

    function codexProjectServerForTarget(target) {
      const value = target && typeof target === 'object' ? target : {}
      if (value.workspaceId && projectWorkspaceOwners.has(value.workspaceId)) {
        return projectWorkspaceOwners.get(value.workspaceId)
      }
      const path = normalizeWorkspacePath(value.path)
      if (!path) return undefined
      const root = normalizeWorkspacePath(cachedWorkspaceRoot)
      for (const server of cachedServers || []) {
        if (!server || typeof server.dirName !== 'string' || !server.dirName) continue
        const base = normalizeWorkspacePath((root ? root + '/' : '') + server.dirName)
        if (base && path.startsWith(base + '/')) return server
      }
      return undefined
    }

    async function syncLocalProjectFiles(project, t) {
      if (!project) return
      const name = project.name || basenameAny(project.localPath) || project.remotePath || ''
      showRemoteCodexToast(t('toast.downloading', { name }), 'info')
      try {
        const data = await api('POST', LOCAL_PROJECT_SYNC_PATH, {
          serverId: project.serverId,
          localPath: project.localPath,
          remotePath: project.remotePath,
          direction: 'download',
        })
        if (!data || data.ok === false) throw new Error((data && data.error) || 'request failed')
        showRemoteCodexToast(t('toast.downloaded', { name }), 'success')
        // A tar transfer may include a `.git` directory, which can change
        // whether the two folders are clones of the same repository.
        try { window.dispatchEvent(new CustomEvent('remote-codex-workspaces-changed')) } catch {}
      } catch (error) {
        const message = firstLine(error && error.message) || 'request failed'
        showRemoteCodexToast(t('toast.downloadFailed', { msg: message }), 'error')
      }
    }

    async function syncLocalProjectGit(project, t) {
      if (!project) return
      const name = project.name || basenameAny(project.localPath) || project.remotePath || ''
      showRemoteCodexToast(t('toast.gitSyncing', { name }), 'info')
      try {
        const data = await api('POST', LOCAL_PROJECT_GIT_SYNC_PATH, {
          serverId: project.serverId,
          localPath: project.localPath,
          remotePath: project.remotePath,
        })
        if (!data || data.ok === false) throw new Error((data && data.error) || 'request failed')
        showRemoteCodexToast(t('toast.gitSynced', { name }), 'success')
      } catch (error) {
        const code = error && error.code
        if (code === 'GIT_CONFLICT_LOCAL' || code === 'GIT_CONFLICT_REMOTE') {
          const key = code === 'GIT_CONFLICT_LOCAL' ? 'toast.gitConflictLocal' : 'toast.gitConflictRemote'
          showRemoteCodexToast(t(key, { paths: error.message }), 'error')
          return
        }
        const message = code === 'GIT_NOT_SAME_REPOSITORY'
          ? t('toast.gitNotSameRepository')
          : (code === 'GIT_BRANCH_MISMATCH'
            ? t('toast.gitBranchMismatch')
            : (firstLine(error && error.message) || 'request failed'))
        showRemoteCodexToast(t('toast.gitSyncFailed', { msg: message }), 'error')
      }
    }

    async function refreshClientSessionList(ctx) {
      try {
        const sessions = ctx && typeof ctx.get === 'function' ? ctx.get('sessions') : undefined
        if (sessions && typeof sessions.refresh === 'function') await sessions.refresh()
      } catch {
        // The Tree also catches up on its next baseline; a list refresh failure
        // must not turn a successful import into an error toast.
      }
    }

    async function refreshCodexSessions(ctx, server, t) {
      if (!server || !server.id) return
      showRemoteCodexToast(t('toast.refreshingSessions'), 'info')
      try {
        const data = await api('POST', SESSIONS_SYNC_PATH, { serverId: server.id })
        const sessions = data && data.sessions
        if (sessions) {
          await refreshClientSessionList(ctx)
          try { window.dispatchEvent(new CustomEvent(SESSIONS_SYNCED_EVENT)) } catch {}
        }
        if (!data || data.ok === false) {
          if (sessions && Number(sessions.failed) > 0) {
            const message = Array.isArray(sessions.errors) && sessions.errors.length > 0
              ? firstLine(sessions.errors[0])
              : 'unknown'
            showRemoteCodexToast(t('toast.sessionRefreshPartial', {
              failed: Number(sessions.failed) || 0,
              msg: message,
            }), 'error')
            return
          }
          throw new Error((data && data.error) || 'request failed')
        }
        if (sessions && Number(sessions.failed) > 0) {
          const message = Array.isArray(sessions.errors) && sessions.errors.length > 0
            ? firstLine(sessions.errors[0])
            : 'unknown'
          showRemoteCodexToast(t('toast.sessionRefreshPartial', {
            failed: Number(sessions.failed) || 0,
            msg: message,
          }), 'error')
          return
        }
        if (sessions && (Number(sessions.imported) > 0 || Number(sessions.updated) > 0)) {
          showRemoteCodexToast(t('toast.sessionsRefreshed', {
            imported: Number(sessions.imported) || 0,
            updated: Number(sessions.updated) || 0,
          }), 'success')
        } else {
          showRemoteCodexToast(t('toast.sessionsUpToDate'), 'success')
        }
      } catch (error) {
        showRemoteCodexToast(t('toast.sessionRefreshFailed', {
          msg: firstLine(error && error.message) || 'request failed',
        }), 'error')
      }
    }

    function showRemoteCodexToast(text, tone) {
      try {
        window.dispatchEvent(new CustomEvent('remote-codex-toast', {
          detail: { text: String(text || ''), tone: tone || 'info' },
        }))
      } catch {}
    }

    function firstLine(value) {
      const lines = String(value || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
      const line = lines.find((entry) => entry !== 'DSH_REMOTE_CODEX_OK' && !/^\[(stderr|stdout)\]$/i.test(entry)) || ''
      return line.slice(0, 200)
    }

    function copyToClipboard(text) {
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          return navigator.clipboard.writeText(String(text))
        }
      } catch {}
      return new Promise((resolve, reject) => {
        try {
          const area = document.createElement('textarea')
          area.value = String(text)
          area.setAttribute('readonly', '')
          area.style.position = 'fixed'
          area.style.top = '-1000px'
          area.style.opacity = '0'
          document.body.appendChild(area)
          area.select()
          const ok = typeof document.execCommand === 'function' && document.execCommand('copy')
          document.body.removeChild(area)
          if (ok) resolve()
          else reject(new Error('copy failed'))
        } catch (error) {
          reject(error)
        }
      })
    }

    function serverInfoText(server) {
      if (!server) return ''
      const port = Number(server.port) || 22
      const host = String(server.host || '')
      const user = String(server.username || '')
      const account = (user ? user + '@' : '') + host + (port !== 22 ? ':' + port : '')
      const lines = [String(server.name || host || 'Codex')]
      if (account) lines.push('SSH: ' + account)
      return lines.join('\n')
    }

    function openServerSettings(ctx) {
      try {
        const nav = (ctx && typeof ctx.get === 'function' && ctx.get('settingsNavigation'))
          || (ctx && ctx.settingsNavigation)
        if (nav && typeof nav.open === 'function') {
          nav.open({ section: 'remote-codex' })
          return true
        }
      } catch {}
      return false
    }

    function codexServerActionCss(ids) {
      if (!ids.length) return ''
      return ids.map((id) => {
        const key = String('workspace:' + id).replace(/\\/g, '\\\\').replace(/"/g, '\\"')
        // Server rows use the Codex glyph as their only trailing action. Hide
        // the native plus button as well as the ellipsis; local projects are
        // still added from the server menu's "Add workspace…" action.
        return '[data-row-key="' + key + '"] > span:last-child button { display: none !important; }'
      }).join('\n')
    }

    function cloudBadgeCss(ids) {
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="1.9" stroke-linejoin="round"><path d="M7 19a5 5 0 0 1-1-9.9 7 7 0 0 1 13.4 1.5A4.3 4.3 0 0 1 18 19Z"/></svg>'
      const mask = 'url("data:image/svg+xml,' + encodeURIComponent(svg) + '") center / 15px 15px no-repeat'
      return ids.map(id => {
        const row = '[data-row-key=' + JSON.stringify('workspace:' + id) + ']'
        return row + ' > span:last-child { order: 3; }' + row +
          '::after { content: ""; order: 2; flex: none; width: 16px; height: 20px; pointer-events: none;' +
          'background: var(--dsw-alias-label-secondary); -webkit-mask: ' + mask + '; mask: ' + mask + '; }'
      }).join('\n')
    }

    function codexLogoCss(ids) {
      if (!ids.length) return ''
      const image = 'url("' + CODEX_LOGO_URL + '")'
      const mask = image + ' center / 16px 16px no-repeat'
      return ids.map((id) => {
        const key = String('workspace:' + id).replace(/\\/g, '\\\\').replace(/"/g, '\\"')
        const row = '[data-row-key="' + key + '"]'
        // Keep DSH's native folder/expand icon on the left. The transparent
        // Codex glyph is a trailing badge; on server rows it is the server
        // menu trigger and the native row actions are hidden.
        return row + ' > span:last-child { order: 3; }\n'
          + row + '::after { content: ""; flex: none; order: 2; width: 16px; height: 20px;'
          + ' background-color: var(--dsw-alias-label-tertiary);'
          + ' -webkit-mask: ' + mask + '; mask: ' + mask + '; }'
      }).join('\n')
    }

    function quotaIconDeclarations(quota, now = Date.now()) {
      const { primary, secondary } = quotaHalves(quota, now)
      if (primary == null && secondary == null) return ''
      const clamp = (value) => Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0))
      const topEnd = 144
      const gap = 3
      const bottomStart = topEnd + gap
      const bottomEnd = 360 - gap
      const primaryEnd = (topEnd * clamp(primary) / 100).toFixed(2)
      const secondaryEnd = (bottomStart + (bottomEnd - bottomStart) * clamp(secondary) / 100).toFixed(2)
      const arcColor = (value) => value != null && value > 0 && value < 15
        ? 'var(--dsw-alias-state-error-primary)'
        : 'var(--dsw-alias-label-caption)'
      const ring = 'conic-gradient(from 288deg, '
        + arcColor(primary) + ' 0deg ' + primaryEnd + 'deg, '
        + 'var(--dsw-alias-border-l2) ' + primaryEnd + 'deg ' + topEnd + 'deg, '
        + 'transparent ' + topEnd + 'deg ' + bottomStart + 'deg, '
        + arcColor(secondary) + ' ' + bottomStart + 'deg ' + secondaryEnd + 'deg, '
        + 'var(--dsw-alias-border-l2) ' + secondaryEnd + 'deg ' + bottomEnd + 'deg, '
        + 'transparent ' + bottomEnd + 'deg 360deg)'
      const anyUsedUp = (primary != null && primary <= 0) || (secondary != null && secondary <= 0)
      const center = 'radial-gradient(circle at 50% 50%, '
        + 'var(--dsw-alias-label-tertiary)'
        + ' 0 10.4px, transparent 10.7px), '
      const centerShape = anyUsedUp
        ? '<path fill="white" d="M7.4 4.6h1.2l-.15 4.1h-.9z"/><circle cx="8" cy="10.4" r="0.8" fill="white"/>'
        : '<path fill="white" d="M8 5.4L10.6 8L8 10.6L5.4 8Z"/>'
      const maskSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">'
        + '<path fill="white" fill-rule="evenodd" d="M8 1a7 7 0 1 0 0 14A7 7 0 1 0 8 1Zm0 1a6 6 0 1 1 0 12A6 6 0 1 1 8 2Z"/>'
        + centerShape
        + '</svg>'
      const mask = 'url("data:image/svg+xml,' + encodeURIComponent(maskSvg) + '")'
      return 'content: ""; order: 1; flex: none; width: 36px; height: 36px;'
        + ' background: ' + center + ring + ';'
        + ' -webkit-mask: ' + mask + ' center / 36px 36px no-repeat;'
        + ' mask: ' + mask + ' center / 36px 36px no-repeat;'
    }

    function accountQuotaCss(server, quota) {
      if (!server || !quota) return ''
      const declarations = quotaIconDeclarations(quota, Date.now())
      if (!declarations) return ''
      return 'button[data-signed-out="false"][aria-haspopup="menu"]:not([data-collapsed="true"])::after { '
        + declarations + ' margin-left: auto; }'
    }

    function accountQuotaButton(target) {
      if (!target || typeof target.closest !== 'function') return null
      const button = target.closest('button[data-signed-out="false"][aria-haspopup="menu"]')
      if (!button || button.getAttribute('data-collapsed') === 'true') return null
      return button
    }

    function accountQuotaArea(event, button) {
      if (!button || typeof button.getBoundingClientRect !== 'function') return false
      const rect = button.getBoundingClientRect()
      if (event.clientY < rect.top || event.clientY > rect.bottom) return false
      try {
        const pseudo = getComputedStyle(button, '::after')
        if (pseudo.content === 'none' || pseudo.content === 'normal') return false
      } catch {}
      let paddingRight = 0
      try {
        paddingRight = parseFloat(getComputedStyle(button).paddingRight) || 0
      } catch {}
      const right = rect.right - paddingRight
      return event.clientX >= right - 36 && event.clientX <= right
    }

    function workspaceViewStorageKey() {
      let key = ''
      let version = -1
      try {
        for (let i = 0; i < window.localStorage.length; i += 1) {
          const candidate = window.localStorage.key(i)
          const match = candidate && candidate.match(/^dsh\.workspace\.view\.v(\d+)$/)
          if (!match) continue
          const value = Number(match[1])
          if (value > version) {
            version = value
            key = candidate
          }
        }
      } catch {}
      return key || 'dsh.workspace.view.v5'
    }

    // The plugin's hierarchy is server -> Codex project -> sessions. DSH only
    // draws that as a tree under its Workspace Tree grouping, so switch the
    // persisted view once when Codex workspaces exist. The marker keeps a
    // later manual grouping choice from being overridden.
    function ensureWorkspaceTreeGrouping() {
      try {
        const storage = window.localStorage
        const key = workspaceViewStorageKey()
        const marker = 'dsh-remote-codex.workspace-tree.v1'
        if (storage.getItem(marker) === key) return
        let value
        const raw = storage.getItem(key)
        if (raw) {
          try { value = JSON.parse(raw) } catch { value = undefined }
        }
        const wrapper = value && typeof value === 'object' && value.state && typeof value.state === 'object'
        const state = wrapper ? value.state : (value && typeof value === 'object' ? value : undefined)
        if (state && state.groupBy === 'workspace-tree') {
          storage.setItem(marker, key)
          return
        }
        const nextState = state
          ? { ...state, groupBy: 'workspace-tree' }
          : {
              groupBy: 'workspace-tree',
              orderBy: 'updated',
              groupExpansion: {},
              sessionOrderByAccount: {},
              archivedFilter: 'default',
            }
        const next = wrapper ? { ...value, state: nextState } : nextState
        storage.setItem(key, JSON.stringify(next))
        storage.setItem(marker, key)
        window.location.reload()
      } catch {
        // Grouping is a convenience; failure must not break the sidebar.
      }
    }

    function sidebarWorkspaceItems(items, servers) {
      const paths = new Map(items.map(item => [item.workspaceId, item.path]))
      const parents = new Map()
      for (const server of servers) {
        const root = paths.get(server.serverWorkspaceId)
        if (!root) continue
        for (const id of server.localWorkspaceIds || []) parents.set(id, root)
      }
      if (!parents.size) return items
      return items.map(item => {
        const root = parents.get(item.workspaceId)
        return root ? { ...item, path: root + '/local-' + encodeURIComponent(item.workspaceId) } : item
      })
    }

    // DSH infers parents from path prefixes. Scope the projected paths to the
    // workspace browser so sessions and file operations keep the native cwd.
    const sidebarListeners = new Set()
    function installWorkspaceTree(slots) {
      const key = 'sidebar.workspaces'
      if (!slots.entriesOfSlot || !slots.subscribe) return () => {}
      let restore
      const attach = () => {
        restore?.()
        const entry = slots.entriesOfSlot(key)[0]
        if (!entry || !Object.getOwnPropertyDescriptor(entry, 'component')?.writable) return
        const Browser = entry.component
        function ServerWorkspaceBrowser(props) {
          const [servers, setServers] = React.useState(cachedServers)
          React.useEffect(() => {
            sidebarListeners.add(setServers)
            setServers(cachedServers)
            return () => sidebarListeners.delete(setServers)
          }, [])
          const tree = props.useStore?.(state => state.groupBy) === 'workspace-tree'
          const useWorkspaces = React.useMemo(() => {
            if (!tree || !props.useWorkspaces) return props.useWorkspaces
            let previous, projected
            return selector => props.useWorkspaces(state => {
              if (state.items !== previous) {
                previous = state.items
                projected = sidebarWorkspaceItems(previous, servers)
              }
              return selector({ ...state, items: projected })
            })
          }, [tree, props.useWorkspaces, servers])
          return h(Browser, { ...props, useWorkspaces })
        }
        entry.component = ServerWorkspaceBrowser
        restore = () => {
          if (entry.component === ServerWorkspaceBrowser) entry.component = Browser
        }
      }
      attach()
      const unsubscribe = slots.subscribe(key, attach)
      return () => { unsubscribe(); restore?.() }
    }

    function CodexLogoStyleLayer(props) {
      const useWorkspaces = props.useWorkspaces
      const workspaces = useWorkspaces ? useWorkspaces((state) => state.items) : []
      const [root, setRoot] = React.useState(cachedWorkspaceRoot)
      const [servers, setServers] = React.useState(cachedServers)
      const [quotas, setQuotas] = React.useState({})
      const [toast, setToast] = React.useState(null)
      const [quotaPopup, setQuotaPopup] = React.useState(null)
      const fetched = React.useRef(false)
      const popupRef = React.useRef(null)

      React.useEffect(() => {
        if (fetched.current) return
        fetched.current = true
        let alive = true
        let revision = 0
        let retryTimer
        const load = () => {
          if (retryTimer) { clearTimeout(retryTimer); retryTimer = undefined }
          const current = ++revision
          mappingRequest({action:'list'}).then(data=>{
            if (alive && current === revision) mappingByWorkspace = new Map(data.mappings.filter(m=>m.workspaceId).map(m=>[m.workspaceId,m]))
          }).catch(()=>{})
          api('GET', SERVERS_PATH).then((data) => {
            if (!alive || current !== revision) return
            const value = typeof data.workspaceRoot === 'string' ? data.workspaceRoot : ''
            if (value) { cachedWorkspaceRoot = value; setRoot(value) }
            if (Array.isArray(data.workspaceIds)) {
              cachedWorkspaceIds = data.workspaceIds
            }
            if (Array.isArray(data.servers)) {
              cachedServers = data.servers
              setServers(data.servers)
              for (const update of sidebarListeners) update(data.servers)
            }
            if (Array.isArray(data.localProjects)) {
              cachedLocalProjects = data.localProjects
            }
            if (Array.isArray(data.gitProjects)) {
              cachedGitProjects = data.gitProjects
            }
            const hasServers = Array.isArray(data.servers) && data.servers.length > 0
            const hasWorkspaces = Array.isArray(data.workspaceIds) && data.workspaceIds.length > 0
            if (hasServers || hasWorkspaces) ensureWorkspaceTreeGrouping()
            if (data.extrasPending === true || data.syncing === true) {
              retryTimer = setTimeout(() => { if (alive) load() }, 1500)
            }
          }).catch(() => {})
        }
        const onChanged = () => { void load() }
        window.addEventListener('remote-codex-workspaces-changed', onChanged)
        void load()
        return () => {
          alive = false
          if (retryTimer) clearTimeout(retryTimer)
          window.removeEventListener('remote-codex-workspaces-changed', onChanged)
        }
      }, [])

      React.useEffect(() => {
        const ids = (servers || []).map(server => server && server.id).filter(Boolean)
        if (!ids.length) return
        let alive = true
        let loading = false
        let timer
        const controller = new AbortController()
        const refresh = async () => {
          if (!alive || loading) return
          loading = true
          if (timer) clearTimeout(timer)
          try {
            const results = await Promise.all(ids.map(async (id) => {
              try {
                const data = await api('GET', SERVER_QUOTA_PATH + '?serverId=' + encodeURIComponent(id),
                  undefined, controller.signal)
                return [id, data && data.ok ? data.quota : null]
              } catch {
                return [id, null]
              }
            }))
            if (!alive) return
            setQuotas((old) => {
              const next = { ...old }
              let changed = false
              for (const [id, quota] of results) {
                if (!quota || !Array.isArray(quota.windows)) continue
                next[id] = quota
                changed = true
              }
              return changed ? next : old
            })
          } finally {
            loading = false
            if (alive) timer = setTimeout(refresh, 10000)
          }
        }
        const onRefresh = () => { void refresh() }
        const onQuota = (event) => {
          const detail = event && event.detail
          if (!detail || !detail.serverId || !detail.quota || !Array.isArray(detail.quota.windows)) return
          setQuotas((old) => {
            if (old[detail.serverId] && old[detail.serverId].time === detail.quota.time) return old
            return { ...old, [detail.serverId]: detail.quota }
          })
        }
        void refresh()
        window.addEventListener('focus', onRefresh)
        window.addEventListener(SESSIONS_SYNCED_EVENT, onRefresh)
        window.addEventListener(QUOTA_UPDATED_EVENT, onQuota)
        return () => {
          alive = false
          if (timer) clearTimeout(timer)
          controller.abort()
          window.removeEventListener('focus', onRefresh)
          window.removeEventListener(SESSIONS_SYNCED_EVENT, onRefresh)
          window.removeEventListener(QUOTA_UPDATED_EVENT, onQuota)
        }
      }, [servers])

      React.useEffect(() => {
        const onQuotaPopup = (event) => {
          const detail = event && event.detail
          if (!detail || !detail.serverId) return
          setQuotaPopup((old) => old && old.serverId === detail.serverId
            ? null
            : {
                serverId: detail.serverId,
                x: Number(detail.x) || 0,
                y: Number(detail.y) || 0,
              })
        }
        window.addEventListener(QUOTA_POPUP_EVENT, onQuotaPopup)
        return () => window.removeEventListener(QUOTA_POPUP_EVENT, onQuotaPopup)
      }, [])

      React.useEffect(() => {
        if (!quotaPopup) return
        const close = (event) => {
          if (event.type === 'keydown') {
            if (event.key === 'Escape') setQuotaPopup(null)
            return
          }
          const target = event.target
          if (target && popupRef.current && popupRef.current.contains(target)) return
          const accountButton = accountQuotaButton(target)
          if (accountButton && accountQuotaArea(event, accountButton)) return
          setQuotaPopup(null)
        }
        document.addEventListener('pointerdown', close, true)
        document.addEventListener('keydown', close)
        return () => {
          document.removeEventListener('pointerdown', close, true)
          document.removeEventListener('keydown', close)
        }
      }, [quotaPopup])

      React.useEffect(() => {
        let timer
        const onToast = (event) => {
          const detail = event && event.detail ? event.detail : {}
          if (!detail.text) return
          if (timer) clearTimeout(timer)
          setToast({ text: String(detail.text), tone: detail.tone || 'info' })
          timer = setTimeout(() => setToast(null), 4200)
        }
        window.addEventListener('remote-codex-toast', onToast)
        return () => {
          if (timer) clearTimeout(timer)
          window.removeEventListener('remote-codex-toast', onToast)
        }
      }, [])

      const rootNorm = normalizeWorkspacePath(root)
      const serverByPath = new Map()
      if (rootNorm) {
        for (const server of servers || []) {
          if (!server || typeof server.dirName !== 'string' || !server.dirName) continue
          serverByPath.set(normalizeWorkspacePath(rootNorm + '/' + server.dirName), server)
        }
      }
      const owners = new Map()
      const projectOwners = new Map()
      for (const server of servers || []) {
        if (server.serverWorkspaceId) owners.set(server.serverWorkspaceId, server)
        for (const id of server.projectWorkspaceIds || []) projectOwners.set(id, server)
      }
      if (serverByPath.size) {
        for (const workspace of workspaces || []) {
          const item = workspace || {}
          const path = normalizeWorkspacePath(item.path)
          if (!path) continue
          const id = item.workspaceId || item.id
          const server = serverByPath.get(path)
          if (server) {
            if (id) owners.set(id, server)
            continue
          }
          if (!id) continue
          for (const [base, candidate] of serverByPath) {
            if (Array.isArray(candidate.projectWorkspaceIds)) continue
            if (!path.startsWith(base + '/')) continue
            projectOwners.set(id, candidate)
            break
          }
        }
      }
      serverWorkspaceOwners = owners
      projectWorkspaceOwners = projectOwners
      const accountServer = (servers || []).find((server) => server && server.id)
      // Only server workspaces show the Codex glyph; it is the server menu
      // trigger. Project workspaces under a server keep DSH's native look.
      const css = [
        codexLogoCss([...owners.keys()]),
        cloudBadgeCss([...projectOwners.keys()]),
        accountQuotaCss(accountServer, accountServer ? quotas[accountServer.id] : null),
        codexServerActionCss([...owners.keys()]),
      ].filter(Boolean).join('\n')
      const toneColor = toast && toast.tone === 'error'
        ? 'var(--dsw-alias-state-error-primary)'
        : (toast && toast.tone === 'success'
          ? 'var(--dsw-alias-state-success-primary)'
          : 'var(--dsw-alias-brand-primary)')
      const popupQuota = quotaPopup ? quotas[quotaPopup.serverId] : null
      const popupHalves = popupQuota ? quotaHalves(popupQuota) : { primary: null, secondary: null }
      const popupHasData = popupHalves.primary != null || popupHalves.secondary != null
      const activeWindows = (popupQuota?.windows || [])
        .filter((window) => !(window.reset && window.reset <= Date.now()))
      const resetFor = (index) => activeWindows.find((window) => window.index === index)?.reset
      const popupWidth = 260
      const viewportWidth = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 1024
      const viewportHeight = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 768
      const popupLeft = Math.max(12, Math.min((quotaPopup?.x || 0) - popupWidth / 2,
        viewportWidth - popupWidth - 12))
      const popupTop = Math.max(12, Math.min((quotaPopup?.y || 0) + 10, viewportHeight - 200))
      const quotaRow = (label, value, reset) => h('div', {
        key: label,
        style: { padding: '3px 0' },
      },
      h('div', {
        style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16 },
      },
      h('span', { style: { color: 'var(--dsw-alias-label-tertiary)' } }, label),
      h('strong', {
        style: { color: 'var(--dsw-alias-label-primary)', fontVariantNumeric: 'tabular-nums' },
      }, value == null ? '—' : value + '%')),
      h('div', {
        style: { marginTop: 2, color: 'var(--dsw-alias-label-tertiary)', fontSize: 11, lineHeight: '18px' },
      }, runtimeT('quota.reset') + ' ' + (reset ? new Date(reset).toLocaleString() : '—')))
      const quotaPopupNode = quotaPopup ? createPortal(h('div', {
        key: 'remote-codex-quota-popup',
        ref: popupRef,
        role: 'dialog',
        'aria-label': runtimeT('quota.title'),
        style: {
          position: 'fixed', left: popupLeft, top: popupTop, zIndex: 1200,
          width: 'min(260px, 100vw - 24px)', boxSizing: 'border-box', padding: 14,
          borderRadius: 'var(--dsw-radius-lg)', background: 'var(--dsw-specific-menu)',
          boxShadow: 'var(--dsw-elevation-prominent)', color: 'var(--dsw-alias-label-secondary)',
          fontSize: 13, lineHeight: '22px',
        },
      },
      h('div', {
        style: { color: 'var(--dsw-alias-label-primary)', fontWeight: 600, marginBottom: 6 },
      }, runtimeT('quota.title')),
      !popupHasData && h('div', {
        style: { color: 'var(--dsw-alias-label-tertiary)' },
      }, runtimeT('quota.unavailable')),
      popupHasData && quotaRow(runtimeT('quota.primary'), popupHalves.primary, resetFor(0)),
      popupHasData && quotaRow(runtimeT('quota.secondary'), popupHalves.secondary, resetFor(1)),
      popupQuota?.time && h('div', {
        style: {
          marginTop: 8, paddingTop: 8, borderTop: '0.5px solid var(--dsw-alias-border-l2)',
          color: 'var(--dsw-alias-label-tertiary)',
        },
      }, runtimeT('quota.updated') + ' ' + new Date(popupQuota.time).toLocaleString())), document.body) : null
      return h(React.Fragment, null,
        css ? h('style', { key: 'codex-workspace-logo-style' }, css) : null,
        toast ? h('div', {
          key: 'remote-codex-toast',
          style: {
            position: 'fixed',
            right: 24,
            bottom: 24,
            zIndex: 9999,
            maxWidth: 420,
            padding: '10px 14px',
            borderRadius: 10,
            border: '1px solid var(--dsw-alias-border-l2)',
            borderLeft: '3px solid ' + toneColor,
            background: 'var(--dsw-alias-bg-layer-1)',
            color: 'var(--dsw-alias-label-primary)',
            boxShadow: '0 8px 24px rgba(0, 0, 0, 0.18)',
            fontSize: 13,
            lineHeight: 1.5,
            whiteSpace: 'pre-wrap',
            pointerEvents: 'none',
          },
        }, toast.text) : null,
        quotaPopupNode,
        props.children)
    }

    function SettingsIcon(props) {
      const size = props && props.size ? props.size : 16
      return h('span', { style: { display: 'inline-flex' }, 'aria-hidden': true },
        h('svg', { width: size, height: size, viewBox: '0 0 36 36', fill: 'none' },
          h('path', { d: 'M8 11.5L14.5 18L8 24.5', stroke: 'currentColor', strokeWidth: 2.6, strokeLinecap: 'round', strokeLinejoin: 'round' }),
          h('path', { d: 'M17.5 24.5H28', stroke: 'currentColor', strokeWidth: 2.6, strokeLinecap: 'round' }),
          h('circle', { cx: 24.5, cy: 11.5, r: 4.5, stroke: 'currentColor', strokeWidth: 2.2 }),
          h('path', { d: 'M23 11.5L24.2 12.7L26.3 10.3', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' })))
    }

    function MenuRefreshIcon(props) {
      const size = props && props.size ? props.size : 16
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: 'M21 12a9 9 0 1 1-2.64-6.36' }),
        h('path', { d: 'M21 3v6h-6' }))
    }

    function MenuTestIcon(props) {
      const size = props && props.size ? props.size : 16
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('rect', { x: 3, y: 4, width: 18, height: 16, rx: 2 }),
        h('path', { d: 'M7 9l3 3-3 3' }),
        h('path', { d: 'M13 15h4' }))
    }

    function MenuSettingsIcon(props) {
      const size = props && props.size ? props.size : 16
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('circle', { cx: 12, cy: 12, r: 3 }),
        h('path', { d: 'M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1' }))
    }

    function MenuCopyIcon(props) {
      const size = props && props.size ? props.size : 16
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('rect', { x: 9, y: 9, width: 11, height: 11, rx: 2 }),
        h('path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' }))
    }

    function MenuAddProjectIcon(props) {
      const size = props && props.size ? props.size : 16
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: 'M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z' }),
        h('path', { d: 'M12 11v5M9.5 13.5h5' }))
    }

    function MenuDownloadIcon(props) {
      const size = props && props.size ? props.size : 16
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: 'M12 4v12' }),
        h('path', { d: 'M7 11l5 5 5-5' }),
        h('path', { d: 'M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4' }))
    }

    function MenuGitSyncIcon(props) {
      const size = props && props.size ? props.size : 16
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('circle', { cx: 6, cy: 5, r: 2 }),
        h('circle', { cx: 6, cy: 19, r: 2 }),
        h('circle', { cx: 18, cy: 8, r: 2 }),
        h('path', { d: 'M6 7v10' }),
        h('path', { d: 'M6 19c0-4 3-6 6-6h1a5 5 0 0 0 5-5' }))
    }

    function WorkspaceDialog(props) {
      const t = props?.t || runtimeT
      const [server, setServer] = React.useState(null)
      const [location, setLocation] = React.useState('local')
      const [perms, setPerms] = React.useState([])
      const [permsOpen, setPermsOpen] = React.useState(false)
      const [mappings, setMappings] = React.useState([])
      const [manual, setManual] = React.useState('')
      const [remotePath, setRemotePath] = React.useState('')
      const [browsing, setBrowsing] = React.useState(false)
      const listing = React.useRef(null)
      const createdFolder = React.useRef('')
      const [browsePath, setBrowsePath] = React.useState('')
      const [current, setCurrent] = React.useState('')
      const [name, setName] = React.useState(null)
      const [remoteRoot, setRemoteRoot] = React.useState('')
      const [roots, setRoots] = React.useState([])
      const [selected, setSelected] = React.useState('')
      const [filter, setFilter] = React.useState('')
      const [folders, setFolders] = React.useState([])
      const [busy, setBusy] = React.useState(false)
      const [picking, setPicking] = React.useState(false)
      const [error, setError] = React.useState('')
      const locked = busy || picking
      const local = location === 'local'
      const PERM_LEVELS = ['read', 'write', 'full']
      const PERM_RANK = { read: 1, write: 2, full: 3 }
      const permLabel = level => t(level ? 'dialog.perms' + level[0].toUpperCase() + level.slice(1) : 'dialog.permsNone')
      const effective = perms.reduce((best, level) => (PERM_RANK[level] || 0) > (PERM_RANK[best] || 0) ? level : best, '')
      const hasAccess = perms.length > 0
      const togglePermission = level => {
        if (locked || !PERM_LEVELS.includes(level)) return
        setError('')
        setPerms(perms.includes(level) ? perms.filter(item => item !== level) : [...perms, level])
      }
      const clearPermissions = () => { setError(''); setPerms([]); setPermsOpen(false) }
      React.useEffect(() => {
        function open(event) {
          if (!event.detail?.server?.id || server) return
          setServer(event.detail.server)
          setLocation('local')
          setPerms([])
          setPermsOpen(false)
          setMappings([])
          setManual('')
          setRemotePath('')
          createdFolder.current = ''
          setBrowsing(false)
          setBrowsePath('')
          setCurrent('')
          setName(null)
          setRemoteRoot('')
          setRoots([])
          setFolders([])
          setError('')
        }
        window.addEventListener(WORKSPACE_DIALOG_EVENT, open)
        return () => window.removeEventListener(WORKSPACE_DIALOG_EVENT, open)
      }, [server])
      React.useEffect(()=>{
        if(!server || !local)return
        let active=true
        mappingRequest({action:'list'}).then(({mappings})=>{
          if(active)setMappings(mappings.filter(item=>item.serverId===server.id))
        }).catch(()=>{})
        return ()=>{active=false}
      },[server,local])
      if (!server) return null
      const close = () => { if (!locked && !browsing) setServer(null) }
      const cancelBrowse = () => {
        if (busy) return
        listing.current?.abort()
        setPicking(false)
        setBrowsing(false)
        setError('')
      }
      const browse = async parent => {
        if (locked || typeof parent !== 'string') return
        const request = new AbortController()
        listing.current = request
        setPicking(true)
        setError('')
        setBrowsing(true)
        setBrowsePath(parent)
        setSelected('')
        setFilter('')
        setName(null)
        setCurrent('')
        setFolders([])
        try {
          const data = await api('POST', WORKSPACE_FOLDERS_PATH, {serverId:server.id,parent}, request.signal)
          if (request.signal.aborted) return
          if (!Array.isArray(data.folders)) throw new Error(data.error || 'Invalid folder response')
          setFolders(data.folders)
          const nextPath=typeof data.path==='string'?data.path:parent
          setCurrent(nextPath)
          setBrowsePath(nextPath)
          setRemoteRoot(typeof data.root==='string'?data.root:(remoteRoot||nextPath))
          setRoots(Array.isArray(data.roots)?data.roots:[data.root || nextPath])
        } catch (e) {
          if (!request.signal.aborted) setError(t('dialog.listFailed')+' '+firstLine(e.message))
        } finally {
          if (!request.signal.aborted) setPicking(false)
        }
      }
      const createFolder = async () => {
        if (locked || !current || current!==browsePath.trim() || !name?.trim()) return
        setBusy(true)
        setError('')
        try {
          const data = await api('POST', WORKSPACE_FOLDERS_PATH+'/create', {
            serverId:server.id, parent:selected || current, name:name.trim(),
          })
          if (typeof data.path !== 'string' || !data.path.trim()) throw new Error('Missing folder path')
          createdFolder.current = data.path
          await browse(data.path)
        } catch { setError(t('dialog.createFailed')) }
        finally { setBusy(false) }
      }
      const submit = async path => {
        if (locked || !path) return
        setBusy(true)
        setError('')
        try {
          const body = {location, path, serverId: server.id}
          const added = local && hasAccess
            ? await mappingRequest({action:'add',path,serverId:server.id,permissions:perms})
            : await api('POST', ADD_WORKSPACE_PATH, body)
          if (!added?.workspaceId) throw new Error(added?.error || 'Workspace unavailable')
          setPermsOpen(false)
          setServer(null)
          window.dispatchEvent(new CustomEvent('remote-codex-workspaces-changed'))
          showRemoteCodexToast(t('dialog.added', {name:added.name}), 'success')
          try {
            const ui = runtimeCtx.get?.('uiWorkspace') || runtimeCtx.uiWorkspace
            ui?.startSession?.(added.workspaceId)
          } catch {}
        } catch (e) { setError(t('dialog.addFailed', {msg:firstLine(e.message)})) }
        finally { setBusy(false) }
      }
      const target = (local ? manual : remotePath).trim()
      const add = () => submit(target)
      const choose = async () => {
        if (locked) return
        setPermsOpen(false)
        if (!local) return browse(createdFolder.current || remotePath.trim() || remoteRoot || '')
        setPicking(true)
        setError('')
        try {
          const ctx = runtimeCtx
          const ui = ctx.get?.('uiWorkspace') || ctx.uiWorkspace
          if (typeof ui?.pickDirectory !== 'function') throw new Error(t('dialog.chooseUnavailable'))
          const result = await ui.pickDirectory()
          if (result?.ok === false) throw new Error(result.error?.message || t('dialog.chooseUnavailable'))
          const picked = result?.ok === true ? result.value : result
          if (typeof picked === 'string' && picked.trim()) setManual(picked.trim())
        } catch {
          setError(t('dialog.chooseUnavailable'))
        }
        finally { setPicking(false) }
      }
      const title = t('dialog.addTitle')
      const items = ['local','remote'].map(value => ({
        value, label:t('dialog.'+value), id:'rc-tab-'+value, panelId:'rc-panel-'+value,
      }))
      const change = value => { if (!locked) { setLocation(value); setError(''); setPermsOpen(false) } }
      const { Modal, SegmentedTabs, Input, Button, Menu } = primitives
      const button = (label,onClick,primary=false,disabled=locked) => h(Button || 'button', {
        type:'button', disabled, onClick,
        ...(Button ? {variant:primary?'primary':'outline'} : {style:primary?S.button:S.secondary}),
      },label)
      const tabStyle = active => ({...S.button, flex:1, display:'inline-flex', alignItems:'center',
        justifyContent:'center', textAlign:'center', height:34, padding:'0 12px',
        background:active?'var(--dsw-alias-bg-layer-3)':'transparent',
        color:active?'var(--dsw-alias-label-primary)':'var(--dsw-alias-label-secondary)',
        boxShadow:active?'inset 0 0 0 0.5px var(--dsw-alias-border-l3)':'none'})
      const tabs = SegmentedTabs ? h(SegmentedTabs,{items,value:location,onChange:change,label:title,className:'rc-workspace-tabs'})
        : h('div',{role:'tablist','aria-label':title,style:{...D.row,gap:4,padding:4,borderRadius:10,
            background:'var(--dsw-alias-bg-module-platform)'}},items.map(item=>h('button',{
          key:item.value,type:'button',role:'tab',id:item.id,'aria-controls':item.panelId,
          'aria-selected':location===item.value,disabled:locked,onClick:()=>change(item.value),
          style:tabStyle(location===item.value),
        },item.label)))
      const input = (label,value,setValue,confirm,className,autoFocus=false) => h(Input || 'input',{
        'aria-label':label, placeholder:label, disabled:locked, value, autoComplete:'off',
        ...(className ? {className} : {}),
        ...(autoFocus ? {'data-modal-autofocus':true} : {}),
        ...(Input ? {} : {style:S.input}),
        onChange:e=>{setValue(e.target.value);setError('')},
        onKeyDown:e=>{
          if(e.key==='Enter'&&!e.nativeEvent?.isComposing){e.preventDefault();void confirm()}
        },
      })
      const permissionControl = local && (() => {
        const value = effective ? permLabel(effective) : t('dialog.permsNone')
        const trigger = h('button',{
          type:'button', className:'rc-workspace-perm-trigger', disabled:locked,
          'aria-label':t('dialog.permissions')+': '+value, 'aria-haspopup':'menu',
          'aria-expanded':permsOpen && !locked ? 'true' : 'false',
          onClick:()=>{ if(!locked) setPermsOpen(!permsOpen) },
        },
          h('span',{className:'rc-workspace-perm-value'},value),
          h('span',{className:'rc-workspace-perm-chevron','aria-hidden':true},'▾'))
        if (Menu) return h(Menu,{
          open:permsOpen && !locked,
          anchor:trigger,
          items:[
            {type:'label',id:'rc-perm-hint',text:t('dialog.permsHint')},
            ...PERM_LEVELS.map(level=>({id:level,label:permLabel(level)})),
          ],
          selectedIds:perms,
          onSelect:id=>{
            if(id==='rc-perm-clear') clearPermissions()
            else togglePermission(id)
          },
          onClose:()=>setPermsOpen(false),
          align:'end',
          portal:true,
          autoFocus:true,
          className:'rc-workspace-perm',
          listClassName:'rc-workspace-perm-list',
          footer:[{id:'rc-perm-clear',label:t('dialog.permsClear')}],
        })
        return h('details',{className:'rc-workspace-perm rc-workspace-perm-fallback'},
          h('summary',{className:'rc-workspace-perm-trigger'},
            h('span',{className:'rc-workspace-perm-value'},value),
            h('span',{className:'rc-workspace-perm-chevron','aria-hidden':true},'▾')),
          h('div',{className:'rc-workspace-perm-pop'},
            h('span',{className:'rc-workspace-perm-hint'},t('dialog.permsHint')),
            ...PERM_LEVELS.map(level=>h('label',{key:level,className:'rc-workspace-perm-option'},
              h('input',{type:'checkbox',checked:perms.includes(level),disabled:locked,onChange:()=>togglePermission(level)}),
              permLabel(level))),
            h('button',{type:'button',className:'rc-workspace-perm-clear',disabled:locked,onClick:clearPermissions},
              t('dialog.permsClear'))))
      })()
      const parent = current.replace(/[\\/][^\\/]+$/, '').replace(/^([a-z]:)$/i,'$1\\') || '/'
      const candidate = browsePath.trim()
      const choice = current && candidate===current ? selected || current : ''
      const canSelect = choice && !roots.includes(choice) && name===null && !locked
      const visible = folders.filter(path=>basenameAny(path).toLowerCase().includes(filter.toLowerCase()))
      const shortcut = (path,label) => h('button',{key:path,type:'button',className:'rc-folder-row',
        title:path,disabled:locked,'aria-pressed':current===path,onClick:()=>browse(path)},label)
      const picker = browsing && h('div',{style:A.stack},
          h('div',{style:D.row},
            button(t('dialog.up'),()=>browse(parent),false,locked||!current||roots.includes(current)),
            input(t('dialog.remotePath'),browsePath,value=>{setBrowsePath(value);setSelected('');setName(null)},()=>browse(candidate),'rc-workspace-path-input'),
            button(t(error&&!current?'dialog.retry':'dialog.openFolder'),()=>browse(selected || candidate),false,locked)),
          h('div',{style:D.row},
            button(t('dialog.newFolder'),()=>setName(name===null?'':null),false,locked||!current||candidate!==current),
            input(t('dialog.filter'),filter,value=>{setFilter(value);setSelected('');setName(null)},()=>{},'rc-workspace-path-input')),
          name!==null && h('div',{style:D.row},
            input(t('dialog.folderName'),name,setName,createFolder),
            button(t('dialog.createFolder'),createFolder,true,locked||!name.trim()||candidate!==current)),
          h('div',{className:'rc-folder-pane'},
            h('nav',null,h('div',{className:'rc-folder-label'},server.name || server.id),
              !roots.includes(remoteRoot) && shortcut(remoteRoot,t('dialog.home')),
              roots.map(path=>shortcut(path,path))),
            h('div',{key:current,className:'rc-folder-list'},
              h('div',{className:'rc-folder-label'},t('dialog.folderColumn')),
              picking && h('p',{role:'status',style:D.hint},t('dialog.loadingFolders')),
              current && !visible.length && h('p',{role:'status',style:D.hint},t('dialog.emptyFolders')),
              visible.map(path=>h('button',{key:path,type:'button',className:'rc-folder-row',
                title:path,disabled:locked,'aria-pressed':selected===path,
                onClick:()=>{setSelected(path);setBrowsePath(current);setName(null)},
                onDoubleClick:()=>browse(path),
                onKeyDown:e=>{if(e.key==='Enter'){e.preventDefault();browse(path)}},
              },basenameAny(path))))),
          h('div',{style:D.row},t('dialog.folderSelection'),
            h('input',{readOnly:true,style:{...S.input,flex:1,minWidth:0},value:choice,'aria-label':t('dialog.folderSelection')})),
          error && h('p',{role:'alert',style:D.error},error))
      const content = h('div',{style:{...A.stack,gap:14}},
        h('style',{'data-remote-codex-workspace-dialog':true},WORKSPACE_DIALOG_CSS),
        h('div',{style:A.stack},tabs,
          h('div',{role:'tabpanel',id:'rc-panel-'+location,'aria-labelledby':'rc-tab-'+location,style:{...A.stack,gap:14}},
            local
              ? h('div',{className:'rc-workspace-path-group'},
                  input(t('dialog.localPath'),manual,setManual,add,'rc-workspace-path-input',true),
                  permissionControl)
              : input(
                  t('dialog.remotePath'),
                  remotePath,
                  value=>{createdFolder.current='';setRemotePath(value)},
                  add,
                  'rc-workspace-path-input rc-workspace-path-field',
                  true,
                ),
            h('div',{className:'rc-workspace-folder'},
              h('button',{type:'button',className:'rc-workspace-choose',disabled:locked,onClick:choose},
                (!local || !picking) && h('span',{'aria-hidden':true},'+'),
                h('span',null,t(local&&picking?'dialog.picking':'dialog.chooseFolder')))),
            local && effective && h('p',{style:D.hint},t('dialog.accessHint.'+effective)),
            local && effective && h('p',{style:D.warning},t('dialog.mapHint')),
            local && mappings.map(item=>{
              const access = PERM_LEVELS.includes(item.access) ? item.access : 'full'
              return h('div',{key:item.id,style:D.row},
                h('div',{style:{...D.hint,flex:1,overflowWrap:'anywhere'}},
                  h('div',null,item.root),
                  permLabel(access)+' · '+t(item.online?'dialog.online':'dialog.offline')),
                button(t('menu.unmap'),async()=>{
                  setBusy(true)
                  try {
                    if(await disconnectMapping(item,t))setMappings(list=>list.filter(m=>m.id!==item.id))
                  } catch(e) { setError(firstLine(e.message)) }
                  finally { setBusy(false) }
                }))
            }),
          )),
        !browsing && error && h('p',{role:'alert',style:D.error},error))
      const selectFolder = () => {
        if (!browsing || !canSelect) return
        createdFolder.current = ''
        setRemotePath(choice)
        setBrowsing(false)
        setError('')
      }
      const footer = h('div',{style:D.footer},button(t('dialog.cancel'),close),
        button(t(busy?'dialog.adding':'dialog.add'),add,true,locked||!target||browsing))
      const pickerFooter = browsing && h('div',{style:D.footer},
        button(t('dialog.cancel'),cancelBrowse,false,busy),
        button(t('dialog.selectFolder'),selectFolder,true,!canSelect))
      const modal = (title,content,footer,close,wide=false) => {
        const className = wide?'rc-workspace-dialog rc-remote-picker':'rc-workspace-dialog'
        if (Modal) return h(Modal,{open:true,title,closeLabel:t('dialog.close'),onClose:close,
          className,contentClassName:'rc-workspace-dialog-content',footer},content)
        return h('div',{style:D.overlay,onMouseDown:e=>{if(e.target===e.currentTarget)close()}},
          h('div',{role:'dialog','aria-modal':true,'aria-label':title,className,style:wide?{...D.panel,width:'min(900px, 100%)'}:D.panel,onKeyDown:e=>{if(e.key==='Escape')close()}},
            h('div',{style:D.header},h('h2',{style:D.title},title),
              h('button',{type:'button','aria-label':t('dialog.close'),style:D.close,onClick:close},'×')),
            content,footer))
      }
      return h(React.Fragment,null,modal(title,content,footer,close),
        browsing && modal(t('dialog.browse'),picker,pickerFooter,cancelBrowse,true))
    }

    function remoteGoalSnapshot(goal, sessionId) {
      if (!goal || typeof goal !== 'object') return null
      const objective = String(goal.objective || '').trim()
      if (!objective) return null
      const status = typeof goal.status === 'string' ? goal.status : ''
      let phase = 'blocked'
      if (status === 'active') phase = 'active'
      else if (status === 'paused') phase = 'paused'
      else if (status === 'complete') phase = 'complete'
      let blockedReason
      if (phase === 'blocked') {
        const message = status === 'usageLimited'
          ? runtimeT('remoteGoal.status.usageLimited')
          : status === 'budgetLimited'
            ? runtimeT('remoteGoal.status.budgetLimited')
            : status === 'blocked'
              ? runtimeT('remoteGoal.status.blocked')
              : runtimeT('remoteGoal.status.unknown')
        blockedReason = { code: 'codex-' + (status || 'unknown'), message }
      }
      const createdAt = Number(goal.createdAt) || 0
      return {
        id: ['remote-codex', goal.threadId || sessionId, createdAt].join(':'),
        revision: 1,
        objective,
        phase,
        maxGoalRounds: 256,
        ...(blockedReason ? { blockedReason } : {}),
      }
    }

    function TaskChanges({ review, path, task, locked, setSaving, refresh, onReceipt }) {
      const t = runtimeT
      const [tab, setTab] = React.useState(review.files?.length ? 'workspace' : 'history')
      const [selected, setSelected] = React.useState([])
      const [message, setMessage] = React.useState('')
      const [preview, setPreview] = React.useState(null)
      const [pending, setPending] = React.useState(null)
      const [error, setError] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const row = { display:'flex', alignItems:'center', gap:6, flexWrap:'wrap', marginTop:6 }
      const pre = text => h('pre', { style:{ fontSize:'inherit', margin:'8px 0', whiteSpace:'pre-wrap', overflowWrap:'anywhere' } }, text)
      const button = (key,onClick,disabled=false) => h('button', {
        type:'button', onClick, disabled:busy || disabled,
        style:{ color:'inherit', background:tab===key ? 'rgba(128,128,128,.22)' : 'transparent',
          fontSize:'inherit', padding:'3px 7px', borderRadius:6, border:'1px solid currentColor',
          cursor:busy || disabled ? 'default' : 'pointer', opacity:busy || disabled ? 0.5 : 1 },
      },t('task.'+key))
      if (review.loading || review.error) return pre(review.error || t('task.loading'))
      if (!review.token) return pre([t('task.readOnly'),review.stat,review.untracked,review.diff].filter(Boolean).join('\n\n'))
      async function perform(operation) {
        setBusy(true)
        setSaving(true)
        setError('')
        try {
          const result = await api('POST',path,{ ...operation,token:review.token,confirmed:operation.op!=='preview' })
          if (operation.op==='preview') setPreview({ path:operation.paths[0], text:result.binary ? t('task.binary') :
            result.text ?? [result.staged && t('task.staged')+'\n'+result.staged,
              result.unstaged && t('task.unstaged')+'\n'+result.unstaged].filter(Boolean).join('\n\n') })
          else {
            onReceipt(result)
            await refresh()
          }
        } catch (err) {
          setError(err.message)
          setPending(null)
        } finally {
          setBusy(false)
          setSaving(false)
        }
      }
      if (pending) return h('div',{ role:'group' },
        h('strong',null,t('task.'+pending.op)),h('p',null,t('task.'+pending.op+'Hint')),
        pre([pending.op==='publish' ? review.repo : null,task.branch,review.head,
          pending.message,...(pending.paths || [])].filter(Boolean).join('\n')),
        h('div',{ style:row },button('back',()=>setPending(null)),
          button('confirm',()=>perform(pending),locked)))
      return h('div',null,
        h('div',{style:row},...['workspace','history','total'].map(key=>
          h('span',{ key },button(key,()=>{ setTab(key); setPreview(null) })))),
        error && h('div',{ role:'alert' },error),
        tab==='workspace' && h('div',null,
          review.files.map(file=>h('div',{ key:file.path,style:row },
            h('input',{ type:'checkbox','aria-label':file.path,checked:selected.includes(file.path),
              disabled:locked || busy || !file.selectable,
              onChange:e=>setSelected(e.target.checked ? [...selected,file.path] : selected.filter(name=>name!==file.path)) }),
            h('code',{style:{whiteSpace:'pre'}},file.status==='??' ? t('task.new') : file.status),
            h('button',{ type:'button',disabled:busy || !file.selectable,
              style:{textAlign:'left',color:'inherit',background:'transparent',border:0,fontSize:'inherit',
                cursor:'pointer',overflowWrap:'anywhere',flex:'1 1 150px'},
              onClick:()=>perform({ op:'preview',paths:[file.path] }) },file.path),
            file.binary && h('span',null,t('task.binary')),
            file.selectable && file.status[0]!=='D' && ['M','D'].includes(file.status[1]) &&
              button('restore',()=>setPending({ op:'restore',paths:[file.path] }),locked || !!error))),
          review.files.length>0 && h('div',{style:row},
            h('input',{value:message,placeholder:t('task.message'),'aria-label':t('task.message'),
              maxLength:2000,onChange:e=>setMessage(e.target.value),style:{flex:'1 1 140px',minWidth:0}}),
            button('commit',()=>setPending({ op:'commit',paths:selected,message }),
              locked || !!error || !selected.length || !message.trim())),
          preview ? h('div',null,h('div',{style:row},button('back',()=>setPreview(null)),preview.path),pre(preview.text))
            : pre(review.working || (!review.files.length ? '—' : ''))),
        tab==='history' && h('div',null,
          pre(review.committedFiles.map(f=>[f.binary ? t('task.binary') : '+'+f.added+' −'+f.deleted,f.path].join('  ')).join('\n')),
          review.repo && review.committedFiles.length>0 && h('div',{style:row},review.repo,
            button('publish',()=>setPending({ op:'publish' }),locked || !!error)),
          pre(review.history || '—')),
        tab==='total' && pre([review.stat,review.untracked && t('task.new')+'\n'+review.untracked,review.diff]
          .filter(Boolean).join('\n\n') || t('task.clean')))
    }

    function TaskChecks({ progress }) {
      const t = runtimeT
      const env = progress?.environment
      const error = progress?.environmentError
      if (!env && !error && !progress?.setup && !progress?.test) return null
      const outcome = result => t('task.' + ({
        passed:'passed',failed:'checkFailed',cancelled:'checkStopped',interrupted:'checkStopped',
        timeout:'timeout',inputsChanged:'inputsChanged',credentialUnavailable:'credentialUnavailable',
      }[result.status] || 'unknown'))
      const row = (label,result) => result && h('div', null,
        t(label),' · ',outcome(result),
        Number.isInteger(result.code) && ' · '+t('task.exitCode')+' '+result.code,
        Number.isFinite(result.elapsed) && ' · '+(result.elapsed/1000).toFixed(1)+' s',
        ' · ',new Date(result.at).toLocaleString())
      return h('div',{style:{ margin:'6px 0',overflowWrap:'anywhere' }},
        error && h('div',{role:'alert'},t(error==='invalidProfile'?'task.invalidProfile':'task.profileMismatch')),
        h('details',null,
          h('summary',{ style:{cursor:'pointer'} },t('task.environment'),env && ' · '+env.version,
            progress.test ? ' · '+t('task.check')+' '+outcome(progress.test) :
              progress.setup && ' · '+t('task.setup')+' '+outcome(progress.setup)),
          env && h('div',null,h('code',null,env.runtime),' · ',t('task.network'),' ',env.network,
            ' · ',t(env.warm?'task.warm':'task.cold'),' ',h('code',{title:env.key},env.key?.slice(0,12))),
          row('task.setup',progress.setup),row('task.check',progress.test)))
    }

    function ReceiptIssue({job}) {
      if (!job?.receiptIssue) return null
      return h('div',{role:'status',style:{...D.warning,overflowWrap:'anywhere'}},
        runtimeT('task.receipt.'+job.receiptIssue),
        job.thread && h('div',null,runtimeT('task.receipt.thread'),' ',h('code',null,job.thread)))
    }

    function ProjectActivity({ path,row,refresh }) {
      const t=runtimeT
      const url=path+'&overview=1&job='+encodeURIComponent(row.id)+'&task='+encodeURIComponent(row.taskId)
      const [before,setBefore]=React.useState(0)
      const [page,setPage]=React.useState(null)
      const [pending,setPending]=React.useState(null)
      const [busy,setBusy]=React.useState(false)
      const [error,setError]=React.useState('')
      const [warning,setWarning]=React.useState('')
      const [revision,setRevision]=React.useState(0)
      const sending=React.useRef(false)
      React.useEffect(()=>{
        if (busy) return
        const controller=new AbortController()
        const {signal}=controller
        let timer
        async function load(){
          try {
            const result=await api('GET',url+'&before='+before,undefined,signal)
            if (signal.aborted || sending.current) return
            if (result.job?.id!==row.id || result.job.taskId!==row.taskId) throw new Error(t('task.unknown'))
            setPage({...result,before})
            setError('')
            setPending(old=>old?.token && (!result.workerOnline || !result.approvals.some(a=>a.token===old.token))?null:old)
            if (['completed','cancelled','failed','interrupted'].includes(result.job.phase)) return
          } catch (err) {
            if (signal.aborted) return
            setError(err.message)
            setPending(null)
          }
          timer=setTimeout(load,5000)
        }
        load()
        return ()=>{controller.abort();clearTimeout(timer)}
      },[url,before,busy,revision])
      const data=page?.before===before?page:null
      const job=data?.job
      const terminal=job && ['completed','failed','cancelled','interrupted'].includes(job.phase)
      const active=job && !job.cancel && !terminal
      const canAct=active && !error && !busy && !before
      const choice=pending?.token && data?.approvals.find(a=>a.token===pending.token)
      async function confirm(){
        if (!pending || !canAct || sending.current || (pending.token && !choice)) return
        sending.current=true
        setBusy(true)
        setWarning('')
        try {
          await api('POST',url,{...pending,confirmed:true})
        } catch {
          setWarning(t('task.actionUnknown'))
        } finally {
          sending.current=false
          setPage(null)
          setPending(null)
          setBusy(false)
          setRevision(n=>n+1)
          refresh()
        }
      }
      const button=(label,onClick)=>h('button',{key:label,type:'button',style:S.secondary,disabled:busy,onClick},t('task.'+label))
      const group={display:'flex',alignItems:'center',gap:8,flexWrap:'wrap',margin:'8px 0'}
      const description=a=>h('div',{style:{overflowWrap:'anywhere'}},
        h('strong',null,a.method),h('div',null,a.cwd),a.reason && h('p',null,a.reason),
        a.command && h('pre',{style:{whiteSpace:'pre-wrap',maxHeight:180,overflow:'auto'}},a.command),
        h('small',null,t('task.approvalExpires')+' '+new Date(a.expiresAt).toLocaleString()))
      return h('section',{'aria-label':t('task.activity'),'aria-busy':busy},
        warning && h('p',{role:'alert',style:D.warning},warning),
        error && h('p',{role:'alert',style:D.error},error),
        !data && !error && h('p',{style:D.hint},t('task.fetching')),
        data && h('div',null,
          h('div',{style:group},h('strong',null,t('task.activity')),
            h('code',null,job.id.slice(0,8)),
              h('span',null,t('task.'+(error?'unknown':!terminal && job.cancel?'stopping':job.phase))),
            button('refresh',()=>setRevision(n=>n+1)),
            canAct && !pending && button('cancelTurn',()=>setPending({op:'cancel'}))),
          !data.workerOnline && active && h('p',{style:D.warning},t('task.offline')),
          h(ReceiptIssue,{job}),
          canAct && !pending && data.workerOnline && data.approvals.map(a=>h('div',{key:a.token},
            description(a),h('div',{style:group},a.choices.map(decision=>
              button(decision,()=>setPending({op:'answer',token:a.token,decision})))))),
          canAct && pending && (!pending.token || (choice && data.workerOnline)) &&
            h('div',{style:{padding:12,border:'1px solid currentColor',borderRadius:8,overflowWrap:'anywhere'}},
              h('strong',null,t('task.'+(pending.decision || 'cancelTurn'))),
              h('div',null,job.branch || job.cwd),h('code',null,job.id),
              choice && description(choice),
              h('div',{style:group},button('back',()=>setPending(null)),button('confirm',confirm))),
          h('div',{style:{maxHeight:'25vh',overflow:'auto'}},data.events.map(({seq,at,kind,data:e})=>{
            const key=kind==='item/started'||kind==='item/completed'?e.type:kind
            const label=Object.hasOwn(zh,'task.'+key)?t('task.'+key):key
            return h('div',{key:seq,style:{...group,margin:'4px 0',overflowWrap:'anywhere'}},
              h('time',{style:D.hint},new Date(at).toLocaleString()),label,e.actor,
              e.decision && (['accept','decline','cancel'].includes(e.decision)?t('task.'+e.decision):e.decision),
              e.stage,e.status || (kind==='item/started'?'inProgress':kind==='item/completed'?'completed':''),
              kind==='delivery' && /^https:\/\/github\.com\//i.test(e.url) &&
                h('a',{href:e.url,target:'_blank',rel:'noopener noreferrer'},t('task.openPR')+' · '+e.sha.slice(0,12)))
          })),
          h('div',{style:group},
            before>0 && button('latest',()=>setBefore(0)),
            data.more && !pending && button('olderEvents',()=>setBefore(data.events[data.events.length-1].seq)))))
    }

    function ProjectTasks({ path,current,close }) {
      const t = runtimeT
      const dialog = React.useRef(null)
      const [pages,setPages] = React.useState([0])
      const [expanded,setExpanded] = React.useState(null)
      const [data,setData] = React.useState(null)
      const [error,setError] = React.useState('')
      const [revision,setRevision] = React.useState(0)
      const before = pages[pages.length-1]
      React.useEffect(()=>{
        const node = dialog.current
        if (!node) return
        node.showModal()
        return ()=>node.close()
      },[])
      React.useEffect(()=>{
        const controller = new AbortController()
        const { signal } = controller
        let timer
        async function load() {
          try {
            const page = await api('GET',path+'&overview=1&before='+before,undefined,signal)
            if (signal.aborted) return
            if (!Array.isArray(page.rows)) throw new Error(t('task.unknown'))
            setData({ ...page,before })
            setError('')
          } catch (err) {
            if (!signal.aborted) setError(err.message)
          }
          if (!signal.aborted) timer = setTimeout(load,10000)
        }
        load()
        return ()=>{ controller.abort(); clearTimeout(timer) }
      },[path,before,revision])
      const page = data?.before === before ? data : null
      const action = (label,onClick)=>h('button',{type:'button',style:S.secondary,onClick},t('task.'+label))
      const content=h(React.Fragment,null,
        h('div',{ style:D.header },h('h2',{ style:D.title },t('task.overview')),
          action('refresh',()=>setRevision(x=>x+1)),
          close && h('button',{type:'button',style:D.close,onClick:close,'aria-label':t('task.close')},'×')),
        error && h('p',{style:D.error,role:'alert'},error),
        !page && !error && h('p',{style:D.hint},t('task.fetching')),
        page && !page.workerOnline && h('p',{style:D.warning},t('task.offline')),
        page && !page.rows.length && h('p',{style:D.hint},t('task.noJobs')),
        page && h('div',{style:{overflow:'auto',maxHeight:'65vh'}},page.rows.map(job=>{
          const active = !['completed','failed','cancelled','interrupted'].includes(job.phase)
          const status = error && active ? 'unknown' : active && job.cancel ? 'stopping' : job.phase
          return h('details',{key:job.id,open:expanded===job.id,style:{padding:'10px 4px',borderTop:'1px solid var(--dsw-alias-border-l2)'}},
            h('summary',{style:{cursor:'pointer',lineHeight:1.7},onClick:e=>{
              e.preventDefault()
              setExpanded(expanded===job.id?null:job.id)
            }},
              h('strong',null,t('task.'+status)),' · ',
              h('code',{title:job.branch || job.id},job.branch ? job.branch.slice(0,17) : job.id.slice(0,8)),
              job.id===current && ' · '+t('task.current'),
              job.pending>0 && ' · '+t('task.approvalCount',{n:job.pending}),
              job.progress.test && ' · '+t('task.check')+' '+t(job.progress.test.status==='passed'?'task.passed':'task.checkFailed'),
              h('time',{style:{ ...D.hint,display:'block' }},new Date(job.created).toLocaleString())),
            h('div',{style:{...D.hint,overflowWrap:'anywhere'}},job.cwd,
              h('br'),job.branch,job.base && ' · '+job.base.slice(0,12),h('br'),job.taskId || job.id,
              job.turn && h('div',null,job.turn),
              job.progress.delivery && /^https:\/\/github\.com\//i.test(job.progress.delivery.url) &&
                h('div',null,h('a',{href:job.progress.delivery.url,target:'_blank',rel:'noopener noreferrer'},
                  t('task.openPR')+' · '+job.progress.delivery.sha.slice(0,12))),
              job.progress.usage && h('div',null,t('task.tokens',job.progress.usage))),
            h(TaskChecks,{progress:job.progress}),
            expanded===job.id && h(ProjectActivity,{key:path+job.id,path,row:job,refresh:()=>setRevision(x=>x+1)}))
        })),
        h('div',{style:D.footer},
          pages.length>1 && action('newer',()=>setPages(pages.slice(0,-1))),
          page?.next && action('older',()=>setPages([...pages,page.next]))))
      if (!close) return h('section',{style:{...S.card,fontSize:13}},content)
      return createPortal(h('dialog',{
        ref:dialog,style:{ ...D.panel,width:'min(720px,94vw)',fontSize:13,margin:'auto' },
        'aria-label':t('task.overview'),onCancel:close,onKeyDown:e=>e.stopPropagation(),
      },content),document.body)
    }

    function TaskDock({ sessionId, revision }) {
      const [receiptRevision,setReceiptRevision] = React.useState(0)
      const path = '/dsh-remote-codex/task?sessionId=' + encodeURIComponent(sessionId)
      const [state, setState] = React.useState(null)
      const [saving, setSaving] = React.useState(false)
      const [error, setError] = React.useState('')
      const [review, setReview] = React.useState(null)
      const [receipt, setReceipt] = React.useState(null)
      const [overview, setOverview] = React.useState(false)
      const [unknown, setUnknown] = React.useState(false)
      const task = state?.task
      React.useEffect(() => {
        if (saving) return
        const controller = new AbortController()
        const { signal } = controller
        let timer
        async function refresh() {
          try {
            const data = await api('GET', path, undefined, signal)
            if (signal.aborted) return
            if (!data.task?.ready) setReview(null)
            setState(data)
            setUnknown(false)
            if (!data.task) return
            const remote = data.task.remote
            if (remote?.more) timer = setTimeout(refresh, 100)
            else if (remote?.sync === 'deferred') timer = setTimeout(refresh, 2500)
            else if (remote?.sync === 'unavailable') timer = setTimeout(refresh, 15000)
            else if (!['completed','failed','cancelled','interrupted'].includes(remote?.job.phase)) {
              timer = setTimeout(refresh, data.task.active ? 1800 : 8000)
            } else if (remote.deliveryPending) timer = setTimeout(refresh,30000)
          } catch (err) {
            if (signal.aborted) return
            // A host that has not loaded the task route yet is a version skew,
            // not a session error; keep the dock empty until it is available.
            if (err.status === 404 || err.status === 405) {
              setState(null)
              setUnknown(false)
              timer = setTimeout(refresh, 8000)
              return
            }
            setUnknown(err.message || runtimeT('task.unknown'))
            timer = setTimeout(refresh, 8000)
          }
        }
        refresh()
        return () => { controller.abort(); clearTimeout(timer) }
      }, [path, revision, saving, receiptRevision])

      async function toggleManaged(event) {
        const enabled = event.target.checked
        setSaving(true)
        setError('')
        try { setState(await api('POST', path, { enabled, managed: enabled })) }
        catch (err) { setError(err.message) }
        finally { setSaving(false) }
      }
      async function inspect() {
        setReview({ loading: true })
        try { setReview(await api('GET', path + '&changes=1')) }
        catch (err) { setReview({ error: err.message }) }
      }
      if (!state?.canManage && (!state?.available || !task)) return error || unknown ? h('span', { role: 'alert' }, error || unknown) : null
      const t = runtimeT
      const remote = task?.remote
      const job = remote?.job
      const progress = task?.progress
      const activity = progress?.items || []
      const active = job && !['completed','cancelled','interrupted','failed'].includes(job.phase)
      async function control(op, token, decision) {
        setSaving(true)
        setError('')
        try {
          const result = await api('POST', path, { op, id:job.id, token, decision })
          setState({ ...state, task:{ ...task, remote:result } })
        } catch (err) { setError(err.message) }
        finally { setSaving(false) }
      }
      const status = unknown ? t('task.unknown')
        : task?.position ? t('task.queue', { n: task.position })
        : task?.active ? t('task.' + task.phase)
        : active && !remote.workerOnline ? t('task.offline')
        : job?.phase === 'unknown' ? t('task.unconfirmed')
        : active && job.cancel ? t('task.stopping')
        : job?.position ? t('task.queue', { n:job.position })
        : job ? t('task.' + job.phase)
        : task?.completed || task?.outcome === 'completed' ? t('task.done')
        : task?.outcome === 'unknown' ? t('task.unconfirmed')
        : task?.outcome === 'interrupted' ? t('task.interrupted')
        : task?.outcome === 'failed' ? t('task.failed')
        : task?.ready ? t('task.idle') : task?.base ? t('task.retry') : t('task.wait')
      const button = (label, onClick) => h('button', {
        type: 'button', onClick, disabled: saving || (review?.loading && ['hide','refresh'].includes(label)),
        style: { color: 'inherit', background: 'transparent', border: '1px solid currentColor',
          borderRadius: 6, padding: '2px 8px', cursor: 'pointer', fontSize: 'inherit' },
      }, t('task.' + label))
      return h('section', { style: { fontSize: 12, minWidth: 0, width: '100%', padding: '4px 0' } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
          task?.base && h('code', { title: task.branch }, task.branch.slice(0, 17) + '…'),
          state.available && !task?.base && (task ? task.managed : state.canManage) &&
            h('label', { title: t('task.hint') },
              h('input', { type: 'checkbox', checked: Boolean(task), disabled: saving || task?.active,
                onChange: toggleManaged }), ' ', t('task.managed')),
          task && h('span', { role: 'status', title: unknown || undefined }, status),
          !unknown && remote && (remote.more || remote.sync === 'deferred' || remote.sync === 'unavailable' ||
            (remote.sync === 'synced' && job.phase === 'completed')) &&
            h('span', null, t(remote.sync === 'unavailable' ? 'task.syncRetry' :
              remote.sync === 'synced' ? 'task.synced' : 'task.syncing')),
          active && !job.cancel && !unknown && button('cancel', () => control('cancel')),
          task?.ready && button(review ? 'hide' : 'review', review ? () => setReview(null) : inspect),
          state.canManage && button('overview',()=>setOverview(true)),
          job?.receiptIssue && !review && button('refresh',()=>setReceiptRevision(n=>n+1)),
          review && button('refresh', inspect)),
        h(ReceiptIssue,{job}),
        overview && state.canManage && h(ProjectTasks,{key:path,path,current:job?.id,close:()=>setOverview(false)}),
        receipt && h('div',{role:'status'},t('task.receipt'),' · ',receipt.sha || receipt.restored),
        remote?.deliveryPending && h('div',{role:'status'},t('task.deliveryPending')),
        (receipt?.url || task?.delivery?.url) && h('a',{ href:receipt?.url || task.delivery.url,
          target:'_blank',rel:'noopener noreferrer' },t('task.openPR')),
        task && !task.base && h('div', { style: { opacity: 0.8 } }, t('task.hint')),
        error && h('div', { role: 'alert' }, error),
        !review && h(TaskChecks,{ progress }),
        job && activity.length > 0 && h('details', { key:job.id, style:{ marginTop:4 } },
          h('summary', { style:{ cursor:'pointer' } }, t('task.recent'), ' · ', activity.length,
            progress.usage && ' · ' + t('task.tokens',progress.usage)),
          h('div', { style:{ maxHeight:'20vh',overflowY:'auto' } }, activity.map(item =>
            h('div', { key:item.id,style:{ display:'flex',gap:10,padding:'3px 0' } },
              h('time',null,new Date(item.at).toLocaleTimeString()),
              h('span',null,['commandExecution','fileChange','reasoning','agentMessage'].includes(item.type)
                ? t('task.' + item.type) : item.type),
              h('span',null,item.status))))),
        !unknown && active && remote.workerOnline && !job.cancel && remote.approvals.map(a =>
          h('div', { key:a.token, style:{ padding:8, overflowWrap:'anywhere' } },
            h('strong',null,a.method), h('div',null,a.cwd), h('div',null,a.reason),
            a.expiresAt && h('small',null,t('task.approvalExpires')+' '+new Date(a.expiresAt).toLocaleString()),
            h('pre',{ style:{ whiteSpace:'pre-wrap' } },a.command),
            ...a.choices.map(choice => h('span',{ key:choice },
              button(choice, () => control('answer',a.token,choice)))))),
        review && task?.ready && h('div', { style: { maxHeight: '32vh', overflow: 'auto', padding: 8,
          background: 'rgba(128,128,128,.08)', borderRadius: 8, marginTop: 6 } },
          h('code', { style: { overflowWrap: 'anywhere' } }, task.branch + ' · ' + task.base.slice(0, 10),
            h('br'), task.cwd),
          h(TaskChecks,{ progress }),
          h(TaskChanges,{ key:review.token || 'loading',review,path,task,
            locked:!!(active || task.active || unknown || task.outcome==='unknown'),
            setSaving,refresh:inspect,onReceipt:setReceipt })))
    }

    function RemoteStats({ sessionId, useChat }) {
      const revision = useChat(s => s.order.length)
      const [snapshot, setSnapshot] = React.useState(null)
      React.useEffect(() => {
        if (!sessionId) return
        let timer
        let first = true
        let loading = false
        const controller = new AbortController()
        const { signal } = controller
        async function refresh() {
          if (loading || document.hidden || signal.aborted) return
          clearTimeout(timer)
          loading = true
          let delay = 10000
          try {
            const data = await api('GET', '/dsh-remote-codex/session-stats?sessionId=' +
              encodeURIComponent(sessionId), undefined, signal)
            if (signal.aborted) return
            setSnapshot({ sessionId, ...data })
            if (!data.remote) return
            if (data.serverId && data.stats?.quota) {
              try {
                window.dispatchEvent(new CustomEvent(QUOTA_UPDATED_EVENT, {
                  detail: { serverId: data.serverId, quota: data.stats.quota },
                }))
              } catch {}
            }
            // Recheck after submission even if SSH still saw the previous idle turn.
            delay = first || data.stats?.active ? 3000 : 15000
            first = false
          } catch {
            if (!signal.aborted) setSnapshot(old => old && { ...old, failed: true })
          } finally {
            loading = false
          }
          if (!signal.aborted) timer = setTimeout(refresh, delay)
        }
        refresh()
        window.addEventListener('focus', refresh)
        document.addEventListener('visibilitychange', refresh)
        window.addEventListener(SESSIONS_SYNCED_EVENT, refresh)
        return () => {
          clearTimeout(timer)
          controller.abort()
          window.removeEventListener('focus', refresh)
          document.removeEventListener('visibilitychange', refresh)
          window.removeEventListener(SESSIONS_SYNCED_EVENT, refresh)
        }
      }, [sessionId, revision])
      const current = snapshot?.remote && snapshot.sessionId === sessionId ? snapshot : null
      const stats = current?.stats
      React.useEffect(() => {
        if (!stats || stats.tokens == null) return
        const sessions = runtimeCtx.get('sessions')
        const store = sessions?.manager?.projectionStore?.(sessionId)
        return showRemoteProjections(store, stats)
      }, [sessionId, stats])
      return sessionId ? h(TaskDock, { key: sessionId, sessionId, revision }) : null
    }

    // DSH's native pills read session projections. Preserve the host watermark so
    // a newer frame can still land, and restore the latest host row on unmount.
    const remoteProjections = new WeakMap()
    function showRemoteProjections(store, s) {
      if (!store?.rows?.get || !store.changed || !store.subscribeAny) return
      const values = {}
      if (s.steps) values.sessionStats = {
        turns: s.turns, steps: s.steps, llmMs: 0, toolMs: 0, ttftSteps: 0, ttftMs: 0,
        decodeMs: s.output > 0 ? s.elapsed || 0 : 0, decodeTokens: s.output || 0,
      }
      if (Number.isFinite(s.input) && Number.isFinite(s.output)) {
        const cached = Math.min(s.input, Math.max(0, s.cached || 0))
        values.tokenUsage = {
          uncachedInputTokens: s.input - cached, cacheReadTokens: cached,
          cacheWriteTokens: 0, outputTokens: s.output,
        }
      }
      if (s.context) {
        values.contextPressure = { pressureTokens: s.context.last, contextWindow: s.context.limit }
        // The local prompt breakdown does not describe the remote context.
        values.contextBreakdown = undefined
      }
      // Multiple views of one session must share a single overlay.
      const previous = remoteProjections.get(store)
      if (previous) {
        previous.users++
        previous.values = values
        previous.sync()
        return previous.release
      }
      const entry = { users: 1, values, sync, release }
      remoteProjections.set(store, entry)
      const saved = new Map()
      function sync() {
        for (const key of new Set([...saved.keys(), ...Object.keys(entry.values)])) {
          const value = entry.values[key]
          const host = store.rows.get(key)
          const prior = saved.get(key)
          const ours = prior && host === prior.overlay
          if (!Object.hasOwn(entry.values, key)) {
            if (ours) restore(key, prior.host)
            saved.delete(key)
            continue
          }
          if (ours && host.value === value) continue
          const overlay = { kind: 'cached', ...host, value }
          saved.set(key, { host: ours ? prior.host : host, overlay })
          store.rows.set(key, overlay)
          store.changed(key)
        }
      }
      sync()
      const unsubscribe = store.subscribeAny(sync)
      return release
      function restore(key, host) {
        if (host) store.rows.set(key, host)
        else store.rows.delete(key)
        store.changed(key)
      }
      function release() {
        if (--entry.users) return
        remoteProjections.delete(store)
        unsubscribe()
        for (const [key, { host, overlay }] of saved) {
          if (store.rows.get(key) === overlay) restore(key, host)
        }
      }
    }

    function quotaHalves(quota, now = Date.now()) {
      const windows = (quota?.windows || [])
        .filter((window) => !(window.reset && window.reset <= now))
      const remaining = (index) => {
        const window = windows.find((entry) => entry.index === index)
        return window && Number.isFinite(window.remaining) ? window.remaining : null
      }
      return { primary: remaining(0), secondary: remaining(1) }
    }

    function RemoteQuestions({ approval, busy, decide }) {
      const [answers, setAnswers] = React.useState(() => Object.create(null))
      const [typing, setTyping] = React.useState({})
      const { id, questions } = approval
      const ready = questions.every(q => Object.hasOwn(answers, q.id) && answers[q.id].trim())
      return h('div', { style: { ...A.card, maxHeight: '42vh', overflowY: 'auto' } },
        ...questions.map(q => {
          const options = q.options || []
          const value = Object.hasOwn(answers, q.id) ? answers[q.id] : ''
          const select = (answer, custom = false) => {
            setTyping(old => ({ ...old, [q.id]: custom }))
            setAnswers(old => ({ ...old, [q.id]: answer }))
          }
          return h('fieldset', {
            key: q.id, disabled: busy, style: { border: 0, padding: '4px 0 10px', minWidth: 0 },
          },
          h('legend', { style: { whiteSpace: 'pre-wrap', fontWeight: 600 } },
            q.header && h('div', { style: A.meta }, q.header), q.question),
          ...options.map((option, index) => h('label', {
            key: index, style: { display: 'flex', gap: 6, padding: '4px 0', cursor: 'pointer' },
          }, h('input', {
            type: 'radio', name: id + '/' + q.id, checked: !typing[q.id] && value === option.label,
            onChange: () => select(option.label),
          }), h('span', null, option.label,
            option.description && h('div', { style: A.secondaryText }, option.description)))),
          (!options.length || q.isOther) && h('input', {
            type: q.isSecret ? 'password' : 'text', autoComplete: 'off', style: S.input,
            placeholder: runtimeT('input.text'), 'aria-label': q.question,
            value: typing[q.id] ? value : '',
            onChange: event => select(event.target.value, true),
          }))
        }),
        h('button', {
          type: 'button', disabled: busy || !ready, style: { ...A.button, opacity: busy || !ready ? 0.55 : 1 },
          onClick: () => decide(id, 'answer', answers),
        }, runtimeT('input.submit')))
    }

    function RemoteCodexGoalDock(props) {
      const sessionId = props && (props.sessionId || (props.session && props.session.id)) || ''
      const goalT = props && typeof props.t === 'function' ? props.t : runtimeT
      const [mapping, setMapping] = React.useState(null)
      const [goal, setGoal] = React.useState(null)
      const [approvals, setApprovals] = React.useState([])
      const [approvalBridge, setApprovalBridge] = React.useState(null)
      const [approvalBusy, setApprovalBusy] = React.useState('')
      const [approvalError, setApprovalError] = React.useState('')
      const refreshTimer = React.useRef(null)
      const approvalBusyRef = React.useRef(false)
      const activeGoal = Boolean(goal && goal.status === 'active')

      React.useEffect(() => {
        if (!sessionId) {
          setGoal(null)
          return undefined
        }
        let alive = true
        setGoal(null)
        let discovery
        const load = () => {
          clearTimeout(discovery)
          api('GET', SESSION_GOAL_PATH + '?sessionId=' + encodeURIComponent(sessionId))
            .then((data) => {
              if (!alive) return
              if (data?.remote && !data.threadId) discovery = setTimeout(load, 1500)
              setMapping(data?.threadId ? { sessionId, threadId: data.threadId } : null)
              setGoal(data?.goal || null)
            })
            .catch(() => { if (alive) discovery = setTimeout(load, 5000) })
        }
        load()
        window.addEventListener(SESSIONS_SYNCED_EVENT, load)
        return () => {
          alive = false
          clearTimeout(discovery)
          window.removeEventListener(SESSIONS_SYNCED_EVENT, load)
        }
      }, [sessionId])

      React.useEffect(() => () => {
        if (refreshTimer.current) {
          clearTimeout(refreshTimer.current)
          refreshTimer.current = null
        }
      }, [sessionId])

      React.useEffect(() => {
        if (!sessionId || mapping?.sessionId !== sessionId) {
          setApprovals([])
          setApprovalBridge(null)
          setApprovalError('')
          return undefined
        }
        let alive = true
        let loading = false
        let lastApproval
        const load = () => {
          if (loading) return
          loading = true
          api('GET', SESSION_APPROVALS_PATH + '?sessionId=' + encodeURIComponent(sessionId))
            .then((data) => {
              if (!alive) return
              const approval = data?.approvals?.[0]?.id
              if (approval && approval !== lastApproval) showRemoteCodexToast(runtimeT('approval.waitingForDecision'), 'info')
              lastApproval = approval
              setApprovals(data && Array.isArray(data.approvals) ? data.approvals : [])
              setApprovalBridge(data && data.bridge ? data.bridge : null)
            })
            .catch(() => {})
            .finally(() => { loading = false })
        }
        load()
        const timer = setInterval(load, 1500)
        return () => {
          alive = false
          clearInterval(timer)
        }
      }, [sessionId, mapping?.sessionId, mapping?.threadId, activeGoal])

      const runAction = React.useCallback(async (action, payload) => {
        if (refreshTimer.current) {
          clearTimeout(refreshTimer.current)
          refreshTimer.current = null
        }
        try {
          const data = await api('POST', SESSION_GOAL_PATH, {
            sessionId,
            action,
            ...(payload || {}),
          })
          if (data && data.ok === false) {
            return {
              ok: false,
              error: {
                code: data.code || 'remote-goal',
                message: data.error || runtimeT('remoteGoal.error.failed'),
              },
            }
          }
          if (data && Object.prototype.hasOwnProperty.call(data, 'goal')) {
            setGoal(data.goal || null)
          } else {
            const reloaded = await api('GET', SESSION_GOAL_PATH + '?sessionId=' + encodeURIComponent(sessionId))
            setGoal(reloaded && reloaded.goal ? reloaded.goal : null)
          }
          if (action === 'resume') {
            refreshTimer.current = setTimeout(() => {
              refreshTimer.current = null
              api('POST', SESSION_GOAL_PATH, { sessionId, action: 'refresh' })
                .then((latest) => {
                  if (latest && Object.prototype.hasOwnProperty.call(latest, 'goal')) {
                    setGoal(latest.goal || null)
                  }
                })
                .catch(() => {})
            }, 3000)
          }
          return { ok: true }
        } catch (error) {
          const code = error && typeof error.code === 'string' ? error.code : ''
          let message = error && error.message ? String(error.message) : runtimeT('remoteGoal.error.failed')
          if (code === 'CODEX_THREAD_BUSY') message = runtimeT('remoteGoal.error.threadBusy')
          else if (code === 'REMOTE_GOAL_NOT_FOUND') message = runtimeT('remoteGoal.error.noMapping')
          return { ok: false, error: { code: code || 'remote-goal', message } }
        }
      }, [sessionId])

      const decideApproval = React.useCallback((approvalId, decision, answers) => {
        if (!sessionId || !approvalId || approvalBusyRef.current) return
        approvalBusyRef.current = true
        setApprovalBusy(approvalId)
        setApprovalError('')
        api('POST', SESSION_APPROVALS_PATH, { sessionId, approvalId, decision, answers })
          .then((data) => {
            if (data && data.ok === false) {
              const error = new Error(data.error || '')
              if (data.code) error.code = data.code
              throw error
            }
            setApprovals((current) => current.filter((item) => item.id !== approvalId))
          })
          .catch((error) => {
            const code = error && typeof error.code === 'string' ? error.code : ''
            let message
            if (code === 'APPROVAL_NOT_FOUND') message = runtimeT('approval.error.notFound')
            else if (code === 'APPROVAL_INVALID_DECISION') message = runtimeT('approval.error.invalid')
            else message = runtimeT('approval.error.failed', { msg: String(error?.message || '') })
            setApprovalError(message)
          })
          .finally(() => {
            approvalBusyRef.current = false
            setApprovalBusy('')
          })
      }, [sessionId])

      if (!sessionId || mapping?.sessionId !== sessionId) return null
      const snapshot = goal && GoalBar && remoteGoalSnapshot(goal, sessionId)
      const decisionLabel = (decision) => {
        const key = 'approval.decision.' + decision
        const label = runtimeT(key)
        return label === key ? decision : label
      }
      const decisionStyle = (decision) => {
        if (decision === 'cancel') return A.danger
        if (decision === 'decline') return A.secondary
        return A.button
      }
      const renderApproval = (approval) => {
        const kind = approval && approval.kind
        if (kind === 'userInput') return h(RemoteQuestions, {
          key: approval.id, approval, busy: Boolean(approvalBusy), decide: decideApproval,
        })
        const title = kind === 'fileChange'
          ? runtimeT('approval.title.fileChange')
          : kind === 'permissions'
            ? runtimeT('approval.title.permissions')
            : runtimeT('approval.title.command')
        const children = [h('div', { key: 'title', style: A.title }, title)]
        if (approval.reason) children.push(h('div', { key: 'reason', style: A.secondaryText }, approval.reason))
        if (kind === 'command') {
          if (approval.cwd) children.push(h('div', { key: 'cwd', style: A.meta }, runtimeT('approval.cwd') + ': ' + approval.cwd))
          if (approval.command) {
            children.push(h('div', { key: 'command', style: { display: 'flex', flexDirection: 'column', gap: 2 } },
              h('div', { style: A.meta }, runtimeT('approval.command')),
              h('pre', { style: A.pre }, approval.command)))
          }
        }
        if (kind === 'fileChange') {
          if (approval.details) {
            children.push(h('div', { key: 'details', style: { display: 'flex', flexDirection: 'column', gap: 2 } },
              h('div', { style: A.meta }, runtimeT('approval.details')),
              h('pre', { style: A.pre }, JSON.stringify(approval.details, null, 2))))
          } else {
            children.push(h('div', { key: 'detailsMissing', style: A.meta }, runtimeT('approval.detailsUnavailable')))
          }
        }
        if (kind === 'permissions') {
          if (approval.cwd) children.push(h('div', { key: 'cwd', style: A.meta }, runtimeT('approval.cwd') + ': ' + approval.cwd))
          if (approval.permissions) {
            children.push(h('div', { key: 'permissions', style: { display: 'flex', flexDirection: 'column', gap: 2 } },
              h('div', { style: A.meta }, runtimeT('approval.permissions')),
              h('pre', { style: A.pre }, JSON.stringify(approval.permissions, null, 2))))
          }
        }
        const decisions = Array.isArray(approval.decisions) ? approval.decisions : []
        children.push(h('div', { key: 'actions', style: A.actions },
          ...decisions.map((decision) => h('button', {
            key: decision,
            type: 'button',
            disabled: approvalBusy !== '',
            style: { ...decisionStyle(decision), opacity: approvalBusy !== '' ? 0.55 : 1 },
            onClick: () => decideApproval(approval.id, decision),
          }, decisionLabel(decision)))))
        return h('div', { key: approval.id, style: A.card }, ...children)
      }
      const renderBridgeStatus = () => {
        if (!activeGoal || !approvalBridge) return null
        if (approvalBridge.error) {
          const message = approvalBridge.errorCode === 'CODEX_THREAD_BUSY'
            ? runtimeT('approval.bridgeBusy')
            : runtimeT('approval.bridgeFailed', { msg: String(approvalBridge.error) })
          return h('div', { style: A.card }, h('div', { style: A.error }, message))
        }
        return null
      }

      const goalElement = snapshot && h(GoalBar, {
        goal: snapshot,
        ...(snapshot.phase === 'active' ? { activation: 'armed' } : {}),
        onEdit: (objective) => runAction('edit', { objective }),
        onPause: () => runAction('pause'),
        onResume: () => runAction('resume'),
        onClear: () => runAction('clear'),
        t: goalT,
      })
      const approvalNodes = []
      if (approvalError) {
        approvalNodes.push(h('div', {
          key: 'approval-error',
          style: { ...A.card, borderColor: 'var(--dsw-alias-state-error-primary)' },
        }, h('div', { style: A.error }, approvalError)))
      }
      for (const approval of approvals) approvalNodes.push(renderApproval(approval))
      if (approvalNodes.length === 0) {
        const status = renderBridgeStatus()
        if (status) approvalNodes.push(status)
      }
      return h(React.Fragment, null, ...approvalNodes, goalElement)
    }

    // DSH's tool renderer reads both raw JSON and a completed field view.
    function completedArguments(value) {
      const text = key => typeof value[key] === 'string' ? value[key] : undefined
      const has = key => Object.hasOwn(value, key)
      return {
        isSealed: true, invalid: false, closed: () => true,
        keys: () => Object.keys(value), has, complete: has, text,
        value: key => text(key) === undefined ? value[key] : undefined,
        stringLength: key => text(key)?.length,
        stringExceeds: (key, limit) => text(key)?.length > limit,
        textPrefix: (key, limit) => text(key)?.slice(0, limit),
      }
    }

    function remoteActivityDefinition() {
      return {
        kind: 'remote-codex-activity', target: 'chat',
        match: {
          'plugin:remote-codex/activity': event => {
            const data = event.data
            if (event.ignorable && ['text', 'reasoning'].includes(data?.progress) && typeof data.text === 'string') {
              return { id: 'progress-' + event.seq, role: 'start' }
            }
            if (!event.ignorable || !data?.callId || !data.args || !data.name) return null
            return { id: data.callId, role: data.start ? 'start' : 'update' }
          },
        },
        start: (_, match) => match.event,
        update: (_, match) => match.event,
        buildViewNode(context) {
          const first = context.start || context.matches[0]
          const event = context.state || context.matches.at(-1).event
          if (event.data.progress) {
            const location = first.location
            return { key: context.key, id: context.id, kind: 'assistant-step', target: 'chat',
              anchorSeq: first.event.seq, location, visibility: 'visible',
              data: { status: 'settled', time: event.time, turn: location.turn?.turn, step: location.step?.step,
                blocks: [{ kind: event.data.progress, text: event.data.text }] } }
          }
          const { callId, name, args, result } = event.data
          const argsRaw = JSON.stringify(args)
          const location = first.location
          const base = { callId, name, args: completedArguments(args), time: event.time, subCalls: [] }
          const root = result ? {
            ...base, kind: 'tool-result', seq: event.seq, call: { name, argsRaw },
            callTime: first.event.time, isError: result.isError, meta: result.meta,
            content: [{ type: 'text', text: result.output }],
          } : {
            ...base, phase: 'start', argsRaw, turn: location.turn?.turn, step: location.step?.step,
          }
          return { key: context.key, id: context.id, kind: 'tool-call', target: 'chat',
            anchorSeq: first.event.seq, location, visibility: 'visible', data: { root } }
        },
      }
    }

    // BEGIN GENERATED HOSTED TASK BROWSER
    var HostedDshBrowser = (() => {
      var __defProp = Object.defineProperty;
      var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
      var __getOwnPropNames = Object.getOwnPropertyNames;
      var __hasOwnProp = Object.prototype.hasOwnProperty;
      var __export = (target, all) => {
        for (var name in all)
          __defProp(target, name, { get: all[name], enumerable: !0 });
      }, __copyProps = (to, from, except, desc) => {
        if (from && typeof from == "object" || typeof from == "function")
          for (let key of __getOwnPropNames(from))
            !__hasOwnProp.call(to, key) && key !== except && __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
        return to;
      };
      var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: !0 }), mod);

      // src/hosted/dsh/hosted-dsh-browser-bootstrap.js
      var hosted_dsh_browser_bootstrap_exports = {};
      __export(hosted_dsh_browser_bootstrap_exports, {
        createHostedBrowserEventCache: () => createHostedBrowserEventCache,
        installHostedDshBrowser: () => installHostedDshBrowser
      });

      // src/hosted/ui/hosted-task-view.js
      var valid = (v) => typeof v == "string" && v.trim(), validSeq = (v) => Number.isSafeInteger(v) && v >= 0, statuses = /* @__PURE__ */ new Set(["queued", "preparing", "submitting", "running", "waitingApproval", "unconfirmed", "cancelling", "completed", "failed", "cancelled"]), hostedStatusLabel = (status, connected) => !connected && !["completed", "failed", "cancelled"].includes(status) ? "\u8FDE\u63A5\u4E2D\u65AD\uFF0C\u72B6\u6001\u5F85\u786E\u8BA4" : {
        queued: "\u6392\u961F\u4E2D",
        preparing: "\u51C6\u5907\u73AF\u5883",
        submitting: "\u5DF2\u63D0\u4EA4\uFF0C\u7B49\u5F85\u56DE\u6267",
        running: "\u8FDC\u7AEF\u8FD0\u884C\u4E2D",
        waitingApproval: "\u7B49\u5F85\u5BA1\u6279",
        unconfirmed: "\u72B6\u6001\u5F85\u786E\u8BA4",
        cancelling: "\u5DF2\u8BF7\u6C42\u53D6\u6D88\uFF0C\u7B49\u5F85\u8FDC\u7AEF\u786E\u8BA4",
        completed: "\u5DF2\u5B8C\u6210",
        failed: "\u5931\u8D25",
        cancelled: "\u5DF2\u53D6\u6D88"
      }[status] || "\u72B6\u6001\u5F85\u786E\u8BA4";
      function createHostedTaskView({
        client,
        readCursor = async () => 0,
        applyEvents,
        onChange = () => {
        },
        pageLimit = 100,
        maxPages = 10
      }) {
        if (!client || typeof applyEvents != "function" || !Number.isSafeInteger(pageLimit) || pageLimit < 1 || pageLimit > 1e3 || !Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 100) throw new Error("Invalid hosted view config");
        let project = null, generation = 0, inFlight, connected = !1, rows = [], cursors = /* @__PURE__ */ new Map(), snapshot = () => ({ project, connected, tasks: rows.map((row) => ({ ...row, displayStatus: hostedStatusLabel(row.status, connected) })) }), emit = () => (onChange(snapshot()), snapshot()), check = (epoch, id) => epoch === generation && project === id;
        async function syncTask(id, task, epoch) {
          let key = JSON.stringify([id, task.id]), cursor = cursors.has(key) ? cursors.get(key) : await readCursor(id, task.id);
          if (!validSeq(cursor) || cursor > task.sequence) throw new Error("Invalid stored hosted event cursor");
          for (let i = 0; i < maxPages && cursor < task.sequence; i++) {
            let batch = await client.events(id, task.id, cursor, pageLimit);
            if (!check(epoch, id)) return;
            if (!Array.isArray(batch) || !batch.length || batch.length > pageLimit || batch.some((event, index) => !validSeq(event?.sequence) || event.sequence !== cursor + index + 1))
              throw new Error("Hosted event sequence gap");
            let upto = batch.at(-1).sequence;
            if (await applyEvents({ projectId: id, taskId: task.id, events: batch, previousCursor: cursor, cursor: upto }), !check(epoch, id)) return;
            cursor = upto, cursors.set(key, cursor);
          }
        }
        let refresh = () => {
          if (!project) return Promise.resolve(snapshot());
          let id = project, epoch = generation;
          if (inFlight?.epoch === epoch) return inFlight.promise;
          let promise = (async () => {
            try {
              let tasks = await client.list(id);
              if (!check(epoch, id)) return snapshot();
              if (!Array.isArray(tasks) || tasks.some((task) => !valid(task?.id) || task.projectId !== id || !statuses.has(task.status) || !validSeq(task.sequence)) || new Set(tasks.map((t) => t.id)).size !== tasks.length)
                throw new Error("Malformed hosted task list");
              rows = tasks.map((task) => ({ ...task })), connected = !0, emit();
              for (let task of tasks) {
                if (!check(epoch, id)) return snapshot();
                await syncTask(id, task, epoch);
              }
              return check(epoch, id) ? emit() : snapshot();
            } catch {
              return check(epoch, id) ? (connected = !1, emit()) : snapshot();
            }
          })().finally(() => {
            inFlight?.epoch === epoch && (inFlight = void 0);
          });
          return inFlight = { epoch, promise }, promise;
        };
        return {
          snapshot,
          selectProject(id) {
            if (id !== null && !valid(id)) throw new Error("Invalid project");
            return project !== id && (project = id, generation++, rows = [], connected = !1, emit()), refresh();
          },
          refresh,
          async requestCancel(taskId) {
            let id = project, epoch = generation;
            if (!id || !rows.some((row) => row.id === taskId)) throw new Error("Task no longer selected");
            return await client.cancel(id, taskId), check(epoch, id) ? refresh() : snapshot();
          }
        };
      }

      // src/hosted/ui/hosted-task-panel.js
      async function readHostedTaskDetails(client, projectId, taskId, canReadApproval) {
        let task = await client.read(projectId, taskId), settled = await Promise.allSettled([
          canReadApproval ? Promise.resolve().then(() => client.approvals(projectId, taskId)) : [],
          Promise.resolve().then(() => client.events(projectId, taskId, Math.max(0, (task?.sequence || 0) - 50), 50))
        ]), value = (result) => result.status === "fulfilled" && Array.isArray(result.value) ? result.value : [];
        return { approvals: value(settled[0]), events: value(settled[1]) };
      }
      function createHostedTaskPanel(React) {
        let h = React.createElement, Review = createHostedReview(React);
        return function({ client, projectId, readCursor, applyEvents, pollMs = 2e3 }) {
          let [snapshot, setSnapshot] = React.useState({ project: projectId, connected: !1, tasks: [] }), [selected, setSelected] = React.useState(null), [settings, setSettings] = React.useState(null), [prompt, setPrompt] = React.useState(""), [busy, setBusy] = React.useState(!1), [error, setError] = React.useState(""), [approvals, setApprovals] = React.useState([]), [recentEvents, setRecentEvents] = React.useState([]), view = React.useRef(null), request = React.useRef(null), epoch = React.useRef(0);
          React.useEffect(() => {
            let current = ++epoch.current, active = !0, controller = createHostedTaskView({
              client,
              readCursor,
              applyEvents,
              onChange: (state) => {
                active && setSnapshot(state);
              }
            });
            view.current = controller, request.current = null, setSettings(null), setSelected(null), setPrompt(""), setError(""), setApprovals([]), setRecentEvents([]), setBusy(!1), controller.selectProject(projectId);
            let timer = setInterval(() => {
              active && controller.refresh();
            }, Math.max(1e3, pollMs));
            return () => {
              active = !1, clearInterval(timer), epoch.current === current && (epoch.current++, view.current = null, controller.selectProject(null));
            };
          }, [client, projectId, readCursor, applyEvents, pollMs]), React.useEffect(() => {
            let active = !0, inFlight = !1, poll = async () => {
              if (!inFlight) {
                inFlight = !0;
                try {
                  let info = await client.settings(projectId);
                  active && setSettings(info?.projectId === projectId ? info : null);
                } catch {
                  active && setSettings(null);
                } finally {
                  inFlight = !1;
                }
              }
            };
            poll();
            let timer = setInterval(() => void poll(), Math.max(5e3, pollMs));
            return () => {
              active = !1, clearInterval(timer);
            };
          }, [client, projectId, pollMs]);
          let currentSettings = settings?.projectId === projectId ? settings : null, capability = (action) => snapshot.project === projectId && currentSettings?.capabilities?.[action] === !0, canReadApproval = capability("readApproval");
          React.useEffect(() => {
            if (!selected || snapshot.project !== projectId || !snapshot.tasks.some((task) => task.id === selected)) {
              setApprovals([]), setRecentEvents([]);
              return;
            }
            setApprovals([]), setRecentEvents([]);
            let active = !0, inFlight = !1, poll = async () => {
              if (!inFlight) {
                inFlight = !0;
                try {
                  let details = await readHostedTaskDetails(client, projectId, selected, canReadApproval);
                  active && (setApprovals(details.approvals), setRecentEvents(details.events));
                } catch {
                  active && setApprovals([]);
                } finally {
                  inFlight = !1;
                }
              }
            };
            poll();
            let timer = setInterval(() => void poll(), Math.max(1e3, pollMs));
            return () => {
              active = !1, clearInterval(timer);
            };
          }, [client, projectId, selected, snapshot.project, pollMs, canReadApproval]);
          let act = async (operation) => {
            if (busy) return;
            let token = epoch.current;
            setBusy(!0), setError("");
            try {
              await operation();
            } catch {
              token === epoch.current && setError("\u64CD\u4F5C\u672A\u786E\u8BA4\uFF0C\u8BF7\u5237\u65B0\u4EFB\u52A1\u72B6\u6001\u540E\u91CD\u8BD5\u3002");
            } finally {
              token === epoch.current && setBusy(!1);
            }
          }, submit = (taskId = null) => act(async () => {
            if (!prompt.trim() || !capability("enqueue")) return;
            (!request.current || request.current.text !== prompt || request.current.taskId !== taskId) && (request.current = { id: crypto.randomUUID(), text: prompt, taskId });
            let token = epoch.current, pending = request.current, payload = { input: [{ type: "text", text: pending.text }] }, task = taskId ? await client.continueTask(projectId, taskId, pending.id, payload) : await client.enqueue(projectId, pending.id, payload);
            token === epoch.current && (request.current = null, setPrompt(""), setSelected(task.id), await view.current?.refresh());
          }), cancel = (id) => act(async () => {
            capability("cancel") && await view.current?.requestCancel(id);
          }), decide = (id, decision) => act(async () => {
            if (!capability("decideApproval")) return;
            let token = epoch.current;
            if (await client.decideApproval(projectId, selected, id, decision), token !== epoch.current) return;
            let pending = await client.approvals(projectId, selected);
            token === epoch.current && (setApprovals(Array.isArray(pending) ? pending : []), await view.current?.refresh());
          }), selectedTask = snapshot.tasks.find((task) => task.id === selected), rowNodes = snapshot.tasks.map((task) => h(
            "li",
            { key: task.id, style: { display: "flex", gap: 8, alignItems: "center", padding: "6px 0" } },
            h("button", { type: "button", onClick: () => setSelected(task.id), "aria-pressed": selected === task.id }, task.id.slice(0, 8) + " \xB7 \u7B2C " + (task.round || 1) + " \u8F6E"),
            h("span", { style: { flex: 1 } }, task.displayStatus),
            ["completed", "failed", "cancelled", "cancelling"].includes(task.status) ? null : h("button", { type: "button", disabled: busy || !snapshot.connected || !capability("cancel"), onClick: () => cancel(task.id) }, "\u8BF7\u6C42\u53D6\u6D88")
          )), eventNodes = recentEvents.map((event) => h(
            "li",
            { key: event.sequence },
            h("span", null, "#" + event.sequence + " " + (event.itemType || event.type) + (event.status ? " \xB7 " + event.status : "")),
            event.item?.text ? h("p", { style: { whiteSpace: "pre-wrap", overflowWrap: "anywhere" } }, event.item.text) : null
          )), approvalNodes = approvals.map((item) => item.state && item.state !== "live" ? h("li", { key: item.requestId }, item.state === "awaitingConfirmation" ? (item.decision === "allowOnce" ? "\u5DF2\u5141\u8BB8\u4E00\u6B21" : "\u5DF2\u62D2\u7EDD") + "\uFF0C\u7B49\u5F85\u8FDC\u7AEF\u786E\u8BA4" + (item.decidedAt ? " \xB7 " + new Date(item.decidedAt).toLocaleString() : "") : "\u5BA1\u6279\u8BF7\u6C42\u5DF2\u5931\u8054\uFF0C\u8BF7\u7B49\u5F85\u91CD\u65B0\u8FDE\u63A5\u5E76\u6838\u5BF9\u8FDC\u7AEF\u72B6\u6001") : h(
            "li",
            { key: item.requestId },
            h("p", null, item.method === "item/fileChange/requestApproval" ? "\u6587\u4EF6\u4FEE\u6539\u5BA1\u6279" : "\u547D\u4EE4\u5BA1\u6279"),
            item.review || item.command ? h("pre", { style: { whiteSpace: "pre-wrap", overflowWrap: "anywhere" } }, item.review || item.command) : h("p", null, "\u7F3A\u5C11\u53EF\u6838\u5B9E\u8BE6\u60C5"),
            h("button", {
              type: "button",
              disabled: busy || !snapshot.connected || !capability("decideApproval") || item.allowOnce !== !0,
              onClick: () => decide(item.requestId, "allowOnce")
            }, "\u5141\u8BB8\u4E00\u6B21"),
            h("button", { type: "button", disabled: busy || !snapshot.connected || !capability("decideApproval"), onClick: () => decide(item.requestId, "deny") }, "\u62D2\u7EDD")
          ));
          return h(
            "section",
            { "aria-label": "\u6258\u7BA1\u4EFB\u52A1" },
            h(
              "header",
              { style: { display: "flex", gap: 8, alignItems: "center" } },
              h("h3", { style: { flex: 1 } }, "\u6258\u7BA1\u4EFB\u52A1"),
              h("span", { role: "status" }, snapshot.connected ? "\u8FDE\u63A5\u6B63\u5E38" : "\u5C1A\u672A\u786E\u8BA4\u8FDC\u7AEF\u72B6\u6001"),
              h("button", { type: "button", disabled: busy, onClick: () => void view.current?.refresh() }, "\u5237\u65B0")
            ),
            error ? h("p", { role: "alert" }, error) : null,
            h(
              "section",
              { "aria-label": "\u9879\u76EE\u8BBE\u7F6E" },
              h("h4", null, "\u9879\u76EE\u8BBE\u7F6E"),
              currentSettings ? h(
                "div",
                null,
                h("p", null, "\u670D\u52A1\u5668\u5E76\u53D1\u4E0A\u9650\uFF1A" + currentSettings.concurrency),
                h("p", null, currentSettings.environment ? "\u521D\u59CB\u5316\u73AF\u5883\uFF1A" + currentSettings.environment.runtime.name + " " + currentSettings.environment.runtime.version + " \xB7 " + (currentSettings.environment.version || "") + (currentSettings.environment.network === "setupOnly" ? " \xB7 \u4EC5\u521D\u59CB\u5316\u53EF\u8054\u7F51" : " \xB7 \u7981\u7F51") : "\u672A\u914D\u7F6E\u9694\u79BB\u73AF\u5883\u521D\u59CB\u5316"),
                h("p", null, currentSettings.delivery ? "\u4EA4\u4ED8\u76EE\u6807\uFF1A" + currentSettings.delivery.repository + " \u2192 " + currentSettings.delivery.baseBranch : "\u672A\u914D\u7F6E\u6216\u672A\u6388\u6743 PR \u4EA4\u4ED8"),
                h("p", null, "\u6743\u9650\uFF1A" + (capability("enqueue") ? "\u53EF\u63D0\u4EA4" : "\u53EA\u8BFB") + "\uFF0C" + (capability("cancel") ? "\u53EF\u53D6\u6D88" : "\u4E0D\u53EF\u53D6\u6D88") + "\uFF0C" + (capability("decideApproval") ? "\u53EF\u5BA1\u6279" : "\u4E0D\u53EF\u5BA1\u6279")),
                h("p", null, "\u8BBE\u7F6E\u7531\u8FDC\u7AEF\u5BBF\u4E3B\u64CD\u4F5C\u8005\u914D\u7F6E\uFF1B\u672C\u9762\u677F\u53EA\u8BFB\u3002")
              ) : h("p", null, "\u9879\u76EE\u6743\u9650\u5C1A\u672A\u786E\u8BA4\uFF1B\u5199\u64CD\u4F5C\u6682\u4E0D\u53EF\u7528\u3002")
            ),
            h("label", null, "\u65B0\u5EFA\u6258\u7BA1\u4EFB\u52A1", h("textarea", {
              value: prompt,
              onChange: (e) => setPrompt(e.target.value),
              rows: 4,
              style: { display: "block", width: "100%" },
              placeholder: "\u8F93\u5165\u4EFB\u52A1\u8981\u6C42\uFF08\u72EC\u7ACB\u5DE5\u4F5C\u533A\uFF09"
            })),
            h("button", { type: "button", disabled: busy || !prompt.trim() || !snapshot.connected || !capability("enqueue"), onClick: () => submit() }, "\u63D0\u4EA4\u4EFB\u52A1"),
            selectedTask?.threadId && ["completed", "failed", "cancelled"].includes(selectedTask.status) ? h("button", { type: "button", disabled: busy || !prompt.trim() || !snapshot.connected || !capability("enqueue"), onClick: () => submit(selectedTask.id) }, "\u7EE7\u7EED\u6B64\u4EFB\u52A1") : null,
            h("ul", { "aria-label": "\u4EFB\u52A1\u5217\u8868" }, rowNodes),
            selected && canReadApproval ? h("section", { "aria-label": "\u4EFB\u52A1\u5BA1\u6279" }, h("h4", null, "\u5F85\u5BA1\u6279"), h("ul", null, approvalNodes)) : null,
            selected ? h("section", { "aria-label": "\u6700\u8FD1\u4E8B\u4EF6" }, h("h4", null, "\u6700\u8FD1 50 \u6761\u4E8B\u4EF6"), h("ul", null, eventNodes)) : null,
            capability("deliverPreview") && selectedTask && ["completed", "failed", "cancelled"].includes(selectedTask.status) ? h(Review, {
              key: JSON.stringify([projectId, selected, selectedTask.round]),
              client,
              projectId,
              id: selected,
              connected: snapshot.connected,
              canPublish: !!currentSettings.delivery && capability("deliver"),
              busy
            }) : null
          );
        };
      }
      function createHostedReview(React) {
        let h = React.createElement, pre = {
          whiteSpace: "pre-wrap",
          overflowWrap: "anywhere",
          maxHeight: 320,
          overflow: "auto",
          padding: 10,
          borderRadius: 6,
          background: "rgba(127,127,127,.09)",
          fontSize: 12
        };
        return function({ client, projectId, id, connected, canPublish, busy }) {
          let [changes, setChanges] = React.useState(null), [diff, setDiff] = React.useState(null), [paths, setPaths] = React.useState([]), [message, setMessage] = React.useState(""), [preview, setPreview] = React.useState(null), [result, setResult] = React.useState(null), [pending, setPending] = React.useState(""), [error, setError] = React.useState(""), active = React.useRef(null);
          React.useEffect(() => () => {
            active.current = null;
          }, []), React.useEffect(() => {
            (!connected || !canPublish) && setPreview(null);
          }, [connected, canPublish]);
          let locked = busy || !connected || !!pending;
          async function run(kind, request, apply) {
            if (locked || active.current) return;
            let ticket = {};
            active.current = ticket, setError(""), setPending(kind), setPreview(null);
            try {
              let value = await request();
              active.current === ticket && apply(value);
            } catch {
              active.current === ticket && setError(kind === "publish" ? "\u4EA4\u4ED8\u7ED3\u679C\u672A\u786E\u8BA4\uFF0C\u8BF7\u5148\u6838\u5BF9\u8FDC\u7AEF\u5206\u652F\u548C PR\uFF0C\u518D\u5237\u65B0\u53D8\u66F4\u3002" : kind === "preview" ? "\u65E0\u6CD5\u9884\u89C8\uFF0C\u8BF7\u5237\u65B0\u53D8\u66F4\u5E76\u6838\u5BF9\u6240\u9009\u6587\u4EF6\u548C\u5DEE\u5F02\u5927\u5C0F\u3002" : "\u65E0\u6CD5\u8BFB\u53D6\u53D8\u66F4\uFF0C\u8BF7\u68C0\u67E5\u4EFB\u52A1\u72B6\u6001\u3001\u6587\u4EF6\u5927\u5C0F\u53CA\u5BA1\u9605\u6743\u9650\u3002");
            } finally {
              active.current === ticket && (active.current = null, setPending(""));
            }
          }
          let load = () => run("list", () => client.changes(projectId, id), (value) => {
            setChanges(value), setDiff(null), setPaths(value.files.filter((f) => f.committed).map((f) => f.path));
          }), inspect = (path) => run("diff", () => client.changes(projectId, id, path), (value) => {
            if (value.head !== changes.head || value.path !== path)
              throw setChanges(null), setDiff(null), new Error("Task changed");
            setDiff(value);
          }), choose = (path, checked) => {
            setPreview(null), setPaths((prev) => checked ? [...prev, path] : prev.filter((p) => p !== path));
          }, review = () => run("preview", () => client.previewDelivery(projectId, id, paths, message), (value) => {
            if (value.head !== changes.head)
              throw setChanges(null), setDiff(null), new Error("Task changed");
            setPreview(value);
          }), publish = () => run("publish", () => client.confirmDelivery(projectId, id, {
            confirmed: !0,
            previewToken: preview.previewToken,
            fingerprint: preview.fingerprint,
            selected: preview.selected,
            destination: preview.destination,
            message: preview.message
          }), (value) => {
            setResult(value), setChanges(null), setDiff(null), setPaths([]), setMessage("");
          }), button = (label, onClick, disabled = !1) => h("button", { type: "button", disabled: locked || disabled, onClick }, label), rows = changes?.files.map((file) => {
            let label = [
              file.committed && "\u5DF2\u63D0\u4EA4",
              file.staged && "\u5DF2\u6682\u5B58",
              file.untracked && "\u672A\u8DDF\u8E2A",
              file.working && "\u5DE5\u4F5C\u533A",
              file.binary ? "\u4E8C\u8FDB\u5236" : file.added != null ? "+" + file.added + " \u2212" + file.deleted : null
            ].filter(Boolean).join(" \xB7 ");
            return h(
              "li",
              { key: file.path, style: { display: "flex", alignItems: "center", flexWrap: "wrap", gap: 8, padding: "6px 0" } },
              canPublish && h("input", {
                type: "checkbox",
                "aria-label": "\u4EA4\u4ED8 " + file.path,
                checked: paths.includes(file.path),
                disabled: locked || file.committed || !!changes.blocked,
                onChange: (e) => choose(file.path, e.target.checked)
              }),
              h("button", {
                type: "button",
                style: { overflowWrap: "anywhere", whiteSpace: "pre-wrap", textAlign: "left" },
                disabled: locked,
                onClick: () => inspect(file.path)
              }, file.path),
              h("small", null, label)
            );
          });
          return h(
            "section",
            { "aria-label": "\u5BA1\u9605\u53D8\u66F4", "aria-busy": !!pending },
            h("h4", null, "\u5BA1\u9605\u53D8\u66F4"),
            button(changes ? "\u5237\u65B0\u53D8\u66F4" : "\u67E5\u770B\u53D8\u66F4", load),
            pending && h("span", { role: "status" }, pending === "publish" ? " \u6B63\u5728\u4EA4\u4ED8\u2026" : " \u6B63\u5728\u8BFB\u53D6\u2026"),
            error && h("p", { role: "alert" }, error),
            changes && h(
              "div",
              null,
              h("p", null, changes.branch, " \xB7 ", changes.base.slice(0, 10), " \u2192 ", changes.head.slice(0, 10)),
              changes.blocked && h("p", { role: "alert" }, changes.blocked === "staged" ? "\u6709\u5DF2\u6682\u5B58\u6587\u4EF6\uFF0C\u8BF7\u5148\u5728\u5DE5\u4F5C\u6811\u4E2D\u5904\u7406\u6682\u5B58\u533A\u3002" : "\u5DE5\u4F5C\u533A\u62B5\u6D88\u4E86\u5DF2\u63D0\u4EA4\u7684\u6539\u52A8\uFF0C\u8BF7\u5148\u6838\u5BF9\u4EFB\u52A1\u5206\u652F\u3002"),
              rows.length ? h("ul", { style: { listStyle: "none", padding: 0, maxHeight: 300, overflow: "auto" } }, rows) : h("p", null, "\u76F8\u5BF9\u4EFB\u52A1\u57FA\u7EBF\u6CA1\u6709\u6539\u52A8\u3002"),
              diff && h(
                "div",
                null,
                h("strong", null, diff.path),
                ...[["committed", "\u5DF2\u63D0\u4EA4"], ["staged", "\u5DF2\u6682\u5B58"], ["working", "\u5DE5\u4F5C\u533A"]].map(([field, title]) => diff[field] ? h("div", { key: field }, h("h5", null, title), h("pre", { style: pre }, diff[field])) : null)
              ),
              canPublish && !changes.blocked && rows.length > 0 && h(
                "div",
                null,
                h("p", null, "\u5DF2\u9009 " + paths.length + " / " + rows.length + "\u3002\u5DF2\u63D0\u4EA4\u6587\u4EF6\u4F1A\u968F\u4EFB\u52A1\u5206\u652F\u4E00\u8D77\u4EA4\u4ED8\u3002"),
                h("label", null, "\u63D0\u4EA4\u53CA PR \u6807\u9898 ", h("input", { value: message, disabled: locked, onChange: (e) => {
                  setMessage(e.target.value), setPreview(null);
                } })),
                button("\u9884\u89C8\u4EA4\u4ED8", review, !paths.length || !message.trim()),
                preview && h(
                  "div",
                  null,
                  h("p", null, preview.destination.repository + " \xB7 " + preview.branch + " \u2192 " + preview.destination.baseBranch),
                  h("strong", null, preview.message),
                  h("ul", null, preview.selected.map((path) => h("li", { key: path }, path))),
                  h("pre", { style: pre }, preview.diff + preview.newFileDiffs.map((x) => x[1]).join(`
    `)),
                  button("\u786E\u8BA4\u63D0\u4EA4\u3001\u63A8\u9001\u5E76\u521B\u5EFA PR", publish)
                )
              )
            ),
            result?.url && /^https:\/\/github\.com\//i.test(result.url) && h("a", { href: result.url, target: "_blank", rel: "noopener noreferrer" }, "\u6253\u5F00\u5DF2\u9A8C\u8BC1\u7684 PR")
          );
        };
      }

      // src/hosted/dsh/hosted-dsh-browser-client.js
      var valid2 = (v) => typeof v == "string" && v.trim() && v.length <= 512, allowed = ["settings", "list", "enqueue", "read", "events", "rounds", "continueTask", "cancel", "approvals", "decideApproval", "changes", "previewDelivery", "confirmDelivery"];
      function createHostedDshBrowserClient(invoke, workspaceId) {
        if (typeof invoke != "function" || !valid2(workspaceId)) throw new Error("Invalid authenticated DSH client");
        let action = (name) => (_projectId, ...args) => invoke({ workspaceId, action: name, args });
        return Object.fromEntries([...allowed].map((name) => [name, action(name)]));
      }

      // src/hosted/dsh/hosted-dsh-panel-registration.js
      function registerHostedDshPanel({ ctx, React, invoke, resolveProject, readCursor, applyEvents, openSettings }) {
        if (typeof ctx?.effect != "function" || typeof resolveProject != "function" || typeof invoke != "function" || typeof readCursor != "function" || typeof applyEvents != "function") throw new Error("Configured DSH task panel required");
        let h = React.createElement, Panel = createHostedTaskPanel(React), listeners = /* @__PURE__ */ new Set(), selected = null, show = (project) => {
          selected = project;
          for (let listener of listeners) listener(project);
        };
        function BoundPanel({ workspaceId, projectId }) {
          let client = React.useMemo(() => createHostedDshBrowserClient((input) => {
            if (resolveProject({ workspaceId })?.projectId !== projectId) throw new Error("Hosted binding changed");
            return invoke({ ...input, expectedProjectId: projectId });
          }, workspaceId), [workspaceId, projectId]), localRead = React.useMemo(() => (projectId2, taskId) => readCursor(workspaceId, projectId2, taskId), [workspaceId]), localApply = React.useMemo(() => (batch) => applyEvents(workspaceId, batch), [workspaceId]);
          return h(Panel, { key: JSON.stringify([workspaceId, projectId]), client, projectId, readCursor: localRead, applyEvents: localApply });
        }
        function Overlay() {
          let [project, setProject] = React.useState(selected);
          return React.useEffect(() => (listeners.add(setProject), () => listeners.delete(setProject)), []), project ? h(
            "div",
            { role: "dialog", "aria-label": "\u6258\u7BA1\u4EFB\u52A1", style: { position: "fixed", inset: 0, zIndex: 3e3, background: "rgba(0,0,0,.4)", display: "grid", placeItems: "center" } },
            h(
              "div",
              { style: { background: "var(--background, #fff)", color: "var(--foreground, #111)", width: "min(760px, 90vw)", maxHeight: "85vh", overflow: "auto", padding: 16, borderRadius: 8 } },
              h("button", { type: "button", onClick: () => show(null), "aria-label": "\u5173\u95ED\u6258\u7BA1\u4EFB\u52A1" }, "\u5173\u95ED"),
              h(BoundPanel, project)
            )
          ) : null;
        }
        return ctx.effect(() => ctx.contextMenus.register({
          id: "remote-codex.hosted-tasks",
          target: "workspace",
          order: 146,
          resolve(target) {
            let project = resolveProject(target);
            return !project?.workspaceId || !project.projectId ? [] : [{ id: "hostedTasks", label: "\u6258\u7BA1\u4EFB\u52A1", run: () => {
              resolveProject(project)?.projectId === project.projectId && (openSettings?.(project) || show(project));
            } }];
          }
        }), "remote-codex: hosted task project menu"), ctx.effect(() => ctx.slots.inject("shell.overlay", () => ctx.slots.register({
          name: "shell.overlay",
          id: "remote-codex-hosted-task-panel",
          order: 201
        }, Overlay)), "remote-codex: hosted task overlay"), { Panel: BoundPanel, checkSelection() {
          selected && resolveProject(selected)?.projectId !== selected.projectId && show(null);
        } };
      }

      // src/hosted/dsh/hosted-dsh-browser-bootstrap.js
      function createHostedBrowserEventCache(indexedDB, name = "dsh-remote-codex-hosted-events-v1") {
        let opening, getDb = () => {
          if (!indexedDB) return Promise.reject(new Error("Durable event cache unavailable"));
          if (!opening) {
            let pending = new Promise((resolve, reject) => {
              let request = indexedDB.open(name, 1), failed = !1;
              request.onupgradeneeded = () => {
                let db = request.result;
                db.createObjectStore("cursors"), db.createObjectStore("events");
              }, request.onsuccess = () => {
                failed ? request.result.close() : resolve(request.result);
              }, request.onerror = () => {
                failed = !0, reject(new Error("Cannot open durable event cache"));
              }, request.onblocked = () => {
                failed = !0, reject(new Error("Durable event cache blocked"));
              };
            });
            opening = pending, pending.catch(() => {
              opening === pending && (opening = void 0);
            });
          }
          return opening;
        }, key = (workspace, project, task) => JSON.stringify([workspace, project, task]);
        return {
          async readCursor(workspace, project, task) {
            let db = await getDb();
            return new Promise((resolve, reject) => {
              let tx = db.transaction("cursors", "readonly"), request = tx.objectStore("cursors").get(key(workspace, project, task));
              request.onsuccess = () => resolve(request.result || 0), request.onerror = () => reject(new Error("Cannot read durable event cursor"));
            });
          },
          async applyEvents(workspace, { projectId, taskId, events, previousCursor, cursor }) {
            let id = key(workspace, projectId, taskId);
            if (!Array.isArray(events) || !events.length || events.some((event, i) => event.sequence !== previousCursor + i + 1) || events.at(-1).sequence !== cursor) throw new Error("Invalid hosted event batch");
            let db = await getDb();
            return new Promise((resolve, reject) => {
              let tx = db.transaction(["cursors", "events"], "readwrite"), cursors = tx.objectStore("cursors"), records = tx.objectStore("events"), read = cursors.get(id);
              read.onsuccess = () => {
                let prior = read.result || 0;
                if (!(prior >= cursor)) {
                  if (prior < previousCursor) {
                    tx.abort();
                    return;
                  }
                  for (let event of events) event.sequence > prior && records.put(event, JSON.stringify([id, event.sequence]));
                  cursors.put(cursor, id);
                }
              }, tx.oncomplete = () => resolve(), tx.onabort = () => reject(new Error("Hosted event transaction aborted")), tx.onerror = () => reject(new Error("Hosted event transaction failed"));
            });
          },
          async close() {
            if (opening) try {
              (await opening).close();
            } catch {
            }
          }
        };
      }
      function installHostedDshBrowser(ctx, React, request, { indexedDB = globalThis.indexedDB, pollMs = 3e4 } = {}) {
        if (typeof request != "function") throw new Error("Authenticated DSH browser request required");
        let bindings = /* @__PURE__ */ new Map(), cache = createHostedBrowserEventCache(indexedDB), listeners = /* @__PURE__ */ new Set(), snapshot = [], refreshNow = () => {
        }, panel = registerHostedDshPanel({
          ctx,
          React,
          invoke: async (input) => {
            let result = await request("POST", "/dsh-remote-codex/hosted-task", input);
            if (result?.ok !== !0) throw new Error("Hosted operation not confirmed");
            return result.result;
          },
          resolveProject: (target) => bindings.get(target?.workspaceId) || null,
          readCursor: (...args) => cache.readCursor(...args),
          applyEvents: (...args) => cache.applyEvents(...args)
        });
        function publish() {
          panel.checkSelection();
          let next = [...bindings.values()];
          if (JSON.stringify(next) !== JSON.stringify(snapshot)) {
            snapshot = next;
            for (let listener of listeners) listener(snapshot);
          }
        }
        return ctx.effect(() => {
          let active = !0, timer, failures = 0, inFlight = !1, interval = Math.max(100, Number.isFinite(pollMs) ? pollMs : 3e4), refresh = async () => {
            if (!(!active || inFlight)) {
              inFlight = !0, clearTimeout(timer);
              try {
                let result = await request("GET", "/dsh-remote-codex/hosted-bindings");
                if (!active) return;
                if (result?.ok !== !0 || !Array.isArray(result.bindings)) throw new Error("Bindings unavailable");
                bindings.clear();
                for (let binding of result.bindings) typeof binding?.workspaceId == "string" && typeof binding.projectId == "string" && bindings.set(binding.workspaceId, { workspaceId: binding.workspaceId, projectId: binding.projectId });
                failures = 0;
              } catch {
                active && bindings.clear(), failures = Math.min(failures + 1, 6);
              } finally {
                inFlight = !1, active && (publish(), timer = setTimeout(() => void refresh(), Math.min(3e5, interval * 2 ** failures)));
              }
            }
          };
          return refreshNow = refresh, refresh(), () => {
            active = !1, clearTimeout(timer), bindings.clear(), publish(), listeners.clear(), cache.close();
          };
        }, "remote-codex: hosted binding discovery"), {
          Panel: panel.Panel,
          subscribe(listener) {
            return listeners.add(listener), listener(snapshot), () => listeners.delete(listener);
          },
          refresh: () => refreshNow()
        };
      }
      return __toCommonJS(hosted_dsh_browser_bootstrap_exports);
    })();
    // END GENERATED HOSTED TASK BROWSER

    function hostedTaskRequest(method,path,body) {
      const url=window.location?.protocol==='dsh-app:' ? apiPath(path) : apiPath('/api'+path)
      const options={method,headers:{}}
      if(body!==undefined){options.headers['Content-Type']='application/json';options.body=JSON.stringify(body)}
      return fetch(url,options).then(async response=>{
        if(!response.ok)throw new Error('Hosted task endpoint unavailable')
        return response.json()
      })
    }

    function apply(ctx) {
      HostedDshBrowser.installHostedDshBrowser(ctx,React,hostedTaskRequest)
      if (ctx.uiConversation?.events?.register) {
        ctx.uiConversation.events.register(remoteActivityDefinition())
      }
      ctx.effect(() => ctx.locale.register(NS, dictionaries), 'remote-codex: locale')
      const t = ctx.locale.bind(NS)
      runtimeCtx = ctx
      runtimeT = t
      ctx.effect(() => installWorkspaceTree(ctx.slots), 'remote-codex: workspace tree')
      ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'remote-codex',
        order: 45,
        label: () => t('title'),
      }, (props) => h(RemoteCodexSettingsPage, { ...props, t }))), 'remote-codex: settings section')
      ctx.effect(() => ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
        name: 'settings.section.icon',
        id: 'remote-codex',
      }, SettingsIcon)), 'remote-codex: settings icon')
      ctx.effect(() => ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
        name: 'conversation.composer.dock',
        id: 'remote-codex-stats',
        order: 2,
        inject: sessionId => ({ sessionId }),
      }, RemoteStats)), 'remote-codex: session statistics')
      ctx.effect(() => ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
        name: 'conversation.input.dock',
        id: 'remote-codex-goal',
        order: 5,
        locale: 'goal',
        inject: (sessionId) => ({ sessionId }),
      }, RemoteCodexGoalDock)), 'remote-codex: remote turn and goal dock')
      ctx.effect(() => ctx.slots.inject('sidebar.session.action', () => ctx.slots.register({
        name: 'sidebar.session.action',
        id: 'remote-codex-workspace-logo',
        order: 100,
      }, (props) => h(CodexLogoStyleLayer, props))), 'remote-codex: workspace logo layer')
      ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'remote-codex-workspace-dialog',
        order: 200,
        locale: NS,
      }, WorkspaceDialog)), 'remote-codex: workspace dialog')
      ctx.slots.inject('contextMenu.icon', function* () {
        for (const [key, Icon] of Object.entries({
          'remote-codex.refresh': MenuRefreshIcon,
          'remote-codex.test': MenuTestIcon,
          'remote-codex.settings': MenuSettingsIcon,
          'remote-codex.copy': MenuCopyIcon,
          'remote-codex.addProject': MenuAddProjectIcon,
          'remote-codex.download': MenuDownloadIcon,
          'remote-codex.gitSync': MenuGitSyncIcon,
        })) yield ctx.slots.register({ name: 'contextMenu.icon', key }, Icon)
      })
      const buildServerActions = (server) => {
        const serverId = server.id
        return [
          {
            id: 'addWorkspace',
            label: t('menu.addWorkspace'),
            icon: { key: 'remote-codex.addProject' },
            run: () => openWorkspaceDialog(server),
          },
          {
            id: 'refresh',
            label: t('menu.refreshProjects'),
            icon: { key: 'remote-codex.refresh' },
            run: async () => {
              showRemoteCodexToast(t('toast.refreshing'), 'info')
              try {
                const data = await api('POST', SYNC_PATH, { serverId })
                if (data && data.ok) {
                  showRemoteCodexToast(t('toast.refreshed', { count: Number(data.projects) || 0 }), 'success')
                  // Refresh the cached local-clone detection for the project menus.
                  try { window.dispatchEvent(new CustomEvent('remote-codex-workspaces-changed')) } catch {}
                } else {
                  showRemoteCodexToast(t('toast.refreshFailed', { msg: firstLine(data && data.error) || 'unknown' }), 'error')
                }
              } catch (error) {
                showRemoteCodexToast(t('toast.refreshFailed', { msg: firstLine(error && error.message) || 'request failed' }), 'error')
              }
            },
          },
          {
            id: 'test',
            label: t('menu.testSsh'),
            icon: { key: 'remote-codex.test' },
            run: async () => {
              showRemoteCodexToast(t('toast.testing'), 'info')
              try {
                const data = await api('POST', TEST_PATH, { server })
                if (data && data.ok) {
                  showRemoteCodexToast(t('toast.testOk'), 'success')
                } else {
                  const message = firstLine(data && (data.error || data.output)) || ('exit ' + String(data && data.exitCode))
                  showRemoteCodexToast(t('toast.testFailed', { msg: message }), 'error')
                }
              } catch (error) {
                showRemoteCodexToast(t('toast.testFailed', { msg: firstLine(error && error.message) || 'request failed' }), 'error')
              }
            },
          },
          {
            id: 'settings',
            label: t('menu.openSettings'),
            icon: { key: 'remote-codex.settings' },
            run: () => {
              if (!openServerSettings(ctx)) showRemoteCodexToast(t('toast.settingsUnavailable'), 'info')
            },
          },
          {
            id: 'copy',
            label: t('menu.copyServer'),
            icon: { key: 'remote-codex.copy' },
            run: async () => {
              try {
                await copyToClipboard(serverInfoText(server))
                showRemoteCodexToast(t('toast.copied'), 'success')
              } catch {
                showRemoteCodexToast(t('toast.copyFailed'), 'error')
              }
            },
          },
        ]
      }
      ctx.effect(() => ctx.contextMenus.register({
        id: 'remote-codex.server',
        target: 'remoteCodexServer',
        order: 0,
        resolve: (target) => {
          const serverId = target && target.serverId
          const server = (cachedServers || []).find((entry) => entry && entry.id === serverId)
          return server ? buildServerActions(server) : []
        },
      }), 'remote-codex: server context menu')
      ctx.effect(() => ctx.contextMenus.register({
        id: 'remote-codex.project-sessions',
        target: 'workspace',
        order: 145,
        resolve: (target) => {
          const mapping = mappingByWorkspace.get(target?.workspaceId)
          if (mapping) return [{
            id:'unmap',label:t('menu.unmap'),separatorBefore:true,
            run:async()=>{
              try {
                await disconnectMapping(mapping,t)
              } catch(e) { showRemoteCodexToast(firstLine(e.message),'error') }
            },
          }]
          const server = codexProjectServerForTarget(target)
          const gitProject = gitSyncProjectForTarget(target)
          if (!server && !gitProject) return []
          const actions = []
          if (gitProject) {
            actions.push({
              id: 'gitSync',
              label: t('menu.gitSync'),
              icon: { key: 'remote-codex.gitSync' },
              separatorBefore: true,
              run: () => { void syncLocalProjectGit(gitProject, t) },
            })
          }
          if (server) {
            actions.push({
              id: 'refreshSessions',
              label: t('menu.refreshSessions'),
              icon: { key: 'remote-codex.refresh' },
              separatorBefore: !gitProject,
              run: () => { void refreshCodexSessions(ctx, server, t) },
            })
          }
          return actions
        },
      }), 'remote-codex: project session refresh menu')
      ctx.effect(() => ctx.contextMenus.register({
        id: 'remote-codex.local-project',
        target: 'workspace',
        order: 150,
        resolve: (target) => {
          const project = localProjectForTarget(target)
          if (!project) return []
          // Git sync is offered by the project menu for every matching project.
          if (gitSyncProjectForTarget(target)) return []
          return [
            {
              id: 'download',
              label: t('menu.downloadLocalProject'),
              icon: { key: 'remote-codex.download' },
              run: () => { void syncLocalProjectFiles(project, t) },
            },
          ]
        },
      }), 'remote-codex: local project context menu')
      ctx.effect(() => {
        const activeTarget = () => {
          try {
            return ctx.contextMenus.active && typeof ctx.contextMenus.active.getSnapshot === 'function'
              ? ctx.contextMenus.active.getSnapshot()
              : null
          } catch {
            return null
          }
        }
        const openMenu = (server, point) => {
          try {
            const target = {
              kind: 'remoteCodexServer',
              value: { serverId: server.id, displayTitle: server.name || server.host },
            }
            const active = activeTarget()
            if (active && active.kind === target.kind && active.value && active.value.serverId === server.id) {
              ctx.contextMenus.close()
              return
            }
            ctx.contextMenus.open(target, point, { opener: 'remote-codex-server:' + server.id })
          } catch {}
        }
        const serverRowFor = (target) => {
          if (!target || typeof target.closest !== 'function') return undefined
          const row = target.closest('[data-row-key^="workspace:"]')
          if (!row) return undefined
          const rowKey = row.getAttribute('data-row-key') || ''
          if (!rowKey.startsWith('workspace:')) return undefined
          const server = serverWorkspaceOwners.get(rowKey.slice('workspace:'.length))
          return server ? { row, server } : undefined
        }
        const badgeArea = (event, row) => {
          const rect = row.getBoundingClientRect()
          if (event.clientY < rect.top || event.clientY > rect.bottom) return false
          const actions = row.lastElementChild
          let rightEdge = rect.right
          if (actions) {
            const actionsRect = actions.getBoundingClientRect()
            if (actionsRect.width > 0) rightEdge = actionsRect.left
          }
          return event.clientX >= rightEdge - 32 && event.clientX <= rightEdge
        }
        const onPointerDown = (event) => {
          try {
            if (event.button !== 0) return
            const found = serverRowFor(event.target)
            if (!found || !badgeArea(event, found.row)) return
            const active = activeTarget()
            if (active && active.kind === 'remoteCodexServer' && active.value && active.value.serverId === found.server.id) {
              event.stopImmediatePropagation()
            }
          } catch {}
        }
        const onMenuEvent = (event) => {
          try {
            if (event.defaultPrevented) return
            const accountButton = accountQuotaButton(event.target)
            if (event.type === 'click' && accountButton && accountQuotaArea(event, accountButton)) {
              const server = (cachedServers || []).find((entry) => entry && entry.id)
              if (server) {
                event.preventDefault()
                event.stopImmediatePropagation()
                window.dispatchEvent(new CustomEvent(QUOTA_POPUP_EVENT, {
                  detail: { serverId: server.id, x: event.clientX, y: event.clientY },
                }))
              }
              return
            }
            const found = serverRowFor(event.target)
            if (!found) return
            if (event.type === 'contextmenu') {
              event.preventDefault()
              event.stopImmediatePropagation()
              openMenu(found.server, { x: event.clientX, y: event.clientY })
              return
            }
            if (event.type !== 'click') return
            if (!badgeArea(event, found.row)) return
            const rect = found.row.getBoundingClientRect()
            event.preventDefault()
            event.stopImmediatePropagation()
            openMenu(found.server, { x: rect.right - 8, y: rect.bottom })
          } catch {}
        }
        document.addEventListener('pointerdown', onPointerDown, true)
        document.addEventListener('click', onMenuEvent, true)
        document.addEventListener('contextmenu', onMenuEvent, true)
        return () => {
          document.removeEventListener('pointerdown', onPointerDown, true)
          document.removeEventListener('click', onMenuEvent, true)
          document.removeEventListener('contextmenu', onMenuEvent, true)
        }
      }, 'remote-codex: server menu trigger')
    }

    const inject = ['uiConversation', 'slots', 'sessions', 'locale', 'contextMenus']
    exports.name = '@local/dsh-remote-codex'
    exports.inject = inject
    exports.apply = apply
    return module.exports
  },
})
