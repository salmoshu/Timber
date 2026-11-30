import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ArchSpec, UAViewerMode } from '@shared/types'
import { archAiGenerate, type AiArchProgress, type AiArchResult } from '../api'
import { apiCallFor, useStore } from '../store'
import { DEFAULT_ARCHITECTURE_PROMPT } from '../utils/settings'
import { AGENT_LABELS, CLI_AGENTS, agentEffortChoices, archRuntimeOptionsForAgent, effectiveArchAgent, type ArchAgentKind, type ArchAgentOptions, type ArchChatMode } from '../utils/archAgentOptions'
import { appendArchActivity, presentArchActivity } from '../utils/archActivity'
import { createArchSession, finishArchTurn, readArchConversation, saveArchConversation, type AiFailure, type ArchChatSession, type ArchChatTurn, type ArchConversation } from '../utils/archConversation'
import { portableConversation } from '../utils/portableConversation'
import { askConfirm, askInput } from '../utils/dialogs'
import { connectionLabel, useAgentConnections } from '../utils/useAgentConnections'
import AgentOptionFields from './AgentOptionFields'
import { useModelCatalog } from '../utils/useModelCatalog'
import ArchActivityTimeline, { ArchAssistantMarkdown } from './ArchActivityTimeline'
import { IconAnnotation, IconChevronDown, IconClose, IconCopy, IconFlow, IconPlus, IconSettings } from './icons'
import './ArchAiPanel.css'

function apiFailure(r: AiArchResult): AiFailure {
  const detail = r.message ?? '接口未返回具体错误信息'
  const status = Number(/HTTP\s+(\d{3})/i.exec(detail)?.[1] ?? 0)
  let title = 'AI 接口调用失败'
  let hint = '检查 API 地址、密钥和模型名，在设置中测试连接后再重试。'
  if (status === 401 || status === 403) {
    title = 'API 密钥或访问权限验证失败'
    hint = '检查 API Key 是否有效、是否已过期，以及账户是否具备模型访问权限；修改后请先测试连接。'
  } else if (status === 404) {
    title = 'API 地址或模型不可用'
    hint = '确认 Base URL 是否正确（通常以 /v1 结尾），并核对服务商提供的模型名；不要重复拼接 /chat/completions。'
  } else if (status === 400) {
    title = 'AI 服务拒绝了请求'
    hint = '优先核对模型名和 Base URL 是否属于同一服务商，再根据下方接口返回的具体原因修正。'
  } else if (status === 429) {
    title = '请求受限或账户额度不足'
    hint = '稍后重试；如果接口返回配额或余额不足，请处理账户额度或更换可用密钥。'
  } else if (status >= 500) {
    title = 'AI 服务暂时不可用'
    hint = '稍后重试；持续失败时请检查服务商状态，或更换可用的 API 服务。'
  } else if (/dial tcp|connection refused|no such host|timeout|tls|certificate|network/i.test(detail)) {
    title = '无法连接 AI 服务'
    hint = '检查网络、代理和 Base URL；若服务部署在本机，请确认服务已经启动并监听相应端口。'
  }
  return { title, detail, hint, output: r.output, showSettings: true }
}

/** sidecar 错误码 → 可操作的错误卡片；CLI 的 stderr/stdout 不再被丢弃。 */
function aiFailure(r: AiArchResult, sourceReady: boolean): AiFailure {
  switch (r.error) {
    case 'no-cli':
      return {
        title: 'AI 尚未配置',
        detail: r.message ?? '未检测到可用的 Agent CLI',
        hint: '在 AI 设置中查看 Kimi Code 和 Codex 的安装与登录状态。',
        showSettings: true
      }
    case 'api':
      return apiFailure(r)
    case 'source':
      return {
        title: '源码结构提取失败',
        detail: r.message ?? '无法读取当前项目的源码',
        hint: '检查项目目录和所选版本后重试。'
      }
    case 'timeout':
      return {
        title: sourceReady ? 'AI 深化超时' : 'AI 生成超时',
        detail: r.message ?? '本次请求超出服务的等待时间',
        hint: sourceReady ? '可先查看源码图，再重试 AI 深化。' : '检查连接，或在运行选项中选择响应更快的模型后重试。',
        showSettings: true
      }
    case 'parse':
      return {
        title: '无法解析 AI 返回内容',
        detail: r.message ?? 'AI 未返回有效的架构 JSON 或回答',
        hint: '当前画布已保留。请重试，或更换能够稳定按要求输出 JSON 的模型。',
        output: r.output,
        showSettings: true
      }
    case 'exec': {
      const output = r.output?.trim()
      const auth = /login|log in|unauthori[sz]ed|authentication|credential|登录|认证/i.test(output ?? '')
      const command = r.cli === 'codex' ? 'codex login' : 'kimi login'
      return {
        title: auth ? `${cliName(r.cli)} CLI 未登录或登录已过期` : `${cliName(r.cli)} CLI 执行失败`,
        detail: r.message ?? 'CLI 进程异常退出',
        hint: auth
          ? `在 AI 设置中启动登录，或在项目所在机器的终端运行 ${command}。`
          : '根据错误详情检查 CLI 登录状态、网络或权限。',
        output: r.output,
        showSettings: true
      }
    }
    default:
      return {
        title: 'AI 请求失败',
        detail: r.message ?? r.error ?? '未知错误',
        hint: '请根据错误详情修正后重试；当前画布已保留。',
        output: r.output,
        showSettings: true
      }
  }
}

/** spec 里是否有连线文字（触发布局重叠校验的常见来源） */
function hasConnLabels(spec: unknown): boolean {
  const conns = (spec as { connections?: unknown })?.connections
  return (
    Array.isArray(conns) &&
    conns.some((c) => typeof (c as { label?: unknown })?.label === 'string' && (c as { label: string }).label)
  )
}
/** 删除所有 connections 的 label 字段（不可变拷贝，供降级重试） */
function stripConnLabels(spec: unknown): unknown {
  const clone = JSON.parse(JSON.stringify(spec)) as { connections?: Record<string, unknown>[] }
  for (const c of clone.connections ?? []) delete c.label
  return clone
}

function normalizeArchSpec(spec: ArchSpec): ArchSpec {
  const variants = new Set(['default', 'emphasis', 'security', 'dashed'])
  let changed = false
  const connections = spec.connections?.map((connection) => {
    if (connection.variant === undefined || variants.has(connection.variant)) return connection
    changed = true
    const normalized = { ...connection }
    delete normalized.variant
    return normalized
  })
  return changed ? { ...spec, connections } : spec
}

function cliName(cli?: string): string {
  return cli === 'codex' ? 'Codex' : 'Kimi'
}

export interface ArchAiContext {
  spec?: ArchSpec
  mode: string
  ref: string
  baseSpec?: ArchSpec
  baseRef?: string
  sourceError?: string
}

const CHAT_MODES: Record<ArchChatMode, string> = { auto: '自动', ask: '问答', edit: '调整' }
const ACTION_LABELS = { ask: '问答', edit: '调整架构', optimize: '一键优化', 'ua-domain': '生成业务图' }
const UA_DOMAIN_DEFAULT_PROMPT = '根据当前工作区生成业务图'
const UA_DOMAIN_FOCUS_LIMIT = 300

function inferChatAction(prompt: string): 'edit' | 'ask' {
  return /[?？]\s*$/.test(prompt) ||
    /^(为什么|为何|如何|怎么|什么|哪些|哪个|解释|说明|分析|是否|有没有|能否|请介绍|告诉我|how\b|what\b|why\b|explain\b)/i.test(prompt)
    ? 'ask' : 'edit'
}

function copyMessage(text: string): void {
  void navigator.clipboard.writeText(text).then(() => useStore.getState().toast('ok', '已复制'))
    .catch(() => useStore.getState().toast('err', '无法写入剪贴板'))
}

function TurnCard({ turn, onRetry, onReuse, canRetry, readingHistory }: {
  turn: ArchChatTurn
  onRetry(): void
  onReuse(): void
  canRetry: boolean
  readingHistory: boolean
}) {
  const running = turn.status === 'running'
  const { entries, answer } = presentArchActivity(turn)
  const failure = turn.failure
  const outcome = turn.status === 'stopped' ? '已停止' : turn.status === 'error' ? '请求失败' : turn.result
  return (
    <article className="ai-turn" data-status={turn.status} aria-label={ACTION_LABELS[turn.action]}>
      {turn.handoff && <div className="ai-handoff" title="本轮带入对话与任务结果，不包含上一个后端的工具状态">上下文交接 · {AGENT_LABELS[turn.handoff.from]} → {AGENT_LABELS[turn.backend]} · {turn.handoff.count} 轮</div>}
      <div className="ai-user-message">
        <div className="ai-user-meta">
          <span>{ACTION_LABELS[turn.action]}</span>
          {turn.ref && <code title={turn.ref}>{turn.ref}</code>}
          <button type="button" className="ai-icon" title="用作新草稿" aria-label="用作新草稿" onClick={onReuse}>↩</button>
        </div>
        <div className="ai-user-text">{turn.prompt}</div>
      </div>

      <div className="ai-response">
        <div className="ai-response-meta">
          <span className={`ai-agent-mark ${turn.backend}`} aria-hidden="true">{AGENT_LABELS[turn.backend].slice(0, 1)}</span>
          <strong>{AGENT_LABELS[turn.backend]}</strong>
          {turn.model && <span className="ai-turn-model" title={turn.model}>{turn.model}</span>}
          {turn.usage && <span className="ai-turn-usage" title="输入 / 输出 token">
            {turn.usage.inputTokens.toLocaleString()} 入 · {turn.usage.outputTokens.toLocaleString()} 出
          </span>}
        </div>
        <ArchActivityTimeline turn={turn} entries={entries} readingHistory={readingHistory} onCopy={copyMessage} />
        {answer && <ArchAssistantMarkdown text={answer} />}
        {failure && (
          <div className="av-ai-error" role="alert">
            <strong>{failure.title}</strong>
            <div>{failure.detail}</div>
            <p>{failure.hint}</p>
            {failure.output && <details className="ai-tool-output"><summary>错误详情</summary><pre>{failure.output}</pre></details>}
            {failure.showSettings && <button className="btn-ghost sm" onClick={() => useStore.getState().openSettings('ai')}>AI 设置</button>}
          </div>
        )}
        {(outcome || answer || failure) && !running && (
          <div className="ai-response-actions">
            {outcome && <span className={`ai-outcome ${turn.status}`}>{outcome}</span>}
            {answer && <button type="button" className="ai-icon" title="复制回答" aria-label="复制回答" onClick={() => copyMessage(answer)}><IconCopy /></button>}
            {turn.status !== 'done' && <button className="btn-ghost sm" disabled={!canRetry} onClick={onRetry}>重试</button>}
          </div>
        )}
      </div>
    </article>
  )
}

interface RunningTurn {
  sessionId: string
  turnId: string
  controller: AbortController
}

function updateSession(conversation: ArchConversation, id: string, edit: (session: ArchChatSession) => ArchChatSession): ArchConversation {
  return { ...conversation, sessions: conversation.sessions.map((session) => session.id === id ? edit(session) : session) }
}

function updateTurn(conversation: ArchConversation, run: RunningTurn, edit: (turn: ArchChatTurn) => ArchChatTurn): ArchConversation {
  return updateSession(conversation, run.sessionId, (session) => ({
    ...session, turns: session.turns.map((turn) => turn.id === run.turnId ? edit(turn) : turn)
  }))
}

export default function ArchAiPanel({ projectId, projectKey, contextRef, getContext, onSource, onRendered, ua }: {
  projectId: string
  projectKey: string
  contextRef: string
  getContext: (optimize?: boolean) => Promise<ArchAiContext>
  onSource: (spec: ArchSpec) => void
  onRendered: (spec: ArchSpec, prompt: string) => Promise<void>
  ua?: { mode: UAViewerMode; request: number; onGenerated: () => void; unavailable?: boolean }
}) {
  const ai = useStore((s) => s.settings.ai)
  const prefs = useStore((s) => s.settings.aiAgent)
  const { connections, ready } = useAgentConnections(projectId)
  const [conversation, setConversation] = useState(() => readArchConversation(projectKey))
  const state = useRef(conversation)
  const running = useRef<RunningTurn | null>(null)
  const storageWarning = useRef(false)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const transcript = useRef<HTMLDivElement>(null)
  const messageList = useRef<HTMLDivElement>(null)
  const config = useRef<HTMLDetailsElement>(null)
  const [configOpen, setConfigOpen] = useState(false)
  const sessionMenu = useRef<HTMLDetailsElement>(null)
  const following = useRef(true)
  const [showLatest, setShowLatest] = useState(false)
  const [domainSession, setDomainSession] = useState<string>()
  const seenDomainRequest = useRef(0)
  const session = conversation.sessions.find((item) => item.id === conversation.activeId) ?? conversation.sessions[0]
  const busy = !!running.current
  const hasApi = !!(ai.baseUrl.trim() && ai.apiKey.trim())
  const hasApiModel = !!((session.options?.api?.model ?? prefs.providers.api.model).trim() || ai.model.trim())
  const agent = session.agent ?? prefs.agent
  const backend = effectiveArchAgent(agent, hasApi && hasApiModel, ready)
  const options = { ...prefs.providers[backend], ...session.options?.[backend] }
  const mode = session.mode ?? prefs.mode
  const model = options.model.trim() || (backend === 'api' ? ai.model.trim() : '')
  const catalog = useModelCatalog(backend, projectId, configOpen)
  const modelLabel = model ? catalog.models.find((entry) => entry.id === model)?.label ?? model
    : catalog.models.find((entry) => entry.default && !prefs.models[backend].hidden.includes(entry.id))?.label ?? '选择模型'
  const effort = agentEffortChoices(backend).find((item) => item.value === options.effort)?.label
  const connection = backend === 'api' ? null : connections[backend]
  const checkingAgent = agent === 'auto' && !(hasApi && hasApiModel) && !ready && CLI_AGENTS.some((item) => connections[item].loading)
  const canGenerateDomain = ua?.mode === 'workspace' && !ua.unavailable
  const domainArmed = canGenerateDomain && domainSession === session.id
  const domainFocusTooLong = domainArmed && Array.from(session.draft.trim()).length > UA_DOMAIN_FOCUS_LIMIT
  const domainRequest = ua?.request ?? 0
  const allowAction = (action: ArchChatTurn['action']) => action === 'ua-domain' ? canGenerateDomain : !ua || action === 'ask'

  useEffect(() => {
    if (!canGenerateDomain) {
      setDomainSession(undefined)
      return
    }
    if (!domainRequest || domainRequest === seenDomainRequest.current) return
    seenDomainRequest.current = domainRequest
    setDomainSession(session.id)
    inputRef.current?.focus()
  }, [canGenerateDomain, domainRequest, session.id])

  const persist = useCallback((value: ArchConversation) => {
    try {
      saveArchConversation(projectKey, value)
      storageWarning.current = false
    } catch {
      if (!storageWarning.current) useStore.getState().toast('err', '无法保存 AI 会话，请检查本地存储空间')
      storageWarning.current = true
    }
  }, [projectKey])

  const change = (edit: (value: ArchConversation) => ArchConversation, save = true) => {
    const next = edit(state.current)
    state.current = next
    setConversation(next)
    if (save) persist(next)
  }

  const editSession = (patch: Partial<ArchChatSession>, save = true) => change(
    (value) => updateSession(value, session.id, (current) => ({ ...current, ...patch })), save
  )

  useEffect(() => () => {
    const run = running.current
    if (run) {
      running.current = null
      run.controller.abort()
      state.current = updateTurn(state.current, run, (turn) => finishArchTurn(turn, 'stopped'))
    }
    persist(state.current)
  }, [persist])

  useEffect(() => {
    const timer = window.setTimeout(() => persist(state.current), 350)
    return () => window.clearTimeout(timer)
  }, [session.draft, persist])

  useEffect(() => {
    const close = (event: PointerEvent) => {
      for (const details of [config.current, sessionMenu.current]) {
        if (details?.open && !details.contains(event.target as Node)) details.open = false
      }
    }
    document.addEventListener('pointerdown', close)
    return () => document.removeEventListener('pointerdown', close)
  }, [])

  const scrollToLatest = useCallback(() => {
    const element = transcript.current
    if (element) element.scrollTop = element.scrollHeight
  }, [])
  useLayoutEffect(() => {
    if (following.current) scrollToLatest()
  }, [session.id, session.turns, scrollToLatest])
  useEffect(() => {
    const content = messageList.current
    if (!content) return
    const observer = new ResizeObserver(() => {
      if (following.current) scrollToLatest()
    })
    observer.observe(content)
    return () => observer.disconnect()
  }, [session.id, scrollToLatest])

  const selectSession = (id: string) => {
    following.current = true
    setShowLatest(false)
    change((value) => ({ ...value, activeId: id }))
  }

  const newSession = () => {
    const next = createArchSession()
    following.current = true
    setShowLatest(false)
    change((value) => ({ activeId: next.id, sessions: [next, ...value.sessions] }))
    inputRef.current?.focus()
  }

  const removeSession = async () => {
    if (running.current?.sessionId === session.id || !await askConfirm(`删除「${session.title}」的本地会话记录？`, { title: '删除会话', confirmLabel: '删除' })) return
    const rest = state.current.sessions.filter((item) => item.id !== session.id)
    if (!rest.length) rest.push(createArchSession())
    following.current = true
    setShowLatest(false)
    change(() => ({ activeId: rest[0].id, sessions: rest }))
  }

  const finish = (run: RunningTurn, status: 'done' | 'stopped' | 'error', patch: Partial<ArchChatTurn> = {}) => {
    if (running.current !== run) return
    running.current = null
    change((value) => updateTurn(value, run, (turn) => finishArchTurn({ ...turn, ...patch }, status)))
  }

  const stop = () => {
    const run = running.current
    if (!run) return
    run.controller.abort()
    finish(run, 'stopped')
  }

  const send = async (request?: { prompt: string; action: ArchChatTurn['action'] }) => {
    const draft = (request?.prompt ?? session.draft).trim()
    const action = request?.action ?? (ua ? domainArmed ? 'ua-domain' : 'ask' : mode === 'auto' ? inferChatAction(draft) : mode)
    if (running.current || checkingAgent || !allowAction(action) || (!draft && action !== 'ua-domain')) return
    if (backend === 'api' && (!hasApi || !model)) {
      if (config.current) { config.current.open = true; config.current.querySelector<HTMLSelectElement>('select[aria-label="架构模型"]')?.focus() }
      useStore.getState().toast('err', hasApi ? '请为本次对话选择模型' : '请在 AI 设置中填写 API 地址和密钥')
      return
    }
    const focus = action === 'ua-domain' && request?.prompt === UA_DOMAIN_DEFAULT_PROMPT ? '' : draft
    if (action === 'ua-domain' && Array.from(focus).length > UA_DOMAIN_FOCUS_LIMIT) return
    const prompt = draft || UA_DOMAIN_DEFAULT_PROMPT
    const history = action === 'optimize' ? undefined : portableConversation(session.turns)
    const previous = session.turns.at(-1)
    const run: RunningTurn = { sessionId: session.id, turnId: crypto.randomUUID(), controller: new AbortController() }
    const signal = run.controller.signal
    const turn: ArchChatTurn = {
      id: run.turnId, prompt, action, backend, model, startedAt: Date.now(), status: 'running',
      handoff: previous && previous.backend !== backend && history?.length ? { from: previous.backend, count: history.length } : undefined,
      ref: action === 'ua-domain' ? '工作区预览' : undefined,
      steps: [{ key: 'context', stage: 'context', label: action === 'ua-domain' ? '正在读取并分析项目片段' : '正在读取项目上下文', status: 'running' }]
    }
    running.current = run
    following.current = true
    setShowLatest(false)
    if (config.current) config.current.open = false
    if (action === 'ua-domain' && !request) setDomainSession(undefined)
    change((value) => updateSession(value, session.id, (current) => ({
      ...current,
      title: current.title === '新会话' && !current.turns.length
        ? action === 'optimize' ? '一键优化架构' : Array.from(prompt.replace(/\s+/g, ' ')).slice(0, 34).join('')
        : current.title,
      draft: request ? current.draft : '',
      turns: [...current.turns, turn]
    })))

    const fail = (failure: AiFailure) => finish(run, 'error', { failure })
    const progress = (event: AiArchProgress) => {
      if (signal.aborted || running.current !== run) return
      const receivedAt = Date.now()
      change((value) => updateTurn(value, run, (current) => ({
        ...current,
        steps: appendArchActivity(current.steps, event, receivedAt, backend !== 'codex'),
        answer: event.text ? current.answer ? current.answer + (backend === 'codex' ? '\n\n' : '') + event.text : event.text : current.answer,
        usage: event.usage ?? current.usage
      })), false)
    }

    try {
      if (action === 'ua-domain') {
        const result = await apiCallFor(projectId)<{ ok: boolean }>('POST', `/api/projects/${encodeURIComponent(projectId)}/ua/workspace/domain/generate`, {
          agent: backend,
          options: archRuntimeOptionsForAgent(options, backend),
          ai: backend === 'api' && hasApi ? { baseUrl: ai.baseUrl, apiKey: ai.apiKey, model } : undefined,
          focus: focus || undefined,
          history
        }, { signal })
        if (signal.aborted) return
        if (!result.ok) throw new Error('项目服务没有返回可用的业务图。')
        ua?.onGenerated()
        progress({ stage: 'context', label: '分析完成，业务图已保存', status: 'done' })
        finish(run, 'done', { result: '已生成业务图' })
        return
      }
      const context = await getContext(action === 'optimize')
      if (signal.aborted) return
      if (context.sourceError && action !== 'ask') {
        fail({ title: '缺少可用的架构', detail: context.sourceError, hint: '请检查当前目录或所选版本是否包含可分析的源码。' })
        return
      }
      change((value) => updateTurn(value, run, (current) => ({ ...current, ref: context.ref })), false)
      let sourceReady = false
      const result = await archAiGenerate(projectId, prompt, signal, apiCallFor(projectId), {
        action, agent: backend, options: archRuntimeOptionsForAgent(options, backend), context,
        optimizeTimeoutMinutes: action === 'optimize' ? ai.architectureOptimizeTimeoutMinutes : undefined,
        ai: backend === 'api' && hasApi ? { ...ai, model } : undefined, history, onProgress: progress,
        onSource: (spec) => {
          if (signal.aborted || running.current !== run) return
          sourceReady = true
          onSource(spec)
        }
      })
      if (signal.aborted) return
      if (!result.ok) { fail(aiFailure(result, sourceReady)); return }
      if (action === 'ask') {
        if (!result.answer?.trim()) {
          fail({ title: 'AI 未返回回答', detail: '请求已完成，回答内容为空。', hint: '重试，或在运行选项中选择其他模型。', showSettings: true })
          return
        }
        finish(run, 'done', { answer: result.answer, model: result.model || model })
        return
      }
      const bridge = window.timber
      if (!bridge || !result.spec) {
        fail({ title: '无法生成架构', detail: bridge ? '响应缺少可用的架构数据。' : '架构渲染需要 Timber 桌面应用。', hint: '检查当前环境后重试。' })
        return
      }
      progress({ stage: 'render', label: '正在校验和渲染架构', status: 'running' })
      let spec = normalizeArchSpec(result.spec)
      let rendered = await bridge.archRender(JSON.stringify(spec), `current:${projectId}`)
      if (signal.aborted) return
      if (!rendered.ok && /validation failed/i.test(rendered.error ?? '') && hasConnLabels(spec)) {
        spec = stripConnLabels(spec) as ArchSpec
        rendered = await bridge.archRender(JSON.stringify(spec), `current:${projectId}`)
        if (signal.aborted) return
      }
      if (!rendered.ok || !rendered.html) {
        fail({ title: '架构渲染失败', detail: rendered.error ?? '渲染器未返回画布。', hint: '请缩小调整范围后重试。' })
        return
      }
      if (rendered.spec) spec = rendered.spec
      await onRendered(spec, prompt)
      progress({ stage: 'render', label: rendered.spec ? '已自动修复布局并完成校验' : '架构校验完成', status: 'done' })
      finish(run, 'done', { result: action === 'optimize' ? '已按源码生成并保存架构图' : '已保存架构图的更新', model: result.model || model })
    } catch (error) {
      if (!signal.aborted) {
        fail({ title: action === 'ua-domain' ? '无法生成业务图' : '无法完成请求', detail: error instanceof Error ? error.message : String(error),
          hint: action === 'ua-domain' ? '旧图会保留。可调整分析重点、检查 AI 设置后重试。' : '检查连接后重试。', showSettings: true })
      }
    }
  }

  const updateOptions = (patch: Partial<ArchAgentOptions>) => editSession({
    options: { ...session.options, [backend]: { ...session.options?.[backend], ...patch } }
  })

  const reuse = (prompt: string) => {
    editSession({ draft: prompt })
    inputRef.current?.focus()
  }
  const reuseTurn = (turn: ArchChatTurn) => {
    if (turn.action === 'ua-domain' && canGenerateDomain) {
      setDomainSession(session.id)
      reuse(turn.prompt === UA_DOMAIN_DEFAULT_PROMPT ? '' : turn.prompt)
    } else {
      setDomainSession(undefined)
      reuse(turn.prompt)
    }
  }
  const shortcut = window.timber?.platform === 'darwin' ? '⌘ + Enter' : 'Ctrl + Enter'
  const sendHint = prefs.sendShortcut === 'enter' ? 'Enter 发送 · Shift + Enter 换行' : `${shortcut} 发送`
  const leaveDomainMode = () => {
    setDomainSession(undefined)
    inputRef.current?.focus()
  }

  return (
    <section className="av-ai-panel" aria-label="架构 AI 对话" onKeyDown={(event) => {
      if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
      for (const details of [config.current, sessionMenu.current]) {
        if (details?.open) {
          details.open = false
          details.querySelector('summary')?.focus()
          event.stopPropagation()
        }
      }
      if (!event.isPropagationStopped() && domainArmed) {
        leaveDomainMode()
        event.stopPropagation()
      }
    }}>
      <div className="ai-chat-head">
        <span className="ai-chat-mark"><IconAnnotation size={17} /></span>
        <div className="ai-chat-heading">
          <span className="av-ai-title">AI 对话</span>
          <small>{ua ? 'UA 图谱旁聊' : '探索、追问与优化架构'}</small>
        </div>
        <button type="button" className="ai-icon" title="新建会话" aria-label="新建会话" onClick={newSession}><IconPlus /></button>
        <button type="button" className="ai-icon" title="AI 设置" aria-label="AI 设置" onClick={() => useStore.getState().openSettings('ai')}><IconSettings size={15} /></button>
      </div>
      <div className="ai-thread-head">
        <select className="ai-thread-select" aria-label="切换 AI 会话" value={session.id} onChange={(event) => selectSession(event.target.value)}>
          {conversation.sessions.map((item) => <option key={item.id} value={item.id}>
            {item.title}{item.id === running.current?.sessionId ? ' · 运行中' : ''}
          </option>)}
        </select>
        <details className="ai-thread-menu" ref={sessionMenu}>
          <summary className="ai-icon" aria-label="会话操作" title="会话操作">···</summary>
          <div>
            <button type="button" onClick={() => {
              if (sessionMenu.current) sessionMenu.current.open = false
              void askInput('会话名称', session.title, '重命名会话').then((name) => {
                if (name?.trim()) editSession({ title: name.trim() })
              })
            }}>重命名</button>
            <button type="button" disabled={running.current?.sessionId === session.id} onClick={() => {
              if (sessionMenu.current) sessionMenu.current.open = false
              void removeSession()
            }}>删除会话</button>
          </div>
        </details>
      </div>
      <div className="ai-transcript-wrap">
        <div className="av-ai-conversation" ref={transcript} aria-label="会话消息" onScroll={(event) => {
          const node = event.currentTarget
          following.current = node.scrollHeight - node.scrollTop - node.clientHeight < 64
          setShowLatest(!following.current)
        }}>
          <div className="ai-message-list" ref={messageList}>
          {session.turns.length === 0 && (
            <div className="ai-chat-empty">
              <div className="ai-empty-icon"><IconAnnotation size={24} /></div>
              <strong>{connection && !connection.loading && !connection.installed ? '连接 Kimi Code 或 Codex' : '开始一段架构对话'}</strong>
              <p>{connection && !connection.loading && !connection.installed ? '在 AI 设置中查看安装方式和登录状态。'
                : ua ? canGenerateDomain ? '询问项目，或从下方进入业务图生成。' : '可以询问所选版本的项目。' : '询问项目中的模块、依赖关系，或描述想调整的架构。'}</p>
              <button className="btn-ghost sm" onClick={() => connection && !connection.installed
                ? useStore.getState().openSettings('ai')
                : reuse('请梳理当前项目的主要模块与调用链。')}>
                {connection && !connection.installed ? '打开 AI 设置' : '梳理主要模块'}
              </button>
            </div>
          )}
          {session.turns.map((item) => <TurnCard key={item.id} turn={item} canRetry={!busy && !checkingAgent && allowAction(item.action)}
            readingHistory={showLatest}
            onReuse={() => reuseTurn(item)} onRetry={() => void send({ prompt: item.prompt, action: item.action })} />)}
          </div>
        </div>
        {showLatest && <button type="button" className="ai-jump-latest" onClick={() => {
          following.current = true
          setShowLatest(false)
          scrollToLatest()
        }}><IconChevronDown /> 最新消息</button>}
      </div>
      <div className="ai-composer-wrap">
        <div className="av-ai-composer" data-compose-mode={domainArmed ? 'domain' : undefined}>
          {domainArmed && <div className="ai-domain-mode">
            <span className="ai-domain-chip">
              <IconFlow size={14} />
              <span role="status">生成业务图</span>
              <button type="button" className="ai-domain-dismiss" aria-label="切回问答" title="切回问答（Esc）" onClick={leaveDomainMode}>
                <IconClose size={13} />
              </button>
            </span>
          </div>}
          <textarea
            ref={inputRef}
            className="av-ai-input"
            aria-label={domainArmed ? '业务图分析重点（可选）' : '架构对话输入'}
            placeholder={domainArmed ? '补充分析重点，或留空分析整个项目…' : !ua && mode === 'edit' ? '描述要调整的模块或布局…' : '向当前项目提问…'}
            aria-invalid={domainFocusTooLong || undefined}
            aria-describedby={domainFocusTooLong ? 'ua-ai-focus-limit' : undefined}
            value={session.draft}
            onChange={(event) => editSession({ draft: event.target.value }, false)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return
              if (event.key === 'ArrowUp' && !session.draft && session.turns.length) {
                event.preventDefault()
                reuseTurn(session.turns.at(-1)!)
                return
              }
              if (event.key !== 'Enter' || event.shiftKey) return
              const modifier = event.ctrlKey || event.metaKey
              if (prefs.sendShortcut === 'mod-enter' && !modifier) return
              event.preventDefault()
              if (!busy) void send()
            }}
          />
          {domainFocusTooLong && <p id="ua-ai-focus-limit" className="ai-domain-validation" role="alert">分析重点不能超过 {UA_DOMAIN_FOCUS_LIMIT} 字。</p>}
          <div className="av-ai-actions">
            {canGenerateDomain && !domainArmed && <button type="button" className="ai-icon ai-domain-action" data-ua-ai-action="configure"
              aria-label="准备生成业务图" title="准备生成业务图" disabled={busy} onClick={() => {
                setDomainSession(session.id)
                inputRef.current?.focus()
              }}><IconFlow size={14} />业务图</button>}
            {!ua && <button type="button" className="ai-icon av-ai-optimize" disabled={busy || checkingAgent} title="一键优化 · 按源码重新生成架构" aria-label="一键优化"
              onClick={() => void send({ prompt: ai.architecturePrompt.trim() || DEFAULT_ARCHITECTURE_PROMPT, action: 'optimize' })}>
              <svg width="17" height="17" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09ZM12 15l-3-3A18 18 0 0 1 22 2a18 18 0 0 1-10 13ZM9 12H4s.6-3 2-4c1.6-1 5 0 5 0m1 7v5s3-.6 4-2c1-1.6 0-5 0-5" /></svg>
              <span className="av-ai-action-label">优化</span>
            </button>}
            {!ua && <label className="ai-chat-mode">
              <select aria-label="会话模式" value={mode} onChange={(event) => editSession({ mode: event.target.value as ArchChatMode })}>
                {Object.entries(CHAT_MODES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
              <IconChevronDown size={12} />
            </label>}
            <details className="av-ai-model-menu" ref={config} onToggle={(event) => setConfigOpen(event.currentTarget.open)}>
              <summary aria-label="Agent 与模型配置" title={`${AGENT_LABELS[backend]} · ${modelLabel}`}>
                <span className={`ai-connection-dot ${connection?.authenticated || hasApi && model && backend === 'api' ? 'ready' : ''}`} aria-hidden="true" />
                <span className="av-ai-current-agent">{AGENT_LABELS[backend]}</span>
                <span className="av-ai-current-model">{modelLabel}</span>
                <IconChevronDown size={12} />
              </summary>
              <div className="av-ai-config-pop">
                <div className="ai-config-head">
                  <strong>下一条消息使用</strong>
                  <button className="btn-ghost sm" onClick={() => editSession({ agent: undefined, mode: undefined, options: undefined })}>恢复默认</button>
                </div>
                <label className="ai-config-agent"><span>服务商</span>
                  <select aria-label="架构 Agent" value={agent} onChange={(event) => editSession({ agent: event.target.value as ArchAgentKind })}>
                    {(['auto', ...CLI_AGENTS, 'api'] as const).map((item) =>
                      <option key={item} value={item}>{AGENT_LABELS[item]}</option>
                    )}
                  </select>
                </label>
                <AgentOptionFields agent={backend} options={options} onChange={updateOptions} modelLabel="架构模型"
                  configuredModel={prefs.providers[backend].model || (backend === 'api' ? ai.model : '')}
                  inheritedModel={backend === 'api' ? ai.model : ''} projectId={projectId} enabled={configOpen} />
                <div className="ai-config-footer">
                  <span>{connection ? connectionLabel(connection) : effort ?? '兼容 API'}</span>
                  <button className="btn-ghost sm" onClick={() => useStore.getState().openSettings('ai')}>AI 设置</button>
                </div>
              </div>
            </details>
            {busy ? (
              <button type="button" className="av-ai-send stop" title="停止当前请求" aria-label="停止当前请求" onClick={stop}>
                <svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2" /></svg>
              </button>
            ) : (
              <button type="button" className="av-ai-send" title={checkingAgent ? '正在检测 Agent' : domainArmed ? `生成业务图 · ${sendHint}` : sendHint}
                aria-label={domainArmed ? '生成业务图' : '发送'} data-ua-ai-action={domainArmed ? 'generate' : undefined}
                disabled={(!domainArmed && !session.draft.trim()) || checkingAgent || domainFocusTooLong} onClick={() => void send()}>
                {checkingAgent ? <span className="chat-composer-spinner" aria-hidden="true" /> :
                  <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 19V5m0 0-6 6m6-6 6 6" /></svg>}
              </button>
            )}
          </div>
        </div>
        <div className="ai-composer-context">
          <span className="ai-ref-chip" title={contextRef}>{contextRef}</span>
          <span className="ai-composer-shortcut" title={sendHint}>{prefs.sendShortcut === 'enter' ? 'Enter' : shortcut}</span>
        </div>
        {busy && running.current?.sessionId !== session.id && <div className="ai-other-running">另一个会话正在运行</div>}
      </div>
    </section>
  )
}
