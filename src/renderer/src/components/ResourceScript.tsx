import { useEffect, useRef, useState, type ComponentProps } from 'react'
import { create } from 'zustand'
import { activeWorkspaceRevision, apiFor, useStore } from '../store'
import { askConfirm } from '../utils/dialogs'
import ContextMenu from './ContextMenu'
import { IconChevronDown, IconChevronUp, IconClose, IconCopy } from './icons'

type Target = { projectId: string; path: string }
type Script = Target & { interpreter: string; hash: string }
type Result = { code: number; error?: string; truncated?: boolean }
type Run = Target & {
  controller: AbortController
  output: string
  status: 'running' | 'stopped' | 'success' | 'failed'
  message: string
}

// Keep the output independent of the editor. Switching tabs must not terminate a script.
const useRuns = create<Record<string, Run | undefined>>(() => ({}))
const endpoint = (id: string): string => '/api/projects/' + encodeURIComponent(id) + '/script'

async function inspect(projectId: string, path: string, signal?: AbortSignal): Promise<Script | null> {
  const result = await apiFor<Partial<Script>>(projectId)('GET', endpoint(projectId) + '?path=' + encodeURIComponent(path), undefined, { signal })
  const { interpreter, hash } = result
  return interpreter && hash ? { projectId, path, interpreter, hash } : null
}

/** Probe only the right-clicked working file, including scripts with no extension. */
export function ResourceContextMenu({ target, items, ...props }: ComponentProps<typeof ContextMenu> & { target?: Target }) {
  const [script, setScript] = useState<Script | null>(null)
  const projectId = target?.projectId
  const path = target?.path
  useEffect(() => {
    if (!projectId || !path) return
    const abort = new AbortController()
    void inspect(projectId, path, abort.signal).then((value) => {
      if (!abort.signal.aborted) setScript(value)
    }).catch(() => { /* Older services and unavailable files keep their normal menu. */ })
    return () => abort.abort()
  }, [projectId, path])
  const menu = script && script.projectId === projectId && script.path === path
    ? [...items, { key: 'run-script', label: '执行脚本', separatorBefore: true, onClick: () => void confirmRun(script) }]
    : items
  return <ContextMenu items={menu} {...props} />
}

const names: Record<string, string> = {
  pwsh: 'PowerShell', cmd: 'Windows 批处理', node: 'Node.js', typescript: 'Node.js · TypeScript',
  bash: 'Bash', sh: 'Shell', python: 'Python'
}

async function confirmRun(script: Script): Promise<void> {
  const { projectId, path } = script
  const state = useStore.getState()
  const project = state.projects.find((p) => p.id === projectId)
  const inWorkspace = (): boolean => {
    const current = useStore.getState()
    return current.activeProjectId === projectId && !activeWorkspaceRevision(current)
  }
  if (!project || !inWorkspace()) return
  if (useRuns.getState()[projectId]?.status === 'running') {
    state.toast('info', '此项目有脚本正在执行，请先停止或等待完成')
    return
  }
  const tab = state.tabs.find((t) => !t.revision && t.path === path)
  const location = project.remoteId ? state.remotes.find((r) => r.id === project.remoteId)?.name ?? '远程' : '本机'
  const detail = [
    path, (names[script.interpreter] ?? script.interpreter) + ' · ' + location,
    '工作目录  ' + project.path, '', tab?.dirty ? '将保存当前修改并执行。请仅运行你信任的脚本。' : '请仅运行你信任的脚本。'
  ].join('\n')
  const ok = await askConfirm(detail, { title: '执行脚本', confirmLabel: tab?.dirty ? '保存并执行' : '执行', danger: false })
  if (!ok || !inWorkspace() || useRuns.getState()[projectId]?.status === 'running') return
  try {
    if (tab?.dirty) {
      await state.activateTab(tab.id)
      const current = useStore.getState()
      if (!inWorkspace() || current.activeTabId !== tab.id || current.activeDoc?.path !== path) return
      await current.saveDoc({ silent: true })
      const saved = useStore.getState().tabs.find((t) => t.id === tab.id)
      if (!saved || saved.dirty || !saved.doc?.hash) return
      // The hash from the save response must match the file the service launches.
      script = { ...script, hash: saved.doc.hash }
    }
    if (!inWorkspace() || useRuns.getState()[projectId]?.status === 'running') return
    await execute(script)
  } catch (error) {
    state.toast('err', error instanceof Error ? error.message : String(error))
  }
}

async function execute({ projectId, path, hash }: Script): Promise<void> {
  const controller = new AbortController()
  const { signal } = controller
  let output = ''
  let frame = 0
  const update = (changes: Partial<Run>): void => {
    const current = useRuns.getState()[projectId]
    if (current?.controller === controller) useRuns.setState({ [projectId]: { ...current, ...changes } })
  }
  useRuns.setState({ [projectId]: { projectId, path, controller, output, status: 'running', message: '执行中' } })
  const decoder = new TextDecoder()
  const limit = 128 * 1024
  let clipped = false
  const append = (chunk: string): void => {
    output += chunk
    if (output.length > limit) { output = output.slice(-limit); clipped = true }
  }
  const text = (): string => (clipped ? '… 已省略较早的输出 …\n' : '') + output
  try {
    const result = await apiFor<Result>(projectId)('POST', endpoint(projectId), { path, hash }, {
      signal,
      onEvent: (event) => {
        if (event.event !== 'output' || typeof event.data !== 'string') return
        const bytes = Uint8Array.from(atob(event.data), (c) => c.charCodeAt(0))
        append(decoder.decode(bytes, { stream: true }))
        if (!frame) frame = requestAnimationFrame(() => { frame = 0; update({ output: text() }) })
      }
    })
    signal.throwIfAborted()
    append(decoder.decode())
    if (result.truncated) append('\n… 输出超过 2 MB，已停止采集 …')
    if (result.error) throw new Error(result.error)
    update({ status: result.code === 0 ? 'success' : 'failed', output: text(),
      message: result.code === 0 ? '执行完成' : '退出码 ' + result.code })
  } catch (error) {
    if (signal.aborted) update({ status: 'stopped', message: '已停止', output: text() })
    else {
      const message = error instanceof Error ? error.message : String(error)
      update({ status: 'failed', message: '执行失败', output: [text(), message].filter(Boolean).join('\n') })
    }
  } finally {
    cancelAnimationFrame(frame)
  }
}

export function ScriptOutput() {
  const projectId = useStore((state) => state.activeProjectId)
  const run = useRuns((runs) => projectId ? runs[projectId] : undefined)
  const [collapsed, setCollapsed] = useState(false)
  const log = useRef<HTMLPreElement>(null)
  const follow = useRef(true)
  useEffect(() => { setCollapsed(false); follow.current = true }, [run?.controller])
  useEffect(() => {
    if (log.current && follow.current) log.current.scrollTop = log.current.scrollHeight
  }, [run?.output, collapsed])
  if (!run || !projectId) return null
  const running = run.status === 'running'
  return <section className="script-output" aria-label="脚本输出" data-status={run.status}>
    <div className="script-output-bar">
      <button type="button" className="rt-btn" aria-expanded={!collapsed} aria-label={collapsed ? '展开输出' : '收起输出'}
        onClick={() => setCollapsed(!collapsed)}>{collapsed ? <IconChevronUp /> : <IconChevronDown />}</button>
      <strong>脚本输出</strong><span className="script-path" title={run.path}>{run.path}</span>
      <span className="script-state" role="status">{run.message}</span>
      {run.output && <button type="button" className="rt-btn" title="复制输出" aria-label="复制输出"
        onClick={() => void navigator.clipboard.writeText(run.output)}><IconCopy /></button>}
      {running
        ? <button type="button" className="script-stop" onClick={() => run.controller.abort()}>停止</button>
        : <button type="button" className="rt-btn" aria-label="关闭输出" title="关闭输出"
            onClick={() => useRuns.setState({ [projectId]: undefined })}><IconClose /></button>}
    </div>
    {!collapsed && <pre ref={log} tabIndex={0} onScroll={(e) => {
      const element = e.currentTarget
      follow.current = element.scrollHeight - element.scrollTop - element.clientHeight < 24
    }}>{run.output || (running ? '等待脚本输出…' : '无输出')}</pre>}
  </section>
}
