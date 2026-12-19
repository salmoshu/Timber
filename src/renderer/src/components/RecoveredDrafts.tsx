import { useState, useSyncExternalStore } from 'react'
import { recoverySnapshot, subscribeRecovery } from '../stores/workspacePersistence'
import { useStore } from '../store'

/** Recovered tabs are restored in place. Disconnected projects still offer a copy of the draft. */
export default function RecoveredDrafts() {
  const drafts = useSyncExternalStore(subscribeRecovery, recoverySnapshot)
  const projects = useStore((s) => s.projects)
  const [expanded, setExpanded] = useState(false)
  const [hidden, setHidden] = useState(false)
  if (hidden || !drafts.length) return null

  async function resume(projectId: string, tabId: string) {
    await useStore.getState().selectProject(projectId)
    const state = useStore.getState()
    if (state.activeProjectId !== projectId || !state.tabs.some((t) => t.id === tabId)) return
    state.closeSettings()
    state.setView('resources')
    await state.activateTab(tabId)
    setExpanded(false)
  }

  return <aside className="recovery-notice" aria-label="已恢复的草稿">
    <header>
      <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        已恢复 {drafts.length} 份草稿 · {expanded ? '收起' : '查看'}
      </button>
      <button type="button" aria-label="隐藏草稿提示" onClick={() => setHidden(true)}>×</button>
    </header>
    {expanded && <ul>
      {drafts.map(({ projectId, tab }) => {
        const project = projects.find((p) => p.id === projectId)
        return <li key={projectId + '/' + tab.id}>
          <span title={tab.path}>{project?.name ?? '项目未连接'} / {tab.path}</span>
          {project && <button type="button" onClick={() => void resume(projectId, tab.id)}>打开</button>}
          <button type="button" onClick={async () => {
            try {
              await navigator.clipboard.writeText(tab.draft)
              useStore.getState().toast('ok', '已复制草稿')
            } catch { useStore.getState().toast('err', '无法复制，请检查剪贴板权限') }
          }}>复制草稿</button>
        </li>
      })}
    </ul>}
  </aside>
}
