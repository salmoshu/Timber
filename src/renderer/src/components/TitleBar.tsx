import { useEffect, useRef, useState } from 'react'
import { useStore, workspaceView, type AppView } from '../store'
import Logo from './Logo'
import { IconChevronDown, IconClose, IconFolder, IconMaximize, IconMinimize, IconPanelLeft, IconPanelRight, IconRemote, IconRestore, IconSettings, WorkspaceIcon } from './icons'

const VIEWS: { key: AppView; label: string; description: string }[] = [
  { key: 'resources', label: '资源', description: '文件、代码与文档' },
  { key: 'architecture', label: '架构', description: '项目结构与依赖' },
  { key: 'history', label: '历史', description: '提交、分支与 AI 会话' },
  { key: 'knowledge', label: '知识库', description: '跨项目 Git 快照、检索与问答' }
]

export default function TitleBar() {
  const b = window.timber
  const mac = b?.platform === 'darwin'
  const openSettings = useStore((s) => s.openSettings)
  const closeSettings = useStore((s) => s.closeSettings)
  const settingsOpen = useStore((s) => s.settingsOpen)
  const annPanelOpen = useStore((s) => s.annPanelOpen)
  const toggleAnnPanel = useStore((s) => s.toggleAnnPanel)
  const sidebarCollapsed = useStore((s) => s.sidebarCollapsed)
  const sidebarWidth = useStore((s) => s.sidebarWidth)
  const toggleSidebar = useStore((s) => s.toggleSidebar)
  const view = useStore(workspaceView)
  const setView = useStore((s) => s.setView)
  const resourceFocused = useStore((s) => s.resourceFocused && !!s.activeTabId && workspaceView(s) === 'resources' && !s.settingsOpen)
  const setResourceFocus = useStore((s) => s.setResourceFocus)
  const project = useStore((s) => s.projects.find((p) => p.id === s.activeProjectId))
  const folderProject = !!project && project.kind !== 'file'
  const hasGit = useStore((s) => s.gitRefs !== null)
  const refreshGitRefs = useStore((s) => s.refreshGitRefs)
  const [version, setVersion] = useState('')
  const [maximized, setMaximized] = useState(false)
  const [viewMenuOpen, setViewMenuOpen] = useState(false)
  const viewNav = useRef<HTMLElement>(null)
  const viewTrigger = useRef<HTMLButtonElement>(null)
  const currentView = VIEWS.find((item) => item.key === view) ?? VIEWS[0]
  const availableViews = folderProject && !hasGit ? VIEWS.filter((item) => item.key !== 'history') : VIEWS
  const sidebarVisible = view !== 'knowledge' && !sidebarCollapsed && !resourceFocused && !settingsOpen
  const sidebarLabel = resourceFocused ? '退出专注并显示左侧边栏' : sidebarCollapsed ? '展开左侧边栏' : '折叠左侧边栏'

  useEffect(() => {
    if (viewMenuOpen && folderProject) void refreshGitRefs()
  }, [viewMenuOpen, folderProject, refreshGitRefs])

  useEffect(() => {
    if (!viewMenuOpen) return
    viewNav.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]:not(:disabled)')?.focus()
    const closeOutside = (event: PointerEvent): void => {
      if (!viewNav.current?.contains(event.target as Node)) setViewMenuOpen(false)
    }
    const closeOnBlur = (): void => setViewMenuOpen(false)
    document.addEventListener('pointerdown', closeOutside, true)
    window.addEventListener('blur', closeOnBlur)
    return () => {
      document.removeEventListener('pointerdown', closeOutside, true)
      window.removeEventListener('blur', closeOnBlur)
    }
  }, [viewMenuOpen])

  // 标题区版本号（Electron 环境从主进程取；纯 Web 预览不显示）
  useEffect(() => {
    let mounted = true
    b?.appVersion()
      .then((v) => {
        if (mounted) setVersion(v)
      })
      .catch(() => {})
    return () => {
      mounted = false
    }
  }, [b])

  // 最大化状态：初始化查询一次，随后跟随主进程推送（图标在单矩形/重叠矩形间切换）
  useEffect(() => {
    if (!b || mac) return
    let mounted = true
    b.winIsMaximized()
      .then((m) => {
        if (mounted) setMaximized(m)
      })
      .catch(() => {})
    const off = b.onWindowMaximized(setMaximized)
    return () => {
      mounted = false
      off()
    }
  }, [b, mac])

  return (
    <header className={`titlebar${mac ? ' mac-titlebar' : ''}`} data-view-menu-open={viewMenuOpen || undefined}>
      <div className="tb-drag">
        <div className="tb-leading" data-sidebar-aligned={sidebarVisible || undefined}
          data-compact-brand={sidebarVisible && sidebarWidth < 210 || undefined}
          style={sidebarVisible ? { width: sidebarWidth } : undefined}>
          {view !== 'knowledge' && (
            <button className="tb-set tb-sidebar-toggle" type="button" title={sidebarLabel} aria-label={sidebarLabel} aria-pressed={sidebarVisible}
              onClick={() => {
                if (resourceFocused) setResourceFocus(false)
                if (!resourceFocused || sidebarCollapsed) toggleSidebar()
              }}>
              <IconPanelLeft size={17} />
            </button>
          )}
          <span className="tb-wordmark">
            <Logo size={19} animated={false} />
            <span className="tb-name">Timber</span>
          </span>
          {version && <span className="tb-version">{`v${version}`}</span>}
        </div>
        <nav
          ref={viewNav}
          className="tb-views"
          aria-label="工作区导航"
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setViewMenuOpen(false)
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && viewMenuOpen) {
              event.preventDefault()
              setViewMenuOpen(false)
              viewTrigger.current?.focus()
            } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || (viewMenuOpen && ['Home', 'End'].includes(event.key))) {
              event.preventDefault()
              if (!viewMenuOpen) {
                setViewMenuOpen(true)
                return
              }
              const items = Array.from(viewNav.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]:not(:disabled)') ?? [])
              const current = items.indexOf(document.activeElement as HTMLButtonElement)
              const step = event.key === 'ArrowUp' ? -1 : 1
              const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (current + step + items.length) % items.length
              items[next]?.focus()
            }
          }}
        >
          {!settingsOpen && view !== 'knowledge' && project && (
            <span className="tb-context" title={project.path}>
              {project.remoteId ? <IconRemote size={15} /> : <IconFolder size={15} />}
              <span className="tb-context-name">{project.name}</span>
              <span className="tb-context-divider" aria-hidden="true">/</span>
            </span>
          )}
          <div className="tb-view-picker">
          <button
            ref={viewTrigger}
            type="button"
            className="tb-view-trigger"
            aria-label={`工作区视图 · ${currentView.label}`}
            aria-haspopup="menu"
            aria-expanded={viewMenuOpen}
            aria-controls={viewMenuOpen ? 'tb-view-menu' : undefined}
            data-view={view}
            onClick={() => setViewMenuOpen((open) => !open)}
          >
            <WorkspaceIcon view={view} />
            <span>{currentView.label}</span>
            <IconChevronDown />
          </button>
          {viewMenuOpen && (
            <div className="tb-view-menu" id="tb-view-menu" role="menu" aria-label="切换工作区">
              {availableViews.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  role="menuitemradio"
                  aria-checked={item.key === view}
                  data-view={item.key}
                  tabIndex={-1}
                  disabled={(item.key === 'architecture' || item.key === 'history') && !folderProject}
                  onClick={() => {
                    setViewMenuOpen(false)
                    viewTrigger.current?.focus()
                    setView(item.key)
                    if (settingsOpen) closeSettings()
                  }}
                >
                  <span className="tb-view-option-icon"><WorkspaceIcon view={item.key} size={16} /></span>
                  <span className="tb-view-option-text"><strong>{item.label}</strong><small>{item.description}</small></span>
                  {item.key === view && <span className="tb-view-check" aria-hidden="true">✓</span>}
                </button>
              ))}
            </div>
          )}
          </div>
        </nav>
      </div>
      <div className="tb-btns">
        {view !== 'knowledge' && (
        <button
          className={`tb-set ${annPanelOpen && !resourceFocused ? 'on' : ''}`}
          onClick={() => {
            if (resourceFocused) setResourceFocus(false)
            if (!resourceFocused || !annPanelOpen) toggleAnnPanel()
          }}
          title={resourceFocused ? '退出专注并显示右侧边栏' : view === 'history' ? '历史记录侧栏' : view === 'architecture' ? 'AI 对话侧栏' : hasGit ? '右侧边栏（文件 / 搜索 / Git）' : '右侧边栏（文件 / 搜索）'}
          aria-pressed={annPanelOpen && !resourceFocused && !settingsOpen}
          disabled={settingsOpen}
        >
          <IconPanelRight />
        </button>
        )}
        <button
          className={`tb-set ${settingsOpen ? 'on' : ''}`}
          onClick={() => (settingsOpen ? closeSettings() : openSettings())}
          title={settingsOpen ? '返回主界面' : '设置'}
          aria-pressed={settingsOpen}
        >
          <IconSettings />
        </button>
        {b && !mac && (
          <>
            <button className="tb-window" onClick={() => b.winMinimize()} title="最小化"><IconMinimize /></button>
            <button className="tb-window" onClick={() => b.winToggleMaximize()} title={maximized ? '还原' : '最大化'}>
              {maximized ? <IconRestore /> : <IconMaximize />}
            </button>
            <button className="tb-window tb-close" onClick={() => b.winClose()} title="关闭"><IconClose /></button>
          </>
        )}
      </div>
    </header>
  )
}
