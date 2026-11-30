import { useEffect, useSyncExternalStore } from 'react'
import type { ProviderModel } from '@shared/types'
import { apiFor, useStore } from '../store'
import type { ArchAgentBackend } from './archAgentOptions'

interface Catalog { state: 'idle' | 'loading' | 'ready' | 'error'; models: ProviderModel[] }
interface Entry { catalog: Catalog; baseUrl: string; apiKey: string; until: number }
const EMPTY: Catalog = { state: 'idle', models: [] }
const cache = new Map<string, Entry>()
const listeners = new Set<() => void>()
const subscribe = (fn: () => void) => {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}
const notify = () => listeners.forEach((listener) => listener())

/** One discovery request per provider and host, shared by settings and composers. */
export function useModelCatalog(agent: ArchAgentBackend, projectId?: string | null, enabled = true) {
  const remoteId = projectId?.match(/^(rm-[a-z0-9]+):/)?.[1] ?? ''
  const remote = useStore((state) => remoteId ? state.remotes.find((item) => item.id === remoteId) : undefined)
  const baseUrl = useStore((state) => agent === 'api' ? state.settings.ai.baseUrl.trim() : '')
  const apiKey = useStore((state) => agent === 'api' ? state.settings.ai.apiKey.trim() : '')
  const key = `${remoteId ? `${remoteId}@${remote?.host}:${remote?.port}` : 'local'}/${agent}`
  const available = (!remoteId || !!remote?.connected) && (agent !== 'api' || !!(baseUrl && apiKey))

  function matchingEntry() {
    const entry = cache.get(key)
    return entry?.baseUrl === baseUrl && entry.apiKey === apiKey ? entry : undefined
  }
  const catalog = useSyncExternalStore(subscribe, () => available ? matchingEntry()?.catalog ?? EMPTY : EMPTY)

  function request(force = false) {
    if (!available) return
    const before = matchingEntry()
    if (before?.catalog.state === 'loading' || (!force && before && before.until > Date.now())) return
    const entry: Entry = { catalog: { state: 'loading', models: before?.catalog.models ?? [] }, baseUrl, apiKey, until: 0 }
    cache.delete(key)
    cache.set(key, entry)
    if (cache.size > 32) cache.delete(cache.keys().next().value!)
    notify()
    const set = (state: 'ready' | 'error', models: ProviderModel[]) => {
      if (cache.get(key) !== entry) return
      entry.catalog = { state, models }
      entry.until = Date.now() + (state === 'ready' ? 300_000 : 20_000)
      notify()
    }
    void apiFor<{ models: ProviderModel[] }>(projectId)('POST', '/api/ai/models', {
      agent, ai: agent === 'api' ? { baseUrl, apiKey } : undefined
    }).then((data) => set('ready', Array.isArray(data.models) ? data.models : []),
      () => set('error', before?.catalog.models ?? []))
  }

  useEffect(() => {
    if (!enabled) return
    if (agent !== 'api') { request(); return }
    const timer = window.setTimeout(() => request(), 350)
    return () => window.clearTimeout(timer)
  }, [key, enabled, available, baseUrl, apiKey])

  return { ...catalog, available, refresh: () => request(true), discover: () => request() }
}
