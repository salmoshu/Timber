import { useEffect, useState, type FormEvent } from 'react'
import { aiCliLogin } from '../api'
import { apiFor, useStore } from '../store'
import { AGENT_LABELS, CLI_AGENTS, DEFAULT_AGENT_OPTIONS, modelChoices, validModelId,
  type AgentModelPreferences, type ArchAgentBackend, type ArchAgentKind, type ArchAgentPreferences, type CliAgent } from '../utils/archAgentOptions'
import { DEFAULT_ARCHITECTURE_OPTIMIZE_TIMEOUT_MINUTES, DEFAULT_ARCHITECTURE_PROMPT, MAX_ARCHITECTURE_OPTIMIZE_TIMEOUT_MINUTES } from '../utils/settings'
import { connectionLabel, useAgentConnections } from '../utils/useAgentConnections'
import { useModelCatalog } from '../utils/useModelCatalog'
import AgentOptionFields from './AgentOptionFields'
import ModelPicker from './ModelPicker'
import { IconCopy } from './icons'

const INSTALL_DOCS: Record<CliAgent, string> = {
  kimi: 'https://github.com/MoonshotAI/kimi-code#installation',
  codex: 'https://github.com/openai/codex#quickstart'
}

function ModelVisibility({ agent, projectId, configured }: { agent: ArchAgentBackend; projectId: string | null; configured: string }) {
  const preferences = useStore((state) => state.settings.aiAgent.models[agent])
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [draft, setDraft] = useState('')
  const [limit, setLimit] = useState(60)
  const catalog = useModelCatalog(agent, projectId, open)
  const listed = modelChoices(catalog.models, preferences, configured)
  const known = new Set(listed.map(({ id }) => id))
  const custom = new Set(preferences.custom)
  const hidden = new Set(preferences.hidden)
  const filter = query.trim().toLocaleLowerCase()
  const models = [...listed, ...preferences.hidden.filter((id) => !known.has(id)).map((id) => ({ id, label: id }))]
    .filter(({ id, label }) => (id + ' ' + label).toLocaleLowerCase().includes(filter))
  const update = (getPatch: (current: AgentModelPreferences) => AgentModelPreferences) => {
    const { settings, setSetting } = useStore.getState()
    const prefs = settings.aiAgent
    setSetting('aiAgent', { ...prefs, models: { ...prefs.models, [agent]: getPatch(prefs.models[agent]) } })
  }
  const add = (event: FormEvent) => {
    event.preventDefault()
    const id = draft.trim()
    if (!validModelId(id) || known.has(id) || custom.size >= 150) return
    update((current) => ({ hidden: current.hidden.filter((entry) => entry !== id), custom: [...current.custom, id] }))
    setDraft('')
  }
  return <details className="ai-model-directory" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>模型列表{hidden.size > 0 && <small>已隐藏 {hidden.size} 个</small>}</summary>
    {open && <div className="ai-model-directory-content">
      <div className="ai-model-search">
        <input className="st-input" type="search" aria-label={`搜索 ${AGENT_LABELS[agent]} 模型`} placeholder="搜索模型"
          value={query} onChange={(event) => { setQuery(event.target.value); setLimit(60) }} />
        <button type="button" className="btn-ghost sm" disabled={!catalog.available || catalog.state === 'loading'} onClick={catalog.refresh}>刷新</button>
      </div>
      <p className="ai-model-hint">取消勾选后不再出现在模型下拉菜单中，已有会话不受影响。</p>
      {catalog.state === 'loading' && <p className="ai-model-hint" role="status">正在获取模型…</p>}
      {catalog.state === 'error' && <p className="ai-model-hint" role="status">暂时无法自动获取模型，可在下方添加模型。</p>}
      {models.length > 0 && <div className="ai-model-list">
        {models.slice(0, limit).map(({ id, label }) => <div key={id} className="ai-model-row">
          <label title={id}>
            <input type="checkbox" aria-label={`显示 ${id}`} checked={!hidden.has(id)} onChange={(event) => {
              const show = event.target.checked
              update((current) => ({ ...current, hidden: show ? current.hidden.filter((entry) => entry !== id) : [...current.hidden, id] }))
            }} />
            <span>{label}{custom.has(id) && <small>自定义</small>}</span>
          </label>
          {custom.has(id) && <button type="button" className="btn-ghost sm" aria-label={`移除 ${id}`} onClick={() =>
            update((current) => ({ custom: current.custom.filter((entry) => entry !== id), hidden: current.hidden.filter((entry) => entry !== id) }))}>移除</button>}
        </div>)}
      </div>}
      {models.length > limit && <button type="button" className="btn-ghost sm" onClick={() => setLimit(limit + 60)}>显示更多模型（{models.length - limit}）</button>}
      <form className="ai-model-search" onSubmit={add}>
        <input className="st-input" aria-label={`${AGENT_LABELS[agent]} 自定义模型 ID`} value={draft} spellCheck={false} maxLength={400}
          placeholder="未列出的模型 ID" onChange={(event) => setDraft(event.target.value)} />
        <button type="submit" className="btn-ghost sm" disabled={!validModelId(draft.trim()) || known.has(draft.trim()) || custom.size >= 150}>添加</button>
      </form>
    </div>}
  </details>
}

export default function AgentSettings() {
  const ai = useStore((s) => s.settings.ai)
  const prefs = useStore((s) => s.settings.aiAgent)
  const remote = useStore((s) => s.projects.find((project) => project.id === s.activeProjectId && project.remoteId))
  const setSetting = useStore((s) => s.setSetting)
  const toast = useStore((s) => s.toast)
  const [scope, setScope] = useState<'local' | 'remote'>(remote ? 'remote' : 'local')
  const projectId = scope === 'remote' ? remote?.id ?? null : null
  const { connections, refresh } = useAgentConnections(projectId)
  const [loggingIn, setLoggingIn] = useState<CliAgent | null>(null)
  const [showKey, setShowKey] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null)
  const [timeoutDraft, setTimeoutDraft] = useState<string | null>(null)
  const [apiOpen, setApiOpen] = useState(false)
  const apiModel = prefs.providers.api.model || ai.model
  const apiReady = !!(ai.baseUrl && ai.apiKey && apiModel)
  const update = (patch: Partial<ArchAgentPreferences>) => setSetting('aiAgent', { ...useStore.getState().settings.aiAgent, ...patch })
  const sendKey = window.timber?.platform === 'darwin' ? '⌘ + Enter' : 'Ctrl + Enter'

  const commitTimeout = (input: HTMLInputElement): void => {
    const current = useStore.getState().settings.ai
    const minutes = input.valueAsNumber
    if (input.validity.valid && Number.isInteger(minutes) && minutes !== current.architectureOptimizeTimeoutMinutes) {
      setSetting('ai', { ...current, architectureOptimizeTimeoutMinutes: minutes })
    }
    setTimeoutDraft(null)
  }

  useEffect(() => {
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [refresh])

  const connect = async (agent: CliAgent) => {
    setLoggingIn(agent)
    try {
      const result = await aiCliLogin(agent)
      toast(result.ok ? 'ok' : 'err', result.message ?? '无法打开登录终端')
    } catch (error) {
      toast('err', String(error))
    } finally {
      setLoggingIn(null)
      refresh()
    }
  }

  const testLegacy = async () => {
    setTesting(true)
    setTestResult(null)
    try {
      const result = await apiFor<{ ok: boolean; model?: string; message?: string }>(projectId)('POST', '/api/ai/test', { ...ai, model: apiModel })
      setTestResult({ ok: result.ok, text: result.ok ? `${result.model ?? apiModel} 已响应` : result.message ?? '连接失败' })
    } catch (error) {
      setTestResult({ ok: false, text: String(error) })
    } finally {
      setTesting(false)
    }
  }

  return (
    <div className="st-card ai-settings">
      <div className="st-card-title">AI 设置</div>
      <section className="ai-settings-section" aria-labelledby="agent-connection-title">
        <div className="ai-settings-heading">
          <div>
            <h2 id="agent-connection-title">服务商连接</h2>
            <p>使用所选机器上已安装的 CLI 和登录账号。</p>
          </div>
          {remote && (
            <select aria-label="检测 Agent 的机器" value={scope} onChange={(event) => setScope(event.target.value === 'remote' ? 'remote' : 'local')}>
              <option value="local">本机</option><option value="remote">当前远端</option>
            </select>
          )}
          <button className="btn-ghost sm" disabled={CLI_AGENTS.every((agent) => connections[agent].loading)} onClick={refresh}>重新检测</button>
        </div>
        <div className="ai-provider-list">
          {CLI_AGENTS.map((agent) => {
            const connection = connections[agent]
            const command = `${agent} login`
            return (
              <article className="st-agent-card" key={agent}>
                <div className="st-agent-head">
                  <span className={`st-agent-mark ${agent}`} aria-hidden="true">{agent === 'kimi' ? 'K' : 'C'}</span>
                  <div className="ai-provider-name"><strong>{AGENT_LABELS[agent]}</strong>{connection.version && <small>{connection.version}</small>}</div>
                  <span className={`st-agent-status ${connection.authenticated ? 'ok' : ''}`}>{connectionLabel(connection)}</span>
                </div>
                {connection.path && <code className="ai-provider-path" title={connection.path}>{connection.path}</code>}
                {connection.error && <div className="st-agent-error" role="alert">{connection.error}</div>}
                <div className="st-agent-actions">
                  {!connection.installed && !connection.loading && (
                    <a className="btn-ghost sm" href={INSTALL_DOCS[agent]} target="_blank" rel="noreferrer">安装说明 ↗</a>
                  )}
                  {!projectId && connection.installed && (
                    <button type="button" className="btn-primary sm" disabled={loggingIn !== null}
                      onClick={() => void connect(agent)}>
                      {loggingIn === agent ? '正在打开终端…' : connection.authenticated ? '重新登录' : '登录'}
                    </button>
                  )}
                  {projectId && connection.installed && (
                    <button type="button" className="btn-ghost sm ai-copy-login" title={`在远端运行 ${command}`}
                      onClick={() => void navigator.clipboard.writeText(command)
                        .then(() => toast('ok', `已复制 ${command}，请在远端终端运行`))
                        .catch(() => toast('err', '无法写入剪贴板'))}>
                      <IconCopy size={13} /> {command}
                    </button>
                  )}
                </div>
                <div className="ai-provider-options">
                  <div className="ai-provider-options-head">
                    <strong>默认运行配置</strong>
                    <button type="button" className="btn-ghost sm" onClick={() => update({ providers: { ...useStore.getState().settings.aiAgent.providers, [agent]: DEFAULT_AGENT_OPTIONS } })}>重置</button>
                  </div>
                  <AgentOptionFields
                    agent={agent} options={prefs.providers[agent]} modelLabel={`${AGENT_LABELS[agent]} 模型`}
                    projectId={projectId} configuredModel={prefs.providers[agent].model}
                    onChange={(patch) => {
                      const providers = useStore.getState().settings.aiAgent.providers
                      update({ providers: { ...providers, [agent]: { ...providers[agent], ...patch } } })
                    }}
                  />
                </div>
                <ModelVisibility agent={agent} projectId={projectId} configured={prefs.providers[agent].model} />
              </article>
            )
          })}
        </div>
      </section>

      <section className="ai-settings-section">
        <div className="ai-settings-heading"><h2>新会话</h2></div>
        <div className="ai-option-fields ai-chat-defaults">
          <label><span>默认服务商</span>
            <select value={prefs.agent} onChange={(event) => update({ agent: event.target.value as ArchAgentKind })}>
              {(['auto', ...CLI_AGENTS, 'api'] as const).map((agent) =>
                <option key={agent} value={agent}>{AGENT_LABELS[agent]}</option>
              )}
            </select>
          </label>
          <label><span>默认会话模式</span>
            <select value={prefs.mode} onChange={(event) => update({ mode: event.target.value as ArchAgentPreferences['mode'] })}>
              <option value="auto">自动识别</option><option value="ask">问答</option><option value="edit">调整架构</option>
            </select>
          </label>
          <label><span>发送快捷键</span>
            <select value={prefs.sendShortcut} onChange={(event) => update({ sendShortcut: event.target.value as ArchAgentPreferences['sendShortcut'] })}>
              <option value="enter">Enter</option><option value="mod-enter">{sendKey}</option>
            </select>
          </label>
        </div>
      </section>

      <section className="ai-settings-section">
        <div className="st-row">
          <label className="st-label" htmlFor="architecture-optimize-timeout">AI 深化超时（分钟）</label>
          <input id="architecture-optimize-timeout" className="st-input" style={{ width: '7rem' }}
            type="number" min={1} max={MAX_ARCHITECTURE_OPTIMIZE_TIMEOUT_MINUTES} step={1}
            aria-describedby="architecture-optimize-timeout-hint"
            value={timeoutDraft ?? ai.architectureOptimizeTimeoutMinutes} onChange={(event) => setTimeoutDraft(event.target.value)}
            onBlur={(event) => commitTimeout(event.currentTarget)} onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); event.currentTarget.blur() }
            }} />
          <div className="st-hint" id="architecture-optimize-timeout-hint">
            一键优化的 AI 阶段时限，源码图就绪后开始计时。默认 {DEFAULT_ARCHITECTURE_OPTIMIZE_TIMEOUT_MINUTES} 分钟。
          </div>
        </div>
      </section>

      <section className="ai-settings-section">
        <div className="ai-settings-heading">
          <label htmlFor="architecture-prompt"><h2>一键优化提示词</h2></label>
          <button className="btn-ghost sm" onClick={() => setSetting('ai', { ...ai, architecturePrompt: DEFAULT_ARCHITECTURE_PROMPT })}>恢复默认</button>
        </div>
        <textarea id="architecture-prompt" className="st-input st-prompt-input" aria-label="一键优化提示词" spellCheck={false}
          value={ai.architecturePrompt} onChange={(event) => setSetting('ai', { ...ai, architecturePrompt: event.target.value })} />
      </section>

      <details className="ai-legacy-settings" onToggle={(event) => setApiOpen(event.currentTarget.open)}>
        <summary>兼容 API</summary>
        <div className="ai-option-fields">
          <label className="ai-option-model"><span>API 地址</span><input type="url" value={ai.baseUrl} onChange={(event) => setSetting('ai', { ...ai, baseUrl: event.target.value })} /></label>
          <label><span>API Key</span><input type={showKey ? 'text' : 'password'} autoComplete="off" value={ai.apiKey} onChange={(event) => setSetting('ai', { ...ai, apiKey: event.target.value })} /></label>
          <label><span>默认模型</span><ModelPicker agent="api" projectId={projectId} enabled={apiOpen} label="兼容 API 默认模型"
            value={apiModel} configured={apiModel} onChange={(model) => {
              const current = useStore.getState().settings
              setSetting('ai', { ...current.ai, model })
              if (current.aiAgent.providers.api.model) update({ providers: { ...current.aiAgent.providers, api: { ...current.aiAgent.providers.api, model: '' } } })
            }} /></label>
        </div>
        <div className="st-agent-actions">
          <button className="btn-ghost sm" onClick={() => setShowKey(!showKey)}>{showKey ? '隐藏密钥' : '显示密钥'}</button>
          <button className="btn-primary sm" disabled={!apiReady || testing} onClick={() => void testLegacy()}>测试连接</button>
          {testResult && <span className={`st-test-msg ${testResult.ok ? 'ok' : 'err'}`} role="status">{testResult.text}</span>}
        </div>
        <ModelVisibility agent="api" projectId={projectId} configured={apiModel} />
      </details>
    </div>
  )
}
