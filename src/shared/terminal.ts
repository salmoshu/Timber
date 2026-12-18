export type TerminalShellKind = 'powershell' | 'cmd' | 'git-bash' | 'system'

export interface TerminalShell {
  kind: TerminalShellKind
  label: string
  executable: string
}

export interface TerminalCapabilities {
  platform: string
  localShells: TerminalShell[]
  wslDistros: string[]
}

export interface TerminalCreateRequest {
  kind: 'local' | 'wsl'
  localShell?: TerminalShellKind
  wslDistro?: string
  loadPowerShellProfile?: boolean
  cwd?: string
  cols: number
  rows: number
}

export interface TerminalSession {
  id: string
  kind: 'local' | 'wsl'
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
