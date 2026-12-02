// Architecture regression test for uninterrupted canvas switches and app-owned themes.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { pathToFileURL } = require('node:url')
const { execFileSync, spawnSync } = require('node:child_process')
const root = path.resolve(__dirname, '..')

if (!process.versions.electron || process.env.ELECTRON_RUN_AS_NODE) {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(require('electron'), [__filename], {
    cwd: root, env, stdio: 'inherit', windowsHide: true, timeout: 85000,
  })
  if (result.error) console.error(result.error.message)
  process.exitCode = result.status ?? 1
} else {
  const { app, BrowserWindow, ipcMain } = require('electron')
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'timber-switch-smoke-'))
  const folder = path.join(temp, 'project')
  const profile = path.join(temp, 'profile')
  const library = path.join(profile, 'architecture-library')
  const short = '主图'
  const long = '运行环境与跨模块调用在不同部署方式下的完整架构与数据处理路径'
  fs.mkdirSync(folder)
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=Architecture Smoke', '-c', 'user.email=smoke@example.test', '-c', 'commit.gpgSign=false', ...args
  ], { cwd: folder, windowsHide: true, stdio: 'pipe' })
  git('init', '-qb', 'main')
  fs.writeFileSync(path.join(folder, 'index.ts'), 'export const app = true')
  git('add', '.')
  git('commit', '-qm', 'Before architecture')
  fs.mkdirSync(path.join(folder, 'service'))
  fs.writeFileSync(path.join(folder, 'service', 'index.ts'), 'export const run = () => true\n')
  git('add', '.')
  git('commit', '-qm', 'After architecture')
  fs.mkdirSync(path.join(profile, 'sidecar-data'), { recursive: true })
  fs.mkdirSync(library)
  fs.writeFileSync(path.join(profile, 'sidecar-data/projects.json'), JSON.stringify({ projects: [
    { id: 'architecture-switch', name: 'Switch fixture', path: folder, docCount: 0, addedAt: new Date().toISOString() },
  ] }))
  const spec = title => ({
    schema_version: 1, diagram_type: 'architecture', meta: { output: 'architecture.html', quality_profile: 'standard', title },
    components: Array.from({ length: 3 }, (_, index) => ({
      id: 'module_' + index, type: 'backend', label: 'Module ' + index, pos: [40 + index * 230, 80], size: [160, 80],
    })),
    connections: [{ from: 'module_0', to: 'module_1', label: 'Module flow' }, { from: 'module_1', to: 'module_2' }], boundaries: [],
  })
  fs.writeFileSync(path.join(library, createHash('sha256').update(folder).digest('hex') + '.json'), JSON.stringify({
    activeId: 'short',
    diagrams: [
      { id: 'short', name: short, updatedAt: new Date().toISOString(), spec: spec(short) },
      { id: 'long', name: long, updatedAt: new Date().toISOString(), spec: spec(long) },
    ],
  }))
  app.on('will-quit', () => app.exit(process.exitCode || 0))
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)
  app.getAppPath = () => root
  app.getVersion = () => require('../package.json').version
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
  app.on('browser-window-created', (_, window) => {
    window.setSize(1140, 800)
    window.webContents.setBackgroundThrottling(false)
    // Keep Chromium painting at the actual viewport size without flashing a
    // native window. A show-then-hide suspends sizing inside srcdoc frames.
    window.show = () => {}
  })

  let releaseRender
  let shortRenders = 0
  const register = ipcMain.handle.bind(ipcMain)
  const pauseLayout = '<script>const originalLayout = Archify.layoutStability.whenStable; ' +
    'Archify.layoutStability.whenStable = () => new Promise((resolve, reject) => {' +
    'window.releaseTestLayout = () => originalLayout().then(resolve, reject); });</script>'
  ipcMain.handle = (channel, handler) => register(channel, channel === 'arch:render' ? async (event, ...args) => {
    if (!args[1].endsWith(':long')) {
      if (args[1].endsWith(':short')) shortRenders++
      return handler(event, ...args)
    }
    await new Promise(resolve => { releaseRender = resolve })
    const rendered = await handler(event, ...args)
    return rendered.html ? { ...rendered, html: rendered.html.replace('</body>', pauseLayout + '</body>') } : rendered
  } : handler)

  let win
  const evaluate = source => win.webContents.executeJavaScript(source, true)
  const until = (source, message) => wait(() => evaluate(source), message)
  const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click(); undefined`)
  const openDiagram = title => evaluate('Array.from(document.querySelectorAll(".sb-arch-row")).find(row=>row.textContent.trim()===' +
    JSON.stringify(title) + ').click()')
  const snapshot = () => evaluate('(' + (() => {
    const body = document.querySelector('.av-body').getBoundingClientRect()
    const frame = document.querySelector('.av-frame')
    return { rect: [body.x, body.y, body.width, body.height], title: frame?.ariaLabel ?? null }
  }).toString() + ')()')
  async function wait(predicate, message) {
    for (const end = Date.now() + 12000; Date.now() < end;) {
      try { if (await predicate()) return } catch {}
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    throw new Error(message)
  }

  import(pathToFileURL(path.join(root, 'out/main/index.js')).href).then(async () => {
    await wait(() => !!(win = BrowserWindow.getAllWindows()[0]), 'No Timber window')
    await until('!!document.querySelector(".tb-view-trigger")', 'Workspace did not load')
    await evaluate('document.querySelector(".tb-view-trigger").click()')
    await until('!!document.querySelector(".tb-view-menu [data-view=architecture]:not(:disabled)")', 'No architecture view')
    await evaluate('document.querySelector(".tb-view-menu [data-view=architecture]").click()')
    await until('document.querySelector(".av-frame")?.ariaLabel === ' + JSON.stringify(short), 'First diagram did not load')
    const first = await snapshot()

    await openDiagram(long)
    await wait(() => !!releaseRender, 'Next diagram did not request rendering')
    assert.deepEqual(await snapshot(), { rect: first.rect, title: null }, 'Selection should immediately hide the previous diagram')
    assert.equal(await evaluate('document.querySelector(".av-canvas")?.getAttribute("aria-busy")'), 'true')
    releaseRender()
    await until('!!document.querySelector(".av-frame-preload")', 'The next diagram was not preloaded')
    const pendingName = await evaluate('window.savedTestPreview = document.querySelector(".av-frame-preload"); window.savedTestPreview.name')
    let pending
    await wait(() => {
      pending = win.webContents.mainFrame.frames.find(frame => frame.name === pendingName)
      return pending?.executeJavaScript('typeof window.releaseTestLayout === "function"')
    }, 'The inner layout did not begin')
    assert.deepEqual(await snapshot(), { rect: first.rect, title: null }, 'An unsettled diagram should not be shown early')
    assert.equal(await evaluate('getComputedStyle(window.savedTestPreview).opacity'), '0')
    await pending.executeJavaScript('window.releaseTestLayout(); undefined')
    await until('document.querySelector(".av-frame")?.ariaLabel === ' + JSON.stringify(long), 'The new diagram was not revealed')
    assert.deepEqual(await snapshot(), { rect: first.rect, title: long }, 'A long title moved the canvas')
    assert.ok(await evaluate('window.savedTestPreview === document.querySelector(".av-frame")'), 'Revealing the canvas reloaded its document')

    await openDiagram(short)
    await until('document.querySelector(".av-frame")?.ariaLabel === ' + JSON.stringify(short), 'Switching back did not reopen the first diagram')
    assert.deepEqual(await snapshot(), first, 'The canvas moved when switching back')
    assert.equal(shortRenders, 1, 'Returning to a recent saved diagram reran Archify')

    const setAppearance = async (name) => {
      await click('.tb-set[title="设置"]')
      const option = `.theme-option[data-theme-id="${name}"]`
      await until(`!!document.querySelector(${JSON.stringify(option)})`, 'App appearance choices did not open')
      await click(option)
      await until(`document.documentElement.dataset.palette === ${JSON.stringify(name)}`, 'Timber did not select the app theme')
      await click('.tb-set[title="返回主界面"]')
      await until('!document.querySelector(".theme-picker")', 'Could not leave appearance settings')
    }
    const canvas = async (selector, scheme) => {
      let frame
      await wait(async () => {
        const name = await evaluate(`(() => {
          const frame = document.querySelector('.architecture-workspace:not([hidden]) .av-frame')
          return frame?.getBoundingClientRect().width ? frame.name : null
        })()`)
        frame = win.webContents.mainFrame.frames.find(candidate => name && candidate.name === name)
        return frame?.executeJavaScript(`innerWidth > 0 && innerHeight > 0 && document.documentElement.dataset.theme === ${JSON.stringify(scheme)} &&
          document.documentElement.dataset.timberTheme === ${JSON.stringify(scheme)} && !!document.querySelector(${JSON.stringify(selector)})`)
      }, `${selector} did not follow Timber's ${scheme} theme`)
      return frame
    }
    const checkSnapshot = async (frame, scheme) => {
      const result = await frame.executeJavaScript(`(() => {
        const root = document.documentElement
        const svg = document.querySelector('.diagram-container > svg')
        Archify.guide.open()
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'T', bubbles: true, cancelable: true }))
        return { scheme: root.dataset.theme, color: getComputedStyle(root).colorScheme, guide: Archify.guide.isOpen(),
          toggle: !!document.querySelector('#btn-theme'), hint: !!document.querySelector('[data-theme-shortcut]'),
          export: !!document.querySelector('#btn-export'), presentation: !!document.querySelector('#btn-present'),
          label: svg.getAttribute('aria-label'), nativeTitle: !!svg.querySelector(':scope > title') }
      })()`)
      assert.deepEqual(result, { scheme, color: scheme, guide: true, toggle: false, hint: false, export: true, presentation: true,
        label: short, nativeTitle: false })
      await frame.executeJavaScript('Archify.guide.close(); undefined')
    }
    const checkGraphHints = async (frame) => {
      const hover = async (selector, label) => {
        const targetQuery = `document.querySelector(${JSON.stringify(selector)})`
        await frame.executeJavaScript(`(() => {
          const target = ${targetQuery}
          const rect = target.getBoundingClientRect()
          target.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse', clientX: rect.x + rect.width / 2, clientY: rect.y + rect.height / 2 }))
        })()`)
        await wait(() => frame.executeJavaScript(`(() => {
          for (let el = ${targetQuery}; el; el = el.parentElement) {
            if (el.getAttribute('title') || el.querySelector(':scope > title')) return false
          }
          const tips = document.querySelectorAll('[role="tooltip"]:not([hidden])')
          return tips.length === 1 && tips[0].textContent === ${JSON.stringify(label)}
        })()`), 'The graph should show a single hint for ' + selector)
        await frame.executeJavaScript(`${targetQuery}.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: document.body }))`)
      }
      // Archify can inject a titled source-evidence badge inside a titled node.
      await frame.executeJavaScript(`(() => {
        const node = document.querySelector('g[data-node-id]')
        const badge = document.createElementNS(node.namespaceURI, 'g')
        const title = document.createElementNS(node.namespaceURI, 'title')
        badge.setAttribute('data-test-source-badge', '')
        title.textContent = '2 sources'
        badge.append(title, node.querySelector('rect').cloneNode(false))
        node.append(badge)
      })()`)
      await hover('[data-test-source-badge] > rect', '2 sources')
      await frame.executeJavaScript("document.querySelector('[data-test-source-badge]').remove(); undefined")
      const edge = '[data-relationship-hit-key][data-relationship-from="module_0"]'
      const edgeTitle = await frame.executeJavaScript(`document.querySelector(${JSON.stringify(edge + ' > title')})?.textContent`)
      assert.ok(edgeTitle?.includes('Module flow'), 'The relationship fixture should expose a hover title')
      await hover(edge + ' .relationship-hit-rail', edgeTitle)
    }
    const waitStage = (active) => until(`(() => {
        const surface = document.querySelector('.app-surface')
        const frame = document.querySelector('.av-frame')
        const bar = document.querySelector('.graph-presentation-bar')
        if (surface.classList.contains('architecture-presenting') !== ${active} || !frame) return false
        const bounds = frame.getBoundingClientRect()
        return ${active} ? !!bar && Math.abs(bounds.width - surface.clientWidth) < 1 &&
          Math.abs(bounds.top - bar.getBoundingClientRect().bottom) < 1 : !bar && bounds.width > 0
      })()`,
      `The graph did not ${active ? 'enter' : 'exit'} presentation`
    )
    const exit = '.graph-presentation-exit'
    const paintedScale = (frame, svg) => frame.executeJavaScript(
      `document.querySelector(${JSON.stringify(svg)})?.getScreenCTM()?.a ?? 0`
    )
    for (const scheme of ['light', 'dark']) {
      await setAppearance(scheme)
      const frame = await canvas('.diagram-container svg', scheme)
      await checkSnapshot(frame, scheme)
      if (scheme === 'dark') {
        await checkGraphHints(frame)
        const previous = await paintedScale(frame, '.diagram-container > svg')
        await frame.executeJavaScript("document.querySelector('#btn-present').click(); undefined")
        await waitStage(true)
        await wait(async () => await paintedScale(frame, '.diagram-container > svg') > previous * 1.05,
          'Fullscreen architecture enlarged the iframe but not the graph')
        await click(exit)
        await waitStage(false)
      }
    }

    await evaluate(`[...document.querySelectorAll('.av-mode button')].find(button => button.textContent.trim() === '对比').click(); undefined`)
    const checkComparison = async (scheme) => {
      const frame = await canvas('.proof-page', scheme)
      assert.equal(await frame.executeJavaScript('!document.querySelector("#theme") && !!document.querySelector("#preset, #export-svg")'), true)
      assert.equal(await frame.executeJavaScript(`(() => {
        const delta = document.querySelector('.canvas[data-view="delta"] > svg')
        const frames = [...document.querySelectorAll('iframe.snapshot-frame')]
        return !!delta.getAttribute('aria-label') && !delta.querySelector(':scope > title') &&
          frames.length === 2 && frames.every(frame => frame.hasAttribute('aria-label') && !frame.hasAttribute('title'))
      })()`), true, 'Comparison canvas and iframe names should not produce hover hints')
      for (const view of ['base', 'head']) {
        await frame.executeJavaScript(`document.querySelector('[data-target="${view}"]').click(); undefined`)
        await assert.doesNotReject(() => wait(async () => {
          for (const nested of frame.frames) {
            if (!await nested.executeJavaScript(`document.documentElement.dataset.theme === ${JSON.stringify(scheme)} &&
              !!document.querySelector('.diagram-container > svg[aria-label]') &&
              !document.querySelector('#btn-theme, [data-theme-shortcut], .diagram-container > svg > title')`)) return false
          }
          return frame.frames.length === 2
        }, `Both comparison snapshots must be app-themed in ${scheme}`))
      }
    }
    await checkComparison('dark')
    await setAppearance('light')
    await checkComparison('light')
    const compare = await canvas('.proof-page', 'light')
    const deltaSvg = '.canvas[data-view="delta"] > svg'
    await compare.executeJavaScript(`document.querySelector('[data-target="delta"]').click(); undefined`)
    const previous = await paintedScale(compare, deltaSvg)
    const compareEntry = await compare.executeJavaScript(`(() => {
      const button = document.querySelector('#btn-present')
      return button && { visible: !!button.getClientRects().length, label: button.querySelector('span')?.textContent }
    })()`)
    assert.ok(compareEntry?.visible && compareEntry.label === '全屏', 'No fullscreen button in architecture comparison: ' + JSON.stringify(compareEntry))
    await compare.executeJavaScript("document.querySelector('#btn-present').click(); undefined")
    await waitStage(true)
    await wait(async () => await paintedScale(compare, deltaSvg) > previous * 1.05,
      'Fullscreen comparison did not scale the actual delta SVG')
    await compare.executeJavaScript(`document.querySelector('[data-target="base"]').click(); undefined`)
    await wait(async () => {
      const states = await Promise.all(compare.frames.map(frame =>
        frame.executeJavaScript("document.documentElement.dataset.present === 'true'")))
      return states.length === 2 && states.every(Boolean)
    }, 'The before/after graphs did not follow comparison fullscreen')
    await click(exit)
    await waitStage(false)
    assert.equal(await compare.executeJavaScript(`!document.querySelector('.canvas[data-view="base"]').hidden`), true,
      'Exiting fullscreen reset the selected comparison tab')
    // Escape from the nested snapshot still exits the outer comparison.
    await compare.executeJavaScript("document.querySelector('#btn-present').click(); undefined")
    await waitStage(true)
    await wait(async () => {
      for (const frame of compare.frames) {
        if (await frame.executeJavaScript("innerWidth > 0 && document.documentElement.dataset.present === 'true'")) {
          await frame.executeJavaScript(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); undefined`)
          return true
        }
      }
      return false
    }, 'The visible Before graph did not fill the presentation')
    await waitStage(false)
    console.log('PASS: single architecture hints, immediate selection, cached repeat renders, shared themes, fullscreen and scaled architecture/Delta graphs')
  }).then(() => app.quit(), error => { console.error(error.stack); process.exitCode = 1; app.quit() })
}
