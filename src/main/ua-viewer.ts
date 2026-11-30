import { app, protocol } from 'electron'
import { randomBytes } from 'node:crypto'
import { access, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ApiInfo, UAViewerMode, UAViewerOpenOptions, UAViewerRemote, UAViewerSession, UAViewerView } from '@shared/types'
import { timberHintsScript } from '@shared/hint-layer'
import { uaViewerTarget } from './ua-viewer-target.js'
import { adaptUAFreshnessLoader, uaDashboardAsset, uaFreshnessPayload } from './ua-viewer-freshness.js'
import { adaptUAOnboarding } from './ua-viewer-onboarding.js'
import { adaptUAViewport } from './ua-viewer-viewport.js'
import { adaptUAChrome } from './ua-viewer-chrome.js'

export const uaViewerScheme = 'timber-ua'
const commitPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const sessionLimit = 8

interface ViewerGraph {
  nodes: { filePath?: string }[]
  project?: { analyzedAt?: string; gitCommitHash?: string; timberSourceFingerprint?: string }
}

interface GraphSnapshot {
  artifactCommit: string
  analysisCommit: string
  graphPath: string
  language: string
  sourceAvailable: boolean
  origin?: UAViewerSession['origin']
  graph: ViewerGraph
  domainGraph?: ViewerGraph
  domainOrigin?: UAViewerSession['domainOrigin']
  domainSources?: UAViewerSession['domainSources']
  diffOverlay?: { changedFiles: string[]; changedNodeIds: string[] }
  codeLessons?: unknown
}

interface ViewerState {
  projectId: string
  remoteInfo?: ApiInfo
  mode: UAViewerMode
  snapshot: GraphSnapshot
  filePaths: Set<string>
  lifetime: AbortController
}

const viewers = new Map<string, ViewerState>()
const vendorRoot = () => join(app.isPackaged ? process.resourcesPath : app.getAppPath(), 'vendor', 'understand-anything-viewer', 'dist')

// The viewer needs real same-origin assets, workers and session storage. Its
// isolated origin never gets the Timber preload, sidecar token, or project path.
export function declareUAViewerScheme(): void {
  // Timber's entry point runs before ready. The smoke harnesses also import
  // the main bundle dynamically, which can happen after Electron is ready.
  if (app.isReady()) return
  protocol.registerSchemesAsPrivileged([{
    scheme: uaViewerScheme,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true }
  }])
}

const responseHeaders = {
  'Content-Security-Policy': "default-src 'none'; base-uri 'none'; form-action 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store'
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status, headers: { ...responseHeaders, 'Content-Type': 'application/json; charset=utf-8' }
  })
}

function errorResponse(status: number, error: string): Response {
  return jsonResponse({ error }, status)
}

function projectAPI(info: ApiInfo, projectId: string, route: string, params: URLSearchParams, signal: AbortSignal): Promise<Response> {
  return fetch(`${info.base}/api/projects/${encodeURIComponent(projectId)}/ua/${route}?${params}`, {
    headers: { 'X-Timber-Token': info.token }, redirect: 'error', signal
  })
}

export async function openUAViewer(
  local: ApiInfo | null, projectKey: string, ref: string, mode: UAViewerMode = 'git', options?: UAViewerOpenOptions, remote?: UAViewerRemote
): Promise<UAViewerSession> {
  const { projectId, info, remoteInfo } = uaViewerTarget(local, projectKey, remote)
  if (mode !== 'git' && mode !== 'workspace') throw new Error('无效的图谱来源')
  const requestedView = options?.view
  const requestedSource = options?.domainSource
  if (requestedView !== undefined && requestedView !== 'domain' && requestedView !== 'structural') throw new Error('无效的 UA 视图')
  if (requestedSource !== undefined && requestedSource !== 'understand-anything' && requestedSource !== 'timber') {
    throw new Error('无效的业务图来源')
  }
  const workspace = mode === 'workspace'
  if (!workspace && (typeof ref !== 'string' || !ref || ref.length > 512)) throw new Error('无效的 Git 版本')
  try {
    await access(join(vendorRoot(), 'index.html'))
  } catch {
    throw new Error('未找到内置的 Understand-Anything Viewer')
  }
  const params = new URLSearchParams(workspace ? {} : { ref })
  if (workspace && requestedSource) params.set('domainSource', requestedSource)
  if (workspace && options?.structureSource === 'timber') params.set('structureSource', 'timber')
  const response = await projectAPI(info, projectId, workspace ? 'workspace/graph' : 'graph', params, AbortSignal.timeout(45_000))
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: string } | null
    const missing = workspace ? '工作区没有 Understand-Anything 图谱' : '所选提交没有 Understand-Anything 图谱'
    throw new Error(body?.error || (response.status === 404 ? missing : '无法读取 Understand-Anything 图谱'))
  }
  const snapshot = await response.json() as GraphSnapshot
  if (!Array.isArray(snapshot?.graph?.nodes)) throw new Error('无法识别图谱节点')
  if (!workspace && (!commitPattern.test(snapshot.artifactCommit) ||
      (snapshot.sourceAvailable && !commitPattern.test(snapshot.analysisCommit)))) {
    throw new Error('无法识别图谱的 Git 版本')
  }
  const filePaths = new Set<string>()
  for (const graph of [snapshot.graph, snapshot.domainGraph]) {
    // The sidecar omits domain source anchors when their version cannot be
    // matched to the source this session is allowed to open.
    for (const node of graph?.nodes ?? []) {
      if (typeof node?.filePath === 'string') filePaths.add(node.filePath)
    }
  }
  const sessionId = randomBytes(24).toString('hex')
  if (viewers.size >= sessionLimit) closeUAViewer(viewers.keys().next().value!)
  viewers.set(sessionId, { projectId, remoteInfo, mode, snapshot, filePaths, lifetime: new AbortController() })
  const overlay = snapshot.diffOverlay
  const domainOrigin = snapshot.domainGraph ? snapshot.domainOrigin ?? 'understand-anything' : undefined
  const structureAvailable = !/(?:^|\/)domain-graph\.json$/.test(snapshot.graphPath)
  const analyzed = workspace && structureAvailable ? snapshot.graph.project : undefined
  const fingerprint = analyzed?.timberSourceFingerprint
  const analyzedAt = analyzed?.analyzedAt
  const view: UAViewerView = domainOrigin && (requestedView === 'domain' || !structureAvailable) ? 'domain' : 'structural'
  const viewerParams = new URLSearchParams({ token: sessionId })
  if (view === 'domain') viewerParams.set('view', view)
  return {
    url: `${uaViewerScheme}://${sessionId}/index.html?${viewerParams}`,
    sessionId,
    mode,
    origin: snapshot.origin,
    artifactCommit: snapshot.artifactCommit,
    analysisCommit: snapshot.analysisCommit,
    graphPath: snapshot.graphPath,
    sourceAvailable: snapshot.sourceAvailable,
    view,
    structureAvailable,
    domainOrigin,
    domainSources: snapshot.domainSources ?? (domainOrigin ? [domainOrigin] : undefined),
    workspaceAnalysis: fingerprint || analyzedAt ? { fingerprint, analyzedAt } : undefined,
    changeSummary: overlay?.changedFiles.length
      ? { files: overlay.changedFiles.length, matchedNodes: overlay.changedNodeIds.length } : undefined
  }
}

export function closeUAViewer(sessionId: string): void {
  viewers.get(sessionId)?.lifetime.abort()
  viewers.delete(sessionId)
}

export function closeUAViewers(): void {
  for (const key of viewers.keys()) closeUAViewer(key)
}

const staticTypes: Record<string, string> = {
  js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8',
  html: 'text/html; charset=utf-8', ico: 'image/x-icon', svg: 'image/svg+xml',
  wasm: 'application/wasm', woff2: 'font/woff2', woff: 'font/woff'
}

async function staticResponse(pathname: string): Promise<Response> {
  const asset = pathname === '/' ? 'index.html' : pathname.slice(1)
  const type = staticTypes[asset.split('.').at(-1) ?? '']
  if (!type || !/^(?:index\.html|favicon\.(?:svg|ico)|assets\/[\w.-]+-[\w-]+\.(?:js|css|wasm|woff2?))$/.test(asset)) {
    return errorResponse(404, '没有此 Viewer 资源')
  }
  if (asset === 'assets/timber-hints-v1.js') {
    return new Response(timberHintsScript(false), { headers: { ...responseHeaders, 'Content-Type': type } })
  }
  try {
    const data = await readFile(join(vendorRoot(), asset))
    const body = asset === uaDashboardAsset
      ? adaptUAChrome(adaptUAViewport(adaptUAOnboarding(adaptUAFreshnessLoader(data.toString('utf8')))))
      : new Uint8Array(data)
    return new Response(body, {
      headers: { ...responseHeaders, 'Content-Type': type }
    })
  } catch {
    return errorResponse(404, '没有此 Viewer 资源')
  }
}

const dataRoutes = new Set([
  '/knowledge-graph.json', '/file-content.json', '/config.json', '/staleness.json',
  '/meta.json', '/domain-graph.json', '/diff-overlay.json', '/code-lessons.json'
])

export function registerUAViewer(getApiInfo: () => ApiInfo | null): void {
  protocol.handle(uaViewerScheme, async (request) => {
    if (request.method !== 'GET') return errorResponse(405, '图谱仅供查看')
    const url = new URL(request.url)
    const viewer = viewers.get(url.hostname)
    if (!viewer) return errorResponse(404, '图谱标签页已关闭')
    if (!dataRoutes.has(url.pathname)) return staticResponse(url.pathname)
    if (url.searchParams.get('token') !== url.hostname) return errorResponse(403, '无法访问该图谱')

    const { snapshot } = viewer
    const workspace = viewer.mode === 'workspace'
    switch (url.pathname) {
      case '/knowledge-graph.json': return jsonResponse(snapshot.graph)
      case '/domain-graph.json':
      case '/diff-overlay.json':
      case '/code-lessons.json': {
        const data = url.pathname === '/domain-graph.json' ? snapshot.domainGraph
          : url.pathname === '/diff-overlay.json' ? snapshot.diffOverlay : snapshot.codeLessons
        return data ? jsonResponse(data) : errorResponse(404, '此图谱没有对应的可选数据')
      }
      case '/config.json': return jsonResponse({ outputLanguage: snapshot.language, autoUpdate: false })
      case '/meta.json': return jsonResponse({ gitCommitHash: snapshot.analysisCommit, lastAnalyzedAt: snapshot.graph.project?.analyzedAt })
      case '/staleness.json':
        return jsonResponse(uaFreshnessPayload(workspace, snapshot.sourceAvailable, snapshot.analysisCommit))
      case '/file-content.json': {
        const path = url.searchParams.get('path') ?? ''
        if (!path || !viewer.filePaths.has(path)) return errorResponse(404, '文件不在此图谱中')
        if (!snapshot.sourceAvailable) return errorResponse(409, workspace ? '工作区源码不可读取' : '图谱的分析提交不可读取')
        const info = viewer.remoteInfo ?? getApiInfo()
        if (!info) return errorResponse(503, '本地项目服务尚未就绪')
        try {
          const source = await projectAPI(info, viewer.projectId, workspace ? 'workspace/source' : 'source',
            new URLSearchParams(workspace ? { path } : { commit: snapshot.analysisCommit, path }),
            AbortSignal.any([request.signal, viewer.lifetime.signal, AbortSignal.timeout(25_000)]))
          return new Response(source.body, { status: source.status, headers: { ...responseHeaders, 'Content-Type': 'application/json; charset=utf-8' } })
        } catch {
          return errorResponse(503, workspace ? '无法读取当前工作区源码' : '无法读取固定提交中的源码')
        }
      }
      default: return errorResponse(404, '没有此 Viewer 资源')
    }
  })
}
