import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { transform } from 'esbuild'
import { adaptUAChrome } from '../src/main/ua-viewer-chrome.ts'

test('the pinned UA dashboard exposes compact tools and a collapsible inspector', async () => {
  const upstream = await readFile(new URL('../vendor/understand-anything-viewer/dist/assets/index-BEsMWgjw.js', import.meta.url), 'utf8')
  const dashboard = adaptUAChrome(upstream)
  assert.notEqual(dashboard, upstream)
  assert.match(dashboard, /a\.jsx\(TimberUATools,\{words:z,onPath:m,onHelp:/)
  assert.match(dashboard, /a\.jsx\(TimberUAInspector,\{words:z.sidebar,children:F\}\)/)
  assert.ok(!dashboard.includes('children:z.common.pressKeyboard'))
  await transform(dashboard)
  assert.equal(adaptUAChrome(dashboard), dashboard, 'the generated dashboard should not be patched twice')
  assert.equal(adaptUAChrome('unrecognized dashboard'), 'unrecognized dashboard')
})
