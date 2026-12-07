// Entire AI 会话卡片：提交详情与搜索结果内联共用。
// 数据存于本仓库 git 对象（refs/entire/checkpoints/*），只读展示，不依赖 entire 二进制；
// commit 有 trailer 但 ref 未同步（clone 默认不带）时提供「同步」按钮。
import { useEffect, useMemo, useState } from 'react'
import type {
  EntireCheckpointDetail,
  EntireSessionInfo,
  EntireTranscriptLine,
  EntireTokenUsage
} from '@shared/types'
import { entireCheckpoint, entireSync, entireTranscript } from '../api'
import { apiCallFor, useStore } from '../store'
import { entireToolLabel, entireTranscriptEntries, type EntireConversationEntry } from '../utils/entireTranscript'
import { ArchAssistantMarkdown } from './ArchActivityTimeline'
import { IconChevronDown, IconCopy } from './icons'

interface Props {
  projectId: string
  checkpointId: string
  /** 初始即展开（搜索结果内联时） */
  defaultOpen?: boolean
  sessionIndex?: number
}

type CardState =
  | { st: 'loading' }
  | { st: 'ok'; data: EntireCheckpointDetail }
  | { st: 'not-synced' }
  | { st: 'error'; msg: string }

/** token 数缩写：1234 → 1.2k */
function fmtTokens(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}

function fmtTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** token 用量一行：in/out/cache/API 次数 */
function TokenLine({ usage }: { usage: EntireTokenUsage }) {
  return (
    <span className="ec-tokens">
      token 输入 {fmtTokens(usage.inputTokens)} · 输出 {fmtTokens(usage.outputTokens)}
      {usage.cacheReadTokens > 0 && ` · 缓存 ${fmtTokens(usage.cacheReadTokens)}`}
    </span>
  )
}

function ToolActivity({ tools }: { tools: string[] }) {
  const counts = new Map<string, number>()
  for (const tool of tools) {
    const label = entireToolLabel(tool)
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  return (
    <details className="ec-tool-activity">
      <summary><IconChevronDown size={12} /><span>完成 {tools.length} 项操作</span></summary>
      <ul>{[...counts].map(([label, count]) => <li key={label}><span>{label}</span>{count > 1 && <span>× {count}</span>}</li>)}</ul>
    </details>
  )
}

function TranscriptMsg({ entry }: { entry: Extract<EntireConversationEntry, { kind: 'message' }> }) {
  const user = entry.role === 'user'
  return (
    <article className={`ec-chat-message ${user ? 'ec-chat-user' : 'ec-chat-assistant'}`}>
      <header className="ec-chat-message-meta">
        {!user && <span className="ec-chat-avatar" aria-hidden="true">AI</span>}
        <strong>{user ? '你' : 'AI 助手'}</strong>
        {entry.timestamp && <time>{fmtTime(entry.timestamp)}</time>}
        {!user && <button type="button" className="ec-copy-message" title="复制回答" aria-label="复制回答"
          onClick={() => void navigator.clipboard.writeText(entry.text)}><IconCopy size={13} /></button>}
      </header>
      {user
        ? <div className="ec-chat-user-text">{entry.text}</div>
        : <ArchAssistantMarkdown text={entry.text} />}
      {!!entry.tools.length && <ToolActivity tools={entry.tools} />}
    </article>
  )
}

/** 单个会话块：元信息 + prompt + files + 按需加载的完整对话 */
function SessionBlock({
  projectId,
  checkpointId,
  session
}: {
  projectId: string
  checkpointId: string
  session: EntireSessionInfo
}) {
  const toast = useStore((s) => s.toast)
  const [showTranscript, setShowTranscript] = useState(false)
  const [lines, setLines] = useState<EntireTranscriptLine[] | null>(null)
  const [truncated, setTruncated] = useState(false)
  const [loading, setLoading] = useState(false)
  const entries = useMemo(() => entireTranscriptEntries(lines ?? []), [lines])

  const toggle = async (): Promise<void> => {
    if (showTranscript) {
      setShowTranscript(false)
      return
    }
    setShowTranscript(true)
    if (lines !== null) return
    setLoading(true)
    try {
      const r = await entireTranscript(projectId, checkpointId, session.index, apiCallFor(projectId))
      if (r.ok) {
        setLines(r.lines)
        setTruncated(r.truncated)
      } else {
        toast('err', `会话记录读取失败：${r.error}`)
        setShowTranscript(false)
      }
    } catch (e) {
      toast('err', `会话记录读取失败：${e}`)
      setShowTranscript(false)
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="ec-session">
      <div className="ec-meta">
        {session.agent && <span className="ec-badge">{session.agent}</span>}
        {session.model && <span className="ec-badge ec-badge-model">{session.model}</span>}
        {session.createdAt && <span>{fmtTime(session.createdAt)}</span>}
        {session.turnCount > 0 && <span>{session.turnCount} 轮</span>}
        {session.tokenUsage && <TokenLine usage={session.tokenUsage} />}
      </div>
      {session.prompt && !showTranscript && <pre className="ec-prompt">{session.prompt}</pre>}
      {session.filesTouched.length > 0 && (
        <details className="ec-files">
          <summary>变更文件 · {session.filesTouched.length}</summary>
          <div>{session.filesTouched.map((f) => <code key={f} className="ec-file">{f}</code>)}</div>
        </details>
      )}
      <button type="button" className="ec-transcript-btn" aria-expanded={showTranscript} onClick={() => void toggle()}>
        <span>{showTranscript ? '收起对话' : '查看完整对话'}</span><IconChevronDown size={13} />
      </button>
      {showTranscript && (
        <div className="ec-transcript ec-chat" aria-label="AI 会话消息">
          {loading && <div className="hv-loading">对话加载中…</div>}
          {!loading && lines && entries.length === 0 && <div className="ai-none">无可显示的会话消息</div>}
          {!loading && entries.map((entry) => entry.kind === 'message'
            ? <TranscriptMsg key={entry.key} entry={entry} />
            : <ToolActivity key={entry.key} tools={entry.tools} />)}
          {truncated && <div className="ec-truncated">对话较长，仅显示最近保存的一部分</div>}
        </div>
      )}
    </div>
  )
}

export default function EntireCard({ projectId, checkpointId, defaultOpen, sessionIndex }: Props) {
  const toast = useStore((s) => s.toast)
  const [open, setOpen] = useState(defaultOpen ?? false)
  const [state, setState] = useState<CardState | null>(null)
  const [syncing, setSyncing] = useState(false)
  const sessions = state?.st === 'ok'
    ? state.data.sessions.filter((session) => sessionIndex === undefined || session.index === sessionIndex)
    : []

  const load = async (): Promise<void> => {
    setState({ st: 'loading' })
    try {
      const r = await entireCheckpoint(projectId, checkpointId, apiCallFor(projectId))
      if (r.ok) setState({ st: 'ok', data: r })
      else if (r.error === 'not-synced') setState({ st: 'not-synced' })
      else setState({ st: 'error', msg: r.error })
    } catch (e) {
      setState({ st: 'error', msg: String(e) })
    }
  }

  // 展开时懒加载（仅首次）
  useEffect(() => {
    if (open && state === null) void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const doSync = async (): Promise<void> => {
    setSyncing(true)
    try {
      const r = await entireSync(projectId, apiCallFor(projectId))
      if (r.ok) {
        toast('ok', `已同步 ${r.synced} 个 AI 会话 checkpoint`)
        await load()
      } else if (r.error === 'no-remote') {
        toast('err', '该仓库没有配置远端，无法同步会话数据')
      } else {
        toast('err', `同步失败：${r.detail ?? r.error}`)
      }
    } catch (e) {
      toast('err', `同步失败：${e}`)
    } finally {
      setSyncing(false)
    }
  }

  return (
    <div className="entire-card">
      <button className="ec-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="ec-spark" aria-hidden="true">AI</span>
        <span className="ec-title">AI 会话</span>
        {sessions[0]?.agent && (
          <span className="ec-head-meta">{sessions[0].agent}</span>
        )}
        <span className="ec-chevron"><IconChevronDown size={13} /></span>
      </button>
      {open && (
        <div className="ec-body">
          {(!state || state.st === 'loading') && <div className="hv-loading">会话加载中…</div>}
          {state?.st === 'not-synced' && (
            <div className="ec-notsynced">
              <span>会话数据未同步到本地（clone 默认不含 checkpoint refs）</span>
              <button className="ec-sync-btn" disabled={syncing} onClick={() => void doSync()}>
                {syncing ? '同步中…' : '同步'}
              </button>
            </div>
          )}
          {state?.st === 'error' && <div className="ai-none">会话数据读取失败：{state.msg}</div>}
          {state?.st === 'ok' && (
            <>
            {sessions.map((sess) => (
              <SessionBlock
                key={sess.index}
                projectId={projectId}
                checkpointId={checkpointId}
                session={sess}
              />
            ))}
            {sessions.length === 0 && <div className="ai-none">checkpoint 内无会话</div>}
            </>
          )}
          <div className="ec-privacy">
            AI 会话保存在 Git checkpoint 中，上传到公开仓库的记录可被读取。
          </div>
        </div>
      )}
    </div>
  )
}
