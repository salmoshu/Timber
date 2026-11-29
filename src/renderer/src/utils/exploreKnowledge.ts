import type { KnowledgePin } from './knowledge'

export type GraphNode = Readonly<{ label: string; path?: string }>

export interface KnowledgeLookup {
  projectId: string
  node: GraphNode
  sourceLabel: string
  commit?: string
}

export function readGraphNode(value: unknown): GraphNode | null {
  if (!value || typeof value !== 'object' || !('label' in value) || typeof value.label !== 'string') return null
  const label = value.label.trim().slice(0, 200)
  if (!label) return null
  const path = 'path' in value && typeof value.path === 'string' ? value.path.trim() : ''
  // Even a good-looking path is a search hint, not authority to open a file.
  return path && path.length <= 400 ? { label, path } : { label }
}

export function fixedCommit(value: string | undefined): string | undefined {
  return value && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value) ? value.toLowerCase() : undefined
}

export function matchLookupPin(lookup: KnowledgeLookup | undefined, sources: KnowledgePin[]) {
  const commit = fixedCommit(lookup?.commit)
  return commit ? sources.find((pin) => pin.projectId === lookup?.projectId && pin.commit === commit) : undefined
}
