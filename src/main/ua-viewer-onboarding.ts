// These two hooks are version-pinned to the vendored dashboard. Keep the
// release files untouched and preserve standalone storage and forced tours.
const upstreamStorageCheck = 'window.localStorage.getItem($r)!=="1"'
const upstreamDismiss = 'C&&typeof window<"u"&&window.localStorage.setItem($r,"1"),b(!1)'

export function adaptUAOnboarding(source: string): string {
  const enabled = 'new URLSearchParams(window.location.search).get("onboard")!=="off"'
  const message = '{type:"timber:ua:welcome-dismissed",sessionId:window.location.hostname}'
  const remember = `C&&typeof window<"u"&&(()=>{try{window.localStorage.setItem($r,"1")}catch{}if(window.parent!==window)window.parent.postMessage(${message},"*")})(),b(!1)`
  return source.replace(upstreamStorageCheck, `${enabled}&&${upstreamStorageCheck}`).replace(upstreamDismiss, remember)
}
