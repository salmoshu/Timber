import { useState, type MouseEvent } from 'react'
import type { SavedArchitecture } from '@shared/types'
import { useStore } from '../store'
import { availableDiagramName, selectArchitecture, updateArchitectureLibrary, useArchitectureLibrary } from '../utils/architecture'
import { askConfirm, askInput } from '../utils/dialogs'
import ContextMenu, { type MenuItem } from './ContextMenu'
import { WorkspaceIcon } from './icons'

export default function ArchitectureLibraryPane({ projectKey, creating, onNew }: {
  projectKey: string
  creating: boolean
  onNew(): void
}) {
  const { library, error } = useArchitectureLibrary(projectKey)
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null)
  const report = (error: unknown): void => useStore.getState().toast('err', `无法保存架构图：${error instanceof Error ? error.message : String(error)}`)
  const select = (id: string | null): void => { void selectArchitecture(projectKey, id).catch(report) }

  const rename = async (diagram: SavedArchitecture) => {
    const name = (await askInput('输入架构图的新名称', diagram.name, '重命名架构图'))?.trim()
    if (!name || name === diagram.name) return
    await updateArchitectureLibrary(projectKey, (state) => ({ ...state, diagrams: state.diagrams.map((item) =>
      item.id === diagram.id ? { ...item, name: availableDiagramName(state, name, item.id) } : item
    ) }))
  }

  const duplicate = async (diagram: SavedArchitecture) => {
    await updateArchitectureLibrary(projectKey, (state) => {
      const original = state.diagrams.find((item) => item.id === diagram.id)
      if (!original) return state
      const copy = { ...original, id: crypto.randomUUID(), name: availableDiagramName(state, `${original.name} 副本`), updatedAt: new Date().toISOString() }
      return { activeId: copy.id, diagrams: [...state.diagrams, copy] }
    })
  }

  const remove = async (diagram: SavedArchitecture) => {
    if (!await askConfirm(`删除「${diagram.name}」？此操作不会改动项目文件或其他架构图。`, {
      title: '删除架构图', confirmLabel: '删除', danger: true
    })) return
    await updateArchitectureLibrary(projectKey, (state) => ({
      activeId: state.activeId === diagram.id ? null : state.activeId,
      diagrams: state.diagrams.filter((item) => item.id !== diagram.id)
    }))
  }

  const openMenu = (event: MouseEvent, diagram: SavedArchitecture): void => {
    event.preventDefault()
    const rect = event.currentTarget.getBoundingClientRect()
    setMenu({ x: event.clientX || rect.left, y: event.clientY || rect.bottom, items: [
      { key: 'open', label: '打开架构图', onClick: () => select(diagram.id) },
      { key: 'rename', label: '重命名…', onClick: () => void rename(diagram).catch(report) },
      { key: 'duplicate', label: '复制一份', onClick: () => void duplicate(diagram).catch(report) },
      { key: 'delete', label: '删除…', danger: true, separatorBefore: true, onClick: () => void remove(diagram).catch(report) }
    ] })
  }

  return <section className="sb-arch-library" aria-label="本项目架构图">
    <div className="sb-arch-head">
      <div>架构图 {library && <span className="sb-arch-count">{library.diagrams.length}</span>}</div>
      <button className="sb-arch-new" onClick={onNew} disabled={creating || !library} title="新建架构图" aria-label="新建架构图">＋</button>
    </div>
    {error && <p className="sb-arch-hint" title={error}>架构图列表读取失败</p>}
    {library && <div className="sb-arch-list">
      <button className="sb-arch-row" aria-pressed={library.activeId === null} title="根据当前源码即时分析，不修改已保存的图" onClick={() => select(null)}>
        <WorkspaceIcon view="architecture" size={15} /><span>源码图</span><small>自动</small>
      </button>
      {library.diagrams.map((diagram) => <button key={diagram.id} className="sb-arch-row" aria-pressed={library.activeId === diagram.id}
        title={`${diagram.name}\n右键可重命名、复制或删除`} onClick={() => select(diagram.id)} onContextMenu={(event) => openMenu(event, diagram)}>
        <WorkspaceIcon view="architecture" size={15} /><span>{diagram.name}</span>{!diagram.spec && <small>空白</small>}
      </button>)}
      {!library.diagrams.length && <p className="sb-arch-hint">新建一张图，从源码图开始整理，或用 AI 继续完善。</p>}
    </div>}
    {menu && <ContextMenu {...menu} onClose={() => setMenu(null)} />}
  </section>
}
