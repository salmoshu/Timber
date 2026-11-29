import { useCallback, useEffect, useState, type MouseEvent as ReactMouseEvent } from 'react'
import { useStore } from '../store'
import type { KnowledgeLookup } from '../utils/exploreKnowledge'
import KnowledgeView from './KnowledgeView'
import './ExploreSidebar.css'

export type ExplorePane = 'architecture' | 'knowledge'

type OnHost = (projectId: string, node: HTMLDivElement | null) => void

function ArchitectureChatHost({ id, hidden, onHost }: { id: string; hidden: boolean; onHost: OnHost }) {
  const ref = useCallback((node: HTMLDivElement | null) => onHost(id, node), [id, onHost])
  return <div className="architecture-ai-host" ref={ref} hidden={hidden} />
}

export default function ExploreSidebar({ visible, pane, activeProjectId, projectIds, onPaneChange, onArchitectureHost, lookup }: {
  visible: boolean
  pane: ExplorePane
  activeProjectId: string | null
  projectIds: string[]
  onPaneChange(pane: ExplorePane): void
  onArchitectureHost: OnHost
  lookup?: KnowledgeLookup
}) {
  const width = useStore((state) => state.annPanelWidth)
  const selected = activeProjectId ? pane : 'knowledge'
  const showKnowledge = visible && selected === 'knowledge'
  const [visited, setVisited] = useState(false)
  useEffect(() => { if (showKnowledge) setVisited(true) }, [showKnowledge])

  function resize(event: ReactMouseEvent) {
    event.preventDefault()
    const startX = event.clientX
    const startW = event.currentTarget.parentElement!.getBoundingClientRect().width
    const onMove = (move: MouseEvent) => useStore.getState().setAnnPanelWidth(startW - move.clientX + startX)
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      window.removeEventListener('blur', onUp)
      document.body.classList.remove('col-resizing')
    }
    document.body.classList.add('col-resizing')
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    window.addEventListener('blur', onUp)
  }

  return (
    <aside className="sidebar architecture-sidebar" id="explore-sidebar" hidden={!visible} style={{ width }} aria-label="探索侧栏">
      <div className="sb-resizer" onMouseDown={resize} title="拖拽调整宽度" />
      <div className="explore-scope" role="group" aria-label="探索侧栏范围">
        <button type="button" data-explore-pane="architecture" aria-pressed={selected === 'architecture'}
          disabled={!activeProjectId} title={activeProjectId ? '围绕当前架构对话或调整图' : '打开工程目录后可用'}
          onClick={() => onPaneChange('architecture')}>当前架构</button>
        <button type="button" data-explore-pane="knowledge" aria-pressed={selected === 'knowledge'}
          title="在已建立的 Git 快照中检索与问答" onClick={() => onPaneChange('knowledge')}>知识库</button>
      </div>
      {projectIds.map((id) => <ArchitectureChatHost key={id} id={id} onHost={onArchitectureHost}
        hidden={selected !== 'architecture' || id !== activeProjectId} />)}
      {/* Changing scope, project, or workspace must not interrupt a pending knowledge operation. */}
      {(visited || showKnowledge) && <KnowledgeView hidden={!showKnowledge} lookup={lookup} />}
    </aside>
  )
}
