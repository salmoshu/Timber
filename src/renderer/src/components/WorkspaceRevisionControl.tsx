import { useState } from 'react'
import { activeWorkspaceRevision, useStore } from '../store'

export default function WorkspaceRevisionControl() {
  const refs = useStore((s) => s.gitRefs)
  const revision = useStore(activeWorkspaceRevision)
  const [pending, setPending] = useState(false)
  if (!refs) return null

  const choose = async (ref: string, label?: string): Promise<void> => {
    if (pending) return
    setPending(true)
    try { await useStore.getState().setWorkspaceRevision(ref, label) }
    finally { setPending(false) }
  }
  const branches = refs.branches.filter((branch) => !branch.name.startsWith('entire/checkpoints/'))
  const options = [
    ...branches.map((branch) => ({ value: branch.ref ?? `refs/heads/${branch.name}`, label: `分支 ${branch.name}`, name: branch.name })),
    ...refs.tags.map((tag) => ({ value: tag.ref ?? `refs/tags/${tag.name}`, label: `标签 ${tag.name}`, name: tag.name }))
  ]
  const value = revision?.ref ?? ''
  if (revision && value !== '' && !options.some((option) => option.value === value)) options.push({ value, label: `提交 ${revision.label}`, name: revision.label })

  return (
    <div className={`workspace-revision-control${revision ? ' snapshot' : ''}`} data-workspace-revision={revision?.sha ?? ''}>
      <label className="workspace-revision-label" htmlFor="workspace-revision-select">{revision ? '只读快照' : '浏览版本'}</label>
      <select id="workspace-revision-select" aria-label="资源与架构版本" value={value} disabled={pending} onChange={(event) => {
        const option = options.find((item) => item.value === event.target.value)
        void choose(event.target.value, option?.name)
      }}>
        <option value="">工作区</option>
        {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
      {revision && <div className="workspace-revision-active">
        <code title={revision.sha}>{revision.sha.slice(0, 8)}</code>
        <button type="button" className="btn-ghost sm workspace-return-button" disabled={pending} onClick={() => void choose('')}>返回工作区</button>
      </div>}
    </div>
  )
}
