import type { StudioProviderProtocol } from '../api'

/**
 * Pure provider protocol helpers shared by Studio settings. Keep this module
 * free of runtime imports so Node tests can import it directly with type
 * stripping.
 */

export const SUPPORTED_PROVIDER_PROTOCOLS = [
  'openai-compatible',
  'openai-responses',
] as const satisfies readonly StudioProviderProtocol[]

export type SupportedProviderProtocol = (typeof SUPPORTED_PROVIDER_PROTOCOLS)[number]

export const DEFAULT_PROVIDER_PROTOCOL: SupportedProviderProtocol = 'openai-compatible'

const LEGACY_PROVIDER_PROTOCOL_LABELS: Record<string, string> = {
  anthropic: 'Anthropic Messages',
  gemini: 'Google Gemini',
  ollama: 'Ollama',
}

/** Empty/null protocols keep their historical "supported" treatment for old rows. */
export function isSupportedProviderProtocol(protocol?: string | null): boolean {
  if (!protocol) return true
  return SUPPORTED_PROVIDER_PROTOCOLS.some((item) => item === protocol)
}

export function providerProtocolLabel(protocol: string): string {
  if (protocol === 'openai-compatible') return 'OpenAI 兼容（Chat Completions）'
  if (protocol === 'openai-responses') return 'OpenAI Responses'
  const legacy = LEGACY_PROVIDER_PROTOCOL_LABELS[protocol]
  return legacy ? `${legacy}（暂不支持）` : `${protocol}（暂不支持）`
}
