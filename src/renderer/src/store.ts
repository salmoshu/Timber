import { create, type StoreApi } from 'zustand'
import { BUILD_FILE_SELECTORS, CLANGD_EXTENSIONS, buildLanguageForPath } from '@shared/code'
import { DOC_FORMAT_GROUPS } from '@shared/types'
import type { Project, RemoteConfig, Annotation, AnnotationKind, ArchRefs, ArchResult, ArchSpec, CommitDetail, CommitInfo, DocContent } from '@shared/types'
import { api, apiWith, apiInfo, type ApiCall, type ApiOpts } from './api'
import { loadRemotes, remoteBase, remoteProjectRoute, type ConnectParams, type LogLine } from './utils/remote'
import { applyAppearance, filterDocsForProject, filterKeyForProject, loadSettings, saveSettings, type AppSettings } from './utils/settings'
import { flushMarkdownEditor } from './utils/markdownEditorRuntime'
import { readProjectActivity, type ProjectActivity } from './utils/projectActivity'
import {
  rememberProjectView, snapshotProjectWorkspace, flushWorkspaceBackup
} from './stores/workspacePersistence'
import { createDocumentSaves } from './stores/documentSaves'
import { createDocumentStore } from './stores/documentStore'
import { createProjectStore } from './stores/projectStore'
import { createRevisionStore } from './stores/revisionStore'
import { createFileOperations, type FsOp, type FsArgs, type FsOptions } from './stores/fileOperations'
export type { FsOp } from './stores/fileOperations'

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
  /** 重启后恢复的内容需要显式保存或继续编辑，不能自动覆盖已有文件。 */
  recovered?: boolean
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

let toastSeq = 1

export interface State {
  ready: boolean
  removingProjects: boolean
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
  openRemoteProject(remoteId: string, projectId?: string, path?: string): Promise<void>
  /** 断开连接：远程条目保留在列表中（未连接占位，可 ⟳ 重连），其项目从列表消失 */
  disconnectRemote(remoteId: string): void
  /** 从列表移除：远程条目彻底移除，不再呈现（不影响远端文件） */
  removeRemote(remoteId: string): Promise<void>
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
  removeProject(id: string, displayName?: string): Promise<void>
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
   * 批注锚点由 sidecar 在 move/delete 时同步迁移。
   */
  fsOp(op: FsOp, args: FsArgs, opts?: FsOptions): Promise<boolean>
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

export function resourceFocusActive(s: State): boolean {
  return s.resourceFocused && !!s.activeTabId && workspaceView(s) === 'resources' && !s.settingsOpen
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
  if (projectId?.includes(':') && !remote?.connected) {
    return async () => { throw new Error('远程项目已断开，请先重新连接') }
  }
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
  if (projectId?.includes(':') && !remote?.connected) throw new Error('远程项目已断开，请先重新连接')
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

/** Shared dependencies are injected once. The UI continues to subscribe to a single atomic state. */
export interface StoreContext {
  get: StoreApi<State>['getState']
  set: StoreApi<State>['setState']
  apiFor: typeof apiFor
  apiCallFor: typeof apiCallFor
  isReaderPath: typeof isReaderPath
  projectFilesChanged: typeof projectFilesChanged
  invalidateResourceTree: typeof invalidateResourceTree
  saves: ReturnType<typeof createDocumentSaves>
  navigation: { epoch: number; revisionRequest: number }
}

export const useStore = create<State>((set, get) => {
  const saves = createDocumentSaves({
    get, set,
    write: (id, body) => apiFor<{ hash?: string; size?: number }>(id)('PUT', `/api/projects/${id}/doc`, body),
    changed: projectFilesChanged
  })
  const ctx: StoreContext = {
    get, set, apiFor, apiCallFor, isReaderPath, projectFilesChanged, invalidateResourceTree, saves,
    navigation: { epoch: 0, revisionRequest: 0 }
  }
  const documents = createDocumentStore(ctx)
  const revisions = createRevisionStore(ctx, documents)
  return {
    ...documents.actions,
    ...revisions.actions,
    ...createProjectStore(ctx, documents, revisions),
    ready: false,
    removingProjects: false,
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

    toast(kind, text) {
      const id = toastSeq++
      set((s) => ({ toasts: [...s.toasts, { id, kind, text }] }))
      setTimeout(() => {
        set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }))
      }, 3200)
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
        if (get().activeProjectId !== s.activeProjectId || get().activeTabId !== s.activeTabId || get().activeDoc?.path !== s.activeDoc.path || get().activeDoc?.readOnly) return
        set({ annotations: r.annotations ?? [] })
      } catch {
        if (get().activeProjectId !== s.activeProjectId || get().activeTabId !== s.activeTabId || get().activeDoc?.path !== s.activeDoc.path || get().activeDoc?.readOnly) return
        set({ annotations: [] })
      }
    },

    fsOp: createFileOperations({
      get, set, hold: saves.hold, epoch: () => ctx.navigation.epoch,
      request: (id, op, args) => apiFor(id)('POST', `/api/projects/${id}/fs`, { op, ...args }),
      changed: (id, paths) => {
        projectFilesChanged(id, paths)
        invalidateResourceTree(id, [...new Set(paths.map(resourceParent))])
      },
      load: documents.load
    }),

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
  }
})

useStore.subscribe((s, prev) => {
  if (s.tabs === prev.tabs && s.activeProjectId === prev.activeProjectId && s.activeTabId === prev.activeTabId) return
  snapshotProjectWorkspace(s)
})

window.addEventListener('beforeunload', (event) => {
  try {
    flushMarkdownEditor()
    const s = useStore.getState()
    snapshotProjectWorkspace(s, true)
    if (flushWorkspaceBackup()) return
  } catch { /* Guard the window even if the editor itself fails to flush. */ }
  event.preventDefault()
  event.returnValue = false
  useStore.getState().toast('err', '无法备份未保存的内容，已暂停退出。请保存文件或检查磁盘空间后重试')
})
