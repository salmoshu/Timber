import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { EntireHookReview, EntireSetupStatus } from '@shared/types'
import { entireApproveCodex, entireEnable, entireInstall, entireStatus } from '../api'
import { apiCallFor } from '../store'
import { IconClose, IconSettings } from './icons'
import './HistoryWorkspace.css'

const installGuide = 'https://docs.entire.com/installation'

function statusLabel(status: EntireSetupStatus): string {
  if (!status.repo) return '需要 Git 仓库'
  if (!status.cli) return '未找到 Entire CLI'
  if (status.probeError) return '配置状态不可用'
  if (status.enabled) return '已启用'
  return status.configured ? '已停用' : '未启用'
}

function HookReview({ review, children }: { review: EntireHookReview; children: ReactNode }) {
  return (
    <div className="entire-hook-review">
      <code className="entire-setup-path">{review.source}</code>
      <ul aria-label="钩子命令">
        {review.hooks.map(({ event, command }, index) => (
          <li key={`${event}-${index}`}>
            <strong>{event[0]?.toUpperCase()}{event.slice(1)}</strong>
            <code>{command}</code>
          </li>
        ))}
      </ul>
      <div className="entire-hook-actions">{children}</div>
    </div>
  )
}

function CaptureStatus({ count, ready }: { count?: number; ready: boolean }) {
  if (count === undefined || (!ready && count === 0)) return null
  return (
    <p className={count > 0 ? 'entire-agent-captured' : undefined} role="status">
      {count > 0 ? `已采集 ${count} 个活动会话` : '尚未检测到活动会话。'}
    </p>
  )
}

function EntireSetupDialog({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [status, setStatus] = useState<EntireSetupStatus | null>(null)
  const [probe, setProbe] = useState(0)
  const [checking, setChecking] = useState(true)
  const [operation, setOperation] = useState<'install' | 'codex' | 'trust' | 'kimi' | null>(null)
  const [kimiReviewOpen, setKimiReviewOpen] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    const element = dialog.current
    element?.showModal()
    return () => { element?.close() }
  }, [])

  useEffect(() => {
    const request = new AbortController()
    setChecking(true)
    void entireStatus(projectId, apiCallFor(projectId), request.signal).then((result) => {
      if (!request.signal.aborted) setStatus(result)
    }).catch((err: Error) => {
      if (!request.signal.aborted) setError(err.message)
    }).finally(() => {
      if (!request.signal.aborted) setChecking(false)
    })
    return () => request.abort()
  }, [projectId, probe])

  const hasCodex = status?.agents.some((agent) => agent.toLowerCase() === 'codex') ?? false
  const canEnableCodex = status?.codexAvailable && (!status.enabled || !hasCodex)
  const busy = checking || operation !== null
  const otherAgents = status?.agents.filter((agent) => !['codex', 'timber-kimi', 'kimi code'].includes(agent.toLowerCase())) ?? []

  async function change(action: 'install' | 'codex' | 'trust' | 'kimi'): Promise<void> {
    setOperation(action)
    setError('')
    try {
      const call = apiCallFor(projectId)
      let next: EntireSetupStatus
      if (action === 'trust' || action === 'kimi') {
        const review = action === 'trust' ? status?.codexReview : status?.kimiReview
        if (!review) return
        next = action === 'trust' ? await entireApproveCodex(projectId, review.receipt, call)
          : await entireEnable(projectId, call, 'kimi', review.receipt)
      } else {
        next = action === 'install' ? await entireInstall(projectId, call) : await entireEnable(projectId, call)
      }
      setStatus(next)
      if (action === 'kimi') setKimiReviewOpen(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setProbe((count) => count + 1)
    } finally {
      setOperation(null)
    }
  }

  return (
    <dialog
      ref={dialog}
      className="entire-setup-dialog"
      aria-labelledby="entire-setup-heading"
      onCancel={(event) => { event.preventDefault(); onClose() }}
    >
      <div className="entire-setup-head">
        <h2 id="entire-setup-heading">配置 Entire</h2>
        <button type="button" className="history-icon" aria-label="关闭 Entire 配置" onClick={onClose}><IconClose /></button>
      </div>
      <div className="entire-setup-body" aria-busy={busy}>
        {busy && (
          <div className="history-progress" role="progressbar" aria-label={operation === 'install' ? '正在下载安装 Entire' : operation === 'trust' ? '正在保存并核验钩子信任' : operation ? '正在配置会话采集' : '正在检查 Entire'}><span /></div>
        )}
        {!status && checking && <p role="status">正在检查项目环境…</p>}
        {status && (
          <>
            <div className="entire-setup-state" role="status">
              <strong>{statusLabel(status)}</strong>
              {status.version && <span>Entire CLI {status.version}</span>}
            </div>
            <code className="entire-setup-path">{status.root}</code>
            {!!status.checkpoints && <p>本地有 {status.checkpoints} 个 checkpoint，可在「历史 → AI 会话」查看。</p>}
            {status.probeError && <p className="entire-error" role="alert">{status.probeError}</p>}
            {status.repo && !status.cli && (
              <p>可从这里下载并校验官方 CLI，安装到项目所在机器的 Timber 工具目录，无需改 PATH。已有会话照常可读。 <a href={installGuide} target="_blank" rel="noreferrer">官方说明</a></p>
            )}
            {status.enabled && (
              <p>{otherAgents.length > 0 && `也已接入 ${otherAgents.join('、')}。`}
                {status.pushDisabled ? '会话自动上传已关闭。' : '会话上传由项目的 Entire 配置决定。'}
              </p>
            )}
            {status.repo && status.cli && !status.probeError && (
              <div className="entire-agent-list">
                <section className="entire-agent">
                  <header className="entire-agent-head">
                    <strong>Codex</strong>
                    {status.codexState === 'ready' ? <span className="entire-agent-state">钩子已审核</span>
                      : status.codexState === 'review' || status.codexNeedsApproval ? <span className="entire-agent-state pending">待信任</span>
                        : status.enabled && hasCodex ? <span className="entire-agent-state">已安装钩子</span> : null}
                    {canEnableCodex && (
                      <button type="button" className="btn-primary sm" disabled={busy} onClick={() => void change('codex')}>
                        {status.enabled ? '接入 Codex' : '启用 Entire'}
                      </button>
                    )}
                  </header>
                  {!status.codexAvailable && <p>项目所在环境未找到 Codex CLI。</p>}
                  {canEnableCodex && <p>为当前仓库安装钩子，然后确认要信任的命令。</p>}
                  <CaptureStatus count={status.codexActiveSessions} ready={status.codexState === 'ready'} />
                  {status.codexReview && (
                    <>
                      <p>确认后仅信任下列 Entire 钩子。{status.codexReview.windowsDriveAliases
                        ? '同一份钩子在 Windows 大小写盘符下的审核会一起完成。'
                        : '命令发生变化时需要再次确认。'}</p>
                      <HookReview review={status.codexReview}>
                        <button type="button" className="btn-primary sm" disabled={busy} onClick={() => void change('trust')}>
                          信任这 {status.codexReview.hooks.length} 项
                        </button>
                      </HookReview>
                    </>
                  )}
                  {status.codexHookWarning && <p className="entire-agent-warning" role="status">{status.codexHookWarning}</p>}
                  {status.enabled && hasCodex && status.codexState !== 'path-needed' && status.codexState !== 'ready' && !status.codexReview && (
                    <p>也可以在 Codex 中运行 <code>/hooks</code> 审核，再回这里检查状态。</p>
                  )}
                </section>
                <section className="entire-agent">
                  <header className="entire-agent-head">
                    <strong>Kimi Code</strong>
                    {status.kimiState === 'ready' && <span className="entire-agent-state">钩子已配置</span>}
                    {status.kimiReview && !kimiReviewOpen && (
                      <button type="button" className="btn-ghost sm" disabled={busy} onClick={() => setKimiReviewOpen(true)}>查看并启用</button>
                    )}
                  </header>
                  {status.kimiAvailable === false && <p>项目所在环境未找到 Kimi Code CLI。</p>}
                  <CaptureStatus count={status.kimiActiveSessions} ready={status.kimiState === 'ready'} />
                  {status.kimiHookWarning && <p className="entire-agent-warning" role="status">{status.kimiHookWarning}</p>}
                  {status.kimiReview && <p>钩子写入 Kimi Code 的用户配置，只有在 Timber 中启用的仓库才会采集会话。</p>}
                  {status.kimiReview && kimiReviewOpen && (
                    <HookReview review={status.kimiReview}>
                      <button type="button" className="btn-ghost sm" disabled={busy} onClick={() => setKimiReviewOpen(false)}>收起</button>
                      <button type="button" className="btn-primary sm" disabled={busy} onClick={() => void change('kimi')}>启用 Kimi Code 采集</button>
                    </HookReview>
                  )}
                </section>
              </div>
            )}
            {(status.codexState === 'ready' || status.kimiState === 'ready') && (
              <p>在常用客户端开启新会话，再点「检查状态」验证采集。提交已采集的文件改动后，生成的 checkpoint 可在「历史 → AI 会话」查看。</p>
            )}
          </>
        )}
        {error && <p className="entire-error" role="alert">{error}</p>}
      </div>
      <div className="entire-setup-actions">
        <button type="button" className="btn-ghost sm" disabled={busy} onClick={() => { setError(''); setProbe((count) => count + 1) }}>检查状态</button>
        {status?.repo && !status.cli && <button type="button" className="btn-primary sm" disabled={busy} onClick={() => void change('install')}>
          {operation === 'install' ? '正在下载 Entire…' : '安装 Entire'}
        </button>}
      </div>
    </dialog>
  )
}

export default function EntireSetupButton({ projectId }: { projectId: string }) {
  const [openedProject, setOpenedProject] = useState<string | null>(null)
  return (
    <>
      <button type="button" className="btn-ghost sm entire-setup-trigger" onClick={() => setOpenedProject(projectId)}>
        <IconSettings size={13} /> 配置 Entire
      </button>
      {openedProject === projectId && <EntireSetupDialog projectId={projectId} onClose={() => setOpenedProject(null)} />}
    </>
  )
}
