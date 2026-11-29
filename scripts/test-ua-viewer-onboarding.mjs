import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { uaDashboardAsset } from '../src/main/ua-viewer-freshness.ts'
import { adaptUAOnboarding } from '../src/main/ua-viewer-onboarding.ts'

const source = adaptUAOnboarding(readFileSync(new URL(`../vendor/understand-anything-viewer/dist/${uaDashboardAsset}`, import.meta.url), 'utf8'))
const welcomeCheck = source.match(/function Of\(\)\{[^}]+\}/)?.[0]
const dismissal = source.match(/\$=w\.useCallback\((C=>[^\n]+?),\[\]\),I=x\(/)?.[1]
assert.ok(welcomeCheck?.includes('!=="off"'), 'The pinned welcome check has moved')
assert.ok(dismissal?.includes('timber:ua:welcome-dismissed'), 'The pinned dismissal handler has moved')

function dashboard(search = '', memory = new Map(), standalone = false) {
  const messages = []
  const visibility = []
  const window = {
    location: { search, hostname: 'graph-session' },
    localStorage: { getItem: key => memory.get(key), setItem: (key, value) => memory.set(key, value) },
    parent: { postMessage: (message, origin) => messages.push({ ...message, origin }) }
  }
  if (standalone) window.parent = window
  const [welcome, dismiss] = runInNewContext(`const $r="ua-onboarding-dismissed-v1"; ${welcomeCheck}; [Of, ${dismissal}]`,
    { window, URLSearchParams, b: visible => visibility.push(visible) })
  return { welcome, dismiss, messages, visibility }
}

test('a new Viewer shows the welcome unless Timber set the profile preference', () => {
  assert.equal(dashboard().welcome(), true)
  assert.equal(dashboard('?onboard=off').welcome(), false)
  const rememberedByViewer = new Map([['ua-onboarding-dismissed-v1', '1']])
  assert.equal(dashboard('', rememberedByViewer, true).welcome(), false)
  assert.equal(dashboard('?onboard=force', rememberedByViewer, true).welcome(), true)
})

test('only an explicit remember action notifies Timber', () => {
  const frame = dashboard()
  frame.dismiss(false)
  assert.deepEqual(frame.visibility, [false])
  assert.deepEqual(frame.messages, [])
  assert.equal(frame.welcome(), true)
  frame.dismiss(true)
  assert.equal(frame.welcome(), false)
  assert.deepEqual(frame.messages, [{ type: 'timber:ua:welcome-dismissed', sessionId: 'graph-session', origin: '*' }])
})

test('the profile preference survives a renderer restart and does not change the graph session', async () => {
  const saved = new Map()
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value)
  } })
  try {
    const moduleURL = new URL('../src/renderer/src/utils/uaViewerPreferences.ts', import.meta.url)
    const prefs = await import(moduleURL.href)
    const view = 'timber-ua://domain-session/index.html?token=domain-session&view=domain'
    assert.equal(prefs.uaViewerURL(view), view)
    prefs.dismissUAWelcome()
    const freshRenderer = await import(`${moduleURL.href}?reload`)
    assert.equal(freshRenderer.uaViewerURL(view), `${view}&onboard=off`)
  } finally {
    if (original) Object.defineProperty(globalThis, 'localStorage', original)
    else delete globalThis.localStorage
  }
})
