import { useEffect, useRef, useState } from 'react'
import { knowledgeError, readKnowledgeFile, type KnowledgeEvidence, type KnowledgeFile } from '../utils/knowledge'
import { IconClose } from './icons'

export default function KnowledgeSourceDialog({ evidence, onClose }: { evidence: KnowledgeEvidence; onClose(): void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const scroll = useRef<HTMLDivElement>(null)
  const [line, setLine] = useState(evidence.firstLine)
  const [page, setPage] = useState<KnowledgeFile>()
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    const node = dialog.current
    node?.showModal()
    return () => node?.close()
  }, [])

  useEffect(() => {
    const request = new AbortController()
    setLoading(true)
    setError('')
    void readKnowledgeFile(evidence, line, request.signal)
      .then((result) => {
        if (!request.signal.aborted) {
          setPage(result)
          if (scroll.current) scroll.current.scrollTop = 0
        }
      })
      .catch((reason: unknown) => { if (!request.signal.aborted) setError(knowledgeError(reason)) })
      .finally(() => { if (!request.signal.aborted) setLoading(false) })
    return () => request.abort()
  }, [evidence, line])

  const lines = page?.text.replace(/\n$/, '').split('\n') ?? []
  return (
    <dialog ref={dialog} className="kb-source-dialog" aria-labelledby="kb-source-title"
      onCancel={(event) => { event.preventDefault(); onClose() }}
      onClick={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <div className="kb-source-shell">
        <header>
          <div>
            <div className="kb-eyebrow">{evidence.projectName} · 提交原文</div>
            <h2 id="kb-source-title" title={evidence.path}>{evidence.path}</h2>
            <code title={evidence.commit}>{evidence.commit}</code>
          </div>
          <button type="button" className="kb-button kb-icon-button" aria-label="关闭原文" onClick={onClose}><IconClose /></button>
        </header>
        <div className="kb-source-toolbar">
          <span>引用第 {evidence.firstLine}–{evidence.lastLine} 行</span>
          {page && <div>
            <button type="button" className="kb-button" disabled={loading || page.firstLine <= 1}
              onClick={() => setLine(Math.max(1, page.firstLine - 100))}>上一段</button>
            <span>{page.firstLine}–{page.lastLine} / {page.totalLines}</span>
            <button type="button" className="kb-button" disabled={loading || page.lastLine >= page.totalLines}
              onClick={() => setLine(page.lastLine + 1)}>下一段</button>
          </div>}
        </div>
        <div ref={scroll} className="kb-source-code" aria-busy={loading}>
          {loading ? <p role="status">正在读取该提交的原文…</p> : error ? <p role="alert">{error}</p> : page && <>
            {lines.map((text, index) => {
              const number = page.firstLine + index
              return <div key={number} className="kb-code-line" data-line={number}
                data-cited={number >= evidence.firstLine && number <= evidence.lastLine || undefined}>
                <span aria-hidden="true">{number}</span><code>{text || ' '}</code>
              </div>
            })}
            {page.truncated && <p>该行过长，此处显示行首，完整命中片段可在检索结果中查看。</p>}
          </>}
        </div>
      </div>
    </dialog>
  )
}
