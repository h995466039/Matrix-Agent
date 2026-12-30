import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import {
  ChevronDown,
  CircleAlert,
  CircleCheck,
  Folder,
  KeyRound,
  LoaderCircle,
  Pencil,
  Plus,
  Plug,
  RefreshCw,
  Server,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react'
import {
  sshApi,
  sshErrorText,
  sshHostId,
  type SshAuthMode,
  type SshHost,
  type SshHostCreateInput,
  type SshHostPatchInput,
  type SshTestResult,
} from './sshApi'
import { Loading, Notice, Pill, useToolToast } from './shared'
import { useSettingsDirtySource, useSettingsGuard } from '../pages/settings/settingsGuard'
import './ssh.css'

interface HostForm {
  name: string
  address: string
  port: string
  user: string
  auth: SshAuthMode
  credentialRef: string
  dir: string
}

const EMPTY_FORM: HostForm = {
  name: '',
  address: '',
  port: '22',
  user: '',
  auth: 'agent',
  credentialRef: '',
  dir: '',
}

type FormMode = 'closed' | 'create' | 'edit'

type HostField = 'name' | 'address' | 'port' | 'user' | 'credentialRef' | 'dir'
type HostFieldErrors = Partial<Record<HostField, string>>

const HOST_FIELD_ORDER: HostField[] = [
  'name',
  'address',
  'port',
  'user',
  'credentialRef',
  'dir',
]

interface HostTestState {
  busy?: boolean
  result?: SshTestResult
  error?: string
}

function authLabel(auth: string): string {
  if (auth === 'agent') return 'SSH Agent'
  if (auth === 'key') return '受控私钥'
  if (auth === 'password') return '密码（不支持）'
  return auth || '未知认证'
}

function hasControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 32 || code === 127) return true
  }
  return false
}

function validateHostForm(form: HostForm, editing: SshHost | null): HostFieldErrors {
  const errors: HostFieldErrors = {}
  const name = form.name.trim()
  const address = form.address.trim()
  const user = form.user.trim()
  const port = Number(form.port)
  if (!name) errors.name = '请填写主机名称。'
  if (!address) errors.address = '请填写主机地址。'
  else if (/\s/.test(address)) errors.address = '地址不能包含空白字符。'
  else if (address.startsWith('-')) errors.address = '地址不能以 - 开头。'
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    errors.port = '端口必须是 1–65535 之间的整数。'
  }
  if (!user) errors.user = '请填写登录用户。'
  else if (/\s/.test(user) || user.startsWith('-')) {
    errors.user = '用户不能包含空白或以 - 开头。'
  }
  if (form.auth === 'key') {
    if (!form.credentialRef.trim() && !(editing && editing.credentialConfigured)) {
      errors.credentialRef = '私钥认证必须填写受控私钥路径（例如 ~/.ssh/id_ed25519）。'
    }
  }
  const dir = form.dir.trim()
  if (dir && !/^(?:\/|~(?:\/|\\|$)|[A-Za-z]:[\\/])/.test(dir)) {
    errors.dir = '默认目录必须是绝对路径（/、~/ 或盘符开头）。'
  } else if (dir && hasControlChars(dir)) {
    errors.dir = '默认目录不能包含控制字符。'
  }
  return errors
}

export default function SshSettings() {
  const toast = useToolToast()
  const { guard } = useSettingsGuard()

  const [hosts, setHosts] = useState<SshHost[]>([])
  const [loaded, setLoaded] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [formMode, setFormMode] = useState<FormMode>('closed')
  const [editing, setEditing] = useState<SshHost | null>(null)
  const [form, setForm] = useState<HostForm>(EMPTY_FORM)
  const [formError, setFormError] = useState<string | null>(null)
  const [fieldErrors, setFieldErrors] = useState<HostFieldErrors>({})
  const [formDirty, setFormDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [recentHostId, setRecentHostId] = useState<string | null>(null)
  useSettingsDirtySource('ssh-host-editor', 'SSH 主机编辑', formDirty)

  const [tests, setTests] = useState<Record<string, HostTestState>>({})
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [deleteError, setDeleteError] = useState<{ hostId: string; message: string } | null>(null)
  const deleteButtonsRef = useRef(new Map<string, HTMLButtonElement>())
  const hostRowsRef = useRef(new Map<string, HTMLElement>())
  const fieldRefs = useRef<Partial<Record<HostField, HTMLInputElement | null>>>({})
  const addHostButtonRef = useRef<HTMLButtonElement>(null)
  const formErrorRef = useRef<HTMLDivElement>(null)
  const restoreDeleteFocus = useRef<string | null>(null)
  const pendingFocusRef = useRef<{ hostId: string | null; waitForClosedForm: boolean } | null>(
    null,
  )
  const recentHostTimerRef = useRef<number | null>(null)
  const requestSeq = useRef(0)

  useEffect(() => {
    if (confirmDeleteId || !restoreDeleteFocus.current) return
    const hostId = restoreDeleteFocus.current
    restoreDeleteFocus.current = null
    deleteButtonsRef.current.get(hostId)?.focus({ preventScroll: true })
  }, [confirmDeleteId])

  useEffect(() => {
    const pending = pendingFocusRef.current
    if (!pending || (pending.waitForClosedForm && formMode !== 'closed')) return
    const target = pending.hostId
      ? hostRowsRef.current.get(pending.hostId)
      : addHostButtonRef.current
    if (!target) return
    pendingFocusRef.current = null
    target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    target.focus({ preventScroll: true })
  }, [formMode, hosts])

  useEffect(
    () => () => {
      if (recentHostTimerRef.current != null) {
        window.clearTimeout(recentHostTimerRef.current)
      }
    },
    [],
  )

  const loadHosts = useCallback(
    async (announce = true): Promise<void> => {
      const seq = ++requestSeq.current
      setLoading(true)
      try {
        const res = await sshApi.listSshHosts()
        if (seq !== requestSeq.current) return
        setHosts(Array.isArray(res.items) ? res.items : [])
        setLoaded(true)
        setError(null)
      } catch (err) {
        if (seq !== requestSeq.current) return
        const message = sshErrorText(err)
        setError(message)
        if (announce) toast.error('无法读取 SSH 主机', message)
      } finally {
        if (seq === requestSeq.current) setLoading(false)
      }
    },
    [toast],
  )

  useEffect(() => {
    void loadHosts()
    return () => {
      requestSeq.current += 1
    }
  }, [loadHosts])

  const discardGuardOptions = {
    title: '放弃未保存的更改？',
    confirmLabel: '放弃更改',
  }

  const markRecentHost = (hostId: string | null) => {
    if (recentHostTimerRef.current != null) {
      window.clearTimeout(recentHostTimerRef.current)
      recentHostTimerRef.current = null
    }
    setRecentHostId(hostId)
    if (!hostId) return
    recentHostTimerRef.current = window.setTimeout(() => {
      recentHostTimerRef.current = null
      setRecentHostId((current) => (current === hostId ? null : current))
    }, 1800)
  }

  const patchForm = (patch: Partial<HostForm>) => {
    setFormDirty(true)
    setForm((prev) => ({ ...prev, ...patch }))
    setFieldErrors((prev) => {
      let changed = false
      const next = { ...prev }
      for (const key of Object.keys(patch)) {
        if (key in next) {
          delete next[key as HostField]
          changed = true
        }
      }
      if (patch.auth === 'agent' && next.credentialRef) {
        delete next.credentialRef
        changed = true
      }
      return changed ? next : prev
    })
  }

  const openCreate = () => {
    setEditing(null)
    setForm(EMPTY_FORM)
    setFormError(null)
    setFieldErrors({})
    setFormDirty(false)
    setFormMode((mode) => (mode === 'create' ? 'closed' : 'create'))
  }

  const openEdit = (host: SshHost) => {
    setEditing(host)
    setForm({
      name: host.name,
      address: host.address,
      port: String(host.port),
      user: host.user,
      auth: host.auth === 'key' ? 'key' : 'agent',
      credentialRef: '',
      dir: host.dir ?? '',
    })
    setFormError(null)
    setFieldErrors({})
    setFormDirty(false)
    setFormMode('edit')
    setConfirmDeleteId(null)
  }

  const closeForm = () => {
    setFormMode('closed')
    setEditing(null)
    setFormError(null)
    setFieldErrors({})
    setFormDirty(false)
    setForm(EMPTY_FORM)
  }

  const requestCloseForm = () => {
    guard(closeForm, discardGuardOptions)
  }

  const toggleCreateForm = () => {
    if (formMode === 'create') {
      requestCloseForm()
      return
    }
    guard(openCreate, discardGuardOptions)
  }

  const startEditHost = (host: SshHost) => {
    guard(() => openEdit(host), discardGuardOptions)
  }

  const submitHost = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (saving) return
    const invalid = validateHostForm(form, formMode === 'edit' ? editing : null)
    const firstInvalid = HOST_FIELD_ORDER.find((field) => invalid[field])
    if (firstInvalid) {
      setFieldErrors(invalid)
      setFormError(null)
      window.requestAnimationFrame(() => {
        const target = fieldRefs.current[firstInvalid]
        if (!target) return
        target.scrollIntoView({ block: 'center', inline: 'nearest' })
        target.focus({ preventScroll: true })
      })
      return
    }
    const name = form.name.trim()
    const address = form.address.trim()
    const user = form.user.trim()
    const port = Number(form.port)
    const dir = form.dir.trim()
    const credentialRef = form.credentialRef.trim()
    setSaving(true)
    setFormError(null)
    setFieldErrors({})
    try {
      let savedHostId = ''
      if (formMode === 'edit' && editing) {
        const hostId = sshHostId(editing)
        savedHostId = hostId
        const body: SshHostPatchInput = {
          expectedVersion: editing.version,
          name,
          address,
          port,
          user,
          auth: form.auth,
          dir: dir ? dir : null,
        }
        if (form.auth === 'key' && credentialRef) body.credentialRef = credentialRef
        const updated = await sshApi.updateSshHost(hostId, body)
        setHosts((prev) => prev.map((host) => (sshHostId(host) === hostId ? updated : host)))
        setTests((prev) => {
          const next = { ...prev }
          delete next[hostId]
          return next
        })
        toast.success('已保存 SSH 主机', `${updated.name} · ${updated.user}@${updated.address}:${updated.port}`)
      } else {
        const body: SshHostCreateInput = {
          name,
          address,
          port,
          user,
          auth: form.auth,
          ...(form.auth === 'key' ? { credentialRef } : {}),
          ...(dir ? { dir } : {}),
        }
        const created = await sshApi.createSshHost(body)
        savedHostId = sshHostId(created)
        setHosts((prev) => [created, ...prev.filter((host) => sshHostId(host) !== sshHostId(created))])
        setLoaded(true)
        setError(null)
        toast.success('已添加 SSH 主机', `${created.name} · ${created.user}@${created.address}:${created.port}`)
      }
      pendingFocusRef.current = { hostId: savedHostId, waitForClosedForm: true }
      markRecentHost(savedHostId)
      closeForm()
    } catch (err) {
      const message = sshErrorText(err)
      setFormError(message)
      toast.error(formMode === 'edit' ? '保存 SSH 主机失败' : '添加 SSH 主机失败', message)
      window.requestAnimationFrame(() => formErrorRef.current?.focus({ preventScroll: true }))
    } finally {
      setSaving(false)
    }
  }

  const testHost = async (host: SshHost) => {
    const hostId = sshHostId(host)
    if (tests[hostId]?.busy) return
    setTests((prev) => ({ ...prev, [hostId]: { ...prev[hostId], busy: true, error: undefined } }))
    try {
      const result = await sshApi.testSshHost(hostId, host.version)
      setTests((prev) => ({ ...prev, [hostId]: { ...prev[hostId], busy: false, result, error: undefined } }))
      if (result.state === 'ok') {
        if (result.fingerprint) {
          setHosts((prev) =>
            prev.map((entry) =>
              sshHostId(entry) === hostId ? { ...entry, fingerprint: result.fingerprint } : entry,
            ),
          )
        }
        toast.success(
          'SSH 连接检查通过',
          `${host.name} · ${result.latencyMs}ms${result.fingerprint ? ` · ${result.fingerprint}` : ''}`,
        )
      } else if (result.state === 'blocked') {
        toast.warn('SSH 连接已阻断', result.reason ?? '主机指纹校验未通过。')
      } else {
        toast.error('SSH 连接检查失败', result.reason ?? '无法连接远程主机。')
      }
    } catch (err) {
      const message = sshErrorText(err)
      setTests((prev) => ({ ...prev, [hostId]: { busy: false, error: message } }))
      toast.error('SSH 连接检查失败', message)
    }
  }

  const cancelDelete = (hostId: string) => {
    if (deletingId === hostId) return
    restoreDeleteFocus.current = hostId
    setConfirmDeleteId(null)
    setDeleteError(null)
  }

  const requestDelete = (host: SshHost) => {
    const hostId = sshHostId(host)
    setDeleteError(null)
    setConfirmDeleteId(hostId)
  }

  const deleteHost = async (host: SshHost) => {
    const hostId = sshHostId(host)
    if (deletingId) return
    const hostIndex = hosts.findIndex((entry) => sshHostId(entry) === hostId)
    const neighbor = hostIndex >= 0 ? hosts[hostIndex + 1] ?? hosts[hostIndex - 1] ?? null : null
    const neighborId = neighbor ? sshHostId(neighbor) : null
    setDeletingId(hostId)
    setDeleteError(null)
    try {
      await sshApi.deleteSshHost(hostId, host.version)
      setHosts((prev) => prev.filter((entry) => sshHostId(entry) !== hostId))
      setTests((prev) => {
        const next = { ...prev }
        delete next[hostId]
        return next
      })
      setConfirmDeleteId(null)
      if (editing && sshHostId(editing) === hostId) closeForm()
      pendingFocusRef.current = { hostId: neighborId, waitForClosedForm: false }
      markRecentHost(neighborId)
      toast.success('已删除 SSH 主机', host.name)
    } catch (err) {
      const message = sshErrorText(err)
      setDeleteError({ hostId, message })
      toast.error('删除 SSH 主机失败', message)
    } finally {
      setDeletingId(null)
    }
  }

  const submitDisabled = saving
  const editingKeyConfigured = formMode === 'edit' && Boolean(editing?.credentialConfigured)
  const formTitle = formMode === 'edit' ? `编辑 SSH 主机 · ${editing?.name ?? ''}` : '添加 SSH 主机'

  return (
    <section className="mt-settings" aria-labelledby="mt-ssh-title">
      <div className="mt-settings__head">
        <div className="mt-settings__heading">
          <h3 id="mt-ssh-title">
            <Server size={15} aria-hidden="true" /> SSH 主机
          </h3>
          <small>
            管理全局 SSH 主机配置，使用系统 OpenSSH 客户端（ssh.exe / PATH ssh）进行连接检查、远程命令与会话。
          </small>
        </div>
        <div className="mt-row">
          <button
            type="button"
            className="mt-btn"
            onClick={() => void loadHosts(true)}
            disabled={loading || saving}
          >
            <RefreshCw size={14} className={loading ? 'mt-spin' : undefined} aria-hidden="true" /> 刷新
          </button>
          <button
            ref={addHostButtonRef}
            type="button"
            className="mt-btn mt-primary"
            onClick={toggleCreateForm}
            aria-expanded={formMode === 'create'}
            disabled={saving}
          >
            <Plus size={14} aria-hidden="true" /> {formMode === 'create' ? '收起表单' : '添加主机'}
          </button>
        </div>
      </div>

      <details className="ssh-guide">
        <summary className="ssh-guide__summary">
          <strong>安全与认证说明</strong>
          <span>严格主机校验 · 仅支持系统 ssh-agent 或受控私钥路径</span>
          <ChevronDown size={14} className="ssh-guide__chevron" aria-hidden="true" />
        </summary>
        <div className="ssh-notes" aria-label="SSH 安全与认证说明">
          <Notice tone="info">
            <div className="ssh-note-stack">
              <strong>使用系统 OpenSSH 客户端</strong>
              <span>
                连接检查固定使用 <code>StrictHostKeyChecking=yes</code>、<code>BatchMode=yes</code> 与
                <code> -F</code> 隔离的空配置，只信任受控 <code>known_hosts</code>（默认{' '}
                <code>~/.ssh/known_hosts</code>，可用 <code>STUDIO_SSH_KNOWN_HOSTS</code> 指定），不会自动接受未知主机密钥，也不会关闭校验。
              </span>
            </div>
          </Notice>
          <Notice tone="info">
            <div className="ssh-note-stack">
              <strong>认证与已知主机</strong>
              <span>
                仅支持系统 <strong>ssh-agent</strong> 或<strong>受控私钥路径</strong>（默认仅允许{' '}
                <code>~/.ssh</code> 内的文件，可用 <code>STUDIO_SSH_KEY_DIRS</code> 增加允许目录），不支持保存或使用明文密码。
                首次连接检查成功后会把 <code>known_hosts</code> 中的 SHA256 指纹固定到主机；后续指纹变化会阻断连接。请先在受控{' '}
                <code>known_hosts</code> 中确认目标主机密钥（例如由管理员核验后写入），本界面不会自动信任新密钥。
              </span>
            </div>
          </Notice>
          <Notice tone="info">
            <div className="ssh-note-stack">
              <strong>远程工作区边界与写保护</strong>
              <span>
                远程文件浏览、编辑与 Git 工作树操作只允许在主机的<strong>默认目录</strong>或显式提供的<strong>项目根目录</strong>内进行；
                相对路径会拒绝 <code>.</code>、<code>..</code>、绝对路径与符号链接逃逸。文件写入使用临时文件原子替换（UTF-8 文本、大小受限、
                内容经 stdin/base64 分块传输），编辑保存会携带已读取的 <code>SHA-256</code> 进行冲突校验。工作树移除必须显式二次确认，
                不会自动使用 <code>--force</code> 或清理脏工作树；删除仍有活动会话/转发的主机也会被阻止。
              </span>
            </div>
          </Notice>
        </div>
      </details>

      {formMode !== 'closed' ? (
        <form className="mt-host-form" onSubmit={(event) => void submitHost(event)} noValidate>
          <div className="mt-card__head">
            <h4 className="mt-title">
              {formMode === 'edit' ? (
                <Pencil size={14} aria-hidden="true" />
              ) : (
                <Plus size={14} aria-hidden="true" />
              )}{' '}
              {formTitle}
              {formDirty ? <span className="pp-unsaved-pill">未保存</span> : null}
            </h4>
            <span className="mt-grow" />
            {formMode === 'edit' && editing ? (
              <Pill tone="neutral">v{editing.version}</Pill>
            ) : null}
            <button
              type="button"
              className="mt-icon-btn"
              onClick={requestCloseForm}
              aria-label="关闭表单"
              title="关闭表单"
              disabled={saving}
            >
              <X size={15} aria-hidden="true" />
            </button>
          </div>
          <div className="mt-form">
            <label className="mt-field" data-invalid={fieldErrors.name ? 'true' : undefined}>
              <small>名称 *</small>
              <input
                ref={(node) => {
                  fieldRefs.current.name = node
                }}
                className="mt-input"
                value={form.name}
                onChange={(event) => patchForm({ name: event.target.value })}
                placeholder="例如 prod"
                maxLength={100}
                aria-label="主机名称"
                aria-invalid={fieldErrors.name ? true : undefined}
                aria-describedby={fieldErrors.name ? 'ssh-field-name-error' : undefined}
                disabled={saving}
                autoComplete="off"
              />
              {fieldErrors.name ? (
                <small className="ssh-field-error" id="ssh-field-name-error" role="alert">
                  {fieldErrors.name}
                </small>
              ) : null}
            </label>
            <label className="mt-field" data-invalid={fieldErrors.address ? 'true' : undefined}>
              <small>地址 *</small>
              <input
                ref={(node) => {
                  fieldRefs.current.address = node
                }}
                className="mt-input"
                value={form.address}
                onChange={(event) => patchForm({ address: event.target.value })}
                placeholder="例如 10.0.0.10 或 host.example.com"
                maxLength={255}
                aria-label="主机地址"
                aria-invalid={fieldErrors.address ? true : undefined}
                aria-describedby={fieldErrors.address ? 'ssh-field-address-error' : undefined}
                disabled={saving}
                autoComplete="off"
                spellCheck={false}
              />
              {fieldErrors.address ? (
                <small className="ssh-field-error" id="ssh-field-address-error" role="alert">
                  {fieldErrors.address}
                </small>
              ) : null}
            </label>
            <label className="mt-field" data-invalid={fieldErrors.port ? 'true' : undefined}>
              <small>端口</small>
              <input
                ref={(node) => {
                  fieldRefs.current.port = node
                }}
                className="mt-input"
                value={form.port}
                onChange={(event) => patchForm({ port: event.target.value })}
                placeholder="22"
                inputMode="numeric"
                aria-label="端口"
                aria-invalid={fieldErrors.port ? true : undefined}
                aria-describedby={fieldErrors.port ? 'ssh-field-port-error' : undefined}
                disabled={saving}
                autoComplete="off"
              />
              {fieldErrors.port ? (
                <small className="ssh-field-error" id="ssh-field-port-error" role="alert">
                  {fieldErrors.port}
                </small>
              ) : null}
            </label>
            <label className="mt-field" data-invalid={fieldErrors.user ? 'true' : undefined}>
              <small>用户 *</small>
              <input
                ref={(node) => {
                  fieldRefs.current.user = node
                }}
                className="mt-input"
                value={form.user}
                onChange={(event) => patchForm({ user: event.target.value })}
                placeholder="例如 deploy"
                maxLength={128}
                aria-label="登录用户"
                aria-invalid={fieldErrors.user ? true : undefined}
                aria-describedby={fieldErrors.user ? 'ssh-field-user-error' : undefined}
                disabled={saving}
                autoComplete="off"
                spellCheck={false}
              />
              {fieldErrors.user ? (
                <small className="ssh-field-error" id="ssh-field-user-error" role="alert">
                  {fieldErrors.user}
                </small>
              ) : null}
            </label>
            <label className="mt-field">
              <small>认证方式</small>
              <select
                className="mt-select"
                value={form.auth}
                onChange={(event) =>
                  patchForm({
                    auth: event.target.value as SshAuthMode,
                    ...(event.target.value === 'agent' ? { credentialRef: '' } : {}),
                  })
                }
                aria-label="认证方式"
                disabled={saving}
              >
                <option value="agent">SSH Agent（系统 ssh-agent）</option>
                <option value="key">受控私钥路径</option>
              </select>
            </label>
            <label className="mt-field" data-invalid={fieldErrors.dir ? 'true' : undefined}>
              <small>默认目录（可选）</small>
              <input
                ref={(node) => {
                  fieldRefs.current.dir = node
                }}
                className="mt-input"
                value={form.dir}
                onChange={(event) => patchForm({ dir: event.target.value })}
                placeholder="例如 /srv/app 或 ~/app"
                maxLength={500}
                aria-label="默认目录"
                aria-invalid={fieldErrors.dir ? true : undefined}
                aria-describedby={
                  fieldErrors.dir ? 'ssh-field-dir-error ssh-field-dir-hint' : 'ssh-field-dir-hint'
                }
                disabled={saving}
                autoComplete="off"
                spellCheck={false}
              />
              {fieldErrors.dir ? (
                <small className="ssh-field-error" id="ssh-field-dir-error" role="alert">
                  {fieldErrors.dir}
                </small>
              ) : null}
              <small className="ssh-field-hint" id="ssh-field-dir-hint">
                远程文件与工作树操作的受控根目录；必须是绝对路径（/、~/ 或盘符开头）。留空时调用远程文件 API 必须显式传入项目根目录。
              </small>
            </label>
            {form.auth === 'key' ? (
              <label
                className="mt-field mt-field--wide"
                data-invalid={fieldErrors.credentialRef ? 'true' : undefined}
              >
                <small>受控私钥路径 *{formMode === 'edit' ? '（留空保持当前路径）' : ''}</small>
                <input
                  ref={(node) => {
                    fieldRefs.current.credentialRef = node
                  }}
                  className="mt-input"
                  value={form.credentialRef}
                  onChange={(event) => patchForm({ credentialRef: event.target.value })}
                  placeholder={
                    formMode === 'edit' && editingKeyConfigured
                      ? '已配置受控私钥；留空保持当前路径'
                      : '~/.ssh/id_ed25519 或允许目录内的绝对路径'
                  }
                  maxLength={512}
                  aria-label="受控私钥路径"
                  aria-invalid={fieldErrors.credentialRef ? true : undefined}
                  aria-describedby={
                    fieldErrors.credentialRef
                      ? 'ssh-field-credential-error ssh-field-credential-hint'
                      : 'ssh-field-credential-hint'
                  }
                  disabled={saving}
                  autoComplete="off"
                  spellCheck={false}
                />
                {fieldErrors.credentialRef ? (
                  <small
                    className="ssh-field-error"
                    id="ssh-field-credential-error"
                    role="alert"
                  >
                    {fieldErrors.credentialRef}
                  </small>
                ) : null}
                <small className="ssh-field-hint" id="ssh-field-credential-hint">
                  仅允许 ~/.ssh 或 STUDIO_SSH_KEY_DIRS 配置目录内的文件（同目录受控校验，拒绝软链接逃逸）；后端只校验文件，不回显路径或私钥内容。
                </small>
              </label>
            ) : null}
          </div>
          <div className="ssh-form-hint">
            <KeyRound size={13} aria-hidden="true" />
            <span>
              不支持密码认证：请使用系统 ssh-agent（例如 <code>ssh-add</code> 加载密钥）或受控私钥路径。密码字段不会保存或被接受。
            </span>
          </div>
          {formError ? (
            <div
              ref={formErrorRef}
              className="ssh-form-error-focus"
              tabIndex={-1}
              aria-label="保存 SSH 主机失败"
            >
              <Notice tone="error">{formError}</Notice>
            </div>
          ) : null}
          <div className="mt-form__actions">
            <button
              type="button"
              className="mt-btn"
              onClick={() => {
                if (formMode === 'edit' && editing) openEdit(editing)
                else {
                  setForm(EMPTY_FORM)
                  setFormDirty(false)
                }
                setFormError(null)
                setFieldErrors({})
              }}
              disabled={saving}
            >
              重置
            </button>
            <button type="button" className="mt-btn" onClick={requestCloseForm} disabled={saving}>
              取消
            </button>
            <button type="submit" className="mt-btn mt-primary" disabled={submitDisabled}>
              {saving ? (
                <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
              ) : formMode === 'edit' ? (
                <ShieldCheck size={14} aria-hidden="true" />
              ) : (
                <Plus size={14} aria-hidden="true" />
              )}
              {formMode === 'edit' ? '保存修改' : '保存主机'}
            </button>
          </div>
        </form>
      ) : null}

      {error && !loaded ? (
        <Notice
          tone="error"
          action={
            <button type="button" className="mt-btn" onClick={() => void loadHosts(true)} disabled={loading}>
              重试
            </button>
          }
        >
          {error}
        </Notice>
      ) : !loaded && loading ? (
        <Loading label="正在加载 SSH 主机…" />
      ) : hosts.length === 0 ? (
        <div className="mt-empty mt-empty--card">
          <span className="mt-empty__icon">
            <Server size={20} aria-hidden="true" />
          </span>
          <strong>还没有 SSH 主机</strong>
          <span>
            点击「添加主机」录入地址、用户与认证方式。保存后可检查连接并按固定指纹确认受控 known_hosts 中的主机密钥。
          </span>
        </div>
      ) : (
        <div className="mt-hosts">
          {error ? <Notice tone="error">{error}</Notice> : null}
          {hosts.map((host) => {
            const hostId = sshHostId(host)
            const test = tests[hostId]
            const unsupported = host.supported === false || host.auth === 'password'
            const deleting = deletingId === hostId
            const confirming = confirmDeleteId === hostId
            const result = test?.result
            return (
              <article
                key={hostId}
                className="mt-host ssh-host"
                ref={(node) => {
                  if (node) hostRowsRef.current.set(hostId, node)
                  else hostRowsRef.current.delete(hostId)
                }}
                tabIndex={-1}
                data-ssh-state={result?.state ?? 'untested'}
                data-recent={recentHostId === hostId ? 'true' : undefined}
                aria-busy={deleting || undefined}
                aria-label={`SSH 主机 ${host.name}，${host.user}@${host.address}:${host.port}`}
                onKeyDown={(event) => {
                  if (!confirming || event.key !== 'Escape') return
                  event.preventDefault()
                  event.stopPropagation()
                  cancelDelete(hostId)
                }}
              >
                <div className="mt-host__head">
                  <span className="mt-host__badge">
                    <Server size={15} aria-hidden="true" />
                  </span>
                  <div className="mt-host__id">
                    <strong>{host.name}</strong>
                    <code className="mt-host__addr">
                      {host.user}@{host.address}:{host.port}
                    </code>
                  </div>
                  <span className="mt-grow" />
                  <Pill tone={unsupported ? 'danger' : 'neutral'}>{authLabel(host.auth)}</Pill>
                  <Pill tone="blue">v{host.version}</Pill>
                  <button
                    type="button"
                    className="mt-btn"
                    disabled={Boolean(test?.busy) || saving || deleting}
                    onClick={() => void testHost(host)}
                    title="使用系统 ssh（StrictHostKeyChecking=yes、BatchMode=yes）检查受控 known_hosts 中已确认的主机"
                  >
                    {test?.busy ? (
                      <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
                    ) : (
                      <Plug size={14} aria-hidden="true" />
                    )}
                    {test?.busy ? '检查中…' : '检查连接'}
                  </button>
                  <button
                    type="button"
                    className="mt-btn"
                    disabled={saving || deleting}
                    onClick={() => startEditHost(host)}
                    aria-label={`编辑 SSH 主机 ${host.name}`}
                  >
                    <Pencil size={14} aria-hidden="true" /> 编辑
                  </button>
                  <button
                    type="button"
                    ref={(node) => {
                      if (node) deleteButtonsRef.current.set(hostId, node)
                      else deleteButtonsRef.current.delete(hostId)
                    }}
                    className={`mt-btn${confirming ? '' : ' mt-btn-danger'}`}
                    disabled={saving || deleting}
                    onClick={() => (confirming ? cancelDelete(hostId) : requestDelete(host))}
                    aria-label={confirming ? `取消删除 SSH 主机 ${host.name}` : `删除 SSH 主机 ${host.name}`}
                    aria-expanded={confirming}
                    aria-controls={`ssh-delete-confirm-${hostId}`}
                    title={
                      confirming
                        ? '取消移除，返回原主机操作'
                        : '删除主机（有活动会话/端口转发时会被阻止）'
                    }
                  >
                    {confirming ? (
                      <X size={14} aria-hidden="true" />
                    ) : (
                      <Trash2 size={14} aria-hidden="true" />
                    )}
                    {confirming ? '取消' : '删除'}
                  </button>
                </div>
                {confirming ? (
                  <div
                    id={`ssh-delete-confirm-${hostId}`}
                    className="ssh-delete-confirm"
                    role="group"
                    aria-label={`确认移除 SSH 主机 ${host.name}`}
                  >
                    <div className="ssh-delete-confirm__copy">
                      <CircleAlert size={14} aria-hidden="true" />
                      <span>
                        <strong>移除 {host.name} 的本地配置？</strong>
                        <small>
                          仅删除本地保存的主机配置，不会改动远端主机、SSH 密钥或 known_hosts；有活动会话或端口转发时服务端会阻止删除。
                        </small>
                      </span>
                    </div>
                    {deleteError?.hostId === hostId ? (
                      <p className="ssh-delete-confirm__error" role="alert">
                        删除失败，主机配置仍保留：{deleteError.message}
                      </p>
                    ) : null}
                    <div className="ssh-delete-confirm__actions">
                      <button
                        type="button"
                        className="mt-btn mt-btn-danger"
                        onClick={() => void deleteHost(host)}
                        disabled={Boolean(deleting)}
                        aria-label={
                          deleteError?.hostId === hostId
                            ? `重试删除 SSH 主机 ${host.name}`
                            : `确认移除 SSH 主机 ${host.name}`
                        }
                      >
                        {deleting ? (
                          <LoaderCircle className="mt-spin" size={14} aria-hidden="true" />
                        ) : (
                          <Trash2 size={14} aria-hidden="true" />
                        )}
                        {deleting
                          ? '删除中…'
                          : deleteError?.hostId === hostId
                            ? '重试移除'
                            : '确认移除'}
                      </button>
                    </div>
                  </div>
                ) : null}
                <div className="mt-host__facts">
                  <span className="mt-fact">
                    <ShieldCheck size={13} aria-hidden="true" />
                    {host.fingerprint ? (
                      <span>
                        已固定指纹 <code>{host.fingerprint}</code>
                      </span>
                    ) : (
                      <span className="mt-muted">尚未固定指纹（首次检查成功后写入）</span>
                    )}
                  </span>
                  <span className="mt-fact">
                    <KeyRound size={13} aria-hidden="true" />
                    {unsupported ? (
                      <span>该主机使用了不受支持的认证；请编辑为 ssh-agent 或受控私钥路径</span>
                    ) : host.auth === 'agent' ? (
                      <span>系统 ssh-agent</span>
                    ) : host.credentialConfigured ? (
                      <span>受控私钥已配置（路径不回显）</span>
                    ) : (
                      <span className="mt-muted">未配置受控私钥路径</span>
                    )}
                  </span>
                  {host.dir ? (
                    <span className="mt-fact">
                      <Folder size={13} aria-hidden="true" />
                      <span>
                        默认目录（受控根） <code>{host.dir}</code>
                      </span>
                    </span>
                  ) : (
                    <span className="mt-fact mt-muted">
                      <Folder size={13} aria-hidden="true" />
                      <span>未设置默认目录（远程文件/工作树需显式项目根目录）</span>
                    </span>
                  )}
                  <span className="mt-fact mt-muted">ID {hostId}</span>
                </div>
                {test?.error ? (
                  <div className="ssh-test-result is-error" role="alert">
                    <CircleAlert size={14} aria-hidden="true" />
                    <span>检查请求失败：{test.error}</span>
                  </div>
                ) : result ? (
                  <div
                    className={`ssh-test-result is-${
                      result.state === 'ok' ? 'ok' : result.state === 'blocked' ? 'warn' : 'error'
                    }`}
                    role={result.state === 'ok' ? 'status' : 'alert'}
                  >
                    {result.state === 'ok' ? (
                      <CircleCheck size={14} aria-hidden="true" />
                    ) : (
                      <CircleAlert size={14} aria-hidden="true" />
                    )}
                    <div className="ssh-test-result__body">
                      <strong>
                        {result.state === 'ok'
                          ? '连接检查通过'
                          : result.state === 'blocked'
                            ? '连接已阻断'
                            : '连接检查失败'}
                        {' · '}
                        {result.latencyMs}ms
                      </strong>
                      {result.fingerprint ? (
                        <span>
                          指纹 <code>{result.fingerprint}</code>
                          {result.observedFingerprint && result.observedFingerprint !== result.fingerprint
                            ? ` · 观察到 ${result.observedFingerprint}`
                            : ''}
                        </span>
                      ) : result.observedFingerprint ? (
                        <span>
                          观察到指纹 <code>{result.observedFingerprint}</code>
                        </span>
                      ) : null}
                      {result.reason ? <span>{result.reason}</span> : null}
                    </div>
                  </div>
                ) : null}
              </article>
            )
          })}
        </div>
      )}
    </section>
  )
}
