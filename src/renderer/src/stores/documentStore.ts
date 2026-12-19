import type { DocContent } from '@shared/types'
import type { DocTab, State, StoreContext } from '../store'
import { askConfirm } from '../utils/dialogs'
import { flushMarkdownEditor } from '../utils/markdownEditorRuntime'
import { pushRecentFile } from '../utils/local-store'
import { autoSaveDocument, normalizeDocText, stripBom } from './documentSaves'

type DocumentActions = Pick<State,
  'openFile' | 'openExtPage' | 'openExternalTab' | 'closeExtPage' | 'setPendingLocate' |
  'openTab' | 'openDoc' | 'activateTab' | 'closeTab' | 'closeOtherTabs' | 'closeTabsToRight' | 'closeAllTabs' |
  'pinTab' | 'reorderTabs' | 'patchActiveTab' | 'setMode' | 'setDraft' | 'saveDoc' | 'refreshActiveDoc'>

export function createDocumentStore(ctx: StoreContext) {
  const { get, set, apiFor, projectFilesChanged, isReaderPath, saves, navigation } = ctx
  const BINARY_EXT_SET = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'xlsx', 'xls', 'docx'])

  async function readTextDoc(projectId: string, path: string, cached?: DocContent, signal?: AbortSignal, revision?: string): Promise<DocContent | null> {
    const query = new URLSearchParams({ path })
    if (revision) query.set('ref', revision)
    if (cached?.mtime) {
      query.set('knownMtime', cached.mtime)
      query.set('knownSize', String(cached.size))
    }
    const result = await apiFor<DocContent | { unchanged: true }>(projectId)(
      'GET', `/api/projects/${projectId}/doc?${query}`, undefined, { signal }
    )
    // Older remote sidecars ignore the conditional parameters and still return a full document.
    if ('unchanged' in result) return null
    if (revision && result.revision !== revision) throw new Error('文件服务未返回请求的历史版本，请检查或更新远程服务')
    return { ...result, content: stripBom(result.content), readOnly: !!revision || result.readOnly }
  }

  let tabRead: AbortController | null = null

  /** 只校验当前文档。文件树单独检查已显示目录的元数据。 */
  let documentWatcherStarted = false
  let documentSyncing = false

  async function syncActiveDocument(): Promise<void> {
    const s = get()
    const projectId = s.activeProjectId
    const tabId = s.activeTabId
    const docSnapshot = s.activeDoc
    if (!projectId || !tabId || !docSnapshot || documentSyncing || document.hidden ||
      tabRead || s.dirty || s.saving || s.docLoading || s.docError || docSnapshot.readOnly || BINARY_EXT_SET.has(docSnapshot.ext)) return
    documentSyncing = true
    try {
      const doc = await readTextDoc(projectId, docSnapshot.path, docSnapshot).catch(() => null)
      const cur = get()
      if (
        doc && cur.activeProjectId === projectId && cur.activeDoc === docSnapshot && cur.activeTabId === tabId &&
        !cur.dirty && !cur.saving && !cur.docLoading &&
        (doc.mtime !== docSnapshot.mtime || doc.size !== docSnapshot.size)
      ) {
        if (doc.content !== docSnapshot.content) projectFilesChanged(projectId, [doc.path])
        set({
          activeDoc: doc, draft: doc.content, dirty: false,
          tabs: cur.tabs.map((tab) => tab.id === tabId ? { ...tab, doc, draft: doc.content, dirty: false } : tab)
        })
      }
    } finally {
      documentSyncing = false
    }
  }

  function startDocumentWatcher(): void {
    if (documentWatcherStarted) return
    documentWatcherStarted = true
    setInterval(() => void syncActiveDocument(), 1500)
    window.addEventListener('focus', () => void syncActiveDocument())
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) void syncActiveDocument()
    })
  }

  let tabSeq = 1
  function newTabId(): string {
    return `tab-${Date.now().toString(36)}-${tabSeq++}`
  }

  /** 把 tab 对应文档加载为当前显示（内部）。
   *  有缓存：立即呈现（切换无白闪），随后后台拉取校验新鲜度；
   *  无缓存：首载走 loading，完成后写入标签缓存。 */
  async function loadTabInto(tab: DocTab): Promise<void> {
    const projectId = get().activeProjectId
    if (!projectId) return
    if (tab.externalUrl) {
      tabRead?.abort()
      tabRead = null
      set({ activeTabId: tab.id, activeDoc: null, saving: false, docLoading: false, docError: null,
        draft: '', dirty: false, annotations: [], composeQuote: null, mode: 'read', resourceFocused: false })
      return
    }
    const selectedRevision = get().workspaceRevisions[projectId]
    let workspaceRevisions = get().workspaceRevisions
    if ((selectedRevision?.sha ?? null) !== (tab.revision ?? null)) {
      workspaceRevisions = { ...workspaceRevisions }
      if (tab.revision) workspaceRevisions[projectId] = { ref: tab.revision, sha: tab.revision, label: tab.revision.slice(0, 7) }
      else delete workspaceRevisions[projectId]
    }
    tabRead?.abort()
    tabRead = null
    const ext = (tab.path.split('.').pop() ?? '').toLowerCase()
    const isBinary = BINARY_EXT_SET.has(ext)
    const cached = isBinary
      ? ({ path: tab.path, ext, content: '', size: 0, mtime: '', revision: tab.revision, readOnly: !!tab.revision } as DocContent)
      : tab.doc

    const controller = new AbortController()
    if (!isBinary && !(cached && (tab.dirty || tab.revision))) tabRead = controller
    const isCurrent = (): boolean => {
      const current = get()
      return !controller.signal.aborted && current.activeProjectId === projectId && current.activeTabId === tab.id &&
        current.tabs.some((item) => item.id === tab.id && item.path === tab.path && item.revision === tab.revision)
    }
    set({
      workspaceRevisions,
      activeTabId: tab.id,
      saving: saves.isSaving(projectId, tab.id),
      docLoading: !cached,
      activeDoc: cached ?? null,
      docError: null,
      annotations: [],
      composeQuote: null,
      mode: isBinary ? 'read' : tab.mode,
      draft: tab.dirty ? tab.draft : (cached?.content ?? tab.draft),
      dirty: tab.dirty
    })

    if (cached) {
      if (!tab.revision) pushRecentFile(projectId, tab.path)
      if (isBinary || tab.revision) return
      void get().loadAnnotations()
      if (tab.dirty) {
        saves.scheduleActive()
        return
      }
    }

    try {
      const doc = await readTextDoc(projectId, tab.path, cached, controller.signal, tab.revision)
      if (!doc || !isCurrent()) return
      const current = get()
      if (cached && (current.dirty || current.saving || current.activeDoc !== cached ||
        (doc.mtime === cached.mtime && doc.size === cached.size))) return
      const draft = current.dirty ? current.draft : doc.content
      const dirty = normalizeDocText(draft) !== normalizeDocText(doc.content)
      set({
        tabs: current.tabs.map((item) => item.id === tab.id ? { ...item, doc, draft, dirty, baseHash: dirty ? item.baseHash ?? doc.hash : undefined } : item),
        activeDoc: doc, draft, dirty, docLoading: false
      })
      if (dirty) saves.scheduleActive()
      if (!cached) {
        if (!tab.revision) pushRecentFile(projectId, tab.path)
        if (!tab.revision) void get().loadAnnotations()
      }
    } catch (err) {
      if (!cached && isCurrent()) {
        // 打开失败：保留标签，错误在正文区呈现（含关闭按钮），不再只弹一条 toast
        set({ docLoading: false, docError: String(err instanceof Error ? err.message : err) })
      }
      // 有缓存时后台校验失败保持现状（如远程刚断开）
    } finally {
      if (tabRead === controller) tabRead = null
    }
  }

  function abort(): void {
    tabRead?.abort()
    tabRead = null
  }

  async function closeTabs(mode: 'one' | 'other' | 'right' | 'all', id?: string): Promise<void> {
    flushMarkdownEditor()
    const initial = get()
    const projectId = initial.activeProjectId
    const index = initial.tabs.findIndex((tab) => tab.id === id)
    if (!projectId || (mode !== 'all' && index < 0)) return
    const closing = initial.tabs.filter((_, i) =>
      mode === 'all' || (mode === 'one' ? i === index : mode === 'other' ? i !== index : i > index))
    if (!closing.length) return
    const release = saves.hold(projectId, closing)
    if (!release) return
    try {
      const dirty = closing.filter((tab) => tab.dirty).length
      if (dirty && !await askConfirm(dirty === 1 && mode === 'one'
        ? '该标签有未保存的修改，关闭将丢弃。继续？'
        : `有 ${dirty} 个标签包含未保存的修改，关闭将丢弃这些修改。继续？`)) return
      const current = get()
      if (current.activeProjectId !== projectId) return
      // Other tabs can finish saving while the confirmation is open.
      const ids = new Set(closing.map((tab) => tab.id))
      if (closing.some((tab) => !current.tabs.includes(tab))) return
      const tabs = current.tabs.filter((tab) => !ids.has(tab.id))
      if (current.activeTabId && !ids.has(current.activeTabId)) {
        set({ tabs })
        return
      }
      const selected = closing.find((tab) => tab.id === current.activeTabId)
      const nearest = tabs[Math.min(index, tabs.length - 1)]
      const next = mode === 'one'
        ? nearest?.revision === selected?.revision ? nearest : tabs.find((tab) => tab.revision === selected?.revision)
        : tabs.find((tab) => tab.id === id)
      abort()
      set({ tabs, activeTabId: null, activeDoc: null, docLoading: false, docError: null,
        draft: '', dirty: false, saving: false, annotations: [], composeQuote: null, resourceFocused: false })
      if (next) await loadTabInto(next)
    } finally {
      release()
    }
  }

  const actions: DocumentActions = {
    openFile(path) {
      get().setView('resources')
      void get().openTab(path.replace(/\\/g, '/'), { pinned: false })
    },

    openExtPage(url) {
      void get().openExternalTab(url)
    },

    async openExternalTab(url) {
      ++navigation.revisionRequest
      if (!/^https?:\/\//i.test(url)) return
      const existing = get().tabs.find((tab) => tab.externalUrl === url)
      get().setView('resources')
      if (existing) {
        await get().activateTab(existing.id)
        return
      }
      flushMarkdownEditor()
      saves.saveOnLeave()
      const tab: DocTab = {
        id: newTabId(), path: url, externalUrl: url, pinned: true,
        mode: 'read', draft: '', dirty: false, scrollTop: 0
      }
      set((s) => ({ tabs: [...s.tabs, tab] }))
      await loadTabInto(tab)
    },

    closeExtPage() {
      set({ extPageUrl: null })
    },

    setPendingLocate(v) {
      set({ pendingLocate: v })
    },

    async openTab(path, opts) {
      ++navigation.revisionRequest
      // 文档链接/外部输入可能带 Windows 反斜杠，统一为正斜杠相对路径
      path = path.replace(/\\/g, '/')
      flushMarkdownEditor()
      const before = get()
      if (before.dirty && autoSaveDocument(before.activeDoc) &&
          (before.activeDoc?.path !== path || before.activeDoc?.revision !== before.workspaceRevisions[before.activeProjectId ?? '']?.sha)) {
        saves.saveOnLeave()
      }
      const s = get()
      if (s.activeProjectId !== before.activeProjectId || s.activeTabId !== before.activeTabId) return
      const projectId = s.activeProjectId
      if (!projectId) return
      const pinned = opts?.pinned === true
      const revision = s.workspaceRevisions[projectId]?.sha
      const mode = isReaderPath(path) ? 'read' : 'source'

      // 已开同路径、同版本标签：激活（双击则顺带固定）
      const existing = s.tabs.find((t) => t.path === path && t.revision === revision)
      if (existing) {
        if (pinned && !existing.pinned) {
          set({ tabs: s.tabs.map((t) => (t.id === existing.id ? { ...t, pinned: true } : t)) })
        }
        if (s.activeTabId !== existing.id) await get().activateTab(existing.id)
        return
      }

      if (pinned) {
        const tab: DocTab = { id: newTabId(), path, revision, pinned: true, mode, draft: '', dirty: false, scrollTop: 0 }
        set({ tabs: [...s.tabs, tab] })
        await loadTabInto(tab)
        return
      }

      // 仅复用干净的预览标签。保存尚未完成时保留原标签。
      const preview = s.tabs.find((t) => !t.pinned && !t.dirty && t.revision === revision)
      if (preview) {
        if (get().activeProjectId !== projectId || get().tabs !== s.tabs) return
        const tab: DocTab = { ...preview, path, revision, mode, draft: '', dirty: false, baseHash: undefined, scrollTop: 0, doc: undefined }
        set({ tabs: s.tabs.map((t) => (t.id === tab.id ? tab : t)) })
        await loadTabInto(tab)
        return
      }
      const tab: DocTab = { id: newTabId(), path, revision, pinned: false, mode, draft: '', dirty: false, scrollTop: 0 }
      set({ tabs: [...s.tabs, tab] })
      await loadTabInto(tab)
    },

    async openDoc(path) {
      await get().openTab(path, { pinned: false })
    },

    async activateTab(id) {
      ++navigation.revisionRequest
      flushMarkdownEditor()
      const before = get()
      if (!before.tabs.some((t) => t.id === id) || before.activeTabId === id) return
      saves.saveOnLeave()
      const s = get()
      if (s.activeProjectId !== before.activeProjectId || s.activeTabId !== before.activeTabId) return
      const target = s.tabs.find((t) => t.id === id)
      if (!target || s.activeTabId === id) return
      // 快照当前标签状态（滚动位置直接读 DOM，避免组件卸载导致监听失效）
      const cur = s.tabs.find((t) => t.id === s.activeTabId)
      const curScroll = document.querySelector('.reader-body')?.scrollTop ?? 0
      if (cur) {
        set({
          tabs: s.tabs.map((t) =>
            t.id === cur.id
              ? { ...t, mode: s.mode, draft: s.draft, dirty: s.dirty, scrollTop: curScroll }
              : t
          )
        })
      }
      await loadTabInto(target)
    },

    closeTab: (id) => closeTabs('one', id),
    closeOtherTabs: (id) => closeTabs('other', id),
    closeTabsToRight: (id) => closeTabs('right', id),
    closeAllTabs: () => closeTabs('all'),

    pinTab(id) {
      set((s) => ({ tabs: s.tabs.map((t) => (t.id === id ? { ...t, pinned: true } : t)) }))
    },

    reorderTabs(fromId, toId, position) {
      const tabs = [...get().tabs]
      const from = tabs.findIndex((t) => t.id === fromId)
      if (from < 0) return
      const [moved] = tabs.splice(from, 1)
      let to = toId ? tabs.findIndex((t) => t.id === toId) : tabs.length - 1
      if (to < 0) to = tabs.length - 1
      tabs.splice(position === 'after' ? to + 1 : to, 0, moved)
      set({ tabs })
    },

    patchActiveTab(patch) {
      const s = get()
      set({ tabs: s.tabs.map((t) => (t.id === s.activeTabId ? { ...t, ...patch } : t)) })
    },

    setMode(m) {
      // Flushing emits real edits through json-change; serializing an untouched editor can normalize trailing newlines.
      flushMarkdownEditor()
      const s = get()
      const cur = s.tabs.find((t) => t.id === s.activeTabId)
      if (cur) set({ tabs: s.tabs.map((t) => (t.id === cur.id ? { ...t, mode: m } : t)) })
      // 两个模式共用草稿，切换展示方式不能重置未保存的修改。
      set({ mode: m })
    },

    setDraft(d) {
      const s = get()
      if (s.activeDoc?.readOnly || s.removingProjects) return
      // 脏状态按规范化内容比较：BOM / 换行风格这类不可见差异不算修改（v0.6.3）
      const dirty = s.activeDoc !== null && (s.saving || normalizeDocText(d) !== normalizeDocText(s.activeDoc.content))
      const cur = s.tabs.find((t) => t.id === s.activeTabId)
      // tabs 与 draft 必须在同一次 set 中更新：分两次会让订阅方在中间态
      // 读到「旧 draft + 新 tabs」，编辑器订阅据此误判外部变更而整体重渲染，
      // 导致输入/退格后光标重置到文首（v0.4.3 修复）。
      set(
        cur
          ? { tabs: s.tabs.map((t) => (t.id === cur.id ? { ...t, draft: d, dirty, recovered: false,
            pinned: t.pinned || dirty,
            baseHash: dirty ? t.baseHash ?? s.activeDoc?.hash : undefined } : t)), draft: d, dirty }
          : { draft: d, dirty }
      )
      saves.scheduleActive()
    },

    async saveDoc() {
      flushMarkdownEditor()
      const s = get()
      if (s.activeProjectId && s.activeTabId && s.activeDoc && !s.activeDoc.readOnly) {
        await saves.save(s.activeProjectId, s.activeTabId)
      }
    },

    async refreshActiveDoc() {
      flushMarkdownEditor()
      const s = get()
      const tabId = s.activeTabId
      if (!s.activeDoc || !s.activeProjectId || !tabId) return
      // 图片与 Excel 经 /raw 直读文件，无文本内容可刷新（与外部变更轮询一致跳过）
      if (BINARY_EXT_SET.has(s.activeDoc.ext)) return
      const release = saves.hold(s.activeProjectId, s.tabs.filter((t) => t.id === tabId))
      if (!release) return
      try {
        if (s.dirty && !await askConfirm('当前有未保存的修改，刷新将丢弃。继续？')) return
        if (get().activeProjectId !== s.activeProjectId || get().activeTabId !== tabId || get().activeDoc !== s.activeDoc || get().draft !== s.draft) return
        const fresh = await readTextDoc(s.activeProjectId, s.activeDoc.path, undefined, undefined, s.activeDoc.revision)
        // 等待响应期间可能已切换标签/项目：仅仍是同一标签时落地
        const current = get()
        if (!fresh || current.activeProjectId !== s.activeProjectId || current.activeTabId !== tabId ||
          current.activeDoc !== s.activeDoc || current.draft !== s.draft) return
        set({
          tabs: current.tabs.map((tab) => tab.id === tabId ? { ...tab, doc: fresh, draft: fresh.content, dirty: false, recovered: false, baseHash: undefined } : tab),
          activeDoc: fresh, draft: fresh.content, dirty: false
        })
        get().toast('ok', '已刷新')
      } catch (err) {
        get().toast('err', `刷新失败：${err}`)
      } finally {
        release()
      }
    },
  }
  return { actions, abort, load: loadTabInto, startDocumentWatcher }
}
