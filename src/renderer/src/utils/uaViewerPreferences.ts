const storageKey = 'timber-ua-welcome-dismissed-v1'
let dismissed = false

export function dismissUAWelcome(): void {
  dismissed = true
  try { localStorage.setItem(storageKey, '1') } catch { /* Keep the preference for this run. */ }
}

export function uaViewerURL(url: string): string {
  try { dismissed ||= localStorage.getItem(storageKey) === '1' } catch { /* Storage may be unavailable. */ }
  if (!dismissed) return url
  const next = new URL(url)
  next.searchParams.set('onboard', 'off')
  return next.href
}
