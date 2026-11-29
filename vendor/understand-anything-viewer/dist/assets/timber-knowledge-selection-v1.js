// The pinned v2.9.8 store exposes the same selection for clicks, search, and keyboard navigation.
import { u as store } from './index-BEsMWgjw.js'

let last
const publish = (state) => {
  const id = state.selectedNodeId ?? state.codeViewerNodeId
  const domainNode = state.viewMode === 'domain' && state.domainGraph?.nodes?.find((node) => node.id === id)
  const current = id ? domainNode || state.nodesById.get(id) : null
  const node = current ? { label: current.name || current.label || current.id, path: current.filePath } : null
  const fingerprint = JSON.stringify(node)
  if (last === fingerprint) return
  last = fingerprint
  window.parent.postMessage({ type: 'timber:ua:node', sessionId: window.location.hostname, node }, '*')
}
publish(store.getState())
store.subscribe(publish)
