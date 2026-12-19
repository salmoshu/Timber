// sidecar HTTP API 封装。
// Electron 模式下经 preload 桥拿 base/token；纯 Web 预览（dev:web）回退到
// 手动启动的 sidecar（127.0.0.1:37123 / dev-token）。
// 远程项目经 apiWith() 走远端 timberd（见 utils/remote.ts 的 apiRoute）。
import type { ApiInfo, ArchInsights, ArchInsightsResult, ArchRefsResult, ArchResult, ArchSpec, CommitDetail, CommitInfo, EntireCatalogResult, EntireCheckpointResult, EntireCouplingResult, EntireSearchResult, EntireSetupStatus, EntireSyncResult, EntireTranscriptResult } from '@shared/types'

let cached: ApiInfo | null = null

export async function apiInfo(): Promise<ApiInfo> {
  if (cached) return cached
  if (window.timber) {
    const info = await window.timber.getApiInfo()
    if (info) {
      cached = info
      return info
    }
  }
  // 纯 Web 预览回退
  cached = { base: 'http://127.0.0.1:37123', token: 'dev-token' }
  return cached
}

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message)
    this.name = 'ApiError'
  }
}

export interface ApiOpts {
  signal?: AbortSignal
  /** NDJSON 过程事件；最终结果仍由 apiWith 的返回值交付 */
  onEvent?: (event: Record<string, unknown>) => void
}

async function readNdjson<T>(response: Response, { onEvent, signal }: ApiOpts): Promise<T> {
  if (!response.body) throw new Error('服务未返回过程流')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let result: T | undefined
  let hasResult = false
  const consume = (line: string): void => {
    const text = line.trim()
    if (!text) return
    const event = JSON.parse(text) as Record<string, unknown>
    if (event.event === 'result') {
      result = event.result as T
      hasResult = true
    } else {
      onEvent?.(event)
    }
  }
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    signal?.throwIfAborted()
    while (!hasResult) {
      const { done, value } = await reader.read()
      signal?.throwIfAborted()
      buffer += decoder.decode(value, { stream: !done })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        consume(line)
        if (hasResult) break
      }
      if (done) {
        if (!hasResult) consume(buffer)
        break
      }
    }
    if (!hasResult) throw new Error('服务连接中断，请重试')
    return result as T
  } finally {
    signal?.removeEventListener('abort', cancel)
    cancel()
  }
}

export async function apiWith<T = unknown>(
  base: string,
  token: string,
  method: string,
  path: string,
  body?: unknown,
  opts?: ApiOpts
): Promise<T> {
  let r: Response
  try {
    r = await fetch(base + path, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'X-Timber-Token': token
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: opts?.signal
    })
  } catch (e) {
    if (e instanceof TypeError) {
      throw new Error('本地 timberd 服务不可用（连接失败）；若刚被关闭会自动重启恢复，请稍候重试')
    }
    throw e
  }
  if (!r.ok) {
    const data = (await r.json().catch(() => ({}))) as { error?: string; code?: string }
    throw new ApiError(data.error ?? `HTTP ${r.status}`, r.status, data.code)
  }
  if (opts?.onEvent && (r.headers.get('content-type') ?? '').includes('application/x-ndjson')) {
    return readNdjson<T>(r, opts)
  }
  return (await r.json().catch(() => ({}))) as T
}

export async function api<T = unknown>(
  method: string,
  path: string,
  body?: unknown,
  opts?: ApiOpts
): Promise<T> {
  const { base, token } = await apiInfo()
  return apiWith<T>(base, token, method, path, body, opts)
}

// sidecar 自动重启后地址可能变化，热更新缓存
window.timber?.onApiInfoChanged?.((info) => {
  cached = info
})

/** API 调用器签名（本地 api / 远程 apiFor 均可注入）；opts.signal 用于可取消的长请求（AI 生成） */
export type ApiCall = <T = unknown>(
  method: string,
  path: string,
  body?: unknown,
  opts?: ApiOpts
) => Promise<T>

/** git log 分页列表 */
export async function gitLog(
  id: string,
  { skip = 0, limit = 100, query = '', ref = 'HEAD', signal }: { skip?: number; limit?: number; query?: string; ref?: string; signal?: AbortSignal },
  call: ApiCall = api
): Promise<{ commits?: CommitInfo[]; total?: number; error?: string }> {
  const params = new URLSearchParams({ limit: String(limit), skip: String(skip), q: query, ref })
  return call(
    'GET',
    `/api/projects/${id}/git/log?${params}`, undefined, { signal }
  )
}

/** git show 提交详情 */
export async function gitShow(id: string, sha: string, call: ApiCall = api): Promise<CommitDetail> {
  return call<CommitDetail>('GET', `/api/projects/${id}/git/show/${encodeURIComponent(sha)}`)
}

/** 架构快照可选 ref（HEAD + branches + tags） */
export function archRefs(id: string, call: ApiCall = api, signal?: AbortSignal): Promise<ArchRefsResult> {
  return call('GET', `/api/projects/${id}/arch/refs`, undefined, { signal })
}

export function entireStatus(id: string, call: ApiCall, signal: AbortSignal): Promise<EntireSetupStatus> {
  return call('GET', `/api/projects/${id}/entire/status`, undefined, { signal })
}

export function entireEnable(id: string, call: ApiCall, agent: 'codex' | 'kimi' = 'codex', receipt?: string): Promise<EntireSetupStatus> {
  return call('POST', `/api/projects/${id}/entire/enable`, { agent, receipt })
}

export function entireApproveCodex(id: string, receipt: string, call: ApiCall): Promise<EntireSetupStatus> {
  return call('POST', `/api/projects/${id}/entire/codex/approve`, { receipt })
}

export function entireInstall(id: string, call: ApiCall): Promise<EntireSetupStatus> {
  return call('POST', `/api/projects/${id}/entire/install`)
}

export function entireSessions(id: string, offset: number, call: ApiCall, signal: AbortSignal): Promise<EntireCatalogResult> {
  return call('GET', `/api/projects/${id}/entire/sessions?offset=${offset}`, undefined, { signal })
}

/**
 * 架构 spec：成功响应为 spec JSON 本体（顶层含 diagram_type），
 * 失败为 { ok:false, error }（如 no-source/no-commits/not-a-repo），统一规整为 ArchResult。
 */
export async function archSpec(id: string, ref: string, call: ApiCall = api): Promise<ArchResult> {
  const data = await call<Record<string, unknown>>(
    'GET',
    `/api/projects/${id}/arch/spec?ref=${encodeURIComponent(ref)}`
  )
  if (typeof data.diagram_type === 'string') return { ok: true, spec: data as unknown as ArchSpec }
  // 错误响应形态 { ok:false, error }（no-source/no-commits/not-a-repo 等）
  const err = 'error' in data ? data.error : undefined
  return { ok: false, error: typeof err === 'string' ? err : 'unknown' }
}

/**
 * 架构洞察：组件热度 / 循环依赖 / IPC 通道等聚合分析。
 * 成功响应顶层 ok:true，失败为 { ok:false, error }（no-commits/unknown-ref/no-source/not-a-repo）。
 */
export async function archInsights(
  id: string,
  ref: string,
  call: ApiCall = api
): Promise<ArchInsightsResult> {
  const data = await call<Record<string, unknown>>(
    'GET',
    `/api/projects/${id}/arch/insights?ref=${encodeURIComponent(ref)}`
  )
  if (data.ok === true) return data as unknown as ArchInsights
  const err = 'error' in data ? data.error : undefined
  return { ok: false, error: typeof err === 'string' ? err : 'unknown' }
}

// ---- Entire AI 会话记录（只读 git 对象；全部支持远程项目经 timberd） ----

/** checkpoint 聚合详情（会话元数据 + 首条 prompt）；not-synced 表示 ref 未同步 */
export async function entireCheckpoint(
  id: string,
  checkpointId: string,
  call: ApiCall = api
): Promise<EntireCheckpointResult> {
  return call<EntireCheckpointResult>(
    'GET',
    `/api/projects/${id}/entire/checkpoint?id=${encodeURIComponent(checkpointId)}`
  )
}

/** 单会话 transcript.jsonl（已解析行；超过 200KB 时保留末尾最近消息） */
export async function entireTranscript(
  id: string,
  checkpointId: string,
  session = 0,
  call: ApiCall = api
): Promise<EntireTranscriptResult> {
  return call<EntireTranscriptResult>(
    'GET',
    `/api/projects/${id}/entire/transcript?id=${encodeURIComponent(checkpointId)}&session=${session}`
  )
}

/** 逻辑耦合：同 checkpoint 文件共现统计 */
export async function entireCoupling(
  id: string,
  limit = 200,
  call: ApiCall = api
): Promise<EntireCouplingResult> {
  return call<EntireCouplingResult>('GET', `/api/projects/${id}/entire/coupling?limit=${limit}`)
}

/** 从远端拉取 checkpoint refs */
export async function entireSync(id: string, call: ApiCall = api): Promise<EntireSyncResult> {
  return call<EntireSyncResult>('POST', `/api/projects/${id}/entire/sync`)
}

/** 跨 checkpoint 全文搜索 */
export async function entireSearch(
  id: string,
  q: string,
  call: ApiCall = api
): Promise<EntireSearchResult> {
  return call<EntireSearchResult>(
    'GET',
    `/api/projects/${id}/entire/search?q=${encodeURIComponent(q)}`
  )
}

// ---- AI 架构图（sidecar 生成 archify spec；优先 OpenAI 兼容接口，回退本机 agent CLI） ----

export interface AiArchUsage {
  inputTokens: number
  outputTokens: number
}

export interface AiConversationExchange {
  prompt: string
  answer: string
}

export interface AiArchProgress {
  stage: string
  status?: 'running' | 'done' | 'error'
  label: string
  detail?: string
  toolId?: string
  toolKind?: 'command' | 'read' | 'write' | 'search' | 'tool'
  toolName?: string
  output?: string
  outputTruncated?: boolean
  exitCode?: number
  files?: { path: string; kind: 'added' | 'modified' | 'deleted' }[]
  text?: string
  usage?: AiArchUsage
}

/** AI 架构生成结果；ok:false 时 error 分层：no-cli / exec / timeout / parse / api */
export interface AiArchResult {
  ok: boolean
  spec?: ArchSpec
  answer?: string
  /** CLI 模式的 agent 名（kimi | codex） */
  cli?: string
  /** 生成后端：cli | api（v0.6.3，OpenAI 兼容接口） */
  backend?: string
  /** api 后端使用的模型名 */
  model?: string
  error?: string
  message?: string
  output?: string
}

/** AI 生成架构 spec：长请求（读项目再成图），必须可经 signal 取消；
 *  ai 三项齐全时 sidecar 优先走 OpenAI 兼容接口，否则探测本机 CLI */
export interface AiArchAgentOptions {
  model?: string
  effort?: string
  speed?: string
  permission?: string
}

export async function archAiGenerate(
  id: string,
  prompt: string,
  signal: AbortSignal,
  call: ApiCall = api,
  options?: {
    action: 'edit' | 'ask' | 'optimize'
    timeoutMinutes?: number
    agent?: 'auto' | 'kimi' | 'codex' | 'api'
    options?: AiArchAgentOptions
    context: import('./components/ArchAiPanel').ArchAiContext
    ai?: import('./utils/settings').AiSettings
    history?: AiConversationExchange[]
    onSource?: (spec: ArchSpec) => void
    onProgress?: (event: AiArchProgress) => void
  }
): Promise<AiArchResult> {
  return call<AiArchResult>(
    'POST',
    `/api/projects/${id}/ai/arch`,
    {
      prompt, action: options?.action, agent: options?.agent, options: options?.options,
      timeoutMinutes: options?.timeoutMinutes,
      optimizeTimeoutMinutes: options?.action === 'optimize' ? options.timeoutMinutes : undefined,
      context: options?.context, ref: options?.context.ref, ai: options?.ai, stream: true, markdown: true, history: options?.history
    },
    {
      signal,
      onEvent: (event) => {
        if (event.event === 'source') {
          const spec = event.spec as ArchSpec | undefined
          if (spec?.diagram_type === 'architecture' && Array.isArray(spec.components)) options?.onSource?.(spec)
          return
        }
        if (event.event !== 'progress' || typeof event.label !== 'string') return
        const status = event.status === 'running' || event.status === 'done' || event.status === 'error' ? event.status : undefined
        const usage = event.usage as Partial<AiArchUsage> | undefined
        const kind = event.toolKind
        const files = Array.isArray(event.files) ? event.files.flatMap<NonNullable<AiArchProgress['files']>[number]>((file: unknown) => {
          if (!file || typeof file !== 'object' || !('path' in file) || typeof file.path !== 'string' || !file.path || !('kind' in file)) return []
          const change = file.kind
          return change === 'added' || change === 'modified' || change === 'deleted' ? [{ path: file.path, kind: change }] : []
        }) : undefined
        options?.onProgress?.({
          stage: typeof event.stage === 'string' ? event.stage : 'agent',
          status,
          label: event.label,
          detail: typeof event.detail === 'string' ? event.detail : undefined,
          toolId: typeof event.toolId === 'string' ? event.toolId : undefined,
          toolKind: kind === 'command' || kind === 'read' || kind === 'write' || kind === 'search' || kind === 'tool' ? kind : undefined,
          toolName: typeof event.toolName === 'string' ? event.toolName : undefined,
          output: typeof event.output === 'string' ? event.output : undefined,
          outputTruncated: typeof event.outputTruncated === 'boolean' ? event.outputTruncated : undefined,
          exitCode: typeof event.exitCode === 'number' && Number.isInteger(event.exitCode) ? event.exitCode : undefined,
          files,
          text: typeof event.text === 'string' ? event.text : undefined,
          usage: typeof usage?.inputTokens === 'number' && typeof usage.outputTokens === 'number'
            ? { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens } : undefined
        })
      }
    }
  )
}

/** 设置页「测试连接」：sidecar 用给定配置发一条最小消息验证可用性 */
export async function aiTest(
  cfg: import('./utils/settings').AiSettings
): Promise<{ ok: boolean; model?: string; message?: string; error?: string }> {
  return api('POST', '/api/ai/test', cfg)
}

/** agent CLI 探测（AI 面板提示当前可用后端；远程项目探测的是远端机器） */
export interface AiCliConnectionStatus {
  cli: 'kimi' | 'codex' | null
  installed: boolean
  authenticated: boolean
  version?: string
  path?: string
}

export async function aiCliStatus(projectId: string | null, call: ApiCall = api, agent?: 'kimi' | 'codex', signal?: AbortSignal): Promise<AiCliConnectionStatus> {
  const prefix = projectId ? `/api/projects/${projectId}` : '/api'
  return call<AiCliConnectionStatus>('GET', `${prefix}/ai/cli${agent ? `?agent=${agent}` : ''}`, undefined, { signal })
}

export async function aiCliLogin(agent: 'kimi' | 'codex'): Promise<{ ok: boolean; message?: string }> {
  return api('POST', '/api/ai/cli/login', { agent })
}
