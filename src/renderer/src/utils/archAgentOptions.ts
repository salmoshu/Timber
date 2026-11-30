import type { ProviderModel } from '@shared/types'

export const CLI_AGENTS = ['kimi', 'codex'] as const
export type CliAgent = typeof CLI_AGENTS[number]
export type ArchAgentBackend = CliAgent | 'api'
export type ArchAgentKind = ArchAgentBackend | 'auto'
export type ArchChatMode = 'auto' | 'ask' | 'edit'

export const AGENT_LABELS: Record<ArchAgentKind, string> = {
  auto: '自动',
  kimi: 'Kimi Code',
  codex: 'Codex',
  api: '兼容 API'
}

export interface ArchAgentOptions {
  model: string
  effort: string
  speed: 'default' | 'priority'
  permission: 'read-only' | 'workspace-write' | 'danger-full-access'
}

export interface ArchAgentPreferences {
  agent: ArchAgentKind
  mode: ArchChatMode
  sendShortcut: 'enter' | 'mod-enter'
  providers: Record<ArchAgentBackend, ArchAgentOptions>
  models: Record<ArchAgentBackend, AgentModelPreferences>
}

export interface AgentModelPreferences { hidden: string[]; custom: string[] }

export const EMPTY_MODEL_PREFERENCES: AgentModelPreferences = { hidden: [], custom: [] }

export function validModelId(value: string): boolean {
  return value.length > 0 && value.length <= 400 && !/[\p{Cc}]/u.test(value)
}

function normalizeModelPreferences(value?: AgentModelPreferences): AgentModelPreferences {
  const ids = (list: unknown, limit: number): string[] => Array.isArray(list)
    ? [...new Set(list.filter((entry): entry is string => typeof entry === 'string').map((entry) => entry.trim()).filter(validModelId))].slice(0, limit)
    : []
  return { hidden: ids(value?.hidden, 2500), custom: ids(value?.custom, 150) }
}

export function modelChoices(discovered: ProviderModel[], preferences: AgentModelPreferences, configured = ''): ProviderModel[] {
  const result = new Map(discovered.map((model) => [model.id, model]))
  for (const id of [...preferences.custom, configured.trim()]) {
    if (validModelId(id) && !result.has(id)) result.set(id, { id, label: id })
  }
  return [...result.values()]
}

export const DEFAULT_AGENT_OPTIONS: ArchAgentOptions = { model: '', effort: '', speed: 'default', permission: 'read-only' }

export const DEFAULT_AGENT_PREFERENCES: ArchAgentPreferences = {
  agent: 'auto',
  mode: 'auto',
  sendShortcut: 'enter',
  providers: { kimi: DEFAULT_AGENT_OPTIONS, codex: DEFAULT_AGENT_OPTIONS, api: DEFAULT_AGENT_OPTIONS },
  models: { kimi: EMPTY_MODEL_PREFERENCES, codex: EMPTY_MODEL_PREFERENCES, api: EMPTY_MODEL_PREFERENCES }
}

const EFFORT_OPTIONS = {
  minimal: '最小',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最大'
}

export function agentEffortChoices(agent: ArchAgentBackend): { value: string; label: string }[] {
  const levels = agent === 'kimi' ? ['low', 'medium', 'high', 'xhigh', 'max'] as const
    : agent === 'codex' ? ['minimal', 'low', 'medium', 'high', 'xhigh'] as const : []
  return [{ value: '', label: '跟随 CLI' }, ...levels.map((value) => ({ value, label: EFFORT_OPTIONS[value] }))]
}

export function normalizeAgentOptions(value: Partial<ArchAgentOptions> | undefined, agent: ArchAgentBackend): ArchAgentOptions {
  const scope = value?.permission
  const effort = value?.effort ?? ''
  return {
    model: typeof value?.model === 'string' ? value.model : '',
    effort: agentEffortChoices(agent).some((item) => item.value === effort) ? effort : '',
    speed: agent === 'codex' && value?.speed === 'priority' ? 'priority' : 'default',
    permission: agent === 'codex' && (scope === 'workspace-write' || scope === 'danger-full-access') ? scope : 'read-only'
  }
}

export function loadArchAgentPreferences(value?: ArchAgentPreferences): ArchAgentPreferences {
  let legacy: (Partial<ArchAgentOptions> & { agent?: ArchAgentKind }) | undefined
  if (!value) {
    try { legacy = JSON.parse(localStorage.getItem('timber-arch-agent-options-v1') ?? 'null') ?? undefined } catch { /* Ignore unreadable preferences. */ }
  }
  const agent = value?.agent ?? legacy?.agent ?? 'auto'
  return {
    agent: Object.hasOwn(AGENT_LABELS, agent) ? agent : 'auto',
    mode: value?.mode === 'ask' || value?.mode === 'edit' ? value.mode : 'auto',
    sendShortcut: value?.sendShortcut === 'mod-enter' ? 'mod-enter' : 'enter',
    models: {
      kimi: normalizeModelPreferences(value?.models?.kimi),
      codex: normalizeModelPreferences(value?.models?.codex),
      api: normalizeModelPreferences(value?.models?.api)
    },
    providers: {
      kimi: normalizeAgentOptions(value?.providers?.kimi ?? (agent === 'auto' || agent === 'kimi' ? legacy : undefined), 'kimi'),
      codex: normalizeAgentOptions(value?.providers?.codex ?? (agent === 'auto' || agent === 'codex'
        ? legacy : { speed: legacy?.speed, permission: legacy?.permission }), 'codex'),
      api: normalizeAgentOptions(value?.providers?.api ?? (agent === 'api' ? legacy : undefined), 'api')
    }
  }
}

export function effectiveArchAgent(agent: ArchAgentKind, hasApi: boolean, fallbackCli?: CliAgent): ArchAgentBackend {
  if (agent !== 'auto') return agent
  return hasApi ? 'api' : fallbackCli ?? 'kimi'
}

export function archRuntimeOptionsForAgent(options: ArchAgentOptions, agent: ArchAgentBackend) {
  const normalized = normalizeAgentOptions(options, agent)
  return {
    model: normalized.model.trim(),
    effort: normalized.effort,
    speed: normalized.speed,
    permission: agent === 'codex' ? normalized.permission : agent === 'kimi' ? 'auto' : 'default'
  }
}
