import type { Project, RemoteConfig } from '@shared/types'
import { api, apiWith } from '../api'
import type { State, StoreContext } from '../store'
import { askRemove } from '../utils/dialogs'
import { flushMarkdownEditor } from '../utils/markdownEditorRuntime'
import { sortProjectActivity, writeProjectActivity } from '../utils/projectActivity'
import {
  establishRemote, reestablishRemote, remoteBase, remotePathKey, saveRemotes, syncRemoteProjects, teardownRemote
} from '../utils/remote'
import { releaseProjectTerminals } from '../utils/resourceBottomStore'
import { applyAppearance } from '../utils/settings'
import {
  ACTIVE_PROJECT_KEY, projectWorkspaces, loadProjectWorkspaces, updateWorkspace,
  readProjectView, forgetProjectView, snapshotProjectWorkspace
} from './workspacePersistence'
import type { createDocumentStore } from './documentStore'
import type { createRevisionStore } from './revisionStore'

type ProjectActions = Pick<State,
  'connectRemote' | 'reconnectRemote' | 'openRemoteProject' | 'disconnectRemote' | 'removeRemote' | 'init' |
  'importProject' | 'createBlankProject' | 'markProjectActivity' | 'toggleProjectPin' | 'openFiles' |
  'importRemoteProject' | 'removeProject' | 'selectProject' | 'rescan'>

export function createProjectStore(
  ctx: StoreContext,
  documents: ReturnType<typeof createDocumentStore>,
  revisions: ReturnType<typeof createRevisionStore>
): ProjectActions {
  const { get, set, apiFor, saves, invalidateResourceTree } = ctx

  // Only the latest navigation may take focus, including delayed imports and reconnections.
  let selectionRequest = 0
  const connecting = new Map<RemoteConfig, { ids?: Set<string>; ready: Promise<boolean> }>()

  /** 两个远程配置是否指向同一目标（防重复连接导致项目翻倍） */
  function sameRemoteTarget(a: RemoteConfig, b: RemoteConfig): boolean {
    if ((a.kind ?? 'custom') !== (b.kind ?? 'custom')) return false
    if (a.kind === 'wsl' && b.kind === 'wsl') return (a.wsl?.distro ?? '') === (b.wsl?.distro ?? '')
    if (a.kind === 'ssh' && b.kind === 'ssh')
      return a.ssh?.host === b.ssh?.host && a.ssh?.user === b.ssh?.user
    return a.host === b.host && a.port === b.port
  }

  function mergeProjects(local: Project[], remotes: RemoteConfig[], remoteProjects: Project[]): Project[] {
    return [...local, ...remoteProjects.filter((p) => {
      if (!p.remoteId) return false
      const r = remotes.find((x) => x.id === p.remoteId)
      if (!r?.connected) return false
      // 分项目连接管理（v0.5.6）：undefined = 全部可见；数组 = 仅清单内项目可见
      if (r.connectedProjectIds === undefined) return true
      return r.connectedProjectIds.includes(p.id.slice(p.remoteId.length + 1))
    })]
  }

  function remoteProjectIds(remote: RemoteConfig): string[] {
    const ids = new Set((remote.projects ?? []).map((p) => `${remote.id}:${p.id}`))
    for (const p of get().projects) if (p.remoteId === remote.id) ids.add(p.id)
    for (const id of projectWorkspaces.keys()) if (id.startsWith(remote.id + ':')) ids.add(id)
    return [...ids]
  }

  function clearActiveProject(): Partial<State> {
    documents.abort()
    revisions.abort()
    return {
      activeProjectId: null, gitRefs: null, tabs: [], activeTabId: null, activeDoc: null, docError: null,
      annotations: [], composeQuote: null, docLoading: false, dirty: false, draft: '', saving: false,
      resourceFocused: false, resourceReveal: null, selectedDir: null, view: 'resources'
    }
  }

  /** A lost connection is reversible. Keep its workspace and release the disappearing sessions. */
  function updateRemoteProjects(remotes: RemoteConfig[], entries: Project[]): void {
    const previous = get()
    const projects = mergeProjects(previous.localProjects, remotes, entries)
    const dropped = previous.projects.filter((p) => p.remoteId && !projects.some((next) => next.id === p.id))
    const clear = dropped.some((p) => p.id === previous.activeProjectId)
    if (clear) {
      flushMarkdownEditor()
      snapshotProjectWorkspace(get(), true)
    }
    set({ remotes, projects, ...(clear ? clearActiveProject() : {}) })
    const release = new Set(dropped.map((p) => p.id))
    for (const remote of previous.remotes) {
      if (!remote.connected || !remote.connId || remotes.some((r) => r.connected && r.connId === remote.connId)) continue
      remoteProjectIds(remote).forEach((id) => release.add(id))
      void teardownRemote(remote.connId)
    }
    release.forEach(releaseProjectTerminals)
  }

  function releaseUnusedConnection(connId?: string): void {
    if (connId && !get().remotes.some((r) => r.connected && r.connId === connId)) void teardownRemote(connId)
  }

  async function reconnect(remote: RemoteConfig): Promise<boolean> {
    const remoteId = remote.id
    let connId: string | undefined
    try {
      const { remote: ok } = await reestablishRemote(remote)
      connId = ok.connId
      if (!get().remotes.includes(remote)) return false
      const synced = await syncRemoteProjects(ok)
      if (!get().remotes.includes(remote)) return false
      const ids = connecting.get(remote)?.ids
      synced.remote.connectedProjectIds = ids ? [...ids] : undefined
      const remotes = get().remotes.map((r) => (r.id === remoteId ? synced.remote : r))
      saveRemotes(remotes)
      updateRemoteProjects(remotes, [
        ...get().projects.filter((p) => p.remoteId && p.remoteId !== remoteId), ...synced.projects
      ])
      get().toast('ok', `${synced.remote.name} 已重新连接`)
      return true
    } catch (err) {
      if (!get().remotes.includes(remote)) return false
      const remotes = get().remotes.map((r) =>
        r.id === remoteId ? { ...r, connected: false, connId: undefined, lastError: String(err) } : r
      )
      try { saveRemotes(remotes) } catch { /* Report the connection failure below. */ }
      updateRemoteProjects(remotes, get().projects)
      get().toast('err', `重连失败：${err}`)
      return false
    } finally {
      releaseUnusedConnection(connId)
    }
  }

  let removing = false

  async function removeSafely(ids: string[], name: string, connection: boolean, unregister: () => Promise<Partial<State>>): Promise<void> {
    if (removing) return
    removing = true
    let cancelled = true
    const surface = document.querySelector<HTMLElement>('.app-surface')
    try {
      flushMarkdownEditor()
      await saves.pause(ids)
      const dirtyTabs = () => ids.flatMap((id) => saves.tabsFor(id).filter((t) => t.dirty).map((tab) => ({ id, tab })))
      const dirty = dirtyTabs()
      const choice = await askRemove(name, dirty.length, connection)
      if (choice === 'cancel') return
      flushMarkdownEditor()
      const latest = dirtyTabs()
      if (dirty.length !== latest.length || latest.some(({ tab, id }, i) => dirty[i].id !== id ||
        dirty[i].tab.id !== tab.id || dirty[i].tab.path !== tab.path || dirty[i].tab.draft !== tab.draft)) {
        get().toast('info', '草稿已变化，请重新确认移除')
        return
      }
      cancelled = false
      if (surface) surface.inert = true
      set({ removingProjects: true })
      if (choice === 'save') {
        for (const { id, tab } of dirty) if (!await saves.save(id, tab.id, true)) return
        if (dirtyTabs().length) {
          get().toast('err', '仍有未保存的修改，已取消移除')
          return
        }
      }
      const changes = await unregister()
      const current = get()
      const clear = !!current.activeProjectId && ids.includes(current.activeProjectId)
      const workspaceRevisions = { ...current.workspaceRevisions }
      for (const id of ids) {
        delete workspaceRevisions[id]
        updateWorkspace(id, null)
        forgetProjectView(id)
      }
      set({ ...changes, workspaceRevisions, ...(clear ? clearActiveProject() : {}) })
      ids.forEach(releaseProjectTerminals)
      if (clear && get().projects.length) await get().selectProject(get().projects[0].id)
      get().toast('ok', `已从列表移除「${name}」`)
    } catch (error) {
      get().toast('err', `移除失败：${error instanceof Error ? error.message : error}`)
    } finally {
      if (surface) surface.inert = false
      set({ removingProjects: false })
      saves.resume(ids, cancelled)
      removing = false
    }
  }

  return {
    async connectRemote(params, onLog) {
      let connId: string | undefined
      try {
        const { remote } = await establishRemote(params, onLog)
        connId = remote.connId
        // 同一目标（发行版/主机/端口）重复连接时沿用旧配置 id 与本地项目清单，
        // 避免出现双份远程，也保证本地移除过的项目不会"复活"
        const dup = get().remotes.find((r) => r.id !== remote.id && sameRemoteTarget(r, remote))
        if (dup) {
          remote.id = dup.id
          // 沿用已存条目的本地项目清单；已存条目缺该字段（v0.3.11 前的老数据）时保持
          // undefined，由 syncRemoteProjects 首连一次性采纳远端注册表完成迁移
          remote.projectPaths = dup.projectPaths
        }
        const synced = await syncRemoteProjects(remote)
        if (dup && !get().remotes.includes(dup)) throw new Error('连接配置已变更，请重试')
        const remotes = [...get().remotes.filter((r) => r.id !== synced.remote.id), synced.remote]
        saveRemotes(remotes)
        updateRemoteProjects(remotes, [
          ...get().projects.filter((p) => p.remoteId && p.remoteId !== synced.remote.id), ...synced.projects
        ])
        get().toast('ok', `已连接 ${synced.remote.name}（${synced.projects.length} 个项目）`)
        return synced.remote.id
      } catch (err) {
        get().toast('err', `连接失败：${err}`)
        throw err
      } finally {
        releaseUnusedConnection(connId)
      }
    },

    async openRemoteProject(remoteId, projectId, path) {
      const request = ++selectionRequest
      if (!await get().reconnectRemote(remoteId, projectId) || request !== selectionRequest) return
      const target = projectId ? `${remoteId}:${projectId}` : path
        ? get().projects.find((p) => p.remoteId === remoteId && remotePathKey(p.path) === remotePathKey(path))?.id
        : undefined
      if (target) await get().selectProject(target)
    },

    async reconnectRemote(remoteId, projectId) {
      const remote = get().remotes.find((r) => r.id === remoteId)
      if (!remote) return false
      // 分项目接入（v0.5.6）：连接还活着时，把占位项目加进可见清单即可，
      // 无需重建 SSH/WSL 通道；可见项目从快照清单重建（被过滤的项目不在当前列表里）
      const pending = connecting.get(remote)
      if (pending) {
        if (projectId) pending.ids?.add(projectId)
        else pending.ids = undefined
        return pending.ready
      }
      if (remote.connected && projectId && remote.connectedProjectIds !== undefined) {
        const ids = [...new Set([...remote.connectedProjectIds, projectId])]
        const remotes = get().remotes.map((r) =>
          r.id === remoteId ? { ...r, connectedProjectIds: ids } : r
        )
        saveRemotes(remotes)
        const mine: Project[] = (remote.projects ?? [])
          .filter((sp) => ids.includes(sp.id))
          .map((sp) => ({ ...sp, id: `${remote.id}:${sp.id}`, remoteId: remote.id, addedAt: '' }))
        updateRemoteProjects(remotes, [
          ...get().projects.filter((p) => p.remoteId && p.remoteId !== remoteId), ...mine
        ])
        return true
      }
      const attempt = {
        ids: projectId ? new Set([...(remote.connectedProjectIds ?? []), projectId]) : undefined,
        ready: reconnect(remote)
      }
      connecting.set(remote, attempt)
      try {
        return await attempt.ready
      } finally {
        connecting.delete(remote)
      }
    },

    disconnectRemote(remoteId) {
      const remote = get().remotes.find((r) => r.id === remoteId)
      if (!remote) return
      const remotes = get().remotes.map((r) =>
        r.id === remoteId ? { ...r, connected: false, lastError: undefined, connId: undefined } : r
      )
      try { saveRemotes(remotes) } catch {
        get().toast('err', '连接状态未能写入本机，工作区草稿已保留')
      }
      updateRemoteProjects(remotes, get().projects)
      get().toast('info', `已断开 ${remote.name}，需要时可点击 ⟳ 重新连接`)
    },

    async removeRemote(remoteId) {
      const remote = get().remotes.find((r) => r.id === remoteId)
      if (!remote) return
      await removeSafely(remoteProjectIds(remote), remote.name, true, async () => {
        const remotes = get().remotes.filter((r) => r.id !== remoteId)
        saveRemotes(remotes)
        if (remote.connId) void teardownRemote(remote.connId)
        return { remotes, projects: mergeProjects(get().localProjects, remotes, get().projects) }
      })
    },

    async init() {
      const settings = get().settings
      applyAppearance(settings)
      set({ sidebarCollapsed: false, annPanelOpen: true })
      documents.startDocumentWatcher()
      await loadProjectWorkspaces((message) => get().toast('err', message))
      try {
        const r = await api<{ projects: Project[] }>('GET', '/api/projects')
        const localProjects = r.projects ?? []
        // 远程连接不自动重连：重启后保持未连接占位，由用户点击 ⟳ 手动重连（zcode 式）
        set({ localProjects, projects: mergeProjects(localProjects, get().remotes, []) })
      } catch (err) {
        set({ fatalError: String(err), ready: true })
        return
      }
      const projects = get().projects
      let lastProjectId: string | null = null
      try { lastProjectId = localStorage.getItem(ACTIVE_PROJECT_KEY) } catch { /* 忽略不可用存储 */ }
      const first = projects.find((project) => project.id === lastProjectId) ?? sortProjectActivity(projects, get().projectActivity)[0]
      if (first) await get().selectProject(first.id)
      set({ ready: true })
    },

    async importProject(path) {
      const request = ++selectionRequest
      try {
        const p = await api<Project>('POST', '/api/projects', { path })
        // POST 响应即完整项目信息，本地合并，省去整表重拉
        const localProjects = [...get().localProjects.filter((x) => x.id !== p.id), p]
        set({ localProjects, projects: mergeProjects(localProjects, get().remotes, get().projects) })
        get().toast('ok', p.docCountPending ? `已导入 ${p.name}，正在统计文档` : `已导入 ${p.name}（${p.docCount} 篇文档）`)
        if (request === selectionRequest) {
          get().markProjectActivity(p.id)
          void get().selectProject(p.id)
        }
        return true
      } catch (err) {
        get().toast('err', `导入失败：${err}`)
        return false
      }
    },

    async createBlankProject(parent, name) {
      const request = ++selectionRequest
      const project = await api<Project>('POST', '/api/projects', { path: parent, createName: name })
      const localProjects = [...get().localProjects.filter(({ id }) => id !== project.id), project]
      set({ localProjects, projects: mergeProjects(localProjects, get().remotes, get().projects) })
      if (request !== selectionRequest) return
      get().markProjectActivity(project.id)
      void get().selectProject(project.id).then(() => {
        if (get().activeProjectId === project.id) get().setView('resources')
      })
    },

    markProjectActivity(projectId) {
      const previous = get().projectActivity
      const activity = { ...previous, [projectId]: { ...previous[projectId], changedAt: Date.now() } }
      set({ projectActivity: activity })
      writeProjectActivity(activity)
    },

    toggleProjectPin(projectId) {
      const previous = get().projectActivity
      const activity = { ...previous, [projectId]: { ...previous[projectId], pinnedAt: previous[projectId]?.pinnedAt ? undefined : Date.now() } }
      set({ projectActivity: activity })
      writeProjectActivity(activity)
    },

    async openFiles(paths) {
      let request = ++selectionRequest
      for (const path of paths) {
        try {
          const project = await api<Project>('POST', '/api/projects', { path })
          const localProjects = [...get().localProjects.filter((item) => item.id !== project.id), project]
          set({ localProjects, projects: mergeProjects(localProjects, get().remotes, get().projects) })
          if (request !== selectionRequest) continue
          set({ settingsOpen: false })
          const switched = get().selectProject(project.id)
          request = selectionRequest
          await switched
          if (request === selectionRequest && get().activeProjectId === project.id) {
            get().setView('resources')
            if (project.file) await get().openTab(project.file, { pinned: true })
          }
        } catch (error) {
          get().toast('err', `打开文件失败：${error instanceof Error ? error.message : error}`)
        }
      }
    },

    async importRemoteProject(remoteId, path) {
      const remote = get().remotes.find((r) => r.id === remoteId)
      if (!remote?.connected) return
      const request = ++selectionRequest
      try {
        const p = await apiWith<Project>(remoteBase(remote), remote.token, 'POST', '/api/projects', { path })
        if (!get().remotes.includes(remote)) throw new Error('项目连接已改变，请重新导入')
        // 本地合成远程项目条目，省去整表重拉
        const composed: Project = { ...p, id: `${remoteId}:${p.id}`, remoteId }
        // 记入本地项目清单与快照（本地为真相，重连时按清单恢复，断开后按原名占位）
        const remotes = get().remotes.map((r) =>
          r.id === remoteId
            ? {
                ...r,
                projectPaths: [...new Set([...(r.projectPaths ?? []), p.path])],
                connectedProjectIds: r.connectedProjectIds && [...new Set([...r.connectedProjectIds, p.id])],
                projects: [
                  ...(r.projects ?? []).filter((x) => x.id !== p.id),
                  { id: p.id, name: p.name, path: p.path, docCount: p.docCount }
                ]
              }
            : r
        )
        saveRemotes(remotes)
        set({
          remotes,
          projects: mergeProjects(get().localProjects, remotes, [
            ...get().projects.filter((x) => x.remoteId && x.id !== composed.id),
            composed
          ])
        })
        get().toast('ok', p.docCountPending ? `已导入 ${p.name}，正在统计文档` : `已导入 ${p.name}（${p.docCount} 篇文档）`)
        if (request !== selectionRequest) return
        get().markProjectActivity(composed.id)
        void get().selectProject(composed.id)
      } catch (err) {
        get().toast('err', `导入失败：${err}`)
        throw err
      }
    },

    async removeProject(id, displayName) {
      const p = get().projects.find((x) => x.id === id)
      const remote = get().remotes.find((r) => r.id === p?.remoteId || id.startsWith(r.id + ':'))
      const snapshot = remote?.projects?.find((sp) => `${remote.id}:${sp.id}` === id)
      if (!p && !snapshot) return
      await removeSafely([id], displayName ?? p?.name ?? snapshot!.name, false, async () => {
        if (remote) {
          const path = p?.path ?? snapshot?.path
          const remotes = get().remotes.map((r) => r.id !== remote.id ? r : {
            ...r,
            projectPaths: (r.projectPaths ?? []).filter((x) => x !== path),
            projects: (r.projects ?? []).filter((sp) => `${r.id}:${sp.id}` !== id),
            connectedProjectIds: r.connectedProjectIds?.filter((projectId) => `${r.id}:${projectId}` !== id)
          })
          // The local list owns remote membership. An offline sidecar cannot prevent removal.
          saveRemotes(remotes)
          if (remote.connected) void apiFor(id)('DELETE', `/api/projects/${id}`).catch(() => {})
          return { remotes, projects: get().projects.filter((x) => x.id !== id) }
        }
        await api('DELETE', `/api/projects/${id}`)
        const localProjects = get().localProjects.filter((x) => x.id !== id)
        return { localProjects, projects: mergeProjects(localProjects, get().remotes, get().projects) }
      })
    },

    async selectProject(id) {
      ++selectionRequest
      flushMarkdownEditor()
      const s = get()
      if (id === s.activeProjectId || !s.projects.some((project) => project.id === id)) return
      // Switch synchronously. The previous project's writer owns its tab and can finish in the background.
      saves.saveOnLeave()
      snapshotProjectWorkspace(s, true)
      documents.abort()
      revisions.abort()
      const workspace = projectWorkspaces.get(id)
      const target = workspace?.tabs.find((t) => t.id === workspace.activeTabId) ?? workspace?.tabs[0]
      try { localStorage.setItem(ACTIVE_PROJECT_KEY, id) } catch { /* 忽略不可用存储 */ }
      set({
        activeProjectId: id,
        saving: false,
        view: s.projects.find((project) => project.id === id)?.kind === 'file' ? 'resources' : readProjectView(id),
        gitRefs: null,
        tabs: workspace?.tabs ?? [],
        activeTabId: null,
        activeDoc: null,
        docLoading: Boolean(target),
        docError: null,
        draft: '',
        dirty: false,
        resourceFocused: false,
        resourceReveal: null,
        annotations: [],
        composeQuote: null,
        selectedDir: null,
        // 历史/架构/代码域随项目切换清空（缓存按项目隔离，重进时重新加载）
        commits: [],
        commitsTotal: 0,
        commitsLoading: false,
        commitsProjectId: null,
        commitsQuery: '',
        commitsRef: 'HEAD',
        commitsError: null,
        selectedSha: null,
        commitDetail: null,
        commitDetailLoading: false,
        commitDetailError: null,
        archSpecCache: new Map(),
        archHtmlCache: new Map(),
        commitImpactCache: new Map(),
        archDeltaRequest: null
      })
      void get().refreshGitRefs()
      // 打开的文档恢复不再等待递归文件树扫描。
      if (target) {
        await documents.load(target)
      } else {
        const project = get().projects.find((item) => item.id === id)
        if (project?.kind === 'file' && project.file) await get().openTab(project.file, { pinned: true })
      }
    },

    async rescan() {
      const id = get().activeProjectId
      if (!id) return
      invalidateResourceTree(id)
      void get().refreshGitRefs()
    },
  }
}
