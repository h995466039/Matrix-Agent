import { UsageError } from './errors.mjs'

const BOOLEAN_FLAGS = new Set([
  '--json',
  '--help',
  '-h',
  '--version',
  '-V',
  '--no-deliver',
  '--unread',
  '--new',
  '--force',
  '--refresh',
  '--include-disabled',
  '--include-archived',
  '--default',
  '--dedicated-worktree',
  '--needs-attention',
  '--await-promise',
  '--once',
  '--mobile',
  '--touch',
])
const VALUE_FLAGS = new Set([
  '--base-url',
  '--token',
  '--timeout',
  '--path',
  '--name',
  '--code',
  '--options',
  '--limit',
  '--cursor',
  '--state',
  '--project',
  '--q',
  '--conversation',
  '--target',
  '--model',
  '--mode',
  '--reason',
  '--reasoning',
  '--body',
  '--title',
  '--engine',
  '--intent',
  '--mission',
  '--decision',
  '--note',
  '--plan-id',
  '--plan-version',
  '--digest',
  '--revision',
  '--ssh-host',
  '--root',
  '--worktree',
  '--action',
  '--kind',
  '--resolution',
  '--agent',
  '--space',
  '--profile',
  '--label',
  '--home-mode',
  '--home-path',
  '--env-refs',
  '--credential-ref',
  '--effort',
  '--prompt',
  '--client-id',
  '--timing',
  '--until',
  '--run',
  '--goal',
  '--coordinator',
  '--to',
  '--task',
  '--reply-to',
  '--description',
  '--parent',
  '--priority',
  '--labels',
  '--assignee',
  '--since',
  '--filter',
  '--after',
  '--browser',
  '--tab',
  '--ref',
  '--selector',
  '--value',
  '--x',
  '--y',
  '--url',
  '--expression',
  '--out',
  '--depth',
  '--max-nodes',
  '--worktree-mode',
  '--branch',
  '--base-ref',
  '--role',
  '--template',
  '--dir',
  '--area',
  '--key',
  '--color-scheme',
  '--reduced-motion',
  '--width',
  '--height',
  '--scale',
  '--user-agent',
])
// --wait is optional-value: boolean for send/wait commands, seconds for `collab inbox --wait <sec>`.
const OPTIONAL_VALUE_FLAGS = new Set(['--wait'])
const ALL_FLAGS = new Set([...BOOLEAN_FLAGS, ...VALUE_FLAGS, ...OPTIONAL_VALUE_FLAGS])

export const GLOBAL_FLAGS = new Set([
  '--base-url',
  '--token',
  '--json',
  '--timeout',
  '--help',
  '-h',
  '--version',
  '-V',
])

export function parseArgv(argv) {
  const flags = new Map()
  const positionals = []
  const push = (name, value) => {
    const list = flags.get(name) ?? []
    list.push(value)
    flags.set(name, list)
  }

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '--') {
      positionals.push(...argv.slice(index + 1))
      break
    }
    if (token === '-h' || token === '-V') {
      push(token, 'true')
      continue
    }
    if (token.startsWith('--')) {
      let name = token
      let inline
      const eq = token.indexOf('=')
      if (eq >= 0) {
        name = token.slice(0, eq)
        inline = token.slice(eq + 1)
      }
      if (!ALL_FLAGS.has(name)) throw new UsageError(`未知选项 ${name}`)
      if (OPTIONAL_VALUE_FLAGS.has(name)) {
        if (inline !== undefined) {
          if (inline === '') throw new UsageError(`选项 ${name} 缺少参数值`)
          push(name, inline)
          continue
        }
        const next = argv[index + 1]
        if (next !== undefined && !next.startsWith('-') && /^\d+(?:\.\d+)?$/.test(next)) {
          push(name, next)
          index += 1
        } else {
          push(name, 'true')
        }
        continue
      }
      if (BOOLEAN_FLAGS.has(name)) {
        if (inline !== undefined && inline !== 'true' && inline !== 'false') {
          throw new UsageError(`选项 ${name} 不接受参数值`)
        }
        push(name, inline === 'false' ? 'false' : 'true')
        continue
      }
      let value
      if (inline !== undefined) {
        value = inline
      } else {
        const next = argv[index + 1]
        if (next === undefined || ALL_FLAGS.has(next)) {
          throw new UsageError(`选项 ${name} 缺少参数值`)
        }
        value = next
        index += 1
      }
      push(name, value)
      continue
    }
    if (token.startsWith('-') && token.length > 1) throw new UsageError(`未知选项 ${token}`)
    positionals.push(token)
  }
  return { flags, positionals }
}

export function flagValues(flags, name) {
  return flags.get(name) ?? []
}

export function hasFlag(flags, name) {
  const values = flags.get(name)
  return Boolean(values && values[values.length - 1] !== 'false')
}

export function singleFlag(flags, name, options = {}) {
  const values = flagValues(flags, name)
  if (values.length > 1) throw new UsageError(`选项 ${name} 只能出现一次`)
  const value = values[0]
  if (options.required && (value === undefined || value === '')) {
    throw new UsageError(`缺少必需选项 ${name}`)
  }
  return value
}

export function multiFlag(flags, name) {
  return flagValues(flags, name)
}

export function assertAllowedFlags(flags, allowed) {
  for (const name of flags.keys()) {
    if (GLOBAL_FLAGS.has(name)) continue
    if (!allowed.includes(name)) throw new UsageError(`当前命令不支持选项 ${name}`)
  }
}
