import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { RemoteConfig } from '@shared/types'
import { fsList } from '../utils/remote'
import { IconChevronRight, IconClose, IconFolder, IconSearch } from './icons'

interface Listing {
  path: string
  parent: string
  home: string
  roots: string[]
  folders: { name: string; path: string; hasDocs?: boolean }[]
  truncated?: boolean
}

interface PickerProps {
  kind: 'folder' | 'save'
  defaultName?: string
  extension?: string
  initialDirectory?: string
  remote?: RemoteConfig
  confirmLabel?: string
  submitting?: boolean
  onFinish: (path: string | null) => void
}

type Visit = { path: string; top: number; filter: string }

function NavArrow({ direction }: { direction: 'back' | 'forward' | 'up' }) {
  return <svg width="16" height="16" viewBox="0 0 20 20" aria-hidden="true" fill="none" stroke="currentColor"
    strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
    <path d="M3 10h14m-6-6 6 6-6 6" transform={'rotate(' + ({ back: 180, forward: 0, up: -90 })[direction] + ' 10 10)'} />
  </svg>
}

export default function PathPicker({ kind, defaultName = '', extension = '.pdf', initialDirectory, remote, onFinish, confirmLabel, submitting = false }: PickerProps) {
  const [listing, setListing] = useState<Listing | null>(null)
  const [directory, setDirectory] = useState(initialDirectory ?? '')
  const [name, setName] = useState(defaultName)
  const [filter, setFilter] = useState('')
  const [hidden, setHidden] = useState(false)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const busy = loading || submitting
  const seq = useRef(0)
  const list = useRef<HTMLDivElement>(null)
  const address = useRef<HTMLInputElement>(null)
  const visits = useRef<Visit[]>([])
  const current = useRef(-1)

  const read = useCallback(async (path: string | undefined, all: boolean): Promise<Listing> => {
    if (!remote) return window.timber!.browseLocal(path, all)
    const result = await fsList(remote, path ?? '', all)
    return { ...result, folders: result.entries, roots: result.sep === '/' ? ['/'] : [] }
  }, [remote])

  const load = useCallback(async (path?: string, index?: number, all = false): Promise<void> => {
    const id = ++seq.current
    setLoading(true)
    setError('')
    try {
      const result = await read(path, all)
      if (seq.current !== id) return
      const stack = visits.current
      if (index !== undefined) current.current = index
      else if (stack[current.current]?.path !== result.path) {
        stack.splice(current.current + 1, Infinity, { path: result.path, filter: '', top: 0 })
        current.current = stack.length - 1
      }
      setFilter(stack[current.current].filter)
      setHidden(all)
      setDirectory(result.path)
      setListing(result)
    } catch (cause) {
      if (id === seq.current) setError(cause instanceof Error ? cause.message.replace(/^Error invoking remote method .*?: Error: /, '') : String(cause))
    } finally {
      if (id === seq.current) setLoading(false)
    }
  }, [read])

  useEffect(() => {
    void load(initialDirectory)
    return () => { ++seq.current }
  }, [load, initialDirectory])
  useLayoutEffect(() => {
    if (listing && list.current) list.current.scrollTop = visits.current[current.current]?.top ?? 0
  }, [listing])
  useEffect(() => {
    const el = list.current
    if (!el) return
    const onWheel = (e: WheelEvent): void => {
      if (e.ctrlKey || e.shiftKey || !e.deltaY || !e.cancelable) return
      // Keep fine touchpad motion native. Dampen coarse wheel steps only inside this list.
      if (e.deltaMode === WheelEvent.DOM_DELTA_PIXEL && Math.abs(e.deltaY) < 32) return
      const unit = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? 20 : e.deltaMode === WheelEvent.DOM_DELTA_PAGE ? el.clientHeight : 1
      e.preventDefault()
      el.scrollTop += e.deltaY * unit * 0.65
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  const navigate = (path?: string, index?: number, all = hidden): void => {
    if (busy) return
    const visit = visits.current[current.current]
    if (visit) { visit.top = list.current?.scrollTop ?? 0; visit.filter = filter }
    void load(path, index, all)
  }
  const step = (delta: number): void => {
    const index = current.current + delta
    const visit = visits.current[index]
    if (visit) navigate(visit.path, index)
  }
  const submit = async (): Promise<void> => {
    if (busy || !directory.trim()) return
    const id = ++seq.current
    setLoading(true)
    setError('')
    try {
      const filename = name.trim()
      if (kind === 'save' && (!filename || /[\\/:*?"<>|]/.test(filename) || /[. ]$/.test(filename) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(filename))) {
        throw new Error('请输入有效的 ' + extension.slice(1).toUpperCase() + ' 文件名')
      }
      const { path } = directory === listing?.path ? listing : await read(directory.trim(), hidden)
      if (id !== seq.current) return
      if (kind === 'folder') { onFinish(path); return }
      const sep = /[\\/]$/.test(path) ? '' : path.includes('\\') ? '\\' : '/'
      onFinish(path + sep + (filename.toLowerCase().endsWith(extension) ? filename : filename + extension))
    } catch (cause) {
      if (id === seq.current) setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (id === seq.current) setLoading(false)
    }
  }

  const query = filter.trim().toLowerCase()
  const folders = (listing?.folders ?? []).filter((folder) => !query || folder.name.toLowerCase().includes(query))
  const count = listing ? (query ? folders.length + ' / ' : '') + listing.folders.length + (listing.truncated ? '+' : '') : '—'
  const changeFilter = (text: string): void => {
    setFilter(text)
    if (list.current) list.current.scrollTop = 0
  }
  return <div className="local-path-picker" onKeyDown={(event) => {
    if (event.altKey && ['ArrowLeft', 'ArrowRight', 'ArrowUp'].includes(event.key)) {
      event.preventDefault()
      if (event.key === 'ArrowUp') { if (listing?.parent) navigate(listing.parent) }
      else step(event.key === 'ArrowLeft' ? -1 : 1)
    } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'l') {
      event.preventDefault()
      address.current?.select()
    } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
      event.preventDefault()
      event.stopPropagation()
      event.currentTarget.querySelector<HTMLInputElement>('.path-filter input')?.select()
    }
  }}>
    <form onSubmit={(e) => { e.preventDefault(); if (directory.trim()) navigate(directory.trim()) }} className="path-address">
      <button type="button" aria-label="后退" title="后退" disabled={busy || current.current <= 0} onClick={() => step(-1)}><NavArrow direction="back" /></button>
      <button type="button" aria-label="前进" title="前进" disabled={busy || current.current + 1 >= visits.current.length} onClick={() => step(1)}><NavArrow direction="forward" /></button>
      <button type="button" className="path-up" aria-label="上级目录" title="上级目录" disabled={busy || !listing?.parent || listing.path === listing.parent} onClick={() => navigate(listing?.parent)}><NavArrow direction="up" /></button>
      <div className="path-address-field">
        <input ref={address} aria-label="目录路径" spellCheck={false} value={directory} readOnly={busy}
          onChange={(e) => { setDirectory(e.target.value); setError('') }} placeholder="输入或粘贴目录路径" />
        <button type="submit" className="path-go" disabled={busy || !directory.trim()}>前往</button>
      </div>
    </form>
    <div className="path-shortcuts" aria-label="快速位置">
      <button className="path-shortcut" disabled={busy} onClick={() => navigate(listing?.home)}>
        <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden="true"><path d="M2 9 10 2l8 7v8h-6v-5H8v5H2Z" /></svg>主目录
      </button>
      {listing?.roots.map((root) => <button className="path-shortcut" key={root} disabled={busy} onClick={() => navigate(root)}>{root}</button>)}
      <label className="path-hidden"><input type="checkbox" checked={hidden} disabled={busy}
        onChange={(e) => navigate(listing?.path, undefined, e.target.checked)} />显示隐藏目录</label>
    </div>
    <div className="path-folders" aria-label="文件夹" aria-busy={busy}>
      <div className="path-list-head">
        <span>子文件夹 <span className="path-selection-meta">{count}</span></span>
        <div className="path-filter"><IconSearch size={14} />
          <input aria-label="筛选子文件夹" placeholder="筛选文件夹" spellCheck={false} value={filter} onChange={(e) => changeFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && filter && !e.nativeEvent.isComposing) { e.stopPropagation(); changeFilter('') }
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && folders.length === 1) navigate(folders[0].path)
            }} />
          {filter && <button type="button" aria-label="清空筛选" onClick={() => changeFilter('')}><IconClose size={12} /></button>}
        </div>
      </div>
      <div className="path-folder-list" ref={list}>
        {folders.map((folder) => <button type="button" className="path-folder" key={folder.path} disabled={busy}
          onClick={() => navigate(folder.path)} title={folder.path}>
          <span className="path-folder-icon"><IconFolder size={17} /></span><span className="path-folder-name">{folder.name}</span>
          {folder.hasDocs && <span className="path-folder-badge">含文档</span>}
          <span className="path-folder-arrow"><IconChevronRight /></span>
        </button>)}
        {!folders.length && <p className="path-list-empty">{loading ? '正在读取目录…' : query ? '没有匹配的文件夹' : listing ? '此目录没有子文件夹' : '输入目录路径或选择快速位置'}</p>}
        {listing?.truncated && <p className="path-list-empty">仅显示前 {listing.folders.length} 项，可直接输入完整路径。</p>}
      </div>
    </div>
    {kind === 'save' && <label className="path-filename">文件名<input aria-label={extension.slice(1).toUpperCase() + ' 文件名'} value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void submit() } }} /></label>}
    {error && <p role="alert" className="path-error">{error}</p>}
    <div className="app-dialog-actions">
      {kind === 'folder' && <div className="path-selection">
        <IconFolder size={15} /><span className="path-selection-path" title={directory}>{loading ? '读取中…' : directory || '尚未选择目录'}</span>
      </div>}
      <button type="button" data-cancel className="btn-ghost" disabled={submitting} onClick={() => onFinish(null)}>取消</button>
      <button type="button" className="btn-primary" disabled={busy || !directory.trim()} onClick={() => void submit()}>{submitting ? '正在添加…' : confirmLabel ?? (kind === 'folder' ? '选择此目录' : '保存')}</button>
    </div>
  </div>
}
