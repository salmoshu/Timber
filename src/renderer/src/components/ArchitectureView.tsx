// 架构视图：快照 / 对比（delta）/ 矩阵（DSM）/ 洞察 四种模式。
// 快照与对比把 archify 自包含 HTML 经 iframe 呈现（需 Electron 主进程渲染）；
// 矩阵与洞察为 React 原生渲染，仅走 sidecar HTTP（dev:web 亦可用）。
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { ArchSpec, SavedArchitecture } from '@shared/types'
import { useStore } from '../store'
import ArchMatrix from './ArchMatrix'
import ArchInsightsView from './ArchInsights'
import ArchAiPanel, { type ArchAiContext } from './ArchAiPanel'
import ArchitectureFrame from './ArchitectureFrame'
import { availableDiagramName, selectArchitecture, updateArchitectureLibrary, useArchitectureLibrary } from '../utils/architecture'
import { isDarkTheme, THEME_PALETTES, type ThemeId } from '../utils/settings'
import { useResolvedTheme } from '../utils/useResolvedTheme'

type Mode = 'snapshot' | 'delta' | 'matrix' | 'insights'

const ARCH_LOAD_STAGES = [
  { label: '正在读取源码…', percent: 25 },
  { label: '正在生成架构数据…', percent: 65 },
  { label: '正在渲染架构图…', percent: 90 }
]

/** 架构图皮肤（archify HTML 的 data-theme）；矩阵/洞察为 React 渲染，随应用主题，不受此影响 */
/** arch/spec/insights 错误码 → 空态文案（矩阵/洞察组件共用） */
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

/** 把 archify 写死的深色替换为目标主题（仅替换首个出现，即 <html> 标签上的 data-theme） */
export function applyArchTheme(html: string, theme: ThemeId): string {
  const palette = THEME_PALETTES[theme]
  const colorScheme = isDarkTheme(theme) ? 'dark' : 'light'
  const values: Record<string, string> = {
    bg: palette.background, grid: palette.sidebar, text: palette.text,
    'text-muted': `color-mix(in srgb, ${palette.text} 75%, transparent)`,
    'text-dim': `color-mix(in srgb, ${palette.text} 58%, transparent)`,
    'text-faint': `color-mix(in srgb, ${palette.text} 58%, transparent)`,
    panel: palette.panel, 'panel-border': palette.sidebar,
    'lane-fill': palette.sidebar, 'lane-stroke': palette.accent,
    arrow: palette.accent, 'arrow-emphasis': palette.accent, mask: palette.background,
    'toolbar-bg': palette.sidebar, 'toolbar-border': palette.accent,
    'toolbar-text': palette.text, 'toolbar-hover': palette.panel, 'toolbar-menu-bg': palette.panel
  }
  const style = `<style id="timber-arch-palette">html[data-theme] {color-scheme:${colorScheme};${Object.entries(values).map(([key, value]) => `--${key}:${value};`).join('')}}</style>`
  return html.replace('data-theme="dark"', `data-theme="${colorScheme}"`).replace('</head>', `${style}</head>`)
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

export default function ArchitectureView({ aiPanelHost, projectKey, creating, onNew, onPresentationChange }: {
  aiPanelHost: HTMLDivElement | null
  projectKey: string
  creating: boolean
  onNew(): void
  onPresentationChange(active: boolean): void
}) {
  const activeProjectId = useStore((s) => s.activeProjectId)
  const ensureArchSpec = useStore((s) => s.ensureArchSpec)
  const refs = useStore((s) => s.gitRefs)
  const archDeltaRequest = useStore((s) => s.archDeltaRequest)

  const [selectedMode, setMode] = useState<Mode>('snapshot')
  const [selectedRef, setSnapRef] = useState('HEAD')
  const canCompare = Boolean(refs?.head)
  const mode = selectedMode === 'delta' && !canCompare ? 'snapshot' : selectedMode
  const snapRef = canCompare ? selectedRef : 'HEAD'
  // 对比模式默认「选中提交 → HEAD」
  const [baseRef, setBaseRef] = useState(() => useStore.getState().selectedSha ?? 'HEAD~1')
  const [headRef, setHeadRef] = useState('HEAD')
  const [html, setHtml] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadStage, setLoadStage] = useState(0)
  const [error, setError] = useState<string | null>(null)
  // 矩阵/洞察的刷新代际：点击 ⟳ 自增，子组件据此重拉
  const [refreshSeq, setRefreshSeq] = useState(0)
  const { library, revision, error: libraryError } = useArchitectureLibrary(projectKey)
  const libraryPending = Boolean(projectKey) && !library && !libraryError
  const current = library?.diagrams.find((item) => item.id === library.activeId)
  const displayingCurrent = mode === 'snapshot' && snapRef === 'HEAD' && Boolean(current)
  const [savedPreview, setSavedPreview] = useState<{ diagram: SavedArchitecture; seq: number; html?: string; error?: string } | null>(null)
  const [savedRefresh, setSavedRefresh] = useState(0)
  const [startingFromSource, setStartingFromSource] = useState(false)
  const preview = savedPreview?.diagram === current && savedPreview?.seq === savedRefresh ? savedPreview : null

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

  useEffect(() => {
    if (!displayingCurrent || !current?.spec) return
    const bridge = window.timber
    if (!bridge) {
      setSavedPreview({ diagram: current, seq: savedRefresh, error: '架构渲染需要 Timber 桌面应用' })
      return
    }
    const spec = { ...current.spec, meta: { ...current.spec.meta, title: current.name } }
    let stale = false
    bridge.archRender(JSON.stringify(spec), `current:${activeProjectId}:${current.id}`).then((result) => {
      if (stale) return
      setSavedPreview(result.ok && result.html ? { diagram: current, seq: savedRefresh, html: result.html } :
        { diagram: current, seq: savedRefresh, error: result.error ?? '渲染器没有返回架构图' })
    }).catch((error) => { if (!stale) setSavedPreview({ diagram: current, seq: savedRefresh, error: String(error) }) })
    return () => { stale = true }
  }, [current, displayingCurrent, activeProjectId, savedRefresh])

  const getAiContext = async (optimize = false): Promise<ArchAiContext> => {
    const ref = optimize ? 'HEAD' : mode === 'delta' ? headRef : snapRef
    // 无版本引用时，AI 直接依据当前目录，不向它传入一个不存在的 HEAD。
    const aiRef = canCompare ? ref : ''
    if (!optimize && displayingCurrent && current?.spec) return { spec: current.spec, ref: aiRef, mode: 'current' }
    const result = await ensureArchSpec(ref, optimize)
    if (!result.ok) return { ref: aiRef, mode, sourceError: archErrorText(result.error, ref) }
    const context: ArchAiContext = { spec: result.spec, ref: aiRef, mode: optimize ? 'current' : mode }
    if (!optimize && mode === 'delta') {
      const base = await ensureArchSpec(baseRef)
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
      const result = await ensureArchSpec('HEAD', true)
      if (!result.ok) {
        if (useStore.getState().activeProjectId === activeProjectId) useStore.getState().toast('err', archErrorText(result.error, 'HEAD'))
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
    if (!archDeltaRequest || !canCompare) return
    setMode('delta')
    setBaseRef(archDeltaRequest.base)
    setHeadRef(archDeltaRequest.head)
    useStore.setState({ archDeltaRequest: null })
  }, [archDeltaRequest, canCompare])

  // ref 下拉选项（对比模式的 head 默认跟随选中提交）
  const refOptions = useMemo(() => {
    const opts: { value: string; label: string }[] = [{ value: 'HEAD', label: 'HEAD' }]
    for (const b of refs?.branches ?? []) opts.push({ value: b.name, label: `分支 ${b.name}` })
    for (const t of refs?.tags ?? []) opts.push({ value: t.name, label: `标签 ${t.name}` })
    return opts
  }, [refs])

  // 加载代际：跳入 delta 等场景会先发起来旧参数的快照加载，后到者不得覆盖新结果
  const loadSeq = useRef(0)
  const load = useCallback(
    async (bustCache: boolean) => {
      const seq = ++loadSeq.current
      const stale = (): boolean => seq !== loadSeq.current
      const id = activeProjectId
      if (!id) return
      // 矩阵/洞察由各自子组件加载（React 渲染，无需 Electron）
      if (mode === 'matrix' || mode === 'insights' || displayingCurrent || (mode === 'snapshot' && libraryPending)) return
      const b = window.timber
      if (!b) {
        setError('架构渲染需要 Electron 环境')
        return
      }
      setLoading(true)
      setLoadStage(1)
      setError(null)
      const key = mode === 'snapshot' ? `${id}:${snapRef}` : `${id}:${baseRef}..${headRef}`
      try {
        const cached = bustCache ? undefined : useStore.getState().archHtmlCache.get(key)
        if (cached) {
          if (!stale()) setHtml(cached)
          return
        }
        let result: { ok: boolean; html?: string; error?: string }
        if (mode === 'snapshot') {
          const r = await ensureArchSpec(snapRef, bustCache)
          if (stale()) return
          if (!r.ok) {
            setError(archErrorText(r.error, snapRef))
            setHtml(null)
            return
          }
          setLoadStage(2)
          result = await b.archRender(JSON.stringify(r.spec), key)
        } else {
          const [baseR, headR] = await Promise.all([ensureArchSpec(baseRef, bustCache), ensureArchSpec(headRef, bustCache)])
          if (stale()) return
          if (!baseR.ok) {
            setError(archErrorText(baseR.error, baseRef))
            setHtml(null)
            return
          }
          if (!headR.ok) {
            setError(archErrorText(headR.error, headRef))
            setHtml(null)
            return
          }
          setLoadStage(2)
          result = await b.archDelta(JSON.stringify(baseR.spec), JSON.stringify(headR.spec), key)
        }
        if (stale()) return
        if (!result.ok || !result.html) {
          setError(archErrorText(result.error ?? 'unknown'))
          setHtml(null)
          return
        }
        setLoadStage(3)
        // 写入 store HTML 缓存（不可变更新；缓存的是原始 HTML，主题在 srcDoc 前套用）
        const next = new Map(useStore.getState().archHtmlCache)
        next.set(key, result.html)
        useStore.setState({ archHtmlCache: next })
        setHtml(result.html)
      } catch (err) {
        if (!stale()) {
          setError(String(err))
          setHtml(null)
        }
      } finally {
        if (!stale()) {
          setLoading(false)
          setLoadStage(0)
        }
      }
    },
    [activeProjectId, mode, snapRef, baseRef, headRef, ensureArchSpec, displayingCurrent, libraryPending]
  )

  // 参数变化时自动加载（缓存命中即时呈现）
  useEffect(() => {
    void load(false)
    return () => { ++loadSeq.current }
  }, [load])

  // 一并失效源码分析和画布缓存，确保新文件不只出现在某一种架构视图中。
  const refresh = (): void => {
    if (!activeProjectId) return
    void useStore.getState().refreshGitRefs()
    if (displayingCurrent) {
      if (current?.spec) setSavedRefresh((n) => n + 1)
      else void fillDraft()
      return
    }
    const next = new Map(useStore.getState().archSpecCache)
    for (const ref of mode === 'delta' ? [baseRef, headRef] : [snapRef]) next.delete(ref)
    useStore.setState({ archSpecCache: next, archHtmlCache: new Map() })
    if (mode === 'matrix' || mode === 'insights') {
      setRefreshSeq((s) => s + 1)
      return
    }
    void load(true)
  }

  if (!activeProjectId) return <div className="hv-empty">请先在左侧选择项目</div>

  const waitingForLibrary = mode === 'snapshot' && libraryPending
  const emptyDraft = displayingCurrent && current && !current.spec
  const canvasError = displayingCurrent
    ? preview?.error && `架构图渲染失败：${preview.error}`
    : !waitingForLibrary && !loading ? error : null
  const canvasHtml = displayingCurrent
    ? savedThemedHtml : waitingForLibrary || loading ? null : themedHtml
  const canvasTitle = displayingCurrent && current ? current.name : '架构图'
  const progress = !displayingCurrent && !waitingForLibrary && loading
    ? ARCH_LOAD_STAGES[Math.max(0, loadStage - 1)] : null
  const canvasPlaceholder = progress ? (
    <div className="hv-loading av-load-progress" role="progressbar" aria-label="架构初始化进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress.percent}>
      <div className="av-load-progress-label">{progress.label}</div>
      <div className="av-load-progress-track"><span style={{ width: `${progress.percent}%` }} /></div>
      <div className="av-load-progress-meta">第 {loadStage} / 3 阶段 · {progress.percent}%</div>
    </div>
  ) : <div className="hv-loading">{waitingForLibrary ? '正在读取项目架构图…' : '正在加载架构图…'}</div>

  return (
    <>
      <div className="arch-view">
        <div className="av-toolbar">
          <div className="av-mode seg">
            <button className={mode === 'snapshot' ? 'active' : ''} onClick={() => { setMode('snapshot'); setSnapRef('HEAD') }}>
              架构图
            </button>
            {canCompare && <button className={mode === 'delta' ? 'active' : ''} onClick={() => setMode('delta')}>
              对比
            </button>}
            <button className={mode === 'matrix' ? 'active' : ''} onClick={() => setMode('matrix')}>
              矩阵
            </button>
            <button className={mode === 'insights' ? 'active' : ''} onClick={() => setMode('insights')}>
              洞察
            </button>
          </div>
          {mode === 'delta' ? (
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
            {displayingCurrent && <button className="av-source" onClick={() => void selectArchitecture(projectKey, null).catch(reportSaveError)}>查看源码图</button>}
            <button className="av-new-diagram" onClick={onNew} disabled={creating || !library} title={libraryError ?? '新建独立保存的架构图'}>
              {creating ? '正在新建…' : '＋ 新建架构图'}
            </button>
            <button className="av-refresh" onClick={refresh} disabled={startingFromSource || libraryPending} title={displayingCurrent ? '刷新所选架构图' : '重新分析架构'}>⟳</button>
          </div>
        </div>
        <div className="av-body av-ai-main">
          {mode === 'matrix' ? <ArchMatrix refName={snapRef} refreshSeq={refreshSeq} /> : mode === 'insights' ? <ArchInsightsView refName={snapRef} refreshSeq={refreshSeq} /> : emptyDraft ? (
            <div className="hv-empty av-empty-draft">
              <strong>这张架构图还没有内容</strong><span>可以从源码图开始，也可以在右侧让 AI 按源码生成。</span>
              <button className="av-new-diagram" onClick={() => void fillDraft()} disabled={startingFromSource}>{startingFromSource ? '正在分析…' : '从源码生成'}</button>
            </div>
          ) : (
            canvasError ? <div className="hv-empty">{canvasError}</div> : <ArchitectureFrame html={canvasHtml} title={canvasTitle}
              name={`architecture:${activeProjectId}`} placeholder={canvasPlaceholder} onPresentationChange={onPresentationChange} />
          )}
        </div>
      </div>
      {aiPanelHost && createPortal(
        <ArchAiPanel projectId={activeProjectId} projectKey={projectKey} contextRef={displayingCurrent && current ? current.name : mode === 'delta' ? `${baseRef} → ${headRef}` : canCompare ? snapRef : '当前目录'}
          getContext={getAiContext} onRendered={saveAiDiagram} />,
        aiPanelHost
      )}
    </>
  )
}
