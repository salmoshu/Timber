import { askConfirm } from './utils/dialogs'
import { create } from 'zustand'
import { BUILD_FILE_SELECTORS, CLANGD_EXTENSIONS, buildLanguageForPath } from '@shared/code'
import type { Project, RemoteConfig } from '@shared/types'
import type { Annotation, AnnotationKind, ArchDeltaReceipt, ArchRefs, ArchResult, ArchSpec, CommitDetail, CommitInfo, DocContent } from '@shared/types'
import { api, apiWith, apiInfo, archRefs, archSpec, gitLog, gitShow, type ApiCall, type ApiOpts } from './api'
import {
  establishRemote,
  loadRemotes,
  reestablishRemote,
  remoteBase,
  remoteProjectRoute,
  saveRemotes,
  syncRemoteProjects,
  teardownRemote,
  type ConnectParams,
  type LogLine
} from './utils/remote'
import { applyAppearance, filterDocsForProject, filterKeyForProject, loadSettings, saveSettings, type AppSettings } from './utils/settings'
import { pruneRecentFiles, pushRecentFile, remapRecentFiles } from './utils/local-store'
import { DOC_FORMAT_GROUPS } from '@shared/types'
import { flushMarkdownEditor } from './utils/markdownEditorRuntime'
import { readProjectActivity, sortProjectActivity, writeProjectActivity, type ProjectActivity } from './utils/projectActivity'

/** 源码 + 文本内容搜索扩展名，也用于兼容不支持全部文件请求的旧远端。 */
export const CODE_EXTS = [
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.go', '.py', '.pyi', '.rs', '.java', '.kt', '.kts',
  '.vue', '.svelte', '.astro', ...CLANGD_EXTENSIONS, '.cs', '.rb', '.php', '.swift',
  '.dart', '.scala', '.clj', '.ex', '.exs', '.lua', '.pl', '.r',
  '.sh', '.bash', '.zsh', '.ps1', '.bat', '.cmd', '.css', '.scss', '.sass', '.less', '.html', '.htm',
  '.md', '.markdown', '.mdown', '.mkd', '.mdx', '.rst', '.txt', '.json', '.jsonl', '.yaml', '.yml',
  '.toml', '.ini', '.cfg', '.conf', '.env', '.csv', '.tsv', '.log', '.sql', '.graphql', '.gql',
  '.proto', '.properties', ...BUILD_FILE_SELECTORS, '.gitignore', '.gitattributes', '.editorconfig',
  '.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp', '.bmp', '.ico', '.xlsx', '.xls', '.docx'
]

export const RESOURCE_TREE_INVALIDATED = 'timber:resource-tree-invalidated'
export const PROJECT_FILES_CHANGED = 'timber:project-files-changed'

function projectFilesChanged(projectId: string, paths: string[]): void {
  useStore.getState().markProjectActivity(projectId)
  window.dispatchEvent(new CustomEvent(PROJECT_FILES_CHANGED, { detail: { projectId, paths } }))
}

export interface ResourceTreeInvalidation {
  projectId: string
  /** Undefined refreshes every visible page. Local mutations name their parent directories. */
  paths?: string[]
}

export function invalidateResourceTree(projectId: string, paths?: string[]): void {
  window.dispatchEvent(new CustomEvent<ResourceTreeInvalidation>(RESOURCE_TREE_INVALIDATED, { detail: { projectId, paths } }))
}

function resourceParent(path: string): string {
  const normalized = path.replace(/\\/g, '/')
  return normalized.slice(0, Math.max(0, normalized.lastIndexOf('/')))
}

/** 资源视图中走 Reader（可编辑/阅读渲染）的扩展名；其余源码文件走 Monaco 代码工作区 */
const READER_EXTS = new Set(['md', 'markdown', 'mdown', 'mkd', 'txt', 'html', 'htm', 'png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'bmp', 'ico', 'xlsx', 'xls', 'docx'])
const MARKDOWN_EXTS = new Set(['md', 'markdown', 'mdown', 'mkd'])

function autoSaveDocument(doc: DocContent | null): boolean {
  return !!doc && !doc.readOnly && MARKDOWN_EXTS.has(doc.ext)
}

export interface WorkspaceRevision {
  ref: string
  sha: string
  label: string
}

export function activeWorkspaceRevision(s: Pick<State, 'activeProjectId' | 'workspaceRevisions'>): WorkspaceRevision | null {
  return s.activeProjectId ? s.workspaceRevisions[s.activeProjectId] ?? null : null
}

export function isReaderPath(path: string): boolean {
  return !buildLanguageForPath(path) && READER_EXTS.has((path.split('.').pop() ?? '').toLowerCase())
}

export type ViewMode = 'read' | 'source'

/** 文件树操作类型（sidecar /api/projects/:id/fs） */
export type FsOp = 'move' | 'copy' | 'delete' | 'mkdir' | 'create'

/** 一个打开的文档标签（VSCode 语义：preview 标签被单击复用，双击固定为独立标签） */
export interface DocTab {
  id: string
  /** 相对项目根路径 */
  path: string
  /** 完整 Git commit SHA；缺省表示当前工作区。 */
  revision?: string
  /** 外部网页标签；存在时 path 仅用于展示与持久化，不读取项目文件。 */
  externalUrl?: string
  pinned: boolean
  mode: ViewMode
  /** 编辑草稿与脏状态随标签保留（切标签不丢） */
  draft: string
  dirty: boolean
  baseHash?: string
  /** 阅读区滚动位置（切换后恢复） */
  scrollTop: number
  /** 已加载的文档内容缓存（切回标签即时呈现，后台校验新鲜度） */
  doc?: DocContent
}

/** 标签路径是否属于当前设置的文档格式（仅文档过滤时用于隐藏非文档标签） */
export function isDocumentTabPath(path: string, settings: AppSettings): boolean {
  const ext = `.${(path.split('.').pop() ?? '').toLowerCase()}`
  return DOC_FORMAT_GROUPS.some((group) => settings.docFormats.includes(group.key) && group.exts.includes(ext))
}

export interface Toast {
  id: number
  kind: 'ok' | 'err' | 'info'
  text: string
}

interface ProjectWorkspace {
  tabs: DocTab[]
  activeTabId: string | null
}

const WORKSPACES_KEY = 'timber-project-workspaces-v1'
const ACTIVE_PROJECT_KEY = 'timber-active-project'
const projectViews = new Map<string, AppView>()
const projectViewKey = (id: string): string => `timber-workspace-view-v1:${id}`

function readProjectView(id: string): AppView {
  const remembered = projectViews.get(id)
  if (remembered) return remembered
  try {
    const value = localStorage.getItem(projectViewKey(id))
    if (value === 'resources' || value === 'architecture' || value === 'history') return value
  } catch { /* View preferences are optional. */ }
  return 'resources'
}

function rememberProjectView(id: string, view: AppView): void {
  projectViews.set(id, view)
  try { localStorage.setItem(projectViewKey(id), view) } catch { /* Keep the preference for this session. */ }
}

function forgetProjectView(id: string): void {
  projectViews.delete(id)
  try { localStorage.removeItem(projectViewKey(id)) } catch { /* The project is already removed. */ }
}

function loadProjectWorkspaces(): Map<string, ProjectWorkspace> {
  const workspaces = new Map<string, ProjectWorkspace>()
  try {
    const raw = localStorage.getItem(WORKSPACES_KEY)
    if (!raw) return workspaces
    const saved = JSON.parse(raw) as Record<string, { tabs?: Partial<DocTab>[]; activeTabId?: string | null }>
    Object.entries(saved).forEach(([projectId, workspace], workspaceIndex) => {
      if (!Array.isArray(workspace.tabs)) return
      const ids = new Set<string>()
      const tabs = workspace.tabs.flatMap((tab, tabIndex) => {
        if (!tab || typeof tab.path !== 'string' || !tab.path) return []
        let id = typeof tab.id === 'string' && tab.id ? tab.id : `restored-${workspaceIndex}-${tabIndex}`
        while (ids.has(id)) id += '-copy'
        ids.add(id)
        return [{
          id,
          path: tab.path,
          revision: typeof tab.revision === 'string' && /^[0-9a-f]{40,64}$/i.test(tab.revision) ? tab.revision : undefined,
          externalUrl: typeof tab.externalUrl === 'string' && /^https?:\/\//i.test(tab.externalUrl) ? tab.externalUrl : undefined,
          pinned: tab.pinned === true,
          mode: tab.mode === 'source' ? 'source' as const : 'read' as const,
          draft: typeof tab.draft === 'string' ? tab.draft : '',
          dirty: tab.dirty === true,
          baseHash: typeof tab.baseHash === 'string' ? tab.baseHash : undefined,
          scrollTop: typeof tab.scrollTop === 'number' && Number.isFinite(tab.scrollTop) ? Math.max(0, tab.scrollTop) : 0
        }]
      })
      if (tabs.length === 0) return
      const activeTabId = tabs.some((tab) => tab.id === workspace.activeTabId) ? workspace.activeTabId! : tabs[0].id
      workspaces.set(projectId, { tabs, activeTabId })
    })
  } catch {
    /* 损坏或不可用的存储不影响启动 */
  }
  return workspaces
}

/** 每个项目的标签工作区同时保留在内存与本机，重启后按原顺序恢复。 */
const projectWorkspaces = loadProjectWorkspaces()

/** 提交历史分页大小 */
const COMMIT_PAGE_SIZE = 100
let historyRequest: AbortController | null = null
let gitRefsRequest: AbortController | null = null
let commitDetailRequest = 0
let workspaceRevisionRequest = 0
/** 架构影响懒算并发去重（sha 级） */
const pendingImpacts = new Set<string>()

/** 写入提交架构影响缓存（不可变更新 Map 触发订阅） */
function setImpact(
  set: (partial: Partial<State>) => void,
  get: () => State,
  sha: string,
  impact: CommitImpact
): void {
  const next = new Map(get().commitImpactCache)
  next.set(sha, impact)
  set({ commitImpactCache: next })
}

/** delta 回执摘要 → 徽章文案，如 `+2组件 −1连接 ~3改动`；无变化返回空串 */
function formatImpactSummary(receipt: ArchDeltaReceipt): string {
  const s = receipt.summary
  if (!s) return ''
  const parts: string[] = []
  const cAdd = s.components?.added ?? 0
  const cDel = s.components?.removed ?? 0
  const eAdd = s.connections?.added ?? 0
  const eDel = s.connections?.removed ?? 0
  const mod =
    (s.components?.changed ?? 0) +
    (s.components?.moved ?? 0) +
    (s.connections?.changed ?? 0) +
    (s.connections?.rerouted ?? 0)
  if (cAdd > 0) parts.push(`+${cAdd}组件`)
  if (cDel > 0) parts.push(`−${cDel}组件`)
  if (eAdd > 0) parts.push(`+${eAdd}连接`)
  if (eDel > 0) parts.push(`−${eDel}连接`)
  if (mod > 0) parts.push(`~${mod}改动`)
  return parts.join(' ')
}

const BINARY_EXT_SET = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'xlsx', 'xls', 'docx'])

/** UTF-8 BOM（\uFEFF）是编码标记而非内容：所有加载入口统一剥离（v0.5.7 首载剥离，
 *  v0.6.3 补齐外部重载/手动刷新两条路径），否则 BOM 会让首行 `# 标题` 不解析，
 *  且「带 BOM 的原文 ↔ 无 BOM 的编辑器序列化」来回制造假性差异。 */
function stripBom(s: string): string {
  return s.startsWith('\uFEFF') ? s.slice(1) : s
}

/** 修改判定用的规范化：剥 BOM + 统一换行（CRLF/CR → LF）。
 *  Markdown 编辑器（Muya/CodeMirror）序列化为 LF 且无 BOM，磁盘原文在这些不可见
 *  字符上与序列化输出的差异不应被当成「已修改」（v0.6.3 修复无操作却标脏误报）。 */
function normalizeDocText(s: string): string {
  return stripBom(s).replace(/\r\n?/g, '\n')
}

async function readTextDoc(projectId: string, path: string, cached?: DocContent, signal?: AbortSignal, revision?: string): Promise<DocContent | null> {
  const query = new URLSearchParams({ path })
  if (revision) query.set('ref', revision)
  if (cached?.mtime) {
    query.set('knownMtime', cached.mtime)
    query.set('knownSize', String(cached.size))
  }
  const result = await apiFor<DocContent | { unchanged: true }>(projectId)(
    'GET', `/api/projects/${projectId}/doc?${query}`, undefined, { signal }
  )
  // Older remote sidecars ignore the conditional parameters and still return a full document.
  if ('unchanged' in result) return null
  return { ...result, content: stripBom(result.content) }
}

let tabRead: AbortController | null = null

/** 只校验当前文档。文件树单独检查已显示目录的元数据。 */
let documentWatcherStarted = false
let documentSyncing = false

async function syncActiveDocument(): Promise<void> {
  const s = useStore.getState()
  const projectId = s.activeProjectId
  const tabId = s.activeTabId
  const docSnapshot = s.activeDoc
  if (!projectId || !tabId || !docSnapshot || documentSyncing || document.hidden ||
    tabRead || s.dirty || s.saving || s.docLoading || s.docError || docSnapshot.readOnly || BINARY_EXT_SET.has(docSnapshot.ext)) return
  documentSyncing = true
  try {
    const doc = await readTextDoc(projectId, docSnapshot.path, docSnapshot).catch(() => null)
    const cur = useStore.getState()
    if (
      doc && cur.activeProjectId === projectId && cur.activeDoc === docSnapshot && cur.activeTabId === tabId &&
      !cur.dirty && !cur.saving && !cur.docLoading &&
      (doc.mtime !== docSnapshot.mtime || doc.size !== docSnapshot.size)
    ) {
      if (doc.content !== docSnapshot.content) projectFilesChanged(projectId, [doc.path])
      useStore.setState({
        activeDoc: doc, draft: doc.content, dirty: false,
        tabs: cur.tabs.map((tab) => tab.id === tabId ? { ...tab, doc, draft: doc.content, dirty: false } : tab)
      })
    }
  } finally {
    documentSyncing = false
  }
}

function startDocumentWatcher(): void {
  if (documentWatcherStarted) return
  documentWatcherStarted = true
  setInterval(() => void syncActiveDocument(), 1500)
  window.addEventListener('focus', () => void syncActiveDocument())
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void syncActiveDocument()
  })
}

/** 应用主视图：提交历史 / 架构图 / 资源（文档与代码合并，v0.5.9） */
// Keep the saved 'architecture' key for the renamed Explore workspace.
export type AppView = 'history' | 'architecture' | 'resources'
export type ArchCanvas = { html: string; commit?: string }
export type HistoryMode = 'commits' | 'graph' | 'activity' | 'sessions'

/** 提交「架构影响」懒算结果（提交与其首个 parent 的 spec delta 摘要） */
export interface CommitImpact {
  /** 展示文本，如 `+2组件 −1连接 ~3改动`；空串 = 无变化 */
  text: string
}

/** 从架构视图/历史详情发起的 delta 对比请求（base/head 为 ref 或 sha） */
export interface ArchDeltaRequest {
  base: string
  head: string
}

/**
 * 旧品牌 localStorage key 一次性迁移（awesome-notes-* → timber-*）。
 * 仅在新 key 不存在时拷贝，旧 key 保留无副作用。须在 store 创建前执行
 * （loadLayout/loadSettings/loadRemotes 等在模块初始化即读 localStorage）。
 */
function migrateLegacyKeys(): void {
  try {
    const exact: [string, string][] = [
      ['awesome-notes-layout', 'timber-layout'],
      ['awesome-notes-hidden-projects', 'timber-hidden-projects'],
      ['awesome-notes-remotes', 'timber-remotes'],
      ['awesome-notes-settings', 'timber-settings'],
      ['awesome-notes-updater-prefs', 'timber-updater-prefs']
    ]
    const prefixes: [string, string][] = [
      ['awesome-notes-alias:', 'timber-alias:'],
      ['awesome-notes-blocked:', 'timber-blocked:']
    ]
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (!key) continue
      for (const [oldK, newK] of exact) {
        if (key === oldK && localStorage.getItem(newK) === null) {
          const v = localStorage.getItem(oldK)
          if (v !== null) localStorage.setItem(newK, v)
        }
      }
      for (const [oldP, newP] of prefixes) {
        if (key.startsWith(oldP)) {
          const newKey = newP + key.slice(oldP.length)
          if (localStorage.getItem(newKey) === null) {
            const v = localStorage.getItem(key)
            if (v !== null) localStorage.setItem(newKey, v)
          }
        }
      }
    }
  } catch {
    /* 存储不可用时跳过迁移 */
  }
}
migrateLegacyKeys()

// ---- 布局偏好：侧栏折叠/宽度、批注面板宽度（localStorage 持久化） ----
const LAYOUT_KEY = 'timber-layout'
export const SIDEBAR_MIN_W = 180
export const SIDEBAR_MAX_W = 520
export const ANN_MIN_W = 240
export const ANN_MAX_W = 640
/** 侧栏再宽也要给正文区留下的最小宽度 */
export const EDITOR_MIN_W = 360
const SIDEBAR_COLLAPSED_W = 36

interface LayoutPrefs {
  sidebarCollapsed: boolean
  sidebarWidth: number
  annPanelWidth: number
}

const clamp = (v: number, min: number, max: number): number => Math.min(max, Math.max(min, Math.round(v)))

/** 动态上限：窗口宽度减去另一侧面板与正文最小宽，防止两侧栏把正文挤没（面板重叠遮挡工具栏） */
const sidebarDynMax = (annOpen: boolean, annW: number): number =>
  Math.max(SIDEBAR_MIN_W, Math.min(SIDEBAR_MAX_W, window.innerWidth - (annOpen ? annW : 0) - EDITOR_MIN_W))
const annDynMax = (sbCollapsed: boolean, sbW: number): number =>
  Math.max(ANN_MIN_W, Math.min(ANN_MAX_W, window.innerWidth - (sbCollapsed ? SIDEBAR_COLLAPSED_W : sbW) - EDITOR_MIN_W))

function loadLayout(): LayoutPrefs {
  const def = { sidebarCollapsed: false, sidebarWidth: 240, annPanelWidth: 280 }
  try {
    const raw = localStorage.getItem(LAYOUT_KEY)
    if (!raw) return def
    const p = JSON.parse(raw) as Partial<LayoutPrefs>
    return {
      sidebarCollapsed: p.sidebarCollapsed === true,
      sidebarWidth: clamp(Number(p.sidebarWidth) || def.sidebarWidth, SIDEBAR_MIN_W, SIDEBAR_MAX_W),
      annPanelWidth: clamp(Number(p.annPanelWidth) || def.annPanelWidth, ANN_MIN_W, ANN_MAX_W)
    }
  } catch {
    return def
  }
}

function saveLayout(l: LayoutPrefs): void {
  try {
    localStorage.setItem(LAYOUT_KEY, JSON.stringify(l))
  } catch { /* 存储不可用时布局仅在会话内有效 */ }
}

let tabSeq = 1
let toastSeq = 1
let autoSaveTimer: ReturnType<typeof setTimeout> | null = null

function scheduleAutoSave(): void {
  if (autoSaveTimer) clearTimeout(autoSaveTimer)
  autoSaveTimer = null
  const s = useStore.getState()
  if (!s.dirty || !autoSaveDocument(s.activeDoc) || !s.activeProjectId || s.saving) return
  autoSaveTimer = setTimeout(() => {
    autoSaveTimer = null
    void useStore.getState().saveDoc({ silent: true })
  }, s.settings.autoSaveDelayMs)
}

function newTabId(): string {
  return `tab-${Date.now().toString(36)}-${tabSeq++}`
}

interface State {
  ready: boolean
  fatalError: string | null
  /** 本地 + 已连接远程（合并视图，远程条目带 remoteId） */
  projects: Project[]
  localProjects: Project[]
  projectActivity: ProjectActivity
  remotes: RemoteConfig[]
  addProjectOpen: boolean
  activeProjectId: string | null
  filter: string
  /** 文件树中选中的目录（「＋」新建的目标；null/'' = 项目根，文档树与源码树共享） */
  selectedDir: string | null
  resourceReveal: { projectId: string; path: string } | null
  tabs: DocTab[]
  activeTabId: string | null
  activeDoc: DocContent | null
  docLoading: boolean
  resourceFocused: boolean
  /** 文档打开失败的原因（呈现错误卡片与关闭按钮；null = 无错误） */
  docError: string | null
  mode: ViewMode
  draft: string
  dirty: boolean
  saving: boolean
  annotations: Annotation[]
  annPanelOpen: boolean
  composeQuote: { quote: string; prefix: string; suffix: string } | null
  toasts: Toast[]
  settings: AppSettings
  settingsOpen: boolean
  /** 打开设置时指定初始分区；AI 错误卡片可直达配置页 */
  settingsSection: 'ai' | 'typography' | 'tools' | null
  extPageUrl: string | null
  /** 搜索结果点击后待定位：打开文档后滚到首个命中处 */
  pendingLocate: { path: string; keyword: string } | null
  /** 左侧边栏折叠为窄条 */
  sidebarCollapsed: boolean
  /** 左侧边栏宽度（px，右缘拖拽调整） */
  sidebarWidth: number
  /** 右侧目录/批注面板宽度（px，左缘拖拽调整） */
  annPanelWidth: number
  /** 应用主视图（默认文档） */
  view: AppView
  /** Git 引用同时标记当前项目的历史能力，普通目录不需要 Git 即可打开架构。 */
  gitRefs: ArchRefs | null
  /** 各项目正在浏览的只读 Git 快照；缺省为当前工作区。 */
  workspaceRevisions: Record<string, WorkspaceRevision | undefined>
  historyMode: HistoryMode
  /** 提交历史列表（分页追加） */
  commits: CommitInfo[]
  commitsTotal: number
  commitsLoading: boolean
  /** commits 所属项目（项目切换后需重载） */
  commitsProjectId: string | null
  commitsQuery: string
  commitsRef: string
  commitsError: string | null
  selectedSha: string | null
  commitDetail: CommitDetail | null
  commitDetailLoading: boolean
  commitDetailError: string | null
  /** 架构 spec 缓存：ref（或 sha）→ spec；archRender/archDelta 复用 */
  archSpecCache: Map<string, ArchSpec>
  /** 架构 HTML 缓存：`<projectId>:<ref或sha对>` → 自包含 HTML */
  archHtmlCache: Map<string, ArchCanvas>
  /** 提交架构影响懒算缓存：sha → 摘要（text 为空 = 不显示徽章） */
  commitImpactCache: Map<string, CommitImpact>
  /** 历史详情「查看架构对比」发起的 delta 请求（architecture 视图消费） */
  archDeltaRequest: ArchDeltaRequest | null

  setView(v: AppView): void
  refreshGitRefs(): Promise<void>
  /** 切换资源与架构快照的默认版本；空 ref 返回工作区。 */
  setWorkspaceRevision(ref: string, label?: string): Promise<void>
  /** 从历史提交进入只读资源快照。 */
  browseCommitFiles(sha: string): Promise<void>
  setHistoryMode(mode: HistoryMode): void
  /** 重新加载提交列表（第一页） */
  loadCommits(query?: string, ref?: string): Promise<void>
  /** 加载更多（skip 分页追加） */
  loadMoreCommits(): Promise<void>
  /** 选中提交并加载详情 */
  selectCommit(sha: string | null): Promise<void>
  /** 取某 ref 的架构 spec（带缓存；失败返回 { ok:false, error }，错误不缓存） */
  ensureArchSpec(ref: string, refresh?: boolean, projectId?: string): Promise<ArchResult>
  /** 懒算提交架构影响（与其首个 parent 的 delta 摘要），结果写入 commitImpactCache */
  ensureCommitImpact(c: CommitInfo): Promise<void>
  /** 在资源视图中打开文件（按类型路由 Reader/CodeReader） */
  openFile(path: string): void
  /** 切到 architecture 视图的 delta 对比模式 */
  openArchDelta(base: string, head: string): void

  toggleSidebar(): void
  setResourceFocus(focused: boolean): void
  setSidebarWidth(w: number): void
  setAnnPanelWidth(w: number): void

  setSetting<K extends keyof AppSettings>(key: K, value: AppSettings[K]): void
  openSettings(section?: 'ai' | 'typography' | 'tools'): void
  closeSettings(): void
  openAddProject(): void
  closeAddProject(): void
  connectRemote(params: ConnectParams, onLog?: (l: LogLine) => void): Promise<string>
  /** 重连远程连接；带 projectId 时只接入该项目（分项目管理，v0.5.6） */
  /** 重连远程（可分项目接入）；返回是否成功（v0.6.0 起供侧栏成功后自动选中项目） */
  reconnectRemote(remoteId: string, projectId?: string): Promise<boolean>
  /** 断开连接：远程条目保留在列表中（未连接占位，可 ⟳ 重连），其项目从列表消失 */
  disconnectRemote(remoteId: string): void
  /** 从列表移除：远程条目彻底移除，不再呈现（不影响远端文件） */
  removeRemote(remoteId: string): void
  /** 在已连接的远程上导入目录为项目 */
  importRemoteProject(remoteId: string, path: string): Promise<void>
  openExtPage(url: string): void
  openExternalTab(url: string): Promise<void>
  closeExtPage(): void
  setPendingLocate(v: { path: string; keyword: string } | null): void

  init(): Promise<void>
  toast(kind: Toast['kind'], text: string): void
  importProject(path: string): Promise<boolean>
  createBlankProject(parent: string, name: string): Promise<void>
  markProjectActivity(projectId: string): void
  toggleProjectPin(projectId: string): void
  openFiles(paths: string[]): Promise<void>
  removeProject(id: string): Promise<void>
  selectProject(id: string): Promise<void>
  /** 刷新资源视图当前可见的目录页，不递归扫描。 */
  rescan(): Promise<void>

  /** 单击：预览语义（复用预览标签）；双击：固定为新标签 */
  openTab(path: string, opts?: { pinned?: boolean }): Promise<void>
  /** 兼容入口 = 预览打开（搜索/Git/目录跳转等） */
  openDoc(path: string): Promise<void>
  activateTab(id: string): Promise<void>
  closeTab(id: string): void
  /** 关闭除 id 外的所有标签（含未保存修改的标签需确认；激活标签被关时切到 id） */
  closeOtherTabs(id: string): void
  closeAllTabs(): Promise<void>
  /** 关闭 id 右侧的所有标签（含未保存修改的标签需确认；激活标签被关时切到 id） */
  closeTabsToRight(id: string): void
  /** 固定标签（双击标签名，等效文件树双击） */
  pinTab(id: string): void
  /** 拖拽排序：把 fromId 标签移动到 toId 之前/之后（toId 为空则移到末尾） */
  reorderTabs(fromId: string, toId: string | null, position: 'before' | 'after'): void
  patchActiveTab(patch: Partial<DocTab>): void

  setFilter(f: string): void
  revealResourceFile(projectId: string, path: string): void
  setSelectedDir(p: string | null): void
  setMode(m: ViewMode): void
  setDraft(d: string): void
  saveDoc(options?: { silent?: boolean }): Promise<void>
  /** 重新从磁盘读取当前文档（未保存修改将丢弃，需确认；图片不支持） */
  refreshActiveDoc(): Promise<void>
  /**
   * 文件树操作（重命名/移动、复制、删除、新建目录、新建文档）。
   * 成功后使受影响的父目录页失效，并维护打开的标签（移动改路径、删除关闭），
   * 批注锚点由 sidecar 在 move/delete 时同步迁移。silent 抑制错误 toast。
   */
  fsOp(op: FsOp, args: { from?: string; to?: string; content?: string }, opts?: { silent?: boolean }): Promise<boolean>
  loadAnnotations(): Promise<void>
  toggleAnnPanel(): void
  setComposeQuote(q: State['composeQuote']): void
  createAnnotation(text: string, kind: AnnotationKind): Promise<void>
  setAnnStatus(a: Annotation, status: 'open' | 'done'): Promise<void>
  /** 编辑批注内容（引用锚点不变） */
  editAnnotation(a: Annotation, text: string): Promise<void>
  deleteAnnotation(a: Annotation): Promise<void>
}

/** 切换项目时先展示资源，确认新项目有 Git 后再恢复历史视图。 */
export function workspaceView(s: Pick<State, 'view' | 'activeProjectId' | 'gitRefs'>): AppView {
  return s.view === 'history' && !s.activeProjectId ? 'resources' : s.view
}

/** 远程项目合成 id（rm-xxx:origId）→ 还原为远端原始 id */
export function origProjectId(projectId: string): string {
  return projectId.replace(/^rm-[a-z0-9]+:/, '')
}

/** 按项目路由 API：远程项目走远端 timberd（并还原路径中的原始项目 id），本地项目走默认 */
export function apiFor<T = unknown>(
  projectId: string | null | undefined
): (method: string, path: string, body?: unknown, opts?: ApiOpts) => Promise<T> {
  const remotes = useStore.getState().remotes
  const remote =
    projectId && projectId.includes(':')
      ? remotes.find((r) => projectId.startsWith(r.id + ':'))
      : undefined
  if (remote) {
    const base = remoteBase(remote)
    const token = remote.token
    return (method: string, path: string, body?: unknown, opts?: ApiOpts) =>
      apiWith<T>(base, token, method, remoteProjectRoute(path, remote.id), body, opts)
  }
  return (method: string, path: string, body?: unknown, opts?: ApiOpts) =>
    api<T>(method, path, body, opts)
}

/** 项目（含远程）对应的 /raw 文件服务 base（HTML iframe 用） */
export async function rawBaseFor(projectId: string | null | undefined): Promise<string> {
  const remotes = useStore.getState().remotes
  const remote =
    projectId && projectId.includes(':')
      ? remotes.find((r) => projectId.startsWith(r.id + ':'))
      : undefined
  if (remote) return remoteBase(remote)
  return (await apiInfo()).base
}

export function rawProjectFileUrl(base: string, projectId: string, path: string, revision?: string): string {
  const snapshot = revision ? `/git/${encodeURIComponent(revision)}` : ''
  return `${base}/raw/${origProjectId(projectId)}${snapshot}/${path.split('/').map(encodeURIComponent).join('/')}`
}

/** 按项目路由的通用调用器（api.ts 的 gitLog/gitShow/archRefs/archSpec 注入用；远程项目走远端 timberd） */
export function apiCallFor(projectId: string): ApiCall {
  return <T = unknown,>(method: string, path: string, body?: unknown, opts?: ApiOpts): Promise<T> =>
    apiFor<T>(projectId)(method, path, body, opts)
}

/** 两个远程配置是否指向同一目标（防重复连接导致项目翻倍） */
function sameRemoteTarget(a: RemoteConfig, b: RemoteConfig): boolean {
  if ((a.kind ?? 'custom') !== (b.kind ?? 'custom')) return false
  if (a.kind === 'wsl' && b.kind === 'wsl') return (a.wsl?.distro ?? '') === (b.wsl?.distro ?? '')
  if (a.kind === 'ssh' && b.kind === 'ssh')
    return a.ssh?.host === b.ssh?.host && a.ssh?.user === b.ssh?.user
  return a.host === b.host && a.port === b.port
}

function mergeProjects(local: Project[], remotes: RemoteConfig[], remoteProjects: Project[]): Project[] {
  return [...local, ...remoteProjects.filter((p) => {
    if (!p.remoteId) return false
    const r = remotes.find((x) => x.id === p.remoteId)
    if (!r?.connected) return false
    // 分项目连接管理（v0.5.6）：undefined = 全部可见；数组 = 仅清单内项目可见
    if (r.connectedProjectIds === undefined) return true
    return r.connectedProjectIds.includes(p.id.slice(p.remoteId.length + 1))
  })]
}

export const useStore = create<State>((set, get) => ({
  ready: false,
  fatalError: null,
  projects: [],
  localProjects: [],
  projectActivity: readProjectActivity(),
  remotes: loadRemotes(),
  addProjectOpen: false,
  activeProjectId: null,
  filter: '',
  selectedDir: null,
  tabs: [],
  activeTabId: null,
  activeDoc: null,
  docLoading: false,
  docError: null,
  mode: 'read',
  draft: '',
  dirty: false,
  saving: false,
  annotations: [],
  annPanelOpen: true,
  resourceReveal: null,
  composeQuote: null,
  toasts: [],
  settings: loadSettings(),
  settingsOpen: false,
  settingsSection: null,
  extPageUrl: null,
  pendingLocate: null,
  ...loadLayout(),

  view: 'resources',
  gitRefs: null,
  workspaceRevisions: {},
  resourceFocused: false,
  historyMode: 'commits',
  commits: [],
  commitsTotal: 0,
  commitsLoading: false,
  commitsProjectId: null,
  commitsQuery: '',
  commitsRef: 'HEAD',
  commitsError: null,
  selectedSha: null,
  commitDetail: null,
  commitDetailLoading: false,
  commitDetailError: null,
  archSpecCache: new Map(),
  archHtmlCache: new Map(),
  commitImpactCache: new Map(),
  archDeltaRequest: null,

  toggleSidebar() {
    const next = !get().sidebarCollapsed
    set({ sidebarCollapsed: next })
    saveLayout({ sidebarCollapsed: next, sidebarWidth: get().sidebarWidth, annPanelWidth: get().annPanelWidth })
  },

  setResourceFocus: (resourceFocused) => set({ resourceFocused }),

  setSidebarWidth(w) {
    const v = clamp(w, SIDEBAR_MIN_W, sidebarDynMax(get().annPanelOpen, get().annPanelWidth))
    set({ sidebarWidth: v })
    saveLayout({ sidebarCollapsed: get().sidebarCollapsed, sidebarWidth: v, annPanelWidth: get().annPanelWidth })
  },

  setAnnPanelWidth(w) {
    const v = clamp(w, ANN_MIN_W, annDynMax(get().sidebarCollapsed, get().sidebarWidth))
    set({ annPanelWidth: v })
    saveLayout({ sidebarCollapsed: get().sidebarCollapsed, sidebarWidth: get().sidebarWidth, annPanelWidth: v })
  },

  setView(v) {
    const s = get()
    const project = s.projects.find((item) => item.id === s.activeProjectId)
    if (v === 'history' && (!project || project.kind === 'file' || !s.gitRefs)) return
    if (project && project.kind !== 'file') rememberProjectView(project.id, v)
    if (v !== 'resources' && s.view !== v && !s.annPanelOpen) {
      set({ view: v, annPanelOpen: true, annPanelWidth: clamp(s.annPanelWidth, ANN_MIN_W, annDynMax(s.sidebarCollapsed, s.sidebarWidth)) })
    } else {
      set({ view: v })
    }
  },

  async refreshGitRefs() {
    const s = get()
    const id = s.activeProjectId
    if (!id || !s.projects.some((p) => p.id === id && p.kind !== 'file')) return
    gitRefsRequest?.abort()
    const request = new AbortController()
    gitRefsRequest = request
    try {
      const refs = await archRefs(id, apiCallFor(id), request.signal)
      if (request.signal.aborted || get().activeProjectId !== id) return
      if (refs.ok) {
        if (s.gitRefs?.head && s.gitRefs.head !== refs.head) get().markProjectActivity(id)
        set({ gitRefs: refs })
      } else if (refs.error === 'not-a-repo') {
        historyRequest?.abort()
        set({ gitRefs: null, archDeltaRequest: null, view: get().view === 'history' ? 'resources' : get().view })
      }
    } catch {
      // 短暂断开连接不覆盖上次确认的 Git 能力。
    } finally {
      if (gitRefsRequest === request) gitRefsRequest = null
    }
  },

  async setWorkspaceRevision(ref, label) {
    const id = get().activeProjectId
    if (!id) return
    const request = ++workspaceRevisionRequest
    let revision: WorkspaceRevision | null = null
    try {
      if (ref) {
        const result = await apiFor<{ ok: boolean; sha: string }>(id)('GET', `/api/projects/${id}/git/resolve?ref=${encodeURIComponent(ref)}`)
        if (!result.ok || !/^[0-9a-f]{40,64}$/i.test(result.sha)) throw new Error('提交不存在')
        revision = { ref, sha: result.sha, label: label?.trim() || ref }
      }
    } catch (error) {
      if (request === workspaceRevisionRequest) get().toast('err', `无法打开历史版本：${error instanceof Error ? error.message : String(error)}`)
      return
    }
    if (request !== workspaceRevisionRequest || get().activeProjectId !== id) return
    flushMarkdownEditor()
    const before = get()
    if (before.dirty && autoSaveDocument(before.activeDoc)) await before.saveDoc({ silent: true })
    const s = get()
    if (request !== workspaceRevisionRequest || s.activeProjectId !== id) return
    const workspaceRevisions = { ...s.workspaceRevisions }
    if (revision) workspaceRevisions[id] = revision
    else delete workspaceRevisions[id]
    const sameRevision = (tab: DocTab): boolean => (tab.revision ?? null) === (revision?.sha ?? null)
    const candidate = s.tabs.find((tab) => sameRevision(tab) && tab.path === s.activeDoc?.path) ?? s.tabs.find(sameRevision)
    const tabs = s.tabs.map((tab) => tab.id === s.activeTabId ? { ...tab, mode: s.mode, draft: s.draft, dirty: s.dirty } : tab)
    set({ workspaceRevisions, tabs })
    if (candidate) {
      if (candidate.id !== s.activeTabId) await get().activateTab(candidate.id)
    } else {
      tabRead?.abort()
      tabRead = null
      set({ activeTabId: null, activeDoc: null, docLoading: false, docError: null, draft: '', dirty: false,
        annotations: [], composeQuote: null, resourceFocused: false })
    }
    if (ref.startsWith('refs/heads/')) {
      set({ commitsRef: ref })
      if (s.commitsProjectId === id) void get().loadCommits(s.commitsQuery, ref)
    }
  },

  async browseCommitFiles(sha) {
    if (!/^[0-9a-f]{4,64}$/i.test(sha)) return
    await get().setWorkspaceRevision(sha, sha.slice(0, 7))
    const id = get().activeProjectId
    const revision = id ? get().workspaceRevisions[id] : undefined
    if (!id || !revision || revision.ref !== sha && revision.sha !== sha) return
    set({ selectedSha: revision.sha })
    get().setView('resources')
    void get().selectCommit(revision.sha)
  },

  setHistoryMode: (historyMode) => set({ historyMode }),

  async loadCommits(query = get().commitsQuery, ref = get().commitsRef) {
    const id = get().activeProjectId
    if (!id || !get().gitRefs) return
    historyRequest?.abort()
    const request = new AbortController()
    historyRequest = request
    set({ commitsLoading: true, commits: [], commitsTotal: 0, commitsProjectId: id, commitsQuery: query, commitsRef: ref, commitsError: null })
    try {
      const r = await gitLog(id, { limit: COMMIT_PAGE_SIZE, query, ref, signal: request.signal }, apiCallFor(id))
      if (request.signal.aborted || get().activeProjectId !== id) return
      const commits = r.commits ?? []
      set({ commits, commitsTotal: r.total ?? 0, commitsLoading: false, commitsError: r.error === 'not-a-repo' ? '当前项目不是 Git 仓库' : r.error ?? null })
      if (!commits.some((commit) => commit.sha === get().selectedSha)) {
        void get().selectCommit(commits[0]?.sha ?? null)
      }
    } catch (err) {
      if (request.signal.aborted || get().activeProjectId !== id) return
      set({ commitsLoading: false, commitsError: err instanceof Error ? err.message : String(err) })
    }
  },

  async loadMoreCommits() {
    const s = get()
    const id = s.activeProjectId
    if (!id || !s.gitRefs || s.commitsLoading || s.commits.length >= s.commitsTotal) return
    const request = new AbortController()
    historyRequest = request
    set({ commitsLoading: true, commitsError: null })
    try {
      const r = await gitLog(id, { skip: s.commits.length, limit: COMMIT_PAGE_SIZE, query: s.commitsQuery, ref: s.commitsRef, signal: request.signal }, apiCallFor(id))
      if (request.signal.aborted || get().activeProjectId !== id) return
      const seen = new Set(s.commits.map((commit) => commit.sha))
      set({ commits: [...s.commits, ...(r.commits ?? []).filter((commit) => !seen.has(commit.sha))],
        commitsTotal: r.total ?? s.commitsTotal, commitsLoading: false, commitsError: r.error ?? null })
    } catch (err) {
      if (request.signal.aborted || get().activeProjectId !== id) return
      set({ commitsLoading: false, commitsError: err instanceof Error ? err.message : String(err) })
    }
  },

  async selectCommit(sha) {
    const id = get().activeProjectId
    const request = ++commitDetailRequest
    set({ selectedSha: sha, commitDetail: null, commitDetailLoading: sha !== null, commitDetailError: null })
    if (!sha || !id) return
    try {
      const detail = await gitShow(id, sha, apiCallFor(id))
      if (!detail.commit) throw new Error('提交详情不可用')
      if (get().activeProjectId === id && request === commitDetailRequest) set({ commitDetail: detail, commitDetailLoading: false })
    } catch (err) {
      if (get().activeProjectId !== id || request !== commitDetailRequest) return
      set({ commitDetailLoading: false, commitDetailError: err instanceof Error ? err.message : String(err) })
    }
  },

  async ensureArchSpec(ref, refresh, projectId) {
    const id = projectId ?? get().activeProjectId
    if (!id) return { ok: false as const, error: 'no-project' }
    const cached = !refresh && get().activeProjectId === id ? get().archSpecCache.get(ref) : undefined
    if (cached) return { ok: true as const, spec: cached }
    const r = await archSpec(id, ref, apiCallFor(id))
    if (r.ok && get().activeProjectId === id) {
      const next = new Map(get().archSpecCache)
      next.set(ref, r.spec)
      set({ archSpecCache: next })
    }
    return r
  },

  async ensureCommitImpact(c) {
    const id = get().activeProjectId
    if (!id) return
    if (get().commitImpactCache.has(c.sha)) return
    // 根提交：无 parent 可比，显示「初始提交」
    if (c.parents.length === 0) {
      setImpact(set, get, c.sha, { text: '初始提交' })
      return
    }
    // 并发去重：同一 sha 只算一次
    if (pendingImpacts.has(c.sha)) return
    pendingImpacts.add(c.sha)
    try {
      const parent = c.parents[0]
      const [baseR, headR] = await Promise.all([get().ensureArchSpec(parent), get().ensureArchSpec(c.sha)])
      if (get().activeProjectId !== id) return
      // 无源码/无提交等场景不显示徽章（text 空串）
      if (!baseR.ok || !headR.ok) {
        setImpact(set, get, c.sha, { text: '' })
        return
      }
      const b = window.timber
      if (!b) {
        setImpact(set, get, c.sha, { text: '' })
        return
      }
      const r = await b.archDelta(JSON.stringify(baseR.spec), JSON.stringify(headR.spec), `${id}:${parent}..${c.sha}`)
      if (get().activeProjectId !== id) return
      if (!r.ok || !r.receipt) {
        setImpact(set, get, c.sha, { text: '' })
        return
      }
      setImpact(set, get, c.sha, { text: formatImpactSummary(r.receipt) })
    } catch {
      if (get().activeProjectId === id) setImpact(set, get, c.sha, { text: '' })
    } finally {
      pendingImpacts.delete(c.sha)
    }
  },

  openFile(path) {
    get().setView('resources')
    void get().openTab(path.replace(/\\/g, '/'), { pinned: false })
  },

  openArchDelta(base, head) {
    if (!get().gitRefs?.head) return
    const id = get().activeProjectId
    if (id) rememberProjectView(id, 'architecture')
    set({ archDeltaRequest: { base, head }, view: 'architecture' })
  },

  setSetting(key, value) {
    const next = { ...get().settings, [key]: value }
    saveSettings(next)
    set({ settings: next })
    applyAppearance(next)
  },

  openSettings(section) {
    set({ settingsOpen: true, settingsSection: section ?? null })
  },

  closeSettings() {
    set({ settingsOpen: false, settingsSection: null })
  },

  openAddProject() {
    set({ addProjectOpen: true })
  },

  closeAddProject() {
    set({ addProjectOpen: false })
  },

  async connectRemote(params, onLog) {
    try {
      const { remote } = await establishRemote(params, onLog)
      // 同一目标（发行版/主机/端口）重复连接时沿用旧配置 id 与本地项目清单，
      // 避免出现双份远程，也保证本地移除过的项目不会"复活"
      const dup = get().remotes.find((r) => r.id !== remote.id && sameRemoteTarget(r, remote))
      if (dup) {
        remote.id = dup.id
        // 沿用已存条目的本地项目清单；已存条目缺该字段（v0.3.11 前的老数据）时保持
        // undefined，由 syncRemoteProjects 首连一次性采纳远端注册表完成迁移
        remote.projectPaths = dup.projectPaths
      }
      const synced = await syncRemoteProjects(remote)
      const remotes = [...get().remotes.filter((r) => r.id !== synced.remote.id), synced.remote]
      saveRemotes(remotes)
      set({
        remotes,
        projects: mergeProjects(get().localProjects, remotes, [
          ...get().projects.filter((p) => p.remoteId && p.remoteId !== synced.remote.id),
          ...synced.projects
        ])
      })
      get().toast('ok', `已连接 ${synced.remote.name}（${synced.projects.length} 个项目）`)
      return synced.remote.id
    } catch (err) {
      get().toast('err', `连接失败：${err}`)
      throw err
    }
  },

  async reconnectRemote(remoteId, projectId) {
    const remote = get().remotes.find((r) => r.id === remoteId)
    if (!remote) return false
    // 分项目接入（v0.5.6）：连接还活着时，把占位项目加进可见清单即可，
    // 无需重建 SSH/WSL 通道；可见项目从快照清单重建（被过滤的项目不在当前列表里）
    if (remote.connected && remote.connId && projectId && remote.connectedProjectIds !== undefined) {
      const ids = [...new Set([...remote.connectedProjectIds, projectId])]
      const remotes = get().remotes.map((r) =>
        r.id === remoteId ? { ...r, connectedProjectIds: ids } : r
      )
      saveRemotes(remotes)
      const mine: Project[] = (remote.projects ?? [])
        .filter((sp) => ids.includes(sp.id))
        .map((sp) => ({ ...sp, id: `${remote.id}:${sp.id}`, remoteId: remote.id, addedAt: '' }))
      set({
        remotes,
        projects: mergeProjects(get().localProjects, remotes, [
          ...get().projects.filter((p) => p.remoteId && p.remoteId !== remoteId),
          ...mine
        ])
      })
      return true
    }
    try {
      const { remote: ok } = await reestablishRemote(remote)
      const synced = await syncRemoteProjects(ok)
      // 从某个项目占位发起重连时只接入该项目；从连接级占位重连则全部接入
      if (projectId) {
        synced.remote.connectedProjectIds =
          remote.connectedProjectIds === undefined
            ? [projectId]
            : [...new Set([...remote.connectedProjectIds, projectId])]
      } else {
        synced.remote.connectedProjectIds = undefined
      }
      const remotes = get().remotes.map((r) => (r.id === remoteId ? synced.remote : r))
      saveRemotes(remotes)
      set({
        remotes,
        projects: mergeProjects(get().localProjects, remotes, [
          ...get().projects.filter((p) => p.remoteId && p.remoteId !== remoteId),
          ...synced.projects
        ])
      })
      get().toast('ok', `${synced.remote.name} 已重新连接`)
      return true
    } catch (err) {
      const remotes = get().remotes.map((r) =>
        r.id === remoteId ? { ...r, connected: false, lastError: String(err) } : r
      )
      saveRemotes(remotes)
      set({ remotes, projects: mergeProjects(get().localProjects, remotes, get().projects) })
      get().toast('err', `重连失败：${err}`)
      return false
    }
  },

  disconnectRemote(remoteId) {
    const remote = get().remotes.find((r) => r.id === remoteId)
    if (!remote) return
    if (remote.connId) void teardownRemote(remote.connId)
    // 断开但保留条目：标为未连接占位，项目随 mergeProjects 过滤消失，可 ⟳ 重连
    const remotes = get().remotes.map((r) =>
      r.id === remoteId ? { ...r, connected: false, lastError: undefined, connId: undefined } : r
    )
    saveRemotes(remotes)
    const activeId = get().activeProjectId
    set({
      remotes,
      projects: mergeProjects(get().localProjects, remotes, get().projects),
      activeProjectId:
        activeId && activeId.startsWith(remoteId + ':') ? null : activeId,
      gitRefs: activeId?.startsWith(remoteId + ':') ? null : get().gitRefs,
      tabs: activeId && activeId.startsWith(remoteId + ':') ? [] : get().tabs,
      activeTabId: activeId && activeId.startsWith(remoteId + ':') ? null : get().activeTabId,
      activeDoc: activeId && activeId.startsWith(remoteId + ':') ? null : get().activeDoc
    })
    get().toast('info', `已断开 ${remote.name}，需要时可点击 ⟳ 重新连接`)
  },

  removeRemote(remoteId) {
    const remote = get().remotes.find((r) => r.id === remoteId)
    if (remote?.connId) void teardownRemote(remote.connId)
    const remotes = get().remotes.filter((r) => r.id !== remoteId)
    saveRemotes(remotes)
    const activeId = get().activeProjectId
    set({
      remotes,
      projects: mergeProjects(get().localProjects, remotes, get().projects),
      activeProjectId:
        activeId && activeId.startsWith(remoteId + ':') ? null : activeId,
      gitRefs: activeId?.startsWith(remoteId + ':') ? null : get().gitRefs,
      tabs: activeId && activeId.startsWith(remoteId + ':') ? [] : get().tabs,
      activeTabId: activeId && activeId.startsWith(remoteId + ':') ? null : get().activeTabId,
      activeDoc: activeId && activeId.startsWith(remoteId + ':') ? null : get().activeDoc
    })
    if (remote) get().toast('ok', `已从列表移除 ${remote.name}`)
  },

  openExtPage(url) {
    void get().openExternalTab(url)
  },

  async openExternalTab(url) {
    if (!/^https?:\/\//i.test(url)) return
    const existing = get().tabs.find((tab) => tab.externalUrl === url)
    get().setView('resources')
    if (existing) {
      await get().activateTab(existing.id)
      return
    }
    flushMarkdownEditor()
    const before = get()
    if (before.dirty && autoSaveDocument(before.activeDoc)) await before.saveDoc({ silent: true })
    const tab: DocTab = {
      id: newTabId(), path: url, externalUrl: url, pinned: true,
      mode: 'read', draft: '', dirty: false, scrollTop: 0
    }
    set((s) => ({ tabs: [...s.tabs, tab] }))
    await loadTabInto(tab, set, get)
  },

  closeExtPage() {
    set({ extPageUrl: null })
  },

  setPendingLocate(v) {
    set({ pendingLocate: v })
  },

  async init() {
    const settings = get().settings
    applyAppearance(settings)
    set({ sidebarCollapsed: false, annPanelOpen: true })
    startDocumentWatcher()
    try {
      const r = await api<{ projects: Project[] }>('GET', '/api/projects')
      const localProjects = r.projects ?? []
      // 远程连接不自动重连：重启后保持未连接占位，由用户点击 ⟳ 手动重连（zcode 式）
      set({ localProjects, projects: mergeProjects(localProjects, get().remotes, []) })
    } catch (err) {
      set({ fatalError: String(err), ready: true })
      return
    }
    const projects = get().projects
    let lastProjectId: string | null = null
    try { lastProjectId = localStorage.getItem(ACTIVE_PROJECT_KEY) } catch { /* 忽略不可用存储 */ }
    const first = projects.find((project) => project.id === lastProjectId) ?? sortProjectActivity(projects, get().projectActivity)[0]
    if (first) await get().selectProject(first.id)
    set({ ready: true })
  },

  toast(kind, text) {
    const id = toastSeq++
    set((s) => ({ toasts: [...s.toasts, { id, kind, text }] }))
    setTimeout(() => {
      set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }))
    }, 3200)
  },

  async importProject(path) {
    try {
      const p = await api<Project>('POST', '/api/projects', { path })
      // POST 响应即完整项目信息，本地合并，省去整表重拉
      const localProjects = [...get().localProjects.filter((x) => x.id !== p.id), p]
      set({ localProjects, projects: mergeProjects(localProjects, get().remotes, get().projects) })
      get().markProjectActivity(p.id)
      get().toast('ok', `已导入 ${p.name}（${p.docCount} 篇文档）`)
      void get().selectProject(p.id)
      return true
    } catch (err) {
      get().toast('err', `导入失败：${err}`)
      return false
    }
  },

  async createBlankProject(parent, name) {
    const project = await api<Project>('POST', '/api/projects', { path: parent, createName: name })
    const localProjects = [...get().localProjects.filter(({ id }) => id !== project.id), project]
    set({ localProjects, projects: mergeProjects(localProjects, get().remotes, get().projects) })
    get().markProjectActivity(project.id)
    void get().selectProject(project.id).then(() => {
      if (get().activeProjectId === project.id) get().setView('resources')
    })
  },

  markProjectActivity(projectId) {
    const previous = get().projectActivity
    const activity = { ...previous, [projectId]: { ...previous[projectId], changedAt: Date.now() } }
    set({ projectActivity: activity })
    writeProjectActivity(activity)
  },

  toggleProjectPin(projectId) {
    const previous = get().projectActivity
    const activity = { ...previous, [projectId]: { ...previous[projectId], pinnedAt: previous[projectId]?.pinnedAt ? undefined : Date.now() } }
    set({ projectActivity: activity })
    writeProjectActivity(activity)
  },

  async openFiles(paths) {
    for (const path of paths) {
      try {
        const project = await api<Project>('POST', '/api/projects', { path })
        const localProjects = [...get().localProjects.filter((item) => item.id !== project.id), project]
        set({ localProjects, projects: mergeProjects(localProjects, get().remotes, get().projects), settingsOpen: false })
        await get().selectProject(project.id)
        if (get().activeProjectId === project.id) {
          get().setView('resources')
          if (project.file) await get().openTab(project.file, { pinned: true })
        }
      } catch (error) {
        get().toast('err', `打开文件失败：${error instanceof Error ? error.message : error}`)
      }
    }
  },

  async importRemoteProject(remoteId, path) {
    const remote = get().remotes.find((r) => r.id === remoteId)
    if (!remote) return
    try {
      const p = await apiWith<Project>(remoteBase(remote), remote.token, 'POST', '/api/projects', { path })
      // 本地合成远程项目条目，省去整表重拉
      const composed: Project = { ...p, id: `${remoteId}:${p.id}`, remoteId }
      // 记入本地项目清单与快照（本地为真相，重连时按清单恢复，断开后按原名占位）
      const remotes = get().remotes.map((r) =>
        r.id === remoteId
          ? {
              ...r,
              projectPaths: [...new Set([...(r.projectPaths ?? []), p.path])],
              projects: [
                ...(r.projects ?? []).filter((x) => x.id !== p.id),
                { id: p.id, name: p.name, path: p.path, docCount: p.docCount }
              ]
            }
          : r
      )
      saveRemotes(remotes)
      set({
        remotes,
        projects: mergeProjects(get().localProjects, remotes, [
          ...get().projects.filter((x) => x.remoteId && x.id !== composed.id),
          composed
        ])
      })
      get().toast('ok', `已导入 ${p.name}（${p.docCount} 篇文档）`)
      get().markProjectActivity(composed.id)
      void get().selectProject(composed.id)
    } catch (err) {
      get().toast('err', `导入失败：${err}`)
      throw err
    }
  },

  async removeProject(id) {
    const p = get().projects.find((x) => x.id === id)
    // 在线远程项目取自项目列表；已断开连接的离线占位项目从连接快照中解析
    const snapRemote = p?.remoteId
      ? undefined
      : get().remotes.find((r) => (r.projects ?? []).some((sp) => `${r.id}:${sp.id}` === id))
    const remoteId = p?.remoteId ?? snapRemote?.id
    if (remoteId) {
      const path =
        p?.path ?? snapRemote?.projects?.find((sp) => `${snapRemote.id}:${sp.id}` === id)?.path
      // 本地清单为真相：从本地清单删除即不再呈现；在线时顺带尽力远端注销（远端 timberd 只是壳）
      if (get().remotes.find((r) => r.id === remoteId)?.connected) {
        try {
          await apiFor(id)('DELETE', `/api/projects/${id}`)
        } catch {
          /* 远端不可达不阻断本地移除 */
        }
      }
      const remotes = get().remotes.map((r) =>
        r.id === remoteId
          ? {
              ...r,
              projectPaths: (r.projectPaths ?? []).filter((x) => x !== path),
              projects: (r.projects ?? []).filter((sp) => `${r.id}:${sp.id}` !== id)
            }
          : r
      )
      saveRemotes(remotes)
      projectWorkspaces.delete(id)
      forgetProjectView(id)
      persistProjectWorkspacesSoon()
      const activeId = get().activeProjectId
      set({ remotes, projects: get().projects.filter((x) => x.id !== id) })
      if (activeId === id) {
        set({ activeProjectId: null, gitRefs: null, tabs: [], activeTabId: null, activeDoc: null, docError: null, annotations: [] })
        const first = get().projects[0]
        if (first) await get().selectProject(first.id)
      }
      get().toast('ok', '已从列表移除')
      return
    }
    try {
      await api('DELETE', `/api/projects/${id}`)
      projectWorkspaces.delete(id)
      forgetProjectView(id)
      persistProjectWorkspacesSoon()
      // 本地过滤，省去整表重拉
      const localProjects = get().localProjects.filter((x) => x.id !== id)
      const { activeProjectId } = get()
      set({ localProjects, projects: mergeProjects(localProjects, get().remotes, get().projects) })
      if (activeProjectId === id) {
        set({ activeProjectId: null, gitRefs: null, tabs: [], activeTabId: null, activeDoc: null, docError: null, annotations: [] })
        const first = get().projects[0]
        if (first) await get().selectProject(first.id)
      }
    } catch (err) {
      get().toast('err', `移除失败：${err}`)
    }
  },

  async selectProject(id) {
    flushMarkdownEditor()
    const before = get()
    if (id === before.activeProjectId) return
    if (before.dirty && autoSaveDocument(before.activeDoc)) await before.saveDoc({ silent: true })
    const s = get()
    if (id === s.activeProjectId) return
    // 保存当前项目的工作区（打开的标签 + 活动标签状态）
    if (s.activeProjectId && s.tabs.length > 0) {
      const curScroll = document.querySelector('.reader-body')?.scrollTop ?? 0
      const tabs = s.tabs.map((t) =>
        t.id === s.activeTabId
          ? { ...t, mode: s.mode, draft: s.draft, dirty: s.dirty, scrollTop: curScroll }
          : t
      )
      projectWorkspaces.set(s.activeProjectId, { tabs, activeTabId: s.activeTabId })
    }
    persistProjectWorkspacesSoon()
    tabRead?.abort()
    tabRead = null
    historyRequest?.abort()
    gitRefsRequest?.abort()
    const workspace = projectWorkspaces.get(id)
    const target = workspace?.tabs.find((t) => t.id === workspace.activeTabId) ?? workspace?.tabs[0]
    try { localStorage.setItem(ACTIVE_PROJECT_KEY, id) } catch { /* 忽略不可用存储 */ }
    set({
      activeProjectId: id,
      view: s.projects.find((project) => project.id === id)?.kind === 'file' ? 'resources' : readProjectView(id),
      gitRefs: null,
      tabs: workspace?.tabs ?? [],
      activeTabId: null,
      activeDoc: null,
      docLoading: Boolean(target),
      docError: null,
      draft: '',
      dirty: false,
      resourceFocused: false,
      resourceReveal: null,
      annotations: [],
      composeQuote: null,
      selectedDir: null,
      // 历史/架构/代码域随项目切换清空（缓存按项目隔离，重进时重新加载）
      commits: [],
      commitsTotal: 0,
      commitsLoading: false,
      commitsProjectId: null,
      commitsQuery: '',
      commitsRef: 'HEAD',
      commitsError: null,
      selectedSha: null,
      commitDetail: null,
      commitDetailLoading: false,
      commitDetailError: null,
      archSpecCache: new Map(),
      archHtmlCache: new Map(),
      commitImpactCache: new Map(),
      archDeltaRequest: null
    })
    void get().refreshGitRefs()
    // 打开的文档恢复不再等待递归文件树扫描。
    if (target) {
      await loadTabInto(target, set, get)
    } else {
      const project = get().projects.find((item) => item.id === id)
      if (project?.kind === 'file' && project.file) await get().openTab(project.file, { pinned: true })
    }
  },

  async rescan() {
    const id = get().activeProjectId
    if (!id) return
    invalidateResourceTree(id)
    void get().refreshGitRefs()
  },

  async openTab(path, opts) {
    // 文档链接/外部输入可能带 Windows 反斜杠，统一为正斜杠相对路径
    path = path.replace(/\\/g, '/')
    flushMarkdownEditor()
    const before = get()
    if (before.dirty && autoSaveDocument(before.activeDoc) &&
        (before.activeDoc?.path !== path || before.activeDoc?.revision !== before.workspaceRevisions[before.activeProjectId ?? '']?.sha)) {
      await before.saveDoc({ silent: true })
    }
    const s = get()
    if (s.activeProjectId !== before.activeProjectId || s.activeTabId !== before.activeTabId) return
    const projectId = s.activeProjectId
    if (!projectId) return
    const pinned = opts?.pinned === true
    const revision = s.workspaceRevisions[projectId]?.sha
    const ext = (path.split('.').pop() ?? '').toLowerCase()
    const mode = MARKDOWN_EXTS.has(ext) || BINARY_EXT_SET.has(ext) || ext === 'svg' ? 'read' : 'source'

    // 已开同路径、同版本标签：激活（双击则顺带固定）
    const existing = s.tabs.find((t) => t.path === path && t.revision === revision)
    if (existing) {
      if (pinned && !existing.pinned) {
        set({ tabs: s.tabs.map((t) => (t.id === existing.id ? { ...t, pinned: true } : t)) })
      }
      if (s.activeTabId !== existing.id) await get().activateTab(existing.id)
      return
    }

    if (pinned) {
      const tab: DocTab = { id: newTabId(), path, revision, pinned: true, mode, draft: '', dirty: false, scrollTop: 0 }
      set({ tabs: [...s.tabs, tab] })
      await loadTabInto(tab, set, get)
      return
    }

    // 预览：复用现有预览标签（脏草稿需确认）
    const preview = s.tabs.find((t) => !t.pinned && t.revision === revision)
    if (preview) {
      if (preview.dirty && !await askConfirm('预览标签有未保存的修改，切换文档将丢弃。继续？')) return
      if (get().activeProjectId !== projectId || get().tabs !== s.tabs) return
      const tab: DocTab = { ...preview, path, revision, mode, draft: '', dirty: false, baseHash: undefined, scrollTop: 0, doc: undefined }
      set({ tabs: s.tabs.map((t) => (t.id === tab.id ? tab : t)) })
      await loadTabInto(tab, set, get)
      return
    }
    const tab: DocTab = { id: newTabId(), path, revision, pinned: false, mode, draft: '', dirty: false, scrollTop: 0 }
    set({ tabs: [...s.tabs, tab] })
    await loadTabInto(tab, set, get)
  },

  async openDoc(path) {
    await get().openTab(path, { pinned: false })
  },

  async activateTab(id) {
    flushMarkdownEditor()
    const before = get()
    if (!before.tabs.some((t) => t.id === id) || before.activeTabId === id) return
    if (before.dirty && autoSaveDocument(before.activeDoc)) await before.saveDoc({ silent: true })
    const s = get()
    if (s.activeProjectId !== before.activeProjectId || s.activeTabId !== before.activeTabId) return
    const target = s.tabs.find((t) => t.id === id)
    if (!target || s.activeTabId === id) return
    // 快照当前标签状态（滚动位置直接读 DOM，避免组件卸载导致监听失效）
    const cur = s.tabs.find((t) => t.id === s.activeTabId)
    const curScroll = document.querySelector('.reader-body')?.scrollTop ?? 0
    if (cur) {
      set({
        tabs: s.tabs.map((t) =>
          t.id === cur.id
            ? { ...t, mode: s.mode, draft: s.draft, dirty: s.dirty, scrollTop: curScroll }
            : t
        )
      })
    }
    await loadTabInto(target, set, get)
  },

  async closeTab(id) {
    const s = get()
    const tab = s.tabs.find((t) => t.id === id)
    if (!tab) return
    if (tab.dirty && !await askConfirm('该标签有未保存的修改，关闭将丢弃。继续？')) return
    if (get().activeProjectId !== s.activeProjectId || get().tabs !== s.tabs) return
    const idx = s.tabs.findIndex((t) => t.id === id)
    const tabs = s.tabs.filter((t) => t.id !== id)
    if (s.activeTabId !== id) {
      set({ tabs })
      return
    }
    const nearest = tabs[Math.min(idx, tabs.length - 1)]
    const next = nearest?.revision === tab.revision ? nearest : tabs.find((item) => item.revision === tab.revision)
    set({ tabs, activeTabId: next?.id ?? null })
    if (next) {
      void loadTabInto(next, set, get)
    } else {
      // 全部标签关闭：清空阅读区状态
      tabRead?.abort()
      tabRead = null
      set({ activeDoc: null, docLoading: false, docError: null, draft: '', dirty: false, annotations: [], composeQuote: null, resourceFocused: false })
    }
  },

  async closeOtherTabs(id) {
    const s = get()
    const target = s.tabs.find((t) => t.id === id)
    if (!target) return
    const closing = s.tabs.filter((t) => t.id !== id)
    if (closing.length === 0) return
    const dirtyCount = closing.filter((t) => t.dirty).length
    if (dirtyCount > 0 && !await askConfirm(`有 ${dirtyCount} 个标签包含未保存的修改，关闭将丢弃。继续？`)) return
    if (get().activeProjectId !== s.activeProjectId || get().tabs !== s.tabs) return
    if (s.activeTabId !== id) {
      // 激活标签被一并关闭：切到保留的 id 标签并加载（id 始终保留，不存在全关分支）
      set({ tabs: [target], activeTabId: id })
      void loadTabInto(target, set, get)
    } else {
      set({ tabs: [target] })
    }
  },

  async closeTabsToRight(id) {
    const s = get()
    const idx = s.tabs.findIndex((t) => t.id === id)
    if (idx < 0) return
    const closing = s.tabs.slice(idx + 1)
    if (closing.length === 0) return
    const dirtyCount = closing.filter((t) => t.dirty).length
    if (dirtyCount > 0 && !await askConfirm(`有 ${dirtyCount} 个标签包含未保存的修改，关闭将丢弃。继续？`)) return
    if (get().activeProjectId !== s.activeProjectId || get().tabs !== s.tabs) return
    const kept = s.tabs.slice(0, idx + 1)
    if (s.activeTabId && closing.some((t) => t.id === s.activeTabId)) {
      // 激活标签在右侧被关：回退激活 id 标签并加载
      set({ tabs: kept, activeTabId: id })
      void loadTabInto(kept[kept.length - 1], set, get)
    } else {
      set({ tabs: kept })
    }
  },

  async closeAllTabs() {
    flushMarkdownEditor()
    const s = get()
    if (s.tabs.length === 0) return
    const dirtyCount = s.tabs.filter((tab) => tab.dirty).length
    if (autoSaveTimer) {
      clearTimeout(autoSaveTimer)
      autoSaveTimer = null
    }
    const confirmed = dirtyCount === 0 || await askConfirm(`有 ${dirtyCount} 个标签包含未保存的修改，关闭全部标签将丢弃这些修改。继续？`)
    const current = get()
    if (current.activeProjectId !== s.activeProjectId) return
    if (!confirmed || current.tabs !== s.tabs) {
      scheduleAutoSave()
      return
    }
    tabRead?.abort()
    tabRead = null
    set({ tabs: [], activeTabId: null, activeDoc: null, docLoading: false, docError: null, draft: '', dirty: false, annotations: [], composeQuote: null, resourceFocused: false })
  },

  pinTab(id) {
    set((s) => ({ tabs: s.tabs.map((t) => (t.id === id ? { ...t, pinned: true } : t)) }))
  },

  reorderTabs(fromId, toId, position) {
    const tabs = [...get().tabs]
    const from = tabs.findIndex((t) => t.id === fromId)
    if (from < 0) return
    const [moved] = tabs.splice(from, 1)
    let to = toId ? tabs.findIndex((t) => t.id === toId) : tabs.length - 1
    if (to < 0) to = tabs.length - 1
    tabs.splice(position === 'after' ? to + 1 : to, 0, moved)
    set({ tabs })
  },

  patchActiveTab(patch) {
    const s = get()
    set({ tabs: s.tabs.map((t) => (t.id === s.activeTabId ? { ...t, ...patch } : t)) })
  },

  setFilter(f) {
    set({ filter: f })
  },

  revealResourceFile(projectId, input) {
    const s = get()
    const project = s.projects.find(({ id }) => id === projectId)
    const path = input.replace(/\\/g, '/')
    if (!project || projectId !== s.activeProjectId || workspaceView(s) !== 'resources' ||
        path.length > 4096 || path.split('/').some((part) => !part || part === '.' || part === '..')) return
    if (filterDocsForProject(s.settings, project) && !isDocumentTabPath(path, s.settings)) {
      s.setSetting('resourceFilterDocsByProject', {
        ...s.settings.resourceFilterDocsByProject, [filterKeyForProject(project)]: false
      })
    }
    if (!s.annPanelOpen) s.toggleAnnPanel()
    set({ resourceFocused: false, filter: '', resourceReveal: { projectId, path } })
  },

  setSelectedDir(p) {
    set({ selectedDir: p })
  },

  setMode(m) {
    // Flushing emits real edits through json-change; serializing an untouched editor can normalize trailing newlines.
    flushMarkdownEditor()
    const s = get()
    const cur = s.tabs.find((t) => t.id === s.activeTabId)
    if (cur) set({ tabs: s.tabs.map((t) => (t.id === cur.id ? { ...t, mode: m } : t)) })
    // 两个模式共用草稿，切换展示方式不能重置未保存的修改。
    set({ mode: m })
  },

  setDraft(d) {
    const s = get()
    if (s.activeDoc?.readOnly) return
    // 脏状态按规范化内容比较：BOM / 换行风格这类不可见差异不算修改（v0.6.3）
    const dirty = s.activeDoc !== null && normalizeDocText(d) !== normalizeDocText(s.activeDoc.content)
    const cur = s.tabs.find((t) => t.id === s.activeTabId)
    // tabs 与 draft 必须在同一次 set 中更新：分两次会让订阅方在中间态
    // 读到「旧 draft + 新 tabs」，编辑器订阅据此误判外部变更而整体重渲染，
    // 导致输入/退格后光标重置到文首（v0.4.3 修复）。
    set(
      cur
        ? { tabs: s.tabs.map((t) => (t.id === cur.id ? { ...t, draft: d, dirty,
          pinned: t.pinned || dirty && !autoSaveDocument(s.activeDoc),
          baseHash: dirty ? t.baseHash ?? s.activeDoc?.hash : undefined } : t)), draft: d, dirty }
        : { draft: d, dirty }
    )
    scheduleAutoSave()
  },

  async saveDoc(options) {
    flushMarkdownEditor()
    const s = get()
    if (!s.activeDoc || s.activeDoc.readOnly || !s.activeProjectId || !s.activeTabId || !s.dirty || s.saving) return
    if (autoSaveTimer) {
      clearTimeout(autoSaveTimer)
      autoSaveTimer = null
    }
    const projectId = s.activeProjectId
    const tabId = s.activeTabId
    const path = s.activeDoc.path
    const content = s.draft
    const baseDoc = s.activeDoc
    set({ saving: true })
    try {
      const baseHash = s.tabs.find((tab) => tab.id === tabId)?.baseHash ?? baseDoc.hash
      const saved = await apiFor<{ hash?: string; size?: number }>(projectId)('PUT', `/api/projects/${projectId}/doc`, { path, content, baseHash })
      projectFilesChanged(projectId, [path])
      const cur = get()
      const active = cur.activeProjectId === projectId && cur.activeTabId === tabId && cur.activeDoc?.path === path
      const savedDocument = { ...baseDoc, content, hash: saved.hash, size: saved.size ?? baseDoc.size }
      const updateTabs = (tabs: DocTab[]) => tabs.map((tab) => {
        if (tab.id !== tabId || tab.path !== path) return tab
        const draft = active ? cur.draft : tab.draft
        const dirty = normalizeDocText(draft) !== normalizeDocText(content)
        return {
          ...tab,
          draft,
          dirty,
          baseHash: dirty ? saved.hash : undefined,
          // 保存后不再以斜体预览态存在：正式固定为独立标签（v0.8.1）
          pinned: true,
          doc: savedDocument
        }
      })
      if (cur.activeProjectId !== projectId) {
        const existing = projectWorkspaces.get(projectId)
        if (existing) projectWorkspaces.set(projectId, { ...existing, tabs: updateTabs(existing.tabs) })
        persistProjectWorkspacesSoon()
      }
      set({
        tabs: cur.activeProjectId === projectId ? updateTabs(cur.tabs) : cur.tabs,
        activeDoc: active ? savedDocument : cur.activeDoc,
        dirty: active ? normalizeDocText(cur.draft) !== normalizeDocText(content) : cur.dirty,
        saving: false
      })
      // 保存不打扰：成功时不弹提示（错误仍提示），v0.8.1
      if (active && get().dirty) scheduleAutoSave()
    } catch (err) {
      set({ saving: false })
      get().toast('err', `保存失败：${err}`)
    }
  },

  async refreshActiveDoc() {
    const s = get()
    const tabId = s.activeTabId
    if (!s.activeDoc || !s.activeProjectId || !tabId) return
    // 图片与 Excel 经 /raw 直读文件，无文本内容可刷新（与外部变更轮询一致跳过）
    if (BINARY_EXT_SET.has(s.activeDoc.ext)) return
    if (s.dirty && !await askConfirm('当前有未保存的修改，刷新将丢弃。继续？')) return
    if (get().activeProjectId !== s.activeProjectId || get().activeTabId !== tabId || get().activeDoc?.path !== s.activeDoc.path || get().draft !== s.draft) return
    try {
      const fresh = await readTextDoc(s.activeProjectId, s.activeDoc.path, undefined, undefined, s.activeDoc.revision)
      // 等待响应期间可能已切换标签/项目：仅仍是同一标签时落地
      const current = get()
      if (!fresh || current.activeProjectId !== s.activeProjectId || current.activeTabId !== tabId ||
        current.activeDoc?.path !== s.activeDoc.path || current.draft !== s.draft) return
      set({
        tabs: current.tabs.map((tab) => tab.id === tabId ? { ...tab, doc: fresh, draft: fresh.content, dirty: false, baseHash: undefined } : tab),
        activeDoc: fresh, draft: fresh.content, dirty: false
      })
      get().toast('ok', '已刷新')
    } catch (err) {
      get().toast('err', `刷新失败：${err}`)
    }
  },

  async loadAnnotations() {
    const s = get()
    if (!s.activeProjectId || !s.activeDoc) return
    if (s.activeDoc.readOnly) {
      set({ annotations: [], composeQuote: null })
      return
    }
    try {
      const r = await apiFor<{ annotations: Annotation[] }>(s.activeProjectId)(
        'GET',
        `/api/projects/${s.activeProjectId}/annotations?doc=${encodeURIComponent(s.activeDoc.path)}`
      )
      if (get().activeProjectId !== s.activeProjectId || get().activeDoc?.path !== s.activeDoc.path) return
      set({ annotations: r.annotations ?? [] })
    } catch {
      if (get().activeProjectId !== s.activeProjectId || get().activeDoc?.path !== s.activeDoc.path) return
      set({ annotations: [] })
    }
  },

  async fsOp(op, args, opts) {
    const projectId = get().activeProjectId
    if (!projectId) return false
    if (get().workspaceRevisions[projectId]) {
      if (!opts?.silent) get().toast('info', '历史快照为只读，请先返回工作区')
      return false
    }
    try {
      await apiFor(projectId)('POST', `/api/projects/${projectId}/fs`, { op, ...args })
    } catch (err) {
      if (!opts?.silent) get().toast('err', `操作失败：${err}`)
      return false
    }
    const changedPaths = op === 'move' ? [args.from, args.to] : [op === 'delete' ? args.from : args.to]
    projectFilesChanged(projectId, changedPaths.filter((path): path is string => !!path))
    invalidateResourceTree(projectId, [...new Set(changedPaths.filter((p): p is string => !!p).map(resourceParent))])
    const s = get()
    if (s.activeProjectId !== projectId) return true

    // 移动：重映射打开标签与当前文档的路径（目录移动按前缀展开）
    if (op === 'move' && args.from && args.to) {
      const from = args.from
      const to = args.to
      const remap = (p: string): string =>
        p === from ? to : p.startsWith(from + '/') ? to + p.slice(from.length) : p
      const tabs = s.tabs.map((t) => ({
        ...t,
        path: remap(t.path),
        doc: t.doc ? { ...t.doc, path: remap(t.doc.path) } : t.doc
      }))
      const activeDocPath = s.activeDoc ? remap(s.activeDoc.path) : null
      set({ tabs, activeDoc: s.activeDoc ? { ...s.activeDoc, path: activeDocPath ?? s.activeDoc.path } : s.activeDoc })
      remapRecentFiles(projectId, from, to)
      if (s.activeDoc && activeDocPath !== s.activeDoc.path) await get().loadAnnotations()
    }

    // 删除：关闭被删路径下的标签（含活动标签，关完落回首个标签）
    if (op === 'delete' && args.from) {
      const from = args.from
      pruneRecentFiles(projectId, from)
      const under = (p: string): boolean => p === from || p.startsWith(from + '/')
      const tabs = s.tabs.filter((t) => !under(t.path))
      if (tabs.length !== s.tabs.length) {
        const closedActive = !tabs.some((t) => t.id === s.activeTabId)
        set({ tabs })
        if (closedActive) {
          const next = tabs[0]
          if (next) await get().activateTab(next.id)
          else set({ activeTabId: null, activeDoc: null, docError: null, draft: '', dirty: false, annotations: [] })
        }
      } else if (s.activeDoc && under(s.activeDoc.path)) {
        await get().loadAnnotations()
      }
    }

    return true
  },

  toggleAnnPanel() {
    set((s) => ({
      annPanelOpen: !s.annPanelOpen,
      // 打开时按当前窗口宽度收敛面板宽，避免与侧栏合力挤没正文
      annPanelWidth: s.annPanelOpen ? s.annPanelWidth : clamp(s.annPanelWidth, ANN_MIN_W, annDynMax(s.sidebarCollapsed, s.sidebarWidth))
    }))
  },

  setComposeQuote(q) {
    set({ composeQuote: q })
  },

  async createAnnotation(text, kind) {
    const s = get()
    const q = s.composeQuote
    if (!s.activeProjectId || !s.activeDoc || !q) return
    try {
      await apiFor(s.activeProjectId)('POST', `/api/projects/${s.activeProjectId}/annotations`, {
        doc: s.activeDoc.path,
        quote: q.quote,
        prefix: q.prefix,
        suffix: q.suffix,
        text,
        kind,
        status: 'open'
      })
      set({ composeQuote: null })
      await get().loadAnnotations()
      get().toast('ok', kind === 'note' ? '笔记已保存' : '批注已保存')
    } catch (err) {
      get().toast('err', `保存失败：${err}`)
    }
  },

  async setAnnStatus(a, status) {
    const s = get()
    if (!s.activeProjectId) return
    await apiFor(s.activeProjectId)('PATCH', `/api/projects/${s.activeProjectId}/annotations`, {
      doc: a.doc,
      id: a.id,
      status
    })
    await get().loadAnnotations()
  },

  async editAnnotation(a, text) {
    const s = get()
    if (!s.activeProjectId) return
    try {
      await apiFor(s.activeProjectId)('PATCH', `/api/projects/${s.activeProjectId}/annotations`, {
        doc: a.doc,
        id: a.id,
        text
      })
      await get().loadAnnotations()
      get().toast('ok', '批注已更新')
    } catch (err) {
      get().toast('err', `批注更新失败：${err}`)
    }
  },

  async deleteAnnotation(a) {
    const s = get()
    if (!s.activeProjectId) return
    await apiFor(s.activeProjectId)(
      'DELETE',
      `/api/projects/${s.activeProjectId}/annotations?doc=${encodeURIComponent(a.doc)}&id=${encodeURIComponent(a.id)}`
    )
    await get().loadAnnotations()
  }
}))

let workspacePersistTimer: ReturnType<typeof setTimeout> | null = null

function snapshotProjectWorkspace(s: State): void {
  if (!s.activeProjectId) return
  const current = s.tabs.find((tab) => tab.id === s.activeTabId)
  const scrollTop = workspaceView(s) === 'resources'
    ? document.querySelector('.reader-body')?.scrollTop ?? current?.scrollTop ?? 0
    : current?.scrollTop ?? 0
  const tabs = s.tabs.map((tab) => tab.id === s.activeTabId
    ? { ...tab, mode: s.mode, draft: s.draft, dirty: s.dirty, scrollTop }
    : tab)
  projectWorkspaces.set(s.activeProjectId, { tabs, activeTabId: s.activeTabId })
}

function persistProjectWorkspacesNow(): void {
  try {
    const saved: Record<string, ProjectWorkspace> = {}
    projectWorkspaces.forEach((workspace, projectId) => {
      saved[projectId] = {
        activeTabId: workspace.activeTabId,
        tabs: workspace.tabs.map((tab) => ({
          ...tab,
          draft: tab.dirty ? tab.draft : '',
          doc: undefined
        }))
      }
    })
    localStorage.setItem(WORKSPACES_KEY, JSON.stringify(saved))
  } catch {
    /* 存储已满或不可用时保留内存工作区 */
  }
}

function persistProjectWorkspacesSoon(): void {
  if (workspacePersistTimer) clearTimeout(workspacePersistTimer)
  workspacePersistTimer = setTimeout(() => {
    workspacePersistTimer = null
    persistProjectWorkspacesNow()
  }, 300)
}

useStore.subscribe((s, prev) => {
  if (
    s.tabs === prev.tabs && s.activeProjectId === prev.activeProjectId && s.activeTabId === prev.activeTabId &&
    s.draft === prev.draft && s.dirty === prev.dirty && s.mode === prev.mode
  ) return
  snapshotProjectWorkspace(s)
  persistProjectWorkspacesSoon()
})

window.addEventListener('beforeunload', () => {
  snapshotProjectWorkspace(useStore.getState())
  persistProjectWorkspacesNow()
})

/** 把 tab 对应文档加载为当前显示（内部）。
 *  有缓存：立即呈现（切换无白闪），随后后台拉取校验新鲜度；
 *  无缓存：首载走 loading，完成后写入标签缓存。 */
async function loadTabInto(
  tab: DocTab,
  set: (partial: Partial<State>) => void,
  get: () => State
): Promise<void> {
  const projectId = get().activeProjectId
  if (!projectId) return
  if (tab.externalUrl) {
    tabRead?.abort()
    tabRead = null
    set({ activeTabId: tab.id, activeDoc: null, docLoading: false, docError: null,
      draft: '', dirty: false, annotations: [], composeQuote: null, mode: 'read', resourceFocused: false })
    return
  }
  const selectedRevision = get().workspaceRevisions[projectId]
  if ((selectedRevision?.sha ?? null) !== (tab.revision ?? null)) {
    const workspaceRevisions = { ...get().workspaceRevisions }
    if (tab.revision) workspaceRevisions[projectId] = selectedRevision ?? { ref: tab.revision, sha: tab.revision, label: tab.revision.slice(0, 7) }
    else delete workspaceRevisions[projectId]
    set({ workspaceRevisions })
  }
  tabRead?.abort()
  tabRead = null
  if (autoSaveTimer) {
    clearTimeout(autoSaveTimer)
    autoSaveTimer = null
  }
  const ext = (tab.path.split('.').pop() ?? '').toLowerCase()
  const isBinary = BINARY_EXT_SET.has(ext)
  const cached = isBinary
    ? ({ path: tab.path, ext, content: '', size: 0, mtime: '', revision: tab.revision, readOnly: !!tab.revision } as DocContent)
    : tab.doc

  const controller = new AbortController()
  if (!isBinary && !tab.dirty) tabRead = controller
  const isCurrent = (): boolean => {
    const current = get()
    return !controller.signal.aborted && current.activeProjectId === projectId && current.activeTabId === tab.id &&
      current.tabs.some((item) => item.id === tab.id && item.path === tab.path)
  }
  set({
    activeTabId: tab.id,
    docLoading: !cached,
    activeDoc: cached ?? null,
    docError: null,
    annotations: [],
    composeQuote: null,
    mode: isBinary ? 'read' : tab.mode,
    draft: tab.dirty ? tab.draft : (cached?.content ?? tab.draft),
    dirty: tab.dirty
  })

  if (cached) {
    pushRecentFile(projectId, tab.path)
    if (isBinary || tab.revision) return
    void get().loadAnnotations()
    if (tab.dirty) {
      scheduleAutoSave()
      return
    }
  }

  try {
    const doc = await readTextDoc(projectId, tab.path, cached, controller.signal, tab.revision)
    if (!doc || !isCurrent()) return
    const current = get()
    if (cached && (current.dirty || current.saving || current.activeDoc !== cached ||
      (doc.mtime === cached.mtime && doc.size === cached.size))) return
    const draft = current.dirty ? current.draft : doc.content
    const dirty = normalizeDocText(draft) !== normalizeDocText(doc.content)
    set({
      tabs: current.tabs.map((item) => item.id === tab.id ? { ...item, doc, draft, dirty, baseHash: dirty ? item.baseHash ?? doc.hash : undefined } : item),
      activeDoc: doc, draft, dirty, docLoading: false
    })
    if (dirty) scheduleAutoSave()
    if (!cached) {
      pushRecentFile(projectId, tab.path)
      if (!tab.revision) void get().loadAnnotations()
    }
  } catch (err) {
    if (!cached && isCurrent()) {
      // 打开失败：保留标签，错误在正文区呈现（含关闭按钮），不再只弹一条 toast
      set({ docLoading: false, docError: String(err instanceof Error ? err.message : err) })
    }
    // 有缓存时后台校验失败保持现状（如远程刚断开）
  } finally {
    if (tabRead === controller) tabRead = null
  }
}
