import type { AppView, DocTab, State } from '../store'

export interface ProjectWorkspace {
  tabs: DocTab[]
  activeTabId: string | null
}

interface StoredWorkspace {
  id: string
  version: number
  workspace: ProjectWorkspace | null
}

const LEGACY_KEY = 'timber-project-workspaces-v1'
const BACKUP = 'timber-workspace-backup-v2:'
export const ACTIVE_PROJECT_KEY = 'timber-active-project'
const projectViews = new Map<string, AppView>()
const projectViewKey = (id: string): string => `timber-workspace-view-v1:${id}`

export function readProjectView(id: string): AppView {
  const remembered = projectViews.get(id)
  if (remembered) return remembered
  try {
    const value = localStorage.getItem(projectViewKey(id))
    if (value === 'resources' || value === 'architecture' || value === 'history') return value
  } catch { /* View preferences are optional. */ }
  return 'resources'
}

export function rememberProjectView(id: string, view: AppView): void {
  projectViews.set(id, view)
  try { localStorage.setItem(projectViewKey(id), view) } catch { /* Keep the preference for this session. */ }
}

export function forgetProjectView(id: string): void {
  projectViews.delete(id)
  try { localStorage.removeItem(projectViewKey(id)) } catch { /* The project is already removed. */ }
}

function restore(workspace: Partial<ProjectWorkspace> | null): ProjectWorkspace | undefined {
  if (!workspace || !Array.isArray(workspace.tabs)) return
  const ids = new Set<string>()
  const tabs = workspace.tabs.flatMap((tab, index): DocTab[] => {
    if (!tab || typeof tab.path !== 'string' || !tab.path) return []
    let id = typeof tab.id === 'string' && tab.id ? tab.id : `restored-${index}`
    while (ids.has(id)) id += '-copy'
    ids.add(id)
    const revision = typeof tab.revision === 'string' && /^[0-9a-f]{40,64}$/i.test(tab.revision) ? tab.revision : undefined
    const externalUrl = typeof tab.externalUrl === 'string' && /^https?:\/\//i.test(tab.externalUrl) ? tab.externalUrl : undefined
    const dirty = !revision && !externalUrl && tab.dirty === true && typeof tab.draft === 'string'
    return [{
      id, path: tab.path, revision, externalUrl, pinned: tab.pinned === true || dirty,
      mode: tab.mode === 'source' ? 'source' : 'read',
      draft: dirty ? tab.draft : '', dirty, recovered: dirty,
      baseHash: typeof tab.baseHash === 'string' ? tab.baseHash : undefined,
      scrollTop: Number.isFinite(tab.scrollTop) ? Math.max(0, tab.scrollTop) : 0
    }]
  })
  if (!tabs.length) return
  const activeTabId = tabs.find((tab) => tab.id === workspace.activeTabId)?.id ?? tabs[0].id
  return { tabs, activeTabId }
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('timber-workspaces', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('projects', { keyPath: 'id' })
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
    request.onblocked = () => reject(new Error('工作区存储被占用'))
  })
}

function readAll(db: IDBDatabase): Promise<StoredWorkspace[]> {
  return new Promise((resolve, reject) => {
    const request = db.transaction('projects').objectStore('projects').getAll()
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

function writeAll(db: IDBDatabase, records: StoredWorkspace[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('projects', 'readwrite')
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(tx.error)
    const store = tx.objectStore('projects')
    try {
      for (const record of records) store.put(record)
    } catch (error) {
      tx.abort()
      reject(error)
    }
  })
}

// Only changed projects are cloned. Clean documents stay in memory and are reloaded from disk.
export const projectWorkspaces = new Map<string, ProjectWorkspace>()
const pending = new Map<string, number>()
let database: IDBDatabase | undefined
let timer: ReturnType<typeof setTimeout> | undefined
let version = Date.now() * 1000
let migrating = false
let warn: (message: string) => void = () => {}
let loading: Promise<void> | undefined

export function loadProjectWorkspaces(onError: (message: string) => void): Promise<void> {
  warn = onError
  return loading ??= load()
}

async function load(): Promise<void> {
  const versions = new Map<string, number>()
  const apply = (record: StoredWorkspace, migrate = false) => {
    if (!record || !record.id || !Number.isSafeInteger(record.version) || record.version < (versions.get(record.id) ?? 0)) return
    const workspace = restore(record.workspace)
    if (workspace) projectWorkspaces.set(record.id, workspace)
    else projectWorkspaces.delete(record.id)
    version = Math.max(record.version, version)
    versions.set(record.id, record.version)
    if (migrate) pending.set(record.id, record.version)
    else pending.delete(record.id)
  }
  try {
    const raw = localStorage.getItem(LEGACY_KEY)
    if (raw) {
      const saved = JSON.parse(raw) as Record<string, ProjectWorkspace>
      for (const [id, workspace] of Object.entries(saved)) apply({ id, workspace, version: 0 }, true)
      migrating = true
    }
  } catch { warn('无法读取旧版工作区，已保留原始数据') }
  if (typeof indexedDB !== 'undefined') {
    try {
      const db = await openDatabase()
      for (const record of await readAll(db)) apply(record)
      database = db
    } catch { warn('无法读取工作区数据库，暂用本机备用存储，请检查磁盘空间') }
  }
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (!key?.startsWith(BACKUP)) continue
      try {
        const record = JSON.parse(localStorage.getItem(key)!) as StoredWorkspace
        if (key === BACKUP + record.id) apply(record, !!database)
      } catch { warn('有一份工作区备份无法读取，已保留原始数据') }
    }
  } catch { warn('无法读取工作区备用存储') }
  refreshRecovered()
  if (pending.size || migrating) await persist()
}

function records(): StoredWorkspace[] {
  return Array.from(pending, ([id, version]) => {
    const workspace = projectWorkspaces.get(id)
    return {
      id, version,
      workspace: workspace ? {
        activeTabId: workspace.activeTabId,
        tabs: workspace.tabs.map(({ doc: _doc, recovered: _recovered, ...tab }) => ({
          ...tab, draft: tab.dirty ? tab.draft : ''
        }))
      } : null
    }
  })
}

function done(record: StoredWorkspace): void {
  if (pending.get(record.id) === record.version) pending.delete(record.id)
}

function backup(batch: StoredWorkspace[]): boolean {
  let ok = true
  for (const record of batch) {
    if (pending.get(record.id) !== record.version) continue
    try {
      localStorage.setItem(BACKUP + record.id, JSON.stringify(record))
      done(record)
    } catch { ok = false }
  }
  return ok
}

async function persist(): Promise<void> {
  const batch = records()
  let stored = false
  if (database && batch.length) {
    try {
      await writeAll(database, batch)
      stored = true
      for (const record of batch) {
        if (pending.get(record.id) !== record.version) continue
        done(record)
        try { localStorage.removeItem(BACKUP + record.id) } catch { /* A newer DB version wins on restart. */ }
      }
    } catch { /* Try the synchronous fallback without marking a failed write as durable. */ }
  }
  if (!stored && !backup(batch)) warn('工作区备份失败，请检查磁盘空间并手动保存未写入的文件')
  if (migrating && !pending.size) {
    try { localStorage.removeItem(LEGACY_KEY); migrating = false } catch { /* Newer per-project entries take precedence. */ }
  }
}

type Recovered = { projectId: string; tab: DocTab }

let recovered: Recovered[] = []
const recoveryListeners = new Set<() => void>()
export const recoverySnapshot = () => recovered
export function subscribeRecovery(listener: () => void): () => void {
  recoveryListeners.add(listener)
  return () => recoveryListeners.delete(listener)
}

function refreshRecovered(): void {
  const next: Recovered[] = []
  for (const [projectId, workspace] of projectWorkspaces) {
    for (const tab of workspace.tabs) if (tab.recovered && tab.dirty) next.push({ projectId, tab })
  }
  if (next.length === recovered.length && next.every(({ projectId, tab }, i) =>
    projectId === recovered[i].projectId && tab.id === recovered[i].tab.id && tab.path === recovered[i].tab.path)) return
  recovered = next
  recoveryListeners.forEach((fn) => fn())
}

export function updateWorkspace(id: string, workspace: ProjectWorkspace | null): void {
  if (workspace) projectWorkspaces.set(id, workspace)
  else projectWorkspaces.delete(id)
  if (recovered.some((item) => item.projectId === id)) refreshRecovered()
  pending.set(id, ++version)
  // A continuous stream of edits must not postpone recovery indefinitely.
  timer ??= setTimeout(() => {
    timer = undefined
    void persist()
  }, 300)
}

export function snapshotProjectWorkspace(s: State, captureScroll = false): void {
  if (!s.activeProjectId) return
  const current = s.tabs.find((tab) => tab.id === s.activeTabId)
  const scrollTop = captureScroll && s.view === 'resources'
    ? document.querySelector('.reader-body')?.scrollTop ?? current?.scrollTop ?? 0
    : current?.scrollTop ?? 0
  const previous = projectWorkspaces.get(s.activeProjectId)
  // The store subscription already captured every tab edit. On a retry after
  // a quota error, do not requeue an identical, already committed scroll position.
  if (captureScroll && previous?.activeTabId === s.activeTabId &&
    (previous.tabs.find((t) => t.id === s.activeTabId)?.scrollTop ?? 0) === scrollTop) return
  const tabs = current && current.scrollTop !== scrollTop
    ? s.tabs.map((tab) => tab === current ? { ...tab, scrollTop } : tab)
    : s.tabs
  if (previous?.tabs === tabs && previous.activeTabId === s.activeTabId) return
  updateWorkspace(s.activeProjectId, { tabs, activeTabId: s.activeTabId })
}

// IndexedDB transactions may be aborted during unload. Journal just the outstanding projects.
export function flushWorkspaceBackup(): boolean {
  const ok = backup(records())
  if (!ok) void persist()
  return ok || !Array.from(pending.keys()).some((id) => projectWorkspaces.get(id)?.tabs.some((t) => t.dirty))
}
