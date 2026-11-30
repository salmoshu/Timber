import { useEffect, useRef, useState, type FormEvent } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { useStore } from '../store'
import { AGENT_LABELS, effectiveArchAgent, type ArchAgentBackend, type ArchAgentKind } from '../utils/archAgentOptions'
import { portableConversation, type PortableTurn } from '../utils/portableConversation'
import { useAgentConnections } from '../utils/useAgentConnections'
import { matchLookupPin, type KnowledgeLookup } from '../utils/exploreKnowledge'
import {
  askKnowledge, deleteKnowledgeBase, KNOWLEDGE_SKILL_LABELS, knowledgeError, knowledgeRefLabel, listKnowledgeBases, saveKnowledgeBase,
  searchKnowledge, type KnowledgeAnswer, type KnowledgeBase, type KnowledgeEvidence, type KnowledgeWritingSkill
} from '../utils/knowledge'
import { IconChevronDown, IconClose, IconSearch, IconSettings, WorkspaceIcon } from './icons'
import KnowledgeSourceDialog from './KnowledgeSourceDialog'
import ModelPicker from './ModelPicker'
import './KnowledgeView.css'

const lastBaseKey = 'timber-knowledge-selection-v1'
const writingSkillKey = 'timber-knowledge-writing-skill-v1'
const formatCount = new Intl.NumberFormat('zh-CN')
const updatedLabel = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })

function asCitations(answer: KnowledgeAnswer) {
  return answer.answer.replace(/\[(\d{1,2})\](?![(\[])/g, (match, value: string) =>
    Number(value) >= 1 && Number(value) <= answer.citationCount ? `[${value}](#kb-evidence-${value})` : match)
}

interface RunResult {
  question: string
  evidence: KnowledgeEvidence[]
  warnings: string[]
  checked: number
  total: number
  answer?: KnowledgeAnswer
  aiError?: string
  handoff?: string
}

export default function KnowledgeView({ hidden, lookup }: { hidden: boolean; lookup?: KnowledgeLookup }) {
  const projects = useStore((state) => state.projects)
  const openSettings = useStore((state) => state.openSettings)
  const agentPreferences = useStore((state) => state.settings.aiAgent)
  const apiConfig = useStore((state) => state.settings.ai)
  const { ready: availableCLI } = useAgentConnections(null)
  const [bases, setBases] = useState<KnowledgeBase[]>([])
  const [selected, setSelected] = useState(() => {
    try { return localStorage.getItem(lastBaseKey) ?? '' } catch { return '' }
  })
  const [load, setLoad] = useState({ busy: true, error: '' })
  const [reload, setReload] = useState(0)
  const [managing, setManaging] = useState(false)
  const manager = useRef<HTMLDialogElement>(null)
  const [creating, setCreating] = useState(false)
  const [name, setName] = useState('')
  const [checkedProjects, setCheckedProjects] = useState<string[]>([])
  const [deletePending, setDeletePending] = useState<string>()
  const [query, setQuery] = useState('')
  const queryInput = useRef<HTMLTextAreaElement>(null)
  const [nodeContext, setNodeContext] = useState<KnowledgeLookup>()
  const [agentOverride, setAgentOverride] = useState<ArchAgentKind>()
  const [models, setModels] = useState<Partial<Record<ArchAgentBackend, string>>>({})
  const conversations = useRef(new Map<string, PortableTurn[]>())
  const [writingSkill, setWritingSkill] = useState<KnowledgeWritingSkill>(() => {
    try {
      const saved = localStorage.getItem(writingSkillKey) ?? ''
      return Object.hasOwn(KNOWLEDGE_SKILL_LABELS, saved) ? saved as KnowledgeWritingSkill : ''
    } catch { return '' }
  })
  const [result, setResult] = useState<RunResult>()
  const [source, setSource] = useState<KnowledgeEvidence>()
  const [progress, setProgress] = useState<{ label: string; done?: number; total?: number; isQuery?: boolean }>()
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const operation = useRef<AbortController | null>(null)

  const base = bases.find((item) => item.id === selected) ?? bases[0]
  const folders = projects.filter((item) => item.kind !== 'file')
  const agent = agentOverride ?? agentPreferences.agent
  const backend = effectiveArchAgent(agent, !!(apiConfig.baseUrl.trim() && apiConfig.apiKey.trim() &&
    (models.api?.trim() || agentPreferences.providers.api.model.trim() || apiConfig.model.trim())), availableCLI)
  const model = models[backend] ?? ''
  const busy = Boolean(progress)
  const fileCount = base?.sources.reduce((sum, item) => sum + item.fileCount, 0) ?? 0
  const matchingPin = matchLookupPin(nodeContext, base?.sources ?? [])
  const graphProject = nodeContext && projects.find((project) => project.id === nodeContext.projectId)?.name
  const graphPin = nodeContext && base?.sources.find((pin) => pin.projectId === nodeContext.projectId)
  const managerVisible = managing && !hidden
  const select = (id: string) => {
    setSelected(id)
    setCreating(false)
    setDeletePending(undefined)
    setResult(undefined)
    setSource(undefined)
    setError('')
    setNotice('')
  }

  useEffect(() => {
    const request = new AbortController()
    setLoad({ busy: true, error: '' })
    void listKnowledgeBases(request.signal).then((items) => {
      if (request.signal.aborted) return
      setBases(items)
      setLoad({ busy: false, error: '' })
    }).catch((reason: unknown) => {
      if (!request.signal.aborted) setLoad({ busy: false, error: knowledgeError(reason) })
    })
    return () => request.abort()
  }, [reload])

  const baseId = base?.id
  useEffect(() => {
    if (!baseId) return
    try { localStorage.setItem(lastBaseKey, baseId) } catch { /* Session selection remains available. */ }
  }, [baseId])

  useEffect(() => {
    try { localStorage.setItem(writingSkillKey, writingSkill) } catch { /* Keep the skill for this session. */ }
  }, [writingSkill])

  useEffect(() => {
    if (!lookup) return
    setNodeContext(lookup)
    setQuery(lookup.node.path ?? lookup.node.label)
    queryInput.current?.focus({ preventScroll: true })
  }, [lookup])

  useEffect(() => {
    if (!managerVisible) return
    const dialog = manager.current
    dialog?.showModal()
    return () => dialog?.close()
  }, [managerVisible])

  useEffect(() => () => operation.current?.abort(), [])

  async function run(label: string, work: (signal: AbortSignal) => Promise<void>, isQuery = false) {
    if (operation.current) return
    const request = new AbortController()
    operation.current = request
    setError('')
    setNotice('')
    setProgress({ label, isQuery })
    try {
      await work(request.signal)
    } catch (reason) {
      if (!request.signal.aborted) setError(knowledgeError(reason))
    } finally {
      if (operation.current === request) operation.current = null
      if (!request.signal.aborted) setProgress(undefined)
    }
  }

  function cancel() {
    const request = operation.current
    if (!request) return
    operation.current = null
    request.abort()
    setProgress(undefined)
    setNotice('已停止当前操作。')
  }

  function startCreate() {
    setName('')
    setCheckedProjects(nodeContext && folders.some((project) => project.id === nodeContext.projectId) ? [nodeContext.projectId] : [])
    setCreating(true)
    setDeletePending(undefined)
    setError('')
    setNotice('')
    setManaging(true)
  }

  function closeManager() {
    setManaging(false)
    setDeletePending(undefined)
  }

  async function build(event?: FormEvent, previous?: KnowledgeBase) {
    event?.preventDefault()
    const sources = previous?.sources ?? folders.filter((project) => checkedProjects.includes(project.id))
      .map((project) => ({ projectId: project.id, name: project.name }))
    if (operation.current || !sources.length || !(previous?.name ?? name).trim()) return
    await run(previous ? '正在检查分支上的新提交…' : '正在准备 Git 快照…', async (signal) => {
      const { base: next, changes, changed } = await saveKnowledgeBase(previous?.name ?? name.trim(), sources, previous, signal,
        (label, done, total) => { if (!signal.aborted) setProgress({ label, done, total }) })
      signal.throwIfAborted()
      if (changed) {
        setBases((items) => previous ? items.map((item) => item.id === next.id ? next : item) : [...items, next])
        setSelected(next.id)
        setCreating(false)
        setResult(undefined)
      }
      setNotice(!previous ? `已从 ${next.sources.length} 个项目建库，可以开始检索。`
        : !changed ? '已是项目所在机器上最新的可用提交。'
          : `已更新到新提交，索引新增 ${changes.added}、修改 ${changes.modified}、移除 ${changes.removed}，复用 ${changes.reused} 个文件。`)
    })
  }

  async function remove() {
    if (!base || operation.current || deletePending !== base.id) return
    setDeletePending(undefined)
    await run('正在删除知识库…', async (signal) => {
      await deleteKnowledgeBase(base.id, signal)
      signal.throwIfAborted()
      setBases((items) => items.filter((item) => item.id !== base.id))
      select('')
      setNotice('知识库已删除。')
    })
  }

  async function search(withAI: boolean) {
    const question = query.trim()
    if (!base || !question || operation.current) return
    const sources = matchingPin ? [matchingPin] : base.sources
    const scope = JSON.stringify([base.id, ...sources.map(({ projectId, commit }) => [projectId, commit])])
    const before = conversations.current.get(scope) ?? []
    setResult(undefined)
    await run('正在检索固定提交中的证据…', async (signal) => {
      const found = await searchKnowledge(sources, question, signal)
      const current = { ...found, question, total: sources.length }
      setResult(current)
      if (!withAI || !found.evidence.length) return
      setProgress({ label: '正在根据检索证据生成回答…', isQuery: true })
      try {
        const history = portableConversation(before, 3700)
        const answer = await askKnowledge(question, backend, writingSkill, found.evidence, signal, { model, history })
        if (!signal.aborted) {
          const prior = before.at(-1)?.backend as ArchAgentBackend | undefined
          const handoff = prior && prior !== backend && history.length ? `${AGENT_LABELS[prior]} → ${AGENT_LABELS[backend]}` : undefined
          const turn: PortableTurn = { prompt: question, answer: answer.answer, action: '知识库问答', status: 'done', backend, model }
          conversations.current.set(scope, before.length >= 12 ? [before[0], ...before.slice(-10), turn] : [...before, turn])
          if (conversations.current.size > 10) conversations.current.delete(conversations.current.keys().next().value!)
          setResult({ ...current, answer, handoff })
        }
      } catch (reason) {
        if (!signal.aborted) setResult({ ...current, aiError: knowledgeError(reason) })
      }
    }, true)
  }

  const queryShortcut = window.timber?.platform === 'darwin' ? '⌘ + Enter' : 'Ctrl + Enter'
  const basePicker = (label: string) => <select className="kb-input kb-base-select" aria-label={label}
    title={base?.name} value={baseId ?? ''} disabled={busy || load.busy || !!load.error || !bases.length}
    onChange={(event) => select(event.target.value)}>
    {bases.length ? bases.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)
      : <option value="">{load.busy ? '正在读取…' : '还没有知识库'}</option>}
  </select>
  const status = (inManager: boolean) => <>
    {progress && <div className="kb-status" role="status">
      {progress.isQuery && <span className="chat-composer-spinner" aria-hidden="true" />}
      <span>{progress.label}</span>
      {!!progress.total && <progress max={progress.total} value={progress.done} aria-label="知识库索引进度" />}
      {(inManager || !progress.isQuery) && <button type="button" className="kb-button" onClick={cancel}>停止</button>}
    </div>}
    {notice && <div className="kb-status" role="status">{notice}</div>}
    {error && <div className="kb-status kb-warning" role="alert">{error}</div>}
  </>

  return (
    <section className="kb" hidden={hidden} aria-label="知识库检索与问答">
      <header className="kb-scope-head">
        <div className="kb-base-picker">
          <WorkspaceIcon view="knowledge" size={16} />
          {basePicker('选择知识库')}
          <button type="button" className="kb-button kb-icon-button" aria-label="管理知识库" title="管理知识库"
            aria-haspopup="dialog" onClick={() => setManaging(true)}><IconSettings size={15} /></button>
        </div>
        <div className="kb-scope-caption">
          <span>固定 Git 提交</span>
          {base && <button type="button" className="kb-link" onClick={() => { setCreating(false); setManaging(true) }}>
            {base.sources.length} 个项目 · 查看快照
          </button>}
        </div>
      </header>
      <div className="kb-scroll">
        {nodeContext && <div className="kb-graph-context">
          <div className="kb-graph-title"><strong title={nodeContext.node.path}>{nodeContext.node.label}</strong>
            <button className="kb-link" type="button" onClick={() => setNodeContext(undefined)} aria-label="移除图谱节点范围"><IconClose size={14} /></button>
          </div>
          <small>{graphProject && graphProject + ' · '}{nodeContext.sourceLabel}</small>
          <small>{matchingPin ? `同版本 · 此次只查 ${matchingPin.name} @ ${matchingPin.commit.slice(0, 8)}`
            : graphPin ? `此项目只检索库中固定提交 ${graphPin.commit.slice(0, 8)}，不跟随图谱版本。`
              : base ? '所选知识库没有此项目，节点仅用作检索线索。' : '选取或建立知识库后即可检索。'}</small>
        </div>}
        {!managerVisible && status(false)}
        {load.busy && <div className="kb-empty" role="status">正在读取知识库…</div>}
        {load.error && <div className="kb-empty" role="alert"><p>{load.error}</p>
          <button type="button" className="kb-button" onClick={() => setReload((count) => count + 1)}>重试</button>
        </div>}
        {!load.busy && !load.error && !base && <div className="kb-empty">
          <div className="kb-empty-mark"><WorkspaceIcon view="knowledge" size={23} /></div>
          <h2>从工程找到答案</h2>
          <p>从一个或多个 Git 项目建库。检索无需 AI，每条证据都能回到对应提交的原文。</p>
          <button className="kb-button kb-primary kb-new" type="button" disabled={busy} onClick={startCreate}>新建知识库</button>
        </div>}
        {!load.busy && !load.error && base && !result && !progress?.isQuery && <div className="kb-empty">
          <div className="kb-empty-mark"><IconSearch size={22} /></div>
          <h2>查找代码和文档中的证据</h2>
          <p>输入函数名、文件名或问题。同一快照可继续追问，引用来自本次检索。</p>
        </div>}
        {result?.handoff && <p className="ai-handoff">上下文交接 · {result.handoff}</p>}
        {result && <KnowledgeResults result={result} onSource={setSource} onSettings={() => openSettings('ai')} />}
      </div>
      {!load.busy && !load.error && base && <div className="kb-composer-wrap ai-composer-wrap">
        <form className="kb-card kb-search" onSubmit={(event) => { event.preventDefault(); void search(true) }}>
          <textarea id="kb-query" className="kb-input" ref={queryInput} aria-label="知识库检索与问答输入" rows={2}
            maxLength={2000} value={query} onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (!event.nativeEvent.isComposing && event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                event.preventDefault()
                void search(true)
              }
            }} placeholder="搜索关键词、文件名，或向知识库提问…" />
          <div className="kb-search-footer">
            <div className="kb-actions kb-composer-options">
              <label className="kb-option">
                <span className="kb-option-name">问答后端</span>
                <span className="kb-composer-select">
                  <select className="kb-input" id="kb-agent" value={agent} disabled={busy}
                    onChange={(event) => setAgentOverride(event.target.value as ArchAgentKind)}>
                    {(Object.keys(AGENT_LABELS) as ArchAgentKind[]).map((key) => <option key={key} value={key}>{AGENT_LABELS[key]}</option>)}
                  </select>
                  <IconChevronDown size={12} />
                </span>
              </label>
              <label className="kb-option kb-model-option" title="可为本次知识库问答更换模型，留空沿用 AI 设置">
                <span className="kb-option-name">模型</span>
                <ModelPicker agent={backend} enabled={!hidden} compact className="kb-input" label="知识库问答模型"
                  value={model} disabled={busy} defaultLabel="跟随设置"
                  configured={agentPreferences.providers[backend].model || (backend === 'api' ? apiConfig.model : '')}
                  inherited={agentPreferences.providers[backend].model || (backend === 'api' ? apiConfig.model : '')}
                  onChange={(value) => setModels((previous) => ({ ...previous, [backend]: value }))} />
              </label>
              <label className="kb-option">
                <span className="kb-option-name">写作技能</span>
                <span className="kb-composer-select">
                  <select className="kb-input" id="kb-writing-skill" value={writingSkill} disabled={busy} aria-describedby="kb-writing-note"
                    onChange={(event) => setWritingSkill(event.target.value as KnowledgeWritingSkill)}>
                    {Object.entries(KNOWLEDGE_SKILL_LABELS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
                  </select>
                  <IconChevronDown size={12} />
                </span>
              </label>
              <button type="button" className="kb-link kb-composer-settings" title="AI 设置" aria-label="AI 设置" onClick={() => openSettings('ai')}>
                <IconSettings size={15} />
              </button>
            </div>
            <div className="kb-actions kb-composer-submit">
              <button className="kb-button" type="button" disabled={busy || !query.trim()} onClick={() => void search(false)}><IconSearch /> 仅检索</button>
              {progress?.isQuery ? (
                <button className="kb-button kb-primary kb-composer-send stop" type="button" onClick={cancel} aria-label="停止当前请求">
                  <span className="chat-composer-stop-mark" aria-hidden="true" /> 停止
                </button>
              ) : (
                <button className="kb-button kb-primary kb-composer-send" type="submit" disabled={busy || !query.trim()} title={`${queryShortcut} 发送`}>
                  问知识库
                  <svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 19V5m0 0-6 6m6-6 6 6" /></svg>
                </button>
              )}
            </div>
          </div>
        </form>
        <div className="kb-composer-caption">
          <small className="kb-note" id="kb-writing-note" title="写作技能只润色回答，不修改原文或引用。">仅检索不调用 AI · 问答发送命中片段</small>
          <span className="ai-composer-shortcut" title={`${queryShortcut} 发送`}>{queryShortcut}</span>
        </div>
      </div>}
      {managerVisible && <dialog className="kb-manager" ref={manager} aria-labelledby="kb-manager-title"
        onCancel={(event) => { event.preventDefault(); closeManager() }}
        onClick={(event) => { if (event.target === event.currentTarget) closeManager() }}>
        <div className="kb-manager-shell">
          <header>
            <div><div className="kb-eyebrow">探索</div><h2 id="kb-manager-title">管理知识库</h2></div>
            <button className="kb-button kb-icon-button" type="button" aria-label="关闭知识库管理" onClick={closeManager}><IconClose size={17} /></button>
          </header>
          <div className="kb-manager-body">
            {status(true)}
            {load.busy ? <p role="status">正在读取知识库…</p> : load.error ? <div role="alert">
              <p>{load.error}</p><button className="kb-button" type="button" onClick={() => setReload((count) => count + 1)}>重试</button>
            </div> : creating ? <form className="kb-card kb-create" onSubmit={(event) => void build(event)}>
              <h3>新建知识库</h3>
              <p>选择已打开的 Git 工程。仅收录已提交的文档、源码和配置。</p>
              <label className="kb-label" htmlFor="kb-name">知识库名称</label>
              <input id="kb-name" className="kb-input" autoFocus maxLength={80} value={name} disabled={busy}
                onChange={(event) => setName(event.target.value)} placeholder="例如 GNSS 解算工程" required />
              <fieldset className="kb-project-picker" disabled={busy}>
                <legend>项目来源 <span>{checkedProjects.length} 已选</span></legend>
                {folders.length === 0 && <p>请先添加至少一个已有提交的 Git 工程。</p>}
                {folders.map((project) => <label key={project.id} className="kb-project-choice">
                  <input type="checkbox" checked={checkedProjects.includes(project.id)}
                    onChange={(event) => setCheckedProjects((items) => event.target.checked
                      ? [...items, project.id] : items.filter((id) => id !== project.id))} />
                  <span><strong>{project.name}</strong><small title={project.path}>{project.path}</small></span>
                  {project.remoteId && <span className="kb-tag">远程</span>}
                </label>)}
              </fieldset>
              <div className="kb-actions">
                <button className="kb-button kb-primary" type="submit" disabled={busy || !name.trim() || !checkedProjects.length}>建立索引</button>
                <button className="kb-button" type="button" disabled={busy} onClick={() => { setCreating(false); setError('') }}>返回</button>
              </div>
            </form> : <>
              <div className="kb-manager-picker">
                {basePicker('管理的知识库')}
                <button className="kb-button kb-primary" type="button" disabled={busy} onClick={startCreate}>新建知识库</button>
              </div>
              {base && <>
                <div className="kb-base-summary">
                  <strong>{base.name}</strong>
                  <small>{base.sources.length} 个项目 · {formatCount.format(fileCount)} 个文件 · 更新于 {updatedLabel.format(new Date(base.updatedAt))}</small>
                </div>
                <div className="kb-card kb-sources">
                  <h3>项目快照</h3>
                  <p>更新只读取原分支在项目所在机器上最新可用的提交，不拉取、切换分支或收录未提交改动。分离 HEAD 保持不变。</p>
                  {base.sources.map((item) => <div key={item.projectId} className="kb-source-row">
                    <div><strong>{item.name}</strong> <span className="kb-tag">{knowledgeRefLabel(item.ref)}</span>
                      {!projects.some((project) => project.id === item.projectId) && <span className="kb-tag">项目离线</span>}
                    </div>
                    <code title={item.commit}>{item.commit.slice(0, 10)}</code>
                    <small>{formatCount.format(item.fileCount)} 文件 · {formatCount.format(item.chunkCount)} 片段{item.skipped ? ` · 跳过 ${formatCount.format(item.skipped)} 项` : ''}{item.limited ? ' · 达到索引容量上限' : ''}</small>
                  </div>)}
                </div>
                {deletePending === base.id ? (
                  <div className="kb-delete-confirm">
                    <p>删除「{base.name}」？项目文件和 Git 提交不会被修改。</p>
                    <div className="kb-actions">
                      <button className="kb-button kb-danger" type="button" disabled={busy} onClick={() => void remove()}>确认删除</button>
                      <button className="kb-button" type="button" onClick={() => setDeletePending(undefined)}>取消</button>
                    </div>
                  </div>
                ) : <div className="kb-actions">
                  <button className="kb-button" type="button" disabled={busy} onClick={() => void build(undefined, base)}>更新到最新提交</button>
                  <button className="kb-button kb-danger" type="button" disabled={busy} onClick={() => setDeletePending(base.id)}>删除知识库</button>
                </div>}
              </>}
            </>}
          </div>
          <footer><button className="kb-button" type="button" onClick={closeManager}>返回对话</button></footer>
        </div>
      </dialog>}
      {!hidden && source && <KnowledgeSourceDialog key={`${source.projectId}:${source.commit}:${source.path}:${source.firstLine}`}
        evidence={source} onClose={() => setSource(undefined)} />}
    </section>
  )
}

function KnowledgeResults({ result, onSource, onSettings }: {
  result: RunResult
  onSource(evidence: KnowledgeEvidence): void
  onSettings(): void
}) {
  const citedAnswer = result.answer && asCitations(result.answer)
  return (
    <section className="kb-results" aria-label="检索结果">
      <div className="kb-result-title"><h2>{result.question}</h2><span>已检索 {result.checked}/{result.total} 个项目</span></div>
      {result.warnings.length > 0 && <div className="kb-status kb-warning">
        <div><strong>部分项目无法检索</strong><ul>{result.warnings.map((message, index) => <li key={index}>{message}</li>)}</ul></div>
      </div>}
      {result.aiError && <div className="kb-status kb-warning" role="alert">
        <span>{result.aiError}，下方仍可查看检索证据。</span>
        <button className="kb-link" type="button" onClick={onSettings}>打开 AI 设置</button>
      </div>}
      {result.answer && citedAnswer && <article className="kb-card kb-answer">
        <header>
          <h2>AI 回答</h2>
          <span className="kb-tag">{AGENT_LABELS[result.answer.provider]}</span>
          {result.answer.skill && <span className="kb-tag kb-writing-skill-tag">{KNOWLEDGE_SKILL_LABELS[result.answer.skill]}</span>}
        </header>
        {!citedAnswer.includes('](#kb-evidence-') && <p className="kb-note">回答未给出有效引用，请以检索证据为准。</p>}
        <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml disallowedElements={['img']}
          components={{ a: ({ href, children }) => {
            const number = Number(/^#kb-evidence-(\d{1,2})$/.exec(href ?? '')?.[1])
            const item = number <= (result.answer?.citationCount ?? 0) ? result.evidence[number - 1] : undefined
            return item ? <button className="kb-citation" type="button" onClick={() => onSource(item)}
              title={`${item.projectName} · ${item.path} · 第 ${item.firstLine}–${item.lastLine} 行`}>{children}</button> : <span>{children}</span>
          } }}>{citedAnswer}</ReactMarkdown>
      </article>}
      {result.evidence.length === 0 ? <div className="kb-card kb-no-results">
        <strong>{result.checked ? '没有找到相关证据' : '没有可检索的项目快照'}</strong>
        <p>{result.checked ? '试试更具体的函数名、文件名或关键词。没有证据时不会调用 AI。' : '请检查项目连接或更新知识库。'}</p>
      </div> : <div className="kb-evidence">
        <h2>检索证据 <span>{result.evidence.length}</span></h2>
        {result.evidence.map((item, index) => <article className="kb-card kb-hit" key={`${item.projectId}:${item.path}:${item.firstLine}:${index}`}>
          <header>
            <span className="kb-citation">{index + 1}</span>
            <div><strong>{item.projectName} · {item.path}</strong>
              <small><code title={item.commit}>{item.commit.slice(0, 10)}</code> · 第 {item.firstLine}–{item.lastLine} 行
                {result.answer && index >= result.answer.citationCount ? ' · 未发给 AI' : ''}</small>
            </div>
            <button type="button" className="kb-button" onClick={() => onSource(item)}>查看原文</button>
          </header>
          <details open={index === 0}><summary>命中片段</summary><pre>{item.text.trimEnd()}</pre></details>
        </article>)}
      </div>}
    </section>
  )
}
