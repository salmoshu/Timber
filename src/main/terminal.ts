import { execFile } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import path from 'node:path'
import { app, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import type { IPty } from 'node-pty'
import type {
  TerminalCapabilities, TerminalCreateRequest, TerminalOutputEvent, TerminalSession, TerminalStatusEvent
} from '@shared/terminal'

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
  process: IPty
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

function validCwd(cwd?: string): string {
  const value = cwd?.trim()
  try {
    if (value && path.isAbsolute(value) && statSync(value).isDirectory()) return value
  } catch { /* A removed project directory falls back to the user's home. */ }
  return homedir()
}

function gitBashCandidates(): string[] {
  return [
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe'),
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Git', 'bin', 'bash.exe'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'bin', 'bash.exe')
  ].filter((candidate): candidate is string => Boolean(candidate))
}

function executeFile(executable: string, args: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(executable, args, { encoding: 'buffer', windowsHide: true, timeout: 4_000 }, (error, stdout) => {
      if (error) reject(error)
      else resolve(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout))
    })
  })
}

function launchFor(request: TerminalCreateRequest): { executable: string; args: string[]; title: string } {
  if (request.kind === 'wsl') {
    const distro = request.wslDistro?.trim()
    const args = distro ? ['--distribution', distro] : []
    if (request.cwd?.trim()) args.push('--cd', request.cwd.trim())
    return { executable: 'wsl.exe', args, title: distro ? `WSL · ${distro}` : 'WSL' }
  }
  switch (request.localShell) {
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
      if (process.platform === 'win32') {
        return {
          executable: 'powershell.exe',
          args: ['-NoLogo', '-NoExit', '-NoProfile', '-Command', POWERSHELL_PROMPT_INTEGRATION],
          title: 'PowerShell'
        }
      }
      const executable = process.env.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash')
      return { executable, args: ['-l'], title: path.basename(executable) }
    }
  }
}

export class TimberTerminalService {
  private readonly sessions = new Map<string, LiveSession>()
  private capabilitiesCache?: TerminalCapabilities

  constructor(private readonly broadcast: Broadcast) {}

  async capabilities(): Promise<TerminalCapabilities> {
    if (this.capabilitiesCache) return structuredClone(this.capabilitiesCache)
    const localShells: TerminalCapabilities['localShells'] = []
    const wslDistros: string[] = []
    if (process.platform === 'win32') {
      localShells.push(
        { kind: 'powershell', label: 'PowerShell', executable: 'powershell.exe' },
        { kind: 'cmd', label: 'Command Prompt', executable: 'cmd.exe' }
      )
      const gitBash = gitBashCandidates().find(existsSync)
      if (gitBash) localShells.push({ kind: 'git-bash', label: 'Git Bash', executable: gitBash })
      try {
        const raw = await executeFile('wsl.exe', ['--list', '--quiet'])
        const decoded = raw.includes(0) ? raw.toString('utf16le') : raw.toString('utf8')
        wslDistros.push(...decoded.replace(/\0/g, '').split(/\r?\n/).map((item) => item.trim()).filter(Boolean))
      } catch { /* WSL is optional. */ }
    } else {
      const executable = process.env.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash')
      localShells.push({ kind: 'system', label: path.basename(executable), executable })
    }
    this.capabilitiesCache = { platform: process.platform, localShells, wslDistros }
    return structuredClone(this.capabilitiesCache)
  }

  async create(request: TerminalCreateRequest): Promise<TerminalSession> {
    if (this.sessions.size >= 32) throw new Error('终端会话过多，请先关闭不再使用的会话')
    if (!Number.isInteger(request.cols) || !Number.isInteger(request.rows) || request.cols < 2 || request.rows < 1) {
      throw new Error('终端尺寸无效')
    }
    if (request.kind !== 'local' && request.kind !== 'wsl') throw new Error('不支持的终端类型')
    const launch = launchFor(request)
    const cwd = validCwd(request.cwd)
    const id = terminalId()
    const powershell = request.kind === 'local' && (request.localShell ?? 'powershell') === 'powershell'
    const info: TerminalSession = {
      id, kind: request.kind, title: launch.title, status: powershell ? 'connecting' : 'ready',
      cwd: request.kind === 'wsl' ? request.cwd?.trim() || cwd : cwd
    }
    // Loading is deferred until the first terminal is opened. Packaged native files
    // are outside app.asar (electron-builder asarUnpack), while JS resolves normally.
    const require = createRequire(path.join(app.getAppPath(), 'package.json'))
    const { spawn } = require('node-pty') as typeof import('node-pty')
    const env = cleanEnvironment()
    env.TERM = 'xterm-256color'
    env.COLORTERM = 'truecolor'
    if (request.kind === 'wsl' || request.localShell === 'git-bash') {
      env.PROMPT_COMMAND = OSC7_PROMPT_COMMAND
      if (request.kind === 'wsl') env.WSLENV = env.WSLENV ? `${env.WSLENV}:PROMPT_COMMAND` : 'PROMPT_COMMAND'
    }
    const processHandle = spawn(launch.executable, launch.args, {
      name: 'xterm-256color', cols: Math.max(2, request.cols), rows: Math.max(1, request.rows), cwd, env,
      useConpty: process.platform === 'win32'
    })
    const session: LiveSession = { info, process: processHandle, request: { ...request, cwd }, scrollback: '', oscTail: '' }
    this.sessions.set(id, session)
    if (powershell) {
      session.startupTimer = setTimeout(() => {
        if (this.sessions.get(id) !== session || info.status !== 'connecting') return
        info.startupDelayed = true
        this.emitStatus(session)
      }, POWERSHELL_STARTUP_GRACE_MS)
    }
    processHandle.onData((data) => this.handleOutput(session, data))
    processHandle.onExit(({ exitCode }) => {
      if (this.sessions.get(id) !== session) return
      this.clearStartup(session)
      info.status = exitCode === 0 ? 'closed' : 'error'
      this.broadcast('terminal-status', { session: { ...info }, exitCode } satisfies TerminalStatusEvent)
    })
    this.emitStatus(session)
    return { ...info }
  }

  attach(id: string): TerminalSession | undefined {
    const session = this.sessions.get(id)
    return session ? { ...session.info, scrollback: session.scrollback } : undefined
  }

  write(id: string, data: string): void {
    const session = this.require(id)
    if (session.info.status === 'closed' || session.info.status === 'error') return
    if (typeof data !== 'string' || data.length > 1024 * 1024) throw new Error('终端输入无效')
    session.lastInputAt = Date.now()
    session.process.write(data)
  }

  resize(id: string, cols: number, rows: number): void {
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 1) return
    const session = this.sessions.get(id)
    if (!session || session.info.status === 'closed' || session.info.status === 'error') return
    session.lastResizeAt = Date.now()
    try { session.process.resize(cols, rows) } catch { /* The process may exit during a resize. */ }
  }

  close(id: string): void {
    const session = this.sessions.get(id)
    if (!session) return
    this.sessions.delete(id)
    this.clearStartup(session)
    try { session.process.kill() } catch { /* Already exited. */ }
  }

  closeAll(): void {
    for (const id of [...this.sessions.keys()]) this.close(id)
  }

  private handleOutput(session: LiveSession, data: string): void {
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
    if (session.request.localShell === 'git-bash') {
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

  private require(id: string): LiveSession {
    const session = this.sessions.get(id)
    if (!session) throw new Error('终端会话已关闭')
    return session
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
  ipcMain.handle('terminal:close', (event, id: string) => { guard(event); service.close(id) })
}
