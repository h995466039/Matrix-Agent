import type { JsonObject, ToolDefinition } from '../types.js'
import { enumField, objectField, stringField } from '../schema.js'
import { McpToolError } from '../types.js'
import type { RelayToolContext } from './shared.js'
import { requireString, objectArg, bounded } from './shared.js'
import { currentAuthContext, authorizeAgentRequest, agentScopeDeniedMessage } from '../../auth.js'

export function apiTools(context: RelayToolContext): ToolDefinition[] {
  const { services, app, authToken } = context

  return [

    {
      name: 'api_request',
      title: 'Call any RELAY REST endpoint',
      description:
        'Escape hatch for endpoints not covered by typed tools. Calls the same in-process Fastify app and returns the HTTP status plus parsed envelope. Path must start with /api/v1/.',
      inputSchema: objectField(
        {
          method: enumField(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], 'HTTP method.'),
          path: stringField('API path beginning with /api/v1/.'),
          query: objectField({}, {
            description: 'Query parameters. Values may be strings, numbers, booleans, or arrays.',
            additionalProperties: true,
          }),
          body: objectField({}, {
            description: 'JSON request body.',
            additionalProperties: true,
          }),
        },
        { required: ['method', 'path'] },
      ),
      annotations: { destructiveHint: true, openWorldHint: false },
      run: async (args) => {
        const method = requireString(args, 'method').toUpperCase()
        const apiPath = requireString(args, 'path')
        if (!apiPath.startsWith('/api/v1/')) {
          throw new McpToolError('VALIDATION_ERROR', 'path must begin with /api/v1/.')
        }
        const url = new URL(apiPath, 'http://relay.local')
        const query = objectArg(args, 'query')
        if (query) {
          for (const [key, value] of Object.entries(query)) {
            if (value === undefined || value === null) continue
            if (Array.isArray(value)) {
              for (const item of value) url.searchParams.append(key, String(item))
            } else {
              url.searchParams.set(key, String(value))
            }
          }
        }
        const payload = objectArg(args, 'body')
        const caller = currentAuthContext()
        const callerRole = caller?.role ?? 'operator'
        if (callerRole === 'agent') {
          const decision = authorizeAgentRequest(method, url.pathname)
          if (!decision.allowed) {
            throw new McpToolError(
              'FORBIDDEN',
              agentScopeDeniedMessage(`${method} ${url.pathname}`),
            )
          }
        }
        const callerToken = caller?.token ?? authToken
        const response = await app.inject({
          method: method as 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
          url: `${url.pathname}${url.search}`,
          headers: callerToken ? { 'x-relay-token': callerToken } : {},
          ...(payload === undefined ? {} : { payload }),
        })
        const contentType = String(response.headers['content-type'] ?? '')
        let body: unknown = response.body
        if (contentType.includes('application/json')) {
          try {
            body = response.json()
          } catch {
            body = response.body
          }
        } else {
          body = bounded(response.body)
        }
        if (
          typeof body === 'object' &&
          body !== null &&
          'ok' in body &&
          (body as { ok?: unknown }).ok === false
        ) {
          const error = (body as { error?: { code?: string; message?: string; messageEn?: string; details?: unknown } }).error
          throw new McpToolError(
            error?.code ?? 'API_ERROR',
            `${error?.message ?? 'REST request failed.'} ${error?.messageEn ?? ''}`.trim(),
            error?.details,
          )
        }
        return { statusCode: response.statusCode, body }
      },
    },
  ]
}
