import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  CodeBlockLanguageSelector, EmojiSelector, FootnoteTool, ImageEditTool, ImageResizeBar, ImageToolBar,
  InlineFormatToolbar, Muya, ParagraphFrontButton, ParagraphFrontMenu, ParagraphQuickInsertMenu,
  PreviewToolBar, TableChessboard, TableColumnToolbar, TableDragBar, TableRowDragBar, TableRowColumMenu, zhCN,
  type IPreviewDiagramPayload, type ISerializedHistory, type TSelectionState, type TState
} from '@muyajs/core'
import type { Annotation } from '@shared/types'
import { rawBaseFor, rawProjectFileUrl, useStore } from '../store'
import { isDarkTheme, type AppSettings } from '../utils/settings'
import { useResolvedTheme } from '../utils/useResolvedTheme'
import { collectText, findAnnotationRange, setTextHighlight } from '../utils/textRanges'
import { formattingShortcut, MARKDOWN_COMMAND_EVENT, type MarkdownCommandRequest } from '../utils/markdownCommands'
import { clipboardFiles, saveMarkdownFiles, saveMarkdownImageSource } from '../utils/markdownImages'
import { createMuyaRuntime, executeMuyaCommand, insertMarkdownInMuya } from '../utils/muyaRuntime'
import { getMarkdownEditor, registerMarkdownEditor } from '../utils/markdownEditorRuntime'
import { useWritingPreferences } from '../utils/writingPreferences'
import { MarkdownLinks } from './MarkdownLinks'
import AnnotationBubbles from './AnnotationBubbles'
import { isLongDocument, MARKDOWN_PARSE_OPTIONS, parseLongMarkdown } from '../utils/parseLongMarkdown'

interface Props {
  annotations: Annotation[]
  onSelectAnn: (id: string) => void
  onLoadingChange: (loading: boolean) => void
}

const normSlashes = (path: string): string => path.replace(/\\/g, '/')

function projectRootVariants(root: string): string[] {
  const normalized = normSlashes(root).replace(/\/+$/, '')
  const match = /^\/\/(?:wsl\.localhost|wsl\$)\/[^/]+(\/.*)$/i.exec(normalized)
  return match ? [normalized, match[1]] : [normalized]
}

export function resolveDocLink(fromPath: string, href: string, projectPath?: string): string | null {
  let path = normSlashes(href.split('#')[0].split('?')[0])
  try { path = decodeURIComponent(path) } catch { /* Keep the literal path when it is not URI encoded. */ }
  if (!path) return null
  if (/^([a-z]+:)?\/\//i.test(path) && !/^\/\/(?:wsl\.localhost|wsl\$)\//i.test(path)) return null
  if (path.startsWith('/') || /^[a-zA-Z]:\//.test(path)) {
    if (!projectPath) return null
    const candidate = path.replace(/\/+$/, '')
    for (const root of projectRootVariants(projectPath)) {
      if (candidate.toLowerCase().startsWith(root.toLowerCase() + '/')) return candidate.slice(root.length + 1)
    }
    return null
  }
  const segments = [...fromPath.split('/').slice(0, -1), ...path.split('/')]
  const result: string[] = []
  for (const segment of segments) {
    if (!segment || segment === '.') continue
    if (segment === '..') {
      if (!result.length) return null
      result.pop()
    } else result.push(segment)
  }
  return result.join('/')
}

const LINKABLE_EXTS = [
  '.docx', '.xlsx', '.xls', '.md', '.markdown', '.mdown', '.mkd', '.mdx', '.rst', '.html', '.htm', '.txt',
  '.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp', '.bmp', '.ico',
  '.json', '.jsonl', '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf', '.xml', '.log', '.csv', '.tsv', '.sql',
  '.py', '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.vue', '.go', '.rs', '.java', '.kt', '.swift',
  '.c', '.h', '.cpp', '.cs', '.rb', '.php', '.lua', '.css', '.scss', '.sh', '.ps1'
]

export function openFileLink(href: string): void {
  const state = useStore.getState()
  const isDrivePath = /^[a-zA-Z]:[\\/]/.test(href)
  if (!href || href.startsWith('#') || (/^[a-z][a-z0-9+.-]*:/i.test(href) && !isDrivePath) || !state.activeDoc) return
  const project = state.projects.find((item) => item.id === state.activeProjectId)
  const resolved = resolveDocLink(state.activeDoc.path, href, project?.path)
  if (!resolved) state.toast('info', `无法解析链接目标：${href}（不在当前项目内）`)
  else if (/\.pdf$/i.test(resolved) && state.activeProjectId) {
    const id = state.activeProjectId
    void rawBaseFor(id).then(base => {
      if (base && useStore.getState().activeTabId === state.activeTabId) state.openExtPage(rawProjectFileUrl(base, id, resolved, state.activeDoc?.revision))
    }).catch(() => state.toast('err', '无法连接文件服务，请检查项目连接'))
  } else if (!LINKABLE_EXTS.some((ext) => resolved.toLowerCase().endsWith(ext))) {
    if (state.activeProjectId) state.revealResourceFile(state.activeProjectId, resolved)
    state.toast('info', '暂不支持预览该类型文件，已在文件树中定位')
  }
  else void state.openDoc(resolved)
}

const CJK_CHAR = /[\u2e80-\u9fff\uf900-\ufaff\ufe30-\ufe4f\uff00-\uffef\u3000-\u303f]/
const PRELIKE = new Set(['pre', 'textarea', 'script'])

function joinSoftBreaks(part: string): string {
  return part.replace(/\n/g, (_newline, offset: number, whole: string): string => {
    const previous = whole.slice(0, offset).replace(/\s+$/, '').slice(-1)
    const next = /\S/.exec(whole.slice(offset + 1))?.[0] ?? ''
    return CJK_CHAR.test(previous) || CJK_CHAR.test(next) ? '<span data-an-softbreak>\n</span>' : '\n'
  })
}

/** Preserve the existing export treatment for CJK soft line breaks. */
export function wrapSoftBreaks(html: string): string {
  if (!html.includes('\n')) return html
  const parts = html.split(/(<[^>]*>)/)
  let preDepth = 0
  return parts.map((part) => {
    if (part.startsWith('<')) {
      const name = /^<\/?\s*([a-zA-Z][a-zA-Z0-9:-]*)/.exec(part)?.[1].toLowerCase() ?? ''
      if (PRELIKE.has(name)) preDepth = part[1] === '/' ? Math.max(0, preDepth - 1) : preDepth + 1
      return part
    }
    return preDepth === 0 ? joinSoftBreaks(part) : part
  }).join('')
}

async function persistImageForActiveDocument(source: { src: string; alt: string }): Promise<string> {
  const state = useStore.getState()
  if (!state.activeProjectId || !state.activeDoc) throw new Error('请先打开一个项目文档')
  try {
    return await saveMarkdownImageSource(source.src, source.alt, state.activeProjectId, state.activeDoc.path)
  } catch (error) {
    state.toast('err', `图片保存失败：${error instanceof Error ? error.message : error}。可通过 / 插入图片重试。`)
    throw error
  }
}

let pluginsRegistered = false
function registerMuyaPlugins(): void {
  if (pluginsRegistered) return
  pluginsRegistered = true
  Muya.use(EmojiSelector)
  Muya.use(FootnoteTool)
  Muya.use(InlineFormatToolbar, {
    keyboardShortcuts: false,
    annotationLabel: '添加批注',
    annotationAction: () => {
      const root = getMarkdownEditor()?.root
      const anchor = root && selectionAnchor(root)
      if (anchor) useStore.getState().setComposeQuote(anchor)
    }
  })
  Muya.use(ImageEditTool, { imageAction: persistImageForActiveDocument })
  Muya.use(ImageToolBar)
  Muya.use(ImageResizeBar)
  Muya.use(CodeBlockLanguageSelector)
  Muya.use(ParagraphFrontButton)
  Muya.use(ParagraphFrontMenu)
  Muya.use(TableChessboard)
  Muya.use(TableColumnToolbar)
  Muya.use(ParagraphQuickInsertMenu, { keyboardShortcuts: false })
  Muya.use(TableDragBar)
  Muya.use(TableRowDragBar)
  Muya.use(TableRowColumMenu)
  Muya.use(PreviewToolBar)
}
registerMuyaPlugins()

interface LightboxInfo { src: string; original: string; alt: string }

const CODE_PREVIEW_LINES = 15

interface CodeViewerInfo { html: string; lang: string; lines: number }

function codeLineCount(text: string): number {
  let count = 1
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) count++
  return count
}

/** 代码块折叠（v0.8.1）：超过 15 行时限制正文高度并加「全屏查看」按钮。
 *  行号槽是 pre 的兄弟节点，折叠后随正文滚动做位移，保持行号与代码行对齐。 */
function enhanceCodeBlocks(root: HTMLElement): void {
  root.querySelectorAll<HTMLElement>('pre.mu-code-block').forEach((pre) => {
    const code = pre.querySelector<HTMLElement>(':scope > .mu-code')
    if (!code) return
    const lines = codeLineCount(code.textContent ?? '')
    const collapsible = lines > CODE_PREVIEW_LINES
    const gutter = pre.querySelector<HTMLElement>('.mu-line-numbers-rows')
    if (!collapsible) {
      pre.classList.remove('code-collapsed')
      if (gutter) gutter.style.transform = ''
      pre.querySelector<HTMLElement>('[data-code-expand]')?.remove()
      return
    }
    pre.classList.add('code-collapsed')
    if (!code.dataset.gutterSync) {
      code.dataset.gutterSync = '1'
      code.addEventListener('scroll', () => {
        const current = pre.querySelector<HTMLElement>('.mu-line-numbers-rows')
        if (current) current.style.transform = code.scrollTop ? `translateY(${-code.scrollTop}px)` : ''
      })
    }
    let button = pre.querySelector<HTMLButtonElement>('[data-code-expand]')
    if (!button) {
      button = document.createElement('button')
      button.type = 'button'
      button.className = 'code-expand-btn'
      button.dataset.codeExpand = '1'
      button.contentEditable = 'false'
      button.setAttribute('aria-label', '全屏查看完整代码')
      pre.appendChild(button)
    }
    button.title = '全屏查看完整代码'
    button.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M8 21H5a2 2 0 0 1-2-2v-3M16 21h3a2 2 0 0 0 2-2v-3"/></svg><span>全屏查看（共 ${lines} 行）</span>`
  })
}

function CodeFullscreen({ info, onClose }: { info: CodeViewerInfo; onClose: () => void }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  return createPortal(
    <div
      className="code-fullscreen-backdrop"
      onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}
    >
      <div className="code-fullscreen timber-muya" role="dialog" aria-modal="true" aria-label="代码全屏查看">
        <div className="code-fullscreen-head">
          <span className="code-fullscreen-lang">{info.lang}</span>
          <span className="code-fullscreen-count">{info.lines} 行</span>
          <button className="code-fullscreen-close" onClick={onClose} title="关闭（Esc）" aria-label="关闭">✕</button>
        </div>
        <pre className="code-fullscreen-body"><code dangerouslySetInnerHTML={{ __html: info.html }} /></pre>
      </div>
    </div>,
    document.body
  )
}
function ImageLightbox({ info, onClose }: { info: LightboxInfo; onClose: () => void }) {
  const [originalSize, setOriginalSize] = useState(false)
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') { event.stopPropagation(); onClose() }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose])
  return <div className="img-lightbox" onClick={onClose}>
    <button className="img-lightbox-close" onClick={onClose} title="关闭 (Esc)">✕</button>
    <div className={`img-lightbox-stage${originalSize ? ' orig' : ''}`}>
      <img src={info.src} alt={info.alt} onClick={(event) => { event.stopPropagation(); setOriginalSize((value) => !value) }} />
    </div>
    <div className="img-lightbox-meta" onClick={(event) => event.stopPropagation()}>
      <span title={info.original || info.alt}>{info.original || info.alt}</span>
      <div className="img-lightbox-actions">
        <button type="button" className="img-lightbox-action" onClick={() => void navigator.clipboard.writeText(info.original || info.src)}>
          <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M10 13a5 5 0 0 0 7.5.5l2-2a5 5 0 0 0-7-7l-1.1 1.1" /><path d="M14 11a5 5 0 0 0-7.5-.5l-2 2a5 5 0 0 0 7 7l1.1-1.1" /></svg>
          <span>复制路径</span>
        </button>
        {window.timber && <button type="button" className="img-lightbox-action" onClick={() => void window.timber!.copyImage(info.src)}>
          <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" /><circle cx="8.5" cy="8.5" r="1.5" /><path d="m21 15-5-5L5 21" /></svg>
          <span>复制图片</span>
        </button>}
      </div>
    </div>
  </div>
}

interface DiagramSize { width: number; height: number }
interface DiagramViewState { scale: number; x: number; y: number }

function diagramSourceSize(payload: IPreviewDiagramPayload): DiagramSize {
  const svg = payload.preview.querySelector('svg')
  if (svg) {
    const box = svg.viewBox?.baseVal
    const rect = svg.getBoundingClientRect()
    const width = box?.width || Number.parseFloat(svg.getAttribute('width') ?? '') || rect.width
    const height = box?.height || Number.parseFloat(svg.getAttribute('height') ?? '') || rect.height
    if (width > 0 && height > 0) return { width, height }
  }
  const image = payload.preview.querySelector('img')
  if (image) {
    const width = image.naturalWidth || Number.parseFloat(image.getAttribute('width') ?? '') || image.getBoundingClientRect().width
    const height = image.naturalHeight || Number.parseFloat(image.getAttribute('height') ?? '') || image.getBoundingClientRect().height
    if (width > 0 && height > 0) return { width, height }
  }
  return { width: 800, height: 600 }
}

function DiagramLightbox({ payload, onClose }: { payload: IPreviewDiagramPayload; onClose: () => void }) {
  const stageRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; baseX: number; baseY: number } | null>(null)
  const movedRef = useRef(false)
  const [size, setSize] = useState<DiagramSize | null>(null)
  const [view, setView] = useState<DiagramViewState>({ scale: 1, x: 0, y: 0 })
  const [dragging, setDragging] = useState(false)

  const fit = useCallback(() => {
    const stage = stageRef.current
    if (!stage || !size) return
    const scale = Math.max(0.05, Math.min(1, (stage.clientWidth - 16) / size.width, (stage.clientHeight - 16) / size.height))
    setView({ scale, x: 0, y: 0 })
  }, [size])

  useLayoutEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const nextSize = diagramSourceSize(payload)
    canvas.style.width = `${nextSize.width}px`
    canvas.style.height = `${nextSize.height}px`
    setSize(nextSize)
  }, [payload])

  useLayoutEffect(() => { fit() }, [fit])

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      onClose()
    }
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('resize', fit)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('resize', fit)
    }
  }, [fit, onClose])

  const zoom = (nextScale: number, clientX?: number, clientY?: number): void => {
    const stage = stageRef.current
    if (!stage) return
    const scale = Math.max(0.05, Math.min(8, nextScale))
    setView((current) => {
      if (clientX === undefined || clientY === undefined) return { scale, x: 0, y: 0 }
      const rect = stage.getBoundingClientRect()
      const dx = clientX - rect.left - rect.width / 2
      const dy = clientY - rect.top - rect.height / 2
      const ratio = scale / current.scale
      return { scale, x: dx - (dx - current.x) * ratio, y: dy - (dy - current.y) * ratio }
    })
  }

  const zoomRef = useRef(zoom)
  zoomRef.current = zoom
  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    const onWheel = (event: WheelEvent): void => {
      event.preventDefault()
      const current = Number.parseFloat(stage.dataset.scale ?? '1')
      zoomRef.current(current * Math.exp(-event.deltaY * 0.001), event.clientX, event.clientY)
    }
    stage.addEventListener('wheel', onWheel, { passive: false })
    return () => stage.removeEventListener('wheel', onWheel)
  }, [])

  return <div className="mm-lightbox" role="dialog" aria-modal="true" aria-label="图表放大查看">
    <button className="img-lightbox-close" onClick={onClose} title="关闭 (Esc)" aria-label="关闭图表查看">✕</button>
    <div
      ref={stageRef}
      className={`mm-stage${dragging ? ' dragging' : ''}`}
      data-scale={view.scale}
      onClick={(event) => {
        if (event.target === event.currentTarget && !movedRef.current) onClose()
        movedRef.current = false
      }}
      onPointerDown={(event) => {
        if (event.button !== 0) return
        event.preventDefault()
        movedRef.current = false
        dragRef.current = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, baseX: view.x, baseY: view.y }
        event.currentTarget.setPointerCapture(event.pointerId)
        setDragging(true)
      }}
      onPointerMove={(event) => {
        const drag = dragRef.current
        if (!drag || drag.pointerId !== event.pointerId) return
        const dx = event.clientX - drag.startX
        const dy = event.clientY - drag.startY
        if (Math.abs(dx) + Math.abs(dy) > 3) movedRef.current = true
        setView((current) => ({ ...current, x: drag.baseX + dx, y: drag.baseY + dy }))
      }}
      onPointerUp={(event) => {
        if (dragRef.current?.pointerId !== event.pointerId) return
        dragRef.current = null
        if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
        setDragging(false)
      }}
      onPointerCancel={() => { dragRef.current = null; setDragging(false) }}
      onLostPointerCapture={() => { dragRef.current = null; setDragging(false) }}
    >
      <div
        ref={canvasRef}
        className="mm-canvas timber-diagram-preview"
        onClick={(event) => event.stopPropagation()}
        style={{ transform: `translate(-50%, -50%) translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
        dangerouslySetInnerHTML={{ __html: payload.preview.innerHTML }}
      />
    </div>
    <div className="mm-bar" onClick={(event) => event.stopPropagation()}>
      <button type="button" onClick={() => zoom(view.scale / 1.2)} aria-label="缩小图表">−</button>
      <button type="button" className="mm-pct" onClick={() => zoom(1)} title="恢复原始尺寸">{Math.round(view.scale * 100)}%</button>
      <button type="button" onClick={() => zoom(view.scale * 1.2)} aria-label="放大图表">+</button>
      <button type="button" onClick={fit}>适应窗口</button>
      {size && <span className="mm-size">{Math.round(size.width)} × {Math.round(size.height)}</span>}
    </div>
  </div>
}

interface SavedMuyaState {
  draft: string
  history: ISerializedHistory
  selection: TSelectionState | null
  muya: Muya
  codeBlockLineNumbers: boolean
}
const savedStates = new Map<string, SavedMuyaState>()
const openDocumentTabs = new Set<string>()
const destroyedStates = new WeakSet<SavedMuyaState>()

function destroySavedState(state: SavedMuyaState): void {
  if (destroyedStates.has(state)) return
  destroyedStates.add(state)
  state.muya.destroy()
}

function documentTabKey(projectId: string, tabId: string, docPath: string): string {
  return JSON.stringify([projectId, tabId, docPath])
}

function savedStateTabKey(key: string): string {
  const [projectId, tabId, docPath] = JSON.parse(key) as [string, string, string, boolean]
  return documentTabKey(projectId, tabId, docPath)
}

function destroySavedTab(tabKey: string): void {
  openDocumentTabs.delete(tabKey)
  for (const [key, state] of savedStates) {
    if (savedStateTabKey(key) !== tabKey) continue
    destroySavedState(state)
    savedStates.delete(key)
  }
}

useStore.subscribe((state, previous) => {
  const projectId = state.activeProjectId
  if (projectId && (projectId !== previous.activeProjectId || state.tabs !== previous.tabs)) {
    const next = new Set(state.tabs.map((tab) => documentTabKey(projectId, tab.id, tab.path)))
    for (const key of [...openDocumentTabs]) {
      const [owner] = JSON.parse(key) as [string]
      if (owner === projectId && !next.has(key)) destroySavedTab(key)
    }
    next.forEach((key) => openDocumentTabs.add(key))
  }
  if (state.projects !== previous.projects) {
    const projects = new Set(state.projects.map((project) => project.id))
    for (const key of [...openDocumentTabs]) {
      const [owner] = JSON.parse(key) as [string]
      if (!projects.has(owner) && previous.projects.some((project) => project.id === owner)) destroySavedTab(key)
    }
  }
})

function takeSavedState(key: string): SavedMuyaState | undefined {
  const saved = savedStates.get(key)
  if (saved) savedStates.delete(key)
  return saved
}

function saveState(key: string, state: SavedMuyaState): void {
  savedStates.delete(key)
  if (!openDocumentTabs.has(savedStateTabKey(key))) {
    destroySavedState(state)
    return
  }
  savedStates.set(key, state)
}

function muyaAppearance(settings: AppSettings) {
  return {
    fontSize: settings.fontSize,
    lineHeight: settings.lineHeight,
    editorFontFamily: 'var(--reader-font-family)',
    codeFontSize: settings.codeFontSize,
    codeFontFamily: 'var(--code-font-family)',
    wrapCodeBlocks: settings.wrapCodeBlocks,
    codeBlockLineNumbers: settings.codeBlockLineNumbers,
    tabSize: settings.tabSize,
    hideQuickInsertHint: settings.hideQuickInsertHint
  }
}

function muyaWritingOptions() {
  const preferences = useWritingPreferences.getState()
  return { autoPairBracket: preferences.autoPairBracket, autoPairQuote: preferences.autoPairQuote, autoPairMarkdownSyntax: preferences.autoPairMarkdownSyntax }
}

function MarkdownView({ annotations, onSelectAnn, onLoadingChange }: Props) {
  const hostRef = useRef<HTMLDivElement>(null)
  const refreshRef = useRef<() => void>(() => undefined)
  const annotationsRef = useRef(annotations)
  const selectAnnRef = useRef(onSelectAnn)
  selectAnnRef.current = onSelectAnn
  const [editor, setEditor] = useState<Muya | null>(null)
  const [lightbox, setLightbox] = useState<LightboxInfo | null>(null)
  const [diagram, setDiagram] = useState<IPreviewDiagramPayload | null>(null)
  const [codeViewer, setCodeViewer] = useState<CodeViewerInfo | null>(null)
  const [error, setError] = useState('')
  const docPath = useStore((state) => state.activeDoc?.path)
  const projectId = useStore((state) => state.activeProjectId)
  const tabId = useStore((state) => state.activeTabId)
  const dark = isDarkTheme(useResolvedTheme())
  annotationsRef.current = annotations

  const refreshAnnotations = useCallback(() => {
    window.dispatchEvent(new Event('timber:annotations-refresh'))
  }, [])
  refreshRef.current = refreshAnnotations
  useEffect(() => { refreshRef.current() }, [annotations])

  useEffect(() => {
    if (!docPath || !projectId || !tabId || !hostRef.current) return
    const host = hostRef.current
    let disposed = false
    const controller = new AbortController()
    let initializing: Muya | null = null
    let disposeEditor: (() => void) | undefined
    const key = JSON.stringify([projectId, tabId, docPath, dark])
    const isActive = (state: ReturnType<typeof useStore.getState>): boolean =>
      state.activeProjectId === projectId && state.activeTabId === tabId && state.activeDoc?.path === docPath
    setError('')
    setCodeViewer(null)
    const saved = takeSavedState(key)
    const before = useStore.getState()
    onLoadingChange(!saved && isLongDocument(before.draft))
    host.setAttribute('aria-busy', saved ? 'false' : 'true')
    void (async () => {
      let state = useStore.getState()
      let initialMarkdown = state.draft
      let muya: Muya
      if (saved) {
        muya = initializing = saved.muya
        host.replaceChildren(muya.domNode)
        muya.resume()
        muya.setOptions(muyaAppearance(state.settings), saved.codeBlockLineNumbers !== state.settings.codeBlockLineNumbers)
        muya.setOptions(muyaWritingOptions())
        muya.setReadOnly(!!state.activeDoc?.readOnly)
        initialMarkdown = saved.draft
      } else {
        const rawBase = await rawBaseFor(projectId)
        if (disposed || !isActive(useStore.getState())) return
        state = useStore.getState()
        initialMarkdown = state.draft
        let parsed: TState[] | undefined
        const batch = isLongDocument(initialMarkdown)
        if (batch) {
          host.dataset.loadingStage = 'parse'
          try { parsed = await parseLongMarkdown(initialMarkdown, controller.signal) }
          catch { if (disposed) return } // Older web hosts can still use the same parser locally.
          if (disposed || !isActive(useStore.getState())) return
          state = useStore.getState()
          if (initialMarkdown !== state.draft) {
            initialMarkdown = state.draft
            parsed = undefined
          }
        }
        const mount = document.createElement('div')
        mount.className = 'prose timber-muya'
        host.replaceChildren(mount)
        const project = state.projects.find((item) => item.id === projectId)
        const resolveImage = (src: string): string => {
          if (!src || /^(?:https?:|data:|blob:)/i.test(src)) return src
          const resolved = resolveDocLink(docPath, src, project?.path)
          if (!resolved || !rawBase) return ''
          return rawProjectFileUrl(rawBase, projectId, resolved, state.activeDoc?.revision)
        }
        muya = initializing = new Muya(mount, {
            ...(parsed ? { json: parsed } : { markdown: initialMarkdown }),
            ...MARKDOWN_PARSE_OPTIONS,
            superSubScript: true,
            cjkEmphasis: true,
            ...muyaAppearance(state.settings),
            ...muyaWritingOptions(),
            spellcheckEnabled: false,
            readOnly: !!state.activeDoc?.readOnly,
            bulletListMarker: '-',
            orderListDelimiter: '.',
            frontmatterType: '-',
            mermaidTheme: dark ? 'dark' : 'default',
            documentId: () => `${projectId}/${state.activeDoc?.revision ?? 'worktree'}/${docPath}`,
            imageAction: persistImageForActiveDocument,
            resolveImageSrc: resolveImage,
            getPathForFile: () => ''
        } as ConstructorParameters<typeof Muya>[1])
        muya.locale(zhCN)
        if (batch) {
          host.dataset.loadingStage = 'render'
          await muya.initProgressively(controller.signal)
        } else {
          muya.init({ focus: false })
        }
      }
      if (disposed || !isActive(useStore.getState())) return
      muya.domNode.setAttribute('data-editor', 'muya')
      muya.domNode.setAttribute('aria-label', 'Markdown 所见即所得编辑器')
      if (saved) muya.setHistory(saved.history)
      // If an external save arrived during mounting, never register the stale draft as editable.
      let appliedDraft = useStore.getState().draft
      if (appliedDraft !== initialMarkdown) {
        if (saved) muya.replaceContent(appliedDraft)
        else muya.setContent(appliedDraft)
      }
      if (saved?.selection) muya.setSelection(saved.selection)
      host.setAttribute('aria-busy', 'false')
      delete host.dataset.loadingStage
      onLoadingChange(false)
      const runtime = createMuyaRuntime(muya)
      registerMarkdownEditor(runtime)
      setEditor(muya)
      let frame = 0
      let fallback = 0
      const cancelRendered = (): void => {
        cancelAnimationFrame(frame)
        clearTimeout(fallback)
      }
      const notifyRendered = (): void => {
        cancelRendered()
        if (disposed) return
        enhanceCodeBlocks(muya.domNode)
        refreshRef.current()
        window.dispatchEvent(new Event('markdown-rendered'))
      }
      const rendered = (): void => {
        if (disposed) return
        cancelRendered()
        frame = requestAnimationFrame(notifyRendered)
        // Scroll restoration and search also need notification after a hidden mount.
        fallback = window.setTimeout(notifyRendered, 100)
      }
      const syncDraft = (): void => {
        const current = useStore.getState()
        if (!isActive(current) || current.activeDoc?.readOnly) return
        const markdown = muya.getMarkdown()
        appliedDraft = markdown
        if (current.draft !== markdown) current.setDraft(markdown)
        rendered()
      }
      const onPreviewImage = (payload: unknown): void => {
        const src = (payload as { data?: unknown }).data
        if (typeof src === 'string') setLightbox({ src, original: '', alt: '' })
      }
      const onPreviewDiagram = (payload: unknown): void => setDiagram(payload as IPreviewDiagramPayload)
      const onImageDropError = (payload: unknown): void => {
        useStore.getState().toast('err', `图片插入失败：${payload instanceof Error ? payload.message : String(payload)}`)
      }
      muya.on('json-change', syncDraft)
      muya.on('preview-image', onPreviewImage)
      muya.on('preview-diagram', onPreviewDiagram)
      muya.on('image-drop-error', onImageDropError)
      const unsubscribe = useStore.subscribe((next, previous) => {
        if (!isActive(next)) return
        if (next.settings !== previous.settings) {
          muya.setOptions(muyaAppearance(next.settings), next.settings.codeBlockLineNumbers !== previous.settings.codeBlockLineNumbers)
          rendered()
        }
        if (next.draft === previous.draft || next.draft === appliedDraft) return
        appliedDraft = next.draft
        muya.setContent(next.draft)
        rendered()
      })
      const unsubscribeWriting = useWritingPreferences.subscribe((next, previous) => {
        if (next.autoPairBracket !== previous.autoPairBracket || next.autoPairQuote !== previous.autoPairQuote || next.autoPairMarkdownSyntax !== previous.autoPairMarkdownSyntax) muya.setOptions(muyaWritingOptions())
      })
      const onCommand = (event: Event): void => executeMuyaCommand(muya, (event as CustomEvent<MarkdownCommandRequest>).detail)
      const onKeyDown = (event: KeyboardEvent): void => {
        if (useStore.getState().activeDoc?.readOnly) return
        if (!event.isComposing && !event.altKey && (event.ctrlKey || event.metaKey)) {
          const key = event.key.toLowerCase()
          if (key === 'z' || key === 'y') {
            event.preventDefault(); event.stopImmediatePropagation()
            if (key === 'y' || event.shiftKey) muya.redo()
            else muya.undo()
            syncDraft()
            return
          }
        }
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
          event.preventDefault(); event.stopPropagation()
          muya.flush(); syncDraft(); void useStore.getState().saveDoc()
          return
        }
        if (event.isComposing) return
        const command = formattingShortcut(event)
        if (command) {
          event.preventDefault(); event.stopPropagation()
          executeMuyaCommand(muya, { command })
        }
      }
      const onBeforeInput = (event: InputEvent): void => {
        if (useStore.getState().activeDoc?.readOnly) {
          event.preventDefault()
          event.stopImmediatePropagation()
          return
        }
        if (event.inputType !== 'historyUndo' && event.inputType !== 'historyRedo') return
        event.preventDefault(); event.stopImmediatePropagation()
        if (event.inputType === 'historyUndo') muya.undo()
        else muya.redo()
        syncDraft()
      }
      const onClick = (event: MouseEvent): void => {
        const target = event.target as Element
        const image = target.closest<HTMLImageElement>('.mu-inline-image img')
        if (image && event.detail > 1) {
          const raw = image.closest<HTMLElement>('.mu-inline-image')?.dataset.raw ?? ''
          const original = /\]\((?:<)?([^\s>)]+)/.exec(raw)?.[1] ?? ''
          setLightbox({ src: image.currentSrc || image.src, original, alt: image.alt })
          return
        }
        if (event.detail !== 1) return
        const caret = document.caretRangeFromPoint?.(event.clientX, event.clientY)
        if (!caret) return
        for (const annotation of annotationsRef.current) {
          const range = findAnnotationRange(muya.domNode, annotation)
          if (range?.comparePoint(caret.startContainer, caret.startOffset) !== 0) continue
          selectAnnRef.current(annotation.id)
          requestAnimationFrame(() => document.getElementById(`ap-${annotation.id}`)?.scrollIntoView({ block: 'nearest' }))
          break
        }
      }
      const insertFiles = async (files: File[]): Promise<void> => {
        if (!files.length) return
        const current = useStore.getState()
        if (!current.activeProjectId || !current.activeDoc || current.activeDoc.readOnly) return
        try {
          const markdown = await saveMarkdownFiles(files, current.activeProjectId, current.activeDoc.path)
          if (!disposed && isActive(useStore.getState())) insertMarkdownInMuya(muya, markdown)
        } catch (cause) {
          current.toast('err', `附件插入失败：${cause instanceof Error ? cause.message : cause}`)
        }
      }
      const onImages = (event: Event): void => { void insertFiles((event as CustomEvent<File[]>).detail) }
      const onTransfer = (event: ClipboardEvent | DragEvent): void => {
        const files = clipboardFiles('clipboardData' in event ? event.clipboardData : event.dataTransfer)
        if (!files.length) return
        event.preventDefault(); event.stopPropagation()
        void insertFiles(files)
      }
      const onCodeMousedown = (event: MouseEvent): void => {
        if ((event.target as Element).closest('[data-code-expand]')) event.preventDefault()
      }
      const onCodeClick = (event: MouseEvent): void => {
        const target = event.target as Element
        const button = target.closest<HTMLButtonElement>('[data-code-expand]')
        if (!button) return
        event.preventDefault(); event.stopPropagation()
        const pre = button.closest('pre.mu-code-block')
        const code = pre?.querySelector<HTMLElement>(':scope > .mu-code')
        if (!pre || !code) return
        const clone = code.cloneNode(true) as HTMLElement
        clone.querySelectorAll('.mu-code-copy').forEach((node) => node.remove())
        const lang = pre.querySelector('.mu-language-input')?.textContent?.trim() || '代码'
        setCodeViewer({ html: clone.innerHTML, lang, lines: codeLineCount(code.textContent ?? '') })
      }
      const onDragOver = (event: DragEvent): void => {
        if (event.dataTransfer?.types.includes('Files')) event.preventDefault()
      }
      muya.domNode.addEventListener('keydown', onKeyDown, true)
      muya.domNode.addEventListener('beforeinput', onBeforeInput, true)
      muya.domNode.addEventListener('click', onClick)
      muya.domNode.addEventListener('mousedown', onCodeMousedown, true)
      muya.domNode.addEventListener('click', onCodeClick, true)
      muya.domNode.addEventListener('paste', onTransfer, true)
      muya.domNode.addEventListener('drop', onTransfer, true)
      muya.domNode.addEventListener('dragover', onDragOver)
      window.addEventListener(MARKDOWN_COMMAND_EVENT, onCommand)
      window.addEventListener('timber:insert-images', onImages)
      rendered()
      initializing = null
      disposeEditor = () => {
        unsubscribe()
        unsubscribeWriting()
        cancelRendered()
        muya.flush()
        saveState(key, {
          draft: appliedDraft,
          history: muya.getHistory(),
          selection: muya.getSelectionState(),
          muya,
          codeBlockLineNumbers: useStore.getState().settings.codeBlockLineNumbers
        })
        // flush() commits pending edits through json-change. Merely unmounting must
        // preserve the source draft, including its exact trailing newlines.
        window.removeEventListener(MARKDOWN_COMMAND_EVENT, onCommand)
        window.removeEventListener('timber:insert-images', onImages)
        muya.off('json-change', syncDraft)
        muya.off('preview-image', onPreviewImage)
        muya.off('preview-diagram', onPreviewDiagram)
        muya.off('image-drop-error', onImageDropError)
        muya.domNode.removeEventListener('keydown', onKeyDown, true)
        muya.domNode.removeEventListener('beforeinput', onBeforeInput, true)
        muya.domNode.removeEventListener('click', onClick)
        muya.domNode.removeEventListener('mousedown', onCodeMousedown, true)
        muya.domNode.removeEventListener('click', onCodeClick, true)
        muya.domNode.removeEventListener('paste', onTransfer, true)
        muya.domNode.removeEventListener('drop', onTransfer, true)
        muya.domNode.removeEventListener('dragover', onDragOver)
        muya.suspend()
        if (getMarkdownEditor() === runtime) registerMarkdownEditor(null)
        setTextHighlight('ann-open', [])
        setTextHighlight('ann-done', [])
        setTextHighlight('ann-flash', [])
        setEditor(null)
      }
    })().catch((cause) => {
      if (disposed) return
      initializing?.destroy()
      initializing = null
      host.setAttribute('aria-busy', 'false')
      delete host.dataset.loadingStage
      onLoadingChange(false)
      setError(cause instanceof Error ? cause.message : String(cause))
    })
    return () => {
      disposed = true
      onLoadingChange(false)
      controller.abort()
      initializing?.destroy()
      disposeEditor?.()
      host.replaceChildren()
    }
  }, [docPath, projectId, tabId, dark, onLoadingChange])

  const closeOverlays = useCallback(() => { setLightbox(null); setDiagram(null) }, [])
  return <>
    <div className="markdown-editor" ref={hostRef}>
      {error && <div className="re-error timber-editor-error">
        <div className="re-error-icon">⚠</div>
        <div className="re-error-title">Markdown 编辑器初始化失败</div>
        <div className="re-error-desc">{error}。可以切换到源码模式继续编辑，草稿不会丢失。</div>
        <button className="btn-primary sm" onClick={() => useStore.getState().setMode('source')}>切换到源码模式</button>
      </div>}
    </div>
    {editor && <MarkdownLinks editor={editor} openFile={openFileLink} />}
    {editor && <AnnotationBubbles root={editor.domNode} annotations={annotations} onSelect={onSelectAnn} />}
    {lightbox && createPortal(<ImageLightbox info={lightbox} onClose={closeOverlays} />, document.body)}
    {diagram && createPortal(<DiagramLightbox payload={diagram} onClose={closeOverlays} />, document.body)}
    {codeViewer && <CodeFullscreen info={codeViewer} onClose={() => setCodeViewer(null)} />}
  </>
}

export default memo(MarkdownView)

export function selectionAnchor(container: HTMLElement): { quote: string; prefix: string; suffix: string } | null {
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || !selection.rangeCount || !container.contains(selection.anchorNode) || !container.contains(selection.focusNode)) return null
  const range = selection.getRangeAt(0)
  const text = collectText(container)
  const offsetAt = (atStart: boolean): number => {
    const point = range.cloneRange()
    point.collapse(atStart)
    let offset = 0
    for (const node of text.nodes) {
      if (point.comparePoint(node, node.length) <= 0) offset += node.length
      else {
        if (node === point.startContainer) offset += point.startOffset
        break
      }
    }
    return offset
  }
  const start = offsetAt(true)
  const end = offsetAt(false)
  const quote = text.full.slice(start, end)
  if (!quote.trim()) return null
  return { quote, prefix: text.full.slice(Math.max(0, start - 40), start), suffix: text.full.slice(end, end + 40) }
}
