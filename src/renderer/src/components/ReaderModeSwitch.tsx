import type { ViewMode } from '../store'
import { IconRead, IconSource } from './icons'

export default function ReaderModeSwitch({ mode, onToggle, readLabel = '阅读模式' }: {
  mode: ViewMode
  onToggle: () => void
  readLabel?: string
}) {
  const source = mode === 'source'
  return (
    <button type="button" className={`reader-mode-switch${source ? ' source' : ''}`}
      role="switch" aria-label="源码模式" aria-checked={source}
      title={source ? `切换到${readLabel}` : '切换到源码模式'} onClick={onToggle}>
      <span className="mode-switch-thumb" aria-hidden="true" />
      <span><IconRead /></span><span><IconSource /></span>
    </button>
  )
}
