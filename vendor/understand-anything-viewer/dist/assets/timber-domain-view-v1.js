// Timber's initial view is applied once, after the pinned UA store accepts the
// business graph. The user remains free to navigate within the Viewer.
if (new URLSearchParams(window.location.search).get('view') === 'domain') {
  import('./index-BEsMWgjw.js').then(({ u: store }) => {
    const enterDomain = (state) => {
      if (!state.domainGraph) return false
      state.setViewMode('domain')
      return true
    }
    if (enterDomain(store.getState())) return
    const unsubscribe = store.subscribe((state) => {
      if (!state.domainGraph) return
      unsubscribe()
      enterDomain(state)
    })
  })
}
