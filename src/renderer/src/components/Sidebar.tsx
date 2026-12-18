import { askConfirm, askInput } from '../utils/dialogs'
import { memo, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { CODE_EXTS, activeWorkspaceRevision, apiFor, isDocumentTabPath, useStore } from '../store'
import { DOC_FORMAT_GROUPS } from '@shared/types'
import type { DocNode, Project, RemoteConfig, SearchResponse } from '@shared/types'
import Chevron from './Chevron'
import type { MenuItem } from './ContextMenu'
import { ResourceContextMenu } from './ResourceScript'
import GitPanel from './GitPanel'
import WorkspaceRevisionControl from './WorkspaceRevisionControl'
import { HistoryList } from './HistoryView'
import { IconClose, IconFolder, IconPagePreview, IconPin, IconPlus, IconRemote } from './icons'
import { markdownExportItems } from './markdownExportItems'
import { filterDocsForProject, filterKeyForProject } from '../utils/settings'
import { useResourceTree } from '../utils/useResourceTree'
import { clearRecentFiles, recentFiles, removeRecentFile } from '../utils/local-store'
import {
  blockPath,
  blockedPaths,
  hiddenProjectIds,
  hideProject,
  projectAlias,
  setProjectAlias,
  unblockPath,
  unhideProject
} from '../utils/local-store'
import './SidebarResourceTree.css'
import { sortProjectActivity } from '../utils/projectActivity'

/** 目录展开状态按项目保留，路径同名时也不会串到另一个项目。 */
const expandedDirectories = new Map<string, ReadonlySet<string>>()
const emptyExpanded = new Set<string>()
const emptyBlocks = new Set<string>()
const directoryPageSize = 200
type ResourceDirectories = ReturnType<typeof useResourceTree>['directories']

function parentPaths(path: string): string[] {
  const parts = path.split('/').slice(0, -1)
  return parts.map((_, i) => parts.slice(0, i + 1).join('/'))
}

/** 拖拽中的源节点（HTML5 DnD 事件里不便传结构，用模块级变量交接） */
let dragNode: DocNode | null = null

/** 校验文件/目录名：非空且不含 Windows 保留字符 */
function validName(name: string): boolean {
  return name !== '' && name !== '.' && name !== '..' && !/[\\/:*?"<>|]/.test(name) && !name.startsWith('.')
}

/** 拼接项目内相对路径（parent 为空表示根） */
function joinPath(parent: string, name: string): string {
  return parent ? `${parent}/${name}` : name
}

function isPathBlocked(blocks: ReadonlySet<string>, path: string): boolean {
  if (!blocks.size) return false
  let prefix = path
  while (prefix) {
    if (blocks.has(prefix)) return true
    const slash = prefix.lastIndexOf('/')
    if (slash < 0) return false
    prefix = prefix.slice(0, slash)
  }
  return false
}

type TreeTab = 'docs' | 'recent' | 'git'

const remotePathKey = (path: string): string => path.replace(/\\/g, '/').replace(/\/+$/, '')

const EXT_ICONS: Record<string, string> = {
  '.md': 'MD', '.markdown': 'MD', '.mdown': 'MD', '.mkd': 'MD', '.mdx': 'MD', '.docx': 'W',
  '.html': '<>', '.htm': '<>', '.xml': '<>', '.vue': 'V', '.svelte': 'S', '.astro': 'A',
  '.js': 'JS', '.jsx': 'JS', '.mjs': 'JS', '.cjs': 'JS', '.ts': 'TS', '.tsx': 'TS',
  '.py': 'Py', '.pyi': 'Py', '.go': 'Go', '.rs': 'Rs', '.java': 'J', '.kt': 'Kt', '.kts': 'Kt',
  '.c': 'C', '.h': 'C', '.cc': 'C+', '.cp': 'C+', '.cpp': 'C+', '.cxx': 'C+', '.c++': 'C+',
  '.hpp': 'C+', '.hh': 'C+', '.hxx': 'C+', '.h++': 'C+', '.ipp': 'C+', '.inl': 'C+', '.tpp': 'C+', '.txx': 'C+',
  '.cu': 'CU', '.cuh': 'CU', '.m': 'M', '.mm': 'M+', '.cmake': 'CM', '.mk': 'MK',
  '.rb': 'Rb', '.php': 'PHP', '.swift': 'Sw', '.dart': 'D', '.scala': 'Sc', '.clj': 'Cl',
  '.ex': 'Ex', '.exs': 'Ex', '.lua': 'Lu', '.pl': 'Pl', '.r': 'R',
  '.css': '#', '.scss': '#', '.sass': '#', '.less': '#',
  '.json': '{}', '.jsonl': '{}', '.yaml': 'Y', '.yml': 'Y', '.toml': 'T',
  '.ini': '≡', '.cfg': '≡', '.conf': '≡', '.env': '≡', '.properties': '≡',
  '.csv': 'CSV', '.tsv': 'TSV', '.sql': 'DB', '.graphql': 'GQ', '.gql': 'GQ', '.proto': 'P',
  '.sh': '>_', '.bash': '>_', '.zsh': '>_', '.ps1': '>_', '.bat': '>_', '.cmd': '>_',
  '.png': '▧', '.jpg': '▧', '.jpeg': '▧', '.gif': '▧', '.svg': '▧', '.webp': '▧', '.bmp': '▧', '.ico': '▧',
  '.gitignore': 'Git', '.gitattributes': 'Git', '.editorconfig': '≡'
}

function extIcon(ext?: string): string {
  return (ext && EXT_ICONS[ext]) || '≡'
}

function extClass(ext?: string): string {
  if (!ext) return 'ext-txt'
  if (['.md', '.markdown', '.mdown', '.mkd', '.mdx'].includes(ext)) return 'ext-md'
  if (['.html', '.htm', '.xml', '.vue', '.svelte', '.astro'].includes(ext)) return 'ext-html'
  if (['.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp', '.bmp', '.ico'].includes(ext)) return 'ext-image'
  if (['.json', '.jsonl', '.yaml', '.yml', '.toml', '.csv', '.tsv', '.sql'].includes(ext)) return 'ext-data'
  if (['.sh', '.bash', '.zsh', '.ps1', '.bat', '.cmd'].includes(ext)) return 'ext-shell'
  if (['.txt', '.log', '.ini', '.cfg', '.conf', '.env', '.properties', '.editorconfig'].includes(ext)) return 'ext-txt'
  return 'ext-code'
}

/** 内容搜索关键词高亮：大小写不敏感切分文本 */
function highlightMatches(text: string, kw: string): (string | { hit: string })[] {
  const out: (string | { hit: string })[] = []
  const lower = text.toLowerCase()
  const needle = kw.toLowerCase()
  let i = 0
  while (i < text.length) {
    const idx = lower.indexOf(needle, i)
    if (idx < 0) {
      out.push(text.slice(i))
      break
    }
    if (idx > i) out.push(text.slice(i, idx))
    out.push({ hit: text.slice(idx, idx + needle.length) })
    i = idx + needle.length
  }
  return out
}

type TreeEdit =
  | { mode: 'create'; kind: 'file' | 'dir'; dir: string }
  | { mode: 'rename'; node: DocNode }

interface TreeCtx {
  blocked: ReadonlySet<string>
  readOnly?: boolean
  revealedPath?: string
  expanded: ReadonlySet<string>
  directories: ResourceDirectories
  onToggleDirectory(path: string, open: boolean): void
  onLoadDirectory: ReturnType<typeof useResourceTree>['loadDirectory']
  onMenu(e: ReactMouseEvent, node: DocNode, exactBlocked: boolean): void
  /** 拖拽目标高亮的目录路径（null = 无） */
  dropTarget: string | null
  /** 拖拽进入目录（含根：target 为 ''） */
  onDropInto(target: string): void
  onDragOverDir(target: string): void
  onDragLeaveDir(): void
  /** 「＋」新建的目标目录（点击目录行选中，null = 项目根） */
  selectedDir: string | null
  onSelectDir(target: string): void
  edit: TreeEdit | null
  editValue: string
  onEditChange(value: string): void
  onEditSubmit(recoverInvalid?: boolean): Promise<boolean>
  onEditCancel(): void
}

function TreeNameInput({
  value,
  originalName,
  selectStem,
  onChange,
  onSubmit,
  onCancel
}: {
  value: string
  originalName?: string
  selectStem?: boolean
  onChange(value: string): void
  onSubmit(recoverInvalid?: boolean): Promise<boolean>
  onCancel(): void
}) {
  const inputRef = useRef<HTMLInputElement>(null)
  const cancelled = useRef(false)
  const [pending, setPending] = useState(false)

  useEffect(() => {
    const input = inputRef.current
    if (!input) return
    input.focus()
    const dot = selectStem && originalName ? originalName.lastIndexOf('.') : -1
    input.setSelectionRange(0, dot > 0 ? dot : input.value.length)
  }, [originalName, selectStem])

  const submit = (recoverInvalid = false): void => {
    if (pending) return
    setPending(true)
    void onSubmit(recoverInvalid).then((ok) => {
      if (!ok) {
        setPending(false)
        inputRef.current?.focus()
      }
    })
  }

  return (
    <input
      ref={inputRef}
      className="tree-name-input"
      value={value}
      readOnly={pending}
      aria-busy={pending}
      aria-label={originalName ? `重命名 ${originalName}` : '输入新名称'}
      spellCheck={false}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.key === 'Enter') {
          e.preventDefault()
          submit()
        } else if (e.key === 'Escape') {
          e.preventDefault()
          cancelled.current = true
          onCancel()
        }
      }}
      onBlur={() => {
        if (cancelled.current) return
        if (originalName && !validName(value.trim())) {
          cancelled.current = true
          onCancel()
          return
        }
        submit(true)
      }}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.stopPropagation()}
    />
  )
}

function TreeDirectoryStatus({ path, depth, ctx }: { path: string; depth: number; ctx: TreeCtx }) {
  const page = ctx.directories[path]
  const pendingNavigation = useRef<{ offset: number; container: HTMLElement } | null>(null)
  useEffect(() => {
    const navigation = pendingNavigation.current
    if (!navigation || !page || page.loading) return
    pendingNavigation.current = null
    if (page.error || page.offset === navigation.offset) return
    const start = path ? navigation.container : navigation.container.firstElementChild
    start?.scrollIntoView({ block: 'start', inline: 'nearest' })
  }, [page, path])
  const style = { marginInlineStart: 10 + depth * 14 }
  const name = path || '项目根目录'
  if (!page || page.loading && page.children.length === 0) {
    return <div className="resource-tree-detail" style={style} role="status">读取目录中…</div>
  }
  if (page.error) {
    return (
      <div className="resource-tree-detail" style={style} role="status">
        <span title={page.error}>无法读取目录</span>
        <button type="button" onClick={() => void ctx.onLoadDirectory(path, page.offset, true)}>重试</button>
      </div>
    )
  }
  if (!page.offset && page.nextOffset == null) {
    if (page.children.length) return null
    return <div className="resource-tree-detail" style={style}>没有可显示的文件</div>
  }
  const go = (offset: number, event: ReactMouseEvent<HTMLButtonElement>) => {
    const container = event.currentTarget.parentElement?.parentElement
    if (container) pendingNavigation.current = { offset: page.offset, container }
    ctx.onSelectDir(path)
    void ctx.onLoadDirectory(path, offset)
  }
  return (
    <div className="resource-tree-detail resource-tree-pages" style={style} role="group" aria-label={`${name} 分页`}>
      <button type="button" data-resource-tree-page="prev" data-resource-page-directory={path}
        disabled={page.loading || page.offset === 0} onClick={(event) => go(Math.max(0, page.offset - directoryPageSize), event)}>
        上一页
      </button>
      <span aria-live="polite">{page.loading ? '加载中…' : `${page.offset + 1}–${page.offset + page.children.length}${page.total != null ? ` / ${page.total}` : ''}`}</span>
      <button type="button" data-resource-tree-page="next" data-resource-page-directory={path}
        disabled={page.loading || page.nextOffset == null} onClick={(event) => page.nextOffset != null && go(page.nextOffset, event)}>
        下一页
      </button>
    </div>
  )
}

function TreeNode({ node, depth, ctx, nameResult = false }: { node: DocNode; depth: number; ctx: TreeCtx; nameResult?: boolean }) {
  const active = useStore((s) => node.type === 'doc' && s.activeDoc?.path === node.path && !!s.activeDoc?.readOnly === !!ctx.readOnly)
  const open = ctx.expanded.has(node.path)
  const page = node.type === 'dir' ? ctx.directories[node.path] : undefined
  const blocked = isPathBlocked(ctx.blocked, node.path)
  const exactBlocked = ctx.blocked.has(node.path)
  const dragOver = ctx.dropTarget === node.path
  const editing = ctx.edit?.mode === 'rename' && ctx.edit.node.path === node.path

  if (node.type === 'doc') {
    if (editing) {
      return (
        <div className={`tree-doc tree-editing ${active ? 'active' : ''}`} style={{ paddingLeft: 10 + depth * 14 }}>
          <span className={`doc-icon ${extClass(node.ext)}`}>{extIcon(node.ext)}</span>
          <TreeNameInput
            value={ctx.editValue}
            originalName={node.name}
            selectStem
            onChange={ctx.onEditChange}
            onSubmit={ctx.onEditSubmit}
            onCancel={ctx.onEditCancel}
          />
        </div>
      )
    }
    return (
      <button
        className={`tree-doc ${active ? 'active' : ''} ${blocked ? 'blocked' : ''}${nameResult ? ' resource-name-result' : ''}`}
        data-resource-revealed={!nameResult && ctx.revealedPath === node.path ? 'true' : undefined}
        data-resource-name-result={nameResult ? node.path : undefined}
        style={{ paddingLeft: 10 + depth * 14 }}
        draggable={!blocked && !ctx.readOnly}
        onDragStart={(e) => {
          dragNode = node
          e.dataTransfer.effectAllowed = 'move'
          e.dataTransfer.setData('text/plain', node.path)
        }}
        onDragEnd={() => {
          dragNode = null
          ctx.onDragLeaveDir()
        }}
        onClick={() => {
          if (blocked) return
          void useStore.getState().openDoc(node.path)
        }}
        onDoubleClick={() => {
          if (blocked) return
          void useStore.getState().openTab(node.path, { pinned: true })
        }}
        onContextMenu={(e) => ctx.onMenu(e, node, exactBlocked)}
        title={node.path}
      >
        <span className={`doc-icon ${extClass(node.ext)}`}>{extIcon(node.ext)}</span>
        {nameResult ? (
          <span className="resource-name-result-label">
            <span className="doc-name">{node.name}</span>
            {node.path !== node.name && <small>{node.path.slice(0, -(node.name.length + 1))}</small>}
          </span>
        ) : <span className="doc-name">{node.name}</span>}
      </button>
    )
  }

  return (
    <div>
      {editing ? (
        <div className="tree-dir tree-editing" style={{ paddingLeft: 10 + depth * 14 }}>
          <Chevron open={open} />
          <TreeNameInput
            value={ctx.editValue}
            originalName={node.name}
            onChange={ctx.onEditChange}
            onSubmit={ctx.onEditSubmit}
            onCancel={ctx.onEditCancel}
          />
        </div>
      ) : (
        <button
          className={`tree-dir ${blocked ? 'blocked' : ''} ${dragOver ? 'drag-over' : ''} ${ctx.selectedDir === node.path ? 'sel' : ''}`}
          data-resource-directory={node.path}
          aria-expanded={open && !blocked}
          style={{ paddingLeft: 10 + depth * 14 }}
          draggable={!blocked && !ctx.readOnly}
          onDragStart={(e) => {
            dragNode = node
            e.dataTransfer.effectAllowed = 'move'
            e.dataTransfer.setData('text/plain', node.path)
          }}
          onDragEnd={() => {
            dragNode = null
            ctx.onDragLeaveDir()
          }}
          onDragOver={(e) => {
            if (!dragNode || blocked) return
            e.preventDefault()
            e.dataTransfer.dropEffect = 'move'
            ctx.onDragOverDir(node.path)
          }}
          onDragLeave={() => ctx.onDragLeaveDir()}
          onDrop={(e) => {
            e.preventDefault()
            e.stopPropagation()
            ctx.onDropInto(node.path)
          }}
          onClick={() => {
            if (blocked) return
            ctx.onToggleDirectory(node.path, !open)
            ctx.onSelectDir(node.path)
          }}
          onContextMenu={(e) => ctx.onMenu(e, node, exactBlocked)}
        >
          <Chevron open={open && !blocked} />
          <span className="dir-name">{node.name}</span>
          {page?.total != null && open && <span className="dir-count" title={`此目录共 ${page.total} 项`}>{page.total}</span>}
        </button>
      )}
      {open && !blocked && (
        <>
          {ctx.edit?.mode === 'create' && ctx.edit.dir === node.path && (
            <div className="tree-inline-row" style={{ paddingLeft: 10 + (depth + 1) * 14 }}>
              <TreeNameInput
                value={ctx.editValue}
                onChange={ctx.onEditChange}
                onSubmit={ctx.onEditSubmit}
                onCancel={ctx.onEditCancel}
              />
            </div>
          )}
          {page?.children.map((c) => (
            <TreeNode key={c.path} node={c} depth={depth + 1} ctx={ctx} />
          ))}
          <TreeDirectoryStatus path={node.path} depth={depth + 1} ctx={ctx} />
        </>
      )}
    </div>
  )
}

/** 最近打开文件面板（v0.6.8）：项目级最近记录，点击直接打开，可一键清空 */
function RecentFilesPanel({ projectId, onMenu }: { projectId: string; onMenu(e: ReactMouseEvent, node: DocNode): void }) {
  const openDoc = useStore((s) => s.openDoc)
  const activePath = useStore((s) => s.activeDoc?.path)
  const [items, setItems] = useState<string[]>(() => recentFiles(projectId))
  // 打开/切换文档会写入新记录（loadTabInto），随 activeDoc 变化刷新列表
  useEffect(() => {
    const refresh = (): void => setItems(recentFiles(projectId))
    refresh()
    window.addEventListener('timber:recent-changed', refresh)
    return () => window.removeEventListener('timber:recent-changed', refresh)
  }, [projectId, activePath])
  return (
    <div className="rf-panel">
      <div className="rf-head">
        <span className="rf-title">最近打开</span>
        {items.length > 0 && (
          <button
            className="rf-clear"
            title="清空最近记录"
            onClick={() => {
              clearRecentFiles(projectId)
              setItems([])
            }}
          >
            清空
          </button>
        )}
      </div>
      <div className="rf-list">
        {items.length === 0 && <div className="sb-empty">暂无记录；打开过的文件会按时间列在这里</div>}
        {items.map((path) => {
          const name = path.split('/').pop() ?? path
          const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
          const ext = name.includes('.') ? name.slice(name.lastIndexOf('.')).toLowerCase() : undefined
          return (
            <button
              key={path}
              className={`rf-item ${activePath === path ? 'active' : ''}`}
              title={path}
              onClick={() => void openDoc(path)}
              onContextMenu={(event) => onMenu(event, { name, path, type: 'doc', ext })}
            >
              <span className={`doc-icon ${extClass(ext)}`}>{extIcon(ext)}</span>
              <span className="rf-name">{name}</span>
              {dir && <span className="rf-dir">{dir}</span>}
            </button>
          )
        })}
      </div>
    </div>
  )
}

function Sidebar({ section = 'projects', projectExtra }: { section?: 'projects' | 'files' | 'history'; projectExtra?: ReactNode }) {
  const projectActivity = useStore((s) => s.projectActivity)
  const toggleProjectPin = useStore((s) => s.toggleProjectPin)
  const {
    projects,
    activeProjectId,
    gitRefs,
    selectProject,
    removeProject,
    openTab,
    openAddProject,
    disconnectRemote,
    removeRemote,
    reconnectRemote,
    remotes,
    rescan,
    filter,
    setFilter,
    toast,
    resourceFocused,
    sidebarCollapsed,
    sidebarWidth,
    annPanelWidth,
    setSidebarWidth,
    settings,
    setSetting,
    selectedDir,
    setSelectedDir,
    setPendingLocate
  } = useStore(useShallow((s) => ({
    projects: s.projects,
    activeProjectId: s.activeProjectId,
    gitRefs: s.gitRefs,
    selectProject: s.selectProject,
    removeProject: s.removeProject,
    openTab: s.openTab,
    openAddProject: s.openAddProject,
    disconnectRemote: s.disconnectRemote,
    removeRemote: s.removeRemote,
    reconnectRemote: s.reconnectRemote,
    remotes: s.remotes,
    rescan: s.rescan,
    filter: s.filter,
    setFilter: s.setFilter,
    toast: s.toast,
    resourceFocused: s.resourceFocused && !!s.activeTabId,
    sidebarCollapsed: s.sidebarCollapsed,
    sidebarWidth: s.sidebarWidth,
    annPanelWidth: s.annPanelWidth,
    setSidebarWidth: s.setSidebarWidth,
    settings: s.settings,
    setSetting: s.setSetting,
    selectedDir: s.selectedDir,
    setSelectedDir: s.setSelectedDir,
    setPendingLocate: s.setPendingLocate
  })))

  /** 侧栏边缘拖拽调宽（HTML 文档 iframe 会吞 mousemove，拖拽期间禁用指针事件） */
  const startResize = (e: ReactMouseEvent): void => {
    e.preventDefault()
    const startX = e.clientX
    const startW = e.currentTarget.parentElement!.getBoundingClientRect().width
    const onMove = (ev: MouseEvent): void => section !== 'projects' ? useStore.getState().setAnnPanelWidth(startW - ev.clientX + startX) : setSidebarWidth(startW + ev.clientX - startX)
    const onUp = (): void => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      document.body.classList.remove('col-resizing')
    }
    document.body.classList.add('col-resizing')
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  const [projCollapsed, setProjCollapsed] = useState(false)
  const [showHidden, setShowHidden] = useState(false)
  const [requestedTab, setTab] = useState<TreeTab>('docs')
  const workspaceRevision = useStore(activeWorkspaceRevision)
  const snapshot = !!workspaceRevision
  const tab = requestedTab === 'git' && !gitRefs || requestedTab === 'recent' && snapshot ? 'docs' : requestedTab
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[]; target?: { projectId: string; path: string } } | null>(null)
  const [storeRev, setStoreRev] = useState(0) // 别名/屏蔽变更后强制重渲染
  // 重连中条目的 key：连接级占位为远程 id，项目级占位为「远程id:项目id」——
  // 同一远程下的多个项目互不串扰（v0.5.7 修复点一个项目、全部转圈的问题）
  const [connecting, setConnecting] = useState<Set<string>>(new Set())
  const [dropTarget, setDropTarget] = useState<string | null>(null) // 拖拽放置目标（'' = 项目根）
  const [treeEdit, setTreeEdit] = useState<TreeEdit | null>(null)
  const [nameValue, setNameValue] = useState('')
  const [contentResult, setContentResult] = useState<SearchResponse | null>(null)
  const [contentLoading, setContentLoading] = useState(false)
  const [contentError, setContentError] = useState(false)
  const [, setExpansionRevision] = useState(0)
  const pendingReveal = useStore((s) => section === 'files' ? s.resourceReveal : null)
  const reveal = pendingReveal?.projectId === activeProjectId ? pendingReveal : null
  const [revealed, setRevealed] = useState<typeof pendingReveal>(null)
  const filterInput = useRef<HTMLInputElement>(null)
  const fileTree = useRef<HTMLDivElement>(null)
  const bump = () => setStoreRev((v) => v + 1)

  const active = useMemo(() => projects.find((project) => project.id === activeProjectId), [projects, activeProjectId])
  const docsOnly = active ? filterDocsForProject(settings, active) : false
  const resourceEnabled = section === 'files' && tab === 'docs' && !!active && !resourceFocused
  const projectBlocks = useMemo(() => activeProjectId ? new Set(blockedPaths(activeProjectId)) : emptyBlocks, [activeProjectId, storeRev])
  const kw = filter.trim()
  const expanded = activeProjectId ? expandedDirectories.get(activeProjectId) ?? emptyExpanded : emptyExpanded
  const expandedForTree = useMemo(() => {
    if (!activeProjectId || kw || !expanded.size) return emptyExpanded
    return new Set([...expanded].filter((path) => {
      if (isPathBlocked(projectBlocks, path)) return false
      let slash = path.lastIndexOf('/')
      while (slash > 0) {
        if (!expanded.has(path.slice(0, slash))) return false
        slash = path.lastIndexOf('/', slash - 1)
      }
      return true
    }))
  }, [activeProjectId, expanded, kw, projectBlocks])
  const resourceTree = useResourceTree({
    projectId: activeProjectId,
    enabled: resourceEnabled,
    docsOnly,
    docFormats: settings.docFormats,
    expanded: expandedForTree,
    query: kw,
    revision: workspaceRevision?.sha
  })
  const changeExpanded = (paths: string[], open = true): void => {
    if (!activeProjectId) return
    const previous = expandedDirectories.get(activeProjectId) ?? emptyExpanded
    if (paths.every((path) => previous.has(path) === open)) return
    const next = new Set(previous)
    paths.forEach((path) => { if (open) next.add(path); else next.delete(path) })
    expandedDirectories.set(activeProjectId, next)
    setExpansionRevision((value) => value + 1)
  }

  useEffect(() => {
    setTreeEdit(null)
    setNameValue('')
    setRevealed(null)
    setTab((current) => current === 'git' ? 'docs' : current)
  }, [activeProjectId])

  useEffect(() => {
    setTreeEdit(null)
    setContentResult(null)
    dragNode = null
  }, [workspaceRevision?.sha])

  useEffect(() => {
    if (!reveal) return
    setTab('docs')
    setRevealed(null)
    changeExpanded(parentPaths(reveal.path))
  }, [reveal])

  const revealFile = resourceTree.revealFile
  useEffect(() => {
    if (!reveal || !resourceEnabled || kw) return
    const finish = (found: boolean) => {
      const state = useStore.getState()
      if (state.resourceReveal !== reveal) return
      if (found) {
        setRevealed(reveal)
        setSelectedDir(parentPaths(reveal.path).at(-1) ?? null)
      } else toast('info', '此文件不在当前资源列表中')
      useStore.setState({ resourceReveal: null })
    }
    if (isPathBlocked(projectBlocks, reveal.path)) { finish(false); return }
    if (!parentPaths(reveal.path).every((dir) => expandedForTree.has(dir))) return
    const abort = new AbortController()
    void revealFile(reveal.path, abort.signal).then((found) => {
      if (!abort.signal.aborted) finish(found)
    })
    return () => abort.abort()
  }, [expandedForTree, kw, projectBlocks, resourceEnabled, reveal, revealFile, setSelectedDir, toast])

  useEffect(() => {
    if (!revealed) return
    const task = requestAnimationFrame(() => {
      const row = fileTree.current?.querySelector<HTMLButtonElement>('[data-resource-revealed="true"]')
      row?.scrollIntoView({ block: 'nearest' })
      row?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(task)
  }, [revealed])

  // 文件名由 useResourceTree 独立查找，不依赖已展开目录。内容查询
  // 同样独立，换词、切项目和收起侧栏时中止旧请求。
  const contentSelectors = useMemo(() => {
    const exts = DOC_FORMAT_GROUPS.filter((group) => settings.docFormats.includes(group.key)).flatMap((group) => group.exts)
    if (!docsOnly) exts.push(...CODE_EXTS)
    return encodeURIComponent(exts.join(','))
  }, [docsOnly, settings.docFormats])
  useEffect(() => {
    if (!resourceEnabled || !activeProjectId || !kw || snapshot) {
      setContentResult(null)
      setContentLoading(false)
      setContentError(false)
      return
    }
    const controller = new AbortController()
    setContentLoading(true)
    setContentError(false)
    setContentResult(null)
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const r = await apiFor<SearchResponse>(activeProjectId)(
            'GET',
            `/api/projects/${activeProjectId}/search?q=${encodeURIComponent(kw)}&exts=${contentSelectors}`,
            undefined, { signal: controller.signal }
          )
          if (!controller.signal.aborted) setContentResult({
            ...r, files: r.files.filter((f) => !isPathBlocked(projectBlocks, f.path))
          })
        } catch {
          if (!controller.signal.aborted) setContentError(true)
        } finally {
          if (!controller.signal.aborted) setContentLoading(false)
        }
      })()
    }, 320)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [activeProjectId, contentSelectors, kw, projectBlocks, resourceEnabled, snapshot])

  const onReconnect = async (remoteId: string, projectId?: string, path?: string) => {
    const key = projectId ? `${remoteId}:${projectId}` : remoteId
    setConnecting((s) => new Set(s).add(key))
    try {
      const ok = await reconnectRemote(remoteId, projectId)
      // 从项目占位发起的重连：成功后直接选中该项目（v0.6.0，此前需再点一次才切换）；
      // 失败由 reconnectRemote 内部 toast 报错，不切换
      if (ok && projectId) await selectProject(`${remoteId}:${projectId}`)
      if (ok && path) {
        const project = useStore.getState().projects.find((p) => p.remoteId === remoteId && remotePathKey(p.path) === remotePathKey(path))
        if (project) await selectProject(project.id)
      }
    } finally {
      setConnecting((s) => {
        const next = new Set(s)
        next.delete(key)
        return next
      })
    }
  }

  const hiddenIds = useMemo(() => hiddenProjectIds(), [storeRev])
  const displayName = (p: Project) => projectAlias(p.id) ?? p.name

  const onRemove = async (p: Project) => {
    if (await askConfirm(`确定从列表移除「${displayName(p)}」？（不会删除磁盘文件）`, { title: '移除项目', confirmLabel: '移除' })) {
      await removeProject(p.id)
    }
  }

  const onRemoveRemote = async (remoteId: string) => {
    const r = remotes.find((x) => x.id === remoteId)
    if (!r) return
    if (await askConfirm(`确定从列表移除远程连接「${r.name}」？其项目将不再呈现（不影响远端文件）。`)) {
      removeRemote(remoteId)
    }
  }

  const onRename = async (p: Project) => {
    const next = await askInput('项目显示名称（留空恢复默认）', displayName(p))
    if (next === null) return
    setProjectAlias(p.id, next.trim() === '' ? null : next.trim())
    bump()
    toast('ok', next.trim() === '' ? '已恢复默认名称' : '已更名（仅本机显示）')
  }

  const projectMenu = (e: ReactMouseEvent, p: Project): void => {
    e.preventDefault()
    const hidden = hiddenIds.includes(p.id)
    const items: MenuItem[] = [
      { key: 'open', label: '打开项目', onClick: () => void selectProject(p.id) },
      { key: 'pin-project', label: projectActivity[p.id]?.pinnedAt ? '取消置顶' : '置顶项目', onClick: () => toggleProjectPin(p.id) },
      { key: 'rename', label: '重命名…', onClick: () => onRename(p) },
      {
        key: 'abs',
        label: '复制绝对路径',
        onClick: () => {
          navigator.clipboard.writeText(p.path)
          toast('ok', '绝对路径已复制')
        }
      },
      {
        key: 'rel',
        label: '复制相对路径（文件夹名）',
        onClick: () => {
          navigator.clipboard.writeText(p.name)
          toast('ok', '相对路径已复制')
        }
      },
      {
        key: 'hide',
        label: hidden ? '取消屏蔽' : '屏蔽（从列表隐藏）',
        separatorBefore: true,
        onClick: () => {
          if (hidden) {
            unhideProject(p.id)
            bump()
            return
          }
          if (p.id === activeProjectId) {
            toast('info', '当前项目使用中，请先切换到其他项目再屏蔽')
            return
          }
          hideProject(p.id)
          bump()
        }
      },
      ...(p.remoteId
        ? [
            {
              key: 'remove',
              label: '从列表移除…',
              danger: true,
              separatorBefore: true,
              onClick: () => void onRemove(p)
            },
            {
              key: 'disconnect',
              label: '断开远程连接',
              onClick: () => disconnectRemote(p.remoteId!)
            }
          ]
        : [
            {
              key: 'remove',
              label: '从列表移除…',
              danger: true,
              onClick: () => void onRemove(p)
            }
          ])
    ]
    setMenu({ x: e.clientX, y: e.clientY, items })
  }

  /** 未连接远程占位条目的右键菜单：重连 / 从列表移除 */
  const remoteMenu = (e: ReactMouseEvent, r: RemoteConfig): void => {
    e.preventDefault()
    setMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        { key: 'reconnect', label: '重新连接', onClick: () => void onReconnect(r.id) },
        {
          key: 'rm-remote',
          label: '从列表移除…',
          danger: true,
          separatorBefore: true,
          onClick: () => onRemoveRemote(r.id)
        }
      ]
    })
  }

  /** 已断开远程的项目占位条目右键菜单：重连 / 移除该项目（离线可删，本地清单为真相） */
  const offlineProjectMenu = (e: ReactMouseEvent, r: RemoteConfig, p: Project): void => {
    e.preventDefault()
    setMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        { key: 'reconnect', label: r.connected ? '接入该项目' : '重新连接', onClick: () => void onReconnect(r.id, p.id.slice(r.id.length + 1)) },
        { key: 'pin-project', label: projectActivity[p.id]?.pinnedAt ? '取消置顶' : '置顶项目', onClick: () => toggleProjectPin(p.id) },
        {
          key: 'remove',
          label: '从列表移除…',
          danger: true,
          separatorBefore: true,
          onClick: () => void onRemove(p)
        }
      ]
    })
  }

  const onRenameNode = (node: DocNode): void => {
    if (tab !== 'docs') setFilter(node.path)
    setTab('docs')
    setNameValue(node.name)
    setTreeEdit({ mode: 'rename', node })
  }

  /** 复制副本：同名冲突时依次尝试「副本」「副本 2」…（最多 9） */
  const onCopyNode = async (node: DocNode) => {
    const dot = node.name.lastIndexOf('.')
    const base = node.type === 'doc' && dot > 0 ? node.name.slice(0, dot) : node.name
    const ext = node.type === 'doc' && dot > 0 ? node.name.slice(dot) : ''
    const parent = node.path.includes('/') ? node.path.slice(0, node.path.lastIndexOf('/')) : ''
    for (let i = 1; i <= 9; i++) {
      const name = i === 1 ? `${base} 副本${ext}` : `${base} 副本 ${i}${ext}`
      const ok = await useStore.getState().fsOp('copy', { from: node.path, to: joinPath(parent, name) }, { silent: true })
      if (ok) {
        toast('ok', `已复制为「${name}」`)
        return
      }
    }
    toast('err', '未能创建副本（同名文件过多）')
  }

  const openNamePrompt = (kind: 'file' | 'dir', dir: string): void => {
    setTab('docs')
    if (kw) setFilter('')
    if (dir !== '') {
      const parts = dir.split('/')
      changeExpanded(parts.map((_, index) => parts.slice(0, index + 1).join('/')))
    }
    setSelectedDir(dir)
    setNameValue('')
    setTreeEdit({ mode: 'create', kind, dir })
  }

  const submitTreeEdit = async (recoverInvalid = false): Promise<boolean> => {
    if (!treeEdit) return true
    let name = nameValue.trim()
    if (treeEdit.mode === 'rename' && name === treeEdit.node.name) {
      setTreeEdit(null)
      return true
    }
    const invalid = !validName(name)
    if (invalid && !recoverInvalid) {
      toast('err', '名称不能为空，且不能包含 \\ / : * ? " < > | 或以 . 开头')
      return false
    }
    if (invalid && treeEdit.mode === 'rename') {
      setTreeEdit(null)
      return true
    }
    if (treeEdit.mode === 'rename') {
      const node = treeEdit.node
      const parent = node.path.includes('/') ? node.path.slice(0, node.path.lastIndexOf('/')) : ''
      if (!await useStore.getState().fsOp('move', { from: node.path, to: joinPath(parent, name) })) return false
      setTreeEdit(null)
      toast('ok', `已重命名为「${name}」`)
      return true
    }
    const base = treeEdit.kind === 'file' ? '新建 Markdown 文档' : '新建文件夹'
    for (let index = 0; index < (invalid ? 99 : 1); index++) {
      const candidate = invalid ? `${base}${index === 0 ? '' : ` ${index + 1}`}` : name
      if (treeEdit.kind === 'file' && !candidate.includes('.')) name = `${candidate}.md`
      else name = candidate
      const to = joinPath(treeEdit.dir, name)
      const ok = treeEdit.kind === 'file'
        ? await useStore.getState().fsOp('create', { to, content: `# ${name.replace(/\.(md|markdown|txt)$/i, '')}\n\n` }, { silent: invalid })
        : await useStore.getState().fsOp('mkdir', { to }, { silent: invalid })
      if (!ok) {
        if (!invalid) return false
        continue
      }
      const parent = treeEdit.dir
      const kind = treeEdit.kind
      setTreeEdit(null)
      // Keep an empty directory visible even when its parent is paged. The
      // normal invalidation only reloads the current page, which may omit it.
      const offset = resourceTree.directories[parent]?.offset ?? 0
      await resourceTree.loadDirectory(parent, offset)
      if (!resourceTree.hasDirectoryEntry(parent, name)) {
        await resourceTree.loadDirectory(parent, offset, true, name)
      }
      toast('ok', kind === 'dir' ? `已创建文件夹「${name}」` : `已创建「${name}」`)
      if (kind === 'file') void useStore.getState().openDoc(to)
      return true
    }
    setTreeEdit(null)
    toast('err', '无法创建默认名称，请重试')
    return true
  }

  const onDeleteNode = async (node: DocNode) => {
    const tip = node.type === 'dir' ? '目录内的全部内容将一并删除。' : ''
    if (!await askConfirm(`确定删除「${node.name}」？${tip}此操作不可撤销。`)) return
    if (await useStore.getState().fsOp('delete', { from: node.path })) {
      toast('ok', `已删除「${node.name}」`)
    }
  }

  /** 拖拽移动到目标目录（'' = 项目根）；目录不能移入自身或其子孙 */
  const onDropInto = async (target: string) => {
    const node = dragNode
    dragNode = null
    setDropTarget(null)
    if (!node || !active || snapshot) return
    if (target === node.path || target.startsWith(node.path + '/')) {
      toast('info', '不能移动到自身或其子目录内')
      return
    }
    const parent = node.path.includes('/') ? node.path.slice(0, node.path.lastIndexOf('/')) : ''
    if (parent === target) {
      toast('info', '已在该目录内')
      return
    }
    const to = joinPath(target, node.name)
    if (await useStore.getState().fsOp('move', { from: node.path, to })) {
      toast('ok', `已移动「${node.name}」到 ${target === '' ? '项目根目录' : `「${target}」`}`)
      if (target !== '') changeExpanded([target])
    }
  }

  const treeMenu = (e: ReactMouseEvent, node: DocNode, exactBlocked: boolean, recent = false): void => {
    e.preventDefault()
    if (!active) return
    const abs = active.remoteId ? `${active.path.replace(/\/$/, '')}/${node.path}` : `${active.path}\\${node.path.replace(/\//g, '\\')}`
    const items: MenuItem[] = []
    if (snapshot) {
      if (node.type === 'doc') {
        items.push({ key: 'open', label: '打开文档', onClick: () => void useStore.getState().openDoc(node.path) })
        items.push(...markdownExportItems(node.path, () => useStore.getState().openTab(node.path, { pinned: true })))
      }
      items.push({ key: 'reldoc', label: '复制相对路径', onClick: () => {
        navigator.clipboard.writeText(node.path)
        toast('ok', '相对路径已复制')
      } })
      setMenu({ x: e.clientX, y: e.clientY, items })
      return
    }
    if (node.type === 'doc') {
      items.push({
        key: 'open',
        label: '打开文档',
        onClick: () => void useStore.getState().openDoc(node.path)
      })
      if (active.kind !== 'file') {
        items.push({ key: 'rename', label: '重命名', onClick: () => onRenameNode(node) })
        items.push({ key: 'copy', label: '复制（副本）', onClick: () => void onCopyNode(node) })
      }
      if (recent) items.push({
        key: 'reveal-in-tree', label: '在文件树中显示',
        onClick: () => useStore.getState().revealResourceFile(active.id, node.path)
      })
    } else {
      items.push({ key: 'newdoc', label: '新建文件', onClick: () => openNamePrompt('file', node.path) })
      items.push({ key: 'newdir', label: '新建文件夹', onClick: () => openNamePrompt('dir', node.path) })
      items.push({ key: 'rename', label: '重命名', separatorBefore: true, onClick: () => onRenameNode(node) })
      items.push({ key: 'copy', label: '复制（副本）', onClick: () => void onCopyNode(node) })
    }
    if (node.type === 'doc') items.push(...markdownExportItems(node.path, () => useStore.getState().openTab(node.path, { pinned: true })))
    items.push({
      key: 'reldoc',
      label: '复制相对路径',
      separatorBefore: node.type === 'doc',
      onClick: () => {
        navigator.clipboard.writeText(node.path)
        toast('ok', '相对路径已复制')
      }
    })
    items.push({
      key: 'absdoc',
      label: '复制绝对路径',
      onClick: () => {
        navigator.clipboard.writeText(abs)
        toast('ok', '绝对路径已复制')
      }
    })
    if (!active.remoteId && window.timber) items.push({ key: 'reveal', label: '在资源管理器中显示', onClick: () => void window.timber!.revealPath(abs) })
    if (recent) items.push({ key: 'remove-recent', label: '从最近记录移除', separatorBefore: true, onClick: () => {
      removeRecentFile(active.id, node.path)
      window.dispatchEvent(new Event('timber:recent-changed'))
    } })
    if (active.kind !== 'file') items.push({
      key: 'delete',
      label: '删除…',
      danger: true,
      separatorBefore: true,
      onClick: () => void onDeleteNode(node)
    })
    if (active.kind !== 'file') items.push({
      key: 'block',
      label: exactBlocked ? '取消屏蔽' : '屏蔽',
      danger: !exactBlocked,
      onClick: () => {
        if (exactBlocked) {
          unblockPath(active.id, node.path)
          toast('ok', `已取消屏蔽「${node.name}」`)
        } else {
          blockPath(active.id, node.path)
          toast('ok', `已屏蔽「${node.name}」`)
        }
        bump()
      }
    })
    const target = node.type === 'doc' && !exactBlocked ? { projectId: active.id, path: node.path } : undefined
    setMenu({ x: e.clientX, y: e.clientY, items, target })
  }

  const rootPage = resourceTree.directories['']
  const nameMatches = resourceTree.names.items.filter((item) => !isPathBlocked(projectBlocks, item.path))
  const treeCtx: TreeCtx = {
    blocked: projectBlocks,
    readOnly: snapshot,
    revealedPath: revealed?.projectId === activeProjectId ? revealed?.path : undefined,
    expanded,
    directories: resourceTree.directories,
    onToggleDirectory: (path, open) => changeExpanded([path], open),
    onLoadDirectory: resourceTree.loadDirectory,
    onMenu: treeMenu,
    dropTarget,
    onDropInto: (target) => void onDropInto(target),
    onDragOverDir: (target) => setDropTarget((current) => current === target ? current : target),
    onDragLeaveDir: () => setDropTarget(null),
    selectedDir,
    onSelectDir: (target) => setSelectedDir(target || null),
    edit: treeEdit,
    editValue: nameValue,
    onEditChange: setNameValue,
    onEditSubmit: submitTreeEdit,
    onEditCancel: () => setTreeEdit(null)
  }
  const contentTotal = contentResult?.files.reduce((n, f) => n + f.count, 0) ?? 0

  /** 点击内容命中：打开文档并定位到关键词（与搜索面板一致） */
  const jumpToSearchHit = (path: string): void => {
    const kw = filter.trim()
    if (!kw) return
    setPendingLocate({ path, keyword: kw })
    void useStore.getState().openDoc(path)
  }
  // 未连接的远程连接：重启后不自动重连，占位显示 + ⟳ 手动重连（zcode 式）；
  // v0.5.6 起分项目管理——连接在线但仅部分项目接入时，其余项目同样显示占位
  const remoteRows = useMemo(() => remotes.map((remote) => {
    const live = new Set(projects.filter((p) => p.remoteId === remote.id).map((p) => remotePathKey(p.path)))
    const known = new Set(live)
    const offline = (remote.projects ?? []).filter((project) => {
      const key = remotePathKey(project.path)
      if (known.has(key)) return false
      known.add(key)
      return true
    })
    const pending = (remote.projectPaths ?? []).filter((path) => {
      const key = remotePathKey(path)
      if (known.has(key)) return false
      known.add(key)
      return true
    })
    return { remote, offline, pending, count: known.size }
  }), [projects, remotes])
  const offlineRows = new Map<string, { project: Project; remote: RemoteConfig; remoteProjectId: string }>(
    remoteRows.flatMap(({ remote, offline }) => offline.map((snapshot) => {
      const id = `${remote.id}:${snapshot.id}`
      return [id, { project: { ...snapshot, id, remoteId: remote.id, addedAt: '' }, remote, remoteProjectId: snapshot.id }] as const
    }))
  )
  const visibleProjects = sortProjectActivity([...projects, ...[...offlineRows.values()].map(({ project }) => project)]
    .filter((project) => showHidden || !hiddenIds.includes(project.id)), projectActivity)
  const projectCount = projects.filter((p) => !p.remoteId).length + remoteRows.reduce((sum, row) => sum + row.count, 0)
  const hiddenCount = [...projects.map((p) => p.id), ...remoteRows.flatMap(({ remote, offline }) => offline.map((p) => `${remote.id}:${p.id}`))]
    .filter((id) => hiddenIds.includes(id)).length

  // 折叠态：不渲染侧栏（折叠/展开统一由标题栏 ☰ 按钮控制）
  if (section === 'projects' && sidebarCollapsed) return null

  return (
    <aside
      className={`sidebar ${section === 'projects' ? 'project-sidebar' : section === 'files' ? 'resource-sidebar' : 'history-sidebar'}`}
      style={{ width: section === 'projects' ? sidebarWidth : annPanelWidth }}
      aria-label={section === 'projects' ? '项目列表' : section === 'files' ? '项目文件' : '提交历史'}
    >
      <div className="sb-resizer" onMouseDown={startResize} title="拖拽调整宽度" />
      {section === 'projects' && <div className="sb-projects">
        <button className="proj-import proj-create" type="button" onClick={openAddProject}>
          <IconPlus size={16} />
          <span>新建项目</span>
        </button>
        <div className="sb-head-row">
          <button className="sb-proj-toggle" type="button" aria-expanded={!projCollapsed} onClick={() => setProjCollapsed(!projCollapsed)}>
            <Chevron open={!projCollapsed} />
            <span>项目</span>
            <span className="sb-proj-total">{projectCount}</span>
          </button>
          {hiddenCount > 0 && (
            <button
              type="button"
              className="sb-hidden-count"
              title="显示/隐藏被屏蔽的项目"
              aria-pressed={showHidden}
              onClick={() => setShowHidden(!showHidden)}
            >
              屏蔽 {hiddenCount}
            </button>
          )}
        </div>
        {!projCollapsed && (
          <div className="sb-proj-list">
            {visibleProjects.map((p) => {
              const hidden = hiddenIds.includes(p.id)
              const pinned = Boolean(projectActivity[p.id]?.pinnedAt)
              const offline = offlineRows.get(p.id)
              const pin = (
                <button
                  type="button"
                  className={`proj-pin ${pinned ? 'pinned' : ''}`}
                  aria-label={pinned ? `取消置顶 ${displayName(p)}` : `置顶 ${displayName(p)}`}
                  aria-pressed={pinned}
                  title={pinned ? '取消置顶' : '置顶项目'}
                  onClick={(event) => { event.stopPropagation(); toggleProjectPin(p.id) }}
                >
                  <IconPin size={13} />
                </button>
              )
              if (offline) {
                const { remote, remoteProjectId } = offline
                return (
                  <div key={p.id} className={`proj-item proj-remote-off${hidden ? ' blocked' : ''}`}
                    onClick={() => void onReconnect(remote.id, remoteProjectId)}
                    onContextMenu={(e) => offlineProjectMenu(e, remote, p)}>
                    <span className="proj-row-label"><IconRemote size={15} /><span className="proj-name">{displayName(p)}</span></span>
                    {pin}
                    <button className={`proj-reconnect ${connecting.has(p.id) ? 'spin' : ''}`}
                      title={remote.connected ? '接入该项目' : '重新连接'} disabled={connecting.has(p.id)}
                      onClick={(e) => { e.stopPropagation(); void onReconnect(remote.id, remoteProjectId) }}>⟳</button>
                  </div>
                )
              }
              return (
                <div
                  key={p.id}
                  role="button"
                  tabIndex={0}
                  className={`proj-item ${p.id === activeProjectId ? 'active' : ''} ${hidden ? 'blocked' : ''}`}
                  aria-current={p.id === activeProjectId ? 'true' : undefined}
                  onClick={() => void selectProject(p.id)}
                  onKeyDown={(event) => {
                    if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return
                    event.preventDefault()
                    void selectProject(p.id)
                  }}
                  onContextMenu={(e) => projectMenu(e, p)}
                >
                  <span className="proj-row-label">
                    {p.remoteId ? <IconRemote size={15} /> : p.kind === 'file' ? <IconPagePreview size={15} /> : <IconFolder size={15} />}
                    <span className="proj-name">{displayName(p)}</span>
                  </span>
                  {pin}
                </div>
              )
            })}
            {remoteRows.flatMap(({ remote: r, pending, count }) => {
              // 无项目快照：保留连接名占位（否则该连接无从重连/移除）
              if (!count && !r.connected) {
                return [
                  <div
                    key={r.id}
                    className="proj-item proj-remote-off"
                    onContextMenu={(e) => remoteMenu(e, r)}
                  >
                    <span className="proj-row-label"><IconRemote size={15} /><span className="proj-name">{r.name}</span></span>
                    <button
                      className={`proj-reconnect ${connecting.has(r.id) ? 'spin' : ''}`}
                      title="重新连接"
                      disabled={connecting.has(r.id)}
                      onClick={() => void onReconnect(r.id)}
                    >
                      ⟳
                    </button>
                  </div>
                ]
              }
              return pending.map((path) => (
                <div key={`${r.id}:path:${path}`} className="proj-item proj-remote-off">
                  <span className="proj-row-label"><IconRemote size={15} /><span className="proj-name">{path.replace(/\\/g, '/').split('/').filter(Boolean).at(-1) ?? path}</span></span>
                  <button className={`proj-reconnect ${connecting.has(r.id) ? 'spin' : ''}`} title="重新连接"
                    disabled={connecting.has(r.id)} onClick={() => void onReconnect(r.id, undefined, path)}>⟳</button>
                </div>
              ))
            })}
          </div>
        )}
      </div>}

      {section === 'projects' && projectExtra}
      {section === 'files' && !active && <div className="sb-empty">选择项目后浏览文件</div>}
      {section === 'files' && active && (
        <>
          <div
            className={`sb-proj-head ${dropTarget === '' ? 'drag-over' : ''}`}
            onDragOver={(e) => {
              if (!dragNode || snapshot) return
              e.preventDefault()
              e.dataTransfer.dropEffect = 'move'
              setDropTarget('')
            }}
            onDragLeave={() => setDropTarget(null)}
            onDrop={(e) => {
              e.preventDefault()
              if (!snapshot) void onDropInto('')
            }}
          >
            <div className="sb-proj-name" title={active.path}>
              {displayName(active)}
            </div>
            <div className="sb-proj-head-right">
              <button
                className={`pf-chip pf-filter ${filterDocsForProject(settings, active) ? 'on' : ''}`}
                title={
                  filterDocsForProject(settings, active)
                    ? '仅文档：文件树与非文档标签已隐藏（点击显示全部）'
                    : '全部文件：点击仅显示文档（同时隐藏非文档标签）'
                }
                aria-label={filterDocsForProject(settings, active) ? '仅显示文档，点击显示全部' : '显示全部文件，点击仅显示文档'}
                aria-pressed={filterDocsForProject(settings, active)}
                onClick={() => {
                  const next = !filterDocsForProject(settings, active)
                  setSetting('resourceFilterDocsByProject', {
                    ...settings.resourceFilterDocsByProject,
                    [filterKeyForProject(active)]: next
                  })
                  // 开启过滤：若当前激活的是非文档标签，切到第一个仍可见的文档标签。
                  // 标签本身不关闭，关闭过滤后按原位置恢复（v0.8.1）
                  if (!next) return
                  const s = useStore.getState()
                  const activeVisible =
                    s.activeTabId !== null &&
                    s.tabs.some((t) => t.id === s.activeTabId && isDocumentTabPath(t.path, s.settings))
                  if (activeVisible) return
                  const first = s.tabs.find((t) => isDocumentTabPath(t.path, s.settings))
                  if (first) void s.activateTab(first.id)
                }}
              >
                {/* 过滤图标（v0.6.8）：激活=仅文档，空心=全部；无文字 */}
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M3 5h18l-7 8.2V19l-4 2v-7.8L3 5Z" />
                </svg>
              </button>
              <div className="sb-proj-ops">
                <button onClick={() => void rescan()} title={snapshot ? 'Git 快照不可变，无需重新扫描' : '重新扫描文件'} disabled={snapshot}>⟳</button>
                <button onClick={() => void onRemove(active)} title="从列表移除">✕</button>
              </div>
            </div>
          </div>

          <div className="sb-tabs">
            <button
              className={tab === 'docs' ? 'active' : ''}
              onClick={() => setTab('docs')}
            >
              文件
            </button>
            {!snapshot && <button
              className={tab === 'recent' ? 'active' : ''}
              onClick={() => setTab('recent')}
              title="最近打开的文件"
            >
              最近
            </button>}
            {(gitRefs || active.kind === 'file') && (
              <button className={tab === 'git' ? 'active' : ''} disabled={active.kind === 'file'} title={active.kind === 'file' ? 'Git 功能需要项目文件夹' : undefined} onClick={() => setTab('git')}>
                Git
              </button>
            )}
          </div>

          {tab === 'docs' ? (
            <>
              <div className="sb-filter">
                <div className="sb-filter-field">
                  <input
                    ref={filterInput}
                    value={filter}
                    onChange={(e) => setFilter(e.target.value)}
                    placeholder={snapshot ? '搜索此提交的文件名…' : '搜索文件与内容…'}
                    spellCheck={false}
                  />
                  {filter !== '' && (
                    <button
                      type="button"
                      className="sb-filter-clear"
                      aria-label="清空搜索"
                      title="清空搜索"
                      onClick={() => {
                        setFilter('')
                        filterInput.current?.focus()
                      }}
                    >
                      <IconClose size={14} />
                    </button>
                  )}
                </div>
              </div>
              <div
                className={`sb-tree ${dropTarget === '' ? 'root-drop-target' : ''}`}
                ref={fileTree}
                onDragOver={(event) => {
                  if (!dragNode || snapshot || kw || active.kind === 'file') return
                  event.preventDefault()
                  event.dataTransfer.dropEffect = 'move'
                  setDropTarget('')
                }}
                onDragLeave={(event) => {
                  if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDropTarget(null)
                }}
                onDrop={(event) => {
                  if (!dragNode || snapshot || kw || active.kind === 'file') return
                  event.preventDefault()
                  void onDropInto('')
                }}
                onContextMenu={(e) => {
                  if (e.target !== e.currentTarget || kw || active.kind === 'file' || snapshot) return
                  e.preventDefault()
                  setMenu({
                    x: e.clientX,
                    y: e.clientY,
                    items: [
                      { key: 'newfile', label: '新建文件', onClick: () => openNamePrompt('file', '') },
                      { key: 'newdir', label: '新建文件夹', onClick: () => openNamePrompt('dir', '') }
                    ]
                  })
                }}
              >
                {!kw ? (
                  <>
                    {treeEdit?.mode === 'create' && treeEdit.dir === '' && (
                      <div className="tree-inline-row" style={{ paddingLeft: 10 }}>
                        <TreeNameInput
                          value={nameValue}
                          onChange={setNameValue}
                          onSubmit={submitTreeEdit}
                          onCancel={() => setTreeEdit(null)}
                        />
                      </div>
                    )}
                    {rootPage?.children.map((node) => <TreeNode key={node.path} node={node} depth={0} ctx={treeCtx} />)}
                    <TreeDirectoryStatus path="" depth={0} ctx={treeCtx} />
                    {resourceTree.legacy && resourceTree.truncated && (
                      <div className="tree-truncated" title="此项目的远端服务不支持按目录加载">
                        远端服务只返回部分文件，请更新服务后重试
                      </div>
                    )}
                  </>
                ) : (
                  <div className="resource-name-matches">
                    <div className="sb-search-label">文件名匹配</div>
                    {resourceTree.names.loading && <div className="sb-empty" role="status">搜索文件名中…</div>}
                    {!resourceTree.names.loading && resourceTree.names.error && (
                      <div className="sb-empty" title={resourceTree.names.error}>文件名搜索失败，请稍后重试</div>
                    )}
                    {!resourceTree.names.loading && !resourceTree.names.error && !nameMatches.length && (
                      <div className="sb-empty">没有匹配的文件名</div>
                    )}
                    {nameMatches.map((node) => <TreeNode key={node.path} node={node} depth={0} ctx={treeCtx} nameResult />)}
                    {resourceTree.names.truncated && <div className="sp-more">已显示部分匹配文件，请缩小搜索范围</div>}
                  </div>
                )}
                {kw && !snapshot && (
                  <div className="sb-content-hits">
                    {contentLoading && <div className="sb-empty">搜索内容中…</div>}
                    {!contentLoading && contentError && (
                      <div className="sb-empty">内容搜索失败，请稍后重试</div>
                    )}
                    {!contentLoading && !contentError && contentResult && contentResult.files.length === 0 && (
                      <div className="sb-empty">没有匹配的文件内容</div>
                    )}
                    {!contentLoading && !contentError && contentResult && contentResult.files.length > 0 && (
                      <>
                        <div className="sb-search-label">
                          内容匹配（{contentResult.files.length} 个文件 / {contentTotal} 处）
                        </div>
                        {contentResult.files.map((f) => (
                          <div key={f.path} className="sp-file">
                            <button className="sp-file-name" onClick={() => jumpToSearchHit(f.path)} title={f.path}>
                              <span className={`doc-icon ${extClass(f.ext)}`}>{extIcon(f.ext)}</span>
                              <span className="sp-file-text">{f.path.split('/').pop()}</span>
                              <span className="sp-file-count">{f.count}</span>
                            </button>
                            <div className="sp-matches">
                              {f.matches.map((m, i) => (
                                <button
                                  key={i}
                                  className="sp-match"
                                  onClick={() => jumpToSearchHit(f.path)}
                                  title={`第 ${m.line} 行`}
                                >
                                  <span className="sp-line">{m.line}</span>
                                  <span className="sp-text">
                                    {highlightMatches(m.text, contentResult.query).map((part, j) =>
                                      typeof part === 'string' ? (
                                        <span key={j}>{part}</span>
                                      ) : (
                                        <mark className="sp-kw" key={j}>{part.hit}</mark>
                                      )
                                    )}
                                  </span>
                                </button>
                              ))}
                              {f.count > f.matches.length && (
                                <div className="sp-more">…另有 {f.count - f.matches.length} 处命中</div>
                              )}
                            </div>
                          </div>
                        ))}
                        {contentResult.truncated && <div className="sp-more">结果较多，已截断</div>}
                      </>
                    )}
                  </div>
                )}
              </div>
            </>
          ) : tab === 'recent' ? (
            <div className="sb-tree git-tree">
              <RecentFilesPanel projectId={active.id} onMenu={(event, node) => treeMenu(event, node, projectBlocks.has(node.path), true)} />
            </div>
          ) : (
            <div className="sb-tree git-tree">
              <WorkspaceRevisionControl />
              {snapshot && <div className="git-workspace-note">以下为当前工作区状态，返回工作区后可编辑或提交</div>}
              <GitPanel projectId={active.id} />
            </div>
          )}
        </>
      )}

      {section === 'history' && <HistoryList key={active?.id} />}

      {menu && (
        <ResourceContextMenu {...menu} onClose={() => setMenu(null)} />
      )}
    </aside>
  )
}

export default memo(Sidebar)
