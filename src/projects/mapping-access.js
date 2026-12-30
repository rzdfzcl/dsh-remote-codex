// Local-folder mapping permissions: 只读 (read), 读写 (write), 完全访问 (full).
// The dialog may select several levels; the effective access is the highest one.

export const MAPPING_ACCESS_LEVELS = Object.freeze(['read', 'write', 'full'])

const RANK = new Map(MAPPING_ACCESS_LEVELS.map((level, index) => [level, index]))

export function isMappingAccess(value) {
  return typeof value === 'string' && RANK.has(value)
}

/**
 * Resolve the permission selection sent by the workspace dialog.
 * - undefined/null: not provided; the legacy default (full) applies.
 * - a string or an array of levels: the highest selected level.
 * - an empty array, an unknown level, or any other type: null (invalid).
 */
export function resolveMappingAccess(value) {
  if (value === undefined || value === null) return undefined
  const selected = Array.isArray(value) ? value : [value]
  if (selected.length === 0) return null
  let effective
  for (const level of selected) {
    if (!isMappingAccess(level)) return null
    if (effective === undefined || RANK.get(level) > RANK.get(effective)) effective = level
  }
  return effective ?? null
}

/**
 * Effective access of a stored mapping.
 * Legacy mapping files have no `access` field and keep full access (the old
 * "允许实时读写" behavior). A stored value that is not a known level must never
 * grant more than read.
 */
export function mappingAccess(mapping) {
  const value = mapping && typeof mapping === 'object' ? mapping.access : undefined
  if (value === undefined || value === null) return 'full'
  return isMappingAccess(value) ? value : 'read'
}
