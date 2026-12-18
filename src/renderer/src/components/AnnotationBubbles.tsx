import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Annotation } from '@shared/types'
import { findAnnotationRange, setTextHighlight } from '../utils/textRanges'
import { IconAnnotation } from './icons'

interface Props {
  root: HTMLElement
  annotations: Annotation[]
  onSelect: (id: string) => void
}

interface BubblePosition {
  annotation: Annotation
  left: number
  top: number
}

/**
 * CSS Highlights never modify Muya's editable DOM. The observer recreates their
 * ranges after Muya re-renders text (including pointer focus / selection changes).
 * The buttons live in a separate fixed overlay, so they cannot enter Markdown.
 */
export default function AnnotationBubbles({ root, annotations, onSelect }: Props) {
  const annotationsRef = useRef(annotations)
  const selectRef = useRef(onSelect)
  const [positions, setPositions] = useState<BubblePosition[]>([])
  const [preview, setPreview] = useState<string | null>(null)
  annotationsRef.current = annotations
  selectRef.current = onSelect

  const refresh = useCallback(() => {
    const open: Range[] = []
    const done: Range[] = []
    const next: BubblePosition[] = []
    const body = root.closest<HTMLElement>('.reader-body')
    const bodyRect = body?.getBoundingClientRect()
    for (const annotation of annotationsRef.current) {
      const range = findAnnotationRange(root, annotation)
      if (!range) continue
      ;(annotation.status === 'done' ? done : open).push(range)
      const rectangles = [...range.getClientRects()].filter((rect) => rect.width > 0 && rect.height > 0)
      const rect = rectangles.at(-1)
      if (!rect || !bodyRect || rect.bottom < bodyRect.top || rect.top > bodyRect.bottom) continue
      next.push({
        annotation,
        left: Math.min(window.innerWidth - 28, Math.max(6, rect.right + 6)),
        top: Math.min(window.innerHeight - 28, Math.max(bodyRect.top + 4, rect.top - 3))
      })
    }
    setTextHighlight('ann-open', open)
    setTextHighlight('ann-done', done)
    setPositions(next)
  }, [root])

  useEffect(() => {
    refresh()
  }, [annotations, refresh])

  useEffect(() => {
    let frame = 0
    const schedule = (): void => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(refresh)
    }
    const observer = new MutationObserver(schedule)
    observer.observe(root, { subtree: true, childList: true, characterData: true })
    const size = new ResizeObserver(schedule)
    size.observe(root)
    const body = root.closest('.reader-body')
    body?.addEventListener('scroll', schedule, { passive: true })
    root.addEventListener('pointerup', schedule)
    document.addEventListener('selectionchange', schedule)
    window.addEventListener('resize', schedule)
    window.addEventListener('timber:annotations-refresh', schedule)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      size.disconnect()
      body?.removeEventListener('scroll', schedule)
      root.removeEventListener('pointerup', schedule)
      document.removeEventListener('selectionchange', schedule)
      window.removeEventListener('resize', schedule)
      window.removeEventListener('timber:annotations-refresh', schedule)
      setTextHighlight('ann-open', [])
      setTextHighlight('ann-done', [])
    }
  }, [root, refresh])

  if (!positions.length) return null
  return createPortal(
    <div className="annotation-bubble-layer" aria-label="正文批注">
      {positions.map(({ annotation, left, top }) => (
        <div key={annotation.id} className="annotation-bubble" style={{ left, top }}>
          <button
            type="button"
            data-annotation-id={annotation.id}
            aria-label={`查看批注：${annotation.text}`}
            aria-describedby={preview === annotation.id ? `annotation-preview-${annotation.id}` : undefined}
            onPointerDown={(event) => event.preventDefault()}
            onPointerEnter={() => setPreview(annotation.id)}
            onPointerLeave={() => setPreview(null)}
            onFocus={() => setPreview(annotation.id)}
            onBlur={() => setPreview(null)}
            onClick={() => selectRef.current(annotation.id)}
          >
            <IconAnnotation size={13} />
          </button>
          {preview === annotation.id && (
            <div
              id={`annotation-preview-${annotation.id}`}
              className="annotation-bubble-preview"
              role="tooltip"
              style={{ left: Math.min(0, window.innerWidth - 272 - left) }}
            >
              <blockquote>{annotation.quote}</blockquote>
              <p>{annotation.text}</p>
            </div>
          )}
        </div>
      ))}
    </div>,
    document.body
  )
}
