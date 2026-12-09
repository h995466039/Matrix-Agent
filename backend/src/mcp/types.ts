export type JsonObject = Record<string, unknown>

export interface ToolAnnotations {
  title?: string
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

export interface ToolDefinition {
  name: string
  title: string
  description: string
  inputSchema: JsonObject
  annotations?: ToolAnnotations
  run: (args: JsonObject) => Promise<unknown> | unknown
}

export interface ResourceDefinition {
  uri: string
  name: string
  description: string
  mimeType: string
}

export interface ResourceTemplateDefinition {
  uriTemplate: string
  name: string
  description: string
  mimeType: string
}

export interface PromptArgument {
  name: string
  description: string
  required?: boolean
}

export interface PromptDefinition {
  name: string
  title: string
  description: string
  arguments: PromptArgument[]
  render: (args: Record<string, string>) => string
}

export interface McpContent {
  type: 'text'
  text: string
}

export interface ToolCallResult {
  content: McpContent[]
  structuredContent?: unknown
  isError?: boolean
}

export class McpToolError extends Error {
  readonly code: string
  readonly details?: unknown

  constructor(code: string, message: string, details?: unknown) {
    super(message)
    this.name = 'McpToolError'
    this.code = code
    this.details = details
  }
}
