import { useEffect, useState } from 'react'

type Status = 'loading' | 'ready' | 'error'

export default function SvgPreview({ source, name }: { source: string; name: string }) {
  const [preview, setPreview] = useState<{ source: string; url: string; status: Status } | null>(null)

  useEffect(() => {
    // Use an image context, never inline SVG or a navigable document. The
    // browser does not run SVG scripts or load its external resources here.
    const url = URL.createObjectURL(new Blob([source], { type: 'image/svg+xml;charset=utf-8' }))
    setPreview({ source, url, status: 'loading' })
    return () => URL.revokeObjectURL(url)
  }, [source])

  const current = preview?.source === source ? preview : null
  const status = current?.status ?? 'loading'
  const setStatus = (next: Status): void => {
    setPreview((value) => value && value.url === current?.url ? { ...value, status: next } : value)
  }

  return (
    <div className="svg-preview">
      {status === 'loading' && <div className="re-hint" role="status">正在渲染 SVG…</div>}
      {status === 'error' && (
        <div className="re-error" role="status">
          <div className="re-error-title">无法渲染 SVG</div>
          <div className="re-error-desc">可以切换到「源码」检查文件内容。</div>
        </div>
      )}
      {current && status !== 'error' && (
        <img className="svg-preview-image" key={current.url} src={current.url} alt={name}
          hidden={status !== 'ready'} draggable={false} onLoad={() => setStatus('ready')} onError={() => setStatus('error')} />
      )}
    </div>
  )
}
