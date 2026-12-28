// @local/dsh-remote-codex — browser half.
// Settings → Codex 服务器: maintain standalone remote Codex servers (no
// dsh-remote dependency, no timeout/output configuration). Also injects the
// transparent Codex glyph onto this plugin's workspace rows in the sidebar.

window.__ModuleLoader__.load({
  id: '@local/dsh-remote-codex',
  factory(require) {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const h = React.createElement

    const NS = 'remoteCodex'
    const SERVERS_PATH = '/dsh-remote-codex/servers'
    const TEST_PATH = '/dsh-remote-codex/test'

    const CODEX_LOGO_B64 = 'iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAYAAABXAvmHAAAEVklEQVR4nNWaf8xXUxzHX/d5emxNIUVPSYuNYqRmTJlGP7DWHkxr/cBmzGZFVmqmjBl/kXk2+ifK5MdarfwYpilTRibz42EYY0lISzGSRtc+9r7t7HZ/nPPcez31/uec773nnvP5/fmcc75Rv/bhHM1oCRwfNURHt9cIZSCmecRNMnDEoeUIMJlGGfg/TKYSmjShs4HdwN/AhKYWiTLCaFSD5HsD+1LPhgHbKs4bpWlrachsbnYWTPzo2RrmjdMPejUgfcPbalcA36l/MfAxcB41olcDxBs+BJYA8/X7OWA58AbwETCq4vxRQmviA3USnyUkc2TDZOAVYAHwcMV5/6M5y4mbxhrg2rpyTEs3JXobsBH4CdgDfAW8BMwq+bYdWKz+40CHQu3rwO2KXkEI1YBFkpnO73+AP4E+7pwZ+eBB4Gr97pIzXydTeig1fj1wRRMa2C7iHwHaRKhpo68TLl3ib5FffSbi39H3I4G7NOYD57tW4D7g8hB/9NXAnZLUGGCLRw5Ypv4vkvRrGeOMyM+lIRenKvQ+6eSTygzYYjuAIQVjRoggw9fAeGktDxaNJuc4s5nRJB9HDzGhdQXvnnCINxM5o4R4wzNqT8x4t9aXvhAGBhRo5ybgAUnMnNQHb6kdm/Gun9qDdTHwOzA9ozhLnO104B7C8IPaizLezfCdxJeBxSktnA98q37k9LuDkRnPzgWeqpOBTrUvKIRuVQIqc7JjgONKxgxL/V6q9lYfwkJ84BpgE3CgxCcSXAD8BfwKTC0Y19/pHy/Cnwb2N5GJrXQY6FnHWOy/Uv2dKiPSOAD85ggj8SnvOilEA3eLeKtZVnmOp8Qc2pxKNUlagwNoCtJA7NQp1v8jVQPlCai3xubN2eU4cqvqK+rWwNxUeDsLONajZjlYQHyCb5x+EPEhDFiSSmobwxeOquOMeiYEXRW+9Wagj/a3Ln6Us+1Xxflo4NqD1L5Lwwwkm4wbnRol/b5TZmbauNBz7UvVWpntYrnm2e0Rqr0YsIkMq5ULLJmlcYeTkN5TmXBmybzJxmiv86xTglqvIm9XHQyYhOcA04A3gatyxm2TSc2UeXypOJ+XxKZojIvZyhkW6S7Rs5PLGPBJGo8BC4HLVEakETvbwOcdRtqkOXv/qWJ9u5MbxqbmaVWuuRfYrGc/F9AV+eSBU4Dv1bcaf2gOA3nZ9jRtFW/AD3uBE9S3Q7BPigbXdS40W1oarOiUB8sd41RiWEV7kg4F7FTjZW1ySvcAeedCVZmIJb1kM5KHlcA5wOgKax2i1XXiqidzE6V6twZKo0Ob/FcrrhXnRaEqp2UblOzsDGheDvEvKggsqrBO1PT9wEpJ2XC/9gQLpJ33AxJdFg6jLS8KVWVigk6iXVzvnER0B5HP/UCCuCITG2q+IIzyaCnKxAkTPY2oSJA+t5Q9yURUZgU+tVBPMRH5mLDvfqAn7ovjo/GvBlHoB1UYSN8H1DFPsKb/BSpm4FoCh0kvAAAAAElFTkSuQmCC'
    const CODEX_LOGO_URL = 'data:image/png;base64,' + CODEX_LOGO_B64
    let cachedWorkspaceRoot = ''
    let cachedWorkspaceIds = []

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
      title: 'Codex 服务器',
      intro: '在这里维护远程 Codex 服务器。插件不依赖 dsh-remote：每台服务器下的 Codex 项目会各自成为一个工作区，侧栏工作区树显示 服务器 → Codex 项目 → 会话。',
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
      'hint.remotePath': '远程 Codex 项目所在的根目录（项目列表从远程 Codex 配置读取），例如 C:\\WorkSpace。',
      'hint.password': '保存在 DSH 凭据存储中；留空表示不修改。',
      'password.configured': '✓ 密码已保存',
      'password.notConfigured': '尚未保存密码',
      'password.clear': '清除密码',
      'password.clearPending': '保存后将清除密码',
      'password.placeholder': '输入新的 SSH 密码（留空不修改）',
    }

    const en = {
      title: 'Codex servers',
      intro: 'Maintain remote Codex servers here. This plugin does not depend on dsh-remote: every Codex project on a server becomes its own workspace, and the sidebar workspace tree shows server → Codex project → sessions.',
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
      'hint.remotePath': 'Root directory containing the remote Codex projects (the project list is read from the remote Codex config), for example C:\\WorkSpace.',
      'hint.password': 'Stored in DSH credential storage; leave blank to keep the current value.',
      'password.configured': '✓ Password saved',
      'password.notConfigured': 'No password saved',
      'password.clear': 'Clear password',
      'password.clearPending': 'Password will be cleared on Save',
      'password.placeholder': 'Enter a new SSH password (blank keeps the current one)',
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
          setServers((data.servers || []).map(adoptServer))
          setMessage({ kind: 'ok', text: t('saved') })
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

    function codexLogoCss(ids) {
      if (!ids.length) return ''
      const image = 'url("' + CODEX_LOGO_URL + '")'
      const mask = image + ' center / 16px 16px no-repeat'
      return ids.map((id) => {
        const key = String('workspace:' + id).replace(/\\/g, '\\\\').replace(/"/g, '\\"')
        const row = '[data-row-key="' + key + '"]'
        // Keep DSH's native folder/expand icon on the left. The transparent
        // Codex glyph is a trailing badge just before the row actions, so the
        // title stretch puts it at the right of the workspace row.
        return row + ' > span:last-child { order: 2; }\n'
          + row + '::after { content: ""; flex: none; order: 1; width: 16px; height: 20px;'
          + ' background-color: var(--dsw-alias-label-tertiary);'
          + ' -webkit-mask: ' + mask + '; mask: ' + mask + '; }'
      }).join('\n')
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
      const [apiIds, setApiIds] = React.useState(cachedWorkspaceIds)
      const fetched = React.useRef(false)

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
              setApiIds(data.workspaceIds)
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

      const idSet = new Set()
      for (const id of apiIds || []) if (id) idSet.add(id)
      const rootNorm = normalizeWorkspacePath(root)
      if (rootNorm) {
        for (const workspace of workspaces || []) {
          const item = workspace || {}
          const pathNorm = normalizeWorkspacePath(item.path)
          if (pathNorm.startsWith(rootNorm + '/')) {
            const id = item.workspaceId || item.id
            if (id) idSet.add(id)
          }
        }
      }
      const css = codexLogoCss([...idSet])
      return h(React.Fragment, null,
        css ? h('style', { key: 'codex-workspace-logo-style' }, css) : null,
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

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, dictionaries), 'remote-codex: locale')
      const t = ctx.locale.bind(NS)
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
      ctx.effect(() => ctx.slots.inject('sidebar.session.action', () => ctx.slots.register({
        name: 'sidebar.session.action',
        id: 'remote-codex-workspace-logo',
        order: 100,
      }, (props) => h(CodexLogoStyleLayer, props))), 'remote-codex: workspace logo layer')
    }

    const inject = ['slots', 'locale']
    exports.name = '@local/dsh-remote-codex'
    exports.inject = inject
    exports.apply = apply
    return module.exports
  },
})
