import type { RelayToolContext } from './tools/index.js'
import { createRelayTools } from './tools/index.js'
import { McpToolError, type JsonObject, type PromptDefinition, type ResourceDefinition, type ResourceTemplateDefinition, type ToolDefinition } from './types.js'
import { buildControlPlaneSkillMarkdown, controlPlaneAddress } from '../control-plane-skill.js'
import { configView } from '../routes/index.js'
import {
  agentScopeDeniedMessage,
  currentAuthContext,
  isAgentToolAllowed,
} from '../auth.js'
import { redactRuntimeText } from '../logs.js'

const SERVER_NAME = 'relay-control-plane'
const SERVER_VERSION = '1.0.0'
const SUPPORTED_PROTOCOLS = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']
const DEFAULT_PROTOCOL = '2025-06-18'

const INSTRUCTIONS = `RELAY is a local multi-repository collaboration control plane. This MCP server exposes its complete control surface: repositories, collaboration spaces, missions, plans, steps, interfaces, threads, messages, runs, approvals, artifacts, agent profiles, engine configuration, and platform configuration.

Operating rules:
1. Read before you write. Call status, list_*, or get_* before mutating anything.
2. These tools execute real work: runs spawn local coding engines in Git worktrees, and config changes affect future runs immediately.
3. Existing safety rules still apply: writer locks, approval triggers, capability ceilings, and human decision queues are enforced by the service layer. Do not try to bypass them.
4. Prefer partial updates (update_config, update_project, update_agent) over replacing whole objects.
5. Canceling runs, deleting agents, force-unlocking repositories, and deciding approvals are destructive. Confirm the user's intent first.
6. liveSimulation cannot be enabled; the backend rejects it.
7. api_request is an escape hatch for /api/v1 endpoints not covered by typed tools.
8. To modify RELAY's own source, register the RELAY repository as a project and run a mission in an isolated worktree; do not edit the main checkout from a run.`

interface JsonRpcRequest {
  jsonrpc: '2.0'
  id?: string | number | null
  method: string
  params?: unknown
}

interface JsonRpcSuccess {
  jsonrpc: '2.0'
  id: string | number | null
  result: unknown
}

interface JsonRpcFailure {
  jsonrpc: '2.0'
  id: string | number | null
  error: { code: number; message: string; data?: unknown }
}

class JsonRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function textOf(error: unknown): string {
  if (error instanceof McpToolError) {
    const text =
      error.details === undefined
        ? `[${error.code}] ${error.message}`
        : `[${error.code}] ${error.message}\n${JSON.stringify(error.details, null, 2)}`
    return redactRuntimeText(text)
  }
  if (error instanceof Error) return redactRuntimeText(error.message)
  return redactRuntimeText(String(error))
}

/**
 * A transport-agnostic MCP server. HTTP and stdio adapters both call
 * handleMessage(); the registry owns no sockets and no protocol state.
 */
export class RelayMcpServer {
  readonly tools: ToolDefinition[]
  readonly resources: ResourceDefinition[]
  readonly resourceTemplates: ResourceTemplateDefinition[]
  readonly prompts: PromptDefinition[]
  private readonly toolMap: Map<string, ToolDefinition>
  private readonly context: RelayToolContext

  constructor(context: RelayToolContext) {
    this.context = context
    this.tools = createRelayTools(context)
    this.toolMap = new Map(this.tools.map((tool) => [tool.name, tool]))
    const address = controlPlaneAddress({
      host: context.services.env.host,
      port: context.services.env.port,
      authToken: context.authToken,
    })
    this.resources = [
      {
        uri: 'relay://system/status',
        name: 'Control-plane status',
        description: 'Row counts, active runs, engine status, and current safety settings.',
        mimeType: 'application/json',
      },
      {
        uri: 'relay://system/config',
        name: 'Platform configuration',
        description: 'Effective platform configuration including engines and approval triggers.',
        mimeType: 'application/json',
      },
      {
        uri: 'relay://projects',
        name: 'Registered repositories',
        description: 'All registered Git repositories and their writer locks.',
        mimeType: 'application/json',
      },
      {
        uri: 'relay://spaces',
        name: 'Collaboration spaces',
        description: 'All collaboration spaces and repository rosters.',
        mimeType: 'application/json',
      },
      {
        uri: 'relay://agents',
        name: 'Agent profiles',
        description: 'Shared agent profiles available to repositories.',
        mimeType: 'application/json',
      },
      {
        uri: 'relay://missions',
        name: 'Missions',
        description: 'Mission summaries ordered by recent update.',
        mimeType: 'application/json',
      },
      {
        uri: 'relay://runs',
        name: 'Recent runs',
        description: 'The 50 most recent runs without full event detail.',
        mimeType: 'application/json',
      },
      {
        uri: 'relay://inbox',
        name: 'Pending inbox',
        description: 'Human decisions and escalations waiting for resolution.',
        mimeType: 'application/json',
      },
      {
        uri: 'relay://skill/relay-control',
        name: 'RELAY control skill',
        description: 'Runtime skill that teaches an engine how to control RELAY safely.',
        mimeType: 'text/markdown',
      },
    ]
    this.resourceTemplates = [
      {
        uriTemplate: 'relay://missions/{missionId}',
        name: 'Mission detail',
        description: 'Mission with runs, threads, analysis, gates, and relations.',
        mimeType: 'application/json',
      },
      {
        uriTemplate: 'relay://missions/{missionId}/collaboration',
        name: 'Mission collaboration snapshot',
        description: 'Plan, steps, interfaces, acks, progress, verification, and messages.',
        mimeType: 'application/json',
      },
      {
        uriTemplate: 'relay://spaces/{spaceId}',
        name: 'Space detail',
        description: 'One collaboration space with its coordinator.',
        mimeType: 'application/json',
      },
      {
        uriTemplate: 'relay://projects/{projectId}',
        name: 'Project detail',
        description: 'One registered repository.',
        mimeType: 'application/json',
      },
      {
        uriTemplate: 'relay://agents/{agentId}',
        name: 'Agent detail',
        description: 'One shared agent profile.',
        mimeType: 'application/json',
      },
      {
        uriTemplate: 'relay://runs/{runId}',
        name: 'Run detail',
        description: 'One engine run with steps and recent events.',
        mimeType: 'application/json',
      },
      {
        uriTemplate: 'relay://runs/{runId}/logs',
        name: 'Run logs',
        description: 'Bounded run log text.',
        mimeType: 'text/plain',
      },
      {
        uriTemplate: 'relay://runs/{runId}/diff',
        name: 'Run diff',
        description: 'Git diff and changed files for a run.',
        mimeType: 'application/json',
      },
    ]
    this.prompts = [
      {
        name: 'operate',
        title: 'Operate RELAY',
        description: 'Start an end-to-end RELAY control-plane operation from a natural-language goal.',
        arguments: [{ name: 'goal', description: 'What should be achieved.', required: true }],
        render: (args) => `You are the RELAY control-plane operator. Goal:

${args.goal ?? '(missing goal)'}

Work through this loop using the RELAY MCP tools:
1. Call status and the relevant list_* / get_* tools to understand current state.
2. Decide the smallest set of changes. State the plan before mutating.
3. Use space/task/mission tools to orchestrate work; use run_action for run control.
4. Watch for blocked states, pending approvals, and inbox items; resolve them only when the goal authorizes it.
5. Finish with a concise report: what changed, which ids are involved, what is still blocked, and the next action.

Safety: do not bypass approvals or writer locks, do not enable liveSimulation, and do not cancel or delete things unless the goal explicitly requires it.`,
      },
      {
        name: 'self_modify',
        title: 'Modify RELAY itself',
        description: 'Plan a safe self-modification of the RELAY codebase or configuration.',
        arguments: [{ name: 'change', description: 'The desired change.', required: true }],
        render: (args) => `You are modifying RELAY itself. Requested change:

${args.change ?? '(missing change)'}

Required workflow:
1. Use status, list_projects, get_config, and list_agents to inspect the running system.
2. If the change is configuration, prefer update_config / set_engine_config / update_agent and report the exact diff.
3. If the change is source code, ensure the RELAY repository is registered as a project, then create a mission in a collaboration space and let an engine implement it in an isolated Git worktree. Do not edit the main checkout from a dispatched run.
4. Require tests (npm test) and a diff artifact before accepting the work.
5. Never enable liveSimulation. Preserve unrelated config and unrelated source changes.
6. Finish with a rollback note and the ids needed to audit the change.`,
      },
    ]

    // Keep the skill resource consistent with the copy written into worktrees.
    this.skillMarkdown = buildControlPlaneSkillMarkdown(address)
  }

  private readonly skillMarkdown: string

  get serverInfo(): { name: string; version: string } {
    return { name: SERVER_NAME, version: SERVER_VERSION }
  }

  get instructions(): string {
    return INSTRUCTIONS
  }

  async handleMessage(input: unknown): Promise<JsonRpcSuccess | JsonRpcFailure | Array<JsonRpcSuccess | JsonRpcFailure> | null> {
    if (Array.isArray(input)) {
      const responses: Array<JsonRpcSuccess | JsonRpcFailure> = []
      for (const message of input) {
        const response = await this.handleSingle(message)
        if (response !== null) responses.push(response)
      }
      return responses.length ? responses : null
    }
    return this.handleSingle(input)
  }

  private async handleSingle(input: unknown): Promise<JsonRpcSuccess | JsonRpcFailure | null> {
    if (!isRecord(input) || input.jsonrpc !== '2.0' || typeof input.method !== 'string') {
      return {
        jsonrpc: '2.0',
        id: isRecord(input) && (typeof input.id === 'string' || typeof input.id === 'number') ? input.id : null,
        error: { code: -32600, message: 'Invalid JSON-RPC request.' },
      }
    }
    const request = input as unknown as JsonRpcRequest
    const hasId = request.id !== undefined
    const id = request.id ?? null
    try {
      const result = await this.dispatch(request.method, request.params)
      if (!hasId) return null
      return { jsonrpc: '2.0', id, result }
    } catch (error) {
      if (!hasId) return null
      if (error instanceof JsonRpcError) {
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: error.code,
            message: error.message,
            ...(error.data === undefined ? {} : { data: error.data }),
          },
        }
      }
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: textOf(error) },
      }
    }
  }

  private async dispatch(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case 'initialize':
        return this.initialize(params)
      case 'ping':
        return {}
      case 'server/discover':
        // OpenCode probes this for the 2026-07-28 draft. Reporting a method
        // error is the documented fallback path to the legacy handshake.
        throw new JsonRpcError(-32601, 'Method not found: server/discover')
      case 'tools/list':
        return {
          tools: this.tools
            .filter((tool) => {
              const auth = currentAuthContext()
              return auth?.role !== 'agent' || isAgentToolAllowed(tool.name, tool.annotations)
            })
            .map((tool) => ({
              name: tool.name,
              title: tool.title,
              description: tool.description,
              inputSchema: tool.inputSchema,
              ...(tool.annotations ? { annotations: tool.annotations } : {}),
            })),
        }
      case 'tools/call':
        return this.callTool(params)
      case 'resources/list':
        return { resources: this.resources }
      case 'resources/templates/list':
        return { resourceTemplates: this.resourceTemplates }
      case 'resources/read':
        return this.readResource(params)
      case 'prompts/list':
        return {
          prompts: this.prompts.map((prompt) => ({
            name: prompt.name,
            title: prompt.title,
            description: prompt.description,
            arguments: prompt.arguments,
          })),
        }
      case 'prompts/get':
        return this.getPrompt(params)
      case 'logging/setLevel':
        return {}
      case 'notifications/initialized':
      case 'notifications/cancelled':
        return {}
      default:
        throw new JsonRpcError(-32601, `Method not found: ${method}`)
    }
  }

  private initialize(params: unknown): JsonObject {
    const requested =
      isRecord(params) && typeof params.protocolVersion === 'string'
        ? params.protocolVersion
        : DEFAULT_PROTOCOL
    const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested)
      ? requested
      : DEFAULT_PROTOCOL
    return {
      protocolVersion,
      capabilities: {
        tools: { listChanged: false },
        resources: { subscribe: false, listChanged: false },
        prompts: { listChanged: false },
      },
      serverInfo: this.serverInfo,
      instructions: INSTRUCTIONS,
    }
  }

  private async callTool(params: unknown): Promise<JsonObject> {
    if (!isRecord(params) || typeof params.name !== 'string') {
      throw new JsonRpcError(-32602, 'tools/call requires a tool name.')
    }
    const tool = this.toolMap.get(params.name)
    if (!tool) {
      return {
        content: [{ type: 'text', text: `[RESOURCE_NOT_FOUND] Unknown tool: ${params.name}` }],
        isError: true,
      }
    }
    const auth = currentAuthContext()
    if (auth?.role === 'agent' && !isAgentToolAllowed(tool.name, tool.annotations)) {
      return {
        content: [
          {
            type: 'text',
            text: `[FORBIDDEN] ${agentScopeDeniedMessage(`tool ${tool.name}`)}`,
          },
        ],
        isError: true,
      }
    }
    const args = isRecord(params.arguments) ? (params.arguments as JsonObject) : {}
    try {
      const value = await tool.run(args)
      const serialized = JSON.stringify(value, null, 2)
      return {
        content: [{ type: 'text', text: serialized ?? 'null' }],
        ...(isRecord(value) ? { structuredContent: value } : {}),
        isError: false,
      }
    } catch (error) {
      return {
        content: [{ type: 'text', text: textOf(error) }],
        isError: true,
      }
    }
  }

  private async readResource(params: unknown): Promise<JsonObject> {
    if (!isRecord(params) || typeof params.uri !== 'string') {
      throw new JsonRpcError(-32602, 'resources/read requires a uri.')
    }
    const uri = params.uri
    const services = this.context.services
    let mimeType = 'application/json'
    let value: unknown
    try {
      if (uri === 'relay://system/status') {
        const tool = this.toolMap.get('status')
        value = tool ? await tool.run({}) : {}
      } else if (uri === 'relay://system/config') {
        value = { config: configView(services.config.get()) }
      } else if (uri === 'relay://projects') {
        value = { items: await services.projects.list(false) }
      } else if (uri === 'relay://spaces') {
        value = { items: services.spaces.list() }
      } else if (uri === 'relay://agents') {
        value = { items: services.agents.list() }
      } else if (uri === 'relay://missions') {
        value = { items: services.missions.list() }
      } else if (uri === 'relay://runs') {
        value = services.runs.listRuns({ limit: 50, detail: false })
      } else if (uri === 'relay://inbox') {
        value = { items: services.collaboration.getInbox('pending') }
      } else if (uri === 'relay://skill/relay-control') {
        mimeType = 'text/markdown'
        value = this.skillMarkdown
      } else {
        const parsed = this.parseTemplateUri(uri)
        if (!parsed) throw new McpToolError('RESOURCE_NOT_FOUND', `Unknown resource: ${uri}`)
        const { kind, id, suffix } = parsed
        if (kind === 'mission' && !suffix) {
          value = services.missions.get(id)
        } else if (kind === 'mission' && suffix === 'collaboration') {
          value = services.collaboration.getSnapshot(id)
        } else if (kind === 'space') {
          value = { space: services.spaces.get(id) }
        } else if (kind === 'project') {
          value = { project: services.projects.get(id) }
        } else if (kind === 'agent') {
          value = { agent: services.agents.get(id) }
        } else if (kind === 'run' && !suffix) {
          value = { run: services.runs.getRunView(id, { eventLimit: 50 }) }
        } else if (kind === 'run' && suffix === 'logs') {
          mimeType = 'text/plain'
          value = await services.runs.getLogs(id, 0, 32_000)
        } else if (kind === 'run' && suffix === 'diff') {
          value = await services.runs.getDiff(id)
        } else {
          throw new McpToolError('RESOURCE_NOT_FOUND', `Unknown resource: ${uri}`)
        }
      }
    } catch (error) {
      throw new JsonRpcError(-32603, textOf(error))
    }
    const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
    return { contents: [{ uri, mimeType, text }] }
  }

  private parseTemplateUri(
    uri: string,
  ): { kind: string; id: string; suffix?: string } | undefined {
    const match = /^relay:\/\/(missions|spaces|projects|agents|runs)\/([^/]+)(?:\/([^/]+))?$/.exec(
      uri,
    )
    if (!match) return undefined
    const kind = match[1]
    const id = decodeURIComponent(match[2] ?? '')
    const suffix = match[3] ? decodeURIComponent(match[3]) : undefined
    if (!kind || !id) return undefined
    return {
      kind: kind === 'missions' ? 'mission' : kind === 'spaces' ? 'space' : kind === 'projects' ? 'project' : kind === 'agents' ? 'agent' : 'run',
      id,
      ...(suffix ? { suffix } : {}),
    }
  }

  private getPrompt(params: unknown): JsonObject {
    if (!isRecord(params) || typeof params.name !== 'string') {
      throw new JsonRpcError(-32602, 'prompts/get requires a name.')
    }
    const prompt = this.prompts.find((item) => item.name === params.name)
    if (!prompt) throw new JsonRpcError(-32602, `Unknown prompt: ${params.name}`)
    const args: Record<string, string> = {}
    if (isRecord(params.arguments)) {
      for (const [key, value] of Object.entries(params.arguments)) {
        if (typeof value === 'string') args[key] = value
      }
    }
    return {
      description: prompt.description,
      messages: [
        {
          role: 'user',
          content: { type: 'text', text: prompt.render(args) },
        },
      ],
    }
  }
}
