import { useStore } from '../store'
import { modelChoices, type ArchAgentBackend } from '../utils/archAgentOptions'
import { useModelCatalog } from '../utils/useModelCatalog'

export default function ModelPicker({ agent, projectId, enabled = true, configured = '', inherited = '', defaultLabel,
  value, onChange, label, disabled, compact, className }: {
  agent: ArchAgentBackend
  projectId?: string | null
  enabled?: boolean
  configured?: string
  inherited?: string
  defaultLabel?: string
  value: string
  onChange: (value: string) => void
  label: string
  disabled?: boolean
  compact?: boolean
  className?: string
}) {
  const prefs = useStore((state) => state.settings.aiAgent.models[agent])
  const catalog = useModelCatalog(agent, projectId, enabled)
  const hidden = new Set(prefs.hidden)
  const choices = modelChoices(catalog.models, prefs, configured)
  const visible = choices.filter((model) => !hidden.has(model.id))
  const current = choices.find((option) => option.id === value)
  const fallback = (inherited && (visible.find((option) => option.id === inherited)?.label ?? inherited)) ||
    visible.find((option) => option.default)?.label || ''
  const hint = catalog.state === 'error' ? '暂时无法读取模型列表，可在 AI 设置中添加模型。'
    : catalog.state === 'ready' && !visible.length ? '没有可选模型，可在 AI 设置中恢复显示或添加。' : ''
  return <>
    <select className={className} aria-label={label} value={value} disabled={disabled}
      onFocus={catalog.discover} onChange={(event) => onChange(event.target.value)}>
      <option value="">{defaultLabel ?? (agent === 'api' ? (fallback ? '跟随设置' : '请选择模型') : '跟随 CLI')}{fallback ? ` · ${fallback}` : ''}</option>
      {value !== '' && !visible.some((option) => option.id === value) &&
        <option value={value} disabled>{current?.label ?? value}{hidden.has(value) ? '（已隐藏）' : ''}</option>}
      {visible.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
      {catalog.state === 'loading' && <option disabled>正在获取模型…</option>}
    </select>
    {!compact && enabled && hint && <small className="ai-model-hint" role="status">{hint}</small>}
  </>
}
