// @local/dsh-remote-codex — browser half.
// Settings → 远程 Codex 主机: configure the SSH host, Codex command, timeout
// and output limits, save the SSH password to DSH's credential store, and
// test the connection.
//
// Module format: one classic script registering a lazy-CJS factory with the
// page's module loader (window.__ModuleLoader__.load). React comes from the
// browser module table via require('react'); no UI-primitives package is
// imported, so all styling is inline with host theme tokens.

window.__ModuleLoader__.load({
  id: '@local/dsh-remote-codex',
  factory(require) {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const h = React.createElement
    const ReactDOM = require('react-dom')

    const NS = 'remoteCodex'
    const PAGE_PATH = '/dsh-remote-codex/config'
    const PASSWORD_PATH = '/dsh-remote-codex/password'
    const TEST_PATH = '/dsh-remote-codex/test'

    const zh = {
      title: '远程 Codex 主机',
      intro: '配置通过本机 OpenSSH 访问的远程主机。密码保存在 DSH 凭据存储中，不会写进配置文件，也不会回显到页面。',
      loading: '正在读取配置…',
      loadFailed: '读取配置失败：{msg}',
      'group.host': '主机与登录',
      'group.runtime': '远程运行',
      'group.limits': '超时与输出',
      'field.host': '主机地址',
      'field.port': '端口',
      'field.username': '用户名',
      'field.password': 'SSH 密码',
      'field.privateKeyPath': '私钥路径（可选）',
      'field.command': '远程 Codex 命令',
      'field.remoteCwd': '远程工作目录',
      'field.approvalMode': '审批模式',
      'field.timeoutMs': '超时（毫秒）',
      'field.maxOutputChars': '最大输出字符数',
      'hint.host': '留空则不启用远程 Codex。',
      'hint.port': 'SSH 端口，默认 22。',
      'hint.username': 'SSH 登录用户名。',
      'hint.password': '保存在 DSH 凭据存储中；留空表示不修改。',
      'hint.privateKeyPath': '可选；不填则使用密码或本机 SSH agent。',
      'hint.command': '远程主机上 Codex CLI 可执行文件路径。',
      'hint.remoteCwd': 'Codex 执行的默认工作目录。',
      'hint.approvalMode': '传给 codex exec 的非交互审批标志。',
      'hint.timeoutMs': '单次远程执行的超时时间。',
      'hint.maxOutputChars': '返回给 Agent 的 stdout/stderr 上限。',
      'password.configured': '✓ 密码已保存（由 DSH 凭据存储提供）',
      'password.notConfigured': '尚未保存密码；将使用本机 SSH 密钥或 agent。',
      'password.clear': '清除已保存密码',
      'password.placeholder': '输入新的 SSH 密码（留空则不修改）',
      'password.save': '保存密码',
      'password.saving': '保存中…',
      'password.saved': '密码已保存。',
      'password.cleared': '密码已清除。',
      'password.failed': '密码保存失败：{msg}',
      'composer.title': '远程 Codex 运行选项',
      'composer.trigger': 'Codex · {mode}',
      'composer.loading': 'Codex 加载中…',
      'composer.save': '保存',
      'composer.saving': '保存中…',
      'composer.cancel': '取消',
      'composer.saveFailed': '保存失败：{msg}',
      'composer.loadFailed': '读取失败：{msg}',
      'mode.label': '审批模式',
      'mode.default': '默认（不传标志）',
      'mode.approve': '自动审批（approve-for-me）',
      'mode.full': '完全权限（绕过审批与沙箱）',
      'mode.short.default': '默认',
      'mode.short.approve': '自动审批',
      'mode.short.full': '完全权限',
      'settings.runMoved': '远程 Codex 命令、远程工作目录和审批模式已移到对话输入区的 Codex 选项，可在每次对话中选择。',
      save: '保存配置',
      saving: '保存中…',
      saved: '配置已保存。',
      saveFailed: '保存失败：{msg}',
      test: '测试连接',
      testing: '测试中…',
      testOk: '连接成功。',
      testFailed: '连接失败（退出码 {code}）：{msg}',
      reset: '重置',
      'approval.default': 'dangerously-bypass-approvals-and-sandbox',
      'approval.approve': 'approve-for-me',
      'approval.none': '不传标志',
    }
    const en = {
      title: 'Remote Codex host',
      intro: 'Configure the remote host reached through the local OpenSSH client. The SSH password is stored in DSH credential storage, never in configuration or echoed back to the page.',
      loading: 'Loading configuration…',
      loadFailed: 'Failed to load configuration: {msg}',
      'group.host': 'Host and login',
      'group.runtime': 'Remote runtime',
      'group.limits': 'Timeout and output',
      'field.host': 'Host address',
      'field.port': 'Port',
      'field.username': 'Username',
      'field.password': 'SSH password',
      'field.privateKeyPath': 'Private key path (optional)',
      'field.command': 'Remote Codex command',
      'field.remoteCwd': 'Remote working directory',
      'field.approvalMode': 'Approval mode',
      'field.timeoutMs': 'Timeout (ms)',
      'field.maxOutputChars': 'Max output characters',
      'hint.host': 'Empty disables remote Codex.',
      'hint.port': 'SSH port, default 22.',
      'hint.username': 'SSH login user.',
      'hint.password': 'Stored in DSH credential storage; leave blank to keep the current value.',
      'hint.privateKeyPath': 'Optional; otherwise password or the local SSH agent is used.',
      'hint.command': 'Path to the Codex CLI executable on the remote host.',
      'hint.remoteCwd': 'Default working directory for Codex.',
      'hint.approvalMode': 'Non-interactive approval flag passed to codex exec.',
      'hint.timeoutMs': 'Maximum duration of one remote run.',
      'hint.maxOutputChars': 'Cap for stdout/stderr returned to the agent.',
      'password.configured': '✓ Password saved (held by the DSH credential store)',
      'password.notConfigured': 'No password saved; the local SSH key or agent is used.',
      'password.clear': 'Clear saved password',
      'password.placeholder': 'Enter a new SSH password (blank keeps the current one)',
      'password.save': 'Save password',
      'password.saving': 'Saving…',
      'password.saved': 'Password saved.',
      'password.cleared': 'Password cleared.',
      'password.failed': 'Failed to save password: {msg}',
      'composer.title': 'Remote Codex options',
      'composer.trigger': 'Codex · {mode}',
      'composer.loading': 'Codex loading…',
      'composer.save': 'Save',
      'composer.saving': 'Saving…',
      'composer.cancel': 'Cancel',
      'composer.saveFailed': 'Save failed: {msg}',
      'composer.loadFailed': 'Load failed: {msg}',
      'mode.label': 'Approval mode',
      'mode.default': 'Default (no flag)',
      'mode.approve': 'Auto approve (approve-for-me)',
      'mode.full': 'Full access (bypass approvals and sandbox)',
      'mode.short.default': 'Default',
      'mode.short.approve': 'Auto approve',
      'mode.short.full': 'Full access',
      'settings.runMoved': 'The remote Codex command, working directory and approval mode moved to the Codex control in the composer, where they are chosen per conversation.',
      save: 'Save configuration',
      saving: 'Saving…',
      saved: 'Configuration saved.',
      saveFailed: 'Save failed: {msg}',
      test: 'Test connection',
      testing: 'Testing…',
      testOk: 'Connection succeeded.',
      testFailed: 'Connection failed (exit {code}): {msg}',
      reset: 'Reset',
      'approval.default': 'dangerously-bypass-approvals-and-sandbox',
      'approval.approve': 'approve-for-me',
      'approval.none': 'No flag',
    }
    const dictionaries = { zh, en, ja: en, es: en, fr: en, de: en, ru: en, pt: en }

    const S = {
      page: { maxWidth: 760, color: 'var(--dsw-alias-label-primary, inherit)', display: 'flex', flexDirection: 'column', gap: 14 },
      h2: { margin: 0, fontSize: 18, fontWeight: 600 },
      intro: { margin: 0, fontSize: 13, lineHeight: 1.6, color: 'var(--dsw-alias-label-secondary, #666)' },
      section: { display: 'flex', flexDirection: 'column', gap: 12, padding: '14px 16px', border: '.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,.25))', borderRadius: 8 },
      legend: { margin: 0, fontSize: 14, fontWeight: 600 },
      row: { display: 'flex', flexDirection: 'column', gap: 5 },
      label: { fontSize: 13, fontWeight: 500 },
      hint: { fontSize: 12, lineHeight: 1.5, color: 'var(--dsw-alias-label-secondary, #666)' },
      input: { font: 'inherit', fontSize: 13, padding: '7px 9px', borderRadius: 6, border: '.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,.35))', background: 'transparent', color: 'inherit', width: '100%', boxSizing: 'border-box' },
      rowInline: { display: 'flex', gap: 12, flexWrap: 'wrap' },
      col: { flex: '1 1 200px', display: 'flex', flexDirection: 'column', gap: 5 },
      footer: { display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' },
      button: { font: 'inherit', fontSize: 13, padding: '7px 18px', borderRadius: 6, border: 'none', cursor: 'pointer', background: 'var(--dsw-alias-brand-primary, #3b6ef5)', color: '#fff' },
      secondary: { font: 'inherit', fontSize: 13, padding: '7px 14px', borderRadius: 6, cursor: 'pointer', border: '.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,.35))', background: 'transparent', color: 'inherit' },
      msg: { fontSize: 12, color: 'var(--dsw-alias-label-secondary, #666)' },
      ok: { fontSize: 12, color: 'var(--dsw-alias-state-success-primary, #2e9e5b)' },
      err: { fontSize: 12, color: 'var(--dsw-alias-state-error-primary, #d14343)' },
      trigger: { font: 'inherit', fontSize: 13, padding: '0 6px', borderRadius: 6, border: 'none', background: 'transparent', color: 'var(--dsw-alias-label-secondary, #666)', cursor: 'pointer', height: 28, display: 'inline-flex', alignItems: 'center' },
      triggerLabel: { whiteSpace: 'nowrap' },
      popover: { position: 'fixed', zIndex: 10000, width: 320, maxWidth: 'calc(100vw - 16px)', display: 'flex', flexDirection: 'column', gap: 8, padding: 12, borderRadius: 10, border: '.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,.35))', background: 'var(--dsw-alias-bg-overlay, #fff)', color: 'var(--dsw-alias-label-primary, inherit)', boxShadow: '0 8px 24px rgba(0, 0, 0, .18)', boxSizing: 'border-box' },
      popoverTitle: { fontSize: 13, fontWeight: 600 },
      popoverFooter: { display: 'flex', alignItems: 'center', gap: 8, marginTop: 4 },
      fieldLabel: { fontSize: 12, fontWeight: 500, color: 'var(--dsw-alias-label-secondary, #666)' },
      optionList: { display: 'flex', flexDirection: 'column', gap: 4 },
      option: { font: 'inherit', fontSize: 13, textAlign: 'left', padding: '7px 9px', borderRadius: 6, border: '.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,.25))', background: 'transparent', color: 'inherit', cursor: 'pointer' },
      optionActive: { background: 'var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.15))', borderColor: 'var(--dsw-alias-brand-primary, #3b6ef5)' },
    }

    const DEFAULTS = {
      host: '', port: 22, username: '', privateKeyPath: '',
      timeoutMs: 600000, maxOutputChars: 24000,
    }

    function apiPath(path) {
      if (typeof window !== 'undefined' && window.location && window.location.protocol === 'dsh-app:') return '/api' + path
      const base = typeof document !== 'undefined' ? document.baseURI : ''
      if (!base) return path
      try {
        const baseUrl = new URL(base)
        if (baseUrl.protocol !== 'http:' && baseUrl.protocol !== 'https:') return path
        return new URL('.', baseUrl).pathname + path.replace(/^\/+/, '')
      } catch { return path }
    }

    async function api(method, path, body) {
      const opts = { method, credentials: 'same-origin', headers: {} }
      if (body !== undefined) {
        opts.headers['content-type'] = 'application/json'
        opts.body = JSON.stringify(body)
      }
      const res = await fetch(apiPath(path), opts)
      const data = await res.json().catch(() => ({}))
      if (!res.ok || data.ok === false) {
        const error = new Error(data.error || ('HTTP ' + res.status))
        error.code = data.code
        throw error
      }
      return data
    }

    function Field(props) {
      const { id, label, hint, children } = props
      return h('div', { style: S.row },
        h('label', { style: S.label, htmlFor: id }, label),
        children,
        hint ? h('span', { style: S.hint }, hint) : null)
    }

    function RemoteCodexSettingsPage(props) {
      const t = props.t
      const [loading, setLoading] = React.useState(true)
      const [loadError, setLoadError] = React.useState('')
      const [draft, setDraft] = React.useState(() => ({ ...DEFAULTS }))
      const [password, setPassword] = React.useState({ configured: false, writable: true })
      const [passwordInput, setPasswordInput] = React.useState('')
      const [saving, setSaving] = React.useState(false)
      const [savingPassword, setSavingPassword] = React.useState(false)
      const [testing, setTesting] = React.useState(false)
      const [configMsg, setConfigMsg] = React.useState({ kind: '', text: '' })
      const [passwordMsg, setPasswordMsg] = React.useState({ kind: '', text: '' })
      const [testMsg, setTestMsg] = React.useState({ kind: '', text: '' })

      const load = React.useCallback(async () => {
        setLoading(true)
        setLoadError('')
        try {
          const data = await api('GET', PAGE_PATH)
          setDraft({ ...DEFAULTS, ...(data.config || {}) })
          setPassword(data.password || { configured: false, writable: true })
        } catch (error) {
          setLoadError(t('loadFailed', { msg: String(error?.message || error) }))
        } finally {
          setLoading(false)
        }
      }, [t])

      React.useEffect(() => { load() }, [load])

      const setField = (key, value) => {
        setDraft((prev) => ({ ...prev, [key]: value }))
        setConfigMsg({ kind: '', text: '' })
      }

      const onSave = async () => {
        setSaving(true)
        setConfigMsg({ kind: '', text: '' })
        try {
          const config = {
            ...draft,
            port: Number(draft.port) || 22,
            timeoutMs: Number(draft.timeoutMs) || 600000,
            maxOutputChars: Number(draft.maxOutputChars) || 24000,
          }
          const data = await api('POST', PAGE_PATH, { config })
          setDraft({ ...DEFAULTS, ...(data.config || {}) })
          setConfigMsg({ kind: 'ok', text: t('saved') })
        } catch (error) {
          setConfigMsg({ kind: 'err', text: t('saveFailed', { msg: String(error?.message || error) }) })
        } finally {
          setSaving(false)
        }
      }

      const onSavePassword = async () => {
        setSavingPassword(true)
        setPasswordMsg({ kind: '', text: '' })
        try {
          const data = await api('POST', PASSWORD_PATH, { password: passwordInput })
          setPassword(data.password || { configured: true, writable: true })
          setPasswordInput('')
          setPasswordMsg({ kind: 'ok', text: t('password.saved') })
        } catch (error) {
          setPasswordMsg({ kind: 'err', text: t('password.failed', { msg: String(error?.message || error) }) })
        } finally {
          setSavingPassword(false)
        }
      }

      const onClearPassword = async () => {
        setSavingPassword(true)
        setPasswordMsg({ kind: '', text: '' })
        try {
          const data = await api('POST', PASSWORD_PATH, { password: '' })
          setPassword(data.password || { configured: false, writable: true })
          setPasswordInput('')
          setPasswordMsg({ kind: 'ok', text: t('password.cleared') })
        } catch (error) {
          setPasswordMsg({ kind: 'err', text: t('password.failed', { msg: String(error?.message || error) }) })
        } finally {
          setSavingPassword(false)
        }
      }

      const onTest = async () => {
        setTesting(true)
        setTestMsg({ kind: '', text: '' })
        try {
          const data = await api('POST', TEST_PATH)
          if (data.ok) setTestMsg({ kind: 'ok', text: t('testOk') + (data.output ? ' ' + data.output : '') })
          else setTestMsg({ kind: 'err', text: t('testFailed', { code: data.exitCode ?? '-', msg: data.output || data.error || '' }) })
        } catch (error) {
          setTestMsg({ kind: 'err', text: t('testFailed', { code: '-', msg: String(error?.message || error) }) })
        } finally {
          setTesting(false)
        }
      }

      const onReset = () => {
        setDraft((prev) => ({ ...DEFAULTS, host: prev.host, port: prev.port, username: prev.username, password: prev.password }))
        setConfigMsg({ kind: '', text: '' })
      }

      if (loading) return h('div', { style: S.page }, h('h2', { style: S.h2 }, t('title')), h('p', { style: S.intro }, t('loading')))
      if (loadError) return h('div', { style: S.page }, h('h2', { style: S.h2 }, t('title')), h('p', { style: S.err }, loadError))

      return h('div', { style: S.page },
        h('h2', { style: S.h2 }, t('title')),
        h('p', { style: S.intro }, t('intro')),
        h('p', { style: S.hint }, t('settings.runMoved')),

        h('section', { style: S.section },
          h('h3', { style: S.legend }, t('group.host')),
          h('div', { style: S.rowInline },
            h('div', { style: S.col },
              h(Field, { id: 'remote-codex-host', label: t('field.host'), hint: t('hint.host') },
                h('input', { id: 'remote-codex-host', style: S.input, type: 'text', value: draft.host, spellCheck: false, autoComplete: 'off', placeholder: 'example.com', onChange: (e) => setField('host', e.target.value) }))),
            h('div', { style: { flex: '0 0 110px', display: 'flex', flexDirection: 'column', gap: 5 } },
              h(Field, { id: 'remote-codex-port', label: t('field.port'), hint: t('hint.port') },
                h('input', { id: 'remote-codex-port', style: S.input, type: 'number', min: 1, max: 65535, value: draft.port, onChange: (e) => setField('port', e.target.value) })))),
          h(Field, { id: 'remote-codex-username', label: t('field.username'), hint: t('hint.username') },
            h('input', { id: 'remote-codex-username', style: S.input, type: 'text', value: draft.username, spellCheck: false, autoComplete: 'off', placeholder: 'user', onChange: (e) => setField('username', e.target.value) })),
          h(Field, { id: 'remote-codex-privateKeyPath', label: t('field.privateKeyPath'), hint: t('hint.privateKeyPath') },
            h('input', { id: 'remote-codex-privateKeyPath', style: S.input, type: 'text', value: draft.privateKeyPath, spellCheck: false, autoComplete: 'off', placeholder: 'C:\\Users\\you\\.ssh\\id_ed25519', onChange: (e) => setField('privateKeyPath', e.target.value) })),
          h('div', { style: S.row },
            h('span', { style: password.configured ? S.ok : S.hint }, password.configured ? t('password.configured') : t('password.notConfigured')),
            h('input', { style: S.input, type: 'password', value: passwordInput, autoComplete: 'new-password', spellCheck: false, placeholder: t('password.placeholder'), onChange: (e) => { setPasswordInput(e.target.value); setPasswordMsg({ kind: '', text: '' }) } }),
            h('div', { style: S.footer },
              h('button', { type: 'button', style: { ...S.button, opacity: savingPassword || !passwordInput ? 0.55 : 1 }, disabled: savingPassword || !passwordInput, onClick: onSavePassword }, savingPassword ? t('password.saving') : t('password.save')),
              password.configured ? h('button', { type: 'button', style: { ...S.secondary, opacity: savingPassword ? 0.55 : 1 }, disabled: savingPassword, onClick: onClearPassword }, t('password.clear')) : null,
              passwordMsg.text ? h('span', { style: passwordMsg.kind === 'err' ? S.err : S.ok }, passwordMsg.text) : null))),

        h('section', { style: S.section },
          h('h3', { style: S.legend }, t('group.limits')),
          h('div', { style: S.rowInline },
            h('div', { style: S.col },
              h(Field, { id: 'remote-codex-timeout', label: t('field.timeoutMs'), hint: t('hint.timeoutMs') },
                h('input', { id: 'remote-codex-timeout', style: S.input, type: 'number', min: 1000, step: 1000, value: draft.timeoutMs, onChange: (e) => setField('timeoutMs', e.target.value) }))),
            h('div', { style: S.col },
              h(Field, { id: 'remote-codex-maxOutput', label: t('field.maxOutputChars'), hint: t('hint.maxOutputChars') },
                h('input', { id: 'remote-codex-maxOutput', style: S.input, type: 'number', min: 1000, step: 1000, value: draft.maxOutputChars, onChange: (e) => setField('maxOutputChars', e.target.value) }))))),

        h('div', { style: S.footer },
          h('button', { type: 'button', style: { ...S.button, opacity: saving ? 0.55 : 1 }, disabled: saving, onClick: onSave }, saving ? t('saving') : t('save')),
          h('button', { type: 'button', style: { ...S.secondary, opacity: testing ? 0.55 : 1 }, disabled: testing, onClick: onTest }, testing ? t('testing') : t('test')),
          h('button', { type: 'button', style: S.secondary, onClick: onReset }, t('reset')),
          configMsg.text ? h('span', { style: configMsg.kind === 'err' ? S.err : S.ok }, configMsg.text) : null,
          testMsg.text ? h('span', { style: testMsg.kind === 'err' ? S.err : S.ok }, testMsg.text) : null))
    }

    const RUN_MODES = [
      { value: '', key: 'mode.default', shortKey: 'mode.short.default' },
      { value: '--approve-for-me', key: 'mode.approve', shortKey: 'mode.short.approve' },
      { value: '--dangerously-bypass-approvals-and-sandbox', key: 'mode.full', shortKey: 'mode.short.full' },
    ]

    function RemoteCodexRunControl(props) {
      const t = props.t
      const sessionId = props.sessionId
      const [options, setOptions] = React.useState(null)
      const [draft, setDraft] = React.useState(null)
      const [loadError, setLoadError] = React.useState('')
      const [open, setOpen] = React.useState(false)
      const [saving, setSaving] = React.useState(false)
      const [saveError, setSaveError] = React.useState('')
      const [position, setPosition] = React.useState(null)
      const triggerRef = React.useRef(null)
      const menuRef = React.useRef(null)

      const load = React.useCallback(() => {
        if (!sessionId) return
        setLoadError('')
        api('GET', '/dsh-remote-codex/session-options?sessionId=' + encodeURIComponent(sessionId))
          .then((data) => {
            setOptions(data.options)
            setDraft(data.options)
          })
          .catch((error) => setLoadError(String(error?.message || error)))
      }, [sessionId])

      React.useEffect(() => {
        setOpen(false)
        setOptions(null)
        setDraft(null)
        load()
      }, [load])

      React.useEffect(() => {
        if (!open) return
        const onPointer = (event) => {
          if (triggerRef.current && triggerRef.current.contains(event.target)) return
          if (menuRef.current && menuRef.current.contains(event.target)) return
          setOpen(false)
        }
        const onKey = (event) => {
          if (event.key === 'Escape') {
            setOpen(false)
            if (triggerRef.current) triggerRef.current.focus()
          }
        }
        document.addEventListener('pointerdown', onPointer, true)
        document.addEventListener('keydown', onKey, true)
        return () => {
          document.removeEventListener('pointerdown', onPointer, true)
          document.removeEventListener('keydown', onKey, true)
        }
      }, [open])

      if (!sessionId) return null

      const currentMode = options ? (options.approvalMode || '') : ''
      const current = RUN_MODES.find((mode) => mode.value === currentMode) || RUN_MODES[0]
      const label = options ? t('composer.trigger', { mode: t(current.shortKey) }) : t('composer.loading')

      const toggle = () => {
        if (open) {
          setOpen(false)
          return
        }
        const rect = triggerRef.current ? triggerRef.current.getBoundingClientRect() : null
        if (rect) {
          setPosition({
            left: Math.max(8, Math.min(rect.left, (window.innerWidth || 1024) - 340)),
            bottom: Math.max(8, (window.innerHeight || 768) - rect.top + 8),
          })
        }
        setDraft(options || null)
        setSaveError('')
        setOpen(true)
        if (!options) load()
      }

      const save = async () => {
        if (!draft || !sessionId) return
        setSaving(true)
        setSaveError('')
        try {
          const data = await api('POST', '/dsh-remote-codex/session-options', { sessionId, options: draft })
          setOptions(data.options)
          setDraft(data.options)
          setOpen(false)
        } catch (error) {
          setSaveError(t('composer.saveFailed', { msg: String(error?.message || error) }))
        } finally {
          setSaving(false)
        }
      }

      const change = (key, value) => setDraft((prev) => ({
        ...(prev || { command: 'codex', remoteCwd: '', approvalMode: '' }),
        [key]: value,
      }))

      const popover = open ? ReactDOM.createPortal(
        h('div', {
          ref: menuRef,
          role: 'dialog',
          'aria-label': t('composer.title'),
          style: { ...S.popover, left: (position && position.left) || 8, bottom: (position && position.bottom) || 8 },
        },
          h('div', { style: S.popoverTitle }, t('composer.title')),
          h('div', { style: S.fieldLabel }, t('mode.label')),
          h('div', { style: S.optionList }, RUN_MODES.map((mode) => h('button', {
            key: mode.value || 'default',
            type: 'button',
            role: 'radio',
            'aria-checked': (draft && (draft.approvalMode || '')) === mode.value,
            style: { ...S.option, ...(draft && (draft.approvalMode || '') === mode.value ? S.optionActive : {}) },
            onClick: () => change('approvalMode', mode.value),
          }, t(mode.key)))),
          h('label', { style: S.fieldLabel }, t('field.command')),
          h('input', {
            style: S.input,
            type: 'text',
            value: draft ? draft.command : '',
            spellCheck: false,
            autoComplete: 'off',
            placeholder: 'codex',
            onChange: (event) => change('command', event.target.value),
          }),
          h('label', { style: S.fieldLabel }, t('field.remoteCwd')),
          h('input', {
            style: S.input,
            type: 'text',
            value: draft ? draft.remoteCwd : '',
            spellCheck: false,
            autoComplete: 'off',
            placeholder: t('hint.remoteCwd'),
            onChange: (event) => change('remoteCwd', event.target.value),
          }),
          loadError ? h('div', { style: S.err }, t('composer.loadFailed', { msg: loadError })) : null,
          saveError ? h('div', { style: S.err }, saveError) : null,
          h('div', { style: S.popoverFooter },
            h('button', {
              type: 'button',
              style: { ...S.button, opacity: saving || !draft ? 0.55 : 1 },
              disabled: saving || !draft,
              onClick: save,
            }, saving ? t('composer.saving') : t('composer.save')),
            h('button', { type: 'button', style: S.secondary, onClick: () => setOpen(false) }, t('composer.cancel')))),
        document.body
      ) : null

      return h(React.Fragment, null,
        h('button', {
          ref: triggerRef,
          type: 'button',
          style: S.trigger,
          'aria-haspopup': 'dialog',
          'aria-expanded': open,
          title: t('composer.title') + (loadError ? ' — ' + t('composer.loadFailed', { msg: loadError }) : ''),
          onClick: toggle,
        }, h('span', { style: S.triggerLabel }, label)),
        popover)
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
      ctx.effect(() => ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
        name: 'conversation.input.left',
        id: 'remote-codex-mode',
        order: 10,
        label: () => t('composer.title'),
      }, (props) => h(RemoteCodexRunControl, { ...props, t }))), 'remote-codex: composer run options')
    }

    const inject = ['slots', 'locale']
    exports.name = '@local/dsh-remote-codex'
    exports.inject = inject
    exports.apply = apply
    return module.exports
  },
})
