// 架构视图：快照 / 对比（delta）/ 架构分析 / UA 图谱。
// 快照与对比把 archify 自包含 HTML 经 iframe 呈现（需 Electron 主进程渲染）；
// 架构分析为 React 原生渲染，仅走 sidecar HTTP（dev:web 亦可用）。
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { ArchSpec, SavedArchitecture, UAViewerMode } from '@shared/types'
import { useStore, type ArchCanvas } from '../store'
import ArchInsightsView from './ArchInsights'
import ArchAiPanel, { type ArchAiContext } from './ArchAiPanel'
import ArchitectureFrame from './ArchitectureFrame'
import UAViewerPane, { uaViewerUnavailableReason } from './UAViewerPane'
import { availableDiagramName, selectArchitecture, updateArchitectureLibrary, useArchitectureLibrary } from '../utils/architecture'
import type { ThemeId } from '../utils/settings'
import { architectureAppearance } from '../utils/architectureAppearance'
import { withArchitectureTheme } from '../utils/architectureThemeHtml'
import { useResolvedTheme } from '../utils/useResolvedTheme'
import { fixedCommit, type GraphNode, type KnowledgeLookup } from '../utils/exploreKnowledge'
import { IconSearch } from './icons'

type Mode = 'snapshot' | 'delta' | 'insights' | 'ua'

const ARCH_LOAD_STAGES = [
  { label: '正在读取源码…', percent: 25 },
  { label: '正在生成架构数据…', percent: 65 },
  { label: '正在渲染架构图…', percent: 90 }
]

/** 架构图皮肤（archify HTML 的 data-theme）；矩阵和架构分析为 React 渲染，随应用主题，不受此影响 */
/** arch/spec/insights 错误码 → 空态文案（矩阵和架构分析组件共用） */
const ARCH_ERROR_TEXTS: Record<string, string> = {
  'no-commits': '该仓库暂无提交，无法生成架构快照',
  'unknown-ref': '未找到该 ref 对应的提交',
  'no-source': '未找到可分析的源码文件（支持 ts/js/go/py/rs/java 等）',
  'not-a-repo': '只有 Git 项目可以查看历史版本'
}

export function archErrorText(code: string, ref?: string): string {
  if (code === 'not-a-repo' && ref === 'HEAD') return '当前服务不支持分析普通目录，请更新项目所在的 Timber 服务后重试。'
  return ARCH_ERROR_TEXTS[code] ?? `架构分析失败：${code}`
}

/** 将 Timber 主题套用到图谱及对比页中的前后快照。 */
export function applyArchTheme(html: string, theme: ThemeId): string {
  const palette = architectureAppearance(theme)
  const line = `color-mix(in srgb, ${palette.text} 13%, ${palette.panel})`
  const values: Record<string, string> = {
    bg: palette.background, grid: palette.sidebar, text: palette.text,
    'canvas-dot': `color-mix(in srgb, ${palette.text} 14%, ${palette.panel})`,
    'text-muted': `color-mix(in srgb, ${palette.text} 75%, transparent)`,
    'text-dim': `color-mix(in srgb, ${palette.text} 58%, transparent)`,
    'text-faint': `color-mix(in srgb, ${palette.text} 58%, transparent)`,
    panel: palette.panel, 'panel-border': line,
    'lane-fill': palette.sidebar, 'lane-stroke': palette.accent,
    arrow: palette.accent, 'arrow-emphasis': palette.accent, mask: palette.background,
    'toolbar-bg': palette.panel, 'toolbar-border': line,
    'toolbar-text': palette.text, 'toolbar-hover': palette.sidebar, 'toolbar-menu-bg': palette.panel
  }
  return withArchitectureTheme(html, palette.scheme, values)
}

/** 向 archify 自包含 HTML 注入滚动条样式（0.5.2）：10px 细滚动条、圆角半透明 thumb、hover 加深一档。
 *  iframe 内不感知应用主题变量，按 archify 的 data-theme 属性写死深浅两套中性灰值 */
export function injectArchChrome(html: string): string {
  const style = [
    '<style id="timber-arch-chrome">',
    '::-webkit-scrollbar { width: 10px; height: 10px; }',
    '::-webkit-scrollbar-track { background: transparent; }',
    '::-webkit-scrollbar-thumb { border-radius: 5px; background: rgba(0, 0, 0, 0.24); }',
    '::-webkit-scrollbar-thumb:hover { background: rgba(0, 0, 0, 0.38); }',
    "html[data-theme='dark'] ::-webkit-scrollbar-thumb { background: rgba(255, 255, 255, 0.22); }",
    "html[data-theme='dark'] ::-webkit-scrollbar-thumb:hover { background: rgba(255, 255, 255, 0.36); }",
    "html[data-theme='light'] { scrollbar-width: thin; scrollbar-color: rgba(0, 0, 0, 0.24) transparent; }",
    "html[data-theme='dark'] { scrollbar-width: thin; scrollbar-color: rgba(255, 255, 255, 0.22) transparent; }",
    '</style>'
  ].join('\n')
  const i = html.indexOf('</head>')
  // archify 输出为标准 HTML（必含 </head>）；异常结构兜底追加到末尾
  return i < 0 ? html + style : `${html.slice(0, i)}${style}\n${html.slice(i)}`
}

export default function ArchitectureView({
  projectId, active, retainUA, aiPanelHost, projectKey, creating, onNew, onPresentationChange, onOpenArchitectureChat, onKnowledgeLookup
}: {
  projectId: string
  active: boolean
  retainUA?: boolean
  aiPanelHost: HTMLDivElement | null
  projectKey: string
  creating: boolean
  onNew(): void
  onPresentationChange(projectId: string, active: boolean): void
  onOpenArchitectureChat(): void
  onKnowledgeLookup(lookup: KnowledgeLookup): void
}) {
  const ensureArchSpec = useStore((s) => s.ensureArchSpec)
  const liveRefs = useStore((s) => s.activeProjectId === projectId ? s.gitRefs : undefined)
  const projectRefs = useRef(liveRefs)
  if (active) projectRefs.current = liveRefs
  const refs = projectRefs.current
  const archDeltaRequest = useStore((s) => active && s.activeProjectId === projectId ? s.archDeltaRequest : null)
  const selectedCommit = useStore((s) => active && s.activeProjectId === projectId ? s.selectedSha : null)

  const [selectedMode, setMode] = useState<Mode>('snapshot')
  const [selectedRef, setSnapRef] = useState('HEAD')
  const [uaRef, setUARef] = useState('HEAD')
  const [uaSource, setUASource] = useState<UAViewerMode>('workspace')
  const [uaToolbarHost, setUAToolbarHost] = useState<HTMLDivElement | null>(null)
  const [uaStatusHost, setUAStatusHost] = useState<HTMLDivElement | null>(null)
  const canCompare = Boolean(refs?.head)
  const mode = selectedMode === 'delta' && !canCompare ? 'snapshot' : selectedMode
  const snapRef = canCompare ? selectedRef : 'HEAD'
  const uaMode = mode === 'ua'
  const uaRequestRef = uaSource === 'git' ? uaRef : 'HEAD'
  const uaUnavailable = uaMode && uaViewerUnavailableReason(projectId)
  const changePresentation = useCallback((presenting: boolean) => onPresentationChange(projectId, presenting), [onPresentationChange, projectId])
  // 对比模式默认「选中提交 → HEAD」
  const [baseRef, setBaseRef] = useState(() => useStore.getState().selectedSha ?? 'HEAD~1')
  const [headRef, setHeadRef] = useState('HEAD')
  const [canvas, setCanvas] = useState<(ArchCanvas & { key: string }) | null>(null)
  const [selectedNode, setSelectedNode] = useState<GraphNode | null>(null)
  const canvasKey = mode === 'snapshot' ? `${projectId}:${snapRef}` : `${projectId}:${baseRef}..${headRef}`
  const html = canvas?.key === canvasKey ? canvas.html : null
  const [loading, setLoading] = useState(false)
  const [loadStage, setLoadStage] = useState(0)
  const [error, setError] = useState<string | null>(null)
  // 矩阵和架构分析的刷新代际：点击 ⟳ 自增，子组件据此重拉
  const [refreshSeq, setRefreshSeq] = useState(0)
  const [uaAiRequest, setUAAiRequest] = useState(0)
  const [uaDomainRevision, setUADomainRevision] = useState(0)
  const openUADomainChat = () => {
    onOpenArchitectureChat()
    setUAAiRequest((request) => request + 1)
  }
  const { library, revision, error: libraryError } = useArchitectureLibrary(projectKey)
  const libraryPending = Boolean(projectKey) && !library && !libraryError
  const current = library?.diagrams.find((item) => item.id === library.activeId)
  const displayingCurrent = mode === 'snapshot' && snapRef === 'HEAD' && Boolean(current)
  const [savedPreview, setSavedPreview] = useState<{ diagram: SavedArchitecture; seq: number; html?: string; error?: string } | null>(null)
  const [savedRefresh, setSavedRefresh] = useState(0)
  const [startingFromSource, setStartingFromSource] = useState(false)
  const preview = savedPreview?.diagram === current && savedPreview?.seq === savedRefresh ? savedPreview : null
  const [aiSource, setAiSource] = useState<ArchSpec | null>(null)
  const [renderedSource, setRenderedSource] = useState<{ source: ArchSpec; spec: ArchSpec; html: string } | null>(null)
  const sourceForPreview = window.timber && mode === 'snapshot' && snapRef === 'HEAD' && !current?.spec ? aiSource : null
  const sourcePreview = renderedSource?.source === sourceForPreview ? renderedSource : null

  const previousRevision = useRef(revision)
  useEffect(() => {
    if (previousRevision.current === revision) return
    previousRevision.current = revision
    setMode('snapshot')
    setSnapRef('HEAD')
  }, [revision])

  const location = useMemo(() => ({ mode, snapRef, baseRef, headRef, revision }), [mode, snapRef, baseRef, headRef, revision])
  const latestLocation = useRef(location)
  useLayoutEffect(() => { latestLocation.current = location }, [location])

  const theme = useResolvedTheme()

  // iframe srcDoc 前统一套用主题并注入滚动条样式（缓存命中分支同走此路径，切换主题即时生效）
  const themedHtml = useMemo(() => (html ? injectArchChrome(applyArchTheme(html, theme)) : null), [html, theme])
  const savedThemedHtml = useMemo(
    () => (preview?.html ? injectArchChrome(applyArchTheme(preview.html, theme)) : null),
    [preview?.html, theme]
  )
  const sourceThemedHtml = useMemo(
    () => sourcePreview ? injectArchChrome(applyArchTheme(sourcePreview.html, theme)) : null,
    [sourcePreview, theme]
  )

  useEffect(() => {
    const bridge = window.timber
    if (!active || !sourceForPreview || sourcePreview || !bridge) return
    let stale = false
    const discardPreview = () => {
      if (!stale) setAiSource((spec) => spec === sourceForPreview ? null : spec)
    }
    void bridge.archRender(JSON.stringify(sourceForPreview), `current:${projectId}:source`).then((result) => {
      if (stale) return
      if (!result.ok || !result.html) { discardPreview(); return }
      setRenderedSource({ source: sourceForPreview, spec: result.spec ?? sourceForPreview, html: result.html })
    }).catch(discardPreview)
    return () => { stale = true }
  }, [active, projectId, sourceForPreview, sourcePreview])

  useEffect(() => {
    if (!displayingCurrent || !current?.spec) return
    const bridge = window.timber
    if (!bridge) {
      setSavedPreview({ diagram: current, seq: savedRefresh, error: '架构渲染需要 Timber 桌面应用' })
      return
    }
    const spec = { ...current.spec, meta: { ...current.spec.meta, title: current.name } }
    let stale = false
    bridge.archRender(JSON.stringify(spec), `current:${projectId}:${current.id}`).then((result) => {
      if (stale) return
      setSavedPreview(result.ok && result.html ? { diagram: current, seq: savedRefresh, html: result.html } :
        { diagram: current, seq: savedRefresh, error: result.error ?? '渲染器没有返回架构图' })
    }).catch((error) => { if (!stale) setSavedPreview({ diagram: current, seq: savedRefresh, error: String(error) }) })
    return () => { stale = true }
  }, [current, displayingCurrent, projectId, savedRefresh])

  const getAiContext = async (optimize = false): Promise<ArchAiContext> => {
    if (uaMode) return { ref: uaSource === 'git' ? uaRequestRef : '', mode: uaSource === 'git' ? 'ua-git' : 'ua-workspace' }
    if (optimize) return { ref: canCompare ? 'HEAD' : '', mode: 'current' }
    const ref = mode === 'delta' ? headRef : snapRef
    // 无版本引用时，AI 直接依据当前目录，不向它传入一个不存在的 HEAD。
    const aiRef = canCompare ? ref : ''
    if (displayingCurrent && current?.spec) return { spec: current.spec, ref: aiRef, mode: 'current' }
    if (sourcePreview) return { spec: sourcePreview.spec, ref: aiRef, mode: displayingCurrent ? 'current' : mode }
    const result = await ensureArchSpec(ref, false, projectId)
    if (!result.ok) return { ref: aiRef, mode, sourceError: archErrorText(result.error, ref) }
    const context: ArchAiContext = { spec: result.spec, ref: aiRef, mode }
    if (mode === 'delta') {
      const base = await ensureArchSpec(baseRef, false, projectId)
      if (!base.ok) throw new Error(archErrorText(base.error, baseRef))
      context.baseSpec = base.spec
      context.baseRef = baseRef
    }
    return context
  }

  const saveAiDiagram = async (spec: ArchSpec, prompt: string): Promise<void> => {
    const target = displayingCurrent && current ? current.id : null
    const fromId = library?.activeId ?? null
    await updateArchitectureLibrary(projectKey, (state) => {
      const updatedAt = new Date().toISOString()
      if (target) {
        if (!state.diagrams.some((item) => item.id === target)) throw new Error('本次请求对应的架构图已删除')
        return { ...state, diagrams: state.diagrams.map((item) => item.id === target ? { ...item, spec, prompt, updatedAt } : item) }
      }
      const id = crypto.randomUUID()
      const name = availableDiagramName(state, spec.meta?.title || 'AI 架构图')
      // 从源码或历史生成时另存一张图。如果用户已打开别的图，不抢占正在查看的画布。
      const open = state.activeId === fromId && latestLocation.current === location
      return { activeId: open ? id : state.activeId, diagrams: [...state.diagrams, { id, name, spec, prompt, updatedAt }] }
    })
  }

  const reportSaveError = (error: unknown): void => useStore.getState().toast('err', `架构图保存失败：${error instanceof Error ? error.message : String(error)}`)
  const fillDraft = async (): Promise<void> => {
    if (!current || current.spec || startingFromSource) return
    setStartingFromSource(true)
    try {
      const result = sourcePreview ? { ok: true as const, spec: sourcePreview.spec } : await ensureArchSpec('HEAD', true, projectId)
      if (!result.ok) {
        if (useStore.getState().activeProjectId === projectId) useStore.getState().toast('err', archErrorText(result.error, 'HEAD'))
        return
      }
      await updateArchitectureLibrary(projectKey, (state) => ({ ...state, diagrams: state.diagrams.map((item) =>
        item.id === current.id && !item.spec ? { ...item, spec: result.spec, updatedAt: new Date().toISOString() } : item
      ) }))
    } catch (error) { reportSaveError(error) }
    finally { setStartingFromSource(false) }
  }

  // 历史详情「查看架构对比」跳入：消费 delta 请求参数
  useEffect(() => {
    if (!active || !archDeltaRequest || !canCompare) return
    setMode('delta')
    setBaseRef(archDeltaRequest.base)
    setHeadRef(archDeltaRequest.head)
    useStore.setState({ archDeltaRequest: null })
  }, [active, archDeltaRequest, canCompare])

  // ref 下拉选项（对比模式的 head 默认跟随选中提交）
  const refOptions = useMemo(() => {
    const opts: { value: string; label: string }[] = [{ value: 'HEAD', label: 'HEAD · 工作区' }]
    for (const b of refs?.branches ?? []) opts.push({ value: b.name, label: `分支 ${b.name}` })
    for (const t of refs?.tags ?? []) opts.push({ value: t.name, label: `标签 ${t.name}` })
    return opts
  }, [refs])
  const uaRefOptions = useMemo(() => {
    const opts = [{ value: 'HEAD', label: 'HEAD' }]
    // UA 用完整 Git 引用，避免同名分支和标签被解析成另一个提交。
    for (const b of refs?.branches ?? []) opts.push({ value: b.ref ?? `refs/heads/${b.name}`, label: `分支 ${b.name}` })
    for (const t of refs?.tags ?? []) opts.push({ value: t.ref ?? `refs/tags/${t.name}`, label: `标签 ${t.name}` })
    if (selectedCommit) opts.push({ value: selectedCommit, label: `提交 ${selectedCommit.slice(0, 8)}` })
    if (!opts.some((item) => item.value === uaRef)) opts.push({ value: uaRef, label: uaRef })
    return opts
  }, [refs, selectedCommit, uaRef])

  // 加载代际：跳入 delta 等场景会先发起来旧参数的快照加载，后到者不得覆盖新结果
  const loadSeq = useRef(0)
  const load = useCallback(
    async (bustCache: boolean) => {
      const seq = ++loadSeq.current
      const stale = (): boolean => seq !== loadSeq.current
      const id = projectId
      if (!id || !active) return
      if (sourceForPreview && !bustCache) return
      // 矩阵、架构分析和 UA 图谱由各自的子组件加载。
      if (mode === 'insights' || mode === 'ua' || displayingCurrent || (mode === 'snapshot' && libraryPending)) return
      const b = window.timber
      if (!b) {
        setError('架构渲染需要 Electron 环境')
        return
      }
      setLoading(true)
      setLoadStage(1)
      setError(null)
      const key = canvasKey
      try {
        const cached = bustCache ? undefined : useStore.getState().archHtmlCache.get(key)
        if (cached) {
          if (!stale()) setCanvas({ ...cached, key })
          return
        }
        let result: { ok: boolean; html?: string; error?: string }
        let commit: string | undefined
        if (mode === 'snapshot') {
          const r = await ensureArchSpec(snapRef, bustCache, projectId)
          if (stale()) return
          if (!r.ok) {
            setError(archErrorText(r.error, snapRef))
            setCanvas(null)
            return
          }
          setLoadStage(2)
          // HEAD uses the working tree even when the spec carries HEAD's SHA.
          if (snapRef !== 'HEAD') commit = fixedCommit(r.spec.meta?.repository?.revision)
          result = await b.archRender(JSON.stringify(r.spec), key)
        } else {
          const [baseR, headR] = await Promise.all([
            ensureArchSpec(baseRef, bustCache, projectId), ensureArchSpec(headRef, bustCache, projectId)
          ])
          if (stale()) return
          if (!baseR.ok) {
            setError(archErrorText(baseR.error, baseRef))
            setCanvas(null)
            return
          }
          if (!headR.ok) {
            setError(archErrorText(headR.error, headRef))
            setCanvas(null)
            return
          }
          setLoadStage(2)
          result = await b.archDelta(JSON.stringify(baseR.spec), JSON.stringify(headR.spec), key)
        }
        if (stale()) return
        if (!result.ok || !result.html) {
          setError(archErrorText(result.error ?? 'unknown'))
          setCanvas(null)
          return
        }
        setLoadStage(3)
        // 写入 store HTML 缓存（不可变更新；缓存的是原始 HTML，主题在 srcDoc 前套用）
        const next = new Map(useStore.getState().archHtmlCache)
        const preview = { html: result.html, commit }
        next.set(key, preview)
        useStore.setState({ archHtmlCache: next })
        setCanvas({ ...preview, key })
      } catch (err) {
        if (!stale()) {
          setError(String(err))
          setCanvas(null)
        }
      } finally {
        if (!stale()) {
          setLoading(false)
          setLoadStage(0)
        }
      }
    },
    [projectId, active, mode, snapRef, baseRef, headRef, canvasKey, ensureArchSpec, displayingCurrent, libraryPending, sourceForPreview]
  )

  // 参数变化时自动加载（缓存命中即时呈现）
  useEffect(() => {
    void load(false)
    return () => { ++loadSeq.current }
  }, [load])

  // 一并失效源码分析和画布缓存，确保新文件不只出现在某一种架构视图中。
  const refresh = (): void => {
    if (!projectId) return
    if (uaMode) {
      if (uaSource === 'git') void useStore.getState().refreshGitRefs()
      setRefreshSeq((s) => s + 1)
      return
    }
    void useStore.getState().refreshGitRefs()
    if (displayingCurrent) {
      if (current?.spec) setSavedRefresh((n) => n + 1)
      else void fillDraft()
      return
    }
    setAiSource(null)
    const next = new Map(useStore.getState().archSpecCache)
    for (const ref of mode === 'delta' ? [baseRef, headRef] : [snapRef]) next.delete(ref)
    useStore.setState({ archSpecCache: next, archHtmlCache: new Map() })
    if (mode === 'insights') {
      setRefreshSeq((s) => s + 1)
      return
    }
    if (!sourceForPreview) void load(true)
  }

  if (!projectId) return <div className="hv-empty">请先在左侧选择项目</div>

  const waitingForLibrary = mode === 'snapshot' && libraryPending
  const emptyDraft = !sourceForPreview && displayingCurrent && current && !current.spec
  const canvasError = sourceForPreview ? null : displayingCurrent
    ? preview?.error && `架构图渲染失败：${preview.error}`
    : !waitingForLibrary && !loading ? error : null
  const canvasHtml = sourceForPreview ? sourceThemedHtml : displayingCurrent
    ? savedThemedHtml : waitingForLibrary || loading ? null : themedHtml
  const canvasTitle = mode === 'delta' ? '架构对比' : sourceForPreview ? '源码预览' : displayingCurrent && current ? current.name : '架构图'
  const lookupCommit = mode === 'snapshot' && !displayingCurrent && canvas?.key === canvasKey ? canvas.commit : undefined
  const lookupSource = mode === 'delta'
    ? `架构对比 · ${baseRef === 'HEAD' ? '工作区' : baseRef} → ${headRef === 'HEAD' ? '工作区' : headRef}`
    : displayingCurrent && current?.spec ? `保存的架构图 · ${current.name}`
      : snapRef === 'HEAD' ? '当前工作区源码图' : `Git 架构快照 · ${lookupCommit?.slice(0, 8) ?? snapRef}`
  const progress = !sourceForPreview && !displayingCurrent && !waitingForLibrary && loading
    ? ARCH_LOAD_STAGES[Math.max(0, loadStage - 1)] : null
  const canvasPlaceholder = progress ? (
    <div className="hv-loading av-load-progress" role="progressbar" aria-label="架构初始化进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress.percent}>
      <div className="av-load-progress-label">{progress.label}</div>
      <div className="av-load-progress-track"><span style={{ width: `${progress.percent}%` }} /></div>
      <div className="av-load-progress-meta">第 {loadStage} / 3 阶段 · {progress.percent}%</div>
    </div>
  ) : <div className="hv-loading">{sourceForPreview ? '正在渲染源码预览…' : waitingForLibrary ? '正在读取项目架构图…' : '正在加载架构图…'}</div>

  return (
    <>
      <div className={`arch-view${uaMode ? ' arch-view--ua' : ''}`}>
        <div className={uaMode ? 'av-toolbar av-ua-toolbar' : 'av-toolbar'}>
          <div className="av-mode seg">
            <button className={mode === 'snapshot' ? 'active' : ''} onClick={() => { setMode('snapshot'); setSnapRef('HEAD') }}>
              架构图
            </button>
            {canCompare && <button className={mode === 'delta' ? 'active' : ''} onClick={() => setMode('delta')}>
              对比
            </button>}
            <button className={mode === 'insights' ? 'active' : ''} onClick={() => setMode('insights')}>
              架构分析
            </button>
            <button className={uaMode ? 'active' : ''} aria-pressed={uaMode} onClick={() => setMode('ua')}>
              UA 图谱
            </button>
          </div>
          {uaMode ? (
            <>
              <div className="ua-source-controls">
                <label className="av-field" title="图谱来源">
                  <select aria-label="图谱来源" value={uaSource} onChange={(e) => setUASource(e.target.value === 'workspace' ? 'workspace' : 'git')}>
                    <option value="git">Git 版本</option>
                    <option value="workspace">工作区预览</option>
                  </select>
                </label>
                {uaSource === 'workspace' && <div className="ua-status-host" ref={setUAStatusHost} />}
              </div>
              {uaSource === 'git' && <>{canCompare ? (
                <label className="av-field" title="Git 版本">
                  <select aria-label="Git 版本" value={uaRef} onChange={(e) => setUARef(e.target.value)}>
                    {uaRefOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                </label>
              ) : <span className="av-current-label">已提交的图谱</span>}
                <div className="ua-status-host" ref={setUAStatusHost} />
              </>}
            </>
          ) : mode === 'delta' ? (
            <>
              <label className="av-field">
                基准
                <select value={baseRef} onChange={(e) => setBaseRef(e.target.value)}>
                  {refOptions.map((o) => (
                    <option key={o.value} value={o.value}>{o.label}</option>
                  ))}
                  {/* sha 等非清单值（历史跳入/选中提交）补一个显示项 */}
                  {!refOptions.some((o) => o.value === baseRef) && (
                    <option value={baseRef}>{baseRef.slice(0, 7)}</option>
                  )}
                </select>
              </label>
              <span className="av-arrow">→</span>
              <label className="av-field">
                目标
                <select value={headRef} onChange={(e) => setHeadRef(e.target.value)}>
                  {refOptions.map((o) => (
                    <option key={o.value} value={o.value}>{o.label}</option>
                  ))}
                  {!refOptions.some((o) => o.value === headRef) && (
                    <option value={headRef}>{headRef.slice(0, 7)}</option>
                  )}
                </select>
              </label>
            </>
          ) : canCompare ? (
            <label className="av-field">
              {mode === 'snapshot' ? '版本' : 'ref'}
              <select value={snapRef} onChange={(e) => setSnapRef(e.target.value)}>
                {refOptions.map((o) => (
                  <option key={o.value} value={o.value}>{o.label}</option>
                ))}
              </select>
            </label>
          ) : <span className="av-current-label">当前目录</span>}
          {mode === 'snapshot' && <span className="av-diagram-name" title={displayingCurrent ? current?.name : '根据源码即时分析'}>
            {displayingCurrent ? current?.name : '源码图'}
          </span>}
          <div className="av-actions">
            {selectedNode && canvasHtml && (mode === 'snapshot' || mode === 'delta') && (
              <button type="button" className="av-source graph-knowledge-action"
                title={`用「${selectedNode.label}」作为知识库检索线索`}
                onClick={() => onKnowledgeLookup({ projectId, node: selectedNode, sourceLabel: lookupSource, commit: lookupCommit })}>
                <IconSearch size={14} />查知识库
              </button>
            )}
            {uaMode ? (
              <>
                <div className="ua-toolbar-host" ref={setUAToolbarHost} />
                <button className="av-refresh" onClick={refresh} disabled={Boolean(uaUnavailable)} aria-label="重新读取 UA 图谱" title="重新读取 UA 图谱">⟳</button>
              </>
            ) : (
              <>
                {displayingCurrent && <button className="av-source" onClick={() => void selectArchitecture(projectKey, null).catch(reportSaveError)}>查看源码图</button>}
                {displayingCurrent && !current?.spec && sourcePreview && <button className="av-source" disabled={startingFromSource} onClick={() => void fillDraft()}>保存源码图</button>}
                <button className="av-new-diagram" onClick={onNew} disabled={creating || !library} title={libraryError ?? '新建独立保存的架构图'}>
                  {creating ? '正在新建…' : '＋ 新建架构图'}
                </button>
                <button className="av-refresh" onClick={refresh} disabled={startingFromSource || libraryPending} title={displayingCurrent ? '刷新所选架构图' : '重新分析架构'}>⟳</button>
              </>
            )}
          </div>
        </div>
        <div className="av-body av-ai-main">
          {uaMode ? ((active || retainUA) && <UAViewerPane key={JSON.stringify([projectId, uaSource, uaRequestRef])}
            projectId={projectId} mode={uaSource} refName={uaRequestRef} theme={theme} refreshSeq={refreshSeq} toolbarHost={uaToolbarHost} statusHost={uaStatusHost}
            domainRevision={uaDomainRevision} onDomainChat={aiPanelHost ? openUADomainChat : undefined}
            active={active} onPresentationChange={changePresentation} onKnowledgeLookup={onKnowledgeLookup} />) : mode === 'insights' ? <ArchInsightsView projectId={projectId} hasHistory={canCompare} refName={snapRef} refreshSeq={refreshSeq} /> : emptyDraft ? (
            <div className="hv-empty av-empty-draft">
              <strong>这张架构图还没有内容</strong><span>可以从源码图开始，也可以在右侧让 AI 按源码生成。</span>
              <button className="av-new-diagram" onClick={() => void fillDraft()} disabled={startingFromSource}>{startingFromSource ? '正在分析…' : '从源码生成'}</button>
            </div>
          ) : (
            canvasError ? <div className="hv-empty">{canvasError}</div> : <ArchitectureFrame html={canvasHtml} title={canvasTitle}
              active={active}
              name={`architecture:${projectId}`} placeholder={canvasPlaceholder} onPresentationChange={changePresentation}
              onNodeSelection={setSelectedNode} />
          )}
        </div>
      </div>
      {aiPanelHost && createPortal(
        <ArchAiPanel projectId={projectId} projectKey={projectKey} contextRef={uaMode ? uaSource === 'workspace' ? '当前工作区' : uaRequestRef
          : displayingCurrent && current ? current.name : mode === 'delta' ? `${baseRef} → ${headRef}`
            : !canCompare ? '当前目录' : snapRef === 'HEAD' ? 'HEAD · 工作区' : snapRef}
          getContext={getAiContext} onSource={setAiSource} onRendered={saveAiDiagram}
          ua={uaMode ? { mode: uaSource, request: uaAiRequest, unavailable: Boolean(uaUnavailable), onGenerated: () => setUADomainRevision((value) => value + 1) } : undefined} />,
        aiPanelHost
      )}
    </>
  )
}
