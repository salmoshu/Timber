export type ProjectActivity = Record<string, { changedAt?: number; pinnedAt?: number }>

const key = 'timber-project-activity-v1'

export function readProjectActivity(): ProjectActivity {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(key) ?? '{}')
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const values = Object.entries(raw).flatMap(([id, entry]) => {
      if (!entry || typeof entry !== 'object') return []
      const timestamp = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
      const { changedAt, pinnedAt } = entry as Record<string, unknown>
      return [[id, { changedAt: timestamp(changedAt), pinnedAt: timestamp(pinnedAt) }]] as const
    })
    return Object.fromEntries(values)
  } catch { return {} }
}

export function writeProjectActivity(activity: ProjectActivity): void {
  try { localStorage.setItem(key, JSON.stringify(activity)) } catch { /* The current session still keeps its order. */ }
}

export function sortProjectActivity<T extends { id: string; addedAt: string }>(projects: readonly T[], activity: ProjectActivity): T[] {
  const changed = (project: T) => Math.max(Date.parse(project.addedAt) || 0, activity[project.id]?.changedAt ?? 0)
  return [...projects].sort((a, b) =>
    (activity[b.id]?.pinnedAt ?? 0) - (activity[a.id]?.pinnedAt ?? 0) || changed(b) - changed(a))
}
