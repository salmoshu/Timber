import type { ArchDeltaReceipt } from '@shared/types'
import type { State, CommitImpact, DocTab, WorkspaceRevision, StoreContext } from '../store'
import { archRefs, archSpec, gitLog, gitShow } from '../api'
import { rememberProjectView } from './workspacePersistence'
import type { createDocumentStore } from './documentStore'
import { flushMarkdownEditor } from '../utils/markdownEditorRuntime'

type RevisionActions = Pick<State,
  'refreshGitRefs' | 'setWorkspaceRevision' | 'browseCommitFiles' | 'setHistoryMode' | 'loadCommits' |
  'loadMoreCommits' | 'selectCommit' | 'ensureArchSpec' | 'ensureCommitImpact' | 'openArchDelta'>

export function createRevisionStore(ctx: StoreContext, documents: ReturnType<typeof createDocumentStore>) {
  const { set, get, apiFor, apiCallFor, navigation, saves } = ctx
  /** 提交历史分页大小 */
  const COMMIT_PAGE_SIZE = 100
  let historyRequest: AbortController | null = null
  let gitRefsRequest: AbortController | null = null
  let commitDetailRequest = 0
  /** 架构影响懒算并发去重（sha 级） */
  const pendingImpacts = new Set<string>()

  /** 写入提交架构影响缓存（不可变更新 Map 触发订阅） */
  function setImpact(
    set: (partial: Partial<State>) => void,
    get: () => State,
    sha: string,
    impact: CommitImpact
  ): void {
    const next = new Map(get().commitImpactCache)
    next.set(sha, impact)
    set({ commitImpactCache: next })
  }

  /** delta 回执摘要 → 徽章文案，如 `+2组件 −1连接 ~3改动`；无变化返回空串 */
  function formatImpactSummary(receipt: ArchDeltaReceipt): string {
    const s = receipt.summary
    if (!s) return ''
    const parts: string[] = []
    const cAdd = s.components?.added ?? 0
    const cDel = s.components?.removed ?? 0
    const eAdd = s.connections?.added ?? 0
    const eDel = s.connections?.removed ?? 0
    const mod =
      (s.components?.changed ?? 0) +
      (s.components?.moved ?? 0) +
      (s.connections?.changed ?? 0) +
      (s.connections?.rerouted ?? 0)
    if (cAdd > 0) parts.push(`+${cAdd}组件`)
    if (cDel > 0) parts.push(`−${cDel}组件`)
    if (eAdd > 0) parts.push(`+${eAdd}连接`)
    if (eDel > 0) parts.push(`−${eDel}连接`)
    if (mod > 0) parts.push(`~${mod}改动`)
    return parts.join(' ')
  }

  function abort(): void {
    ++navigation.revisionRequest
    ++navigation.epoch
    ++commitDetailRequest
    historyRequest?.abort()
    gitRefsRequest?.abort()
  }

  const actions: RevisionActions = {
    async refreshGitRefs() {
      const s = get()
      const id = s.activeProjectId
      if (!id || !s.projects.some((p) => p.id === id && p.kind !== 'file')) return
      gitRefsRequest?.abort()
      const request = new AbortController()
      gitRefsRequest = request
      try {
        const refs = await archRefs(id, apiCallFor(id), request.signal)
        if (request.signal.aborted || get().activeProjectId !== id) return
        if (refs.ok) {
          if (s.gitRefs?.head && s.gitRefs.head !== refs.head) get().markProjectActivity(id)
          set({ gitRefs: refs })
        } else if (refs.error === 'not-a-repo') {
          historyRequest?.abort()
          set({ gitRefs: null, archDeltaRequest: null, view: get().view === 'history' ? 'resources' : get().view })
        }
      } catch {
        // 短暂断开连接不覆盖上次确认的 Git 能力。
      } finally {
        if (gitRefsRequest === request) gitRefsRequest = null
      }
    },

    async setWorkspaceRevision(ref, label) {
      const id = get().activeProjectId
      if (!id) return
      ++navigation.epoch
      const request = ++navigation.revisionRequest
      let revision: WorkspaceRevision | null = null
      try {
        if (ref) {
          const result = await apiFor<{ ok: boolean; sha: string }>(id)('GET', `/api/projects/${id}/git/resolve?ref=${encodeURIComponent(ref)}`)
          if (!result.ok || !/^[0-9a-f]{40,64}$/i.test(result.sha)) throw new Error('提交不存在')
          revision = { ref, sha: result.sha, label: label?.trim() || ref }
        }
      } catch (error) {
        if (request === navigation.revisionRequest) get().toast('err', `无法打开历史版本：${error instanceof Error ? error.message : String(error)}`)
        return
      }
      if (request !== navigation.revisionRequest || get().activeProjectId !== id) return
      flushMarkdownEditor()
      saves.saveOnLeave()
      const s = get()
      if (request !== navigation.revisionRequest || s.activeProjectId !== id) return
      const workspaceRevisions = { ...s.workspaceRevisions }
      if (revision) workspaceRevisions[id] = revision
      else delete workspaceRevisions[id]
      const sameRevision = (tab: DocTab): boolean => (tab.revision ?? null) === (revision?.sha ?? null)
      const candidate = s.tabs.find((tab) => sameRevision(tab) && tab.path === s.activeDoc?.path) ?? s.tabs.find(sameRevision)
      const scrollTop = s.view === 'resources' ? document.querySelector('.reader-body')?.scrollTop : undefined
      const tabs = s.tabs.map((tab) => tab.id === s.activeTabId ? {
        ...tab, mode: s.mode, draft: s.draft, dirty: s.dirty, scrollTop: scrollTop ?? tab.scrollTop
      } : tab)
      set({ workspaceRevisions, tabs })
      if (candidate) {
        if (candidate.id !== s.activeTabId) await documents.load(candidate)
      } else {
        documents.abort()
        set({ activeTabId: null, activeDoc: null, saving: false, docLoading: false, docError: null, draft: '', dirty: false,
          annotations: [], composeQuote: null, resourceFocused: false })
      }
      if (request !== navigation.revisionRequest || get().activeProjectId !== id) return
      if (ref.startsWith('refs/heads/')) {
        set({ commitsRef: ref })
        if (s.commitsProjectId === id) void get().loadCommits(s.commitsQuery, ref)
      }
    },

    async browseCommitFiles(sha) {
      if (!/^[0-9a-f]{4,64}$/i.test(sha)) return
      const id = get().activeProjectId
      await get().setWorkspaceRevision(sha, sha.slice(0, 7))
      if (get().activeProjectId !== id) return
      const revision = id ? get().workspaceRevisions[id] : undefined
      if (!id || !revision || revision.ref !== sha && revision.sha !== sha) return
      set({ selectedSha: revision.sha })
      get().setView('resources')
      void get().selectCommit(revision.sha)
    },

    setHistoryMode: (historyMode) => set({ historyMode }),

    async loadCommits(query = get().commitsQuery, ref = get().commitsRef) {
      const id = get().activeProjectId
      if (!id || !get().gitRefs) return
      historyRequest?.abort()
      const request = new AbortController()
      historyRequest = request
      set({ commitsLoading: true, commits: [], commitsTotal: 0, commitsProjectId: id, commitsQuery: query, commitsRef: ref, commitsError: null })
      try {
        const r = await gitLog(id, { limit: COMMIT_PAGE_SIZE, query, ref, signal: request.signal }, apiCallFor(id))
        if (request.signal.aborted || get().activeProjectId !== id) return
        const commits = r.commits ?? []
        set({ commits, commitsTotal: r.total ?? 0, commitsLoading: false, commitsError: r.error === 'not-a-repo' ? '当前项目不是 Git 仓库' : r.error ?? null })
        if (!commits.some((commit) => commit.sha === get().selectedSha)) {
          void get().selectCommit(commits[0]?.sha ?? null)
        }
      } catch (err) {
        if (request.signal.aborted || get().activeProjectId !== id) return
        set({ commitsLoading: false, commitsError: err instanceof Error ? err.message : String(err) })
      }
    },

    async loadMoreCommits() {
      const s = get()
      const id = s.activeProjectId
      if (!id || !s.gitRefs || s.commitsLoading || s.commits.length >= s.commitsTotal) return
      const request = new AbortController()
      historyRequest = request
      set({ commitsLoading: true, commitsError: null })
      try {
        const r = await gitLog(id, { skip: s.commits.length, limit: COMMIT_PAGE_SIZE, query: s.commitsQuery, ref: s.commitsRef, signal: request.signal }, apiCallFor(id))
        if (request.signal.aborted || get().activeProjectId !== id) return
        const seen = new Set(s.commits.map((commit) => commit.sha))
        set({ commits: [...s.commits, ...(r.commits ?? []).filter((commit) => !seen.has(commit.sha))],
          commitsTotal: r.total ?? s.commitsTotal, commitsLoading: false, commitsError: r.error ?? null })
      } catch (err) {
        if (request.signal.aborted || get().activeProjectId !== id) return
        set({ commitsLoading: false, commitsError: err instanceof Error ? err.message : String(err) })
      }
    },

    async selectCommit(sha) {
      const id = get().activeProjectId
      const request = ++commitDetailRequest
      set({ selectedSha: sha, commitDetail: null, commitDetailLoading: sha !== null, commitDetailError: null })
      if (!sha || !id) return
      try {
        const detail = await gitShow(id, sha, apiCallFor(id))
        if (!detail.commit) throw new Error('提交详情不可用')
        if (get().activeProjectId === id && request === commitDetailRequest) set({ commitDetail: detail, commitDetailLoading: false })
      } catch (err) {
        if (get().activeProjectId !== id || request !== commitDetailRequest) return
        set({ commitDetailLoading: false, commitDetailError: err instanceof Error ? err.message : String(err) })
      }
    },

    async ensureArchSpec(ref, refresh, projectId) {
      const id = projectId ?? get().activeProjectId
      if (!id) return { ok: false as const, error: 'no-project' }
      const cached = !refresh && get().activeProjectId === id ? get().archSpecCache.get(ref) : undefined
      if (cached) return { ok: true as const, spec: cached }
      const r = await archSpec(id, ref, apiCallFor(id))
      if (r.ok && get().activeProjectId === id) {
        const next = new Map(get().archSpecCache)
        next.set(ref, r.spec)
        set({ archSpecCache: next })
      }
      return r
    },

    async ensureCommitImpact(c) {
      const id = get().activeProjectId
      if (!id) return
      if (get().commitImpactCache.has(c.sha)) return
      // 根提交：无 parent 可比，显示「初始提交」
      if (c.parents.length === 0) {
        setImpact(set, get, c.sha, { text: '初始提交' })
        return
      }
      // 并发去重：同一 sha 只算一次
      if (pendingImpacts.has(c.sha)) return
      pendingImpacts.add(c.sha)
      try {
        const parent = c.parents[0]
        const [baseR, headR] = await Promise.all([get().ensureArchSpec(parent), get().ensureArchSpec(c.sha)])
        if (get().activeProjectId !== id) return
        // 无源码/无提交等场景不显示徽章（text 空串）
        if (!baseR.ok || !headR.ok) {
          setImpact(set, get, c.sha, { text: '' })
          return
        }
        const b = window.timber
        if (!b) {
          setImpact(set, get, c.sha, { text: '' })
          return
        }
        const r = await b.archDelta(JSON.stringify(baseR.spec), JSON.stringify(headR.spec), `${id}:${parent}..${c.sha}`)
        if (get().activeProjectId !== id) return
        if (!r.ok || !r.receipt) {
          setImpact(set, get, c.sha, { text: '' })
          return
        }
        setImpact(set, get, c.sha, { text: formatImpactSummary(r.receipt) })
      } catch {
        if (get().activeProjectId === id) setImpact(set, get, c.sha, { text: '' })
      } finally {
        pendingImpacts.delete(c.sha)
      }
    },

    openArchDelta(base, head) {
      if (!get().gitRefs?.head) return
      const id = get().activeProjectId
      if (id) rememberProjectView(id, 'architecture')
      set({ archDeltaRequest: { base, head }, view: 'architecture' })
    },
  }
  return { actions, abort }
}
