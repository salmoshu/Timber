import { existsSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { app, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import type { IPty } from 'node-pty'
import type {
  TerminalCapabilities, TerminalCreateRequest, TerminalOutputEvent, TerminalSession, TerminalStatusEvent
} from '@shared/terminal'
import { RemoteTerminal } from './remote-terminal.js'

const MAX_SCROLLBACK_CHARS = 1_000_000
const POWERSHELL_STARTUP_GRACE_MS = 10_000
const POWERSHELL_PROMPT_PATTERN = /\x1b\]133;A(?:\x07|\x1b\\)/
const OSC_CWD_PATTERN = /\x1b\]7;file:\/\/[^/\x07\x1b]*(\/[^\x07\x1b]*?)(?:\x07|\x1b\\)|\x1b\]9;9;"?([^"\x07\x1b]+?)"?(?:\x07|\x1b\\)/g
const OSC7_PROMPT_COMMAND = 'printf "\\e]7;file://%s%s\\e\\\\" "$HOSTNAME" "$PWD"'
const POWERSHELL_PROMPT_INTEGRATION =
  '[Console]::InputEncoding = [System.Text.Encoding]::UTF8; ' +
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ' +
  'function global:prompt { ' +
  '$e = $global:LASTEXITCODE; $c = 0; if ($null -ne $e) { $c = $e }; ' +
  '$s = [char]27; $b = [char]7; $loc = (Get-Location).Path; ' +
  '[Console]::Out.Write("$s]133;D;$c$b$s]133;A$b$s]9;9;`"$loc`"$b"); "PS $loc> " }'

interface LiveSession {
  info: TerminalSession
  process: Pick<IPty, 'write' | 'resize' | 'kill'>
  request: TerminalCreateRequest
  scrollback: string
  oscTail: string
  startupTimer?: ReturnType<typeof setTimeout>
  lastInputAt?: number
  lastResizeAt?: number
}

type Broadcast = (channel: 'terminal-output' | 'terminal-status' | 'terminal-cwd', payload: unknown) => void

function terminalId(): string {
  return `term-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`
}

function cleanEnvironment(): Record<string, string> {
  return Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
}

function gitBashCandidates(): string[] {
  return [
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe'),
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Git', 'bin', 'bash.exe'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'bin', 'bash.exe')
  ].filter((candidate): candidate is string => Boolean(candidate))
}

function hasBundledConpty(require: NodeRequire): boolean {
  const root = path.dirname(require.resolve('node-pty/package.json'))
  for (const dir of ['build/Release', 'build/Debug', `prebuilds/win32-${process.arch}`]) {
    if (existsSync(path.join(root, dir, 'conpty.node'))) return existsSync(path.join(root, dir, 'conpty/conpty.dll'))
  }
  return false
}

function validTerminalSize(cols: number, rows: number): boolean {
  return Number.isInteger(cols) && Number.isInteger(rows) && cols >= 2 && cols <= 1024 && rows >= 1 && rows <= 1024
}

function launchFor(request: Extract<TerminalCreateRequest, { kind: 'local' }>): { executable: string; args: string[]; title: string } {
  switch (request.localShell ?? (process.platform === 'win32' ? 'powershell' : 'system')) {
    case 'cmd':
      return { executable: 'cmd.exe', args: ['/K', 'chcp 65001>nul'], title: 'CMD' }
    case 'git-bash':
      return { executable: gitBashCandidates().find(existsSync) ?? 'bash.exe', args: ['--login', '-i'], title: 'Git Bash' }
    case 'powershell':
      return {
        executable: 'powershell.exe',
        args: ['-NoLogo', '-NoExit', ...(request.loadPowerShellProfile ? [] : ['-NoProfile']), '-Command', POWERSHELL_PROMPT_INTEGRATION],
        title: 'PowerShell'
      }
    default: {
      const executable = process.env.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash')
      return { executable, args: ['-l'], title: path.basename(executable) }
    }
  }
}

export class TimberTerminalService {
  private readonly sessions = new Map<string, LiveSession>()
  private readonly closing = new Map<string, { exited: Promise<void>; finish: () => void }>()
  // Keep a bounded transcript for switching back to exited tabs, without retaining a PTY or connection.
  private readonly ended = new Map<string, { workspaceId: string; info: TerminalSession }>()

  constructor(private readonly broadcast: Broadcast) {}

  capabilities(): TerminalCapabilities {
    const localShells: TerminalCapabilities['localShells'] = []
    if (process.platform === 'win32') {
      localShells.push(
        { kind: 'powershell', label: 'PowerShell', executable: 'powershell.exe' },
        { kind: 'cmd', label: 'Command Prompt', executable: 'cmd.exe' }
      )
      const gitBash = gitBashCandidates().find(existsSync)
      if (gitBash) localShells.push({ kind: 'git-bash', label: 'Git Bash', executable: gitBash })
    } else {
      const executable = process.env.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash')
      localShells.push({ kind: 'system', label: path.basename(executable), executable })
    }
    return { localShells }
  }

  async create(request: TerminalCreateRequest): Promise<TerminalSession> {
    if (this.sessions.size >= 32) throw new Error('终端会话过多，请先关闭不再使用的会话')
    if (!request || !validTerminalSize(request.cols, request.rows)) throw new Error('终端尺寸无效')
    if (typeof request.workspaceId !== 'string' || !request.workspaceId) throw new Error('项目标识无效')
    if (request.kind === 'remote') return this.createRemote(request)
    if (request.kind !== 'local') throw new Error('不支持的终端类型')
    const { cwd } = request
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || !statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error('项目根目录不存在或无法访问')
    }
    const launch = launchFor(request)
    const id = terminalId()
    const powershell = launch.title === 'PowerShell'
    const info: TerminalSession = { id, kind: 'local', title: launch.title, status: powershell ? 'connecting' : 'ready', cwd }
    // Loading is deferred until the first terminal is opened. Packaged native files
    // are outside app.asar (electron-builder asarUnpack), while JS resolves normally.
    const require = createRequire(path.join(app.getAppPath(), 'package.json'))
    const { spawn } = require('node-pty') as typeof import('node-pty')
    const env = cleanEnvironment()
    env.TERM = 'xterm-256color'
    env.COLORTERM = 'truecolor'
    if (request.localShell === 'git-bash') {
      env.CHERE_INVOKING = '1'
      env.PROMPT_COMMAND = OSC7_PROMPT_COMMAND
    }
    const processHandle = spawn(launch.executable, launch.args, {
      name: 'xterm-256color', cols: request.cols, rows: request.rows, cwd, env,
      useConpty: process.platform === 'win32',
      // The bundled ConPTY closes by handle. The old shutdown helper can race
      // with an exiting shell while attaching to its console by PID.
      useConptyDll: process.platform === 'win32' && hasBundledConpty(require)
    })
    const session: LiveSession = { info, process: processHandle, request, scrollback: '', oscTail: '' }
    this.sessions.set(id, session)
    if (powershell) {
      session.startupTimer = setTimeout(() => {
        if (this.sessions.get(id) !== session || info.status !== 'connecting') return
        info.startupDelayed = true
        this.emitStatus(session)
      }, POWERSHELL_STARTUP_GRACE_MS)
    }
    processHandle.onData((data) => this.handleOutput(session, data))
    processHandle.onExit(({ exitCode }) => this.handleExit(session, exitCode))
    this.emitStatus(session)
    return { ...info }
  }

  private async createRemote(request: Extract<TerminalCreateRequest, { kind: 'remote' }>): Promise<TerminalSession> {
    const processHandle = new RemoteTerminal(request)
    const info: TerminalSession = { id: terminalId(), kind: 'remote', title: '项目终端', status: 'connecting' }
    const session: LiveSession = { info, process: processHandle, request, scrollback: '', oscTail: '' }
    this.sessions.set(info.id, session)
    try {
      info.cwd = await processHandle.start()
      if (this.sessions.get(info.id) !== session) throw new Error('项目终端已关闭')
    } catch (error) {
      this.close(info.id)
      throw error
    }
    info.status = 'ready'
    this.emitStatus(session)
    void processHandle.listen((data) => this.handleOutput(session, data), (code) => this.handleExit(session, code))
    return { ...info }
  }

  attach(id: string): TerminalSession | undefined {
    const session = this.sessions.get(id)
    if (session) return { ...session.info, scrollback: session.scrollback }
    const ended = this.ended.get(id)
    return ended ? { ...ended.info } : undefined
  }

  write(id: string, data: string): void {
    // xterm can answer a control sequence while its tab is being disposed.
    const session = this.sessions.get(id)
    if (!session || session.info.status === 'closed' || session.info.status === 'error') return
    if (typeof data !== 'string' || data.length > 1024 * 1024) throw new Error('终端输入无效')
    session.lastInputAt = Date.now()
    session.process.write(data)
  }

  resize(id: string, cols: number, rows: number): void {
    if (!validTerminalSize(cols, rows)) return
    const session = this.sessions.get(id)
    if (!session || session.info.status === 'closed' || session.info.status === 'error') return
    session.lastResizeAt = Date.now()
    try { session.process.resize(cols, rows) } catch { /* The process may exit during a resize. */ }
  }

  close(id: string): void {
    this.ended.delete(id)
    const session = this.sessions.get(id)
    if (!session) return
    this.sessions.delete(id)
    this.clearStartup(session)
    // ConPTY closes its pipe asynchronously. Keep the event loop alive during app shutdown
    // until node-pty reports exit, including shells already detached by the window's close event.
    if (session.request.kind === 'local') this.waitForExit(id)
    try { session.process.kill() } catch { this.closing.get(id)?.finish() }
  }

  closeProject(workspaceId: string): void {
    for (const [id, session] of this.sessions) if (session.request.workspaceId === workspaceId) this.close(id)
    for (const [id, item] of this.ended) if (item.workspaceId === workspaceId) this.ended.delete(id)
  }

  closeAll(): void {
    this.ended.clear()
    for (const id of [...this.sessions.keys()]) this.close(id)
  }

  private waitForExit(id: string): void {
    let finish!: () => void
    const exited = new Promise<void>((resolve) => {
      const timeout = setTimeout(() => finish(), 4000)
      timeout.unref()
      finish = () => {
        clearTimeout(timeout)
        this.closing.delete(id)
        resolve()
      }
    })
    this.closing.set(id, { exited, finish })
  }

  pendingClose(): Promise<void> | undefined {
    if (!this.closing.size) return
    return Promise.all(Array.from(this.closing.values(), (item) => item.exited)).then(() => undefined)
  }

  private handleOutput(session: LiveSession, data: string): void {
    if (this.sessions.get(session.info.id) !== session || !data) return
    const firstPrompt = session.startupTimer !== undefined &&
      POWERSHELL_PROMPT_PATTERN.test(session.scrollback.slice(-32) + data)
    session.scrollback = (session.scrollback + data).slice(-MAX_SCROLLBACK_CHARS)
    this.trackCwd(session, data)
    if (firstPrompt) {
      this.clearStartup(session)
      session.info.status = 'ready'
      this.emitStatus(session)
    }
    const now = Date.now()
    const activity = !(session.lastInputAt && now - session.lastInputAt <= 600) &&
      !(session.lastResizeAt && now - session.lastResizeAt <= 250)
    this.broadcast('terminal-output', { sessionId: session.info.id, data, activity } satisfies TerminalOutputEvent)
  }

  private handleExit(session: LiveSession, exitCode: number): void {
    this.closing.get(session.info.id)?.finish()
    if (this.sessions.get(session.info.id) !== session) return
    this.clearStartup(session)
    session.info.status = exitCode === 0 ? 'closed' : 'error'
    this.sessions.delete(session.info.id)
    this.ended.set(session.info.id, {
      workspaceId: session.request.workspaceId, info: { ...session.info, scrollback: session.scrollback.slice(-65_536) }
    })
    if (this.ended.size > 16) this.ended.delete(this.ended.keys().next().value!)
    this.broadcast('terminal-status', { session: { ...session.info }, exitCode } satisfies TerminalStatusEvent)
  }

  private trackCwd(session: LiveSession, data: string): void {
    const text = session.oscTail + data
    session.oscTail = ''
    let cwd: string | undefined
    for (const match of text.matchAll(OSC_CWD_PATTERN)) cwd = match[1] ?? match[2]
    const tailStart = text.lastIndexOf('\x1b]')
    if (tailStart >= 0) {
      const tail = text.slice(tailStart)
      if (!tail.includes('\x07') && !tail.includes('\x1b\\')) session.oscTail = tail.slice(0, 256)
    }
    if (!cwd) return
    try { cwd = decodeURIComponent(cwd) } catch { /* Shell prompts do not always URL encode. */ }
    if (session.request.kind === 'local' && session.request.localShell === 'git-bash') {
      const match = /^\/([a-zA-Z])\/(.+)$/.exec(cwd)
      if (match) cwd = `${match[1].toUpperCase()}:/${match[2]}`
    }
    if (!cwd || session.info.cwd === cwd) return
    session.info.cwd = cwd
    this.broadcast('terminal-cwd', { sessionId: session.info.id, cwd })
  }

  private emitStatus(session: LiveSession): void {
    this.broadcast('terminal-status', { session: { ...session.info } } satisfies TerminalStatusEvent)
  }

  private clearStartup(session: LiveSession): void {
    if (session.startupTimer !== undefined) clearTimeout(session.startupTimer)
    delete session.startupTimer
    delete session.info.startupDelayed
  }

}

export function registerTerminalIpc(service: TimberTerminalService, window: () => BrowserWindow | null): void {
  const guard = (event: IpcMainInvokeEvent): void => {
    const target = window()
    if (!target || event.senderFrame !== target.webContents.mainFrame) throw new Error('无效的终端调用')
  }
  ipcMain.handle('terminal:capabilities', (event) => { guard(event); return service.capabilities() })
  ipcMain.handle('terminal:create', (event, request: TerminalCreateRequest) => { guard(event); return service.create(request) })
  ipcMain.handle('terminal:attach', (event, id: string) => { guard(event); return service.attach(id) })
  ipcMain.handle('terminal:write', (event, request: { id: string; data: string }) => { guard(event); service.write(request.id, request.data) })
  ipcMain.handle('terminal:resize', (event, request: { id: string; cols: number; rows: number }) => { guard(event); service.resize(request.id, request.cols, request.rows) })
  ipcMain.handle('terminal:close-project', (event, id: string) => { guard(event); service.closeProject(id) })
  ipcMain.handle('terminal:close', (event, id: string) => { guard(event); service.close(id) })
}
