// Following T3 Code's portable handoff model, Timber keeps the app conversation
// and selects attributed history for the next request. Its CLI adapters are
// one-shot, so no provider-native session or hidden tool state is transferred.
export interface PortableTurn {
  prompt: string
  answer?: string
  result?: string
  action?: string
  status: 'running' | 'done' | 'stopped' | 'error'
  backend: string
  model?: string
}

const encoder = new TextEncoder()
const clip = (value: string | undefined, limit: number): string => {
  const chars = Array.from(value ?? '')
  return chars.length > limit ? chars.slice(0, limit - 1).join('') + '…' : chars.join('')
}

export function portableConversation(turns: PortableTurn[], byteBudget = 9600) {
  const available = turns.filter((turn) => turn.status !== 'running' && turn.prompt.trim())
  const selected = new Map<number, { prompt: string; answer: string; task: string; provider: string; status: PortableTurn['status'] }>()
  const candidates = available.length > 1 ? [0, ...Array.from({ length: Math.min(8, available.length - 1) }, (_, i) => available.length - i - 1)]
    : available.length ? [0] : []
  let used = 2
  for (const index of candidates) {
    const item = available[index]
    const entry = { prompt: clip(item.prompt, 800), answer: clip(item.answer || item.result || '', index === 0 ? 440 : 1300),
      task: clip(item.action, 32), provider: clip([item.backend, item.model].filter(Boolean).join(' / '), 100), status: item.status }
    const bytes = encoder.encode(JSON.stringify(entry)).byteLength + 1
    if (used + bytes > byteBudget) continue
    used += bytes
    selected.set(index, entry)
  }
  return [...selected.entries()].sort(([a], [b]) => a - b).map(([, entry]) => entry)
}
