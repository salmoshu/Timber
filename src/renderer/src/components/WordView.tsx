import { useEffect, useState } from 'react'
import { renderAsync } from 'docx-preview'

const MAX_DOCX_BYTES = 32 * 1024 * 1024

async function readWord(url: string, signal: AbortSignal): Promise<Blob> {
  const response = await fetch(url, { signal })
  if (!response.ok) throw new Error(`无法读取文件（HTTP ${response.status}）`)
  const reader = response.body?.getReader()
  if (!reader) throw new Error('无法读取 Word 文件')
  const chunks: ArrayBuffer[] = []
  let length = 0
  try {
    if (Number(response.headers.get('content-length')) > MAX_DOCX_BYTES) throw new Error('预览支持 32 MB 以内的 .docx 文件')
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > MAX_DOCX_BYTES) throw new Error('预览支持 32 MB 以内的 .docx 文件')
      chunks.push(value.slice().buffer)
    }
  } finally {
    void reader.cancel().catch(() => undefined)
  }
  return new Blob(chunks)
}

async function renderWord(data: Blob): Promise<string> {
  // Render in a detached document first. The visible preview has an opaque
  // sandbox origin and can only display styles and embedded media.
  const inert = document.implementation.createHTMLDocument()
  const body = inert.createElement('div')
  const styles = inert.createElement('div')
  await renderAsync(data, body, styles, {
    useBase64URL: true, renderAltChunks: false, ignoreHeight: true, ignoreFonts: true,
  })
  if (!body.querySelector('section')) throw new Error('此文件没有可预览的 Word 正文')
  for (const link of body.querySelectorAll('a[href]')) {
    const href = link.getAttribute('href')
    if (!href?.startsWith('#')) link.removeAttribute('href')
  }
  return `<!doctype html><html><head><meta charset="UTF-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'">
    ${styles.innerHTML}
    <style>
      html,body { margin: 0; min-height: 100%; background: #f0f1f4; color: #17191c; }
      .docx-wrapper { background: none; width: max-content; min-width: 100%; box-sizing: border-box; padding: 24px; }
      .docx-wrapper > section.docx { box-sizing: border-box; }
    </style>
    </head><body>${body.innerHTML}</body></html>`
}

export default function WordView({ url, title }: { url: string; title: string }) {
  const [result, setResult] = useState<{ url: string; html?: string; error?: string }>()
  useEffect(() => {
    if (!url) return
    const controller = new AbortController()
    void (async () => {
      try {
        const data = await readWord(url, controller.signal)
        if (controller.signal.aborted) return
        const html = await renderWord(data)
        if (!controller.signal.aborted) setResult({ url, html })
      } catch (error) {
        if (!controller.signal.aborted) setResult({ url, error: error instanceof Error ? error.message : String(error) })
      }
    })()
    return () => controller.abort()
  }, [url])

  const shown = result?.url === url ? result : undefined
  if (shown?.error) return <div className="reader-empty"><div className="re-error" role="alert">
    <div className="re-error-title">Word 文档打开失败</div><div className="re-error-desc">{shown.error}</div>
  </div></div>
  if (!shown?.html) return <div className="reader-empty"><div className="re-hint" role="status">正在渲染 Word 文档…</div></div>
  return <iframe className="word-view" sandbox="" referrerPolicy="no-referrer" srcDoc={shown.html} aria-label={title || 'Word 文档预览'} />
}
