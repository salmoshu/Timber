import type { EntireTranscriptLine } from '@shared/types'

export type EntireConversationEntry =
  | { key: string; kind: 'message'; role: 'user' | 'assistant'; text: string; tools: string[]; timestamp?: string }
  | { key: string; kind: 'tools'; tools: string[] }

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function internalContext(text: string): boolean {
  const value = text.trim()
  return /^<(?:environment_context|user_instructions|system-reminder|permissions instructions|turn_context)\b/.test(value) ||
    /^(?:Context handoff|Provider context handoff|\[Historical)/.test(value)
}

function parsedLine(line: EntireTranscriptLine) {
  const root = objectRecord(line) ?? {}
  const payload = root.type === 'response_item' ? objectRecord(root.payload) : undefined
  const record = payload ?? objectRecord(root.message) ?? root
  const rawRole = record.role ?? root.role ?? root.type
  const role: 'user' | 'assistant' | null = rawRole === 'user' ? 'user' : rawRole === 'assistant' ? 'assistant' : null
  const contents = Array.isArray(record.content) ? record.content.map(objectRecord) : []
  const text = role
    ? typeof record.content === 'string'
      ? record.content
      : contents.flatMap((block) => typeof block?.text === 'string' && ['text', 'input_text', 'output_text'].includes(String(block.type ?? 'text')) ? [block.text] : []).join('\n')
    : ''
  const tools = [record, ...contents].flatMap((block) => {
    if (typeof block?.name !== 'string' || !['tool_use', 'tool_call', 'function_call', 'custom_tool_call'].includes(String(block.type))) return []
    return [block.name]
  })
  const timestamp = [root.timestamp, root.ts, record.timestamp].find((value) => typeof value === 'string') as string | undefined
  return { role, text: internalContext(text) ? '' : text, tools, timestamp }
}

export function entireTranscriptEntries(lines: EntireTranscriptLine[]): EntireConversationEntry[] {
  const entries: EntireConversationEntry[] = []
  lines.forEach((line, index) => {
    const { role, text, tools, timestamp } = parsedLine(line)
    if (text.trim() && role) {
      entries.push({ key: `message-${index}`, kind: 'message', role, text, tools, timestamp })
      return
    }
    if (!tools.length) return
    const previous = entries.at(-1)
    if (previous?.kind === 'tools') previous.tools.push(...tools)
    else entries.push({ key: `tools-${index}`, kind: 'tools', tools: [...tools] })
  })
  return entries
}

export function entireToolLabel(name: string): string {
  const tool = name.toLowerCase()
  if (/patch|write|edit|delete|create/.test(tool)) return '修改项目文件'
  if (/read|open/.test(tool)) return '读取项目文件'
  if (/search|grep|glob|find|list/.test(tool)) return '查找项目内容'
  if (/bash|shell|exec|command|terminal/.test(tool)) return '执行终端命令'
  if (/web|fetch|browser/.test(tool)) return '查阅外部资料'
  if (/agent|task/.test(tool)) return '委派开发任务'
  return '使用开发工具'
}
