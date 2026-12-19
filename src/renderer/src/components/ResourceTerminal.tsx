import { useCallback, useEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import '@xterm/xterm/css/xterm.css'
import type { LocalTerminalOptions, TerminalCapabilities, TerminalCreateRequest } from '@shared/terminal'
import { origProjectId, useStore } from '../store'
import { isDarkTheme } from '../utils/settings'
import { useResolvedTheme } from '../utils/useResolvedTheme'
import { remoteBase } from '../utils/remote'
import {
  bottomState, closeTerminalTab, selectBottomTab, updateBottom, useResourceBottom,
  type ResourceTerminalTab
} from '../utils/resourceBottomStore'
import { useScriptRuns, type ScriptRun } from './ResourceScript'
import { IconChevronDown, IconChevronUp, IconClose, IconCopy, IconRefresh, IconSearch } from './icons'

const RESTORED_QUERY_PATTERN = /\x1b\[[\d;?]*[cnR]/g
const terminalEvent = 'timber:terminal-search'

function messageOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
}

function syncTerminalTab(sessionId: string, patch: Partial<Pick<ResourceTerminalTab, 'status' | 'cwd'>>): void {
  for (const [id, state] of Object.entries(useResourceBottom.getState().projects)) {
    const tab = state.tabs.find((item) => item.sessionId === sessionId)
    if (!tab) continue
    updateBottom(id, { tabs: state.tabs.map((item) => item === tab ? { ...item, ...patch } : item) })
    return
  }
}

function themeFor(dark: boolean) {
  return {
    background: dark ? '#11161d' : '#f8fafc', foreground: dark ? '#e6edf3' : '#24292f',
    cursor: dark ? '#e6edf3' : '#24292f', cursorAccent: dark ? '#11161d' : '#f8fafc',
    selectionBackground: dark ? '#34506d' : '#b6d7f5', selectionForeground: dark ? '#ffffff' : '#24292f',
    black: '#1d1f21', red: '#cc6666', green: '#b5bd68', yellow: '#f0c674', blue: '#81a2be',
    magenta: '#b294bb', cyan: '#8abeb7', white: '#c5c8c6', brightBlack: '#666666', brightRed: '#d54e53',
    brightGreen: '#b9ca4a', brightYellow: '#e7c547', brightBlue: '#7aa6da', brightMagenta: '#c397d8',
    brightCyan: '#70c0b1', brightWhite: '#eaeaea'
  }
}

function TerminalSessionView({ tab, active }: { tab: ResourceTerminalTab; active: boolean }) {
  const hostRef = useRef<HTMLDivElement>(null)
  const terminalRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const searchRef = useRef<SearchAddon | null>(null)
  const sessionRef = useRef(tab.sessionId)
  const readyRef = useRef(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [query, setQuery] = useState('')
  const searchInput = useRef<HTMLInputElement>(null)
  const dark = isDarkTheme(useResolvedTheme())
  sessionRef.current = tab.sessionId

  const fit = useCallback(() => {
    const terminal = terminalRef.current
    const id = sessionRef.current
    if (!terminal || !fitRef.current || !id || !hostRef.current?.clientWidth || !window.timber) return
    try {
      fitRef.current.fit()
      void window.timber.terminalResize(id, terminal.cols, terminal.rows).catch(() => undefined)
    } catch { /* A hidden or closing pane can be temporarily zero-sized. */ }
  }, [])

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const terminal = new Terminal({
      cursorBlink: true, convertEol: false, fontSize: 13, scrollback: 10_000,
      fontFamily: "'Cascadia Mono', Consolas, 'Noto Sans Mono', monospace",
      theme: themeFor(dark), allowTransparency: false
    })
    const fitAddon = new FitAddon()
    const searchAddon = new SearchAddon()
    terminal.loadAddon(fitAddon)
    terminal.loadAddon(searchAddon)
    terminal.open(host)
    terminalRef.current = terminal
    fitRef.current = fitAddon
    searchRef.current = searchAddon
    const input = terminal.onData((data) => {
      const id = sessionRef.current
      if (readyRef.current && id && window.timber) void window.timber.terminalWrite(id, data).catch(() => undefined)
    })
    terminal.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown') return true
      const primary = (window.timber?.platform ?? '') === 'darwin' ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
      if (primary && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f') {
        event.preventDefault()
        setSearchOpen(true)
        requestAnimationFrame(() => searchInput.current?.focus())
        return false
      }
      if (primary && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'v') {
        event.preventDefault()
        event.stopPropagation()
        void navigator.clipboard.readText().then((text) => { if (text) terminal.paste(text) }).catch(() => undefined)
        return false
      }
      return true
    })
    const observer = new ResizeObserver(fit)
    observer.observe(host)
    return () => {
      observer.disconnect()
      input.dispose()
      searchAddon.dispose()
      fitAddon.dispose()
      terminal.dispose()
      terminalRef.current = null
      fitRef.current = null
      searchRef.current = null
      readyRef.current = false
    }
  }, [fit])

  useEffect(() => {
    if (terminalRef.current) terminalRef.current.options.theme = themeFor(dark)
  }, [dark])

  useEffect(() => {
    const id = tab.sessionId
    if (!id || !window.timber) return
    return window.timber.onTerminalOutput((event) => {
      if (event.sessionId === id) terminalRef.current?.write(event.data)
    })
  }, [tab.sessionId])

  useEffect(() => {
    let disposed = false
    readyRef.current = false
    const terminal = terminalRef.current
    const id = tab.sessionId
    if (!terminal || !id || !window.timber) return
    terminal.reset()
    void window.timber.terminalAttach(id).then(async (session) => {
      if (disposed) return
      if (!session) {
        syncTerminalTab(id, { status: 'closed' })
        return
      }
      syncTerminalTab(id, { status: session.status, cwd: session.cwd })
      if (session.scrollback) {
        await new Promise<void>((resolve) => terminal.write(session.scrollback!.replace(RESTORED_QUERY_PATTERN, ''), resolve))
      }
      if (disposed) return
      readyRef.current = session.status !== 'closed' && session.status !== 'error'
      fit()
      if (active) terminal.focus()
    }).catch(() => undefined)
    return () => { disposed = true; readyRef.current = false }
  }, [tab.sessionId, fit])

  useEffect(() => {
    if (!active) return
    const frame = requestAnimationFrame(() => {
      fit()
      if (!searchOpen) terminalRef.current?.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [active, fit, searchOpen])

  useEffect(() => {
    const open = (event: Event): void => {
      if ((event as CustomEvent<string>).detail !== tab.sessionId) return
      setSearchOpen(true)
      requestAnimationFrame(() => { searchInput.current?.focus(); searchInput.current?.select() })
    }
    window.addEventListener(terminalEvent, open)
    return () => window.removeEventListener(terminalEvent, open)
  }, [tab.sessionId])

  const closeSearch = (): void => {
    setSearchOpen(false)
    setQuery('')
    searchRef.current?.clearDecorations()
    terminalRef.current?.focus()
  }
  const find = (next: boolean, value = query): void => {
    if (!value) { searchRef.current?.clearDecorations(); return }
    if (next) searchRef.current?.findNext(value, { incremental: true })
    else searchRef.current?.findPrevious(value)
  }

  return <div className="terminal-session" hidden={!active} data-session-id={tab.sessionId}>
    {searchOpen && <div className="terminal-search">
      <IconSearch size={13} />
      <input ref={searchInput} value={query} aria-label="搜索终端输出" placeholder="搜索终端输出" spellCheck={false}
        onChange={(event) => { setQuery(event.target.value); find(true, event.target.value) }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') { event.preventDefault(); closeSearch() }
          if (event.key === 'Enter') { event.preventDefault(); find(!event.shiftKey) }
        }} />
      <button type="button" aria-label="上一个匹配" title="上一个匹配" onClick={() => find(false)}><IconChevronUp /></button>
      <button type="button" aria-label="下一个匹配" title="下一个匹配" onClick={() => find(true)}><IconChevronDown /></button>
      <button type="button" aria-label="关闭搜索" title="关闭搜索" onClick={closeSearch}><IconClose /></button>
    </div>}
    <div ref={hostRef} className="xterm-host" onContextMenu={(event) => {
      event.preventDefault()
      const terminal = terminalRef.current
      if (!terminal) return
      const selected = terminal.getSelection()
      if (selected) void navigator.clipboard.writeText(selected).catch(() => undefined)
      else void navigator.clipboard.readText().then((text) => { if (text) terminal.paste(text) }).catch(() => undefined)
    }} />
  </div>
}

function ScriptLog({ run, collapsed }: { run: ScriptRun; collapsed: boolean }) {
  const log = useRef<HTMLPreElement>(null)
  const follow = useRef(true)
  useEffect(() => {
    if (!collapsed && log.current && follow.current) log.current.scrollTop = log.current.scrollHeight
  }, [run.output, collapsed])
  if (collapsed) return null
  return <pre ref={log} className="script-log" tabIndex={0} onScroll={(event) => {
    const element = event.currentTarget
    follow.current = element.scrollHeight - element.scrollTop - element.clientHeight < 24
  }}>{run.output || (run.status === 'running' ? '等待脚本输出…' : '无输出')}</pre>
}

export default function ResourceBottomPanel() {
  const projectId = useStore((state) => state.activeProjectId)
  const project = useStore((state) => state.projects.find((item) => item.id === state.activeProjectId))
  const remote = useStore((state) => state.remotes.find((item) => item.id === project?.remoteId))
  const run = useScriptRuns((runs) => projectId ? runs[projectId] : undefined)
  const bottom = useResourceBottom((state) => projectId ? state.projects[projectId] : undefined)
  const terminalExpanded = useResourceBottom((state) => state.terminalExpanded)
  const [capabilities, setCapabilities] = useState<TerminalCapabilities>({ localShells: [] })
  const [renaming, setRenaming] = useState('')
  const [renameValue, setRenameValue] = useState('')
  const state = bottom ?? bottomState(projectId ?? '')
  const scriptActive = !!run && state.activeId === 'script'
  const activeTab = scriptActive ? undefined : state.tabs.find((tab) => tab.id === state.activeId) ?? state.tabs[0]
  const expanded = scriptActive ? !state.scriptCollapsed : terminalExpanded
  const canLaunch = !!window.timber && !!project && project.kind !== 'file'

  useEffect(() => {
    if (!window.timber) return
    void window.timber.terminalCapabilities().then(setCapabilities).catch((error) => {
      useStore.getState().toast('err', `终端初始化失败：${messageOf(error)}`)
    })
    const unsubscribeStatus = window.timber.onTerminalStatus(({ session }) => {
      syncTerminalTab(session.id, { status: session.status, cwd: session.cwd })
    })
    const unsubscribeCwd = window.timber.onTerminalCwd((event) => {
      syncTerminalTab(event.sessionId, { cwd: event.cwd })
    })
    return () => { unsubscribeStatus(); unsubscribeCwd() }
  }, [])

  const createSession = useCallback(async (tab: ResourceTerminalTab): Promise<void> => {
    const bridge = window.timber
    if (!project || !bridge || project.kind === 'file') return
    const updateTab = (patch: Partial<ResourceTerminalTab>): void => {
      if (!bottomState(project.id).tabs.some((item) => item.id === tab.id)) return
      updateBottom(project.id, (current) => ({ tabs: current.tabs.map((item) => item.id === tab.id ? { ...item, ...patch } : item) }))
    }
    try {
      if (project.remoteId && !remote?.connected) throw new Error('请先连接此项目')
      const target = remote ? { kind: 'remote' as const, projectId: origProjectId(project.id), remote: { base: remoteBase(remote), token: remote.token } }
        : { kind: 'local' as const, cwd: project.path, ...tab.localOptions }
      const request: TerminalCreateRequest = { ...target, workspaceId: project.id, cols: 80, rows: 24 }
      const session = await bridge.terminalCreate(request)
      if (!bottomState(project.id).tabs.some((item) => item.id === tab.id)) {
        await bridge.terminalClose(session.id).catch(() => undefined)
        return
      }
      updateTab({ title: remote ? project.name : session.title, sessionId: session.id, status: session.status, cwd: session.cwd })
    } catch (error) {
      updateTab({ status: 'error', error: messageOf(error) })
    }
  }, [project, remote])

  const launch = useCallback((localOptions?: LocalTerminalOptions): void => {
    if (!canLaunch || !project) return
    const tab: ResourceTerminalTab = { id: crypto.randomUUID(), title: project.remoteId ? project.name : '终端', status: 'connecting', localOptions }
    updateBottom(project.id, (current) => ({ tabs: [...current.tabs, tab] }))
    selectBottomTab(project.id, tab.id)
    void createSession(tab)
  }, [canLaunch, project, createSession])

  useEffect(() => {
    if (projectId && expanded && !scriptActive && bottomState(projectId).activeId === '') launch()
  }, [projectId, expanded, scriptActive, launch])

  const restart = async (tab: ResourceTerminalTab): Promise<void> => {
    if (!projectId || !window.timber) return
    if (tab.status === 'connecting' && !tab.sessionId) return
    updateBottom(projectId, (current) => ({ tabs: current.tabs.map((item) => item.id === tab.id ? { ...item, sessionId: undefined, status: 'connecting', cwd: undefined, error: undefined } : item) }))
    if (tab.sessionId) await window.timber.terminalClose(tab.sessionId).catch(() => undefined)
    if (bottomState(projectId).tabs.some((item) => item.id === tab.id)) await createSession(tab)
  }

  const showTerminal = (): void => {
    if (!projectId) return
    const tab = activeTab ?? state.tabs[0]
    if (!tab && canLaunch) launch()
    else selectBottomTab(projectId, tab?.id ?? 'launcher')
  }
  const toggleExpanded = (): void => {
    if (!projectId) return
    if (scriptActive) updateBottom(projectId, { scriptCollapsed: !state.scriptCollapsed })
    else if (terminalExpanded) useResourceBottom.setState({ terminalExpanded: false })
    else showTerminal()
  }
  const dismissScript = (): void => {
    if (!projectId) return
    useScriptRuns.setState({ [projectId]: undefined })
    updateBottom(projectId, { activeId: state.tabs[0]?.id ?? 'launcher' })
  }
  const startResize = (event: React.PointerEvent): void => {
    if (!projectId) return
    event.preventDefault()
    const startY = event.clientY
    const startHeight = state.height
    const move = (next: PointerEvent): void => updateBottom(projectId!, { height: Math.min(window.innerHeight * 0.65, Math.max(160, startHeight + startY - next.clientY)) })
    const up = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      document.body.classList.remove('row-resizing')
    }
    document.body.classList.add('row-resizing')
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  if (!projectId) return null
  const statusLabel = activeTab?.status === 'connecting' ? '正在启动…' : activeTab?.status === 'closed' ? '会话已退出' : activeTab?.status === 'error' ? '会话异常' : activeTab ? '就绪' : ''
  return <section
    className={`resource-bottom ${scriptActive ? 'script-output' : ''} ${expanded ? 'expanded' : 'collapsed'}`}
    aria-label={scriptActive ? '脚本输出' : '终端工作台'} data-status={scriptActive ? run.status : activeTab?.status}
    style={{ '--terminal-height': `${state.height}px` } as React.CSSProperties}
  >
    {expanded && <div className="terminal-resizer" onPointerDown={startResize} title="拖拽调整终端高度" />}
    <div className="script-output-bar terminal-header">
      <button type="button" className="rt-btn terminal-collapse" aria-expanded={expanded}
        aria-label={scriptActive ? expanded ? '收起输出' : '展开输出' : expanded ? '收起终端' : '展开终端'}
        title={expanded ? '收起底部工作栏' : '展开底部工作栏'} onClick={toggleExpanded}>
        {expanded ? <IconChevronDown /> : <IconChevronUp />}
      </button>
      <button type="button" className="terminal-brand" onClick={showTerminal}>终端</button>
      <div className="terminal-tabs" role="tablist" aria-label="底部工作台标签">
        {run && <button type="button" role="tab" aria-selected={scriptActive} className={`terminal-tab script-tab ${scriptActive ? 'active' : ''}`}
          onClick={() => selectBottomTab(projectId, 'script')}>
          <span className={`terminal-status-dot ${run.status}`} />脚本<span className="terminal-tab-detail">{run.path.split('/').pop()}</span>
        </button>}
        {state.tabs.map((tab) => <div key={tab.id} role="tab" aria-selected={activeTab?.id === tab.id} tabIndex={activeTab?.id === tab.id ? 0 : -1}
          className={`terminal-tab ${activeTab?.id === tab.id ? 'active' : ''}`}
          onClick={() => selectBottomTab(projectId, tab.id)}
          onDoubleClick={() => { setRenaming(tab.id); setRenameValue(tab.customTitle ?? tab.title) }}
          onAuxClick={(event) => { if (event.button === 1) closeTerminalTab(projectId, tab.id) }}
          onKeyDown={(event) => { if (event.key === 'Enter') selectBottomTab(projectId, tab.id) }}>
          <span className={`terminal-status-dot ${tab.status}`} />
          {renaming === tab.id ? <input className="terminal-rename" aria-label="重命名终端标签" value={renameValue} autoFocus
            onClick={(event) => event.stopPropagation()} onChange={(event) => setRenameValue(event.target.value)}
            onBlur={() => { updateBottom(projectId, { tabs: bottomState(projectId).tabs.map((item) => item.id === tab.id ? { ...item, customTitle: renameValue.trim() || item.title } : item) }); setRenaming('') }}
            onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur(); if (event.key === 'Escape') { setRenaming(''); event.currentTarget.blur() } }} />
            : <span className="terminal-tab-label" title={tab.customTitle ?? tab.title}>{tab.customTitle ?? tab.title}</span>}
          <button type="button" className="terminal-tab-close" aria-label={`关闭 ${tab.customTitle ?? tab.title}`} title="关闭终端"
            onClick={(event) => { event.stopPropagation(); closeTerminalTab(projectId, tab.id) }}><IconClose size={12} /></button>
        </div>)}
      </div>
      {canLaunch && (project?.remoteId ? <button type="button" className="terminal-new" aria-label="新建终端" title="新建终端" onClick={() => launch()}>＋</button>
        : <select className="terminal-new" value="" aria-label="新建终端" title="新建终端"
        onChange={(event) => {
          const [, shell, extra] = event.target.value.split(':')
          const localShell = capabilities.localShells.find((candidate) => candidate.kind === shell)?.kind
          if (localShell) launch({ localShell, loadPowerShellProfile: extra === 'profile' })
        }}>
        <option value="" disabled>＋</option>
        {capabilities.localShells.map((shell) => <option key={shell.kind} value={`local:${shell.kind}`}>{shell.label}</option>)}
        {capabilities.localShells.some((shell) => shell.kind === 'powershell') && <option value="local:powershell:profile">PowerShell（加载配置）</option>}
      </select>)}
      {scriptActive ? <>
        <span className="script-path" title={run.path}>{run.path}</span>
        <span className="script-state" role="status">{run.message}</span>
        {run.output && <button type="button" className="rt-btn" title="复制输出" aria-label="复制输出"
          onClick={() => void navigator.clipboard.writeText(run.output)}><IconCopy /></button>}
        {run.status === 'running'
          ? <button type="button" className="script-stop" onClick={() => run.controller.abort()}>停止</button>
          : <button type="button" className="rt-btn" aria-label="关闭输出" title="关闭输出" onClick={dismissScript}><IconClose /></button>}
      </> : <>
        <span className="terminal-context" title={activeTab?.cwd ?? project?.path}>{activeTab?.cwd ?? project?.path ?? ''}</span>
        {statusLabel && <span className={`script-state ${activeTab?.status}`} role="status">{statusLabel}</span>}
        {activeTab?.sessionId && <>
          <button type="button" className="rt-btn" aria-label="搜索终端" title="搜索终端（Ctrl+F）"
            onClick={() => window.dispatchEvent(new CustomEvent(terminalEvent, { detail: activeTab.sessionId }))}><IconSearch /></button>
          <button type="button" className="rt-btn" aria-label="重启终端" title="重启终端" onClick={() => void restart(activeTab)}><IconRefresh /></button>
        </>}
      </>}
    </div>
    {expanded && <div className="terminal-body">
      {scriptActive ? <ScriptLog run={run} collapsed={false} /> : activeTab?.sessionId ? null : activeTab ? <div className="terminal-launch-message">
        <strong>{activeTab.error ? '终端启动失败' : '正在启动终端…'}</strong>
        {activeTab.error && <span>{activeTab.error}</span>}
        {activeTab.error && <button type="button" className="btn-ghost sm" onClick={() => void restart(activeTab)}>重新启动</button>}
      </div> : <div className="terminal-launcher">
        {canLaunch ? <button type="button" className="btn-ghost sm" onClick={() => launch()}>新建终端</button>
          : <span>{project?.kind === 'file' ? '单文件项目不提供项目终端。' : '请在桌面应用中使用项目终端。'}</span>}
      </div>}
      {state.tabs.map((tab) => tab.sessionId ? <TerminalSessionView key={tab.sessionId} tab={tab} active={activeTab?.id === tab.id} /> : null)}
    </div>}
  </section>
}
