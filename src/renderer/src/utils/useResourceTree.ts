import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { DOC_FORMAT_GROUPS, type DocNode } from '@shared/types'
import { apiFor, CODE_EXTS, RESOURCE_TREE_INVALIDATED, type ResourceTreeInvalidation } from '../store'

export interface ResourceDirectory {
  children: DocNode[]
  loading: boolean
  error?: string
  offset: number
  nextOffset?: number
  total?: number
}

export interface ResourceTreeOptions {
  projectId?: string | null
  enabled: boolean
  docsOnly: boolean
  docFormats: readonly string[]
  expanded: ReadonlySet<string>
  query: string
  revision?: string
}

interface DirectoryPage {
  mode: 'directory'
  path: string
  children: DocNode[]
  revision: string
  offset: number
  nextOffset?: number
  total: number
}

interface NameResponse {
  mode: 'name-search'
  matches: DocNode[]
  revision?: string
  truncated?: boolean
}

interface Names {
  items: DocNode[]
  loading: boolean
  error?: string
  truncated: boolean
}

type CachedDirectory = ResourceDirectory & { revision?: string }
type Directories = Record<string, CachedDirectory>
type Snapshot = { directories: Directories; names: Names; query: string; legacy: boolean; truncated?: boolean }
type DirectoryRequest = { path: string; offset: number; revision?: string; focus?: string; abort: AbortController; done: Promise<void>; finish(): void }

const PAGE_SIZE = 200
const CHECK_BATCH = 64
const IDLE_CACHE_PAGES = 48
const MAX_DIRECTORY_READS = 4
const NAME_DEBOUNCE_MS = 250
const CHECK_INTERVAL_MS = 3000

const emptyNames: Names = { items: [], loading: false, truncated: false }
const loadingNames: Names = { ...emptyNames, loading: true }
const legacySelectors = CODE_EXTS.join(',')

function copyDirectories(directories: Directories): Directories {
  // Paths like __proto__ and constructor are valid names, not properties.
  return Object.assign(Object.create(null), directories)
}

function legacyNameMatch(files: DocNode[], query: string): Names {
  const needle = query.toLowerCase()
  const items: DocNode[] = []
  for (const file of files) {
    if (!file.path.toLowerCase().includes(needle)) continue
    if (items.length === PAGE_SIZE) return { items, loading: false, truncated: true }
    items.push(file)
  }
  return { items, loading: false, truncated: false }
}

/** Session-scoped cache. Keep one page per loaded directory, not one growing tree. */
class ResourceTreeSession {
  private snapshot: Snapshot = { directories: Object.create(null), names: emptyNames, query: '', legacy: false }
  private readonly listeners = new Set<() => void>()
  private readonly requests = new Map<string, DirectoryRequest>()
  private queue: DirectoryRequest[] = []
  private running = 0
  private compatible: 'unknown' | 'lazy' | 'legacy' = 'unknown'
  private legacyDirectories = new Map<string, DocNode>()
  private legacyFiles: DocNode[] = []
  private active = false
  private expanded: ReadonlySet<string> = new Set()
  private visible = new Set<string>()
  private query = ''
  private nameTimer?: ReturnType<typeof setTimeout>
  private nameRequest?: AbortController
  private changeRequest?: AbortController
  private checkCursor = 0
  private checkTimer?: ReturnType<typeof setInterval>

  constructor(private readonly projectId: string | null | undefined, private readonly selectors: string, private readonly docsOnly: boolean, private readonly revision?: string) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getSnapshot = (): Snapshot => this.snapshot

  hasDirectoryEntry = (path: string, name: string): boolean =>
    this.snapshot.directories[path]?.children.some((node) => node.name === name) ?? false

  private update(patch: Partial<Snapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch }
    this.listeners.forEach((listener) => listener())
  }

  private setDirectory(path: string, page: CachedDirectory): void {
    const directories = copyDirectories(this.snapshot.directories)
    directories[path] = page
    this.update({ directories })
  }

  activate = (): (() => void) => {
    if (!this.projectId) return () => undefined
    this.active = true
    this.ensureVisible()
    if (this.query) this.scheduleNames()
    if (!this.revision) this.checkTimer = setInterval(this.checkChanges, CHECK_INTERVAL_MS)
    window.addEventListener('focus', this.checkChanges)
    document.addEventListener('visibilitychange', this.checkChanges)
    window.addEventListener(RESOURCE_TREE_INVALIDATED, this.onInvalidated)
    void this.checkChanges()
    return () => {
      this.active = false
      clearInterval(this.checkTimer)
      window.removeEventListener('focus', this.checkChanges)
      document.removeEventListener('visibilitychange', this.checkChanges)
      window.removeEventListener(RESOURCE_TREE_INVALIDATED, this.onInvalidated)
      this.changeRequest?.abort()
      this.changeRequest = undefined
      this.cancelNames()
      for (const request of this.requests.values()) this.cancelDirectory(request)
      this.queue = []
    }
  }

  setExpanded(expanded: ReadonlySet<string>): void {
    this.expanded = expanded
    const added = this.ensureVisible()
    if (added) void this.checkChanges()
  }

  /** Only descend into folders present on their parent's current page. */
  private ensureVisible(): boolean {
    if (!this.active) return false
    const visible = new Set([''])
    for (const path of visible) {
      if (this.compatible === 'legacy' && !this.snapshot.directories[path] && this.legacyDirectories.has(path)) {
        this.applyLegacyPage(path, 0)
      }
      for (const child of this.snapshot.directories[path]?.children ?? []) {
        if (child.type === 'dir' && this.expanded.has(child.path)) visible.add(child.path)
      }
    }
    const added = Array.from(visible).some((path) => !this.visible.has(path))
    this.visible = visible
    for (const request of this.requests.values()) {
      if (!visible.has(request.path)) this.cancelDirectory(request)
    }
    for (const path of visible) {
      const page = this.snapshot.directories[path]
      if ((!page || page.total === undefined && !page.error) && !this.requests.has(path)) void this.loadDirectory(path, page?.offset ?? 0)
    }
    const inactive = Object.keys(this.snapshot.directories).filter((path) => !visible.has(path))
    if (inactive.length > IDLE_CACHE_PAGES) {
      const directories = copyDirectories(this.snapshot.directories)
      inactive.slice(0, -IDLE_CACHE_PAGES).forEach((path) => delete directories[path])
      this.update({ directories })
    }
    return added
  }

  private cancelDirectory(request: DirectoryRequest): void {
    request.abort.abort()
    request.finish()
    this.requests.delete(request.path)
    const page = this.snapshot.directories[request.path]
    if (page?.loading) this.setDirectory(request.path, { ...page, loading: false })
  }

  loadDirectory = (path: string, offset = 0, force = false, focus?: string): Promise<void> => {
    if (!this.active || !this.projectId || !this.visible.has(path)) return Promise.resolve()
    const page = this.snapshot.directories[path]
    const active = this.requests.get(path)
    if (active && !force && active.offset === offset && active.focus === focus) return active.done
    if (!active && !force && !focus && page?.total !== undefined && page.offset === offset && !page.error) return Promise.resolve()
    if (active) this.cancelDirectory(active)

    if (this.compatible === 'legacy' && !(path === '' && force)) {
      this.applyFocusedLegacyPage(path, offset, focus)
      this.ensureVisible()
      return Promise.resolve()
    }
    let finish!: () => void
    const done = new Promise<void>((resolve) => { finish = resolve })
    const request: DirectoryRequest = { path, offset, focus, revision: page?.revision, abort: new AbortController(), done, finish }
    this.requests.set(path, request)
    this.setDirectory(path, { ...(page ?? { children: [], offset }), loading: true, error: undefined })
    this.queue.push(request)
    this.pump()
    return done
  }

  revealFile = async (target: string, signal: AbortSignal): Promise<boolean> => {
    const names = target.split('/')
    let directory = ''
    for (const [index, name] of names.entries()) {
      if (signal.aborted || !this.active) return false
      const path = directory ? `${directory}/${name}` : name
      const expectedType = index === names.length - 1 ? 'doc' : 'dir'
      const contains = () => this.snapshot.directories[directory]?.children.some((entry) => entry.path === path && entry.type === expectedType)
      if (!contains()) await this.loadDirectory(directory, 0, false, name)
      if (signal.aborted || !contains()) return false
      directory = path
      this.ensureVisible()
    }
    return true
  }

  private pump(): void {
    while (this.active && this.running < MAX_DIRECTORY_READS && this.queue.length) {
      const request = this.queue.shift()!
      if (request.abort.signal.aborted) continue
      this.running++
      void this.readDirectory(request).finally(() => {
        this.running--
        this.pump()
      })
    }
  }

  private treeURL(): string { return `/api/projects/${this.projectId}/tree` }

  private params(): URLSearchParams {
    const params = new URLSearchParams({ exts: this.selectors })
    if (!this.docsOnly) params.set('all', '1')
    if (this.revision) params.set('ref', this.revision)
    return params
  }

  private async readDirectory(request: DirectoryRequest): Promise<void> {
    const { path, offset, revision, focus, abort } = request
    const params = this.params()
    params.set('dir', path)
    params.set('offset', String(offset))
    params.set('limit', String(PAGE_SIZE))
    if (revision) params.set('revision', revision)
    if (focus) params.set('focus', focus)
    try {
      const response = await apiFor<DirectoryPage | DocNode>(this.projectId)('GET', `${this.treeURL()}?${params}`, undefined, { signal: abort.signal })
      if (abort.signal.aborted || this.requests.get(path) !== request) return
      if (this.revision && (!('mode' in response) || response.revision !== this.revision)) throw new Error('当前服务不支持 Git 快照，请更新 Timber 服务')
      const discovered = this.compatible === 'unknown'
      if ('mode' in response && response.mode === 'directory' && response.path === path && Array.isArray(response.children) &&
        typeof response.revision === 'string' && Number.isSafeInteger(response.offset) && Number.isSafeInteger(response.total)) {
        this.compatible = 'lazy'
        this.setDirectory(path, { children: response.children, revision: response.revision,
          offset: response.offset, nextOffset: response.nextOffset, total: response.total, loading: false })
      } else if (!('mode' in response) && response.type === 'dir' && path === '') {
        this.compatible = 'legacy'
        this.indexLegacy(response, offset)
        if (focus) this.applyFocusedLegacyPage('', offset, focus)
      } else {
        throw new Error('无法读取目录，请重试')
      }
      if (this.query && (discovered || this.compatible === 'legacy')) this.scheduleNames()
    } catch (error) {
      if (!abort.signal.aborted && this.requests.get(path) === request) {
        const previous = this.snapshot.directories[path]
        this.setDirectory(path, { ...(previous ?? { children: [], offset }), loading: false,
          error: focus && previous?.total !== undefined ? previous.error : error instanceof Error ? error.message : '无法读取目录' })
        if (path === '' && this.query && this.compatible === 'unknown') this.scheduleNames()
      }
    } finally {
      if (this.requests.get(path) === request) this.requests.delete(path)
      request.finish()
      this.ensureVisible()
    }
  }

  private indexLegacy(root: DocNode, rootOffset: number): void {
    const queue = [root]
    this.legacyDirectories = new Map()
    this.legacyFiles = []
    for (const node of queue) {
      if (node.type === 'dir') {
        this.legacyDirectories.set(node.path ?? '', node)
        for (const child of node.children ?? []) queue.push(child)
      } else this.legacyFiles.push(node)
    }
    const directories = copyDirectories(this.snapshot.directories)
    for (const [path, page] of Object.entries(directories)) {
      if (path) directories[path] = this.legacyPage(path, page.offset)
    }
    directories[''] = this.legacyPage('', rootOffset)
    this.update({ directories, legacy: true, truncated: root.truncated })
  }

  private legacyPage(path: string, requestedOffset: number): CachedDirectory {
    const node = this.legacyDirectories.get(path)
    const children = node?.children ?? []
    const offset = requestedOffset >= children.length ? 0 : requestedOffset
    const end = offset + PAGE_SIZE
    return { children: children.slice(offset, end), offset, total: children.length,
      nextOffset: end < children.length ? end : undefined, loading: false }
  }

  private applyLegacyPage(path: string, offset: number): void {
    this.setDirectory(path, this.legacyPage(path, offset))
  }

  private applyFocusedLegacyPage(path: string, offset: number, focus?: string): void {
    if (focus) {
      const index = this.legacyDirectories.get(path)?.children?.findIndex((node) => node.name === focus) ?? -1
      if (index < 0) return
      offset = Math.floor(index / PAGE_SIZE) * PAGE_SIZE
    }
    this.applyLegacyPage(path, offset)
  }

  private onInvalidated = (event: Event): void => {
    const detail = (event as CustomEvent<ResourceTreeInvalidation>).detail
    if (!this.active || this.revision || detail?.projectId !== this.projectId) return
    if (this.compatible === 'legacy') {
      void this.loadDirectory('', this.snapshot.directories['']?.offset ?? 0, true)
      return
    }
    const wanted = detail.paths ? new Set(detail.paths) : this.visible
    for (const path of wanted) {
      if (this.visible.has(path)) void this.loadDirectory(path, this.snapshot.directories[path]?.offset ?? 0, true)
      else if (this.snapshot.directories[path]) {
        const directories = copyDirectories(this.snapshot.directories)
        delete directories[path]
        this.update({ directories })
      }
    }
    if (this.query) this.scheduleNames()
  }

  private checkChanges = async (): Promise<void> => {
    if (!this.active || !this.projectId || this.revision || this.compatible !== 'lazy' || document.hidden || this.changeRequest || this.query) return
    const available = Array.from(this.visible).filter((path) => !this.requests.has(path) && this.snapshot.directories[path]?.revision)
    const root = available.includes('') ? [''] : []
    const expanded = available.filter(Boolean)
    const limit = CHECK_BATCH - root.length
    const rotated = expanded.length <= limit ? expanded : Array.from({ length: limit }, (_, i) => expanded[(this.checkCursor + i) % expanded.length])
    if (expanded.length > limit) this.checkCursor = (this.checkCursor + limit) % expanded.length
    const directories = [...root, ...rotated].map((path) => ({ path, revision: this.snapshot.directories[path].revision }))
    if (!directories.length) return
    const controller = new AbortController()
    this.changeRequest = controller
    try {
      const { changed } = await apiFor<{ changed: string[] }>(this.projectId)('POST', `${this.treeURL()}/changes`, { directories }, { signal: controller.signal })
      if (controller.signal.aborted || this.query) return
      const revisions = new Map(directories.map(({ path, revision }) => [path, revision]))
      for (const path of changed) {
        const page = this.snapshot.directories[path]
        if (this.visible.has(path) && !this.requests.has(path) && page?.revision === revisions.get(path)) {
          void this.loadDirectory(path, page?.offset ?? 0, true)
        }
      }
    } catch { /* Keep the current pages on transient failures; retry on the next tick. */ }
    finally { if (this.changeRequest === controller) this.changeRequest = undefined }
  }

  setQuery(query: string): void {
    const next = query.trim()
    if (next === this.query) return
    this.query = next
    this.scheduleNames()
    if (!next) void this.checkChanges()
  }

  private cancelNames(): void {
    clearTimeout(this.nameTimer)
    this.nameRequest?.abort()
    this.nameRequest = undefined
  }

  private scheduleNames(): void {
    this.cancelNames()
    const query = this.query
    this.update({ query, names: query ? loadingNames : emptyNames })
    if (!query || !this.active || !this.projectId) return
    // Wait for the root capability probe, so an old remote doesn't send its
    // complete recursive tree a second time when search is first typed.
    if (this.compatible === 'unknown' && !this.snapshot.directories['']?.error) return
    this.nameTimer = setTimeout(() => void this.searchNames(query), NAME_DEBOUNCE_MS)
  }

  private async searchNames(query: string): Promise<void> {
    if (!this.active || query !== this.query || !this.projectId) return
    if (this.compatible === 'legacy') {
      const names = legacyNameMatch(this.legacyFiles, query)
      this.update({ query, names: { ...names, truncated: names.truncated || Boolean(this.snapshot.truncated) } })
      return
    }
    const abort = new AbortController()
    this.nameRequest = abort
    const params = this.params()
    params.set('nameQuery', query)
    try {
      const response = await apiFor<NameResponse>(this.projectId)('GET', `${this.treeURL()}?${params}`, undefined, { signal: abort.signal })
      if (abort.signal.aborted || this.query !== query) return
      if (this.revision && response.revision !== this.revision) throw new Error('当前服务不支持 Git 快照，请更新 Timber 服务')
      if (response.mode !== 'name-search' || !Array.isArray(response.matches)) throw new Error('无法查找文件，请重试')
      this.update({ query, names: { items: response.matches, loading: false, truncated: Boolean(response.truncated) } })
    } catch (error) {
      if (!abort.signal.aborted && this.query === query) this.update({ query, names: { ...emptyNames,
        error: error instanceof Error ? error.message : '无法查找文件' } })
    } finally {
      if (this.nameRequest === abort) this.nameRequest = undefined
    }
  }
}

export function useResourceTree({ projectId, enabled, docsOnly, docFormats, expanded, query, revision }: ResourceTreeOptions) {
  const selectors = docsOnly
    ? DOC_FORMAT_GROUPS.filter((format) => docFormats.includes(format.key)).flatMap((format) => format.exts).join(',')
    : legacySelectors
  const session = useMemo(() => new ResourceTreeSession(projectId, selectors, docsOnly, revision), [projectId, selectors, docsOnly, revision])
  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot)
  useEffect(() => enabled ? session.activate() : undefined, [enabled, session])
  useEffect(() => session.setExpanded(expanded), [expanded, session])
  useEffect(() => session.setQuery(query), [query, session])
  return { ...snapshot, names: snapshot.query === query.trim() ? snapshot.names : loadingNames,
    loadDirectory: session.loadDirectory, revealFile: session.revealFile, hasDirectoryEntry: session.hasDirectoryEntry }
}
