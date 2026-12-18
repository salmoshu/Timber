import { create } from 'zustand'
import type { TerminalCreateRequest, TerminalSession } from '@shared/terminal'

export interface ResourceTerminalTab {
  id: string
  sessionId?: string
  title: string
  customTitle?: string
  status: TerminalSession['status']
  request: TerminalCreateRequest
  cwd?: string
  error?: string
}

export interface ProjectBottomState {
  tabs: ResourceTerminalTab[]
  activeId: string
  scriptCollapsed: boolean
  terminalCollapsed: boolean
  height: number
}

const DEFAULT_HEIGHT = 260
const defaults = (): ProjectBottomState => ({ tabs: [], activeId: 'launcher', scriptCollapsed: false, terminalCollapsed: true, height: DEFAULT_HEIGHT })

export const useResourceBottom = create<Record<string, ProjectBottomState>>(() => ({}))

export function bottomState(projectId: string): ProjectBottomState {
  return useResourceBottom.getState()[projectId] ?? defaults()
}

export function updateBottom(projectId: string, patch: Partial<ProjectBottomState> | ((state: ProjectBottomState) => Partial<ProjectBottomState>)): void {
  const current = bottomState(projectId)
  useResourceBottom.setState({ [projectId]: { ...current, ...(typeof patch === 'function' ? patch(current) : patch) } })
}

/** Only a genuinely new run resets the user's choice. Merely selecting a project does not. */
export function revealScriptOutput(projectId: string): void {
  updateBottom(projectId, { activeId: 'script', scriptCollapsed: false })
}

export function selectBottomTab(projectId: string, activeId: string): void {
  updateBottom(projectId, activeId === 'script' ? { activeId, scriptCollapsed: false } : { activeId, terminalCollapsed: false })
}

export function closeTerminalTab(projectId: string, id: string): void {
  const state = bottomState(projectId)
  const index = state.tabs.findIndex((tab) => tab.id === id)
  const tab = state.tabs[index]
  if (tab?.sessionId && window.timber) void window.timber.terminalClose(tab.sessionId).catch(() => undefined)
  const tabs = state.tabs.filter((item) => item.id !== id)
  const activeId = state.activeId === id ? tabs[Math.max(0, index - 1)]?.id ?? 'launcher' : state.activeId
  updateBottom(projectId, { tabs, activeId })
}
