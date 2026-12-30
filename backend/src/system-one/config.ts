import { z } from 'zod'
import { ApiError } from '../errors.js'
import { validateProviderEndpoint } from '../studio/provider-runtime.js'

const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)
export const profileSchema = z
  .object({
    id,
    name: z.string().trim().min(1).max(80),
    driver: z.literal('systemone-http-v1'),
    preset: z.enum(['laya', 'jev', 'compatible']),
    managed: z.boolean().default(false),
    baseUrl: z.string().max(512),
    model: z
      .string()
      .min(1)
      .max(160)
      .regex(/^[\p{L}\p{N}][\p{L}\p{N}_./:@+-]*$/u)
      .refine((s) => !s.includes('..'))
      .nullable(),
    credentialSlot: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]{0,47}$/)
      .nullable(),
    timeoutMs: z.number().int().min(100).max(15000),
  })
  .strict()

const binding = z.object({ mode: z.enum(['off', 'assist', 'observe']), profileId: id.optional() }).strict()
export const writeSchema = z
  .object({
    expectedVersion: z.number().int().nonnegative().safe(),
    enabled: z.boolean(),
    profiles: z.array(profileSchema).max(64),
    defaultBinding: binding,
    overrides: z.array(binding.extend({ scopeKey: z.string().regex(/^(studio|legacy):[^\s:]{1,128}$/) })).max(1000),
  })
  .strict()
export const probeSchema = writeSchema.pick({ expectedVersion: true }).extend({ profile: profileSchema })
export type Profile = z.infer<typeof profileSchema>
export type Config = Omit<z.infer<typeof writeSchema>, 'expectedVersion'>
export type Settings = Config & { version: number }

export const initialSettings: Settings = {
  version: 0,
  enabled: true,
  profiles: [
    {
      id: 'laya-local',
      name: 'Laya Multilingual',
      driver: 'systemone-http-v1',
      preset: 'laya',
      managed: true,
      baseUrl: '',
      model: 'multilingual',
      credentialSlot: null,
      timeoutMs: 5000,
    },
  ],
  defaultBinding: { mode: 'assist', profileId: 'laya-local' },
  overrides: [],
}

const jevHosts = ['https://api.typesafe.ai/v1', 'https://api.us.typesafe.ai/v1']
const loopbackHosts = ['127.0.0.1', '[::1]', 'localhost']

function invalid(zh: string, en: string): never {
  throw new ApiError(400, 'VALIDATION_ERROR', zh, en)
}

function canonical(raw: string) {
  const valid = validateProviderEndpoint(raw)
  if (!valid.ok || /[\\%@]|\/\.{1,2}(?:\/|$)/.test(raw) || !/^https?:\/\/[^/]+\//i.test(raw)) return null
  const url = new URL(valid.endpoint)
  if (url.pathname === '/' || url.pathname.includes('//') || /\/systemone$/i.test(url.pathname)) return null
  // Reject alternate numeric spellings of loopback addresses accepted by WHATWG URL.
  const host = raw.split('/')[2]?.toLowerCase().replace(/:\d+$/, '')
  if (valid.loopback && (!loopbackHosts.includes(url.hostname) || host !== url.hostname)) return null
  return valid
}

export function normalizeProfile(profile: Profile, port: number): Profile {
  if (profile.managed) {
    if (
      profile.preset !== 'laya' ||
      profile.model !== 'multilingual' ||
      profile.credentialSlot ||
      profile.baseUrl
    ) {
      invalid(
        '内置 Laya 使用本机多语模型和自动分配的地址。',
        'Managed Laya requires the built-in multilingual profile.',
      )
    }
    return profile
  }
  const target = canonical(profile.baseUrl)
  if (!target)
    invalid('请填写包含版本路径的 API 基址，远端服务需要 HTTPS。', 'Invalid versioned System One base URL.')
  const url = new URL(target.endpoint)
  if (target.loopback && [4080, port].includes(Number(url.port || (url.protocol === 'https:' ? 443 : 80)))) {
    invalid('请选择本机推理服务端口。', 'The control-plane port cannot be used for inference.')
  }
  if (!target.loopback && !profile.credentialSlot)
    invalid('远端模型需要专用凭据名称。', 'A credential slot is required for remote models.')
  if (profile.preset === 'jev' && !jevHosts.includes(target.endpoint))
    invalid('请选择 Jev 官方服务地址。', 'Use an official Jev endpoint.')
  if (profile.preset !== 'laya' && !profile.model) invalid('请填写模型 ID。', 'A model ID is required.')
  return { ...profile, baseUrl: target.endpoint }
}

export function normalizeConfig(config: Config, previous: Settings, spaces: Set<string>, port: number): Config {
  const profiles = config.profiles.map((p) => normalizeProfile(p, port))
  const ids = new Set(profiles.map((p) => p.id))
  const keys = new Set(config.overrides.map((o) => o.scopeKey))
  if (ids.size !== profiles.length || keys.size !== config.overrides.length) {
    invalid('模型配置或空间绑定重复。', 'Duplicate profile or space binding.')
  }
  for (const entry of [config.defaultBinding, ...config.overrides]) {
    if (entry.mode === 'off' ? !!entry.profileId : !entry.profileId || !ids.has(entry.profileId)) {
      invalid('请为每个启用的范围选择有效模型。', 'Every active binding needs a valid model profile.')
    }
  }
  for (const entry of config.overrides) {
    const retained = previous.overrides.some(
      (o) => o.scopeKey === entry.scopeKey && o.mode === entry.mode && o.profileId === entry.profileId,
    )
    if (!spaces.has(entry.scopeKey) && (config.enabled || !retained)) {
      invalid('协作空间已失效，请移除对应绑定。', 'Remove the binding to the unavailable space.')
    }
  }
  return { ...config, profiles }
}

export function resolveBinding(settings: Settings, scopeKey: string | null) {
  const override = settings.overrides.find((o) => o.scopeKey === scopeKey)
  const binding = override ?? settings.defaultBinding
  const mode = settings.enabled ? binding.mode : 'off'
  const profile = mode === 'off' ? null : (settings.profiles.find((p) => p.id === binding.profileId) ?? null)
  return { scopeKey, mode, profile, source: !settings.enabled ? 'disabled' : override ? 'override' : 'global' }
}

export function credentials(profile: Profile, env: NodeJS.ProcessEnv) {
  const location = profile.managed || canonical(profile.baseUrl)?.loopback ? 'loopback' : 'remote'
  const slot = profile.credentialSlot
  const apiKey = slot ? env[`MATRIX_STUDIO_SYSTEM_ONE_API_KEY_${slot}`]?.trim() : undefined
  const bound = slot && env[`MATRIX_STUDIO_SYSTEM_ONE_URL_${slot}`]
  const credentialState = !slot
    ? 'unneeded'
    : !apiKey || !bound
      ? 'missing'
      : canonical(bound)?.endpoint !== profile.baseUrl
        ? 'url_mismatch'
        : 'ready'
  return { location, credentialState, apiKey: credentialState === 'ready' ? apiKey : undefined }
}
