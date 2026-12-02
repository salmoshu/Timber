import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { UAViewerDomainSource, UAViewerOpenOptions, UAViewerSession, UAViewerView } from '@shared/types'
import { apiFor, PROJECT_FILES_CHANGED, useStore } from '../store'
import { remoteBase } from '../utils/remote'
import { architectureAppearance } from '../utils/architectureAppearance'
import { hasDialog } from '../utils/dialogs'
import { readGraphNode, type GraphNode, type KnowledgeLookup } from '../utils/exploreKnowledge'
import type { ThemeId } from '../utils/settings'
import { dismissUAWelcome, uaViewerURL } from '../utils/uaViewerPreferences'
import { IconFocusLayout, IconRefresh, IconSearch } from './icons'
import GraphPresentationBar from './GraphPresentationBar'
import './UAViewerPane.css'

type ViewerState =
  | { kind: 'loading' }
  | { kind: 'generating' }
  | { kind: 'ready'; session: UAViewerSession }
  | { kind: 'error'; message: string; duringGeneration: boolean }

export function uaViewerUnavailableReason(projectId: string): string | null {
  if (!window.timber?.openUAViewer || !window.timber.closeUAViewer) return 'UA 图谱需要 Timber 桌面应用。'
  if (projectId.includes(':') && !useStore.getState().remotes.some((remote) => remote.connected && projectId.startsWith(remote.id + ':'))) {
    return '请先连接此远程项目。'
  }
  return null
}

const formatError = (error: unknown): string => (error instanceof Error ? error.message : String(error))
  .replace(/^Error invoking remote method '[^']+':\s*/, '').replace(/^Error:\s*/, '').trim()
const missingGraph = (message: string): boolean => /没有\s*Understand-Anything\s*图谱|未找到\s*Understand-Anything\s*图谱/i.test(message)
const domainLabels: Record<UAViewerDomainSource, string> = {
  'understand-anything': '项目中的业务图',
  timber: 'Timber 生成的业务图'
}
const generatedDomainView: UAViewerOpenOptions = { view: 'domain', domainSource: 'timber' }
type Pending = 'view' | 'structure'

function closeSession(session: UAViewerSession) {
  void window.timber?.closeUAViewer(session.sessionId).catch(() => undefined)
}

export default function UAViewerPane({
  projectId, theme, refreshSeq = 0, domainRevision = 0, active, toolbarHost, statusHost, onPresentationChange, onDomainChat, onKnowledgeLookup
}: {
  projectId: string; theme: ThemeId; refreshSeq?: number
  toolbarHost: HTMLDivElement | null; statusHost: HTMLDivElement | null
  active: boolean; onPresentationChange(presenting: boolean): void
  domainRevision?: number; onDomainChat?(): void
  onKnowledgeLookup(lookup: KnowledgeLookup): void
}) {
  const unavailable = uaViewerUnavailableReason(projectId)
  const remote = useStore((state) => state.remotes.find((entry) => entry.connected && projectId.startsWith(entry.id + ':')))
  const frame = useRef<HTMLIFrameElement>(null)
  const presentationButton = useRef<HTMLButtonElement>(null)
  const focusPresentationButton = useRef(false)
  const [presentationRequested, setPresentationRequested] = useState(false)
  const presenting = active && presentationRequested
  const [state, setState] = useState<ViewerState>({ kind: 'loading' })
  const [pending, setPending] = useState<Pending>()
  const [error, setError] = useState<string>()
  const [selection, setSelection] = useState<{ sessionId: string; node: GraphNode | null }>()
  const [freshness, setFreshness] = useState<{ sessionId: string; outdated: boolean }>()
  const operation = useRef<AbortController | null>(null)
  const session = useRef<UAViewerSession | null>(null)
  const selected = useRef<UAViewerOpenOptions>(domainRevision ? generatedDomainView : {})
  const seenDomainRevision = useRef(domainRevision)
  const seenRefresh = useRef(refreshSeq)

  useLayoutEffect(() => {
    if (!presenting) return
    onPresentationChange(true)
    return () => onPresentationChange(false)
  }, [presenting, onPresentationChange])
  useLayoutEffect(() => {
    if (!focusPresentationButton.current || !presentationButton.current) return
    focusPresentationButton.current = false
    presentationButton.current.focus({ preventScroll: true })
  }, [presenting])
  useEffect(() => { if (!active) setPresentationRequested(false) }, [active])

  const exitPresentation = useCallback(() => {
    if (hasDialog()) return
    focusPresentationButton.current = true
    setPresentationRequested(false)
  }, [])
  useEffect(() => {
    if (!presenting) return
    const keyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || hasDialog()) return
      event.preventDefault()
      exitPresentation()
    }
    window.addEventListener('keydown', keyDown)
    return () => window.removeEventListener('keydown', keyDown)
  }, [exitPresentation, presenting])

  const syncFrame = useCallback(() => {
    // The session origin is a custom Electron scheme. Address only this
    // frame's Window and send palette values, never credentials or source.
    const child = frame.current?.contentWindow
    if (!child) return
    child.postMessage({ type: 'timber:ua:appearance', appearance: architectureAppearance(theme) }, '*')
    child.postMessage({ type: 'timber:ua:presentation', sessionId: session.current?.sessionId, active: presenting }, '*')
  }, [theme, presenting])
  useEffect(syncFrame, [syncFrame])
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      const current = session.current
      if (!current || event.source !== frame.current?.contentWindow || event.data?.sessionId !== current.sessionId) return
      if (event.data.type === 'timber:ua:node') setSelection({ sessionId: current.sessionId, node: readGraphNode(event.data.node) })
      else if (event.data.type === 'timber:ua:welcome-dismissed') dismissUAWelcome()
      else if (event.data.type === 'timber:ua:presentation-escape' && presenting) exitPresentation()
    }
    window.addEventListener('message', receive)
    return () => window.removeEventListener('message', receive)
  }, [exitPresentation, presenting])

  const run = useCallback(async (stage: Pending | undefined, work: (signal: AbortSignal) => Promise<void>,
    fail: (error: unknown) => void) => {
    if (operation.current) return
    const controller = new AbortController()
    operation.current = controller
    setPending(stage)
    setError(undefined)
    try {
      await work(controller.signal)
    } catch (error) {
      if (!controller.signal.aborted) fail(error)
    } finally {
      if (operation.current === controller) {
        operation.current = null
        setPending(undefined)
      }
    }
  }, [])

  const openGraph = useCallback(async (signal: AbortSignal, options: UAViewerOpenOptions, requireGenerated = false) => {
    const bridge = window.timber
    if (!bridge) throw new Error('图谱查看器尚未就绪')
    signal.throwIfAborted()
    const current = await bridge.openUAViewer(projectId, 'HEAD', 'workspace', options,
      remote ? { id: remote.id, base: remoteBase(remote), token: remote.token } : undefined)
    if (signal.aborted || (requireGenerated && current.domainOrigin !== 'timber')) {
      closeSession(current)
      signal.throwIfAborted()
      throw new Error('无法打开新生成的业务图，请刷新后重试。')
    }
    const previous = session.current
    session.current = current
    selected.current = { ...options, view: current.view ?? options.view }
    // Choose the URL once at open time. Dismissing the tour must not reload
    // the current iframe or lose the user's position in the graph.
    setState({ kind: 'ready', session: { ...current, url: uaViewerURL(current.url) } })
    if (previous && previous.sessionId !== current.sessionId) closeSession(previous)
  }, [projectId, remote])

  const load = useCallback((refreshStructure = false) => {
    if (unavailable) return
    const preserve = !!session.current
    let duringGeneration = false
    return run(preserve ? refreshStructure ? 'structure' : 'view' : undefined, async (signal) => {
      if (!preserve) setState({ kind: 'loading' })
      const generate = async (refresh: boolean) => {
        duringGeneration = true
        if (!preserve) setState({ kind: 'generating' })
        await apiFor(projectId)('POST', `/api/projects/${encodeURIComponent(projectId)}/ua/workspace/generate${refresh ? '?refresh=1' : ''}`, undefined, { signal })
        signal.throwIfAborted()
        duringGeneration = false
      }
      if (refreshStructure) {
        await generate(true)
      } else {
        try {
          await openGraph(signal, selected.current)
          return
        } catch (error) {
          if (signal.aborted || !missingGraph(formatError(error))) throw error
          // Retry just once. A generation or follow-up read failure is shown
          // with an explicit retry instead of starting another analysis loop.
          await generate(false)
        }
      }
      await openGraph(signal, refreshStructure && session.current?.origin === 'understand-anything'
        ? { ...selected.current, structureSource: 'timber' } : selected.current)
    }, (error) => {
      const fallback = duringGeneration ? '无法生成工作区图谱。' : '无法读取工作区图谱。'
      const message = formatError(error) || fallback
      if (preserve) setError(message)
      else setState({ kind: 'error', message, duringGeneration })
    })
  }, [openGraph, projectId, run, unavailable])

  useEffect(() => {
    void load()
    return () => {
      operation.current?.abort()
      operation.current = null
      if (session.current) closeSession(session.current)
      session.current = null
    }
  }, [load])

  useEffect(() => {
    if (operation.current) return
    if (seenDomainRevision.current !== domainRevision) {
      seenDomainRevision.current = domainRevision
      seenRefresh.current = refreshSeq
      void run('view', (signal) => openGraph(signal, { ...selected.current, ...generatedDomainView }, true), (failure) => {
        const message = formatError(failure) || '无法打开新生成的业务图。'
        if (session.current) setError(message)
        else setState({ kind: 'error', message, duringGeneration: false })
      })
      return
    }
    if (seenRefresh.current === refreshSeq) return
    seenRefresh.current = refreshSeq
    void load()
  }, [domainRevision, load, openGraph, pending, refreshSeq, run, state.kind])

  const ready = state.kind === 'ready' ? state.session : undefined
  const view = ready?.view ?? 'structural'
  const domainSources = ready?.domainSources ?? (ready?.domainOrigin ? [ready.domainOrigin] : [])
  const hasGeneratedDomain = domainSources.includes('timber')
  const workspaceAnalysis = ready?.workspaceAnalysis
  const readyId = ready?.sessionId

  useEffect(() => {
    if (!active || !readyId || !workspaceAnalysis) return
    const controller = new AbortController()
    const query = new URLSearchParams(workspaceAnalysis.fingerprint
      ? { fingerprint: workspaceAnalysis.fingerprint }
      : { analyzedAt: workspaceAnalysis.analyzedAt ?? '' })
    const path = `/api/projects/${encodeURIComponent(projectId)}/ua/workspace/freshness?${query}`
    let inFlight = false
    let checkAgain = false
    let saveTimer = 0
    const check = () => {
      if (controller.signal.aborted) return
      if (inFlight) { checkAgain = true; return }
      inFlight = true
      void apiFor<{ outdated: boolean }>(projectId)('GET', path, undefined, { signal: controller.signal }).then(({ outdated }) => {
        if (!controller.signal.aborted) setFreshness({ sessionId: readyId, outdated })
      }).catch(() => undefined).finally(() => {
        inFlight = false
        if (checkAgain) { checkAgain = false; check() }
      })
    }
    const onSaved = (event: Event) => {
      const detail = (event as CustomEvent<{ projectId: string; paths: string[] }>).detail
      if (detail?.projectId !== projectId || !detail.paths.some((file) => !/\.(md|markdown|mdown|mkd|docx|pdf|xls|xlsx|png|jpe?g|svg|gif|webp)$/i.test(file))) return
      window.clearTimeout(saveTimer)
      saveTimer = window.setTimeout(check, 350)
    }
    check()
    window.addEventListener('focus', check)
    window.addEventListener(PROJECT_FILES_CHANGED, onSaved)
    return () => {
      window.removeEventListener('focus', check)
      window.removeEventListener(PROJECT_FILES_CHANGED, onSaved)
      window.clearTimeout(saveTimer)
      controller.abort()
    }
  }, [active, projectId, readyId, workspaceAnalysis])

  function chooseView(next: UAViewerView, source = selected.current.domainSource) {
    void run('view', (signal) => openGraph(signal, { ...selected.current, view: next, domainSource: source }),
      (failure) => setError(formatError(failure) || '无法切换图谱视图。'))
  }

  const configureButton = (
    <button type="button" data-ua-domain-action="configure" className={`ua-viewer-action${ready?.domainOrigin ? '' : ' ua-viewer-primary'}`}
      title="在右侧 AI 旁聊中生成或更新业务图" disabled={!onDomainChat} onClick={onDomainChat}>
      {hasGeneratedDomain ? '更新业务图' : '生成业务图'}
    </button>
  )
  const feedback = (pending === 'view' || error) && (
    <div className="ua-domain-feedback">
      {pending === 'view' && <span role="status">正在打开图谱…</span>}
      {error && <span role="alert" className="ua-domain-error">{error}</span>}
    </div>
  )

  if (unavailable) {
    return <div className="ua-viewer-state"><strong>无法查看 UA 图谱</strong><span>{unavailable}</span></div>
  }

  if (state.kind === 'loading') {
    return <div className="ua-viewer-state" role="status">正在读取工作区 UA 图谱…</div>
  }

  if (state.kind === 'generating') {
    return (
      <div className="ua-viewer-state" role="status">
        <strong>正在分析当前项目并生成图谱…</strong>
        <span>{remote ? '在远端运行' : '在本机运行'}，完成后会自动打开。图谱写入项目的 .timber，不修改源码。</span>
      </div>
    )
  }

  if (state.kind === 'error') {
    return (
      <div className="ua-viewer-state" role="alert">
        <strong>{state.duringGeneration ? '无法生成工作区图谱' : '无法打开 UA 图谱'}</strong>
        <span>{state.message}</span>
        <div className="ua-viewer-actions">
          <button type="button" className="ua-viewer-action" disabled={!!pending} onClick={() => void load()}>重试</button>
          {configureButton}
        </div>
        {feedback}
      </div>
    )
  }

  const { url, graphPath, changeSummary } = state.session
  const outdated = freshness?.sessionId === state.session.sessionId && freshness.outdated
  const reanalyzing = pending === 'structure'
  const showChange = outdated && !reanalyzing
  const selectedNode = selection?.sessionId === state.session.sessionId ? selection.node : null
  const presentationControl = (
    <button type="button" ref={presentationButton} className="ua-viewer-action ua-viewer-presentation"
      aria-label="全屏查看 UA 图谱" title="全屏查看 UA 图谱" onClick={() => setPresentationRequested(true)}>
      <IconFocusLayout size={15} />
      <span>全屏</span>
    </button>
  )
  const toolbar = (
      <div className="ua-viewer-actions ua-domain-bar">
        <div className="ua-viewer-views av-mode seg" role="group" aria-label="UA 图谱视图">
          <button type="button" className={view === 'structural' ? 'active' : undefined} data-ua-view="structural" aria-pressed={view === 'structural'}
            disabled={!!pending || ready?.structureAvailable === false} onClick={() => chooseView('structural')}>结构图</button>
          <button type="button" className={view === 'domain' ? 'active' : undefined} data-ua-view="domain" aria-pressed={view === 'domain'}
            disabled={!!pending || !ready?.domainOrigin}
            title={ready?.domainOrigin ? undefined : '当前版本没有业务图'}
            onClick={() => chooseView('domain')}>业务图</button>
        </div>
        {domainSources.length > 1 && (
          <label className="ua-domain-source">
            来源
            <select aria-label="业务图来源" value={ready?.domainOrigin ?? ''} disabled={!!pending}
              onChange={(event) => chooseView('domain', event.target.value as UAViewerDomainSource)}>
              {domainSources.map((source) => <option key={source} value={source}>{domainLabels[source]}</option>)}
            </select>
          </label>
        )}
        {selectedNode && <button type="button" className="ua-viewer-action graph-knowledge-action" disabled={!!pending}
          title={`用「${selectedNode.label}」作为知识库检索线索`}
          onClick={() => onKnowledgeLookup({ projectId, node: selectedNode, sourceLabel: '当前工作区 UA 图谱' })}>
          <IconSearch size={14} />查知识库
        </button>}
        {configureButton}
        {presentationControl}
      </div>
  )
  return (
    <section className="ua-viewer-pane" aria-label="Understand-Anything 图谱" data-presenting={presenting || undefined}>
      {!presenting && toolbarHost && createPortal(toolbar, toolbarHost)}
      {!presenting && statusHost && createPortal(
        <div className="ua-graph-status" data-state={showChange ? 'stale' : reanalyzing ? 'running' : 'idle'}
          title={[graphPath, changeSummary?.files ? `${changeSummary.files} 个文件有变更，${changeSummary.matchedNodes} 个图谱节点受影响` : ''].filter(Boolean).join(' · ') || undefined}>
          {showChange && <strong className="ua-stale-label" role="status">代码已更改</strong>}
          <button type="button" className="ua-viewer-action ua-viewer-reanalyze" disabled={!!pending} onClick={() => void load(true)}>
            <IconRefresh size={13} />
            <span aria-live="polite">{reanalyzing ? '正在分析结构图…' : '重新分析结构图'}</span>
          </button>
        </div>, statusHost
      )}
      {presenting && <GraphPresentationBar title={view === 'domain' ? 'UA 业务图' : 'UA 结构图'} onExit={exitPresentation} />}
      {feedback}
      <iframe className="ua-viewer-frame" ref={frame} src={url} onLoad={syncFrame} aria-label="Understand-Anything 图谱查看器"
        sandbox="allow-scripts allow-same-origin" referrerPolicy="no-referrer" />
    </section>
  )
}
