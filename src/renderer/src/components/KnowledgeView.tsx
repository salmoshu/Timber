import { useEffect, useRef, useState, type FormEvent } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { useStore } from '../store'
import { AGENT_LABELS, type ArchAgentKind } from '../utils/archAgentOptions'
import { askConfirm } from '../utils/dialogs'
import {
  askKnowledge, deleteKnowledgeBase, KNOWLEDGE_SKILL_LABELS, knowledgeError, knowledgeRefLabel, listKnowledgeBases, saveKnowledgeBase,
  searchKnowledge, type KnowledgeAnswer, type KnowledgeBase, type KnowledgeEvidence, type KnowledgeWritingSkill
} from '../utils/knowledge'
import { IconChevronDown, IconSearch, IconSettings, WorkspaceIcon } from './icons'
import KnowledgeSourceDialog from './KnowledgeSourceDialog'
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
  answer?: KnowledgeAnswer
  aiError?: string
}

export default function KnowledgeView({ hidden = false }: { hidden?: boolean }) {
  const projects = useStore((state) => state.projects)
  const openSettings = useStore((state) => state.openSettings)
  const agentPreference = useStore((state) => state.settings.aiAgent.agent)
  const [bases, setBases] = useState<KnowledgeBase[]>([])
  const [selected, setSelected] = useState(() => {
    try { return localStorage.getItem(lastBaseKey) ?? '' } catch { return '' }
  })
  const [load, setLoad] = useState({ busy: true, error: '' })
  const [reload, setReload] = useState(0)
  const [creating, setCreating] = useState(false)
  const [name, setName] = useState('')
  const [checkedProjects, setCheckedProjects] = useState<string[]>([])
  const [query, setQuery] = useState('')
  const [agentOverride, setAgentOverride] = useState<ArchAgentKind>()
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
  const agent = agentOverride ?? agentPreference
  const busy = !!progress
  const fileCount = base?.sources.reduce((sum, item) => sum + item.fileCount, 0) ?? 0
  const select = (id: string) => {
    setSelected(id)
    setCreating(false)
    setResult(undefined)
    setQuery('')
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
    setCheckedProjects([])
    setCreating(true)
    setError('')
    setNotice('')
  }

  async function build(event?: FormEvent, previous?: KnowledgeBase) {
    event?.preventDefault()
    const sources = previous?.sources ?? folders.filter((project) => checkedProjects.includes(project.id))
      .map((project) => ({ projectId: project.id, name: project.name }))
    if (!sources.length || !(previous?.name ?? name).trim()) return
    await run(previous ? '正在检查分支上的新提交…' : '正在准备 Git 快照…', async (signal) => {
      const { base: next, changes, changed } = await saveKnowledgeBase(previous?.name ?? name.trim(), sources, previous, signal,
        (label, done, total) => { if (!signal.aborted) setProgress({ label, done, total }) })
      signal.throwIfAborted()
      if (changed) {
        setBases((items) => previous ? items.map((item) => item.id === next.id ? next : item) : [...items, next])
        setSelected(next.id)
        setCreating(false)
        setResult(undefined)
        if (!previous) setQuery('')
      }
      setNotice(!previous ? `已从 ${next.sources.length} 个项目建库，可以开始检索。`
        : !changed ? '已是项目所在机器上最新的可用提交。'
          : `已更新到新提交，索引新增 ${changes.added}、修改 ${changes.modified}、移除 ${changes.removed}，复用 ${changes.reused} 个文件。`)
    })
  }

  async function remove() {
    if (!base || busy) return
    if (!await askConfirm(`确定删除「${base.name}」？这不会修改任何项目文件或 Git 提交。`,
      { title: '删除知识库', confirmLabel: '删除', danger: true })) return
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
    if (!base || !question || busy) return
    setResult(undefined)
    await run('正在检索固定提交中的证据…', async (signal) => {
      const found = await searchKnowledge(base, question, signal)
      const current = { ...found, question }
      setResult(current)
      if (!withAI || !found.evidence.length) return
      setProgress({ label: '正在根据检索证据生成回答…', isQuery: true })
      try {
        const answer = await askKnowledge(question, agent, writingSkill, found.evidence, signal)
        if (!signal.aborted) setResult({ ...current, answer })
      } catch (reason) {
        if (!signal.aborted) setResult({ ...current, aiError: knowledgeError(reason) })
      }
    }, true)
  }

  const citedAnswer = result?.answer ? asCitations(result.answer) : undefined
  const queryShortcut = window.timber?.platform === 'darwin' ? '⌘ + Enter' : 'Ctrl + Enter'
  return (
    <main className="kb" hidden={hidden} data-workspace="knowledge">
      <aside className="kb-rail" aria-label="知识库列表">
        <div className="kb-rail-heading"><WorkspaceIcon view="knowledge" size={18} /><strong>知识库</strong><span>{bases.length}</span></div>
        <button type="button" className="kb-button kb-primary kb-new" disabled={busy || load.busy || !!load.error}
          onClick={startCreate}><span aria-hidden="true">＋</span> 新建知识库</button>
        <div className="kb-library">
          {!load.busy && !load.error && bases.length === 0 && <p>还没有知识库</p>}
          {bases.map((item) => <button type="button" key={item.id} disabled={busy} className="kb-library-item"
            aria-current={!creating && item.id === base?.id ? 'true' : undefined} onClick={() => select(item.id)}>
            <WorkspaceIcon view="knowledge" size={16} />
            <span><strong title={item.name}>{item.name}</strong><small>{item.sources.length} 个项目</small></span>
          </button>)}
        </div>
        <p className="kb-rail-note">以 Git 提交为准<br />建库、检索无需 AI 服务</p>
      </aside>

      <div className="kb-main">
        <div className="kb-content">
          {load.busy && <div className="kb-empty" role="status">正在读取知识库…</div>}
          {load.error && <div className="kb-empty" role="alert"><p>{load.error}</p>
            <button type="button" className="kb-button" onClick={() => setReload((count) => count + 1)}>重试</button>
          </div>}

          {!load.busy && !load.error && creating && <form className="kb-card kb-create" onSubmit={(event) => void build(event)}>
            <div className="kb-eyebrow">创建 Git 快照</div>
            <h1>新建知识库</h1>
            <p>选择一个或多个已打开的工程目录。仅收录已提交的文档、源码和配置，未提交的改动不进入知识库。</p>
            <label className="kb-label" htmlFor="kb-name">知识库名称</label>
            <input id="kb-name" className="kb-input" autoFocus maxLength={80} value={name} disabled={busy}
              onChange={(event) => setName(event.target.value)} placeholder="例如 GNSS 解算工程" required />
            <fieldset className="kb-project-picker" disabled={busy}>
              <legend>项目来源 <span>{checkedProjects.length} 已选</span></legend>
              {folders.length === 0 && <p>请先在资源工作区添加至少一个已提交的 Git 工程。</p>}
              {folders.map((project) => <label key={project.id} className="kb-project-choice">
                <input type="checkbox" checked={checkedProjects.includes(project.id)}
                  onChange={(event) => setCheckedProjects((items) => event.target.checked
                    ? [...items, project.id] : items.filter((id) => id !== project.id))} />
                <span><strong>{project.name}</strong><small title={project.path}>{project.path}</small></span>
                {project.id.includes(':') && <span className="kb-tag">远程</span>}
              </label>)}
            </fieldset>
            <div className="kb-actions">
              <button className="kb-button kb-primary" type="submit" disabled={busy || !name.trim() || !checkedProjects.length}>建立索引</button>
              <button className="kb-button" type="button" disabled={busy} onClick={() => { setCreating(false); setError('') }}>返回</button>
            </div>
          </form>}

          {!load.busy && !load.error && !creating && !base && <div className="kb-empty">
            <div className="kb-empty-mark"><WorkspaceIcon view="knowledge" size={29} /></div>
            <h1>从工程找到答案</h1>
            <p>把一个或多个 Git 项目的文档和源码放进同一个知识库。搜索或提问时，每条证据都能回到对应提交的原文。</p>
            <button className="kb-button kb-primary" type="button" onClick={startCreate}>新建知识库</button>
          </div>}

          {!creating && base && !load.error && <>
            <div className="kb-header">
              <div>
                <div className="kb-eyebrow">项目知识库</div>
                <h1 title={base.name}>{base.name}</h1>
                <p>{base.sources.length} 个项目 · {formatCount.format(fileCount)} 个已索引文件 · 更新于 {updatedLabel.format(new Date(base.updatedAt))}</p>
              </div>
              <div className="kb-actions">
                <button className="kb-button" type="button" disabled={busy} onClick={() => void build(undefined, base)}>更新到最新提交</button>
                <button className="kb-button kb-danger" type="button" disabled={busy} onClick={() => void remove()}>删除知识库</button>
              </div>
            </div>
            <details className="kb-card kb-sources">
              <summary><strong>项目快照</strong><span>{base.sources.length} 个固定提交</span></summary>
              <p>更新会读取建库时分支在项目所在机器上的最新提交，不会拉取远程或切换分支。分离 HEAD 保持原提交。</p>
              {base.sources.map((item) => <div key={item.projectId} className="kb-source-row">
                <div><strong>{item.name}</strong> <span className="kb-tag">{knowledgeRefLabel(item.ref)}</span>
                  {!projects.some((project) => project.id === item.projectId) && <span className="kb-tag">项目离线</span>}
                </div>
                <code title={item.commit}>{item.commit.slice(0, 10)}</code>
                <small>{formatCount.format(item.fileCount)} 文件 · {formatCount.format(item.chunkCount)} 片段{item.skipped ? ` · 跳过 ${formatCount.format(item.skipped)} 项` : ''}{item.limited ? ' · 达到索引容量上限' : ''}</small>
              </div>)}
            </details>
            <form className="kb-card kb-search" onSubmit={(event) => { event.preventDefault(); void search(true) }}>
              <label className="kb-label" htmlFor="kb-query">检索与问答</label>
              <textarea id="kb-query" className="kb-input" rows={3} maxLength={2000} value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (!event.nativeEvent.isComposing && event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                    event.preventDefault()
                    void search(true)
                  }
                }} placeholder="例如 RTK 解算在哪个模块？也可以输入函数名、配置项或文件名。" />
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
                  <label className="kb-option">
                    <span className="kb-option-name">写作技能</span>
                    <span className="kb-composer-select">
                      <select className="kb-input" id="kb-writing-skill" value={writingSkill} disabled={busy}
                        onChange={(event) => setWritingSkill(event.target.value as KnowledgeWritingSkill)} aria-describedby="kb-writing-note">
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
                    <button className="kb-button kb-primary kb-composer-send stop" type="button" onClick={cancel} title="停止当前请求" aria-label="停止当前请求">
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
              <div>
                <small className="kb-note">仅检索不会调用 AI。问答会向所选后端发送问题和命中的证据片段。</small>
                <small className="kb-note kb-writing-note" id="kb-writing-note">写作技能只润色回答，不修改项目原文或引用。</small>
              </div>
              <span className="ai-composer-shortcut" title={`${queryShortcut} 发送`}>{queryShortcut}</span>
            </div>
          </>}

          {progress && <div className="kb-status" role="status">
            {progress.isQuery && <span className="chat-composer-spinner" aria-hidden="true" />}
            <span>{progress.label}</span>
            {progress.total && <progress max={progress.total} value={progress.done} aria-label="知识库索引进度" />}
            {(!progress.isQuery || !base || creating || !!load.error) && <button type="button" className="kb-button" onClick={cancel}>停止</button>}
          </div>}
          {notice && <div className="kb-status" role="status">{notice}</div>}
          {error && <div className="kb-status kb-warning" role="alert">{error}</div>}

          {!creating && base && result && <section className="kb-results" aria-label="检索结果">
            <div className="kb-result-title"><h2>{result.question}</h2><span>已检索 {result.checked}/{base.sources.length} 个项目</span></div>
            {result.warnings.length > 0 && <div className="kb-status kb-warning">
              <div><strong>部分项目无法检索</strong><ul>{result.warnings.map((message, index) => <li key={index}>{message}</li>)}</ul></div>
            </div>}
            {result.aiError && <div className="kb-status kb-warning" role="alert">
              <span>{result.aiError}，下方仍可查看检索证据。</span>
              <button className="kb-link" type="button" onClick={() => openSettings('ai')}>打开 AI 设置</button>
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
                  return item ? <button className="kb-citation" type="button" onClick={() => setSource(item)}
                    title={`${item.projectName} · ${item.path} · 第 ${item.firstLine}–${item.lastLine} 行`}>{children}</button> : <span>{children}</span>
                } }}>{citedAnswer}</ReactMarkdown>
            </article>}
            {result.evidence.length === 0 ? <div className="kb-card kb-no-results">
              <strong>{result.checked ? '没有找到相关证据' : '没有可检索的项目快照'}</strong>
              <p>{result.checked ? '试试更具体的函数名、文件名或关键词。没有证据时，不会让 AI 猜测。' : '请检查项目连接或重新更新知识库。'}</p>
            </div> : <div className="kb-evidence">
              <h2>检索证据 <span>{result.evidence.length}</span></h2>
              {result.evidence.map((item, index) => <article className="kb-card kb-hit" key={`${item.projectId}:${item.path}:${item.firstLine}:${index}`}>
                <header>
                  <span className="kb-citation">{index + 1}</span>
                  <div><strong>{item.projectName} · {item.path}</strong>
                    <small><code title={item.commit}>{item.commit.slice(0, 10)}</code> · 第 {item.firstLine}–{item.lastLine} 行
                      {result.answer && index >= result.answer.citationCount ? ' · 未发给 AI' : ''}</small>
                  </div>
                  <button type="button" className="kb-button" onClick={() => setSource(item)}>查看原文</button>
                </header>
                <details open={index === 0}><summary>命中片段</summary><pre>{item.text.trimEnd()}</pre></details>
              </article>)}
            </div>}
          </section>}
        </div>
      </div>
      {!hidden && source && <KnowledgeSourceDialog key={`${source.projectId}:${source.commit}:${source.path}:${source.firstLine}`}
        evidence={source} onClose={() => setSource(undefined)} />}
    </main>
  )
}
