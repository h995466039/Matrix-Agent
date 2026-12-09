export type JsonSchema = Record<string, unknown>

export function stringField(description: string, extra: JsonSchema = {}): JsonSchema {
  return { type: 'string', description, ...extra }
}

export function numberField(description: string, extra: JsonSchema = {}): JsonSchema {
  return { type: 'number', description, ...extra }
}

export function integerField(description: string, extra: JsonSchema = {}): JsonSchema {
  return { type: 'integer', description, ...extra }
}

export function booleanField(description: string): JsonSchema {
  return { type: 'boolean', description }
}

export function enumField(values: readonly string[], description: string): JsonSchema {
  return { type: 'string', enum: [...values], description }
}

export function arrayField(items: JsonSchema, description: string): JsonSchema {
  return { type: 'array', items, description }
}

export function objectField(
  properties: Record<string, JsonSchema>,
  options: { description?: string; required?: string[]; additionalProperties?: boolean } = {},
): JsonSchema {
  return {
    type: 'object',
    ...(options.description ? { description: options.description } : {}),
    properties,
    ...(options.required && options.required.length ? { required: options.required } : {}),
    additionalProperties: options.additionalProperties ?? false,
  }
}

export function emptySchema(): JsonSchema {
  return objectField({})
}
