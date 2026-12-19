import type { ApiInfo } from './types'

export type TerminalShellKind = 'powershell' | 'cmd' | 'git-bash' | 'system'

export interface TerminalShell {
  kind: TerminalShellKind
  label: string
  executable: string
}

export interface TerminalCapabilities {
  localShells: TerminalShell[]
}

export interface LocalTerminalOptions {
  localShell?: TerminalShellKind
  loadPowerShellProfile?: boolean
}

/** workspaceId is the UI identity (including remote prefix). projectId is understood by the remote service. */
export type TerminalCreateRequest = { workspaceId: string; cols: number; rows: number } & (
  | ({ kind: 'local'; cwd: string } & LocalTerminalOptions)
  | { kind: 'remote'; projectId: string; remote: ApiInfo }
)

export interface TerminalSession {
  id: string
  kind: TerminalCreateRequest['kind']
  title: string
  status: 'connecting' | 'ready' | 'closed' | 'error'
  cwd?: string
  startupDelayed?: boolean
  scrollback?: string
}

export interface TerminalOutputEvent {
  sessionId: string
  data: string
  activity?: boolean
}

export interface TerminalStatusEvent {
  session: TerminalSession
  exitCode?: number
}

export interface TerminalCwdEvent {
  sessionId: string
  cwd: string
}
