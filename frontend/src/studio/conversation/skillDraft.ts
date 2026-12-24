/**
 * Pure skill insertion / binding helpers shared by the Library page and the
 * conversation Composer. No runtime imports so unit tests can load this file
 * directly.
 */

export interface DraftSkillBindingLike {
  id: string
  key: string
  version: number
  insertedText: string
}

export interface SkillLike {
  id: string
  key: string
  version: number
  name?: string
  description?: string
  enabled?: boolean
  available?: boolean
  reason?: string | null
  body?: string
  projectId?: string | null
}

export type PlanSkillInsertionResult =
  | {
      ok: true
      body: string
      command: string
      skillBindings: DraftSkillBindingLike[]
    }
  | {
      ok: false
      code: 'disabled' | 'unavailable' | 'invalid'
      message: string
    }

export function filterActiveSkillBindings<T extends DraftSkillBindingLike>(
  bindings: T[] | null | undefined,
  body: string | null | undefined,
): T[] {
  if (!bindings?.length) return []
  const text = body ?? ''
  return bindings.filter(
    (binding) => binding.insertedText.length > 0 && text.includes(binding.insertedText),
  )
}

export function skillCommandText(skill: Pick<SkillLike, 'key' | 'description'>, template?: string | null): string {
  const instruction = (template ?? '').trim() || (skill.description ?? '').trim()
  return (instruction ? `/${skill.key} ${instruction}` : `/${skill.key}`).trim()
}

/**
 * Shared "use skill in conversation" logic. Without a start/end range the
 * command is appended (LibraryPage behavior); with a range it replaces the
 * slash-trigger query in the Composer.
 */
export function planSkillInsertion(input: {
  body: string
  skill: SkillLike
  template?: string | null
  existingBindings?: DraftSkillBindingLike[]
  start?: number
  end?: number
}): PlanSkillInsertionResult {
  const { skill } = input
  if (!skill || typeof skill.id !== 'string' || !skill.id || typeof skill.key !== 'string' || !skill.key) {
    return { ok: false, code: 'invalid', message: '技能信息不完整，无法插入。' }
  }
  if (skill.enabled === false) {
    return {
      ok: false,
      code: 'disabled',
      message: skill.reason || '请先在技能库中启用该技能。',
    }
  }
  if (skill.available === false) {
    return {
      ok: false,
      code: 'unavailable',
      message: skill.reason || '当前会话无法使用该技能。',
    }
  }
  const command = skillCommandText(skill, input.template)
  const currentBody = input.body ?? ''
  let nextBody: string
  if (input.start !== undefined || input.end !== undefined) {
    const start = Math.max(0, Math.min(input.start ?? currentBody.length, currentBody.length))
    const end = Math.max(start, Math.min(input.end ?? start, currentBody.length))
    nextBody = currentBody.slice(0, start) + command + currentBody.slice(end)
  } else {
    const separator = !currentBody ? '' : /\s$/.test(currentBody) ? '' : '\n'
    nextBody = `${currentBody}${separator}${command}`
  }
  const existing = filterActiveSkillBindings(input.existingBindings, currentBody)
  const binding: DraftSkillBindingLike = {
    id: skill.id,
    key: skill.key,
    version: skill.version,
    insertedText: command,
  }
  const duplicate = existing.some(
    (item) =>
      item.id === binding.id &&
      item.key === binding.key &&
      item.version === binding.version &&
      item.insertedText === binding.insertedText,
  )
  return {
    ok: true,
    body: nextBody,
    command,
    skillBindings: duplicate ? existing : [...existing, binding],
  }
}

export function removeSkillBinding(
  bindings: DraftSkillBindingLike[] | null | undefined,
  bindingId: string,
  body: string,
): { body: string; skillBindings: DraftSkillBindingLike[] } {
  const list = bindings ?? []
  const target = list.find((binding) => binding.id === bindingId)
  if (!target) return { body, skillBindings: [...list] }
  let nextBody = body
  const index = body.indexOf(target.insertedText)
  if (index >= 0 && target.insertedText) {
    const before = body.slice(0, index)
    let after = body.slice(index + target.insertedText.length)
    if (after.startsWith('\n') && (before === '' || before.endsWith('\n'))) {
      after = after.slice(1)
    } else if (after === '' && before.endsWith('\n')) {
      nextBody = before.slice(0, -1)
      after = ''
      return {
        body: nextBody,
        skillBindings: list.filter((binding) => binding.id !== bindingId),
      }
    }
    nextBody = before + after
  }
  return {
    body: nextBody,
    skillBindings: list.filter((binding) => binding.id !== bindingId),
  }
}

export function enabledAvailableSkills<T extends SkillLike>(
  skills: T[] | null | undefined,
  query = '',
): T[] {
  const term = query.trim().toLowerCase()
  return (skills ?? []).filter((skill) => {
    if (skill.enabled === false || skill.available === false) return false
    if (!term) return true
    return [skill.key, skill.name ?? '', skill.description ?? '']
      .join(' ')
      .toLowerCase()
      .includes(term)
  })
}

export type SlashResolution =
  | {
      ok: true
      skillBindings: DraftSkillBindingLike[]
      addedBindings: DraftSkillBindingLike[]
    }
  | {
      ok: false
      code: 'unsupported' | 'disabled' | 'unavailable'
      key: string
      message: string
    }

const SLASH_LINE = /^\/([a-z][a-z0-9-]{0,47})(?=\s|$)(.*)$/

/**
 * Resolve skill commands typed by hand instead of picked from the menu.
 * Recognized active skills get a real versioned binding; unknown slash
 * commands are rejected explicitly instead of being sent as plain text.
 * Existing built-in slash commands must still be picked from the menu.
 */
export function resolveTypedSlashSkills(input: {
  body: string
  skills: SkillLike[] | null | undefined
  existingBindings?: DraftSkillBindingLike[]
  knownCommands?: readonly string[]
}): SlashResolution {
  const body = input.body ?? ''
  const existing = filterActiveSkillBindings(input.existingBindings, body)
  const added: DraftSkillBindingLike[] = []
  const known = new Set((input.knownCommands ?? []).map((name) => name.replace(/^\//, '')))
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim()
    const match = SLASH_LINE.exec(line)
    if (!match) continue
    const key = match[1] ?? ''
    if (!key) continue
    const skill = (input.skills ?? []).find((entry) => entry.key === key)
    if (skill) {
      if (skill.enabled === false) {
        return {
          ok: false,
          code: 'disabled',
          key,
          message: `技能 /${key} 已停用；请先在技能库启用，未发送。`,
        }
      }
      if (skill.available === false) {
        return {
          ok: false,
          code: 'unavailable',
          key,
          message: `技能 /${key} 当前不可用${skill.reason ? `（${skill.reason}）` : ''}，未发送。`,
        }
      }
      const already = [...existing, ...added].some(
        (binding) =>
          binding.id === skill.id &&
          binding.key === skill.key &&
          binding.version === skill.version &&
          body.includes(binding.insertedText),
      )
      if (!already) {
        added.push({
          id: skill.id,
          key: skill.key,
          version: skill.version,
          insertedText: line,
        })
      }
      continue
    }
    if (known.has(key)) {
      return {
        ok: false,
        code: 'unsupported',
        key,
        message: `斜杠命令 /${key} 请从 / 菜单选择后执行；手动输入不会直接发送。`,
      }
    }
    return {
      ok: false,
      code: 'unsupported',
      key,
      message: `不支持的斜杠命令 /${key}：未找到已启用并可用的技能，未发送。`,
    }
  }
  return { ok: true, skillBindings: [...existing, ...added], addedBindings: added }
}
