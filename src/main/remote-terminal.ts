import { StringDecoder } from 'node:string_decoder'
import type { TerminalCreateRequest } from '@shared/terminal'

type RemoteRequest = Extract<TerminalCreateRequest, { kind: 'remote' }>
type TerminalEvent = { event: 'ready'; id: string; cwd: string }
  | { event: 'output'; data: string }
  | { event: 'exit'; exitCode: number }
  | { event: 'ping' }

function terminalEndpoint({ remote, projectId }: RemoteRequest): string {
  if (!remote || typeof remote.token !== 'string' || !/^[\x21-\x7e]{1,1024}$/.test(remote.token) ||
      typeof projectId !== 'string' || !/^[\w-]{1,128}$/.test(projectId)) throw new Error('远程项目配置无效')
  const url = new URL(remote.base)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('远程项目服务地址无效')
  }
  return `${url.origin}/api/projects/${projectId}/terminal`
}

async function* readTerminalEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<TerminalEvent> {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader()
  let remaining = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return
      const lines = (remaining + value).split('\n')
      remaining = lines.pop() ?? ''
      if (remaining.length > 65_536) throw new Error('终端数据格式无效')
      for (const line of lines) yield JSON.parse(line) as TerminalEvent
    }
  } finally {
    void reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

export class RemoteTerminal {
  private readonly controller = new AbortController()
  private readonly endpoint: string
  private readonly headers: Record<string, string>
  private events?: AsyncGenerator<TerminalEvent>
  private sessionId?: string
  private input = ''
  private size?: { cols: number; rows: number }
  private sending = false

  constructor(private readonly request: RemoteRequest) {
    this.endpoint = terminalEndpoint(request)
    this.headers = { 'Content-Type': 'application/json', 'X-Timber-Token': request.remote.token }
  }

  async start(): Promise<string> {
    const timeout = setTimeout(() => this.controller.abort(), 12_000)
    try {
      const { cols, rows } = this.request
      const response = await fetch(this.endpoint, {
        method: 'POST', headers: this.headers, body: JSON.stringify({ cols, rows }),
        signal: this.controller.signal, redirect: 'error'
      }).catch(() => { throw new Error('远程项目服务连接失败，请检查项目连接') })
      if (!response.ok || !response.body) {
        const data = await response.json().catch(() => null) as { error?: string } | null
        throw new Error(data?.error ?? (response.status === 404 ? '请更新远程项目服务并重新连接' : `终端启动失败（HTTP ${response.status}）`))
      }
      this.events = readTerminalEvents(response.body)
      const { value } = await this.events.next()
      if (value?.event !== 'ready' || !/^[a-f0-9]{32}$/.test(value.id)) throw new Error('远程项目服务未返回终端会话')
      this.sessionId = value.id
      return value.cwd
    } finally {
      clearTimeout(timeout)
    }
  }

  async listen(output: (data: string) => void, exit: (code: number) => void): Promise<void> {
    if (!this.events) return
    const decoder = new StringDecoder('utf8')
    let exitCode = 1
    try {
      for await (const event of this.events) {
        if (event.event === 'output') output(decoder.write(Buffer.from(event.data, 'base64')))
        if (event.event === 'exit') {
          exitCode = event.exitCode
          break
        }
      }
    } catch { /* The project connection can close while reading output. */ }
    const tail = decoder.end()
    if (tail) output(tail)
    this.kill()
    exit(exitCode)
  }

  write(data: string): void {
    if (this.input.length + data.length > 1024 * 1024) throw new Error('终端输入过多')
    this.input += data
    void this.sendControls()
  }

  resize(cols: number, rows: number): void {
    this.size = { cols, rows }
    void this.sendControls()
  }

  kill(): void {
    this.controller.abort()
  }

  private async sendControls(): Promise<void> {
    const signal = this.controller.signal
    if (this.sending || !this.sessionId) return
    this.sending = true
    try {
      while (!signal.aborted && (this.input || this.size)) {
        const body = JSON.stringify({ data: this.input, ...this.size })
        this.input = ''
        this.size = undefined
        const response = await fetch(`${this.endpoint}/${this.sessionId}`, {
          method: 'POST', headers: this.headers, body, redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)])
        })
        if (response.status === 404) return // The exit event is already on the output stream.
        if (!response.ok) throw new Error('无法更新远程终端')
      }
    } catch {
      this.kill()
    } finally {
      this.sending = false
    }
  }
}
