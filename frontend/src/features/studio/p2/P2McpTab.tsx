import { useCallback, useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { p2Api, p2ErrorText, t } from './p2Api'
import type {
  ExcerptResult,
  McpCallResult,
  McpRefreshResult,
  McpServerInput,
  McpServerItem,
  McpTool,
  TargetKey,
} from './p2Api'
import {
  CheckField,
  ErrorNotice,
  Field,
  Hint,
  LoadingLine,
  Notice,
  useAction,
  useNotify,
} from './p2Shared'
import type { P2TabProps } from './p2Shared'

function splitArgs(raw: string): string[] {
  return raw
    .split(/[\s,]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
}

function parseTarget(raw: string): { target?: TargetKey; error?: string } {
  const match = /^(model|engine|agent|bot|team):(.+):([1-9]\d*)$/.exec(raw.trim())
  if (!match) return { error: 'target must look like kind:id:version (e.g. agent:ag-qh:1)' }
  const kind = match[1] as TargetKey['kind']
  const id = (match[2] ?? '').trim()
  const version = Number(match[3])
  if (!id || /\s/.test(id) || !Number.isSafeInteger(version) || version < 1) {
    return { error: 'target must look like kind:id:version (e.g. agent:ag-qh:1)' }
  }
  return { target: { kind, id, version } }
}

function requiredArgs(tool: McpTool): string[] {
  const raw = tool.inputSchema?.required
  return Array.isArray(raw) ? raw.filter((entry): entry is string => typeof entry === 'string') : []
}

function callErrorText(error: McpCallResult['error']): string {
  if (!error) return ''
  const code = typeof error.code === 'string' ? error.code : ''
  const message = typeof error.message === 'string' ? error.message : JSON.stringify(error)
  return [code, message].filter((part) => part && part !== '{}').join(' · ')
}

export function P2McpTab({ locale, conversationId, onChanged }: P2TabProps) {
  const notify = useNotify(onChanged)
  const action = useAction(locale)
  const [servers, setServers] = useState<McpServerItem[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [selectedId, setSelectedId] = useState('')

  const [createName, setCreateName] = useState('')
  const [createTransport, setCreateTransport] = useState<'stdio' | 'http'>('stdio')
  const [createCommand, setCreateCommand] = useState('')
  const [createArgs, setCreateArgs] = useState('')
  const [createUrl, setCreateUrl] = useState('')
  const [createCredentialRef, setCreateCredentialRef] = useState('')
  const [createEnabled, setCreateEnabled] = useState(true)

  const [checkedTools, setCheckedTools] = useState<string[]>([])
  const [probeInfo, setProbeInfo] = useState<(McpRefreshResult & { serverId: string }) | null>(
    null,
  )

  const [callTool, setCallTool] = useState('')
  const [callArgs, setCallArgs] = useState('{\n  "query": "hello"\n}')
  const [callTarget, setCallTarget] = useState('agent:ag-qh:1')
  const [call, setCall] = useState<McpCallResult | null>(null)
  const [excerpt, setExcerpt] = useState<ExcerptResult | null>(null)

  const loadServers = useCallback(
    async (quiet = false) => {
      if (!quiet) setLoading(true)
      try {
        const result = await p2Api.listMcpServers(conversationId)
        const list = Array.isArray(result.items) ? result.items : []
        setServers(list)
        setSelectedId((prev) =>
          list.some((entry) => entry.id === prev) ? prev : (list[0]?.id ?? ''),
        )
        setLoadError('')
      } catch (caught) {
        setLoadError(p2ErrorText(caught, locale))
      } finally {
        if (!quiet) setLoading(false)
      }
    },
    [conversationId, locale],
  )

  useEffect(() => {
    void loadServers()
  }, [loadServers])

  const selected = servers.find((entry) => entry.id === selectedId) ?? null
  const selectedKey = selected
    ? `${selected.id}|${selected.version}|${selected.toolsRevision}`
    : 'none'

  // Re-sync draft tool checks whenever the selected server or its tool revision changes.
  useEffect(() => {
    const server = servers.find((entry) => entry.id === selectedId) ?? null
    const tools = server ? server.tools : []
    setCheckedTools(tools.filter((tool) => tool.allowed).map((tool) => tool.name))
    setCallTool((prev) => {
      const allowed = tools.filter((tool) => tool.allowed).map((tool) => tool.name)
      return allowed.includes(prev) ? prev : (allowed[0] ?? '')
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedKey])

  // Selecting a different server clears transient call/excerpt results.
  useEffect(() => {
    setCall(null)
    setExcerpt(null)
  }, [selectedId])

  const allowedTools = selected ? selected.tools.filter((tool) => tool.allowed) : []
  const effectiveCallTool = allowedTools.some((tool) => tool.name === callTool)
    ? callTool
    : (allowedTools[0]?.name ?? '')

  const toggleTool = (name: string, on: boolean) => {
    setCheckedTools((prev) =>
      on
        ? prev.includes(name)
          ? prev
          : [...prev, name]
        : prev.filter((entry) => entry !== name),
    )
  }

  const submitCreate = (event: FormEvent) => {
    event.preventDefault()
    const name = createName.trim()
    if (!name) {
      action.setError(t(locale, '请填写 MCP 服务器名称。', 'MCP server name is required.'))
      return
    }
    const input: McpServerInput = { name, transport: createTransport, enabled: createEnabled }
    if (createTransport === 'stdio') {
      const command = createCommand.trim()
      if (!command) {
        action.setError(t(locale, 'stdio 传输需要 command。', 'stdio transport requires a command.'))
        return
      }
      input.command = command
      const args = splitArgs(createArgs)
      if (args.length > 0) input.args = args
    } else {
      const url = createUrl.trim()
      if (!url) {
        action.setError(t(locale, 'http 传输需要 URL。', 'HTTP transport requires a URL.'))
        return
      }
      input.url = url
    }
    const credentialRef = createCredentialRef.trim()
    if (credentialRef) input.credentialRef = credentialRef

    void action.run('create-server', async () => {
      const result = await p2Api.createMcpServer(input)
      setCreateName('')
      setCreateCommand('')
      setCreateArgs('')
      setCreateUrl('')
      setCreateCredentialRef('')
      setCreateEnabled(true)
      setSelectedId(result.item.id)
      await loadServers(true)
      notify()
      return t(locale, `已创建 MCP 服务器 ${result.item.name}。`, `Created MCP server ${result.item.name}.`)
    })
  }

  const refreshServer = (kind: 'probe' | 'sync') => {
    if (!selected) return
    const server = selected
    void action.run(`${kind}-server`, async () => {
      const result =
        kind === 'probe'
          ? await p2Api.probeMcpServer(server.id, server.version)
          : await p2Api.syncMcpServer(server.id, server.version)
      setProbeInfo({ ...result, serverId: server.id })
      setServers((prev) =>
        prev.map((entry) =>
          entry.id === server.id
            ? {
                ...entry,
                tools: Array.isArray(result.tools) ? result.tools : [],
                toolsRevision: result.toolsRevision,
                connectionRevision: result.connectionRevision,
              }
            : entry,
        ),
      )
      await loadServers(true)
      return t(
        locale,
        `${kind === 'probe' ? '探测' : '同步'}完成：${result.state}，工具版本 ${result.toolsRevision}。`,
        `${kind === 'probe' ? 'Probe' : 'Sync'} finished: ${result.state}, tools revision ${result.toolsRevision}.`,
      )
    })
  }

  const saveAuthorization = () => {
    if (!selected) return
    const server = selected
    const allowed = [...checkedTools]
    void action.run('save-auth', async () => {
      const result = await p2Api.patchMcpServer(server.id, {
        expectedVersion: server.version,
        toolsRevision: server.toolsRevision,
        allowed,
      })
      setServers((prev) =>
        prev.map((entry) => (entry.id === result.item.id ? result.item : entry)),
      )
      notify()
      return t(
        locale,
        `已保存 ${result.item.name} 的工具授权（${allowed.length} 项）。`,
        `Saved tool authorization for ${result.item.name} (${allowed.length}).`,
      )
    })
  }

  const pollCall = async (callId: string): Promise<McpCallResult> => {
    let result = await p2Api.getMcpCall(conversationId, callId)
    for (
      let attempt = 0;
      attempt < 6 && (result.state === 'queued' || result.state === 'running');
      attempt += 1
    ) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 350)
      })
      result = await p2Api.getMcpCall(conversationId, callId)
    }
    return result
  }

  const submitCall = (event: FormEvent) => {
    event.preventDefault()
    if (!selected) {
      action.setError(t(locale, '请先选择 MCP 服务器。', 'Select an MCP server first.'))
      return
    }
    const toolName = effectiveCallTool
    if (!toolName) {
      action.setError(
        t(
          locale,
          '没有已授权的工具，请先授权并保存。',
          'No authorized tool yet; authorize and save first.',
        ),
      )
      return
    }
    let parsedArgs: unknown
    try {
      parsedArgs = JSON.parse(callArgs.trim() || '{}')
    } catch {
      action.setError(t(locale, 'arguments 不是合法 JSON。', 'arguments is not valid JSON.'))
      return
    }
    if (!parsedArgs || typeof parsedArgs !== 'object' || Array.isArray(parsedArgs)) {
      action.setError(
        t(locale, 'arguments 必须是 JSON 对象。', 'arguments must be a JSON object.'),
      )
      return
    }
    const argObject = parsedArgs as Record<string, unknown>
    const targetResult = parseTarget(callTarget)
    const target = targetResult.target
    if (!target) {
      action.setError(
        t(
          locale,
          'target 格式应为 kind:id:version，例如 agent:ag-qh:1。',
          'target must look like kind:id:version (e.g. agent:ag-qh:1).',
        ),
      )
      return
    }
    const server = selected
    void action.run('call', async () => {
      const accepted = await p2Api.createMcpCall(conversationId, {
        serverId: server.id,
        expectedVersion: server.version,
        toolsRevision: server.toolsRevision,
        tool: toolName,
        arguments: argObject,
        target,
        projectIds: [],
      })
      const latest = await pollCall(accepted.callId)
      setCall(latest)
      setExcerpt(null)
      notify()
      return t(
        locale,
        `调用 ${accepted.callId} 状态：${latest.state}。`,
        `Call ${accepted.callId} state: ${latest.state}.`,
      )
    })
  }

  const refreshCall = () => {
    if (!call) return
    const callId = call.callId
    void action.run('refresh-call', async () => {
      const latest = await pollCall(callId)
      setCall(latest)
      return t(locale, `调用 ${callId} 状态：${latest.state}。`, `Call ${callId} state: ${latest.state}.`)
    })
  }

  const excerptFromCall = () => {
    if (!call || call.revision === undefined || !call.preview) return
    const callId = call.callId
    const revision = call.revision
    const text = call.preview
    void action.run('excerpt', async () => {
      const result = await p2Api.createMcpExcerpt(conversationId, callId, revision, text)
      setExcerpt(result)
      notify()
      return t(
        locale,
        `已生成摘录 ${result.excerptId}（修订 ${result.revision}）。`,
        `Excerpt ${result.excerptId} created (revision ${result.revision}).`,
      )
    })
  }

  const busy = action.busy !== ''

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
              <h3>{t(locale, `MCP 服务器 (${servers.length})`, `MCP servers (${servers.length})`)}</h3>
              <button
                type="button"
                className="studio-p2-btn"
                disabled={busy || loading}
                onClick={() => void loadServers()}
              >
                {t(locale, '刷新', 'Refresh')}
              </button>
            </div>
            <ErrorNotice message={loadError} />
            {loading && servers.length === 0 ? (
              <LoadingLine>{t(locale, '加载 MCP 服务器中…', 'Loading MCP servers…')}</LoadingLine>
            ) : servers.length === 0 ? (
              <Hint>{t(locale, '尚未配置 MCP 服务器，可在下方创建。', 'No MCP servers yet; create one below.')}</Hint>
            ) : (
              <ul className="studio-p2-list">
                {servers.map((server) => (
                  <li
                    key={server.id}
                    className={`studio-p2-item ${server.id === selectedId ? 'studio-p2-item-selected' : ''}`}
                  >
                    <div className="studio-p2-item-main">
                      <div>
                        <strong>{server.name}</strong>{' '}
                        <span className="studio-p2-tag">{server.transport}</span>
                      </div>
                      <div className="studio-p2-muted">
                        {server.id} · v{server.version} · tools rev {server.toolsRevision} · conn rev{' '}
                        {server.connectionRevision}
                      </div>
                      <div className="studio-p2-tags">
                        <span
                          className={`studio-p2-tag ${server.enabled ? 'studio-p2-tag-ok' : 'studio-p2-tag-warn'}`}
                        >
                          {server.enabled ? t(locale, '已启用', 'enabled') : t(locale, '已停用', 'disabled')}
                        </span>
                        {server.credentialState ? (
                          <span className="studio-p2-tag">cred: {server.credentialState}</span>
                        ) : null}
                        <span
                          className={`studio-p2-tag ${server.available === false ? 'studio-p2-tag-danger' : 'studio-p2-tag-ok'}`}
                        >
                          {server.available === false
                            ? t(locale, '不可用', 'unavailable')
                            : t(locale, '可用', 'available')}
                        </span>
                        <span className="studio-p2-tag">{server.tools.length} tools</span>
                      </div>
                      {server.reason ? <div className="studio-p2-hint">{server.reason}</div> : null}
                      {server.command ? (
                        <div className="studio-p2-muted studio-p2-wrap-text">
                          {server.command} {(server.args ?? []).join(' ')}
                        </div>
                      ) : null}
                      {server.url ? <div className="studio-p2-muted studio-p2-wrap-text">{server.url}</div> : null}
                    </div>
                    <button
                      type="button"
                      className="studio-p2-btn"
                      onClick={() => setSelectedId(server.id)}
                    >
                      {server.id === selectedId ? t(locale, '已选', 'Selected') : t(locale, '选择', 'Select')}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="studio-p2-card">
            <h3>{t(locale, '新建 MCP 服务器', 'New MCP server')}</h3>
            <form className="studio-p2-stack" onSubmit={submitCreate}>
              <div className="studio-p2-grid-2">
                <Field label={t(locale, '名称', 'Name')}>
                  <input
                    type="text"
                    value={createName}
                    placeholder={t(locale, '文档检索', 'Docs search')}
                    onChange={(event) => setCreateName(event.target.value)}
                  />
                </Field>
                <Field label={t(locale, '传输方式', 'Transport')}>
                  <select
                    value={createTransport}
                    onChange={(event) => setCreateTransport(event.target.value as 'stdio' | 'http')}
                  >
                    <option value="stdio">stdio</option>
                    <option value="http">http</option>
                  </select>
                </Field>
              </div>
              {createTransport === 'stdio' ? (
                <div className="studio-p2-grid-2">
                  <Field label={t(locale, '命令', 'Command')}>
                    <input
                      type="text"
                      value={createCommand}
                      placeholder="npx"
                      onChange={(event) => setCreateCommand(event.target.value)}
                    />
                  </Field>
                  <Field label={t(locale, '参数（空格或逗号分隔）', 'Args (space or comma separated)')}>
                    <input
                      type="text"
                      value={createArgs}
                      placeholder="-y @example/mcp-server"
                      onChange={(event) => setCreateArgs(event.target.value)}
                    />
                  </Field>
                </div>
              ) : (
                <Field label={t(locale, 'URL（http/https）', 'URL (http/https)')}>
                  <input
                    type="text"
                    value={createUrl}
                    placeholder="https://mcp.example.com/sse"
                    onChange={(event) => setCreateUrl(event.target.value)}
                  />
                </Field>
              )}
              <div className="studio-p2-grid-2">
                <Field label={t(locale, '凭据引用（可选）', 'Credential ref (optional)')}>
                  <input
                    type="text"
                    value={createCredentialRef}
                    placeholder="cred-docs"
                    onChange={(event) => setCreateCredentialRef(event.target.value)}
                  />
                </Field>
                <div className="studio-p2-field studio-p2-field-inline">
                  <CheckField
                    label={t(locale, '启用服务器', 'Enabled')}
                    checked={createEnabled}
                    onChange={setCreateEnabled}
                  />
                </div>
              </div>
              <div className="studio-p2-row">
                <button
                  type="submit"
                  className="studio-p2-btn studio-p2-btn-primary"
                  disabled={busy}
                >
                  {action.busy === 'create-server'
                    ? t(locale, '创建中…', 'Creating…')
                    : t(locale, '创建服务器', 'Create server')}
                </button>
              </div>
            </form>
          </section>
        </div>

        <section className="studio-p2-card">
          {!selected ? (
            <Hint>{t(locale, '选择或创建 MCP 服务器以查看工具。', 'Select or create an MCP server to manage tools.')}</Hint>
          ) : (
            <div className="studio-p2-stack">
              <div className="studio-p2-card-head">
                <h3>{selected.name}</h3>
                <div className="studio-p2-row">
                  <button
                    type="button"
                    className="studio-p2-btn"
                    disabled={busy || !selected.enabled}
                    onClick={() => refreshServer('probe')}
                  >
                    {action.busy === 'probe-server'
                      ? t(locale, '探测中…', 'Probing…')
                      : t(locale, '探测 Probe', 'Probe')}
                  </button>
                  <button
                    type="button"
                    className="studio-p2-btn"
                    disabled={busy || !selected.enabled}
                    onClick={() => refreshServer('sync')}
                  >
                    {action.busy === 'sync-server'
                      ? t(locale, '同步中…', 'Syncing…')
                      : t(locale, '同步 Sync', 'Sync')}
                  </button>
                </div>
              </div>
              <div className="studio-p2-muted studio-p2-wrap-text">
                {selected.id} · v{selected.version} · {selected.transport} · connection rev{' '}
                {selected.connectionRevision} · tools rev {selected.toolsRevision}
              </div>
              {!selected.enabled ? (
                <Hint>{t(locale, '服务器已停用，不能探测或同步；可在 PATCH 中重新启用。', 'Server is disabled; probe/sync is blocked until re-enabled.')}</Hint>
              ) : null}
              {probeInfo && probeInfo.serverId === selected.id ? (
                <div className="studio-p2-probe">
                  <div>
                    <strong>{t(locale, '刷新结果', 'Refresh result')}:</strong> {probeInfo.state} ·{' '}
                    {t(locale, '工具版本', 'tools revision')} {probeInfo.toolsRevision} ·{' '}
                    {t(locale, '连接版本', 'connection revision')} {probeInfo.connectionRevision}
                    {probeInfo.checkedAt ? ` · ${probeInfo.checkedAt}` : ''}
                  </div>
                  {probeInfo.reason ? <div className="studio-p2-hint">{probeInfo.reason}</div> : null}
                </div>
              ) : null}
              {selected.tools.length === 0 ? (
                <Hint>
                  {t(
                    locale,
                    '尚未发现工具。点击 Probe 或 Sync 拉取工具列表后再授权。',
                    'No tools discovered yet. Probe or Sync to fetch the tool list before authorizing.',
                  )}
                </Hint>
              ) : (
                <fieldset className="studio-p2-fieldset">
                  <legend>{t(locale, '工具授权（勾选允许调用的工具）', 'Tool authorization (checked tools may be called)')}</legend>
                  <div className="studio-p2-stack">
                    {selected.tools.map((tool) => {
                      const required = requiredArgs(tool)
                      return (
                        <div key={tool.name} className="studio-p2-tool-row">
                          <CheckField
                            label={tool.name}
                            checked={checkedTools.includes(tool.name)}
                            onChange={(on) => toggleTool(tool.name, on)}
                          />
                          {tool.description ? (
                            <div className="studio-p2-muted">{tool.description}</div>
                          ) : null}
                          {required.length > 0 ? (
                            <div className="studio-p2-hint">
                              {t(locale, '必填参数', 'required')}: {required.join(', ')}
                            </div>
                          ) : null}
                        </div>
                      )
                    })}
                  </div>
                </fieldset>
              )}
              <div className="studio-p2-row studio-p2-row-between">
                <button
                  type="button"
                  className="studio-p2-btn studio-p2-btn-primary"
                  disabled={busy || selected.tools.length === 0}
                  onClick={saveAuthorization}
                >
                  {action.busy === 'save-auth'
                    ? t(locale, '保存中…', 'Saving…')
                    : t(locale, `保存授权 (${checkedTools.length})`, `Save authorization (${checkedTools.length})`)}
                </button>
                <span className="studio-p2-hint">
                  PATCH expectedVersion {selected.version} · toolsRevision {selected.toolsRevision}
                </span>
              </div>
            </div>
          )}
        </section>
      </div>

      <section className="studio-p2-card">
        <h3>{t(locale, '测试调用 MCP 工具', 'Test MCP tool call')}</h3>
        {!selected ? (
          <Hint>{t(locale, '先选择服务器。', 'Select a server first.')}</Hint>
        ) : !selected.enabled ? (
          <Hint>{t(locale, '服务器已停用，无法调用工具。', 'Server is disabled; tool calls are blocked.')}</Hint>
        ) : allowedTools.length === 0 ? (
          <Hint>
            {t(
              locale,
              '当前服务器没有已授权工具；请先 Probe/Sync、勾选并保存授权。',
              'No authorized tools on this server; Probe/Sync, check tools, and save authorization first.',
            )}
          </Hint>
        ) : (
          <form className="studio-p2-stack" onSubmit={submitCall}>
            <div className="studio-p2-grid-3">
              <Field label={t(locale, '工具', 'Tool')}>
                <select
                  value={effectiveCallTool}
                  onChange={(event) => setCallTool(event.target.value)}
                >
                  {allowedTools.map((tool) => (
                    <option key={tool.name} value={tool.name}>
                      {tool.name}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label={t(locale, '目标 target (kind:id:version)', 'Target (kind:id:version)')}>
                <input
                  type="text"
                  value={callTarget}
                  onChange={(event) => setCallTarget(event.target.value)}
                />
              </Field>
              <div className="studio-p2-field">
                <span>{t(locale, '服务器快照', 'Server snapshot')}</span>
                <div className="studio-p2-readonly">
                  {selected.name} · v{selected.version} · tools {selected.toolsRevision}
                </div>
              </div>
            </div>
            <Field label={t(locale, '参数 arguments (JSON 对象)', 'Arguments (JSON object)')}>
              <textarea
                rows={3}
                value={callArgs}
                spellCheck={false}
                onChange={(event) => setCallArgs(event.target.value)}
              />
            </Field>
            <div className="studio-p2-row">
              <button
                type="submit"
                className="studio-p2-btn studio-p2-btn-primary"
                disabled={busy}
              >
                {action.busy === 'call'
                  ? t(locale, '调用中…', 'Calling…')
                  : t(locale, '调用工具', 'Call tool')}
              </button>
              <span className="studio-p2-hint">projectIds: []</span>
            </div>
          </form>
        )}

        {call ? (
          <div className="studio-p2-subsection studio-p2-stack">
            <div className="studio-p2-row">
              <span
                className={`studio-p2-tag ${
                  call.state === 'completed'
                    ? 'studio-p2-tag-ok'
                    : call.state === 'failed' || call.state === 'denied'
                      ? 'studio-p2-tag-danger'
                      : 'studio-p2-tag-warn'
                }`}
              >
                {call.state}
              </span>
              <code className="studio-p2-code">{call.callId}</code>
              {call.revision !== undefined ? (
                <span className="studio-p2-muted">rev {call.revision}</span>
              ) : null}
              <button type="button" className="studio-p2-btn" disabled={busy} onClick={refreshCall}>
                {t(locale, '刷新调用状态', 'Refresh call')}
              </button>
            </div>
            {call.error ? <ErrorNotice message={callErrorText(call.error)} /> : null}
            {call.preview ? <pre className="studio-p2-pre">{call.preview}</pre> : null}
            <div className="studio-p2-row">
              <button
                type="button"
                className="studio-p2-btn"
                disabled={
                  busy ||
                  call.state !== 'completed' ||
                  !call.preview ||
                  call.revision === undefined
                }
                onClick={excerptFromCall}
              >
                {action.busy === 'excerpt'
                  ? t(locale, '生成摘录中…', 'Creating excerpt…')
                  : t(locale, '引用整段结果（摘录）', 'Excerpt full result')}
              </button>
              {call.state === 'unknown' ? (
                <span className="studio-p2-hint">
                  {t(locale, '结果未知，禁止自动重发；请先核对。', 'Result unknown; do not auto-resend.')}
                </span>
              ) : null}
            </div>
          </div>
        ) : null}

        {excerpt ? (
          <div className="studio-p2-subsection studio-p2-stack">
            <div className="studio-p2-row">
              <span className="studio-p2-tag studio-p2-tag-ok">excerpt</span>
              <code className="studio-p2-code">{excerpt.excerptId}</code>
              <span className="studio-p2-muted">rev {excerpt.revision}</span>
            </div>
            <pre className="studio-p2-pre">{excerpt.preview}</pre>
          </div>
        ) : null}
      </section>
    </div>
  )
}
