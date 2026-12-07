import { askConfirm } from '../utils/dialogs'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useStore } from '../store'
import { ANNOTATION_KIND_LABELS, type Annotation, type AnnotationKind, type DocContent } from '@shared/types'
import { parseInline, tokensToPlainText } from '@muyajs/core'
import { scrollToEl } from '../utils/scroll'
import { findAnnotationRange, scrollToRange, setTextHighlight } from '../utils/textRanges'
import { getMarkdownEditor } from '../utils/markdownEditorRuntime'
import { IconChevronRight, IconPanelLeft, IconSearch } from './icons'

function fmtTime(s: string): string {
  try {
    const d = new Date(s)
    return `${d.getMonth() + 1}-${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  } catch {
    return s
  }
}

function kindOf(a: Annotation): 'tag' | 'note' {
  return a.kind === 'note' ? 'note' : 'tag'
}

export interface TocEntry {
  level: number
  text: string
  index?: number
  /** 编辑（原文）模式：标题在源码中的行号（0 起） */
  line?: number
}

function tocPlainText(source: string, profile: 'atx-heading' | 'setext-heading'): string {
  return tokensToPlainText(parseInline(source, { profile })).trim()
}

const HEADING_SELECTOR = 'h1,h2,h3,h4,h5,h6'

function headingElements(paged: boolean): HTMLElement[] {
  const prose = !paged ? document.querySelector('.reader-body .prose') : document.querySelector('.paged-preview-pages')
  const nodes = [...(prose?.querySelectorAll<HTMLElement>(HEADING_SELECTOR) ?? [])]
  return paged ? nodes.filter((node) => !node.hasAttribute('data-split-from')) : nodes
}

/** 从已渲染的正文提取标题目录（连续阅读、分页预览） */
export function buildToc(paged = false): TocEntry[] {
  const editorToc = !paged && getMarkdownEditor()?.getToc?.()
  if (editorToc) return editorToc
  return headingElements(paged).map((el, index) => {
    if (paged) return { index, level: Number(el.tagName.slice(1)), text: (el.textContent ?? '').trim() }
    const profile = el.querySelector('.mu-setextheading-content') ? 'setext-heading' : 'atx-heading'
    return { index, level: Number(el.tagName.slice(1)), text: tocPlainText(el.textContent ?? '', profile) }
  })
}

/** 从 Markdown 源码提取标题目录（编辑模式）：标题行 #.. 逐行扫描，
 *  代码围栏内的 # 不算标题 */
export function buildTocFromSource(src: string): TocEntry[] {
  const out: TocEntry[] = []
  let fence = false
  src.split('\n').forEach((raw, line) => {
    if (/^\s*(```|~~~)/.test(raw)) fence = !fence
    if (fence) return
    const m = /^(#{1,6})\s+(.*)$/.exec(raw)
    if (m) out.push({ level: m[1].length, text: tocPlainText(m[0], 'atx-heading'), line })
  })
  return out
}

/** 点击目录项时现查标题节点（避免持有被重渲染替换的旧引用），滚动并返回元素 */
export function scrollToHeading(entry: TocEntry, paged = false): Element | null {
  const headings = headingElements(paged)
  const el = entry.index !== undefined ? headings[entry.index] : headings.find((h) => Number(h.tagName.slice(1)) === entry.level && (h.textContent ?? '').trim() === entry.text)
  if (!el) return null
  scrollToEl(el)
  return el
}

/** 源码目录仍按真实行号定位，由编辑器负责滚动外层阅读区。 */
export function scrollToSourceHeading(entry: TocEntry): boolean {
  const runtime = getMarkdownEditor()
  if (runtime?.kind !== 'source' || entry.line === undefined) return false
  const lines = runtime.getValue().split('\n')
  let start = 0
  for (let i = 0; i < entry.line; i++) start += lines[i].length + 1
  const end = start + (lines[entry.line]?.length ?? 0)
  runtime.setSelectionOffsets(start, end)
  runtime.scrollToLine(entry.line)
  return true
}

/** 在源码中定位标签引用文本，保留原有 quote 数据，不迁移批注库。 */
function locateInSource(quote: string): boolean {
  const runtime = getMarkdownEditor()
  if (runtime?.kind !== 'source') return false
  const value = runtime.getValue()
  const index = value.indexOf(quote)
  if (index < 0) return false
  runtime.setSelectionOffsets(index, index + quote.length)
  runtime.scrollToLine(value.slice(0, index).split('\n').length - 1)
  return true
}

const MAX_COMPACT_TOC_ITEMS = 17
const COMPACT_TOC_ITEM_HEIGHT = 10

function TocView({ activeDoc, mode, compact, paged }: { activeDoc: DocContent; mode: string; compact: boolean; paged: boolean }) {
  const draft = useStore((s) => s.draft)
  const [toc, setToc] = useState<TocEntry[]>([])
  const [activeIndex, setActiveIndex] = useState(0)
  const [hoverIndex, setHoverIndex] = useState<number | null>(null)
  const [hoverOffset, setHoverOffset] = useState<number | null>(null)
  const [compactStart, setCompactStart] = useState(0)
  const [query, setQuery] = useState('')
  const pointerYRef = useRef<number | null>(null)
  const railRef = useRef<HTMLElement | null>(null)
  const flyoutRef = useRef<HTMLDivElement | null>(null)
  const expandedRef = useRef<HTMLElement>(null)
  const matches = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase()
    if (compact) return []
    return toc.flatMap((heading, index) => !needle || heading.text.toLocaleLowerCase().includes(needle) ? [{ heading, index }] : [])
  }, [toc, query, compact])

  useEffect(() => {
    if (compact || query) return
    const list = expandedRef.current
    const item = list?.querySelector<HTMLElement>('[aria-current="location"]')
    if (!list || !item || (list.contains(document.activeElement) && document.activeElement !== item)) return
    const listRect = list.getBoundingClientRect()
    const itemRect = item.getBoundingClientRect()
    if (itemRect.top < listRect.top) list.scrollTop -= listRect.top - itemRect.top
    else if (itemRect.bottom > listRect.bottom) list.scrollTop += itemRect.bottom - listRect.bottom
  }, [activeIndex, compact, query, toc])

  useEffect(() => {
    setCompactStart(Math.round((railRef.current?.scrollTop ?? 0) / COMPACT_TOC_ITEM_HEIGHT))
  }, [toc.length])

  // 阅读模式：文档/模式变化后重建；正文直接编辑或异步初始化后实时更新目录。
  // （编辑模式由下方源码提取 effect 负责，这里若不跳过，60ms 后会把源码目录清空）
  useEffect(() => {
    if (mode === 'source') return
    const refresh = (): void => setToc(buildToc(paged))
    const t = setTimeout(refresh, 60)
    const event = paged ? 'timber:paged-rendered' : 'markdown-rendered'
    window.addEventListener(event, refresh)
    return () => {
      clearTimeout(t)
      window.removeEventListener(event, refresh)
    }
  }, [activeDoc.path, mode, paged])

  useEffect(() => {
    if (mode !== 'source') return
    const timer = window.setTimeout(() => setToc(buildTocFromSource(draft)), 50)
    return () => window.clearTimeout(timer)
  }, [mode, draft, activeDoc.path])

  // 滚动时高亮当前所在章节（阅读模式取视口内最后一个标题；编辑模式按行号推算）
  useEffect(() => {
    const body = paged
      ? document.querySelector<HTMLElement>('.paged-preview')
      : document.querySelector<HTMLElement>('.virtual-source .CodeMirror-scroll') ?? document.querySelector<HTMLElement>('.reader-body')
    if (!body || toc.length === 0) return
    const headings = mode === 'source' ? [] : headingElements(paged)
    let raf = 0
    const update = (): void => {
      raf = 0
      const sourceLine = mode === 'source' ? getMarkdownEditor()?.viewportLine() : null
      if (mode === 'source' && sourceLine == null) return
      const readingLine = body.getBoundingClientRect().top + 80
      // 已按文档位置排序，查找已越过的最后一个标题，避免每帧重新遍历和测量整个正文。
      let lo = 0
      let hi = mode === 'source' ? toc.length : headings.length
      while (lo < hi) {
        const mid = (lo + hi) >>> 1
        const passed = sourceLine != null
          ? (toc[mid].line ?? 0) <= sourceLine
          : headings[mid].getBoundingClientRect().top <= readingLine
        if (passed) lo = mid + 1
        else hi = mid
      }
      // 最后一节很短时可能无法滚到阅读线，但滚到底依然应高亮它。
      const atBottom = body.scrollTop > 0 && body.scrollHeight - body.clientHeight - body.scrollTop < 2
      setActiveIndex(atBottom ? toc.length - 1 : Math.max(0, lo - 1))
    }
    const onScroll = (): void => {
      if (!raf) raf = requestAnimationFrame(update)
    }
    body.addEventListener('scroll', onScroll, { passive: true })
    update()
    return () => { body.removeEventListener('scroll', onScroll); cancelAnimationFrame(raf) }
  }, [toc, mode, paged])

  if (toc.length === 0) {
    return compact ? null : <p className="focus-outline-empty">{paged ? '分页完成后会显示标题。' : '这里会列出文档中的标题。'}</p>
  }

  const selectAtPointer = (nav: HTMLElement): void => {
    const pointerY = pointerYRef.current
    if (pointerY === null) return
    const offset = pointerY + nav.scrollTop
    setHoverOffset(offset)
    const raw = Math.round((offset - 5) / 10)
    setHoverIndex(Math.min(toc.length - 1, Math.max(0, raw)))
  }
  const tickWidthFor = (index: number): number | undefined => {
    if (hoverOffset === null) return undefined
    const distance = Math.abs(index * 10 + 5 - hoverOffset)
    const proximity = Math.max(0, 1 - distance / (10 * 3))
    const eased = proximity * proximity * (3 - 2 * proximity)
    return 12 + eased * 18
  }

  // 层级按相对深度归一（v0.6.3）：文档从 h2/h3 起笔时顶层仍从零缩进起。
  // dep 类输出真实深度（0-5，v0.6.4 不再封顶两层）；--toc-pad 为纯层级缩进量，
  // 展开态只作用于标题文字（线段列固定在一条竖线上）。
  const minLv = toc.reduce((min, heading) => Math.min(min, heading.level), 6)
  const jumpTo = (entry: TocEntry, index: number): void => {
    if (mode === 'source') scrollToSourceHeading(entry)
    else scrollToHeading(entry, paged)
    setActiveIndex(index)
  }
  const clearHover = (): void => {
    pointerYRef.current = null
    setHoverOffset(null)
    setHoverIndex(null)
  }
  const focusIndex = (index: number): void => {
    setHoverIndex(index)
    setHoverOffset(index * 10 + 5)
  }
  const syncScroll = (source: HTMLElement, target: HTMLElement): void => {
    const sourceMax = Math.max(0, source.scrollHeight - source.clientHeight)
    const targetMax = Math.max(0, target.scrollHeight - target.clientHeight)
    const next = sourceMax === 0 ? 0 : (source.scrollTop / sourceMax) * targetMax
    if (Math.abs(target.scrollTop - next) > 1) target.scrollTop = next
  }
  if (!compact) {
    return (
      <>
        {(toc.length > 8 || query) && (
          <label className="focus-outline-filter">
            <IconSearch size={14} />
            <input type="search" aria-label="筛选文档标题" placeholder="筛选标题" value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && query) { event.stopPropagation(); event.preventDefault(); setQuery('') }
                if (event.key === 'Enter' && matches[0]) { event.preventDefault(); jumpTo(matches[0].heading, matches[0].index) }
              }}
            />
          </label>
        )}
        <nav className="focus-outline-list" aria-label="文档目录" ref={expandedRef}>
          {matches.map(({ heading: h, index: i }) => (
            <button type="button" key={i} className={`focus-outline-item${h.level === minLv ? ' top-level' : ''}`}
              style={{ '--toc-depth': h.level - minLv } as React.CSSProperties}
              aria-current={activeIndex === i ? 'location' : undefined}
              title={h.text || '无标题'}
              onClick={() => jumpTo(h, i)}>
              {h.text || '(无标题)'}
            </button>
          ))}
          {matches.length === 0 && <p className="focus-outline-empty">没有匹配的标题。</p>}
        </nav>
      </>
    )
  }
  // 只渲染当前窗口内的横线，滚动到行间时也不多露出第 18 根；浮层保留完整目录。
  const compactStartIndex = Math.min(compactStart, Math.max(0, toc.length - MAX_COMPACT_TOC_ITEMS))
  const compactToc = toc.slice(compactStartIndex, compactStartIndex + MAX_COMPACT_TOC_ITEMS)
  return (
    <div
      className="toc-shell"
      onPointerMove={(event) => {
        const rail = railRef.current
        if (!rail || !rail.contains(event.target as Node)) return
        pointerYRef.current = event.clientY - rail.getBoundingClientRect().top - 4
        selectAtPointer(rail)
      }}
      onPointerLeave={clearHover}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) clearHover()
      }}
    >
      <nav
        ref={railRef}
        className="toc-list toc-compact"
        aria-label="文档目录"
        onScroll={(event) => {
          const rail = event.currentTarget
          setCompactStart(Math.round(rail.scrollTop / COMPACT_TOC_ITEM_HEIGHT))
          if (flyoutRef.current) syncScroll(rail, flyoutRef.current)
          selectAtPointer(rail)
        }}
      >
        <div aria-hidden="true" style={{ height: compactStartIndex * COMPACT_TOC_ITEM_HEIGHT }} />
        {compactToc.map((h, offset) => {
          const i = compactStartIndex + offset
          return (
            <button
              key={i}
              className={`toc-item dep${Math.min(h.level - minLv, 5)} ${activeIndex === i ? 'active' : ''} ${
                hoverIndex === i ? 'hover-active' : hoverIndex !== null && Math.abs(hoverIndex - i) === 1 ? 'hover-near' : ''
              }`}
              aria-label={h.text}
              aria-current={activeIndex === i ? 'location' : undefined}
              onFocus={() => focusIndex(i)}
              onClick={() => jumpTo(h, i)}
            >
              <span className="toc-mark" style={{ width: tickWidthFor(i) }} aria-hidden="true" />
            </button>
          )
        })}
        <div aria-hidden="true" style={{ height: (toc.length - compactStartIndex - compactToc.length) * COMPACT_TOC_ITEM_HEIGHT }} />
      </nav>
      <div
        ref={flyoutRef}
        className="toc-flyout"
        role="group"
        aria-label="目录内容"
        onScroll={(event) => {
          const rail = railRef.current
          if (!rail) return
          syncScroll(event.currentTarget, rail)
          selectAtPointer(rail)
        }}
        onPointerMove={(event) => {
          const item = (event.target as Element).closest<HTMLElement>('.toc-flyout-item')
          if (item) focusIndex(Number(item.dataset.tocIndex))
        }}
      >
        {toc.map((h, i) => (
          <button
            key={i}
            className={`toc-flyout-item dep${Math.min(h.level - minLv, 5)} ${activeIndex === i ? 'active' : ''} ${hoverIndex === i ? 'hover-active' : ''}`}
            style={{ '--toc-pad': `${(h.level - minLv) * 12}px` } as React.CSSProperties}
            data-toc-index={i}
            aria-current={activeIndex === i ? 'location' : undefined}
            onFocus={() => focusIndex(i)}
            onClick={() => jumpTo(h, i)}
          >
            <span className="toc-flyout-label">{h.text || '(无标题)'}</span>
          </button>
        ))}
      </div>
    </div>
  )
}

export function DocumentOutline({ focused = false, paged = false }: { focused?: boolean; paged?: boolean }) {
  const activeDoc = useStore((s) => s.activeDoc)
  const mode = useStore((s) => s.mode)
  const [collapsed, setCollapsed] = useState(false)
  useEffect(() => { if (!focused) setCollapsed(false) }, [focused])
  if (!activeDoc) return null
  const toc = <TocView key={JSON.stringify([activeDoc.path, mode, paged])} activeDoc={activeDoc} mode={paged ? 'read' : mode} compact={!focused} paged={paged} />
  if (!focused) return <div className="document-outline">{toc}</div>
  return (
    <aside className={`focus-outline${collapsed ? ' collapsed' : ''}`} aria-label="专注模式目录">
      <div className="focus-outline-header">
        {!collapsed && <span><IconPanelLeft size={15} />文档目录</span>}
        <button type="button" className="focus-outline-toggle"
          title={collapsed ? '展开目录' : '收起目录'} aria-label={collapsed ? '展开目录' : '收起目录'}
          aria-controls="focus-outline-content" aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}>
          <IconChevronRight size={14} />
        </button>
      </div>
      <div id="focus-outline-content" hidden={collapsed}>{!collapsed && toc}</div>
    </aside>
  )
}

/** 类型图标/文字统一拆分渲染（v0.6.4）：面板拖窄后容器查询隐藏文字，仅留图标，避免换行挤压 */
const KIND_ICONS: Record<AnnotationKind, string> = { tag: '🏷', note: '📝', annotation: '✎' }

/** 批注卡片操作图标（v0.8.1：仅图标，保证窄栏下五个按钮同处一行） */
const OpIcon = ({ name }: { name: 'locate' | 'address' | 'note' | 'done' | 'reopen' | 'trash' }) => {
  const paths: Record<typeof name, React.ReactNode> = {
    locate: (
      <>
        <circle cx="12" cy="12" r="3" />
        <path d="M12 2v3M12 19v3M2 12h3M19 12h3" />
      </>
    ),
    address: (
      <>
        <path d="M10 13a5 5 0 0 0 7.07 0l1.93-1.93a5 5 0 1 0-7.07-7.07L11 5" />
        <path d="M14 11a5 5 0 0 0-7.07 0L5 12.93a5 5 0 1 0 7.07 7.07L13 19" />
      </>
    ),
    note: <path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />,
    done: <path d="M20 6 9 17l-5-5" />,
    reopen: (
      <>
        <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
        <path d="M3 3v5h5" />
      </>
    ),
    trash: (
      <>
        <path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6" />
        <path d="M10 11v6M14 11v6" />
      </>
    )
  }
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {paths[name]}
    </svg>
  )
}

export default function AnnotationPanel({ onResizeStart }: { onResizeStart?: (e: React.MouseEvent<HTMLDivElement>) => void }) {
  const annotations = useStore((s) => s.annotations)
  const composeQuote = useStore((s) => s.composeQuote)
  const setComposeQuote = useStore((s) => s.setComposeQuote)
  const createAnnotation = useStore((s) => s.createAnnotation)
  const setAnnStatus = useStore((s) => s.setAnnStatus)
  const editAnnotation = useStore((s) => s.editAnnotation)
  const deleteAnnotation = useStore((s) => s.deleteAnnotation)
  const activeDoc = useStore((s) => s.activeDoc)
  const projects = useStore((s) => s.projects)
  const activeProjectId = useStore((s) => s.activeProjectId)
  const toast = useStore((s) => s.toast)
  const mode = useStore((s) => s.mode)
  const [draft, setDraft] = useState('')
  const [kind, setKind] = useState<'tag' | 'note'>('tag')
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null)
  const [locating, setLocating] = useState<string | null>(null)
  // 标签类型可直接从右侧侧边栏选择历史标签（当前文档用过的）
  const knownTags = useMemo(
    () => [...new Set(annotations.filter((a) => kindOf(a) === 'tag').map((a) => a.text.trim()).filter(Boolean))],
    [annotations]
  )

  /** 批量复制：当前文档全部标注（格式化，可直接交给 agent） */
  const copyAllAnnotations = async (): Promise<void> => {
    if (!project || annotations.length === 0) return
    const annFile = `${project.path}\\.timber\\annotations.json`
    const body = annotations
      .map((a, i) => {
        const status = kindOf(a) === 'note' ? '' : ` · ${a.status === 'open' ? '待处理' : '已完成'}`
        return [
          `## 标注 ${i + 1}（${ANNOTATION_KIND_LABELS[kindOf(a)]}${status}）`,
          `链接: timber://${project.name}/${a.doc}#${a.id}`,
          `文档: ${project.path}\\${a.doc.replace(/\//g, '\\')}`,
          `标注ID: ${a.id}`,
          `引用: ${a.quote}`,
          `内容: ${a.text}`
        ].join('\n')
      })
      .join('\n\n')
    const text = [
      `[Timber 标注任务 · ${project.name} / ${activeDoc?.path ?? ''} · 共 ${annotations.length} 条]`,
      `标注库: ${annFile}`,
      '',
      body
    ].join('\n')
    await navigator.clipboard.writeText(text)
    toast('ok', `已复制 ${annotations.length} 条标注（可整体发给 agent）`)
  }

  const copyAnnFileAddress = async (): Promise<void> => {
    if (!project) return
    const annFile = `${project.path}\\.timber\\annotations.json`
    await navigator.clipboard.writeText(annFile)
    toast('ok', '标注库地址已复制')
  }

  const project = projects.find((p) => p.id === activeProjectId)

  const copyAnnAddress = async (a: Annotation) => {
    if (!project) return
    const absDoc = `${project.path}\\${a.doc.replace(/\//g, '\\')}`
    const annFile = `${project.path}\\.timber\\annotations.json`
    const text = [
      '[Timber 标注任务]',
      `链接: timber://${project.name}/${a.doc}#${a.id}`,
      `文档: ${absDoc}`,
      `标注库: ${annFile}`,
      `标注ID: ${a.id}`,
      `类型: ${ANNOTATION_KIND_LABELS[kindOf(a)]}`,
      `引用: ${a.quote}`,
      `内容: ${a.text}`
    ].join('\n')
    await navigator.clipboard.writeText(text)
    toast('ok', '标注地址已复制，可发给 agent 执行')
  }

  const locate = (a: Annotation) => {
    // 编辑模式：源码 textarea 内定位引用文本（目录/标签在原文模式同样可用）
    if (mode === 'source') {
      if (locateInSource(a.quote)) {
        setLocating(a.id)
        setTimeout(() => setLocating(null), 1600)
      } else {
        toast('info', '未能在源码中定位引用（文档可能已编辑）')
      }
      return
    }
    const prose = document.querySelector<HTMLElement>('.prose')
    const range = prose && findAnnotationRange(prose, a)
    if (range) {
      scrollToRange(range)
      setTextHighlight('ann-flash', [range])
      setTimeout(() => setTextHighlight('ann-flash', []), 1600)
      setLocating(a.id)
      setTimeout(() => setLocating(null), 1600)
    } else {
      toast('info', '未能在正文中定位锚点（文档可能已编辑）')
    }
  }

  const open = annotations.filter((a) => kindOf(a) !== 'note' && a.status === 'open')
  const done = annotations.filter((a) => kindOf(a) !== 'note' && a.status === 'done')

  return (
    <aside className="ann-panel document-annotations" aria-label="笔记与批注">
      {onResizeStart && <div className="document-ann-resizer" onMouseDown={onResizeStart} title="拖拽调整批注栏宽度" />}
      <div className="ap-head">
        <strong>笔记与批注 {annotations.length > 0 ? `(${annotations.length})` : ''}</strong>
        <span className="ap-count">{open.length} 待处理 · {done.length} 已完成</span>
      </div>
        <div className="ap-body">
          {annotations.length > 0 && (
            <div className="ap-batch-ops">
              <button onClick={() => void copyAllAnnotations()} title="复制当前文档全部标注（整体发给 agent）">
                ⧉ 复制全部标注
              </button>
              <button onClick={() => void copyAnnFileAddress()} title="复制标注库文件地址">
                ▤ 标注库地址
              </button>
            </div>
          )}
          {composeQuote && (
            <div className="ap-compose">
              <div className="ap-quote" title={composeQuote.quote}>
                “{composeQuote.quote.length > 90 ? composeQuote.quote.slice(0, 90) + '…' : composeQuote.quote}”
              </div>
              <div className="ap-kinds">
                {(['note', 'tag'] as const).map((k) => (
                  <button key={k} className={kind === k ? 'active' : ''} onClick={() => setKind(k)} title={ANNOTATION_KIND_LABELS[k]}>
                    <span className="ap-kind-ico" aria-hidden="true">{KIND_ICONS[k]}</span>
                    <span className="ap-kind-text">{ANNOTATION_KIND_LABELS[k]}</span>
                  </button>
                ))}
              </div>
              {kind === 'tag' && knownTags.length > 0 && (
                <div className="ap-tags">
                  {knownTags.map((t) => (
                    <button
                      key={t}
                      className="ap-tag-chip"
                      title="点击用该批注标注选中文字"
                      onClick={() => {
                        void createAnnotation(t, 'tag')
                        setDraft('')
                      }}
                    >
                      {t}
                    </button>
                  ))}
                </div>
              )}
              <textarea
                autoFocus
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                aria-label={kind === 'tag' ? '批注名称' : '笔记内容'}
                placeholder={kind === 'tag' ? '批注名称' : '写下笔记…'}
                spellCheck={false}
                rows={3}
              />
              <div className="ap-compose-ops">
                <button
                  className="btn-primary sm"
                  disabled={!draft.trim()}
                  onClick={() => {
                    void createAnnotation(draft.trim(), kind)
                    setDraft('')
                  }}
                >
                  保存{ANNOTATION_KIND_LABELS[kind]}
                </button>
                <button className="btn-ghost sm" onClick={() => setComposeQuote(null)}>
                  取消
                </button>
              </div>
            </div>
          )}

          <div className="ap-list">
          {annotations.length === 0 && !composeQuote && (
            <div className="ap-empty-state">
              <svg className="ap-empty-icon" viewBox="0 0 48 48" width="46" height="46" aria-hidden="true">
                <path
                  d="M13 8h22a7 7 0 0 1 7 7v12a7 7 0 0 1-7 7H24l-8 7v-7h-3a7 7 0 0 1-7-7V15a7 7 0 0 1 7-7Z"
                  fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinejoin="round"
                />
                <path d="M16 17.5h16M16 24.5h9" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
              </svg>
              <div className="ap-empty-title">还没有笔记或批注</div>
              <div className="ap-empty-desc">选中正文或源码中的文字，点击弹出的「添加批注」，即可创建笔记或批注：</div>
              <div className="ap-empty-kinds">
                <span className="ap-kind note"><span className="ap-kind-ico" aria-hidden="true">📝</span><span className="ap-kind-text">笔记</span></span>
                <span className="ap-kind tag"><span className="ap-kind-ico" aria-hidden="true">🏷</span><span className="ap-kind-text">批注</span></span>
              </div>
              <div className="ap-empty-tip">笔记与批注保存在项目 .timber/annotations.json，可复制批注地址交给 agent 执行</div>
            </div>
          )}
        {annotations.map((a) => {
          const note = kindOf(a) === 'note'
          return (
          <div
            key={a.id}
            className={`ap-card ${note ? 'note' : a.status} ${locating === a.id ? 'locating' : ''}`}
            id={`ap-${a.id}`}
          >
            <div className="ap-card-quote" title={a.quote}>
              “{a.quote.length > 70 ? a.quote.slice(0, 70) + '…' : a.quote}”
            </div>
            {editing?.id === a.id ? (
              <div className="ap-edit">
                <textarea
                  autoFocus
                  rows={3}
                  value={editing.text}
                  onChange={(e) => setEditing({ id: a.id, text: e.target.value })}
                  spellCheck={false}
                />
                <div className="ap-card-ops">
                  <button
                    disabled={!editing.text.trim()}
                    onClick={() => {
                      void editAnnotation(a, editing.text.trim())
                      setEditing(null)
                    }}
                    title="保存修改"
                  >
                    <OpIcon name="done" /> 保存
                  </button>
                  <button onClick={() => setEditing(null)} title="放弃修改">
                    取消
                  </button>
                </div>
              </div>
            ) : (
              <div className="ap-card-text">{a.text}</div>
            )}
            <div className="ap-card-meta">
              <span className={`ap-kind ${kindOf(a)}`}>
                <span className="ap-kind-ico" aria-hidden="true">{KIND_ICONS[kindOf(a)]}</span>
                <span className="ap-kind-text">{ANNOTATION_KIND_LABELS[kindOf(a)]}</span>
              </span>
              {!note && <span className={`ap-status ${a.status}`}>{a.status === 'open' ? '待处理' : '已完成'}</span>}
              <span className="ap-time">{fmtTime(a.updatedAt)}</span>
            </div>
            {editing?.id !== a.id && (
              <div className="ap-card-ops" role="group" aria-label="批注操作">
                <button onClick={() => locate(a)} title="定位" aria-label="定位">
                  <OpIcon name="locate" />
                </button>
                <button onClick={() => void copyAnnAddress(a)} title="地址" aria-label="地址">
                  <OpIcon name="address" />
                </button>
                <button
                  onClick={() => setEditing({ id: a.id, text: a.text })}
                  title={note ? '编辑笔记' : '编辑批注'}
                  aria-label={note ? '编辑笔记' : '编辑批注'}
                >
                  <OpIcon name="note" />
                </button>
                {!note && (
                  <button
                    onClick={() => void setAnnStatus(a, a.status === 'open' ? 'done' : 'open')}
                    title={a.status === 'open' ? '完成' : '重开'}
                    aria-label={a.status === 'open' ? '完成' : '重开'}
                  >
                    <OpIcon name={a.status === 'open' ? 'done' : 'reopen'} />
                  </button>
                )}
                <button
                  className="danger"
                  onClick={async () => {
                    if (await askConfirm(note ? '删除这条笔记？' : '删除这条批注？')) void deleteAnnotation(a)
                  }}
                  title="删除"
                  aria-label="删除"
                >
                  <OpIcon name="trash" />
                </button>
              </div>
            )}
          </div>
          )
        })}
          </div>
        </div>
    </aside>
  )
}
