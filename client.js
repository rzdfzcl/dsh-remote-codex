// @local/dsh-remote-codex — browser half.
// Settings → Codex 服务器: maintain standalone remote Codex servers (no
// dsh-remote dependency, no timeout/output configuration). Also injects the
// transparent Codex glyph onto server rows, hides the native row actions, and
// provides the server-menu add-local-project dialog and the native GoalBar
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
    const LOCAL_PROJECT_CHECK_PATH = '/dsh-remote-codex/local-project/check'
    const LOCAL_PROJECT_PATH = '/dsh-remote-codex/local-project'
    const LOCAL_PROJECT_SYNC_PATH = '/dsh-remote-codex/local-project/sync'
    const LOCAL_PROJECT_GIT_SYNC_PATH = '/dsh-remote-codex/local-project/git-sync'
    const LOCAL_PROJECT_DIALOG_EVENT = 'remote-codex-local-project-dialog'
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
        throw error
      }
      return data
    }

    const zh = {
      'quota.title': '剩余额度',
      'quota.primary': '5 小时额度',
      'quota.secondary': '7 天额度',
      'quota.reset': '刷新时间',
      'quota.updated': '更新于',
      'quota.unavailable': '暂无额度数据',
      title: 'Codex 服务器',
      intro: '在这里维护远程 Codex 服务器。插件不依赖 dsh-remote：每台服务器下的 Codex 项目会各自成为一个工作区，项目的源文件夹会作为该工作区的目录，在 DSH 中编辑工作区的名称或源文件夹会写回远程 Codex 项目，侧栏工作区树显示 服务器 → Codex 项目 → 会话。服务器菜单的“刷新项目工作区”刷新项目工作区；项目工作区的右键菜单提供“刷新会话”，导入 Codex 项目目录下的交互式会话并同步远程新增的可见消息；在 DSH 中继续对话会回写到同一个 Codex 线程。服务器行不显示原生 + 按钮，添加本地项目请用服务器菜单的“添加本地项目…”。点击 Codex 图标打开服务器菜单。远程 Codex 的 Goal 以 DSH 原生目标组件显示，可在 DSH 中继续、暂停、编辑或清除；它由远程 Codex app-server 执行，DSH 不创建本地 Goal。命令、文件修改和权限审批会显示在 DSH 中并回传给远程 app-server。',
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
      removeNote: '删除服务器不会删除已创建的工作区和会话；点击“保存”后生效。',
      'field.name': '服务器名称',
      'field.host': '主机地址',
      'field.port': '端口',
      'field.username': '用户名',
      'field.privateKeyPath': '私钥路径（可选）',
      'field.remotePath': '远程目录',
      'field.password': 'SSH 密码',
      'hint.name': '显示为侧栏中的 Codex 服务器名称。',
      'hint.host': 'SSH 主机地址，或 ~/.ssh/config 中定义的 Host 别名。',
      'hint.port': 'SSH 端口，默认 22。',
      'hint.username': 'SSH 登录用户名。',
      'hint.privateKeyPath': '不填则使用密码或本机 SSH agent。',
      'hint.remotePath': '远程 Codex 项目所在的根目录（项目及其源文件夹从远程 Codex 项目设置读取），例如 C:\\WorkSpace。',
      'hint.password': '保存在 DSH 凭据存储中；留空表示不修改。',
      'password.configured': '✓ 密码已保存',
      'password.notConfigured': '尚未保存密码',
      'password.clear': '清除密码',
      'password.clearPending': '保存后将清除密码',
      'password.placeholder': '输入新的 SSH 密码（留空不修改）',
      'menu.refreshProjects': '刷新项目工作区',
      'menu.refreshSessions': '刷新会话',
      'menu.testSsh': '测试 SSH 连接',
      'menu.openSettings': '服务器设置',
      'menu.copyServer': '复制服务器信息',
      'menu.addLocalProject': '添加本地项目…',
      'menu.uploadLocalProject': '上传本地文件到服务器',
      'menu.downloadLocalProject': '从服务器同步到本地',
      'menu.gitSync': 'Git 同步',
      'turn.active': '远程运行中',
      'turn.completed': '远程任务已完成',
      'turn.failed': '远程任务失败',
      'turn.interrupted': '远程任务已停止',
      'turn.activity': '执行记录与文件变更',
      'turn.waiting': '远程任务需要你的确认',
      'turn.interrupt': '停止本轮',
      'turn.stopping': '已请求停止',
      'turn.changed': '本轮已结束或切换，操作未执行。',
      'turn.unavailable': '无法连接到运行该线程的进程。',
      'turn.approval': '等待审批',
      'turn.input': '等待回答',
      'input.submit': '提交回答',
      'input.text': '输入回答',
      'remoteGoal.status.active': '远程执行中',
      'remoteGoal.status.paused': '已暂停',
      'remoteGoal.status.blocked': '受阻',
      'remoteGoal.status.usageLimited': '额度受限',
      'remoteGoal.status.budgetLimited': '预算受限',
      'remoteGoal.status.complete': '已完成',
      'remoteGoal.status.unknown': '状态未知',
      'remoteGoal.error.threadBusy': '远程 Codex 线程正被另一个 Codex 进程占用，请关闭占用该线程的应用或会话后重试。',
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
      'approval.bridgeBusy': '远程 Codex 线程正被另一个进程占用，无法接收审批请求。请关闭占用该线程的桌面应用后重试。',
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
      'toast.uploading': '正在上传本地项目：{name}',
      'toast.uploaded': '已上传到服务器：{name}',
      'toast.uploadFailed': '上传失败：{msg}',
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
      'dialog.addTitle': '添加本地项目到 {server}',
      'dialog.addIntro': '选择这台电脑上的项目文件夹。文件会上传到服务器，并在该服务器下创建一个由远程 Codex 处理的项目工作区。',
      'dialog.localPath': '本地项目文件夹',
      'dialog.localPathPlaceholder': '例如 D:\\ai_workspace\\my-project',
      'dialog.chooseFolder': '选择文件夹…',
      'dialog.picking': '正在选择文件夹…',
      'dialog.remotePath': '服务器上的目录',
      'dialog.remotePlaceholder': '例如 C:\\WorkSpace\\my-project',
      'dialog.remoteHint': '必须位于服务器的远程目录（{root}）下；默认使用本地文件夹名。',
      'dialog.upload': '上传本地项目文件到服务器',
      'dialog.overwrite': '允许使用已存在的非空远程目录（合并上传，同名文件会被覆盖）',
      'dialog.remoteExists': '服务器目录 {path} 已存在且非空。勾选“允许使用已存在的非空远程目录”后才能继续。',
      'dialog.existing': '这个本地项目已经添加到服务器；再次提交会重新上传本地文件。',
      'dialog.conflict': '服务器目录已被另一个本地项目使用：{path}',
      'dialog.chooseUnavailable': '无法打开系统文件夹选择器，请手动输入路径。',
      'dialog.invalidLocal': '请选择或输入本地项目文件夹。',
      'dialog.invalidRemote': '请填写服务器上的项目目录。',
      'dialog.cancel': '取消',
      'dialog.add': '添加项目',
      'dialog.adding': '正在上传并登记…',
      'dialog.added': '已添加项目：{name}',
      'dialog.addFailed': '添加失败：{msg}',
    }

    const en = {
      'quota.title': 'Quota left',
      'quota.primary': '5-hour quota',
      'quota.secondary': '7-day quota',
      'quota.reset': 'Refreshes',
      'quota.updated': 'Updated',
      'quota.unavailable': 'Quota unavailable',
      title: 'Codex servers',
      intro: 'Maintain remote Codex servers here. This plugin does not depend on dsh-remote: every Codex project on a server becomes its own workspace, its source folders become that workspace\'s directories, and editing the workspace name or source folders in DSH is written back to the remote Codex project. The sidebar workspace tree shows server → Codex project → sessions. The server menu\'s Refresh project workspaces action refreshes project workspaces; the project workspace context menu offers Refresh sessions, which imports interactive conversations from the Codex project folders and appends new remote visible messages to the matching DSH sessions. Continuing a conversation in DSH writes to the same Codex thread. Server rows no longer show the native + button; add a local project from the server menu\'s Add local project… action. Click the Codex glyph to open the server menu. Remote Codex goals use DSH\'s native GoalBar and can be continued, paused, edited or cleared from DSH; a remote Codex app-server executes them and DSH never creates a local Goal for them. Command, file-change and permission approvals are shown in DSH and answered back to the remote app-server.',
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
      removeNote: 'Removing a server does not delete workspaces or sessions already created; it takes effect after Save.',
      'field.name': 'Server name',
      'field.host': 'Host',
      'field.port': 'Port',
      'field.username': 'Username',
      'field.privateKeyPath': 'Private key path (optional)',
      'field.remotePath': 'Remote directory',
      'field.password': 'SSH password',
      'hint.name': 'Shown as the Codex server name in the sidebar.',
      'hint.host': 'SSH host address, or a Host alias defined in ~/.ssh/config.',
      'hint.port': 'SSH port, default 22.',
      'hint.username': 'SSH login user.',
      'hint.privateKeyPath': 'When empty, the password or the local SSH agent is used.',
      'hint.remotePath': 'Root directory containing the remote Codex projects (the projects and their source folders are read from the remote Codex project settings), for example C:\\WorkSpace.',
      'hint.password': 'Stored in DSH credential storage; leave blank to keep the current value.',
      'password.configured': '✓ Password saved',
      'password.notConfigured': 'No password saved',
      'password.clear': 'Clear password',
      'password.clearPending': 'Password will be cleared on Save',
      'password.placeholder': 'Enter a new SSH password (blank keeps the current one)',
      'menu.refreshProjects': 'Refresh project workspaces',
      'menu.refreshSessions': 'Refresh sessions',
      'menu.testSsh': 'Test SSH connection',
      'menu.openSettings': 'Server settings',
      'menu.copyServer': 'Copy server info',
      'menu.addLocalProject': 'Add local project…',
      'menu.uploadLocalProject': 'Upload local files to server',
      'menu.downloadLocalProject': 'Sync server changes to local',
      'menu.gitSync': 'Git sync',
      'turn.active': 'Running remotely',
      'turn.completed': 'Remote task completed',
      'turn.failed': 'Remote task failed',
      'turn.interrupted': 'Remote task stopped',
      'turn.activity': 'Activity and changes',
      'turn.waiting': 'Remote task needs your attention',
      'turn.interrupt': 'Stop this turn',
      'turn.stopping': 'Stop requested',
      'turn.changed': 'The turn ended or changed. Action skipped.',
      'turn.unavailable': 'Cannot reach the process running this thread.',
      'turn.approval': 'Waiting for approval',
      'turn.input': 'Waiting for input',
      'input.submit': 'Submit answers',
      'input.text': 'Enter an answer',
      'remoteGoal.status.active': 'Running remotely',
      'remoteGoal.status.paused': 'Paused',
      'remoteGoal.status.blocked': 'Blocked',
      'remoteGoal.status.usageLimited': 'Usage limited',
      'remoteGoal.status.budgetLimited': 'Budget limited',
      'remoteGoal.status.complete': 'Complete',
      'remoteGoal.status.unknown': 'Unknown',
      'remoteGoal.error.threadBusy': 'The remote Codex thread is in use by another Codex process. Close the app or conversation holding it and try again.',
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
      'approval.bridgeBusy': 'The remote Codex thread is held by another process, so approvals cannot be received. Close the desktop app holding this thread and try again.',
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
      'toast.uploading': 'Uploading local project: {name}',
      'toast.uploaded': 'Uploaded to server: {name}',
      'toast.uploadFailed': 'Upload failed: {msg}',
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
      'dialog.addTitle': 'Add local project to {server}',
      'dialog.addIntro': 'Choose a project folder on this computer. Its files are uploaded to the server, and a project workspace handled by the remote Codex is created under that server.',
      'dialog.localPath': 'Local project folder',
      'dialog.localPathPlaceholder': 'For example D:\\ai_workspace\\my-project',
      'dialog.chooseFolder': 'Choose folder…',
      'dialog.picking': 'Choosing folder…',
      'dialog.remotePath': 'Directory on the server',
      'dialog.remotePlaceholder': 'For example C:\\WorkSpace\\my-project',
      'dialog.remoteHint': 'Must be under the server remote directory ({root}); the local folder name is used by default.',
      'dialog.upload': 'Upload local project files to the server',
      'dialog.overwrite': 'Allow using an existing non-empty remote directory (merge upload; same-named files are overwritten)',
      'dialog.remoteExists': 'The server directory {path} exists and is not empty. Select the option above to continue.',
      'dialog.existing': 'This local project is already added to the server; submitting again re-uploads the local files.',
      'dialog.conflict': 'The server directory is already used by another local project: {path}',
      'dialog.chooseUnavailable': 'The system folder chooser is unavailable; type the path manually.',
      'dialog.invalidLocal': 'Choose or type a local project folder.',
      'dialog.invalidRemote': 'Enter a project directory on the server.',
      'dialog.cancel': 'Cancel',
      'dialog.add': 'Add project',
      'dialog.adding': 'Uploading and registering…',
      'dialog.added': 'Project added: {name}',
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
        display: 'flex', gap: 8, alignItems: 'flex-start',
        fontSize: 12, lineHeight: 1.6, color: 'var(--dsw-alias-label-primary)',
      },
      footer: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 },
    }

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
      }
    }

    function serverPayload(server) {
      const payload = {
        name: server.name || '',
        host: server.host || '',
        port: Number(server.port) || 22,
        username: server.username || '',
        privateKeyPath: server.privateKeyPath || '',
        remotePath: server.remotePath || '',
      }
      if (server.id) payload.id = server.id
      if (server.password) payload.password = server.password
      if (server.clearPassword) payload.clearPassword = true
      return payload
    }

    function ServerCard(props) {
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
            h('input', { style: S.input, type: 'text', value: s.name || '', spellCheck: false, autoComplete: 'off', placeholder: 'TencentCloud', onChange: (e) => update('name', e.target.value) }))),
          h('div', { style: S.col2 }, h(Field, { label: t('field.host'), hint: t('hint.host') },
            h('input', { style: S.input, type: 'text', value: s.host || '', spellCheck: false, autoComplete: 'off', placeholder: 'example.com', onChange: (e) => update('host', e.target.value) }))),
          h('div', { style: S.colPort }, h(Field, { label: t('field.port'), hint: t('hint.port') },
            h('input', { style: S.input, type: 'number', min: 1, max: 65535, value: s.port || 22, onChange: (e) => update('port', e.target.value) })))),
        h('div', { style: S.rowInline },
          h('div', { style: S.col }, h(Field, { label: t('field.username'), hint: t('hint.username') },
            h('input', { style: S.input, type: 'text', value: s.username || '', spellCheck: false, autoComplete: 'off', placeholder: 'Administrator', onChange: (e) => update('username', e.target.value) }))),
          h('div', { style: S.col2 }, h(Field, { label: t('field.privateKeyPath'), hint: t('hint.privateKeyPath') },
            h('input', { style: S.input, type: 'text', value: s.privateKeyPath || '', spellCheck: false, autoComplete: 'off', placeholder: 'C:\\Users\\you\\.ssh\\id_ed25519', onChange: (e) => update('privateKeyPath', e.target.value) })))),
        h(Field, { label: t('field.remotePath'), hint: t('hint.remotePath') },
          h('input', { style: S.input, type: 'text', value: s.remotePath || '', spellCheck: false, autoComplete: 'off', placeholder: 'C:\\WorkSpace', onChange: (e) => update('remotePath', e.target.value) })),
        h('div', { style: S.passwordRow },
          h('span', { style: S.label }, t('field.password')),
          h('div', { style: S.passwordLine },
            h('input', { style: { ...S.input, flex: '1 1 240px', width: 'auto' }, type: 'password', value: s.password || '', autoComplete: 'new-password', spellCheck: false, placeholder: t('password.placeholder'), onChange: (e) => update('password', e.target.value) }),
            s.hasPassword && !s.clearPassword ? h('button', { type: 'button', style: S.secondary, onClick: () => props.onClearPassword(i) }, t('password.clear')) : null),
          h('span', { style: s.hasPassword && !s.clearPassword ? S.ok : S.hint }, s.clearPassword ? t('password.clearPending') : (s.hasPassword ? t('password.configured') : t('password.notConfigured'))),
          h('span', { style: S.hint }, t('hint.password'))),
        h('div', { style: S.footer },
          h('button', { type: 'button', style: { ...S.secondary, opacity: s.testing || !s.host ? 0.55 : 1 }, disabled: s.testing || !s.host, onClick: () => props.onTest(i) }, s.testing ? t('testing') : t('test')),
          h('button', { type: 'button', style: S.danger, onClick: () => props.onRemove(i) }, t('remove')),
          s.testMessage ? h('span', { style: s.testMessage.kind === 'err' ? S.err : S.ok }, s.testMessage.text) : null))
    }

    function RemoteCodexSettingsPage(props) {
      const t = props.t
      const [servers, setServers] = React.useState([])
      const [loading, setLoading] = React.useState(true)
      const [loadError, setLoadError] = React.useState('')
      const [saving, setSaving] = React.useState(false)
      const [message, setMessage] = React.useState({ kind: '', text: '' })

      React.useEffect(() => {
        let alive = true
        api('GET', SERVERS_PATH).then((data) => {
          if (!alive) return
          if (typeof data.workspaceRoot === 'string') cachedWorkspaceRoot = data.workspaceRoot
          if (Array.isArray(data.workspaceIds)) cachedWorkspaceIds = data.workspaceIds
          if (Array.isArray(data.servers)) cachedServers = data.servers
          if (Array.isArray(data.localProjects)) cachedLocalProjects = data.localProjects
          if (Array.isArray(data.gitProjects)) cachedGitProjects = data.gitProjects
          setServers((data.servers || []).map(adoptServer))
          setLoading(false)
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
        setServers((previous) => [...previous, {
          id: '', name: '', host: '', port: 22, username: '', privateKeyPath: '', remotePath: '',
          password: '', hasPassword: false, clearPassword: false, testing: false, testMessage: null,
        }])
        setMessage({ kind: '', text: '' })
      }

      const remove = (index) => {
        setServers((previous) => previous.filter((_, i) => i !== index))
        setMessage({ kind: '', text: '' })
      }

      const clearPassword = (index) => {
        setServers((previous) => previous.map((server, i) => i === index
          ? { ...server, password: '', clearPassword: true }
          : server))
      }

      const test = async (index) => {
        const server = servers[index]
        if (!server) return
        setServers((previous) => previous.map((item, i) => i === index ? { ...item, testing: true, testMessage: null } : item))
        try {
          const data = await api('POST', TEST_PATH, { server: serverPayload(server), password: server.password || undefined })
          setServers((previous) => previous.map((item, i) => i === index
            ? { ...item, testing: false, testMessage: data.ok ? { kind: 'ok', text: t('testOk') } : { kind: 'err', text: t('testFailed', { msg: data.output || data.error || 'exit ' + data.exitCode }) } }
            : item))
        } catch (error) {
          setServers((previous) => previous.map((item, i) => i === index
            ? { ...item, testing: false, testMessage: { kind: 'err', text: t('testFailed', { msg: String(error && error.message ? error.message : error) }) } }
            : item))
        }
      }

      const save = async () => {
        setSaving(true)
        setMessage({ kind: '', text: '' })
        try {
          const data = await api('POST', SERVERS_PATH, { servers: servers.map(serverPayload) })
          if (typeof data.workspaceRoot === 'string') cachedWorkspaceRoot = data.workspaceRoot
          if (Array.isArray(data.workspaceIds)) cachedWorkspaceIds = data.workspaceIds
          if (Array.isArray(data.servers)) cachedServers = data.servers
          if (Array.isArray(data.localProjects)) cachedLocalProjects = data.localProjects
          if (Array.isArray(data.gitProjects)) cachedGitProjects = data.gitProjects
          setServers((data.servers || []).map(adoptServer))
          setMessage({ kind: 'ok', text: t('saved') })
          try {
            window.dispatchEvent(new CustomEvent('remote-codex-workspaces-changed'))
          } catch {}
        } catch (error) {
          setMessage({ kind: 'err', text: t('saveFailed', { msg: String(error && error.message ? error.message : error) }) })
        } finally {
          setSaving(false)
        }
      }

      if (loading) return h('div', { style: S.page }, h('h2', { style: S.h2 }, t('title')), h('p', { style: S.intro }, t('loading')))
      if (loadError) return h('div', { style: S.page }, h('h2', { style: S.h2 }, t('title')), h('p', { style: S.err }, loadError))

      return h('div', { style: S.page },
        h('h2', { style: S.h2 }, t('title')),
        h('p', { style: S.intro }, t('intro')),
        servers.length === 0
          ? h('p', { style: S.empty }, t('empty'))
          : servers.map((server, index) => h(ServerCard, {
              key: server.id || ('new-' + index),
              server,
              index,
              t,
              onUpdate: update,
              onRemove: remove,
              onTest: test,
              onClearPassword: clearPassword,
            })),
        h('div', { style: S.footer },
          h('button', { type: 'button', style: S.secondary, onClick: add }, t('add')),
          h('button', { type: 'button', style: { ...S.button, opacity: saving ? 0.55 : 1 }, disabled: saving, onClick: save }, saving ? t('saving') : t('save')),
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

    function joinRemotePath(root, name) {
      const base = String(root || '').replace(/[\\/]+$/, '')
      const leaf = String(name || '').replace(/^[\\/]+/, '')
      if (!base || !leaf) return base
      const joiner = /^[A-Za-z]:[\\/]/.test(base) || base.includes('\\') ? '\\' : '/'
      return base + joiner + leaf
    }

    function openLocalProjectDialog(server) {
      if (!server || !server.id) return
      try {
        window.dispatchEvent(new CustomEvent(LOCAL_PROJECT_DIALOG_EVENT, { detail: { server } }))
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

    async function syncLocalProjectFiles(project, direction, t) {
      if (!project) return
      const name = project.name || basenameAny(project.localPath) || project.remotePath || ''
      showRemoteCodexToast(t(direction === 'upload' ? 'toast.uploading' : 'toast.downloading', { name }), 'info')
      try {
        const data = await api('POST', LOCAL_PROJECT_SYNC_PATH, {
          serverId: project.serverId,
          localPath: project.localPath,
          remotePath: project.remotePath,
          direction,
        })
        if (!data || data.ok === false) throw new Error((data && data.error) || 'request failed')
        showRemoteCodexToast(t(direction === 'upload' ? 'toast.uploaded' : 'toast.downloaded', { name }), 'success')
        // A tar transfer may include a `.git` directory, which can change
        // whether the two folders are clones of the same repository.
        try { window.dispatchEvent(new CustomEvent('remote-codex-workspaces-changed')) } catch {}
      } catch (error) {
        const message = firstLine(error && error.message) || 'request failed'
        showRemoteCodexToast(t(direction === 'upload' ? 'toast.uploadFailed' : 'toast.downloadFailed', { msg: message }), 'error')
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
      if (server.remotePath) lines.push('Remote: ' + String(server.remotePath))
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
        // still added from the server menu's "Add local project…" action.
        return '[data-row-key="' + key + '"] > span:last-child button { display: none !important; }'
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
      const ring = 'conic-gradient(from 288deg, '
        + 'var(--dsw-alias-label-caption) 0deg ' + primaryEnd + 'deg, '
        + 'var(--dsw-alias-border-l2) ' + primaryEnd + 'deg ' + topEnd + 'deg, '
        + 'transparent ' + topEnd + 'deg ' + bottomStart + 'deg, '
        + 'var(--dsw-alias-label-caption) ' + bottomStart + 'deg ' + secondaryEnd + 'deg, '
        + 'var(--dsw-alias-border-l2) ' + secondaryEnd + 'deg ' + bottomEnd + 'deg, '
        + 'transparent ' + bottomEnd + 'deg 360deg)'
      const anyUsedUp = (primary != null && primary <= 0) || (secondary != null && secondary <= 0)
      const center = 'radial-gradient(circle at 50% 50%, '
        + (anyUsedUp ? 'var(--dsw-alias-label-tertiary)' : 'var(--dsw-alias-label-secondary)')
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
        const load = () => {
          api('GET', SERVERS_PATH).then((data) => {
            if (!alive) return
            const value = typeof data.workspaceRoot === 'string' ? data.workspaceRoot : ''
            if (value) { cachedWorkspaceRoot = value; setRoot(value) }
            if (Array.isArray(data.workspaceIds)) {
              cachedWorkspaceIds = data.workspaceIds
            }
            if (Array.isArray(data.servers)) {
              cachedServers = data.servers
              setServers(data.servers)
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
          }).catch(() => {})
        }
        const onChanged = () => { void load() }
        window.addEventListener('remote-codex-workspaces-changed', onChanged)
        void load()
        return () => {
          alive = false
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

    function MenuUploadIcon(props) {
      const size = props && props.size ? props.size : 16
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: 'M12 16V4' }),
        h('path', { d: 'M7 9l5-5 5 5' }),
        h('path', { d: 'M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3' }))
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

    function LocalProjectDialog(props) {
      const translate = props && typeof props.t === 'function' ? props.t : runtimeT
      const [request, setRequest] = React.useState(null)
      const [localPath, setLocalPath] = React.useState('')
      const [remotePath, setRemotePath] = React.useState('')
      const [remoteTouched, setRemoteTouched] = React.useState(false)
      const [upload, setUpload] = React.useState(true)
      const [overwrite, setOverwrite] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [picking, setPicking] = React.useState(false)
      const [needOverwrite, setNeedOverwrite] = React.useState(false)
      const [existing, setExisting] = React.useState(false)
      const [warning, setWarning] = React.useState('')
      const [message, setMessage] = React.useState('')

      React.useEffect(() => {
        const onOpen = (event) => {
          const server = event && event.detail && event.detail.server
          if (!server || !server.id) return
          setRequest({ server })
          setLocalPath('')
          setRemotePath('')
          setRemoteTouched(false)
          setUpload(true)
          setOverwrite(false)
          setBusy(false)
          setPicking(false)
          setNeedOverwrite(false)
          setExisting(false)
          setWarning('')
          setMessage('')
        }
        window.addEventListener(LOCAL_PROJECT_DIALOG_EVENT, onOpen)
        return () => window.removeEventListener(LOCAL_PROJECT_DIALOG_EVENT, onOpen)
      }, [])

      React.useEffect(() => {
        if (!request) return undefined
        const onKey = (event) => {
          if (event.key !== 'Escape' || busy || picking) return
          event.stopPropagation()
          setRequest(null)
        }
        window.addEventListener('keydown', onKey, true)
        return () => window.removeEventListener('keydown', onKey, true)
      }, [request, busy, picking])

      if (!request || !request.server) return null
      const server = request.server
      const root = String(server.remotePath || '')
      const computedRemote = joinRemotePath(root, basenameAny(localPath))
      const effectiveRemote = remoteTouched ? remotePath : computedRemote

      const close = () => {
        if (busy) return
        setRequest(null)
      }

      const chooseFolder = async () => {
        if (busy || picking) return
        setMessage('')
        setPicking(true)
        try {
          const ctx = runtimeCtx
          const ui = (ctx && typeof ctx.get === 'function' && ctx.get('uiWorkspace')) || (ctx && ctx.uiWorkspace)
          let picked
          if (ui && typeof ui.pickDirectory === 'function') {
            picked = await ui.pickDirectory()
          } else {
            const remote = (ctx && typeof ctx.get === 'function' && ctx.get('remote')) || (ctx && ctx.remote)
            const picker = (remote && remote.directoryPicker)
              || (ctx && typeof ctx.get === 'function' && ctx.get('remote:directoryPicker'))
            if (!picker || typeof picker.pick !== 'function') {
              setMessage(translate('dialog.chooseUnavailable'))
              return
            }
            const result = await picker.pick()
            if (result && result.ok === false) {
              throw new Error((result.error && result.error.message) || 'directory picker failed')
            }
            picked = result && result.ok === true ? result.value : result
          }
          if (typeof picked === 'string' && picked.trim()) {
            setLocalPath(picked.trim())
            setRemoteTouched(false)
            setOverwrite(false)
            setNeedOverwrite(false)
            setExisting(false)
            setWarning('')
            setMessage('')
          }
        } catch (error) {
          const text = String((error && error.message) || error || '')
          if (!/cancel/i.test(text)) setMessage(translate('dialog.chooseUnavailable'))
        } finally {
          setPicking(false)
        }
      }

      const checkProject = async () => {
        const local = localPath.trim()
        if (!local) {
          setMessage(translate('dialog.invalidLocal'))
          return undefined
        }
        const remoteValue = effectiveRemote.trim()
        if (!remoteValue) {
          setMessage(translate('dialog.invalidRemote'))
          return undefined
        }
        setMessage('')
        setWarning('')
        try {
          const data = await api('POST', LOCAL_PROJECT_CHECK_PATH, {
            serverId: server.id,
            localPath: local,
            remotePath: remoteValue,
          })
          if (!data || data.ok === false) {
            setMessage(translate('dialog.addFailed', { msg: firstLine((data && data.error) || 'request failed') }))
            return undefined
          }
          if (data.localPath && data.localPath !== localPath) setLocalPath(data.localPath)
          if (data.conflict) {
            setMessage(translate('dialog.conflict', {
              path: data.conflict.localPath || data.conflict.remotePath || '',
            }))
            setNeedOverwrite(false)
            setExisting(false)
            return data
          }
          const checked = { ...data }
          setExisting(Boolean(data.existing))
          if (data.existing && data.existing.path) {
            checked.remotePath = data.existing.path
            setRemotePath(data.existing.path)
            setRemoteTouched(true)
            setWarning(translate('dialog.existing'))
          }
          const needsOverwrite = Boolean(data.remoteExists && !data.remoteEmpty && !data.existing)
          setNeedOverwrite(needsOverwrite)
          if (!needsOverwrite) setOverwrite(false)
          if (needsOverwrite) {
            setWarning(translate('dialog.remoteExists', { path: data.remotePath || remoteValue }))
          }
          if (data.remotePath && !(data.existing && data.existing.path)) {
            setRemotePath(data.remotePath)
            setRemoteTouched(true)
          }
          return checked
        } catch (error) {
          setMessage(translate('dialog.addFailed', { msg: firstLine(error && error.message) || 'request failed' }))
          return undefined
        }
      }

      const submit = async () => {
        if (busy || picking) return
        setBusy(true)
        try {
          const checked = await checkProject()
          if (!checked || checked.conflict) return
          if (checked.remoteExists && !checked.remoteEmpty && !checked.existing && !overwrite) {
            setWarning(translate('dialog.remoteExists', { path: checked.remotePath || effectiveRemote.trim() }))
            return
          }
          const payload = {
            serverId: server.id,
            localPath: checked.localPath || localPath.trim(),
            remotePath: checked.remotePath || effectiveRemote.trim(),
            upload,
            overwrite: overwrite || Boolean(checked.existing),
          }
          const data = await api('POST', LOCAL_PROJECT_PATH, payload)
          if (!data || data.ok === false) throw new Error((data && data.error) || 'request failed')
          const added = {
            serverId: data.serverId || server.id,
            serverName: data.serverName || server.name || server.host,
            name: data.name || basenameAny(checked.localPath || localPath),
            localPath: data.localPath || checked.localPath,
            remotePath: data.remotePath || checked.remotePath,
            workspacePath: data.workspacePath,
            ...(data.git ? { git: data.git } : {}),
            ...(data.workspaceId ? { workspaceId: data.workspaceId } : {}),
          }
          cachedLocalProjects = (cachedLocalProjects || []).filter((entry) => {
            if (!entry) return false
            return !(entry.serverId === added.serverId
              && normalizeWorkspacePath(entry.localPath) === normalizeWorkspacePath(added.localPath))
          })
          cachedLocalProjects.push(added)
          setRequest(null)
          try { window.dispatchEvent(new CustomEvent('remote-codex-workspaces-changed')) } catch {}
          showRemoteCodexToast(translate('dialog.added', { name: added.name }), 'success')
          if (added.workspaceId) {
            setTimeout(() => {
              try {
                const ctx = runtimeCtx
                const ui = (ctx && typeof ctx.get === 'function' && ctx.get('uiWorkspace')) || (ctx && ctx.uiWorkspace)
                if (ui && typeof ui.startSession === 'function') ui.startSession(added.workspaceId)
              } catch {}
            }, 250)
          }
        } catch (error) {
          if (error && error.code === 'REMOTE_EXISTS') {
            setNeedOverwrite(true)
            setWarning(translate('dialog.remoteExists', { path: effectiveRemote.trim() }))
          } else {
            setMessage(translate('dialog.addFailed', { msg: firstLine(error && error.message) || 'request failed' }))
          }
        } finally {
          setBusy(false)
        }
      }

      return h('div', {
        style: D.overlay,
        onMouseDown: (event) => { if (event.target === event.currentTarget) close() },
      },
        h('div', {
          style: D.panel,
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': translate('dialog.addTitle', { server: server.name || server.host }),
        },
          h('div', { style: D.header },
            h('h2', { style: D.title }, translate('dialog.addTitle', { server: server.name || server.host })),
            h('button', {
              type: 'button',
              style: D.close,
              disabled: busy,
              onClick: close,
              'aria-label': translate('dialog.cancel'),
            }, '×')),
          h('p', { style: D.hint }, translate('dialog.addIntro')),
          h('div', { style: D.field },
            h('span', { style: D.label }, translate('dialog.localPath')),
            h('div', { style: D.row },
              h('input', {
                style: { ...S.input, flex: '1 1 auto', width: 'auto' },
                type: 'text',
                value: localPath,
                spellCheck: false,
                autoComplete: 'off',
                placeholder: translate('dialog.localPathPlaceholder'),
                autoFocus: true,
                disabled: busy || picking,
                onChange: (event) => {
                  setLocalPath(event.target.value)
                  setMessage('')
                  setWarning('')
                  setNeedOverwrite(false)
                  setExisting(false)
                  setOverwrite(false)
                },
              }),
              h('button', {
                type: 'button',
                style: { ...S.secondary, opacity: busy || picking ? 0.55 : 1 },
                disabled: busy || picking,
                onClick: () => { void chooseFolder() },
              }, picking ? translate('dialog.picking') : translate('dialog.chooseFolder')))),
          h('div', { style: D.field },
            h('span', { style: D.label }, translate('dialog.remotePath')),
            h('input', {
              style: S.input,
              type: 'text',
              value: effectiveRemote,
              spellCheck: false,
              autoComplete: 'off',
              placeholder: translate('dialog.remotePlaceholder'),
              disabled: busy || picking,
              onChange: (event) => {
                setRemotePath(event.target.value)
                setRemoteTouched(true)
                setMessage('')
                setWarning('')
                setNeedOverwrite(false)
                setExisting(false)
                setOverwrite(false)
              },
            }),
            h('span', { style: D.hint }, translate('dialog.remoteHint', { root }))),
          h('label', { style: D.checkRow },
            h('input', {
              type: 'checkbox',
              checked: upload,
              disabled: busy || picking,
              onChange: (event) => {
                setUpload(event.target.checked)
                setMessage('')
                setWarning('')
                setNeedOverwrite(false)
                setOverwrite(false)
              },
            }),
            h('span', null, translate('dialog.upload'))),
          needOverwrite ? h('label', { style: D.checkRow },
            h('input', {
              type: 'checkbox',
              checked: overwrite,
              disabled: busy || picking,
              onChange: (event) => {
                setOverwrite(event.target.checked)
                setMessage('')
              },
            }),
            h('span', null, translate('dialog.overwrite'))) : null,
          warning ? h('p', { style: D.warning }, warning) : null,
          message ? h('p', { style: D.error }, message) : null,
          h('div', { style: D.footer },
            h('button', {
              type: 'button',
              style: S.secondary,
              disabled: busy,
              onClick: close,
            }, translate('dialog.cancel')),
            h('button', {
              type: 'button',
              style: { ...S.button, opacity: busy ? 0.55 : 1 },
              disabled: busy || picking,
              onClick: () => { void submit() },
            }, busy ? translate('dialog.adding') : translate('dialog.add')))))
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
      return null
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

    function RemoteTurnControls({ sessionId, threadId, activeGoal }) {
      const [turn, setTurn] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const pending = React.useRef(false)
      const revision = React.useRef(0)
      React.useEffect(() => {
        let alive = true
        let loading = false
        let timer
        const refresh = async () => {
          if (loading || pending.current || document.hidden) return
          clearTimeout(timer)
          loading = true
          const version = revision.current
          let next = null
          try {
            const data = await api('POST', '/dsh-remote-codex/session-turn', {
              sessionId, threadId, action: 'status',
            })
            if (data?.ok && data.turnId) next = data
          } catch {
            // Imported history is still usable without a live control socket.
          }
          loading = false
          if (!alive) return
          if (version === revision.current && !pending.current) setTurn(next)
          if (next || activeGoal || version !== revision.current) timer = setTimeout(refresh, 10000)
        }
        refresh()
        window.addEventListener(SESSIONS_SYNCED_EVENT, refresh)
        window.addEventListener('focus', refresh)
        return () => {
          alive = false
          clearTimeout(timer)
          window.removeEventListener(SESSIONS_SYNCED_EVENT, refresh)
          window.removeEventListener('focus', refresh)
        }
      }, [sessionId, threadId, activeGoal, busy])
      if (!turn?.turnId) return null
      async function interrupt() {
        if (pending.current) return
        pending.current = true
        revision.current++
        setBusy(true)
        try {
          const data = await api('POST', '/dsh-remote-codex/session-turn', {
            sessionId, threadId, action: 'interrupt', turnId: turn.turnId,
          })
          if (!data.ok) throw new Error(data.error || 'Remote turn request failed.')
          setTurn(null)
          showRemoteCodexToast(runtimeT('turn.stopping'), 'info')
        } catch (error) {
          setTurn(null)
          showRemoteCodexToast(error.code === 'TURN_CHANGED' ? runtimeT('turn.changed')
            : error.code === 'THREAD_UNAVAILABLE' ? runtimeT('turn.unavailable') : error.message, 'error')
        } finally {
          pending.current = false
          setBusy(false)
        }
      }
      const status = turn.flags?.includes('waitingOnUserInput') ? 'input'
        : turn.flags?.includes('waitingOnApproval') ? 'approval' : 'active'
      return h('div', { style: { ...A.actions, alignItems: 'center' } },
        h('span', { style: A.secondaryText }, runtimeT('turn.' + status)),
        h('button', {
          type: 'button', style: A.danger, disabled: busy, onClick: interrupt,
        }, runtimeT('turn.interrupt')))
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
        let lastStatus, lastApproval
        const load = () => {
          if (loading) return
          loading = true
          api('GET', SESSION_APPROVALS_PATH + '?sessionId=' + encodeURIComponent(sessionId))
            .then((data) => {
              if (!alive) return
              const turn = data?.bridge?.turn
              const status = turn?.turnId + '/' + turn?.status
              if (lastStatus && status !== lastStatus && ['completed', 'failed', 'interrupted'].includes(turn?.status)) {
                showRemoteCodexToast(runtimeT('turn.' + turn.status), turn.status === 'failed' ? 'error' : 'info')
              }
              lastStatus = status
              const approval = data?.approvals?.[0]?.id
              if (approval && approval !== lastApproval) showRemoteCodexToast(runtimeT('turn.waiting'), 'info')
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
      const controls = h(RemoteTurnControls, { ...mapping, activeGoal, key: sessionId + '/' + mapping.threadId })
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
      const turn = approvalBridge?.turn
      if (turn?.threadId === mapping.threadId && (turn.items.length || turn.diff)) {
        approvalNodes.push(h('details', { key: turn.turnId, style: { ...A.card, maxHeight: '32vh', overflow: 'auto' } },
          h('summary', { style: { cursor: 'pointer' } }, runtimeT('turn.activity') + ' · ' + turn.items.length),
          ...turn.items.map(item => h('details', { key: item.id },
            h('summary', null, [item.status, item.label].filter(Boolean).join(' · ')),
            item.output && h('pre', { style: A.pre }, item.output))),
          turn.diff && h('pre', { style: A.pre }, turn.diff)))
      }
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
      return h(React.Fragment, null, controls, ...approvalNodes, goalElement)
    }

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, dictionaries), 'remote-codex: locale')
      const t = ctx.locale.bind(NS)
      runtimeCtx = ctx
      runtimeT = t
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
        id: 'remote-codex-local-project-dialog',
        order: 200,
        locale: NS,
      }, LocalProjectDialog)), 'remote-codex: local project dialog')
      ctx.slots.inject('contextMenu.icon', function* () {
        for (const [key, Icon] of Object.entries({
          'remote-codex.refresh': MenuRefreshIcon,
          'remote-codex.test': MenuTestIcon,
          'remote-codex.settings': MenuSettingsIcon,
          'remote-codex.copy': MenuCopyIcon,
          'remote-codex.addProject': MenuAddProjectIcon,
          'remote-codex.upload': MenuUploadIcon,
          'remote-codex.download': MenuDownloadIcon,
          'remote-codex.gitSync': MenuGitSyncIcon,
        })) yield ctx.slots.register({ name: 'contextMenu.icon', key }, Icon)
      })
      const buildServerActions = (server) => {
        const serverId = server.id
        return [
          {
            id: 'addLocalProject',
            label: t('menu.addLocalProject'),
            icon: { key: 'remote-codex.addProject' },
            run: () => openLocalProjectDialog(server),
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
              id: 'upload',
              label: t('menu.uploadLocalProject'),
              icon: { key: 'remote-codex.upload' },
              separatorBefore: true,
              run: () => { void syncLocalProjectFiles(project, 'upload', t) },
            },
            {
              id: 'download',
              label: t('menu.downloadLocalProject'),
              icon: { key: 'remote-codex.download' },
              run: () => { void syncLocalProjectFiles(project, 'download', t) },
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

    const inject = ['slots', 'sessions', 'locale', 'contextMenus']
    exports.name = '@local/dsh-remote-codex'
    exports.inject = inject
    exports.apply = apply
    return module.exports
  },
})
