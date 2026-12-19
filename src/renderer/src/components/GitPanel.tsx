import { askConfirm } from '../utils/dialogs'
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import type { GitChange, GitStatus } from '@shared/types'
import { activeWorkspaceRevision, apiFor, useStore } from '../store'
import Chevron from './Chevron'
import EntireSetupButton from './EntireSetup'
import { HistoryList } from './HistoryView'
import { gitChangeName } from '../utils/gitChangeName'

/** 状态码 → 徽标文案与配色（模仿 VSCode） */
const CODE_LETTER: Record<string, string> = { M: 'M', A: 'A', D: 'D', R: 'R', U: 'U', '?': 'U' }
const CODE_CLASS: Record<string, string> = {
  M: 'git-m',
  A: 'git-a',
  D: 'git-d',
  R: 'git-r',
  U: 'git-u',
  '?': 'git-u'
}

function badge(code: string): { letter: string; cls: string } {
  const c = code && code !== ' ' ? code : '?'
  return { letter: CODE_LETTER[c] ?? '·', cls: CODE_CLASS[c] ?? 'git-u' }
}

const DOC_EXTS = ['.md', '.markdown', '.mdown', '.mkd', '.html', '.htm', '.txt']

function ChangeRow({
  change,
  code,
  onOpen,
  onStage,
  onUnstage,
  onDiscard,
  onDiff,
  staged = false,
  disabled = false
}: {
  change: GitChange
  code: string
  onOpen(): void
  onStage(): void
  onUnstage(): void
  onDiscard(): void
  onDiff(): void
  staged?: boolean
  disabled?: boolean
}) {
  const b = badge(code)
  const name = gitChangeName(change.path)
  const isDoc = DOC_EXTS.some((e) => name.toLowerCase().endsWith(e))
  return (
    <div className={`git-row ${isDoc && !disabled ? 'clickable' : ''}`} onClick={isDoc && !disabled ? onOpen : undefined} title={change.path}>
      <span className={`git-badge ${b.cls}`}>{b.letter}</span>
      <span className="git-name">{name}</span>
      <span className="git-ops" onClick={(e) => e.stopPropagation()}>
        <button title="查看更改" disabled={disabled} onClick={onDiff}>≡</button>
        {staged
          ? <button title="取消暂存" disabled={disabled} onClick={onUnstage}>－</button>
          : <>
            <button title="暂存" disabled={disabled} onClick={onStage}>＋</button>
            <button className="danger" title="丢弃改动" disabled={disabled} onClick={onDiscard}>↶</button>
          </>}
      </span>
    </div>
  )
}

function ChangeGroup({ title, count, open, onToggle, children }: {
  title: string
  count: number
  open: boolean
  onToggle(): void
  children: ReactNode
}) {
  return (
    <section className="git-change-section">
      <div className="git-section-head">
        <button type="button" className="git-section-toggle" data-git-section={title} aria-expanded={open}
          title={`${open ? '折叠' : '展开'}${title}`} onClick={onToggle}>
          <Chevron open={open} /><strong>{title}</strong>
        </button>
        <span aria-live="polite">{count} 项</span>
      </div>
      {open && children}
    </section>
  )
}

/** 侧栏 Git 页签：状态 / 暂存 / 丢弃 / 提交 / 拉推（模仿 VSCode 源代码管理） */
export default function GitPanel({ projectId }: { projectId: string }) {
  const { openDoc, toast } = useStore.getState()
  const snapshot = !!useStore(activeWorkspaceRevision)
  // 架构/历史视图下打开文件需先跳到资源视图
  const openDocFromGit = (path: string): void => {
    void openDoc(path)
    const s = useStore.getState()
    if (s.view !== 'resources') s.setView('resources')
  }
  const [status, setStatus] = useState<GitStatus | null>(null)
  const [loading, setLoading] = useState(false)
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [diff, setDiff] = useState<{ path: string; text: string } | null>(null)
  const [stagedOpen, setStagedOpen] = useState(true)
  const [unstagedOpen, setUnstagedOpen] = useState(true)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [diffLoading, setDiffLoading] = useState(false)

  const showDiff = useCallback(
    (path: string) => {
      setDiff({ path, text: '' })
      setDiffLoading(true)
      apiFor<{ diff: string }>(projectId)('GET', `/api/projects/${projectId}/git/diff?path=${encodeURIComponent(path)}`)
        .then((r) => setDiff({ path, text: r.diff ?? '' }))
        .catch((err) => {
          setDiff(null)
          toast('err', `获取更改失败：${err}`)
        })
        .finally(() => setDiffLoading(false))
    },
    [projectId, toast]
  )

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      setStatus(await apiFor<GitStatus>(projectId)('GET', `/api/projects/${projectId}/git/status`))
    } catch (err) {
      toast('err', `git 状态获取失败：${err}`)
    } finally {
      setLoading(false)
    }
  }, [projectId, toast])

  useEffect(() => {
    void refresh()
    const t = setInterval(() => void refresh(), 30_000)
    return () => clearInterval(t)
  }, [refresh])

  const staged = (status?.changes ?? []).filter((c) => c.index !== ' ' && c.index !== '?')
  const unstaged = (status?.changes ?? []).filter(
    (c) => c.index === '?' || c.work !== ' '
  )
  const changesOpen = (staged.length > 0 && stagedOpen) || unstagedOpen

  useEffect(() => {
    if (!changesOpen && !historyOpen) setHistoryOpen(true)
  }, [changesOpen, historyOpen])

  const run = async (label: string, fn: () => Promise<unknown>): Promise<boolean> => {
    if (busy || snapshot) return false
    setBusy(true)
    try {
      await fn()
      await refresh()
      return true
    } catch (err) {
      toast('err', `${label}失败：${err}`)
      return false
    } finally {
      setBusy(false)
    }
  }

  const stage = (c: GitChange) =>
    run('暂存', () => apiFor(projectId)('POST', `/api/projects/${projectId}/git/add`, { paths: [c.path] }))
  const unstage = (c: GitChange) =>
    run('取消暂存', () => apiFor(projectId)('POST', `/api/projects/${projectId}/git/reset`, { paths: [c.path] }))
  const discard = async (c: GitChange) => {
    if (!await askConfirm(`丢弃「${c.path}」的改动？（未提交内容将无法恢复）`)) return
    void run('丢弃', () => apiFor(projectId)('POST', `/api/projects/${projectId}/git/discard`, { paths: [c.path] }))
  }
  const commit = async () => {
    const ok = await run('提交', () =>
      apiFor(projectId)('POST', `/api/projects/${projectId}/git/commit`, { message })
    )
    if (ok) {
      setMessage('')
      if (useStore.getState().commitsProjectId === projectId) useStore.setState({ commitsProjectId: null })
    }
  }
  const sync = (op: 'pull' | 'push') =>
    run(op === 'pull' ? '拉取' : '推送', () =>
      apiFor(projectId)('POST', `/api/projects/${projectId}/git/sync`, { op })
    )
  const toggleHistory = (open: boolean): void => {
    setHistoryOpen(open)
    setStagedOpen(!open)
    setUnstagedOpen(!open)
  }
  const toggleStaged = (): void => {
    const open = !stagedOpen
    setStagedOpen(open)
    if (open) setHistoryOpen(false)
  }
  const toggleUnstaged = (): void => {
    const open = !unstagedOpen
    setUnstagedOpen(open)
    if (open) setHistoryOpen(false)
  }

  if (status && !status.repo) {
    return (
      <div className="git-panel">
        <div className="sb-empty">
          {status.err ?? '当前项目不在 git 仓库中（未找到 .git）。'}
        </div>
      </div>
    )
  }

  return (
    <div className={`git-panel${historyOpen ? ' history-open' : ''}`}>
      <div className="git-head">
        <span className="git-branch" title="当前工作区分支">
          ⑂ {status?.branch || '…'}
          {status && status.ahead > 0 && <span className="git-ab"> ↑{status.ahead}</span>}
          {status && status.behind > 0 && <span className="git-ab"> ↓{status.behind}</span>}
        </span>
        <span className="git-head-ops">
          <button onClick={() => void refresh()} title="刷新 Git 状态" disabled={loading}>
            {loading ? '…' : '⟳'}
          </button>
          <button onClick={() => void sync('pull')} title="拉取 (pull --ff-only)" disabled={busy || snapshot}>
            ↓
          </button>
          <button onClick={() => void sync('push')} title="推送 (push)" disabled={busy || snapshot}>
            ↑
          </button>
        </span>
      </div>

      <div className="git-commit">
        <textarea
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && message.trim()) {
              e.preventDefault()
              void commit()
            }
          }}
          placeholder={snapshot ? '返回工作区后可提交更改' : `提交信息（${staged.length} 个已暂存，Ctrl+Enter 提交）`}
          rows={2}
          spellCheck={false}
          disabled={snapshot}
        />
        <button
          className="btn-primary sm git-commit-btn"
          disabled={busy || snapshot || !message.trim() || staged.length === 0}
          onClick={() => void commit()}
        >
          ✓ 提交
        </button>
      </div>

      <div className="git-list">
        {staged.length > 0 && <ChangeGroup title="已暂存的更改" count={staged.length} open={stagedOpen} onToggle={toggleStaged}>
          {staged.map((c) => (
            <ChangeRow
              key={'s-' + c.path}
              change={c}
              code={c.index}
              staged
              disabled={snapshot}
              onOpen={() => openDocFromGit(c.path)}
              onStage={() => void stage(c)}
              onUnstage={() => void unstage(c)}
              onDiscard={() => discard(c)}
              onDiff={() => showDiff(c.path)}
            />
          ))}
        </ChangeGroup>}
        <ChangeGroup title="更改" count={unstaged.length} open={unstagedOpen} onToggle={toggleUnstaged}>
          {unstaged.map((c) => (
            <ChangeRow
              key={'u-' + c.path}
              change={c}
              code={c.index === '?' ? '?' : c.work}
              disabled={snapshot}
              onOpen={() => openDocFromGit(c.path)}
              onStage={() => void stage(c)}
              onUnstage={() => void unstage(c)}
              onDiscard={() => discard(c)}
              onDiff={() => showDiff(c.path)}
            />
          ))}
          {status && staged.length === 0 && unstaged.length === 0 && (
            <div className="sb-empty git-clean">工作区干净，没有待提交的更改。</div>
          )}
        </ChangeGroup>
        {!status && loading && <div className="sb-empty git-clean">正在读取 Git 状态…</div>}
      </div>

      <HistoryList compact open={historyOpen} onToggle={toggleHistory} />

      {!snapshot && <div className="git-entire-entry">
        <span>AI 会话记录</span>
        <EntireSetupButton projectId={projectId} />
      </div>}

      {diff && (
        <div className="st-notes-mask" onClick={() => setDiff(null)}>
          <div className="git-diff-modal" onClick={(e) => e.stopPropagation()}>
            <div className="gd-title">更改 · {gitChangeName(diff.path)}</div>
            <div className="gd-path">{diff.path}</div>
            <div className="gd-body">
              {diffLoading ? (
                <div className="st-hint">读取中…</div>
              ) : (
                (diff.text || '（无差异）').split('\n').map((line, i) => (
                  <div
                    key={i}
                    className={
                      'gd-line ' +
                      (line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : line.startsWith('@@') ? 'hunk' : '')
                    }
                  >
                    {line || ' '}
                  </div>
                ))
              )}
            </div>
            <div className="gd-ops">
              <button className="btn-ghost sm" disabled={snapshot} onClick={() => openDocFromGit(diff.path)}>打开文档</button>
              <button className="btn-primary sm" onClick={() => setDiff(null)}>关闭</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
