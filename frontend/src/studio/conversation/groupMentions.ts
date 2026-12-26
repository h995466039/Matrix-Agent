export interface GroupMentionMember {
  profileId: string
  name: string
}

/**
 * Find explicit `@BotName` mentions in a Bot group message. Longest names win
 * so one member name cannot shadow another, and each member is returned once in
 * the order they were first mentioned. ASCII names ignore case. Matches the
 * backend routing rule used by `extractGroupMentions`.
 */
export function extractGroupMentionIds(
  body: string,
  members: readonly GroupMentionMember[],
): string[] {
  const text = (body ?? '').toLowerCase()
  if (!text.includes('@')) return []
  const candidates = members
    .map((member) => ({
      profileId: member.profileId,
      name: member.name.trim().toLowerCase(),
    }))
    .filter((member) => member.name.length > 0)
    .toSorted((left, right) => right.name.length - left.name.length)
  if (!candidates.length) return []
  const matches: Array<{ index: number; profileId: string }> = []
  let cursor = 0
  while (cursor < text.length) {
    const at = text.indexOf('@', cursor)
    if (at < 0) break
    let matched: { profileId: string; name: string } | null = null
    for (const candidate of candidates) {
      if (text.startsWith(candidate.name, at + 1)) {
        matched = candidate
        break
      }
    }
    if (!matched) {
      cursor = at + 1
      continue
    }
    matches.push({ index: at, profileId: matched.profileId })
    cursor = at + 1 + matched.name.length
  }
  matches.sort((left, right) => left.index - right.index)
  const ordered: string[] = []
  for (const match of matches) {
    if (!ordered.includes(match.profileId)) ordered.push(match.profileId)
  }
  return ordered
}
