import type { DocContent } from '@shared/types'
import type { DocTab, State } from '../store'
import { flushMarkdownEditor } from '../utils/markdownEditorRuntime'
import { projectWorkspaces, updateWorkspace } from './workspacePersistence'

const MARKDOWN_EXTS = new Set(['md', 'markdown', 'mdown', 'mkd'])

export function autoSaveDocument(doc: DocContent | null | undefined): boolean {
  return !!doc && !doc.readOnly && !doc.revision && MARKDOWN_EXTS.has(doc.ext)
}

export function stripBom(text: string): string {
  return text.startsWith('\uFEFF') ? text.slice(1) : text
}

export function normalizeDocText(text: string): string {
  return stripBom(text).replace(/\r\n?/g, '\n')
}

type WriteResult = { hash?: string; size?: number }
type SaveHooks = {
  get(): State
  set(patch: Partial<State>): void
  write(projectId: string, body: { path: string; content: string; baseHash?: string }): Promise<WriteResult>
  changed(projectId: string, paths: string[]): void
}

const key = (projectId: string, tabId: string): string => JSON.stringify([projectId, tabId])

/** One writer per document tab. Requests waiting on a write always reread the draft and its new base hash. */
export function createDocumentSaves({ get, set, write, changed }: SaveHooks) {
  const running = new Map<string, { projectId: string; promise: Promise<boolean> }>()
  const timers = new Map<string, { projectId: string; timer: ReturnType<typeof setTimeout> }>()
  const paused = new Set<string>()
  const held = new Map<string, string>()

  function tabsFor(id: string): DocTab[] {
    return get().activeProjectId === id ? get().tabs : projectWorkspaces.get(id)?.tabs ?? []
  }

  function cancel(id: string): void {
    const pending = timers.get(id)
    if (pending) clearTimeout(pending.timer)
    timers.delete(id)
  }

  function isSaving(projectId: string, tabId: string): boolean {
    return running.has(key(projectId, tabId))
  }

  function syncIndicator(): void {
    const { activeProjectId, activeTabId, saving } = get()
    const busy = !!activeProjectId && !!activeTabId && isSaving(activeProjectId, activeTabId)
    if (saving !== busy) set({ saving: busy })
  }

  function schedule(projectId: string, tab: DocTab): void {
    const id = key(projectId, tab.id)
    cancel(id)
    if (held.has(id) || paused.has(projectId) || tab.recovered || tab.revision || !tab.dirty || !autoSaveDocument(tab.doc)) return
    const timer = setTimeout(() => {
      timers.delete(id)
      const state = get()
      if (state.activeProjectId === projectId && state.activeTabId === tab.id) flushMarkdownEditor()
      void save(projectId, tab.id)
    }, get().settings.autoSaveDelayMs)
    timers.set(id, { projectId, timer })
  }

  function scheduleActive(): void {
    const s = get()
    const tab = s.tabs.find((t) => t.id === s.activeTabId)
    if (s.activeProjectId && tab) schedule(s.activeProjectId, tab)
  }

  function saveOnLeave(): void {
    const s = get()
    const tab = s.tabs.find((t) => t.id === s.activeTabId)
    if (s.activeProjectId && tab?.dirty && !tab.recovered && autoSaveDocument(tab.doc)) {
      void save(s.activeProjectId, tab.id)
    }
  }

  function applySaved(id: string, tab: DocTab, saved: WriteResult): void {
    const state = get()
    const current = tabsFor(id).find((t) => t.id === tab.id && t.path === tab.path && !t.revision)
    if (!current) return
    const dirty = normalizeDocText(current.draft) !== normalizeDocText(tab.draft)
    const base = current.doc ?? tab.doc
    const doc = base && { ...base, content: tab.draft, hash: saved.hash, size: saved.size ?? base.size }
    const next = { ...current, doc, dirty, pinned: true, recovered: false, baseHash: dirty ? saved.hash : undefined }
    const tabs = tabsFor(id).map((t) => t === current ? next : t)
    if (state.activeProjectId === id) {
      const active = state.activeTabId === tab.id && state.activeDoc?.path === tab.path
      set(active && doc ? { tabs, activeDoc: doc, dirty } : { tabs })
    } else {
      const workspace = projectWorkspaces.get(id)
      if (workspace) updateWorkspace(id, { ...workspace, tabs })
    }
    if (dirty) schedule(id, next)
  }

  async function save(projectId: string, tabId: string, explicit = false): Promise<boolean> {
    const id = key(projectId, tabId)
    cancel(id)
    const previous = running.get(id)
    if (previous) {
      if (!await previous.promise) return false
      return save(projectId, tabId, explicit)
    }
    const tab = tabsFor(projectId).find((t) => t.id === tabId)
    if (!tab?.dirty) return true
    if (held.has(id) || (paused.has(projectId) && !explicit) || tab.revision || tab.externalUrl || tab.doc?.readOnly) return false
    if (projectId.includes(':') && !get().remotes.some((r) => projectId.startsWith(r.id + ':') && r.connected)) {
      get().toast('err', '远程项目已断开，请重连后保存草稿')
      return false
    }
    const baseHash = tab.baseHash ?? tab.doc?.hash
    if (!tab.doc && !baseHash) {
      get().toast('err', `无法核对「${tab.path}」的原始版本，请先打开文件检查草稿`)
      return false
    }
    const promise = write(projectId, { path: tab.path, content: tab.draft, baseHash }).then((saved) => {
      applySaved(projectId, tab, saved)
      changed(projectId, [tab.path])
      return true
    }).catch((error) => {
      cancel(id)
      get().toast('err', `保存「${tab.path}」失败：${error instanceof Error ? error.message : error}`)
      return false
    }).finally(() => {
      running.delete(id)
      syncIndicator()
    })
    running.set(id, { projectId, promise })
    syncIndicator()
    return promise
  }

  /** Keep autosaves off the file while deciding to discard it or changing its path. */
  function hold(projectId: string, tabs: DocTab[]): (() => void) | undefined {
    const ids = new Set(tabs.map((tab) => key(projectId, tab.id)))
    if (paused.has(projectId) || [...ids].some((id) => running.has(id) || held.has(id))) {
      get().toast('info', '文件正在保存或移动，请稍后重试')
      return
    }
    for (const id of ids) {
      cancel(id)
      held.set(id, projectId)
    }
    return () => {
      for (const id of ids) held.delete(id)
      for (const tab of tabsFor(projectId)) if (ids.has(key(projectId, tab.id))) schedule(projectId, tab)
    }
  }

  async function pause(ids: string[]): Promise<void> {
    if (Array.from(held.values()).some((id) => ids.includes(id))) throw new Error('文件操作尚未完成，请稍后重试')
    ids.forEach((id) => paused.add(id))
    for (const [key, item] of timers) if (ids.includes(item.projectId)) cancel(key)
    await Promise.all(Array.from(running.values()).filter((item) => ids.includes(item.projectId)).map((item) => item.promise))
  }

  function resume(ids: string[], reschedule: boolean): void {
    for (const id of ids) {
      paused.delete(id)
      if (reschedule) for (const tab of tabsFor(id)) schedule(id, tab)
    }
  }

  return { save, scheduleActive, saveOnLeave, isSaving, tabsFor, hold, pause, resume }
}
