import { useCallback, useEffect, useState } from 'react'
import { resourceFocusActive, useStore, workspaceView } from './store'
import TitleBar from './components/TitleBar'
import Sidebar from './components/Sidebar'
import ResourceView from './components/ResourceView'
import AppDialog from './components/AppDialog'
import RecoveredDrafts from './components/RecoveredDrafts'
import { askInput, hasDialog } from './utils/dialogs'
import HistoryView from './components/HistoryView'
import ArchitectureView from './components/ArchitectureView'
import ArchitectureLibraryPane from './components/ArchitectureLibraryPane'
import { availableDiagramName, updateArchitectureLibrary } from './utils/architecture'
import { filterKeyForProject } from './utils/settings'
import Toasts from './components/Toasts'
import SettingsView from './components/SettingsView'
import ExploreSidebar, { type ExplorePane } from './components/ExploreSidebar'
import type { KnowledgeLookup } from './utils/exploreKnowledge'
import ExternalPage from './components/ExternalPage'
import AddProjectDialog from './components/AddProjectDialog'
import Logo from './components/Logo'

export default function App() {
  const { init, closeExtPage } = useStore.getState()
  const ready = useStore((s) => s.ready)
  const fatalError = useStore((s) => s.fatalError)
  const projects = useStore((s) => s.projects)
  const annPanelOpen = useStore((s) => s.annPanelOpen)
  const extPageUrl = useStore((s) => s.extPageUrl)
  const settingsOpen = useStore((s) => s.settingsOpen)
  const activeProjectId = useStore((s) => s.activeProjectId)
  const removingProjects = useStore((s) => s.removingProjects)
  const view = useStore(workspaceView)
  const [explorePane, setExplorePane] = useState<ExplorePane>('architecture')
  const [knowledgeLookup, setKnowledgeLookup] = useState<KnowledgeLookup>()
  const [aiPanelHosts, setAiPanelHosts] = useState(() => new Map<string, HTMLDivElement>())
  const resourceFocused = useStore(resourceFocusActive)
  const [architectureProjectIds, setArchitectureProjectIds] = useState<string[]>([])
  const [presentingProjectId, setPresentingProjectId] = useState<string | null>(null)
  const [creatingDiagram, setCreatingDiagram] = useState(false)
  const project = projects.find((item) => item.id === activeProjectId)
  const architectureKey = project && project.kind !== 'file' ? filterKeyForProject(project) : ''
  const exploring = view === 'architecture' && !settingsOpen
  const presentation = exploring && !!architectureKey && presentingProjectId === activeProjectId
  const architectureProjects = architectureProjectIds.flatMap((id) => {
    const item = projects.find((project) => project.id === id)
    return item && item.kind !== 'file' ? [item] : []
  })

  const changePresentation = useCallback((projectId: string, presenting: boolean) => {
    const store = useStore.getState()
    if (presenting && (workspaceView(store) !== 'architecture' || store.settingsOpen || store.activeProjectId !== projectId)) return
    setPresentingProjectId((current) => presenting ? projectId : current === projectId ? null : current)
  }, [])

  const setArchitectureHost = useCallback((projectId: string, node: HTMLDivElement | null) => {
    setAiPanelHosts((hosts) => {
      if (hosts.get(projectId) === (node ?? undefined)) return hosts
      const next = new Map(hosts)
      if (node) next.set(projectId, node)
      else next.delete(projectId)
      return next
    })
  }, [])

  const openExplorePane = useCallback((pane: ExplorePane) => {
    setExplorePane(pane)
    const store = useStore.getState()
    if (!store.annPanelOpen) store.toggleAnnPanel()
  }, [])

  const openKnowledgeForNode = useCallback((lookup: KnowledgeLookup) => {
    const store = useStore.getState()
    if (store.view !== 'architecture' || store.settingsOpen || store.activeProjectId !== lookup.projectId) return
    setKnowledgeLookup(lookup)
    openExplorePane('knowledge')
  }, [openExplorePane])

  const newDiagram = async (): Promise<void> => {
    if (!activeProjectId || !architectureKey || creatingDiagram) return
    setCreatingDiagram(true)
    try {
      const requested = await askInput('可按用途命名。留空时自动编号。', '', '新建架构图')
      if (requested === null) return
      const id = crypto.randomUUID()
      await updateArchitectureLibrary(architectureKey, (library) => ({ activeId: id, diagrams: [...library.diagrams, {
        id, name: availableDiagramName(library, requested), spec: null, updatedAt: new Date().toISOString()
      }] }))
      useStore.getState().markProjectActivity(activeProjectId)
    } catch (error) {
      useStore.getState().toast('err', `新建架构图失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setCreatingDiagram(false)
    }
  }

  useEffect(() => {
    void init()
  }, [init])

  useEffect(() => {
    if (view !== 'architecture' || !activeProjectId || !architectureKey) return
    setArchitectureProjectIds((current) => current[0] === activeProjectId ? current : [
      activeProjectId, ...current.filter((id) => id !== activeProjectId)
    ])
  }, [view, activeProjectId, architectureKey])

  useEffect(() => {
    const bridge = window.timber
    if (!ready || fatalError || !bridge) return
    let opening = Promise.resolve()
    const drain = (): void => {
      opening = opening.then(async () => {
        const paths = await bridge.takePendingFiles()
        await useStore.getState().openFiles(paths)
      }).catch((error) => useStore.getState().toast('err', `打开文件失败：${String(error)}`))
    }
    const off = bridge.onPendingFiles(drain)
    drain()
    return off
  }, [ready, fatalError])

  // 主进程拦截到的外链（导航 / window.open）转应用内浮层；浮层未挂载也能收到
  useEffect(() => window.timber?.onOpenExternalPage((url) => useStore.getState().openExtPage(url)), [])

  useEffect(() => {
    const save = (event: KeyboardEvent): void => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.isComposing ||
          event.defaultPrevented || event.key.toLowerCase() !== 's' || hasDialog()) return
      const state = useStore.getState()
      if (workspaceView(state) !== 'resources' || state.settingsOpen || state.addProjectOpen || !state.activeDoc) return
      event.preventDefault()
      void state.saveDoc()
    }
    window.addEventListener('keydown', save)
    return () => window.removeEventListener('keydown', save)
  }, [])

  useEffect(() => {
    if (!resourceFocused) return
    const exitFocus = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || hasDialog() ||
        document.querySelector('[aria-modal="true"], .ctx-menu, .tb-view-menu, .img-lightbox, .mm-lightbox')) return
      event.preventDefault()
      useStore.getState().setResourceFocus(false)
      document.querySelector<HTMLButtonElement>('.resource-focus-button')?.focus({ preventScroll: true })
    }
    window.addEventListener('keydown', exitFocus)
    return () => window.removeEventListener('keydown', exitFocus)
  }, [resourceFocused])

  // 标签快捷键（主进程 before-input-event 拦截后转发）：Ctrl+W 关闭、Ctrl+Tab 切换
  useEffect(
    () =>
      window.timber?.onTabShortcut((kind) => {
        if (hasDialog() || document.querySelector('dialog[open], [aria-modal="true"]')) return
        const s = useStore.getState()
        if (kind === 'escape' && resourceFocusActive(s) && document.activeElement?.matches('iframe.html-view') &&
            !document.querySelector('.ctx-menu, .tb-view-menu, .img-lightbox, .mm-lightbox')) {
          s.setResourceFocus(false)
          document.querySelector<HTMLButtonElement>('.resource-focus-button')?.focus({ preventScroll: true })
        } else if (kind === 'close' && s.activeTabId) s.closeTab(s.activeTabId)
        else if (kind === 'next' && s.tabs.length > 1) {
          const idx = s.tabs.findIndex((t) => t.id === s.activeTabId)
          void s.activateTab(s.tabs[(idx + 1) % s.tabs.length].id)
        }
      }),
    []
  )

  if (!ready) {
    return (
      <div className="boot">
        <Logo size={56} />
        <div className="boot-text">Timber 正在启动…</div>
      </div>
    )
  }

  if (fatalError) {
    return (
      <div className="app">
      <TitleBar />
      <div className="boot">
        <Logo size={56} />
        <div className="boot-text">sidecar 服务连接失败</div>
        <div className="boot-err">{fatalError}</div>
        <div className="boot-hint">
          {window.timber ? '请重新启动 Timber 后重试。' : <>纯 Web 预览模式需先手动启动 sidecar：
          <code>sidecar/bin/timberd.exe -addr 127.0.0.1:37123 -token dev-token -data ./sidecar/data</code>
          </>}
        </div>
      </div>
      </div>
    )
  }

  return (
    <div className="app">
      <div className={`app-surface${presentation ? ' architecture-presenting' : ''}`}>
        {!resourceFocused && <TitleBar />}
        <div className={`app-body${resourceFocused ? ' resource-focused' : ''}`}>
          {settingsOpen ? <SettingsView /> : (
            <>
              <Sidebar projectExtra={view === 'architecture' && architectureKey ? <ArchitectureLibraryPane key={architectureKey}
                projectKey={architectureKey} creating={creatingDiagram} onNew={() => void newDiagram()} /> : null} />
              {view !== 'architecture' ? <main className="reader-wrap">{view === 'history' ? <HistoryView /> : <ResourceView />}</main>
                : !architectureKey && <main className="reader-wrap explore-empty">
                  <div>
                    <h1>探索项目</h1>
                    <p>打开一个工程目录查看架构，或在右侧检索已有知识库。</p>
                    <div className="explore-empty-actions">
                      <button type="button" className="btn-primary" onClick={() => useStore.getState().openAddProject()}>添加项目</button>
                      <button type="button" className="btn-ghost" onClick={() => openExplorePane('knowledge')}>打开知识库</button>
                    </div>
                  </div>
                </main>}
              {view === 'resources' && annPanelOpen && <Sidebar section="files" />}
              {view === 'history' && annPanelOpen && <Sidebar key={activeProjectId} section="history" />}
            </>
          )}
          {architectureProjects.map((workspaceProject) => {
            const projectId = workspaceProject.id
            const isCurrentArchitecture = view === 'architecture' && activeProjectId === projectId
            const active = !settingsOpen && isCurrentArchitecture
            // Keep this project's UA frame while Settings changes its theme.
            // Other inactive projects still release their Viewer sessions.
            return <main className="reader-wrap architecture-workspace" key={projectId} hidden={!active}>
              <ArchitectureView projectId={projectId} projectKey={filterKeyForProject(workspaceProject)}
                aiPanelHost={aiPanelHosts.get(projectId) ?? null} active={active} retainUA={settingsOpen && isCurrentArchitecture}
                creating={creatingDiagram} onNew={() => void newDiagram()}
                onOpenArchitectureChat={() => openExplorePane('architecture')} onKnowledgeLookup={openKnowledgeForNode}
                onPresentationChange={changePresentation} />
            </main>
          })}
          <ExploreSidebar visible={exploring && annPanelOpen} pane={explorePane}
            activeProjectId={architectureKey ? activeProjectId : null} projectIds={architectureProjects.map(({ id }) => id)}
            onPaneChange={setExplorePane} onArchitectureHost={setArchitectureHost} lookup={knowledgeLookup} />
        </div>
        <AddProjectDialog />
        <RecoveredDrafts />
        {extPageUrl && <ExternalPage url={extPageUrl} onClose={closeExtPage} />}
      </div>
      {removingProjects && <div className="app-dialog-mask" role="status"><div className="app-dialog">正在处理项目，请稍候…</div></div>}
      <AppDialog />
      <Toasts />
    </div>
  )
}
