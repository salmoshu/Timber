import { ApiError } from '../api'
import type { State, DocTab } from '../store'
import { pruneRecentFiles, remapRecentFiles } from '../utils/local-store'
import { flushMarkdownEditor } from '../utils/markdownEditorRuntime'
import { projectWorkspaces, updateWorkspace } from './workspacePersistence'

export type FsOp = 'move' | 'copy' | 'delete' | 'mkdir' | 'create'
export type FsArgs = { from?: string; to?: string; content?: string }
export type FsOptions = {
  projectId?: string
  /** Only a confirmed name collision may advance to the next candidate. */
  retry?: { limit: number; candidate(attempt: number): FsArgs }
}

type FileHooks = {
  get(): State
  set(patch: Partial<State>): void
  request(projectId: string, op: FsOp, args: FsArgs): Promise<unknown>
  changed(projectId: string, paths: string[]): void
  load(tab: DocTab): Promise<void>
  epoch(): number
  hold(projectId: string, tabs: DocTab[]): (() => void) | undefined
}

function nameConflict(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false
  if (error.code === 'target-exists') return true
  // Old sidecars returned 400 for an existing copy destination.
  return error.status === 400 && /^(目标已存在(?:：.*)?|(?:open|mkdir) .+: (?:file exists|Cannot create a file when that file already exists\.))$/i.test(error.message)
}

export function createFileOperations({ get, set, request, changed, load, epoch, hold }: FileHooks): State['fsOp'] {
  async function reconcile(projectId: string, op: FsOp, args: FsArgs): Promise<void> {
    if (!args.from || (op !== 'move' && op !== 'delete')) return
    const from = args.from
    const state = get()
    const active = state.activeProjectId === projectId
    const workspace = active ? state : projectWorkspaces.get(projectId)
    if (!workspace) return
    const matches = (tab: DocTab) => !tab.revision && !tab.externalUrl && (tab.path === from || tab.path.startsWith(from + '/'))
    const selected = workspace.tabs.find((t) => t.id === workspace.activeTabId)
    const affected = selected && matches(selected)
    let tabs: DocTab[]
    if (op === 'move' && args.to) {
      remapRecentFiles(projectId, from, args.to)
      const to = args.to
      tabs = workspace.tabs.map((tab) => {
        if (!matches(tab)) return tab
        const path = to + tab.path.slice(from.length)
        const ext = (path.split('.').pop() ?? '').toLowerCase()
        return { ...tab, path, doc: tab.doc ? { ...tab.doc, path, ext } : undefined }
      })
    } else {
      pruneRecentFiles(projectId, from)
      // A new edit made while DELETE was in flight must remain available for recovery.
      tabs = workspace.tabs.filter((tab) => !matches(tab) || tab.dirty)
    }
    const next = tabs.find((tab) => tab.id === workspace.activeTabId) ??
      (affected ? tabs.find((tab) => !tab.revision) : undefined)
    if (!active) {
      updateWorkspace(projectId, { tabs, activeTabId: next?.id ?? null })
      return
    }
    if (!affected) {
      set({ tabs })
    } else if (op === 'move' && next?.doc) {
      set({ tabs, activeDoc: next.doc })
      await get().loadAnnotations()
    } else if (op === 'delete' && next?.dirty && next.id === selected.id) {
      set({ tabs })
      get().toast('err', '文件已删除，删除期间的编辑已保留在标签中，请另存')
    } else {
      set({ tabs, activeTabId: null, activeDoc: null, docLoading: false, saving: false, docError: null,
        draft: '', dirty: false, annotations: [], composeQuote: null, resourceFocused: false })
      if (next) await load(next)
    }
  }

  return async (op, args, options) => {
    const projectId = options?.projectId ?? get().activeProjectId
    if (!projectId || projectId !== get().activeProjectId) return false
    if (get().workspaceRevisions[projectId]) {
      get().toast('info', '历史快照为只读，请先返回工作区')
      return false
    }
    let release: (() => void) | undefined
    if (op === 'delete' || op === 'move') {
      flushMarkdownEditor()
      const target = get().tabs.filter((t) => !t.revision && !t.externalUrl &&
        (t.path === args.from || t.path.startsWith(args.from + '/')))
      if (op === 'delete' && target.some((t) => t.dirty)) {
        get().toast('err', '请先保存或关闭待删除文件的未保存标签')
        return false
      }
      release = hold(projectId, target)
      if (!release) return false
    }
    try {
      return await execute(projectId, op, args, options?.retry)
    } finally {
      release?.()
    }
  }

  async function execute(projectId: string, op: FsOp, args: FsArgs, retry: FsOptions['retry']): Promise<boolean> {
    const start = epoch()
    const current = () => epoch() === start && get().activeProjectId === projectId && !get().workspaceRevisions[projectId]
    for (let attempt = 1; current(); attempt++) {
      try {
        await request(projectId, op, args)
      } catch (error) {
        if (!current()) return false
        if (retry && nameConflict(error)) {
          if (attempt < retry.limit) {
            args = retry.candidate(attempt + 1)
            continue
          }
          get().toast('err', '同名文件过多，请指定其他名称')
        } else {
          get().toast('err', `操作失败：${error instanceof Error ? error.message : error}`)
        }
        return false
      }
      const paths = op === 'move' ? [args.from, args.to] : [op === 'delete' ? args.from : args.to]
      changed(projectId, paths.filter((p): p is string => !!p))
      await reconcile(projectId, op, args)
      return current()
    }
    return false
  }
}
