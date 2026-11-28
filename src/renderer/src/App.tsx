import { useEffect, useState, type MouseEvent as ReactMouseEvent } from 'react'
import { useStore, workspaceView } from './store'
import TitleBar from './components/TitleBar'
import Sidebar from './components/Sidebar'
import ResourceView from './components/ResourceView'
import AppDialog from './components/AppDialog'
import { askInput, hasDialog } from './utils/dialogs'
import HistoryView from './components/HistoryView'
import ArchitectureView from './components/ArchitectureView'
import ArchitectureLibraryPane from './components/ArchitectureLibraryPane'
import { availableDiagramName, updateArchitectureLibrary } from './utils/architecture'
import { filterKeyForProject } from './utils/settings'
import Toasts from './components/Toasts'
import UpdateCard from './components/UpdateCard'
import SettingsView from './components/SettingsView'
import KnowledgeView from './components/KnowledgeView'
import ExternalPage from './components/ExternalPage'
import AddProjectDialog from './components/AddProjectDialog'
import Logo from './components/Logo'

export default function App() {
  const { init, ready, fatalError, annPanelOpen, annPanelWidth, extPageUrl, closeExtPage, settingsOpen, activeProjectId } = useStore()
  const view = useStore(workspaceView)
  const [knowledgeVisited, setKnowledgeVisited] = useState(false)
  const resourceFocused = useStore((s) => s.resourceFocused && !!s.activeTabId && workspaceView(s) === 'resources' && !s.settingsOpen)
  const [archAiHost, setArchAiHost] = useState<HTMLDivElement | null>(null)
  const [architecturePresenting, setArchitecturePresenting] = useState(false)
  const [creatingDiagram, setCreatingDiagram] = useState(false)
  const project = useStore((s) => s.projects.find((p) => p.id === s.activeProjectId))
  const architectureKey = project && project.kind !== 'file' ? filterKeyForProject(project) : ''
  const presentation = architecturePresenting && view === 'architecture' && !settingsOpen

  const newDiagram = async (): Promise<void> => {
    if (!activeProjectId || !architectureKey || creatingDiagram) return
    setCreatingDiagram(true)
    try {
      const requested = await askInput('可按用途命名。留空时自动编号。', '', '新建架构图')
      if (requested === null) return
      const store = useStore.getState()
      const result = store.activeProjectId === activeProjectId ? await store.ensureArchSpec('HEAD') : null
      const id = crypto.randomUUID()
      await updateArchitectureLibrary(architectureKey, (library) => ({ activeId: id, diagrams: [...library.diagrams, {
        id, name: availableDiagramName(library, requested), spec: result?.ok ? result.spec : null, updatedAt: new Date().toISOString()
      }] }))
    } catch (error) {
      useStore.getState().toast('err', `新建架构图失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setCreatingDiagram(false)
    }
  }

  /** 架构 AI 复用右侧栏的宽度偏好与左缘拖拽调宽。 */
  const startArchAiResize = (e: ReactMouseEvent): void => {
    e.preventDefault()
    const startX = e.clientX
    const startW = e.currentTarget.parentElement!.getBoundingClientRect().width
    const onMove = (ev: MouseEvent): void => useStore.getState().setAnnPanelWidth(startW - ev.clientX + startX)
    const onUp = (): void => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      document.body.classList.remove('col-resizing')
    }
    document.body.classList.add('col-resizing')
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  useEffect(() => {
    void init()
  }, [init])

  useEffect(() => {
    if (view === 'knowledge') setKnowledgeVisited(true)
  }, [view])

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
        if (hasDialog()) return
        const s = useStore.getState()
        if (kind === 'close' && s.activeTabId) s.closeTab(s.activeTabId)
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
        <TitleBar />
        <div className={`app-body${resourceFocused ? ' resource-focused' : ''}`}>
          {settingsOpen ? <SettingsView /> : view === 'knowledge' ? null : (
            <>
              <Sidebar projectExtra={view === 'architecture' && architectureKey ? <ArchitectureLibraryPane key={architectureKey}
                projectKey={architectureKey} creating={creatingDiagram} onNew={() => void newDiagram()} /> : null} />
              <main className="reader-wrap">
                {view === 'history' ? <HistoryView /> : view === 'architecture' ? <ArchitectureView key={activeProjectId}
                  aiPanelHost={archAiHost} projectKey={architectureKey} creating={creatingDiagram} onNew={() => void newDiagram()}
                  onPresentationChange={setArchitecturePresenting} /> : <ResourceView />}
              </main>
              {view === 'resources' && annPanelOpen && <Sidebar section="files" />}
              {view === 'history' && annPanelOpen && <Sidebar key={activeProjectId} section="history" />}
              {view === 'architecture' && activeProjectId && (
                <aside className="sidebar architecture-sidebar" hidden={!annPanelOpen} style={{ width: annPanelWidth }} aria-label="架构 AI 侧栏">
                  <div className="sb-resizer" onMouseDown={startArchAiResize} title="拖拽调整宽度" />
                  <div className="architecture-ai-host" ref={setArchAiHost} />
                </aside>
              )}
            </>
          )}
          {/* Keep the workbench alive so leaving it doesn't abort an index, search or answer. */}
          {(knowledgeVisited || view === 'knowledge') && <KnowledgeView hidden={settingsOpen || view !== 'knowledge'} />}
        </div>
        <AddProjectDialog />
        {extPageUrl && <ExternalPage url={extPageUrl} onClose={closeExtPage} />}
      </div>
      <AppDialog />
      <Toasts />
      <UpdateCard />
    </div>
  )
}
