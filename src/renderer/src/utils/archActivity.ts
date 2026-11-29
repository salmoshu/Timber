import type { AiArchProgress } from '../api'
import type { ArchActivity, ArchChatTurn } from './archConversation'

export type ActivityKind = NonNullable<AiArchProgress['toolKind']> | 'phase'
export type ActivityEntry =
  | { type: 'tools'; key: string; steps: ArchActivity[] }
  | { type: 'phase' | 'message'; key: string; step: ArchActivity }

export function activityKind(step: ArchActivity): ActivityKind {
  if (step.stage !== 'tool') return 'phase'
  if (step.toolKind) return step.toolKind
  // Old local conversations and older remote sidecars only have a label.
  if (/^(执行命令|调用工具 (bash|shell|exec|command_execution)\b)/i.test(step.label)) return 'command'
  if (/^(读取|调用工具 (read|readfile|read_file|getfile)\b)/i.test(step.label)) return 'read'
  if (/^(修改|编辑|写入|调用工具 (file_change|writefile|strreplacefile|edit|apply_patch)\b)/i.test(step.label)) return 'write'
  if (/^(查找|搜索|调用工具 (glob|grep|search)\b)/i.test(step.label)) return 'search'
  return 'tool'
}

export function appendArchActivity(steps: ArchActivity[], event: AiArchProgress, now: number, mergeMessage: boolean): ArchActivity[] {
  if (event.text?.trim()) {
    const previous = steps.at(-1)
    if (mergeMessage && previous?.stage === 'message') {
      return [...steps.slice(0, -1), { ...previous, message: (previous.message ?? '') + event.text }]
    }
    return [...steps, { key: `message:${steps.length}`, stage: 'message', label: event.label, message: event.text }]
  }

  const tool = event.stage === 'tool'
  const anonymous = tool && !event.toolId
  const pending = anonymous && event.status !== 'running' ? steps.findLast((step) =>
    step.stage === 'tool' && !step.toolId && step.status === 'running' && (!event.toolName || event.toolName === step.toolName)) : undefined
  const key = tool ? event.toolId || pending?.key || `tool:${steps.length}` : event.stage
  const previous = steps.find((step) => step.key === key)
  // Pre-enrichment sidecars put the completion output in `detail`, overwriting
  // the original command. Retain both when the invocation has already arrived.
  const legacyResult = tool && event.status !== 'running' && previous?.detail !== undefined &&
    event.detail !== undefined && event.detail !== previous.detail && !event.toolKind && !event.toolName && event.output === undefined
  const preserveLabel = previous && (event.label === '工具执行完成' || event.label === '工具执行失败' ||
    (previous.toolKind !== undefined && event.toolKind === undefined))
  const next: ArchActivity = {
    ...previous, key, toolId: event.toolId, stage: event.stage, status: event.status ?? previous?.status,
    label: preserveLabel ? previous.label : event.label,
    detail: legacyResult ? previous?.detail : event.detail ?? previous?.detail,
    output: event.output ?? (legacyResult ? event.detail : previous?.output),
    outputTruncated: event.outputTruncated ?? (event.output !== undefined ? undefined : previous?.outputTruncated),
    toolKind: event.toolKind ?? previous?.toolKind,
    toolName: event.toolName ?? previous?.toolName,
    exitCode: event.exitCode ?? previous?.exitCode,
    files: event.files?.length ? event.files : previous?.files,
    startedAt: previous?.startedAt ?? (event.status === 'running' ? now : undefined),
    finishedAt: event.status === 'done' || event.status === 'error' ? now : undefined
  }
  return previous ? steps.map((step) => step.key === key ? next : step) : [...steps, next]
}

export function presentArchActivity(turn: ArchChatTurn): { entries: ActivityEntry[]; answer?: string } {
  const entries: ActivityEntry[] = []
  const lastTool = turn.steps.findLastIndex((step) => step.stage === 'tool')
  const paragraphs = turn.steps.flatMap((step, index) => step.stage === 'message' && step.message ? [{ index, text: step.message }] : [])
  const trailingMessages = paragraphs.filter(({ index }) => index > lastTool).map(({ text }) => text)
  const trailingText = trailingMessages.join('\n\n').trim()
  const trailingJoined = trailingMessages.join('').trim()
  const finalAnswer = turn.answer?.trim()
  // Keep text that was followed by real work in the chronological log. The
  // provider's final answer (or its live draft) stays visible below the fold.
  let mainAnswer = turn.status === 'done' || !paragraphs.length ? turn.answer : trailingText || undefined
  if (turn.status === 'done' && finalAnswer && trailingJoined) {
    // The CLI fallback sometimes concatenates all assistant messages. Strip
    // the already displayed prefix only when the live final draft also matches.
    const prefix = paragraphs.filter(({ index }) => index < lastTool).map(({ text }) => text).join('').trimStart()
    const tail = prefix && finalAnswer.startsWith(prefix) ? finalAnswer.slice(prefix.length).trimStart() : finalAnswer
    if (tail.startsWith(trailingJoined)) mainAnswer = tail === trailingJoined ? trailingText : tail
  }
  const finalIncludesDraft = trailingText && (mainAnswer?.startsWith(trailingText) || mainAnswer?.startsWith(trailingJoined))

  turn.steps.forEach((step, index) => {
    if (step.stage === 'answer' && !step.detail) return
    if (step.stage === 'message') {
      if (index > lastTool && (turn.status !== 'done' || finalIncludesDraft)) return
      if (!step.message?.trim()) return
      entries.push({ type: 'message', key: step.key, step })
      return
    }
    if (step.stage === 'tool') {
      const previous = entries.at(-1)
      if (previous?.type === 'tools') previous.steps.push(step)
      else entries.push({ type: 'tools', key: `group:${step.key}`, steps: [step] })
      return
    }
    entries.push({ type: 'phase', key: step.key, step })
  })
  return { entries, answer: mainAnswer }
}

export function formatActivityElapsed(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000))
  const minutes = Math.floor(seconds / 60)
  return minutes ? `${minutes}分${String(seconds % 60).padStart(2, '0')}秒` : `${seconds}秒`
}

const summaryKinds: Exclude<ActivityKind, 'phase'>[] = ['command', 'write', 'read', 'search', 'tool']
const toolCountLabel = {
  command: (count: number) => `${count} 条命令`,
  write: (count: number) => `${count} 项文件变更`,
  read: (count: number) => `${count} 次读取`,
  search: (count: number) => `${count} 次搜索`,
  tool: (count: number) => `${count} 次工具调用`
}

export function summarizeArchTools(steps: ArchActivity[]): string {
  const counts = summaryKinds.flatMap((kind) => {
    const count = steps.filter((step) => activityKind(step) === kind).length
    return count ? [{ kind, count }] : []
  })
  const items = counts.slice(0, 2).map(({ kind, count }) => toolCountLabel[kind](count))
  const remaining = counts.slice(2).reduce((sum, item) => sum + item.count, 0)
  if (remaining) items.push(`还有 ${remaining} 项操作`)
  return items.join(' · ') || '工具调用'
}
