import { useCallback, useEffect, useId, useState } from 'react'
import type { FormEvent } from 'react'
import { p2Api, p2ErrorText, t } from './p2Api'
import type { SshHost, SshTestResult } from './p2Api'
import { ErrorNotice, Field, Hint, LoadingLine, Notice, useAction, useNotify } from './p2Shared'
import type { P2SectionProps } from './p2Shared'

/* -------------------------------------------------------------------------- */
/* SSH hosts, connections & forwards                                          */
/* -------------------------------------------------------------------------- */

function sshHostId(host: SshHost): string {
  return host.hostId ?? host.id
}

interface LocalForward {
  forwardId: string
  localPort: number
  remotePort: number
  state: string
  localHost?: string
}

export function P2SshSection({ locale, conversationId, projectId, onChanged }: P2SectionProps) {
  const notify = useNotify(onChanged)
  const action = useAction(locale)
  const radioName = useId()
  const [hosts, setHosts] = useState<SshHost[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [selectedHostId, setSelectedHostId] = useState('')
  const [name, setName] = useState('')
  const [address, setAddress] = useState('')
  const [port, setPort] = useState('22')
  const [user, setUser] = useState('')
  const [tests, setTests] = useState<Record<string, SshTestResult>>({})
  const [fingerprint, setFingerprint] = useState('')
  const [connection, setConnection] = useState<{
    connectionId: string
    hostId: string
    state: string
  } | null>(null)
  const [forwards, setForwards] = useState<LocalForward[]>([])
  const [localPort, setLocalPort] = useState('8080')
  const [remotePort, setRemotePort] = useState('80')
  const busy = action.busy !== ''

  const loadHosts = useCallback(
    async (quiet = false) => {
      if (!quiet) setLoading(true)
      try {
        const result = await p2Api.listSshHosts()
        const list = Array.isArray(result.items) ? result.items : []
        setHosts(list)
        setSelectedHostId((prev) =>
          list.some((host) => sshHostId(host) === prev) ? prev : list[0] ? sshHostId(list[0]) : '',
        )
        setLoadError('')
      } catch (caught) {
        setLoadError(p2ErrorText(caught, locale))
      } finally {
        if (!quiet) setLoading(false)
      }
    },
    [locale],
  )

  useEffect(() => {
    void loadHosts()
  }, [loadHosts])

  const selectedHost = hosts.find((host) => sshHostId(host) === selectedHostId) ?? null

  useEffect(() => {
    const host = hosts.find((entry) => sshHostId(entry) === selectedHostId) ?? null
    const tested = selectedHostId ? tests[selectedHostId] : undefined
    setFingerprint(host?.fingerprint ?? tested?.fingerprint ?? '')
    setConnection(null)
    setForwards([])
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedHostId])

  const submitHost = (event: FormEvent) => {
    event.preventDefault()
    const hostName = name.trim()
    const hostAddress = address.trim()
    const hostUser = user.trim()
    const hostPort = Number(port)
    if (!hostName || !hostAddress || !hostUser) {
      action.setError(t(locale, '请填写主机名称、地址与用户。', 'Host name, address and user are required.'))
      return
    }
    if (!Number.isInteger(hostPort) || hostPort < 1 || hostPort > 65535) {
      action.setError(t(locale, 'port 必须是 1–65535 的整数。', 'port must be an integer between 1 and 65535.'))
      return
    }
    void action.run('create-host', async () => {
      const host = await p2Api.createSshHost({
        name: hostName,
        address: hostAddress,
        port: hostPort,
        user: hostUser,
        auth: 'agent',
      })
      setName('')
      setAddress('')
      setPort('22')
      setUser('')
      const id = sshHostId(host)
      setSelectedHostId(id)
      await loadHosts(true)
      notify()
      return t(locale, `已添加 SSH 主机 ${host.name}（${id}）。`, `SSH host ${host.name} added (${id}).`)
    })
  }

  const testHost = (host: SshHost) => {
    const id = sshHostId(host)
    void action.run(`test-${id}`, async () => {
      const result = await p2Api.testSshHost(id, host.version)
      setTests((prev) => ({ ...prev, [id]: result }))
      setHosts((prev) =>
        prev.map((entry) =>
          sshHostId(entry) === id ? { ...entry, fingerprint: result.fingerprint } : entry,
        ),
      )
      if (id === selectedHostId) setFingerprint(result.fingerprint)
      return t(
        locale,
        `检查连接 ${host.name}：${result.state}${result.latencyMs !== undefined ? `，${result.latencyMs}ms` : ''}${result.reason ? `，${result.reason}` : ''}。`,
        `Connection check ${host.name}: ${result.state}${result.latencyMs !== undefined ? `, ${result.latencyMs}ms` : ''}${result.reason ? `, ${result.reason}` : ''}.`,
      )
    })
  }

  const connect = () => {
    const project = projectId.trim()
    if (!project) {
      action.setError(t(locale, 'SSH 连接需要项目范围，请先在顶部选择项目。', 'SSH connections need a project scope; select one at the top.'))
      return
    }
    if (!selectedHost) {
      action.setError(t(locale, '请先选择 SSH 主机。', 'Select an SSH host first.'))
      return
    }
    const hostId = sshHostId(selectedHost)
    const expectedFingerprint = (
      fingerprint.trim() ||
      tests[hostId]?.fingerprint ||
      selectedHost.fingerprint ||
      ''
    ).trim()
    if (!expectedFingerprint) {
      action.setError(
        t(locale, '请先检查连接以获取指纹，或手动填写主机指纹。', 'Check the connection to get a fingerprint, or enter one manually.'),
      )
      return
    }
    const expectedVersion = selectedHost.version
    const hostName = selectedHost.name
    void action.run('connect', async () => {
      const result = await p2Api.createSshConnection(conversationId, {
        scope: { conversationId, projectId: project },
        hostId,
        expectedVersion,
        fingerprint: expectedFingerprint,
      })
      setConnection({ connectionId: result.connectionId, hostId, state: result.state })
      setForwards([])
      notify()
      return t(
        locale,
        `已连接 ${hostName}：${result.connectionId}（${result.state}）。`,
        `Connected ${hostName}: ${result.connectionId} (${result.state}).`,
      )
    })
  }

  const addForward = (event: FormEvent) => {
    event.preventDefault()
    if (!connection || connection.state !== 'connected') {
      action.setError(t(locale, '没有活动 SSH 连接。', 'No active SSH connection.'))
      return
    }
    const lp = Number(localPort)
    const rp = Number(remotePort)
    if (
      !Number.isInteger(lp) ||
      lp < 1 ||
      lp > 65535 ||
      !Number.isInteger(rp) ||
      rp < 1 ||
      rp > 65535
    ) {
      action.setError(t(locale, '本地与远程端口必须是 1–65535 的整数。', 'Local and remote ports must be integers between 1 and 65535.'))
      return
    }
    const connectionId = connection.connectionId
    void action.run('forward', async () => {
      const result = await p2Api.createSshForward(conversationId, connectionId, lp, rp)
      setForwards((prev) => [
        ...prev,
        {
          forwardId: result.forwardId,
          localPort: lp,
          remotePort: rp,
          state: result.state,
          localHost: result.localHost,
        },
      ])
      notify()
      return t(
        locale,
        `已创建转发 ${result.forwardId}（${result.localHost ?? '127.0.0.1'}:${lp} → ${rp}）。`,
        `Forward ${result.forwardId} created (${result.localHost ?? '127.0.0.1'}:${lp} → ${rp}).`,
      )
    })
  }

  const stopForward = (forwardId: string) => {
    if (!connection) return
    const connectionId = connection.connectionId
    void action.run(`stop-forward-${forwardId}`, async () => {
      const result = await p2Api.deleteSshForward(conversationId, connectionId, forwardId)
      setForwards((prev) =>
        prev.map((entry) =>
          entry.forwardId === forwardId
            ? { ...entry, state: result.state ?? 'stopped' }
            : entry,
        ),
      )
      notify()
      return t(locale, `已停止转发 ${forwardId}。`, `Forward ${forwardId} stopped.`)
    })
  }

  const disconnect = () => {
    if (!connection || connection.state === 'closed') return
    const connectionId = connection.connectionId
    void action.run('disconnect', async () => {
      await p2Api.deleteSshConnection(conversationId, connectionId)
      setConnection((prev) => (prev ? { ...prev, state: 'closed' } : prev))
      setForwards((prev) =>
        prev.map((entry) => (entry.state === 'active' ? { ...entry, state: 'stopped' } : entry)),
      )
      notify()
      return t(locale, `已断开 SSH 连接 ${connectionId}。`, `SSH connection ${connectionId} disconnected.`)
    })
  }

  return (
    <div className="studio-p2-stack">
      {action.error ? (
        <ErrorNotice message={action.error} />
      ) : action.notice ? (
        <Notice message={action.notice} />
      ) : null}
      <div className="studio-p2-grid-2">
        <div className="studio-p2-stack">
          <section className="studio-p2-card">
            <div className="studio-p2-card-head">
              <h3>{t(locale, `SSH 主机 (${hosts.length})`, `SSH hosts (${hosts.length})`)}</h3>
              <button type="button" className="studio-p2-btn" disabled={busy || loading} onClick={() => void loadHosts()}>
                {t(locale, '刷新主机', 'Reload hosts')}
              </button>
            </div>
            <ErrorNotice message={loadError} />
            {loading && hosts.length === 0 ? (
              <LoadingLine>{t(locale, '加载 SSH 主机中…', 'Loading SSH hosts…')}</LoadingLine>
            ) : hosts.length === 0 ? (
              <Hint>{t(locale, '尚未添加 SSH 主机，可在下方创建。', 'No SSH hosts yet; add one below.')}</Hint>
            ) : (
              <ul className="studio-p2-list">
                {hosts.map((host) => {
                  const id = sshHostId(host)
                  const tested = tests[id]
                  return (
                    <li
                      key={id}
                      className={`studio-p2-item ${id === selectedHostId ? 'studio-p2-item-selected' : ''}`}
                    >
                      <div className="studio-p2-item-main">
                        <label className="studio-p2-check">
                          <input
                            type="radio"
                            name={radioName}
                            checked={id === selectedHostId}
                            onChange={() => setSelectedHostId(id)}
                          />
                          <span>
                            <strong>{host.name}</strong> · {host.user}@{host.address}:{host.port}
                          </span>
                        </label>
                        <div className="studio-p2-muted">
                          {id} · v{host.version} · auth {host.auth}
                        </div>
                        <div className="studio-p2-muted studio-p2-wrap-text">
                          fingerprint: {host.fingerprint ?? t(locale, '未检查', 'not checked')}
                        </div>
                        {tested ? (
                          <div className="studio-p2-hint studio-p2-wrap-text">
                            {tested.state} · {tested.latencyMs ?? '—'}ms · {tested.fingerprint}
                            {tested.reason ? ` · ${tested.reason}` : ''}
                          </div>
                        ) : null}
                      </div>
                      <button
                        type="button"
                        className="studio-p2-btn"
                        disabled={busy}
                        onClick={() => testHost(host)}
                      >
                        {action.busy === `test-${id}`
                          ? t(locale, '检查中…', 'Checking…')
                          : t(locale, '检查连接', 'Check connection')}
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
          </section>

          <section className="studio-p2-card">
            <h3>{t(locale, '新建 SSH 主机', 'New SSH host')}</h3>
            <form className="studio-p2-stack" onSubmit={submitHost}>
              <div className="studio-p2-grid-2">
                <Field label={t(locale, '名称', 'Name')}>
                  <input type="text" value={name} placeholder="staging" onChange={(event) => setName(event.target.value)} />
                </Field>
                <Field label={t(locale, '地址', 'Address')}>
                  <input
                    type="text"
                    value={address}
                    placeholder="10.0.0.12 / staging.example.com"
                    onChange={(event) => setAddress(event.target.value)}
                  />
                </Field>
                <Field label={t(locale, '端口', 'Port')}>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={port}
                    onChange={(event) => setPort(event.target.value)}
                  />
                </Field>
                <Field label={t(locale, '用户', 'User')}>
                  <input type="text" value={user} placeholder="deploy" onChange={(event) => setUser(event.target.value)} />
                </Field>
              </div>
              <div className="studio-p2-row">
                <button type="submit" className="studio-p2-btn studio-p2-btn-primary" disabled={busy}>
                  {action.busy === 'create-host'
                    ? t(locale, '添加中…', 'Adding…')
                    : t(locale, '添加主机', 'Add host')}
                </button>
                <span className="studio-p2-hint">
                  {t(locale, '使用本机 SSH 代理认证。', 'Uses the local SSH agent for authentication.')}
                </span>
              </div>
            </form>
          </section>
        </div>

        <section className="studio-p2-card">
          {!selectedHost ? (
            <Hint>{t(locale, '选择或添加 SSH 主机以检查连接并建立会话。', 'Select or add an SSH host to check the connection and connect.')}</Hint>
          ) : (
            <div className="studio-p2-stack">
              <div className="studio-p2-card-head">
                <h3>{selectedHost.name}</h3>
                <button
                  type="button"
                  className="studio-p2-btn"
                  disabled={busy}
                  onClick={() => testHost(selectedHost)}
                >
                  {action.busy === `test-${sshHostId(selectedHost)}`
                    ? t(locale, '检查中…', 'Checking…')
                    : t(locale, '检查连接并获取指纹', 'Check connection & get fingerprint')}
                </button>
              </div>
              <div className="studio-p2-muted studio-p2-wrap-text">
                {sshHostId(selectedHost)} · v{selectedHost.version} · {selectedHost.user}@{selectedHost.address}:
                {selectedHost.port}
              </div>
              {tests[sshHostId(selectedHost)] ? (
                <div className="studio-p2-probe">
                  <div>
                    <strong>{t(locale, '检查结果', 'Check result')}:</strong>{' '}
                    {tests[sshHostId(selectedHost)]?.state} · {tests[sshHostId(selectedHost)]?.latencyMs ?? '—'}ms
                  </div>
                  <div className="studio-p2-hint studio-p2-wrap-text">
                    fingerprint: {tests[sshHostId(selectedHost)]?.fingerprint}
                  </div>
                </div>
              ) : null}
              <Field label={t(locale, '主机指纹 fingerprint', 'Host fingerprint')}>
                <input
                  type="text"
                  value={fingerprint}
                  placeholder="SHA256:..."
                  onChange={(event) => setFingerprint(event.target.value)}
                />
              </Field>
              {!projectId ? (
                <Hint>{t(locale, '连接需要项目范围，请先在上方选择项目。', 'Connecting needs a project scope; select one above.')}</Hint>
              ) : null}
              <div className="studio-p2-row">
                <button type="button" className="studio-p2-btn studio-p2-btn-primary" disabled={busy} onClick={connect}>
                  {action.busy === 'connect'
                    ? t(locale, '连接中…', 'Connecting…')
                    : t(locale, '连接 SSH', 'Connect')}
                </button>
                <span className="studio-p2-hint">
                  {t(locale, '将使用当前主机配置建立连接。', 'Connects using the current host configuration.')}
                </span>
              </div>

              {connection ? (
                <div className="studio-p2-subsection studio-p2-stack">
                  <div className="studio-p2-row">
                    <span
                      className={`studio-p2-tag ${connection.state === 'connected' ? 'studio-p2-tag-ok' : 'studio-p2-tag-warn'}`}
                    >
                      {connection.state}
                    </span>
                    <code className="studio-p2-code">{connection.connectionId}</code>
                    <button
                      type="button"
                      className="studio-p2-btn studio-p2-btn-danger"
                      disabled={busy || connection.state === 'closed'}
                      onClick={disconnect}
                    >
                      {action.busy === 'disconnect'
                        ? t(locale, '断开中…', 'Disconnecting…')
                        : t(locale, '断开连接', 'Disconnect')}
                    </button>
                  </div>
                  {connection.state === 'connected' ? (
                    <form className="studio-p2-row studio-p2-row-end" onSubmit={addForward}>
                      <Field label={t(locale, '本地端口', 'Local port')}>
                        <input
                          type="text"
                          inputMode="numeric"
                          value={localPort}
                          onChange={(event) => setLocalPort(event.target.value)}
                        />
                      </Field>
                      <Field label={t(locale, '远程端口', 'Remote port')}>
                        <input
                          type="text"
                          inputMode="numeric"
                          value={remotePort}
                          onChange={(event) => setRemotePort(event.target.value)}
                        />
                      </Field>
                      <button type="submit" className="studio-p2-btn" disabled={busy}>
                        {action.busy === 'forward'
                          ? t(locale, '添加中…', 'Adding…')
                          : t(locale, '添加转发', 'Add forward')}
                      </button>
                    </form>
                  ) : (
                    <Hint>{t(locale, '连接已断开，转发已停止。', 'Connection closed; forwards stopped.')}</Hint>
                  )}
                  {forwards.length > 0 ? (
                    <ul className="studio-p2-list">
                      {forwards.map((forward) => (
                        <li key={forward.forwardId} className="studio-p2-item">
                          <div className="studio-p2-item-main">
                            <code className="studio-p2-code">{forward.forwardId}</code>{' '}
                            <span>
                              {forward.localHost ?? '127.0.0.1'}:{forward.localPort} → {forward.remotePort}
                            </span>
                            <span
                              className={`studio-p2-tag ${forward.state === 'active' ? 'studio-p2-tag-ok' : 'studio-p2-tag-warn'}`}
                            >
                              {forward.state}
                            </span>
                          </div>
                          {forward.state === 'active' ? (
                            <button
                              type="button"
                              className="studio-p2-btn"
                              disabled={busy}
                              onClick={() => stopForward(forward.forwardId)}
                            >
                              {t(locale, '停止', 'Stop')}
                            </button>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              ) : (
                <Hint>
                  {t(
                    locale,
                    '连接后可查看连接 ID 并添加本地端口转发。',
                    'After connecting you can view the connection ID and add local port forwards.',
                  )}
                </Hint>
              )}
            </div>
          )}
        </section>
      </div>
    </div>
  )
}
