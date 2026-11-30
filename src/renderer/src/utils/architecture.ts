import { useCallback, useEffect, useSyncExternalStore } from 'react'
import type { ArchitectureLibrary, SavedArchitecture } from '@shared/types'

interface LibrarySnapshot {
  library: ArchitectureLibrary | null
  revision: number
  error?: string
}

const unloaded: LibrarySnapshot = { library: null, revision: 0 }
const entries = new Map<string, LibrarySnapshot>()
const listeners = new Map<string, Set<() => void>>()
const queues = new Map<string, Promise<unknown>>()
const libraryStorageKey = (key: string) => `timber-architecture-library:${key}`

function publish(key: string, snapshot: LibrarySnapshot): void {
  entries.set(key, snapshot)
  listeners.get(key)?.forEach((notify) => notify())
}

async function writeLibrary(key: string, library: ArchitectureLibrary): Promise<void> {
  if (window.timber) await window.timber.writeArchLibrary(key, library)
  else localStorage.setItem(libraryStorageKey(key), JSON.stringify(library))
}

function legacyDiagram(key: string): SavedArchitecture | null {
  try {
    const old = JSON.parse(localStorage.getItem(`timber-current-architecture:${key}`) ?? 'null')
    if (old?.spec?.diagram_type !== 'architecture' || !Array.isArray(old.spec.components)) return null
    return {
      id: crypto.randomUUID(), name: old.spec.meta?.title?.trim() || '已保存架构图', spec: old.spec,
      prompt: typeof old.prompt === 'string' ? old.prompt : undefined,
      updatedAt: typeof old.updatedAt === 'string' ? old.updatedAt : new Date().toISOString()
    }
  } catch { return null }
}

// Serialize loads and writes per project so a rename, selection or AI result cannot clobber another edit.
function enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
  const next = (queues.get(key) ?? Promise.resolve()).catch(() => {}).then(task)
  queues.set(key, next)
  const clear = () => { if (queues.get(key) === next) queues.delete(key) }
  void next.then(clear, clear)
  return next
}

async function loadLibrary(key: string): Promise<ArchitectureLibrary> {
  const loaded = entries.get(key)?.library
  if (loaded) return loaded
  try {
    let library = window.timber ? await window.timber.readArchLibrary(key)
      : JSON.parse(localStorage.getItem(libraryStorageKey(key)) ?? 'null') as ArchitectureLibrary | null
    if (!library) {
      const legacy = legacyDiagram(key)
      library = legacy ? { activeId: legacy.id, diagrams: [legacy] } : { activeId: null, diagrams: [] }
      if (legacy) await writeLibrary(key, library)
    }
    publish(key, { library, revision: entries.get(key)?.revision ?? 0 })
    return library
  } catch (error) {
    publish(key, { ...unloaded, error: error instanceof Error ? error.message : String(error) })
    throw error
  }
}

export function useArchitectureLibrary(key: string): LibrarySnapshot {
  const subscribe = useCallback((notify: () => void) => {
    const set = listeners.get(key) ?? new Set<() => void>()
    listeners.set(key, set)
    set.add(notify)
    return () => {
      set.delete(notify)
      if (!set.size) listeners.delete(key)
    }
  }, [key])
  const snapshot = useSyncExternalStore(subscribe, () => entries.get(key) ?? unloaded)
  useEffect(() => {
    if (key) void enqueue(key, () => loadLibrary(key)).catch(() => {})
  }, [key])
  return snapshot
}

export function updateArchitectureLibrary(
  key: string,
  edit: (library: ArchitectureLibrary) => ArchitectureLibrary,
  navigate = false
): Promise<void> {
  return enqueue(key, async () => {
    const prior = await loadLibrary(key)
    const library = edit(prior)
    if (prior !== library) await writeLibrary(key, library)
    if (prior !== library || navigate) {
      const revision = (entries.get(key)?.revision ?? 0) + Number(navigate || prior.activeId !== library.activeId)
      publish(key, { library, revision })
    }
  })
}

export function selectArchitecture(key: string, id: string | null): Promise<void> {
  return enqueue(key, async () => {
    const prior = await loadLibrary(key)
    if (id && !prior.diagrams.some((item) => item.id === id)) return
    const revision = (entries.get(key)?.revision ?? 0) + 1
    const library = prior.activeId === id ? prior : { ...prior, activeId: id }
    publish(key, { library, revision })
    if (library === prior) return
    try { await writeLibrary(key, library) }
    catch (error) {
      publish(key, { library: prior, revision: revision + 1 })
      throw error
    }
  })
}

export function availableDiagramName(library: ArchitectureLibrary, requested: string, exceptId?: string): string {
  const names = new Set(['源码图', ...library.diagrams.filter((item) => item.id !== exceptId).map((item) => item.name)])
  const base = requested.trim().slice(0, 80)
  if (base && !names.has(base)) return base
  for (let i = base ? 2 : 1; ; i++) {
    const name = `${base || '架构图'} ${i}`
    if (!names.has(name)) return name
  }
}
