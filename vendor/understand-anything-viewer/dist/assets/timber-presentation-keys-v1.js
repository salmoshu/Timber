import { u as store } from './index-BEsMWgjw.js'

let presenting = false
let restoring = false
let normalViewport
let fitTimer = 0
let lastFit

function resizeGraph() {
  clearTimeout(fitTimer)
  const adjust = (attempt = 0) => {
    const flow = window.__timberUAFlow
    const canvas = document.querySelector('.react-flow')
    const width = canvas?.clientWidth ?? 0
    const height = canvas?.clientHeight ?? 0
    if (!flow || !width || !height) return
    if (presenting) {
      if (lastFit?.flow === flow && lastFit.width === width && lastFit.height === height) return
      const nodes = flow.getNodes().filter(node => !node.hidden)
      if (!nodes.length) return
      const bounds = flow.getNodesBounds(nodes.map(node => node.id))
      const measured = nodes.every(({ id }) => {
        const size = flow.getInternalNode(id)?.measured
        return size?.width && size?.height
      })
      if (attempt < 10 && (!measured || !bounds.width || !bounds.height) && !document.hidden) {
        fitTimer = setTimeout(() => adjust(attempt + 1), 32)
        return
      }
      if (!(bounds.width > 0 && bounds.height > 0)) return

      // Use the live canvas rather than waiting for React Flow's queued fit
      // (its size store can still describe the old iframe after a resize).
      const margin = Math.min(28, Math.min(width, height) * .05)
      const zoom = Math.min(3.5, (width - 2 * margin) / bounds.width, (height - 2 * margin) / bounds.height)
      lastFit = { flow, width, height }
      void flow.setViewport({
        x: width / 2 - (bounds.x + bounds.width / 2) * zoom,
        y: height / 2 - (bounds.y + bounds.height / 2) * zoom,
        zoom
      })
    } else if (restoring) {
      const previous = normalViewport
      normalViewport = undefined
      restoring = false
      if (previous?.flow === flow) void flow.setViewport(previous.viewport)
      else void flow.fitView({ padding: .14, maxZoom: 2, duration: 0 })
    }
  }
  fitTimer = setTimeout(adjust, 0)
}

window.addEventListener('message', (event) => {
  if (event.source !== window.parent || event.data?.type !== 'timber:ua:presentation' ||
      event.data.sessionId !== window.location.hostname || typeof event.data.active !== 'boolean' ||
      event.data.active === presenting) return
  const flow = window.__timberUAFlow
  presenting = event.data.active
  lastFit = undefined
  if (presenting && flow && !normalViewport) normalViewport = { flow, viewport: flow.getViewport() }
  restoring = !presenting
  resizeGraph()
})
window.addEventListener('resize', () => { if (presenting || restoring) resizeGraph() })
window.addEventListener('timber:ua:flow-ready', () => { if (presenting || restoring) resizeGraph() })
document.addEventListener('visibilitychange', () => { if (!document.hidden && (presenting || restoring)) resizeGraph() })

// Match the dashboard's own Escape priority. Read before its document handler
// clears a selection, closes a tool, or leaves a drill-down. Only an otherwise
// idle Escape may exit Timber's presentation. F remains the UA filter shortcut.
window.addEventListener('keydown', (event) => {
  if (window.parent === window || event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.repeat ||
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
  if (event.target?.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return
  if (document.querySelector('[data-timber-ua-tools][data-open]')) return
  const state = store.getState()
  if (state.pathFinderOpen || state.filterPanelOpen || state.exportMenuOpen || state.codeViewerOpen || state.selectedNodeId ||
      state.navigationLevel === 'layer-detail' || state.tourActive) return
  for (const overlay of document.querySelectorAll('[role="dialog"], [aria-modal="true"], .fixed.inset-0.z-50')) {
    if (!overlay.closest('[aria-hidden="true"], [hidden]') && overlay.getClientRects().length) return
  }
  window.parent.postMessage({ type: 'timber:ua:presentation-escape', sessionId: window.location.hostname }, '*')
}, true)
