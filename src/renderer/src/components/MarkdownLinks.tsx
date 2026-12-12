import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { editorLinkAt, type Muya } from '@muyajs/core'
import { useStore } from '../store'
import { scrollToEl } from '../utils/scroll'
import { IconChevronDown, IconCopy } from './icons'
import './MarkdownLinks.css'

type Link = NonNullable<ReturnType<typeof editorLinkAt>>
type Panel = 'tools' | 'views' | 'menu' | 'context' | 'edit'
type Popup = { link: Link; panel: Panel; at?: { x: number; y: number } }
const views = { title: '标题视图', card: '卡片视图', preview: '预览视图' } as const
type LinkView = keyof typeof views
const viewSuffix = /<!--timber-link:(card|preview)-->$/
const web = (href: string): boolean => /^https?:\/\//i.test(href) && URL.canParse(href)

function sectionTarget(root: HTMLElement, href: string, editor?: Muya): HTMLElement | undefined {
  let key = href.slice(1)
  try { key = decodeURIComponent(key) } catch { /* Literal percent sign in a heading. */ }
  const anchor = [...root.querySelectorAll<HTMLElement>('[id], a[name]')].find(el => el.id === key || el.getAttribute('name') === key)
  if (anchor) return anchor.getClientRects().length ? anchor : anchor.parentElement ?? anchor
  if (!editor) return
  const normalize = (text: string) => text.trim().normalize('NFC').replace(/\s+/g, ' ').toLowerCase()
  const label = normalize(key)
  const toc = editor.getTOC()
  let index = toc.findIndex(item => normalize(item.content) === label)
  if (index < 0) index = toc.findIndex(item => item.slug === key || item.githubSlug === label)
  return root.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6')[index]
}

export function followMarkdownLink(root: HTMLElement, href: string, system: boolean, openFile: (href: string) => void, editor?: Muya) {
  const state = useStore.getState()
  if (href.startsWith('#')) {
    const target = sectionTarget(root, href, editor)
    if (!target) return state.toast('info', `未找到章节「${href.slice(1)}」`)
    editor?.revealElement(target)
    scrollToEl(target)
    target.animate([{ backgroundColor: 'var(--accent-soft)' }, { backgroundColor: 'transparent' }], { duration: 1250 })
  } else if (web(href)) {
    if (!system) state.openExtPage(href)
    else if (window.timber) void window.timber.openInSystemBrowser(href)
    else window.open(href, '_blank', 'noopener,noreferrer')
  } else {
    openFile(href)
  }
}

function linkSource(link: Link, text: string, href: string, view: LinkView): string {
  const tail = view === 'title' ? '' : `<!--timber-link:${view}-->`
  const raw = link.raw.replace(viewSuffix, '')
  if (href === link.href && text === link.text && (raw.startsWith('[[') || /^\[.+\]\(/.test(raw))) return raw + tail
  if (href.startsWith('#') && link.raw.startsWith('[[')) {
    const pipe = link.element.closest('td,th') ? '\\|' : '|'
    return `[[${href}${text === href.slice(1) ? '' : pipe + text}]]` + tail
  }
  const label = text.replace(/[\\\[\]]/g, '\\$&')
  const url = href.replace(/ /g, '%20').replace(/\(/g, '%28').replace(/\)/g, '%29')
  const title = link.element.title ? ' "' + link.element.title.replace(/["\\]/g, '\\$&') + '"' : ''
  return `[${label}](${url}${title})` + tail
}

async function copyLink(link: Link, kind: 'text' | 'link' | 'url') {
  const state = useStore.getState()
  try {
    if (kind === 'link' && navigator.clipboard.write && typeof ClipboardItem !== 'undefined') {
      const anchor = document.createElement('a')
      anchor.setAttribute('href', link.href)
      anchor.textContent = link.text
      await navigator.clipboard.write([new ClipboardItem({
        'text/plain': new Blob([link.href], { type: 'text/plain' }),
        'text/html': new Blob([anchor.outerHTML], { type: 'text/html' })
      })])
    } else await navigator.clipboard.writeText(kind === 'text' ? link.text : link.href)
    state.toast('info', '已复制')
  } catch { state.toast('err', '无法写入剪贴板') }
}

const icons = {
  edit: 'm4 16-1 5 5-1L21 7l-4-4L4 16Zm10-10 4 4',
  unlink: 'm9 15-2 2a4 4 0 0 1-6-6l4-4a4 4 0 0 1 6 0m4 2 2-2a4 4 0 0 1 6 6l-4 4a4 4 0 0 1-6 0M4 2l16 20',
  link: 'm9 15 6-6m-5 0 4-4a4 4 0 0 1 6 6l-3 3M14 15l-4 4a4 4 0 0 1-6-6l3-3',
  menu: 'M4 6h16M4 12h16M4 18h16',
  open: 'M3 4h18v16H3zM3 9h18M6 6.5h.1m3 0h.1',
  external: 'M13 4h7v7m0-7L9 15M9 5H4v15h15v-5',
  title: 'M4 8V4h16v4M12 4v16M8 20h8',
  card: 'M3 5h18v14H3zM7 10h10M7 14h6',
  preview: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12Zm13 0a3 3 0 1 1-6 0 3 3 0 0 1 6 0',
  jump: 'M5 5v11h14m-5-5 5 5-5 5'
}
function Glyph({ name }: { name: keyof typeof icons }) {
  return <svg width="16" height="16" viewBox="0 0 24 24" stroke="currentColor" fill="none" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={icons[name]} /></svg>
}

// A preview is loaded only after a user gesture. Opening an untrusted document
// cannot create network requests just by including a display marker.
function LinkPreviews({ editor, allowed }: { editor: Muya; allowed: Set<string> }) {
  const [frames, setFrames] = useState<{ node: HTMLElement; href: string }[]>([])
  useEffect(() => {
    const refresh = () => {
      const next: typeof frames = []
      for (const node of editor.domNode.querySelectorAll<HTMLElement>('.mu-link > .timber-link-preview')) {
        const link = editorLinkAt(node)
        if (!link) continue
        if (web(link.href)) {
          if (allowed.has(link.href)) {
            node.removeAttribute('data-message')
            next.push({ node, href: link.href })
          } else node.dataset.message = '点击加载网页预览'
        } else if (link.href.startsWith('#')) {
          const heading = sectionTarget(editor.domNode, link.href, editor)
          node.dataset.message = heading ? (heading.nextElementSibling?.textContent?.trim().slice(0, 200) || link.href.slice(1)) : '未找到对应章节'
        }
      }
      setFrames(prev => prev.length === next.length && prev.every((frame, i) => frame.node === next[i].node && frame.href === next[i].href) ? prev : next)
    }
    refresh()
    window.addEventListener('markdown-rendered', refresh)
    return () => window.removeEventListener('markdown-rendered', refresh)
  }, [editor, allowed])
  return <>{frames.map(({ node, href }, i) => createPortal(window.timber
    ? <webview src={href} partition="timber-markdown-preview" />
    : <iframe src={href} title="链接预览" sandbox="" />, node, String(i)))}</>
}

export function MarkdownLinks({ editor, openFile }: { editor: Muya; openFile: (href: string) => void }) {
  const [popup, setPopup] = useState<Popup | null>(null)
  const [allowed, setAllowed] = useState(() => new Set<string>())
  const [label, setLabel] = useState('')
  const [address, setAddress] = useState('')
  const [error, setError] = useState('')
  const box = useRef<HTMLDivElement>(null)
  const timer = useRef<number>()
  const hold = () => window.clearTimeout(timer.current)
  const dismiss = () => {
    hold()
    timer.current = window.setTimeout(() => setPopup(current => current?.panel === 'tools' ? null : current), 260)
  }
  useEffect(() => {
    const root = editor.domNode.parentElement!
    const close = () => setPopup(null)
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close()
      if (e.key === 'Enter' && e.target instanceof Element && e.target.matches('[role="link"],a[href]')) {
        const link = editorLinkAt(e.target)
        if (!link || !editor.domNode.contains(link.element)) return
        e.preventDefault()
        e.stopPropagation()
        close()
        followMarkdownLink(editor.domNode, link.href, e.ctrlKey || e.metaKey, openFile, editor)
      }
    }
    const over = (event: MouseEvent) => {
      if (event.buttons) return
      const link = editorLinkAt(event.target)
      if (!link || !editor.domNode.contains(link.element)) return
      hold()
      setPopup(current => current && (current.panel !== 'tools' || current.link.element === link.element)
        ? current : { link, panel: 'tools' })
    }
    const outside = (event: Event) => {
      if (event.target instanceof Node && !box.current?.contains(event.target)) close()
    }
    const context = (event: MouseEvent) => {
      const link = editorLinkAt(event.target)
      if (!link || !editor.domNode.contains(link.element) || editor.editor.selection.table.hasSelection) return
      event.preventDefault()
      event.stopPropagation()
      hold()
      setPopup({ link, panel: 'context', at: { x: event.clientX, y: event.clientY } })
    }
    let start: { x: number; y: number } | null = null
    const down = (event: MouseEvent) => { start = { x: event.clientX, y: event.clientY } }
    const click = (event: MouseEvent) => {
      if (event.button !== 0 || event.shiftKey || event.altKey) return
      const link = editorLinkAt(event.target)
      if (!link || !editor.domNode.contains(link.element)) return
      event.preventDefault()
      event.stopPropagation()
      close()
      if (event.detail > 0 && start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 4 && !getSelection()?.isCollapsed) return
      if (event.target instanceof Element && event.target.closest('.timber-link-preview[data-message]') &&
          web(link.href) && !event.ctrlKey && !event.metaKey) {
        setAllowed(prev => new Set(prev).add(link.href))
        return
      }
      followMarkdownLink(editor.domNode, link.href, event.ctrlKey || event.metaKey, openFile, editor)
    }
    const out = (event: MouseEvent) => {
      if (event.target instanceof Element && event.target.closest('.mu-link, a[href]')) dismiss()
    }
    root.addEventListener('mouseover', over)
    root.addEventListener('mouseout', out)
    root.addEventListener('mousedown', down, true)
    root.addEventListener('click', click, true)
    root.addEventListener('contextmenu', context, true)
    document.addEventListener('keydown', escape, true)
    document.addEventListener('pointerdown', outside, true)
    window.addEventListener('resize', close)
    return () => {
      hold()
      root.removeEventListener('mouseover', over)
      root.removeEventListener('mouseout', out)
      root.removeEventListener('mousedown', down, true)
      root.removeEventListener('click', click, true)
      root.removeEventListener('contextmenu', context, true)
      document.removeEventListener('keydown', escape, true)
      document.removeEventListener('pointerdown', outside, true)
      window.removeEventListener('resize', close)
    }
  }, [editor, openFile])

  useLayoutEffect(() => {
    if (!popup || !box.current) return
    const node = box.current
    const scroller = editor.domNode.closest('.reader-body')
    const position = () => {
      const anchor = popup.link.element.getBoundingClientRect()
      const bounds = scroller?.getBoundingClientRect()
      if (!popup.link.element.isConnected || (bounds && (anchor.bottom < bounds.top || anchor.top > bounds.bottom))) {
        setPopup(null)
        return
      }
      const height = node.offsetHeight
      const y = popup.at?.y ?? anchor.bottom + 6
      const x = popup.at?.x ?? anchor.left
      const above = (popup.at?.y ?? anchor.top) - height - 6
      node.style.left = Math.max(8, Math.min(x, innerWidth - node.offsetWidth - 8)) + 'px'
      node.style.top = Math.max(8, y + height < innerHeight - 8 ? y : above >= 8 ? above : innerHeight - height - 8) + 'px'
    }
    position()
    scroller?.addEventListener('scroll', position)
    return () => scroller?.removeEventListener('scroll', position)
  }, [editor, popup, error])

  const previews = <LinkPreviews editor={editor} allowed={allowed} />
  if (!popup) return previews
  const { link, panel } = popup
  const external = web(link.href)
  const chapter = link.href.startsWith('#')
  const editable = link.editable && !editor.isReadOnly
  const view = (link.element.dataset.linkView || 'title') as LinkView
  const openText = chapter ? '跳转章节' : external ? '打开内部浏览器' : '打开文件'
  const close = () => setPopup(null)
  const toggle = (name: Panel) => setPopup({ link, panel: panel === name ? 'tools' : name })
  const open = (system = false) => { close(); followMarkdownLink(editor.domNode, link.href, system, openFile, editor) }
  const copy = (kind: 'text' | 'link' | 'url') => { close(); void copyLink(link, kind) }
  const replace = (source: string) => {
    if (!link.replace(source)) useStore.getState().toast('info', '链接已变化，请重新选择')
    close()
  }
  const changeView = (next: LinkView) => {
    if (next === 'preview' && external) setAllowed(prev => new Set(prev).add(link.href))
    if (view === next) return close()
    replace(linkSource(link, link.text, link.href, next))
  }
  const edit = () => {
    setLabel(link.text)
    setAddress(link.href)
    setError('')
    toggle('edit')
  }
  const save = () => {
    const text = label.trim()
    const href = address.trim()
    if (!text || !href || /[<>\r\n]/.test(href)) return setError('请填写显示文字和有效的地址')
    if (href.startsWith('#')) {
      if (!href.slice(1).trim() || /[\[\]|]/.test(text + href)) return setError('请输入有效的章节名和显示文字')
    } else if (!web(href) && (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('//'))) {
      return setError('支持网页地址、#章节名和项目内的相对路径')
    }
    replace(linkSource(link, text, href, web(href) || href.startsWith('#') ? view : 'title'))
  }
  const unlink = () => {
    // A bare URL would immediately auto-link again if reinserted literally.
    const text = link.text.replace(/^(https?)(:)(?=\/\/)/i, '$1&#58;').replace(/^www\./i, 'www&#46;')
    replace(text)
  }
  return <>{previews}{createPortal(
    <div className="md-link-popup" ref={box} onMouseEnter={hold} onMouseLeave={dismiss}
      onMouseDown={event => { if (panel !== 'edit') event.preventDefault() }}>
      {panel === 'edit' ? (
        <form className="md-link-edit" onSubmit={event => { event.preventDefault(); save() }}>
          <label>显示文字<input autoFocus value={label} onChange={event => setLabel(event.target.value)} /></label>
          <label>{chapter ? '章节' : '链接地址'}<input placeholder="https://… 或 #章节名" value={address} onChange={event => setAddress(event.target.value)} /></label>
          {error && <span role="alert">{error}</span>}
          <div><button type="button" className="btn-ghost sm" onClick={close}>取消</button><button type="submit" className="btn-primary sm">保存</button></div>
        </form>
      ) : panel !== 'context' && (
        <div className="md-link-tools" role="toolbar" aria-label="链接操作">
          <button className="md-link-url" aria-label={openText} onClick={() => open()}><span>{link.href}</span></button>
          {editable && <><button aria-label="编辑链接" title="编辑链接" onClick={edit}><Glyph name="edit" /></button>
            <button aria-label="取消链接" title="取消链接" onClick={unlink}><Glyph name="unlink" /></button></>}
          {editable && (external || chapter) && <><i /><button aria-expanded={panel === 'views'} aria-label="链接视图" onClick={() => toggle('views')}>
            <Glyph name={view === 'title' ? 'link' : view} />{view === 'title' ? '链接视图' : views[view]}<IconChevronDown /></button></>}
          <i /><button aria-label="更多链接操作" aria-expanded={panel === 'menu'} onClick={() => toggle('menu')}><Glyph name="menu" /></button>
        </div>
      )}
      {panel === 'views' && <div className="md-link-menu" role="menu">
        {(Object.keys(views) as LinkView[]).map(key => <button key={key} role="menuitemradio" aria-label={views[key]} aria-checked={key === view} onClick={() => changeView(key)}>
          <Glyph name={key} />{views[key]}{key === view && <span>✓</span>}</button>)}
      </div>}
      {(panel === 'menu' || panel === 'context') && <div className="md-link-menu" role="menu">
        {panel === 'menu' && <button onClick={() => copy('text')}><IconCopy />复制</button>}
        <button onClick={() => copy('link')}><Glyph name="link" />复制链接</button>
        {panel === 'context' && external && <button onClick={() => copy('url')}><IconCopy />复制原始网页链接</button>}
        {panel === 'menu' && <><hr /><button onClick={() => open()}><Glyph name={chapter ? 'jump' : 'open'} />{openText}</button>
          {external && <button onClick={() => open(true)}><Glyph name="external" />打开系统浏览器</button>}</>}
      </div>}
    </div>, document.body)}</>
}
