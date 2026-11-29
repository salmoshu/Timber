import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { adaptUAFreshnessLoader, uaDashboardAsset, uaFreshnessPayload } from '../src/main/ua-viewer-freshness.ts'
import { adaptUAViewport } from '../src/main/ua-viewer-viewport.ts'

const path = new URL(`../vendor/understand-anything-viewer/dist/${uaDashboardAsset}`, import.meta.url)
const source = readFileSync(path, 'utf8')
const adapted = adaptUAFreshnessLoader(source)
assert.notEqual(adapted, source, 'adapter target has moved in the vendored dashboard')

// Exercise the served loader and its upstream validation together without
// importing the rest of the dashboard (which requires a browser DOM).
const start = adapted.indexOf('const Nf=new Set(')
const end = adapted.indexOf('function If(){', start)
assert.ok(start >= 0 && end > start, 'could not find freshness loader in vendored dashboard')
const load = runInNewContext(`${adapted.slice(start, end)}; Tf`)
const mock = (body, ok = true) => async () => ({ ok, json: async () => body })
const signal = new AbortController().signal
const sha = 'a'.repeat(40)

test('registers viewport controllers for all pinned graph variants without increasing their initial fit limit', () => {
  const viewport = adaptUAViewport(adapted)
  assert.equal((viewport.match(/window\.__timberUAFlow=instance/g) ?? []).length, 3)
  assert.match(viewport, /onInit:\(instance\)=>\{c\(instance\);window\.__timberUAFlow/)
  assert.equal((viewport.match(/maxZoom:2\},minZoom:\.[\d]+,maxZoom:4,/g) ?? []).length, 3)
  assert.equal(adaptUAViewport(viewport), viewport)
  assert.equal(adaptUAViewport('unfamiliar dashboard'), 'unfamiliar dashboard')
})

test('workspace has no verified Git freshness and does not throw a loader error', async () => {
  const body = uaFreshnessPayload(true, true, sha)
  assert.deepEqual(body, { comparison: 'workspace', graphs: {} })
  assert.equal(await load('/staleness.json', signal, mock(body)), null)
})

test('pinned results retain the upstream validator and their correct source status', async () => {
  const verified = uaFreshnessPayload(false, true, sha)
  assert.equal(verified.graphs.knowledge.status, 'fresh')
  assert.equal(verified.graphs.knowledge.headCommitHash, sha)
  assert.equal(await load('/staleness.json', signal, mock(verified)), verified)
  const unavailable = JSON.parse(JSON.stringify(uaFreshnessPayload(false, false, '')))
  assert.equal(unavailable.graphs.knowledge.status, 'unknown')
  assert.equal(unavailable.graphs.knowledge.reason, 'graph-commit-unavailable')
  assert.equal(await load('/staleness.json', signal, mock(unavailable)), unavailable)
})

test('real request errors and other malformed responses still reject', async () => {
  await assert.rejects(load('/staleness.json', signal, mock({}, false)), /request failed/)
  await assert.rejects(load('/staleness.json', signal, mock({ graphs: {} })), /response was malformed/)
  await assert.rejects(load('/staleness.json', signal, mock({ comparison: 'workspace', graphs: { knowledge: {} } })), /response was malformed/)
})
