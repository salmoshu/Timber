import AnnotationPanel, { DocumentOutline } from './AnnotationPanel'
import { type ReactNode, lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { useStore } from '../store'
import MarkdownView, { selectionAnchor } from './MarkdownView'
import EditorPane from './EditorPane'
import Logo from './Logo'
import TabsBar from './TabsBar'
import ReaderModeSwitch from './ReaderModeSwitch'
import FindBar from './FindBar'
import PagedPreview from './PagedPreview'
import ExcelView from './ExcelView'
import SvgPreview from './SvgPreview'
import { findTextRanges, scrollToRange, setTextHighlight } from '../utils/textRanges'
import { rawBaseFor, rawProjectFileUrl } from '../store'
import { IconAnnotation, IconPagePreview } from './icons'
import { MarkdownInsertPalette, WritingStatus } from './WritingTools'
import { useWritingExperience } from '../utils/useWritingExperience'
import { getMarkdownEditor } from '../utils/markdownEditorRuntime'

const IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico']
const WordView = lazy(() => import('./WordView'))

/** 模块级滚动记忆（tabId → scrollTop）：切视图（文档/代码/架构/历史）会卸载 Reader，
 *  store 的 tab.scrollTop 只在切标签/项目时保存，覆盖不到卸载场景；这里持续记录、重挂载恢复 */
const scrollMem = new Map<string, number>()
const annotationPanelMem = new Map<string, { expanded: boolean; hidden: boolean }>()

/** This mounts inside the keyed reader body, so every new tab gets a paint before editor setup. */
function AfterTabPaint({ children, quiet }: { children: ReactNode; quiet?: boolean }) {
  const [ready, setReady] = useState(false)
  useEffect(() => {
    let task = 0
    const show = (): void => {
      clearTimeout(fallback)
      cancelAnimationFrame(frame)
      setReady(true)
    }
    // A task after rAF lets the browser paint the active tab first. Minimized windows may pause rAF.
    const frame = requestAnimationFrame(() => { task = window.setTimeout(show, 0) })
    const fallback = window.setTimeout(show, 100)
    return () => {
      cancelAnimationFrame(frame)
      clearTimeout(task)
      clearTimeout(fallback)
    }
  }, [])
  return ready ? children : <div className="re-hint reader-preparing" hidden={quiet} role="status">{!quiet && '正在准备正文…'}</div>
}

/** 在 .prose 内查找关键词首个出现处，滚动并短暂高亮 */
function locateKeyword(keyword: string): boolean {
  const prose = document.querySelector('.prose')
  if (!prose) return false
  const range = findTextRanges(prose as HTMLElement, keyword)[0]
  if (!range) return false
  setTextHighlight('search-hit', [range])
  scrollToRange(range)
  setTimeout(() => setTextHighlight('search-hit', []), 2400)
  return true
}

export default function Reader() {
  const [markdownLoading, setMarkdownLoading] = useState(false)
  const [marginExpanded, setMarginExpanded] = useState(false)
  const [marginHidden, setMarginHidden] = useState(false)
  const [marginWidth, setMarginWidth] = useState(238)
  const composeQuote = useStore((s) => s.composeQuote)
  const activeDoc = useStore((s) => s.activeDoc)
  const svgSource = useStore((s) => s.activeDoc?.ext === 'svg' ? s.draft : null)
  const docLoading = useStore((s) => s.docLoading)
  const docError = useStore((s) => s.docError)
  const mode = useStore((s) => s.mode)
  const setMode = useStore((s) => s.setMode)
  const pendingLocate = useStore((s) => s.pendingLocate)
  const annotations = useStore((s) => s.annotations)
  const setComposeQuote = useStore((s) => s.setComposeQuote)
  const activeProjectId = useStore((s) => s.activeProjectId)
  const activeTabId = useStore((s) => s.activeTabId)
  const closeTab = useStore((s) => s.closeTab)
  const focused = useStore((s) => s.resourceFocused)
  const annotationsOpen = !marginHidden && marginExpanded
  // Reader 卸载后按项目、版本与文档恢复批注栏。
  const annotationKey = `${activeProjectId ?? ''}/${activeDoc?.revision ?? 'worktree'}/${activeDoc?.path ?? ''}`
  const annotationPanelRef = useRef({ expanded: marginExpanded, hidden: marginHidden })
  annotationPanelRef.current = { expanded: marginExpanded, hidden: marginHidden }
  useEffect(() => {
    const remembered = annotationPanelMem.get(annotationKey)
    setMarginExpanded(remembered?.expanded ?? false)
    setMarginHidden(remembered?.hidden ?? false)
    setPaged(false)
    setPagedEdit(false)
    return () => { annotationPanelMem.set(annotationKey, annotationPanelRef.current) }
  }, [annotationKey])
  const selectAnnotation = useCallback((id: string) => {
    setMarginExpanded(true)
    setMarginHidden(false)
    const show = (): void => document.getElementById(`ap-${id}`)?.scrollIntoView({ block: 'nearest' })
    requestAnimationFrame(() => requestAnimationFrame(show))
  }, [])
  useEffect(() => { if (composeQuote) { setMarginExpanded(true); setMarginHidden(false) } }, [composeQuote])
  useEffect(() => {
    const open = (): void => { setPaged(true); setMode('read') }
    window.addEventListener('timber:paged-preview', open)
    return () => window.removeEventListener('timber:paged-preview', open)
  }, [setMode])

  const proseWrapRef = useRef<HTMLDivElement>(null)
  const remote = useStore((s) => s.remotes.find((r) => activeProjectId?.startsWith(r.id + ':')))
  const [rawTarget, setRawTarget] = useState<{ projectId: string; base: string; remote: typeof remote }>()
  const rawBase = rawTarget?.projectId === activeProjectId && rawTarget.remote === remote ? rawTarget.base : ''
  const [findOpen, setFindOpen] = useState(false)
  const [findReplace, setFindReplace] = useState(false)
  const [paged, setPaged] = useState(false)
  const [pagedEdit, setPagedEdit] = useState(false)
  const [htmlError, setHtmlError] = useState<string | null>(null)
  const startMarginResize = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault()
    const startX = e.clientX
    const startW = e.currentTarget.parentElement!.getBoundingClientRect().width
    const onMove = (ev: MouseEvent): void => setMarginWidth(Math.min(420, Math.max(222, startW + startX - ev.clientX)))
    const onUp = (): void => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      document.body.classList.remove('col-resizing')
    }
    document.body.classList.add('col-resizing')
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }, [])

  // HTML 文档经 sidecar /raw 以真实 URL 加载（远程项目走远端 base）
  useEffect(() => {
    if (!activeProjectId) return
    let active = true
    void rawBaseFor(activeProjectId).then((base) => {
      if (active) setRawTarget({ projectId: activeProjectId, base, remote })
    }).catch(() => { if (active) setHtmlError('无法连接文件服务') })
    return () => { active = false }
  }, [activeProjectId, remote])

  // Ctrl+F 查找渲染正文；高亮使用 Range，不修改编辑器 DOM。
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'a') {
        const runtime = getMarkdownEditor()
        if (useStore.getState().activeDoc?.readOnly || !runtime || !(e.target instanceof Node) || !runtime.root.contains(e.target)) return
        e.preventDefault()
        if (runtime.kind === 'source') {
          const { start, end } = runtime.getSelectionOffsets() ?? { start: 0, end: 0 }
          const value = runtime.getValue()
          const quote = value.slice(start, end)
          if (quote.trim()) setComposeQuote({ quote, prefix: value.slice(Math.max(0, start - 40), start), suffix: value.slice(end, end + 40) })
        } else {
          const anchor = selectionAnchor(runtime.root)
          if (anchor) setComposeQuote(anchor)
        }
        return
      }
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && ['f', 'h'].includes(e.key.toLowerCase())) {
        if (!useStore.getState().activeDoc || document.querySelector('.paged-preview, [aria-modal="true"]')) return
        e.preventDefault()
        setFindReplace(e.key.toLowerCase() === 'h')
        setFindOpen(true)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // 切换模式/文档时清理选区气泡和临时高亮。
  useEffect(() => {
    setFindOpen(false)
    setTextHighlight('search-hit', [])
  }, [mode, activeTabId])

  // 搜索结果跳转：文档渲染完成后滚动到关键词命中处
  useEffect(() => {
    if (!pendingLocate || !activeDoc || mode !== 'read') return
    if (pendingLocate.path !== activeDoc.path) return
    const kw = pendingLocate.keyword
    const locate = (): void => {
      if (!document.querySelector('.prose') || document.querySelector('.markdown-editor[aria-busy="true"]')) return
      useStore.getState().setPendingLocate(null)
      if (!locateKeyword(kw)) {
        useStore.getState().toast('info', '已打开文档，但未能定位到关键词位置')
      }
    }
    const t = setTimeout(locate, 350)
    window.addEventListener('markdown-rendered', locate, { once: true })
    return () => {
      clearTimeout(t)
      window.removeEventListener('markdown-rendered', locate)
    }
  }, [activeDoc, mode, pendingLocate])

  const isImage = activeDoc && IMAGE_EXTS.includes(activeDoc.ext)
  const isExcel = activeDoc && ['xlsx', 'xls'].includes(activeDoc.ext)
  const isWord = activeDoc?.ext === 'docx'
  const isMd = activeDoc && ['md', 'markdown', 'mdown', 'mkd'].includes(activeDoc.ext)
  const isHtml = activeDoc && ['html', 'htm'].includes(activeDoc.ext)
  const writingClass = useWritingExperience(!!isMd && !activeDoc?.readOnly, paged)

  // HTML、图片与 Excel 经 sidecar /raw 以真实 URL 加载（远程项目走远端 base）
  const rawUrl = activeDoc && rawBase && activeProjectId
    ? rawProjectFileUrl(rawBase, activeProjectId, activeDoc.path, activeDoc.revision)
    : ''

  // HTML 直读失败时（文件被移动/重命名、路径越界等）展示错误卡片，
  // 而不是把服务端返回的 {"error":...} JSON 原文扔进 iframe
  useEffect(() => {
    setHtmlError(null)
    if (!isHtml || !rawUrl) return
    const controller = new AbortController()
    let dead = false
    fetch(rawUrl, { headers: { Range: 'bytes=0-0' }, signal: controller.signal })
      .then(async (r) => {
        if (dead || r.ok) {
          void r.body?.cancel().catch(() => {})
          return
        }
        const d = (await r.json().catch(() => ({}))) as { error?: string }
        if (!dead) setHtmlError(d.error ?? `HTTP ${r.status}`)
      })
      .catch((err) => {
        if (!dead) setHtmlError(`无法连接文件服务：${err instanceof Error ? err.message : err}`)
      })
    return () => {
      dead = true
      controller.abort()
    }
  }, [isHtml, rawUrl])

  // 重挂载时先用会话内的阅读位置，重启后使用标签中持久化的位置。
  // 切回应用窗口时若滚动被异常重置到顶部，也按记忆恢复（scrollTop===0 且记忆>0 才动手，
  // 用户自己滚到顶时记忆已被滚动监听同步成 0，不会误拉回去）
  useEffect(() => {
    if (!activeTabId || !activeDoc || paged || mode !== 'read') return
    const key = JSON.stringify([activeProjectId, activeTabId, activeDoc.revision, activeDoc.path])
    const body = proseWrapRef.current
    if (!body) return
    // 同一个预览标签可能复用为别的文件，滚动记忆必须包含路径。
    const tab = useStore.getState().tabs.find((t) => t.id === activeTabId && t.path === activeDoc.path && t.revision === activeDoc.revision)
    let remembered = scrollMem.get(key) ?? tab?.scrollTop ?? 0
    let restoring = remembered > 0
    const onScroll = (): void => {
      if (restoring) return
      if (scrollMem.size >= 80 && !scrollMem.has(key)) scrollMem.delete(scrollMem.keys().next().value!)
      scrollMem.set(key, body.scrollTop)
    }
    // A tab can switch before the browser dispatches its pending scroll event.
    // Capture the outgoing body while it is still attached, without rerendering on scroll.
    const stopRemembering = useStore.subscribe((next, previous) => {
      if (previous.activeTabId !== activeTabId || previous.activeProjectId !== activeProjectId || !body.isConnected) return
      if (next.activeProjectId !== activeProjectId || next.activeTabId !== activeTabId ||
          next.activeDoc?.path !== activeDoc.path || next.mode !== previous.mode || next.view !== previous.view) onScroll()
    })
    const release = (): void => { restoring = false }
    const restore = (complete: boolean): void => {
      if (!restoring) return
      if (!complete && body.scrollHeight - body.clientHeight < remembered) return
      body.scrollTop = remembered
      restoring = false
    }
    const afterRender = (): void => restore(true)
    // 首批内容不足以恢复深处滚动时保持记忆，正文就绪后再跳转。用户主动滚动优先。
    const t = setTimeout(() => restore(false), 100)
    body.addEventListener('scroll', onScroll, { passive: true })
    body.addEventListener('pointerdown', release)
    body.addEventListener('wheel', release, { passive: true })
    body.addEventListener('keydown', release)
    window.addEventListener('markdown-rendered', afterRender, { once: true })
    const onFocus = (): void => {
      remembered = scrollMem.get(key) ?? remembered
      if (!restoring && remembered > 0 && body.scrollTop === 0) body.scrollTop = remembered
    }
    window.addEventListener('focus', onFocus)
    return () => {
      stopRemembering()
      body.removeEventListener('scroll', onScroll)
      body.removeEventListener('pointerdown', release)
      body.removeEventListener('wheel', release)
      body.removeEventListener('keydown', release)
      window.removeEventListener('markdown-rendered', afterRender)
      window.removeEventListener('focus', onFocus)
      clearTimeout(t)
    }
  }, [activeTabId, activeProjectId, activeDoc?.revision, activeDoc?.path, paged, mode])


  if (!activeDoc) {
    // 标签栏始终保留：打开失败的文档不再「吃掉」整个阅读区，错误卡片提供关闭出口
    return (
      <div className="reader resource-reader">
        <TabsBar />
        <div className="reader-empty">
          {docLoading ? (
            <div className="re-hint" role="status">读取中…</div>
          ) : docError && activeTabId ? (
            <div className="re-error">
              <div className="re-error-icon">⚠</div>
              <div className="re-error-title">文档打开失败</div>
              <div className="re-error-desc">{docError}</div>
              <button className="btn-primary sm" onClick={() => closeTab(activeTabId)}>
                关闭标签页
              </button>
            </div>
          ) : (
            <Logo size={72} />
          )}
        </div>
      </div>
    )
  }

  // 面包屑分段（VSCode 风格：目录 › 目录 › 文件）
  const crumbs = activeDoc.path.split('/')
  const canAnnotate = !activeDoc.readOnly && (isMd || activeDoc.ext === 'txt' || isHtml)
  const hasModeTools = isMd || activeDoc.ext === 'txt' || isHtml
  const annotationButton = canAnnotate && (
    <div className="rt-tool-group">
      <button
        className={`rt-btn ${annotationsOpen ? 'active' : ''}`}
        title={annotationsOpen ? `收起批注（${annotations.length}）` : `展开批注（${annotations.length}）`}
        aria-label={annotationsOpen ? '收起批注' : '展开批注'}
        aria-expanded={annotationsOpen}
        onClick={() => {
          setMarginExpanded(!annotationsOpen)
          setMarginHidden(annotationsOpen)
        }}
      >
        <IconAnnotation />
      </button>
    </div>
  )

  return (
    <div className={`reader resource-reader ${writingClass}`}>
      <TabsBar afterFocus={annotationButton}>
        {hasModeTools && (
          <div className="rt-tool-group">
            <div className="reader-mode-controls">
              <ReaderModeSwitch mode={mode} onToggle={() => { setPaged(false); setMode(mode === 'source' ? 'read' : 'source') }} />
              {isMd && (
                <button
                  className={`reader-preview-button ${paged ? 'on' : ''}`}
                  onClick={() => { setPaged(!paged); setMode('read') }}
                  title="A4 分页预览（PDF 按此分页导出）"
                  aria-label="分页预览"
                  aria-pressed={paged}
                >
                  <IconPagePreview />
                </button>
              )}
            </div>
          </div>
        )}
      </TabsBar>

      <div className="rt-breadcrumb" title={activeDoc.path}>
        {crumbs.map((c, i) => (
          <span key={i} className="crumb">
            {c}
            {i < crumbs.length - 1 && <span className="crumb-sep">›</span>}
          </span>
        ))}
      </div>

      {isMd && !activeDoc.readOnly && !paged && <MarkdownInsertPalette />}
      {findOpen && <FindBar replace={findReplace && !activeDoc.readOnly} onClose={() => setFindOpen(false)} />}

      <div className={`document-workspace ${isMd && (!paged || focused) ? 'with-outline' : ''}`}>
      {isMd && (!paged || focused) && <DocumentOutline focused={focused} paged={paged} />}
      <div
        className="reader-body"
        ref={proseWrapRef}
        key={`${activeProjectId}/${activeTabId}/${activeDoc.revision ?? 'worktree'}/${activeDoc.path}`}
      >
        <AfterTabPaint quiet={!!isMd && mode === 'read'}>
        {paged && isMd ? (
          pagedEdit ? (
            // 对照编辑（v0.6.11）：左侧所见即所得编辑，右侧 A4 分页实时重排
            <div className="paged-split">
              <div className="paged-editor-col">
                <MarkdownView
                  onLoadingChange={setMarkdownLoading}
                  annotations={annotations}
                  onSelectAnn={selectAnnotation}
                />
              </div>
              <div className="paged-preview-col">
                <PagedPreview
                  docPath={activeDoc.path}
                  projectId={activeProjectId ?? ''}
                  editOn
                  onToggleEdit={activeDoc.readOnly ? undefined : () => setPagedEdit(false)}
                />
              </div>
            </div>
          ) : (
            <PagedPreview
              docPath={activeDoc.path}
              projectId={activeProjectId ?? ''}
              editOn={false}
              onToggleEdit={activeDoc.readOnly ? undefined : () => setPagedEdit(true)}
            />
          )
        ) : svgSource !== null ? (
          <SvgPreview source={svgSource} name={crumbs[crumbs.length - 1]} />
        ) : mode === 'source' && !isImage && !isExcel && !isWord ? (
          <EditorPane />
        ) : isMd ? (
          <MarkdownView
            onLoadingChange={setMarkdownLoading}
            annotations={annotations}
            onSelectAnn={selectAnnotation}
          />
        ) : isExcel ? (
          <ExcelView url={rawUrl} title={activeDoc.path} />
        ) : isWord ? (
          <Suspense fallback={<div className="reader-empty"><div className="re-hint" role="status">正在加载 Word 预览…</div></div>}>
            <WordView url={rawUrl} title={activeDoc.path} />
          </Suspense>
        ) : isImage ? (
          <div className="img-view-wrap">
            <img className="img-view" src={rawUrl} alt={activeDoc.path} />
          </div>
        ) : isHtml ? (
          htmlError ? (
            <div className="reader-empty">
              <div className="re-error">
                <div className="re-error-icon">⚠</div>
                <div className="re-error-title">网页加载失败</div>
                <div className="re-error-desc">{htmlError}</div>
              </div>
            </div>
          ) : (
            rawUrl && (
              <iframe
                className="html-view"
                sandbox="allow-scripts allow-forms allow-popups allow-same-origin allow-modals"
                src={rawUrl}
                aria-label={activeDoc.path}
              />
            )
          )
        ) : (
          <pre className="txt-view">{activeDoc.content}</pre>
        )}
        </AfterTabPaint>
      </div>
      {!activeDoc.readOnly && <div
        className={`document-margin ${marginExpanded ? 'expanded' : ''} ${annotationsOpen ? '' : 'hidden'}`}
        style={{ '--document-ann-width': `${marginWidth}px` } as React.CSSProperties}
      >
        <AnnotationPanel
          key={activeDoc.path}
          onResizeStart={startMarginResize}
        />
      </div>}
      </div>
      {isMd && <WritingStatus loading={markdownLoading && mode === 'read'} minimal={!!activeDoc.readOnly || paged} />}
    </div>
  )
}
