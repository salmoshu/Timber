import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { architectureCompositionIssues, architecturePrimaryFlow } from '../src/main/architecture-composition.ts'
import { createSafeArchitectureSpec, isLegacyLandscapeRepair, isLegacySingleColumnRepair, withAutomaticArchitectureRoutes } from '../src/main/architecture-layout.ts'
import { withArchitectureTheme } from '../src/renderer/src/utils/architectureThemeHtml.ts'
import { fixedCommit, matchLookupPin, readGraphNode } from '../src/renderer/src/utils/exploreKnowledge.ts'

test('graph lookups narrow only to the same project and full pinned Git commit', () => {
  const sha = 'a'.repeat(40)
  const other = { projectId: 'remote:project-b', commit: sha }
  const pin = { projectId: 'project-a', commit: sha }
  const sources = [other, pin]
  const lookup = { projectId: 'project-a', node: { label: 'Indexer' }, sourceLabel: 'Graph' }
  assert.equal(matchLookupPin({ ...lookup, commit: sha.toUpperCase() }, sources), pin)
  assert.equal(matchLookupPin({ ...lookup, commit: 'b'.repeat(40) }, sources), undefined)
  assert.equal(matchLookupPin(lookup, sources), undefined)
  assert.equal(matchLookupPin({ ...lookup, commit: sha }, [other]), undefined)
  assert.equal(fixedCommit('HEAD'), undefined)
  assert.equal(fixedCommit(sha.slice(0, 8)), undefined)
  assert.equal(fixedCommit('a'.repeat(64)), 'a'.repeat(64))
})

test('graph labels and optional file paths can be used as bounded search hints', () => {
  assert.deepEqual(readGraphNode({ label: ' Indexer ', path: 'src/scan.go' }), { label: 'Indexer', path: 'src/scan.go' })
  assert.deepEqual(readGraphNode({ label: 'Indexer', path: 'x'.repeat(401) }), { label: 'Indexer' })
  assert.equal(readGraphNode({ label: ' ' }), null)
  assert.equal(readGraphNode({ label: 5 }), null)
})

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const cli = path.join(root, 'vendor/archify/bin/archify.mjs')

test('Timber stamps the same appearance on the architecture delta and both embedded snapshots', () => {
  const inner = '&lt;html lang=&quot;en&quot; data-theme=&quot;dark&quot;&gt;&lt;head&gt;&lt;/head&gt;&lt;body&gt;&lt;/body&gt;&lt;/html&gt;'
  const diagram = `<html lang="en" data-theme="dark" data-preset="classic"><head></head><body>
    <iframe class="snapshot-frame" title="Before" srcdoc="${inner}"></iframe>
    <iframe class="snapshot-frame" title="After" srcdoc="${inner}"></iframe></body></html>`
  const result = withArchitectureTheme(diagram, 'light', { bg: '#fefefe' })
  assert.match(result, /^<html lang="en" data-preset="classic" data-theme="light" data-timber-theme="light">/)
  assert.equal([...result.matchAll(/data-timber-theme=&quot;light&quot;/g)].length, 2)
  assert.equal([...result.matchAll(/color-scheme:light;--bg:#fefefe;/g)].length, 3)
  assert.doesNotMatch(result, /data-theme=&quot;dark&quot;/)
})

test('managed Archify pages ignore their old settings and leave the standalone viewer unchanged', () => {
  const template = fs.readFileSync(path.join(root, 'vendor/archify/assets/template.html'), 'utf8')
  const bootstrap = template.match(/<script>([\s\S]*?)<\/script>/)[1]
  const start = template.indexOf('    Archify.theme = ')
  const themeScript = template.slice(start, template.indexOf('\n    /*', start))
  function runTheme(managed) {
    const rootAttrs = new Map(managed ? [['data-timber-theme', 'light']] : [])
    const removed = []
    const saved = []
    let reads = 0
    const button = { remove: () => removed.push('button'), addEventListener() {}, setAttribute() {} }
    const document = { documentElement: {
      getAttribute: name => rootAttrs.get(name), hasAttribute: name => rootAttrs.has(name), setAttribute: (name, value) => rootAttrs.set(name, value),
    }, getElementById: id => id === 'btn-theme' ? button : {}, querySelector: () => ({ remove: () => removed.push('guide hint') }) }
    const localStorage = { getItem: () => { reads++; return 'dark' }, setItem: (key, value) => saved.push([key, value]) }
    const window = { location: { search: '?theme=dark' }, matchMedia: () => ({ matches: false, addEventListener() {} }) }
    const context = { document, localStorage, window, URLSearchParams, Archify: {}, viewerText: label => label }
    runInNewContext(bootstrap, context)
    assert.equal(rootAttrs.get('data-theme'), managed ? 'light' : 'dark')
    runInNewContext(themeScript, context)
    assert.equal(rootAttrs.get('data-theme'), managed ? 'light' : 'dark')
    context.Archify.theme.toggle()
    assert.equal(rootAttrs.get('data-theme'), 'light')
    return { removed, reads, saved }
  }
  assert.deepEqual(runTheme(true), { removed: ['button', 'guide hint'], reads: 0, saved: [] })
  assert.deepEqual(runTheme(false), { removed: [], reads: 0, saved: [['archify-theme', 'light']] })
})

function fixture(overrides = {}) {
  return {
    schema_version: 1,
    diagram_type: 'architecture',
    meta: { title: 'Boundary regression', quality_profile: 'showcase', output: 'architecture.html' },
    components: [{ id: 'api', type: 'backend', label: 'API', pos: [40, 28], size: [120, 60] }],
    boundaries: [{ kind: 'region', label: 'src', wraps: ['api'] }],
    connections: [],
    ...overrides,
  }
}

function invoke(args) {
  return spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 })
}

function temporarySpec(t, spec) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'timber-architecture-'))
  const input = path.join(directory, 'input.json')
  fs.writeFileSync(input, JSON.stringify(spec))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  return { directory, input }
}

function validate(input) {
  const result = invoke(['validate', 'architecture', input, '--layout-json', '--json'])
  return { ...result, report: JSON.parse(result.stdout) }
}

test('automatic canvas repairs the reported two-pixel boundary overflow', (t) => {
  const { directory, input } = temporarySpec(t, fixture())
  const rendered = invoke(['render', 'architecture', input, path.join(directory, 'output.html')])
  assert.equal(rendered.status, 0, rendered.stderr)
  const { report, stdout, status } = validate(input)
  assert.equal(status, 0, stdout)
  assert.equal(report.ok, true)
  assert.equal(report.components[0].y, 40)
  assert.equal(report.boundaries[0].y, 10)
  assert.ok(report.boundaries.every((boundary) => boundary.y >= 0))
})

test('grid origins receive the same automatic inset without changing membership', (t) => {
  const { input } = temporarySpec(t, fixture({
    layout: { mode: 'grid', origin: [40, 28], cols: 1 },
    components: [{ id: 'api', type: 'backend', label: 'API', row: 0, col: 0 }],
  }))
  const { report, status, stdout } = validate(input)
  assert.equal(status, 0, stdout)
  assert.deepEqual(report.boundaries[0].wraps, ['api'])
  assert.equal(report.components[0].y, 40)
  assert.equal(report.boundaries[0].y, 10)
})

test('authored via coordinates translate with their components', (t) => {
  const spec = fixture({
    components: [
      { id: 'api', type: 'backend', label: 'API', pos: [40, 28], size: [120, 60] },
      { id: 'db', type: 'database', label: 'DB', pos: [220, 128], size: [120, 60] },
    ],
    boundaries: [{ kind: 'region', label: 'src', wraps: ['api', 'db'] }],
    connections: [{ from: 'api', to: 'db', via: [[130, 48], [130, 108]] }],
  })
  const { input } = temporarySpec(t, spec)
  const { report, status, stdout } = validate(input)
  assert.equal(status, 0, stdout)
  assert.deepEqual(report.components.map((component) => component.y), [40, 140])
  assert.deepEqual(report.connections[0].points.slice(1, 3), [[130, 60], [130, 120]])
})

test('overlapping boundary title rails cannot push an automatic canvas above zero', (t) => {
  const spec = fixture({
    components: [
      { id: 'api', type: 'backend', label: 'API', pos: [40, 40], size: [120, 60] },
      { id: 'db', type: 'database', label: 'DB', pos: [250, 40], size: [120, 60] },
    ],
    boundaries: [
      { kind: 'region', label: 'include', wraps: ['api'] },
      { kind: 'region', label: 'src', wraps: ['api', 'db'] },
    ],
  })
  const { input } = temporarySpec(t, spec)
  const { report, status, stdout } = validate(input)
  assert.equal(status, 0, stdout)
  assert.ok(report.boundaries.every((boundary) => boundary.y >= 0))
  assert.deepEqual(report.components.map((component) => component.pos), [[40, 42], [250, 42]])
})

test('an authored viewBox keeps its strict top-boundary validation', (t) => {
  const spec = fixture()
  spec.meta.viewBox = [400, 240]
  const { input } = temporarySpec(t, spec)
  const { report, status } = validate(input)
  assert.notEqual(status, 0)
  assert.equal(report.ok, false)
  assert.equal(report.diagnostics[0].code, 'layout/boundary-out-of-bounds')
  assert.equal(report.diagnostics[0].evidence.overflow.top, 2)
})


test('automatic layout repair preserves a dense AI graph and renders it successfully', (t) => {
  const components = [
    ['cycle_slip', 'CycleSlipTracker', 'CycleSlipTracker · 隔离/固定排除'],
    ['solver', 'CPowerSolut 相对定位', 'CPowerSolut'],
    ['fixed_solution', 'CAmbFixedSolution', 'CAmbFixedSolution · 部分模糊度固定'],
    ['optional_dual', 'COptionalDualSolut', 'COptionalDualSolut · 逐频质控/宽巷辅助'],
    ['config_loader', '配置读取', 'YAML'],
    ['yaml_cpp', 'yaml-cpp', '配置解析'],
    ['rinex_reader', 'RINEX Reader', '观测值读取'],
    ['postprocess', '后处理', '批处理'],
    ['realtime', '实时解算', 'RTCM'],
    ['session', '解算会话', 'Session'],
  ].map(([id, label, sublabel], index) => ({
    id, label, sublabel, type: 'backend', pos: [40 + (index % 5) * 160, 80 + Math.floor(index / 5) * 140], size: [120, 60],
  }))
  const connections = []
  for (let from = 0; from < components.length; from += 1) {
    for (let to = 0; to < components.length; to += 1) {
      if (from === to) continue
      connections.push({
        from: components[from].id,
        to: components[to].id,
        ...(connections.length % 7 === 0 ? { label: '源码依赖' } : {}),
        fromSide: 'left',
        toSide: 'right',
        via: [[160, 308], [1920, 308]],
      })
    }
  }
  connections.push({ from: 'session', to: 'session', fromSide: 'left', toSide: 'left', via: [[160, 308], [1920, 308]] })
  const source = fixture({
    meta: { title: 'Dense AI architecture', quality_profile: 'showcase', output: 'architecture.html' },
    components,
    boundaries: [
      { kind: 'region', label: '核心', wraps: ['solver', 'session', 'realtime'] },
      { kind: 'region', label: '输入输出', wraps: ['config_loader', 'yaml_cpp', 'rinex_reader'] },
    ],
    connections,
  })
  const original = temporarySpec(t, source)
  const failed = invoke(['render', 'architecture', original.input, path.join(original.directory, 'failed.html')])
  assert.notEqual(failed.status, 0, 'The dense source fixture must reproduce a layout failure')

  const repaired = createSafeArchitectureSpec(source)
  assert.equal(repaired.components.length, source.components.length)
  assert.equal(repaired.connections.length, source.connections.length)
  assert.deepEqual(repaired.components.map((component) => component.label), source.components.map((component) => component.label))
  assert.deepEqual(repaired.connections.map(({ from, to }) => [from, to]), source.connections.map(({ from, to }) => [from, to]))
  const safe = temporarySpec(t, repaired)
  const rendered = invoke(['render', 'architecture', safe.input, path.join(safe.directory, 'output.html')])
  assert.equal(rendered.status, 0, rendered.stderr)
  assert.ok(fs.readFileSync(path.join(safe.directory, 'output.html'), 'utf8').includes('CPowerSolut'))
})

test('saved one-column repair recovers the authored landscape grid without dropping content', (t) => {
  const width = 160
  const components = Array.from({ length: 28 }, (_, i) => ({
    id: `module_${i}`, type: 'backend', label: `Module ${i + 1}`, sublabel: 'Source-backed subsystem',
    row: 2 * Math.floor(i / 6), col: 3 * (i % 6), size: [width, 80], pos: [40, 40 + 112 * i],
  }))
  const connections = Array.from({ length: 30 }, (_, i) => {
    const from = i % 28
    const to = (i + (i < 27 ? 1 : 6)) % 28
    const x = 88 + width + 20 * i
    return { from: components[from].id, to: components[to].id, fromSide: 'right', toSide: 'right',
      via: [[x, components[from].pos[1] + 40], [x, components[to].pos[1] + 40]],
      ...(i % 3 === 0 ? { label: 'calls' } : {}) }
  })
  const source = fixture({
    meta: { title: 'Saved portrait repair', output: 'architecture.html', quality_profile: 'standard' },
    components, boundaries: [], connections,
  })
  assert.ok(isLegacySingleColumnRepair(source))
  assert.ok(!isLegacySingleColumnRepair({ ...source, meta: { ...source.meta, quality_profile: 'showcase' } }))
  const repaired = createSafeArchitectureSpec(source)
  assert.ok(!isLegacySingleColumnRepair(repaired))
  assert.equal(new Set(repaired.components.map(({ pos }) => pos[0])).size, 6)
  assert.equal(new Set(repaired.components.map(({ pos }) => pos[1])).size, 5)
  assert.deepEqual(repaired.components.map(({ row, col }) => [row, col]), components.map(({ row, col }) => [row / 2, col / 3]))
  assert.deepEqual(repaired.connections.map(({ from, to, label }) => [from, to, label]), connections.map(({ from, to, label }) => [from, to, label]))

  const before = validate(temporarySpec(t, source).input)
  const after = validate(temporarySpec(t, repaired).input)
  assert.equal(before.status, 0, before.stdout)
  assert.equal(after.status, 0, after.stdout)
  assert.ok(before.report.viewBox[0] / before.report.viewBox[1] < 0.4)
  const ratio = after.report.viewBox[0] / after.report.viewBox[1]
  assert.ok(ratio >= 1.5 && ratio <= 2.2, `Content geometry was not landscape: ${after.report.viewBox}`)
})

test('saved grid separates unrelated regions and gives the emphasized flow its own rail', (t) => {
  const components = [
    ['mode', 0, 0], ['runner', 3, 0], ['arbiter', 0, 1], ['bus', 1, 1],
    ['controller', 3, 1], ['motor', 3, 2], ['sensor', 2, 2], ['camera', 0, 3],
  ].map(([id, col, row]) => ({
    id, row, col, type: 'backend', label: id, pos: [44 + 252 * col, 44 + 148 * row], size: [160, 80],
    ...(id === 'bus' ? { sources: [{ path: 'src/bus.go' }] } : {}),
  }))
  const source = fixture({
    meta: { title: 'Saved grid repair', output: 'architecture.html', quality_profile: 'standard' },
    components,
    boundaries: [
      { kind: 'region', label: 'Host', wraps: ['mode', 'runner', 'arbiter', 'bus', 'sensor'] },
      { kind: 'region', label: 'Chassis', wraps: ['controller', 'motor'] },
    ],
    connections: [
      ['mode', 'runner'], ['runner', 'arbiter', 'emphasis'], ['arbiter', 'bus', 'emphasis'],
      ['bus', 'controller', 'emphasis', 'command'], ['controller', 'motor'],
      ['controller', 'bus', 'dashed', 'state'], ['camera', 'sensor'], ['sensor', 'runner'],
    ].map(([from, to, variant, label]) => ({ from, to, variant, label, via: [[260, 180]] })),
  })
  assert.ok(isLegacyLandscapeRepair(source))
  assert.deepEqual(architectureCompositionIssues(source), { overlap: true, fold: true })
  const spine = architecturePrimaryFlow(source.components, source.connections)
  assert.deepEqual(spine, ['runner', 'arbiter', 'bus', 'controller', 'motor'])

  const repaired = createSafeArchitectureSpec(source)
  assert.ok(!isLegacyLandscapeRepair(repaired))
  assert.deepEqual(architectureCompositionIssues(repaired), { overlap: false, fold: false })
  assert.deepEqual(repaired.boundaries, source.boundaries)
  assert.deepEqual(repaired.components.map(({ id, sources }) => [id, sources]), components.map(({ id, sources }) => [id, sources]))
  assert.ok(new Set(repaired.components.map(({ size }) => size.join('x'))).size > 1)
  const byId = new Map(repaired.components.map((node) => [node.id, node]))
  const rail = spine.map((id) => byId.get(id).pos)
  assert.ok(rail.every(([x, y], i) => i === 0 || x > rail[i - 1][0] && y === rail[i - 1][1]))

  const rerouted = withAutomaticArchitectureRoutes(repaired)
  assert.deepEqual(rerouted.components, repaired.components)
  assert.deepEqual(rerouted.connections, source.connections.map(({ via, ...edge }) => edge))
  assert.ok(repaired.connections.some(({ labelAt }) => labelAt), 'The explicit safety net keeps its labels')
  const { status, report, stdout } = validate(temporarySpec(t, {
    ...rerouted, components: rerouted.components.map(({ sources, ...node }) => node),
  }).input)
  assert.equal(status, 0, stdout)
  const [host, chassis] = report.boundaries
  assert.ok(host.x + host.width < chassis.x, 'Rendered region frames must not overlap')
  assert.equal(report.connections.length, source.connections.length)
  assert.deepEqual(report.labels.map(({ text }) => text), ['command', 'state'])
})

test('intentional shared membership and slight frame contact are not layout failures', () => {
  const source = fixture({
    components: [
      { id: 'a', pos: [60, 60], size: [140, 60] },
      { id: 'b', pos: [252, 70], size: [160, 70] },
      { id: 'c', pos: [590, 80], size: [120, 60] },
    ],
    boundaries: [
      { wraps: ['a'] }, { wraps: ['b', 'c'] }, { wraps: ['a', 'b', 'c'] },
    ],
    connections: [{ from: 'a', to: 'b', variant: 'emphasis' }, { from: 'b', to: 'a', variant: 'emphasis' }],
  })
  assert.deepEqual(architectureCompositionIssues(source), { overlap: false, fold: false })
  assert.deepEqual(architecturePrimaryFlow(source.components, source.connections), [])
  assert.ok(!isLegacyLandscapeRepair(source))
})
