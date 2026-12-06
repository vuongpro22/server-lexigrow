import SystemPrompt from '../models/SystemPrompt.js'

export const DEFAULT_PROMPT_SCOPE_FILTER = {
  $or: [{ class: null }, { class: { $exists: false } }],
}

export function buildPromptScopeFilter(teacherId, classId = null) {
  if (classId) {
    return { teacher: teacherId, class: classId }
  }
  return { teacher: teacherId, ...DEFAULT_PROMPT_SCOPE_FILTER }
}

/**
 * Resolve the active grading SystemPrompt for a teacher and optional class.
 * Priority:
 *   1. Active prompt scoped specifically to `classId`
 *   2. Teacher's active default prompt (`class: null` / unset)
 *   3. null (caller falls back to LexiGrow built-in default prompt)
 */
export async function resolveActiveSystemPrompt({ teacherId, classId = null }) {
  if (!teacherId) return null

  if (classId) {
    const classPrompt = await SystemPrompt.findOne({
      teacher: teacherId,
      class: classId,
      status: 'active',
    }).sort({ updatedAt: -1 })
    if (classPrompt) return classPrompt
  }

  const defaultPrompt = await SystemPrompt.findOne({
    teacher: teacherId,
    status: 'active',
    ...DEFAULT_PROMPT_SCOPE_FILTER,
  }).sort({ updatedAt: -1 })

  return defaultPrompt || null
}
