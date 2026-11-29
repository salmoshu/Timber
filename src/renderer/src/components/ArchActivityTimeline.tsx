import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { activityKind, formatActivityElapsed, summarizeArchTools, type ActivityEntry, type ActivityKind } from '../utils/archActivity'
import type { ArchActivity, ArchChatTurn } from '../utils/archConversation'
import { IconChevronDown, IconCopy } from './icons'
import './ArchActivityTimeline.css'

const iconPaths: Record<ActivityKind | 'group' | 'error' | 'running', string> = {
  command: 'm3 5 3 3-3 3m5 0h5',
  read: 'M1.5 8s2.1-4 6.5-4 6.5 4 6.5 4-2.1 4-6.5 4-6.5-4-6.5-4ZM10 8a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z',
  write: 'M7 3H3v10h10V9m-6 1 .5-2.5 5-5 2 2-5 5L7 10Z',
  search: 'M10.5 10.5 14 14m-2.5-7.25a4.25 4.25 0 1 1-8.5 0 4.25 4.25 0 0 1 8.5 0Z',
  tool: 'M9 2a3.5 3.5 0 0 0-4 4.6l-3.1 4a1.7 1.7 0 0 0 2.5 2.3l3.9-3.2A3.5 3.5 0 0 0 13 5l-2 2-2-2 2-2Z',
  phase: 'M3 8h2l2-4 2.5 8 1.5-4h2',
  group: 'M3 4h10M3 8h10M3 12h10',
  error: 'M8 5v3.5m0 2V11m-6-3a6 6 0 1 1 12 0A6 6 0 0 1 2 8Z',
  running: 'M13.5 8a5.5 5.5 0 1 1-5.5-5.5'
}

function ActivityIcon({ kind }: { kind: keyof typeof iconPaths }) {
  return <svg className={`arch-work-icon ${kind === 'running' ? 'arch-work-spin' : ''}`} aria-hidden="true" viewBox="0 0 16 16"
    fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round"><path d={iconPaths[kind]} /></svg>
}

const statusText: Record<NonNullable<ArchActivity['status']>, string> = {
  running: '运行中', done: '已完成', error: '失败', stopped: '已停止', unreported: '未收到结果'
}
const fileText = { added: '新增', modified: '修改', deleted: '删除' }

export function ArchAssistantMarkdown({ text, interim }: { text: string; interim?: boolean }) {
  return <div className={interim ? 'av-ai-answer arch-work-message' : 'av-ai-answer'} aria-label={interim ? 'Agent 过程说明' : 'AI 回答'}>
    <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml disallowedElements={['img']}
      components={{ a: ({ href, children }) => <a href={href} target="_blank" rel="noreferrer">{children}</a> }}>
      {text}
    </ReactMarkdown>
  </div>
}

function Output({ output }: { output: string }) {
  const element = useRef<HTMLPreElement>(null)
  const following = useRef(true)
  useLayoutEffect(() => {
    if (element.current && following.current) element.current.scrollTop = element.current.scrollHeight
  }, [output])
  return <pre ref={element} className="arch-work-output" tabIndex={0} aria-label="工具输出" onScroll={(event) => {
    const node = event.currentTarget
    following.current = node.scrollHeight - node.scrollTop - node.clientHeight < 24
  }}>{output}</pre>
}

function ActivityRow({ step, turnRunning, onInspect, onCopy }: {
  step: ArchActivity
  turnRunning: boolean
  onInspect(): void
  onCopy(text: string): void
}) {
  const [open, setOpen] = useState(false)
  const contentId = useId()
  const kind = activityKind(step)
  const status = step.status === 'running' && !turnRunning ? 'unreported' : step.status ?? 'done'
  const files = step.files ?? []
  const detail = step.detail || files[0]?.path
  const expandable = Boolean(step.detail || step.output || files.length || step.exitCode !== undefined)
  const statusLabel = status !== 'done' ? statusText[status] : undefined
  const elapsed = step.finishedAt !== undefined && step.startedAt !== undefined && step.finishedAt - step.startedAt >= 1000
    ? formatActivityElapsed(step.finishedAt - step.startedAt) : undefined
  const rowContents = <>
    <ActivityIcon kind={kind} />
    <span className="arch-work-tool-label" title={step.label}>{step.label}</span>
    {detail && <code className="arch-work-preview" title={detail}>{detail}</code>}
    <span className="arch-work-end">
      {status === 'running' && <ActivityIcon kind="running" />}
      {status === 'error' && <ActivityIcon kind="error" />}
      {statusLabel && <span className="arch-work-status">{statusLabel}</span>}
      {elapsed && <span>{elapsed}</span>}
      {expandable && <span className="arch-work-chevron"><IconChevronDown size={12} /></span>}
    </span>
  </>

  return <div className={`arch-work-item ${kind === 'phase' ? 'arch-work-phase' : 'arch-work-tool'}`} data-kind={kind} data-status={status}>
    {expandable
      ? <button type="button" className="arch-work-row" aria-expanded={open} aria-controls={contentId} onClick={() => {
        if (!open) onInspect()
        setOpen(!open)
      }}>{rowContents}</button>
      : <div className="arch-work-row">{rowContents}</div>}
    {expandable && <div id={contentId} className="arch-work-detail" hidden={!open}>
      {open && <>
        {step.detail && <pre className="arch-work-input" aria-label={kind === 'command' ? '命令' : '操作详情'}>{step.detail}</pre>}
        {files.length > 0 && <ul className="arch-work-files" aria-label="变更文件">{files.map(({ path, kind: change }, index) =>
          <li key={`${change}:${path}:${index}`}>
            <span data-change={change}>{fileText[change]}</span><code>{path}</code>
          </li>)}</ul>}
        {step.output && <>
          <div className="arch-work-output-meta">
            <span>{step.outputTruncated ? '输出 · 仅保留末尾' : '输出'}</span>
            <button type="button" className="ai-icon" title="复制输出" aria-label="复制输出" onClick={() => onCopy(step.output!)}><IconCopy size={13} /></button>
          </div>
          <Output output={step.output} />
        </>}
        {step.exitCode !== undefined && <span className="arch-work-exit">退出码 <code>{step.exitCode}</code></span>}
      </>}
    </div>}
  </div>
}

function ToolGroup({ steps, turnRunning, onInspect, onCopy }: {
  steps: ArchActivity[]
  turnRunning: boolean
  onInspect(): void
  onCopy(text: string): void
}) {
  const [override, setOverride] = useState<boolean>()
  const contentId = useId()
  const active = turnRunning && steps.some((step) => step.status === 'running')
  const errors = steps.filter((step) => step.status === 'error').length
  const open = override ?? (active || errors > 0)

  function inspectRow() {
    setOverride(true)
    onInspect()
  }

  return <div className="arch-work-group">
    {steps.length > 1 && <button type="button" className="arch-work-row arch-work-group-toggle" aria-expanded={open} aria-controls={contentId} onClick={() => {
      if (!open) onInspect()
      setOverride(!open)
    }}>
      <ActivityIcon kind={active ? 'running' : 'group'} />
      <span className="arch-work-tool-label" title={summarizeArchTools(steps)}>{summarizeArchTools(steps)}</span>
      <span className="arch-work-end">
        {errors > 0 && <span className="arch-work-error-count">{errors} 项失败</span>}
        <span className="arch-work-chevron"><IconChevronDown size={12} /></span>
      </span>
    </button>}
    <div id={contentId} className={steps.length > 1 ? 'arch-work-group-items' : undefined} hidden={steps.length > 1 && !open}>
      {steps.map((step) => <ActivityRow key={step.key} step={step} turnRunning={turnRunning} onInspect={inspectRow} onCopy={onCopy} />)}
    </div>
  </div>
}

function LivePhase({ turn }: { turn: ArchChatTurn }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])
  const step = turn.steps.findLast((item) => item.status === 'running') ?? turn.steps.findLast((item) => item.stage !== 'message')
  return <div className="av-ai-live">
    <ActivityIcon kind="running" />
    <div className="av-ai-live-body" role="status">
      <strong>{step?.label ?? '正在启动 Agent'}</strong>
      {step?.detail && <code className="av-ai-live-detail" title={step.detail}>{step.detail}</code>}
    </div>
    <time className="av-ai-live-time">{formatActivityElapsed(now - turn.startedAt)}</time>
  </div>
}

export default function ArchActivityTimeline({ turn, entries, readingHistory, onCopy }: {
  turn: ArchChatTurn
  entries: ActivityEntry[]
  readingHistory: boolean
  onCopy(text: string): void
}) {
  const [override, setOverride] = useState<boolean>()
  const contentId = useId()
  const running = turn.status === 'running'
  const completed = turn.status === 'done'
  const wasRunning = useRef(running)
  useLayoutEffect(() => {
    if (wasRunning.current && !running && readingHistory) setOverride((previous) => previous ?? true)
    wasRunning.current = running
  }, [running, readingHistory])
  const open = override ?? !completed
  const hasErrors = entries.some((entry) => entry.type === 'tools' && entry.steps.some((step) => step.status === 'error'))
  const elapsed = formatActivityElapsed((turn.finishedAt ?? turn.startedAt) - turn.startedAt)
  const inspect = () => setOverride(true)
  if (!running && !entries.length) return null

  return <section className="arch-work" aria-label="执行过程">
    {running && <LivePhase turn={turn} />}
    {entries.length > 0 && <>
      <button type="button" className="arch-work-fold" aria-expanded={open} aria-controls={contentId} onClick={() => setOverride(!open)}>
        <span>{running ? '执行过程' : completed ? `用时 ${elapsed}` : `${turn.status === 'error' ? '执行失败' : '已停止'} · ${elapsed}`}</span>
        <span className="arch-work-divider" aria-hidden="true" />
        {hasErrors && <span className="arch-work-error-count" title="含失败操作"><ActivityIcon kind="error" /><span className="arch-work-sr-only">含失败操作</span></span>}
        <span className="arch-work-chevron"><IconChevronDown size={12} /></span>
      </button>
      <div id={contentId} className="arch-work-list" hidden={!open}>
        {entries.map((entry) => entry.type === 'tools'
          ? <ToolGroup key={entry.key} steps={entry.steps} turnRunning={running} onInspect={inspect} onCopy={onCopy} />
          : entry.type === 'message'
            ? <ArchAssistantMarkdown key={entry.key} text={entry.step.message!} interim />
            : <ActivityRow key={entry.key} step={entry.step} turnRunning={running} onInspect={inspect} onCopy={onCopy} />)}
      </div>
    </>}
  </section>
}
