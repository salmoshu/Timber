import { IconFocusLayout } from './icons'

export default function GraphPresentationBar({ title, onExit }: { title: string; onExit(): void }) {
  return (
    <div className="graph-presentation-bar">
      <span>{title} · 全屏</span>
      <button type="button" className="graph-presentation-exit" title="退出全屏（Esc）" onClick={onExit} autoFocus>
        <IconFocusLayout size={15} exit />
        退出全屏
        <kbd aria-hidden="true">Esc</kbd>
      </button>
    </div>
  )
}
