import { api } from '../api'
import { apiCallFor, useStore } from '../store'
import { archRuntimeOptionsForAgent, type ArchAgentBackend, type ArchAgentKind } from './archAgentOptions'

interface KnowledgeHead {
  ref: string
  commit: string
}

export interface KnowledgePin extends KnowledgeHead {
  projectId: string
  name: string
  fileCount: number
  chunkCount: number
  skipped: number
  limited: boolean
}

export interface KnowledgeBase {
  id: string
  name: string
  sources: KnowledgePin[]
  revision: number
  createdAt: string
  updatedAt: string
}

interface KnowledgeSource {
  projectId: string
  name: string
}

interface KnowledgeChanges {
  added: number
  modified: number
  removed: number
  reused: number
}

interface KnowledgeIndexResult extends Omit<KnowledgePin, 'projectId' | 'name' | 'ref'> {
  changes: KnowledgeChanges
}

interface KnowledgeHit {
  path: string
  commit: string
  firstLine: number
  lastLine: number
  text: string
  score: number
}

export interface KnowledgeEvidence extends KnowledgeHit {
  projectId: string
  projectName: string
}

export interface KnowledgeFile {
  path: string
  commit: string
  firstLine: number
  lastLine: number
  totalLines: number
  text: string
  truncated: boolean
}

export const KNOWLEDGE_SKILL_LABELS = {
  '': '不启用',
  'humanizer-zh': 'Humanizer-ZH（中文）',
  humanizer: 'Humanizer（英文）'
} as const

export type KnowledgeWritingSkill = keyof typeof KNOWLEDGE_SKILL_LABELS

export interface KnowledgeAnswer {
  answer: string
  provider: ArchAgentBackend
  citationCount: number
  skill?: Exclude<KnowledgeWritingSkill, ''>
}

const basesPath = '/api/knowledge/bases'

export function knowledgeError(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

export function listKnowledgeBases(signal: AbortSignal) {
  return api<KnowledgeBase[]>('GET', basesPath, undefined, { signal })
}

export function deleteKnowledgeBase(id: string, signal: AbortSignal) {
  return api<{ ok: boolean }>('DELETE', basesPath + '/' + encodeURIComponent(id), undefined, { signal })
}

async function projectRequest<T>(
  source: KnowledgeSource,
  method: string,
  route: string,
  signal: AbortSignal,
  body?: unknown
): Promise<T> {
  signal.throwIfAborted()
  const { projectId, name } = source
  if (!useStore.getState().projects.some((project) => project.id === projectId)) {
    throw new Error(`${name} · 项目未连接或已从 Timber 移除`)
  }
  try {
    return await apiCallFor(projectId)<T>(method, `/api/projects/${projectId}/knowledge/${route}`, body, { signal })
  } catch (error) {
    signal.throwIfAborted()
    const message = knowledgeError(error)
    if (message === 'HTTP 404' && projectId.includes(':')) throw new Error(`${name} · 远端 timberd 尚未支持知识库，请更新服务端`)
    if (projectId.includes(':') && message.includes('连接失败')) throw new Error(`${name} · 无法连接远端 timberd`)
    throw new Error(`${name} · ${message}`)
  }
}

export async function saveKnowledgeBase(
  name: string,
  sources: KnowledgeSource[],
  previous: KnowledgeBase | undefined,
  signal: AbortSignal,
  onProgress: (label: string, done: number, total: number) => void
): Promise<{ base: KnowledgeBase; changes: KnowledgeChanges; changed: boolean }> {
  const total = sources.length * 2
  const changes = { added: 0, modified: 0, removed: 0, reused: 0 }
  const oldSources = new Map(previous?.sources.map((pin) => [pin.projectId, pin]))
  const pending: { source: KnowledgeSource; head: KnowledgeHead; past?: KnowledgePin }[] = []
  // Pin every source before any long-running index operation starts.
  for (const source of sources) {
    const past = oldSources.get(source.projectId)
    onProgress(`正在读取 ${source.name} 的 Git 提交`, pending.length, total)
    const ref = new URLSearchParams({ ref: past?.ref ?? '' })
    const head = past?.ref === 'HEAD' ? { ref: past.ref, commit: past.commit }
      : await projectRequest<KnowledgeHead>(source, 'GET', `head?${ref}`, signal)
    pending.push({ source, head, past })
  }
  const pins: KnowledgePin[] = []
  let changed = !previous
  for (const { source, head, past } of pending) {
    onProgress(`正在索引 ${source.name}  ·  ${head.commit.slice(0, 8)}`, sources.length + pins.length, total)
    const result = await projectRequest<KnowledgeIndexResult>(source, 'POST', 'index', signal,
      { commit: head.commit, previousCommit: past?.commit })
    const { changes: delta, ...stats } = result
    if (!past || past.commit !== head.commit || past.ref !== head.ref || past.fileCount !== stats.fileCount ||
      past.chunkCount !== stats.chunkCount || past.skipped !== stats.skipped || past.limited !== stats.limited) changed = true
    for (const key of Object.keys(changes) as (keyof KnowledgeChanges)[]) changes[key] += delta[key]
    pins.push({ ...source, ...head, ...stats })
  }
  signal.throwIfAborted()
  if (previous && !changed) return { base: previous, changes, changed }
  onProgress('正在保存知识库快照', total, total)
  const base = await api<KnowledgeBase>(previous ? 'PUT' : 'POST', previous ? `${basesPath}/${previous.id}` : basesPath,
    { name, sources: pins, revision: previous?.revision }, { signal })
  return { base, changes, changed }
}

export async function searchKnowledge(sources: KnowledgePin[], query: string, signal: AbortSignal) {
  const results = await Promise.allSettled(sources.map(async (source) => {
    const params = new URLSearchParams({ commit: source.commit, q: query, limit: '6' })
    const hits = await projectRequest<KnowledgeHit[]>(source, 'GET', `search?${params}`, signal)
    return hits.map((hit): KnowledgeEvidence => ({ ...hit, projectId: source.projectId, projectName: source.name }))
  }))
  signal.throwIfAborted()
  const successful = results.flatMap((result) => result.status === 'fulfilled' ? [result.value] : [])
  const warnings = results.flatMap((result) => result.status === 'rejected' ? [knowledgeError(result.reason)] : [])
  // Give each matching project one place before filling the rest by relevance.
  const byScore = (a: KnowledgeEvidence, b: KnowledgeEvidence) => b.score - a.score
  const first = successful.flatMap((hits) => hits.slice(0, 1)).sort(byScore)
  const rest = successful.flatMap((hits) => hits.slice(1)).sort(byScore)
  return { evidence: first.concat(rest).slice(0, 12), warnings, checked: successful.length }
}

export function readKnowledgeFile(evidence: KnowledgeEvidence, line: number, signal: AbortSignal) {
  const params = new URLSearchParams({ commit: evidence.commit, path: evidence.path, line: String(line) })
  return projectRequest<KnowledgeFile>({ projectId: evidence.projectId, name: evidence.projectName }, 'GET', `file?${params}`, signal)
}

export async function askKnowledge(question: string, agent: ArchAgentKind, skill: KnowledgeWritingSkill,
  evidence: KnowledgeEvidence[], signal: AbortSignal, context?: { model?: string; history?: { prompt: string; answer: string }[] }) {
  const { ai, aiAgent } = useStore.getState().settings
  const hasAPI = [ai.baseUrl, ai.apiKey, ai.model].every((value) => value.trim())
  const configured = agent === 'auto' && hasAPI ? 'api' : agent
  const options = configured === 'auto' ? undefined : archRuntimeOptionsForAgent({ ...aiAgent.providers[configured],
    model: context?.model?.trim() || aiAgent.providers[configured].model }, configured)
  return api<KnowledgeAnswer>('POST', '/api/knowledge/answer', {
    question,
    agent,
    skill: skill || undefined,
    options,
    history: context?.history,
    ai: configured === 'api' ? ai : undefined,
    evidence: evidence.map(({ projectName, path, commit, firstLine, lastLine, text }) =>
      ({ projectName, path, commit, firstLine, lastLine, text }))
  }, { signal })
}

export function knowledgeRefLabel(ref: string) {
  return ref === 'HEAD' ? '分离 HEAD · 固定提交' : ref.replace(/^refs\/(heads|tags|remotes)\//, '')
}
