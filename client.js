// @local/dsh-remote-codex — browser half.
// Settings → Codex 服务器: maintain standalone remote Codex servers (no
// dsh-remote dependency, no timeout/output configuration). Also injects the
// Codex workspace logo onto this plugin's workspace rows in the sidebar.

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

    const CODEX_LOGO_B64 = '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'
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
      intro: '在这里维护远程 Codex 服务器。插件不依赖 dsh-remote：每个服务器会创建一个独立的 Codex 子工作区，会话在该服务器上运行 Codex。',
      workspaceTreeHint: '保存后，请在侧栏工作区的“视图选项 → 分组方式”中选择“工作区树”，即可看到 Codex → 服务器 → 会话的三级结构。',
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
      'hint.remotePath': 'Codex 的远程工作目录，例如 C:\\WorkSpace。',
      'hint.password': '保存在 DSH 凭据存储中；留空表示不修改。',
      'password.configured': '✓ 密码已保存',
      'password.notConfigured': '尚未保存密码',
      'password.clear': '清除密码',
      'password.clearPending': '保存后将清除密码',
      'password.placeholder': '输入新的 SSH 密码（留空不修改）',
    }

    const en = {
      title: 'Codex servers',
      intro: 'Maintain remote Codex servers here. This plugin does not depend on dsh-remote: each server gets its own Codex child workspace, and conversations run Codex on that server.',
      workspaceTreeHint: 'After saving, open View options → Group by in the workspace area and choose Workspace Tree to see the Codex → server → sessions hierarchy.',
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
      'hint.remotePath': 'Remote Codex working directory, for example C:\\WorkSpace.',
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
        h('p', { style: S.hint }, t('workspaceTreeHint')),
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
      return ids.map((id) => {
        const key = String('workspace:' + id).replace(/\\/g, '\\\\').replace(/"/g, '\\"')
        const selector = '[data-row-key="' + key + '"] > span:first-child'
        return selector + ' > svg { display: none !important; }\n'
          + selector + ' { background-image: ' + image + '; background-size: 16px 16px; background-position: center; background-repeat: no-repeat; }'
      }).join('\n')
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
          if (pathNorm === rootNorm || pathNorm.startsWith(rootNorm + '/')) {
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



