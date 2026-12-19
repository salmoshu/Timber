// Exercises the official UA viewer in Timber using an isolated Git project.
const assert = require('node:assert/strict')
const { execFileSync, spawnSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const { createServer } = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const root = path.resolve(__dirname, '..')

if (!process.versions.electron || process.env.ELECTRON_RUN_AS_NODE) {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const host = spawnSync(require('electron'), [__filename], {
    cwd: root, env, windowsHide: true, stdio: 'inherit', timeout: 220_000
  })
  if (host.error) console.error(host.error)
  process.exitCode = host.status ?? 1
} else {
  const { app, BrowserWindow, protocol } = require('electron')
  // This CJS harness dynamically imports the production entry after ready.
  // Register before ready as the real, static entry point does on startup.
  protocol.registerSchemesAsPrivileged([{
    scheme: 'timber-ua',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true }
  }])
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'timber-ua-smoke-'))
  const folder = path.join(temp, 'source')
  const profile = path.join(temp, 'profile')
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=UA Smoke', '-c', 'user.email=smoke@example.test',
    '-c', 'commit.gpgSign=false', '-c', 'core.autocrlf=false', ...args
  ], { cwd: folder, windowsHide: true, encoding: 'utf8' }).trim()
  const put = (rel, text) => {
    const name = path.join(folder, rel)
    fs.mkdirSync(path.dirname(name), { recursive: true })
    fs.writeFileSync(name, text, 'utf8')
  }
  const commit = label => { git('add', '.'); git('commit', '-qm', label); return git('rev-parse', 'HEAD') }
  const sourceFile = 'src/接收机 & 历元.c'
  const flowFile = 'src/flow.c'
  const neighborFile = 'src/pipeline.c'
  const untrackedFile = 'src/worktree-only.c'
  const graphFile = '.ua/knowledge-graph.json'
  const domainFile = '.ua/domain-graph.json'
  const lessonFile = '.ua/code-lessons.json'
  const original = 'void inputobs(void) { /* analysis-version */ }\n'
  const flowSource = 'int align_epochs(void) { return 1; }\n'
  const dirty = 'void inputobs(void) { /* dirty-worktree */ }\n'
  const fileId = 'file:' + sourceFile
  const symbolId = 'function:' + sourceFile + ':inputobs'
  const neighborId = 'file:' + neighborFile
  const sectionTitle = '匹配接收机输入'
  const sectionText = '从接收机队列读取当前历元。'
  const sessionModel = 'ua-sidebar-session-model'
  let modelDomainName = '定位业务测试'
  let holdModelResponse = false
  let closedModelResponses = 0
  const modelRequests = []
  const modelServer = createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/v1/models') {
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: [{ id: sessionModel }] }))
      return
    }
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404).end()
      return
    }
    let body = ''
    request.setEncoding('utf8')
    request.on('data', chunk => { body += chunk })
    request.on('end', () => {
      modelRequests.push(JSON.parse(body))
      if (holdModelResponse) {
        response.once('close', () => closedModelResponses++)
        return
      }
      const content = modelDomainName ? JSON.stringify({ domains: [{
        name: modelDomainName, summary: '处理定位观测', flows: [{
          name: '历元处理测试', summary: '读入并处理历元', steps: [
            { name: '读取历元测试', summary: '读取接收机观测', source: 1 }
          ]
        }]
      }] }) : '{"domains":[]}'
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content } }] }))
    })
  })
  const startModel = () => new Promise((resolve, reject) => {
    modelServer.once('error', reject)
    modelServer.listen(0, '127.0.0.1', resolve)
  })
  fs.mkdirSync(folder)
  git('init', '-qb', 'main')
  put(sourceFile, original)
  const analyzedSourceTime = fs.statSync(path.join(folder, sourceFile)).mtime
  put(flowFile, flowSource)
  put(neighborFile, 'int process_epoch(void) { return 1; }\n')
  put('not-on-graph.txt', 'must not be readable through the viewer\n')
  const analysisCommit = commit('Analysis input')
  git('tag', 'without-graph', analysisCommit)
  const project = name => ({ name, languages: ['c'], frameworks: [], description: 'Pinned fixture', gitCommitHash: analysisCommit, analyzedAt: new Date().toISOString() })
  const graph = name => JSON.stringify({
    version: '1.0.0',
    project: project(name),
    nodes: [
      { id: fileId, type: 'file', name: 'epoch.c', filePath: sourceFile, summary: '历元文件', complexity: 'simple', tags: ['GNSS'] },
      { id: symbolId, type: 'function', name: 'inputobs', filePath: sourceFile, lineRange: [1, 1], summary: '配对接收机观测', complexity: 'simple', tags: ['GNSS'] },
      { id: neighborId, type: 'file', name: 'pipeline.c', filePath: neighborFile, summary: '历元流水线', complexity: 'simple', tags: ['GNSS'] }
    ],
    edges: [
      { source: fileId, target: symbolId, type: 'contains', direction: 'forward', weight: 1 },
      { source: neighborId, target: fileId, type: 'imports', direction: 'forward', weight: 1 }
    ],
    layers: [{ id: 'layer:obs', name: '观测输入', description: '历元对齐', nodeIds: [fileId, symbolId, neighborId] }],
    tour: [{ order: 1, title: '配对观测导览', description: '观察接收机历元处理入口。', nodeIds: [symbolId] }]
  })
  put(graphFile, graph('UA Smoke Graph'))
  const diagramNode = (id, type, name, extra) => ({ id, type, name, summary: name, complexity: 'simple', tags: ['GNSS'], ...extra })
  const importedDomain = JSON.stringify({
    version: '1.0.0', kind: 'domain', project: project('UA Domain Fixture'),
    nodes: [
      diagramNode('domain:observations', 'domain', '观测业务'),
      diagramNode('flow:align', 'flow', '配对流程'),
      diagramNode('step:align', 'step', '对齐历元', { filePath: flowFile, lineRange: [1, 1] })
    ],
    edges: [
      { source: 'domain:observations', target: 'flow:align', type: 'contains_flow', direction: 'forward', weight: 1 },
      { source: 'flow:align', target: 'step:align', type: 'flow_step', direction: 'forward', weight: 1 }
    ],
    layers: [], tour: []
  })
  put(domainFile, importedDomain)
  put(lessonFile, JSON.stringify({
    version: 1, generatedAt: new Date().toISOString(), files: {
      [sourceFile]: {
        overview: '说明配对接收机观测的入口。',
        sourceSha256: createHash('sha256').update(original).digest('hex'),
        sections: [{ title: sectionTitle, explanation: sectionText, lineRange: [1, 1], tourOrder: 1 }]
      }
    }
  }))
  put('.ua/config.json', JSON.stringify({ outputLanguage: 'zh' }))
  commit('Record graph')
  put(sourceFile, 'void inputobs(void) { /* later-commit */ }\n')
  const artifactCommit = commit('Newer source, same graph')
  put(sourceFile, original)
  // This legacy graph records only the analysis timestamp. Restore the analyzed
  // file's mtime as well as its bytes so slow Git commits cannot make it stale.
  fs.utimesSync(path.join(folder, sourceFile), analyzedSourceTime, analyzedSourceTime)
  fs.mkdirSync(path.join(profile, 'sidecar-data'), { recursive: true })
  fs.writeFileSync(path.join(profile, 'sidecar-data/projects.json'), JSON.stringify({ projects: [
    { id: 'ua-smoke', name: 'UA fixture', path: folder, docCount: 0, addedAt: new Date().toISOString() }
  ] }))

  app.setPath('userData', profile)
  app.setPath('sessionData', profile)
  app.getAppPath = () => root
  app.getVersion = () => require('../package.json').version
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
  app.on('will-quit', () => { modelServer.close(); app.exit(process.exitCode || 0) })
  app.on('browser-window-created', (_event, win) => {
    win.webContents.setBackgroundThrottling(false)
    // Keep the hidden surface painting across reloads, as in the app smoke.
    win.maximize = () => {}
    win.show = () => {}
  })

  async function wait(test, message, timeout = 17_000) {
    let error
    for (const deadline = Date.now() + timeout; Date.now() < deadline;) {
      try { const value = await test(); if (value) return value } catch (err) { error = err }
      await new Promise(resolve => setTimeout(resolve, 80))
    }
    throw new Error(message + (error ? ': ' + error.message : ''))
  }

  async function test() {
    const win = await wait(() => BrowserWindow.getAllWindows()[0], 'No Timber window')
    const run = code => win.webContents.executeJavaScript(code)
    const click = selector => run(`document.querySelector(${JSON.stringify(selector)}).click(); undefined`)
    const reload = () => new Promise(resolve => {
      win.webContents.once('did-finish-load', resolve)
      win.webContents.reload()
    })
    await wait(() => run('!!document.querySelector(".tb-view-trigger")'), 'No workspace trigger')
    const modelSettings = {
      aiAgent: { agent: 'api' },
      ai: { baseUrl: `http://127.0.0.1:${modelServer.address().port}/v1`, apiKey: 'test-only', model: 'fake-domain-model' }
    }
    await run(`localStorage.setItem('timber-settings', ${JSON.stringify(JSON.stringify(modelSettings))}); undefined`)
    const uaButton = '[...document.querySelectorAll(".av-toolbar .av-mode button:not(:disabled)")].find(b => b.textContent.trim() === "UA 图谱")'
    const openUA = async () => {
      await wait(() => run('!!document.querySelector(".tb-view-trigger")'), 'No workspace trigger after reloading preferences')
      await click('.tb-view-trigger')
      await wait(() => run('!!document.querySelector(".tb-view-menu [data-view=architecture]:not(:disabled)")'), 'No architecture workspace')
      await click('.tb-view-menu [data-view=architecture]')
      await wait(() => run('!!(' + uaButton + ')'), 'No UA toolbar mode')
      await run(uaButton + '.click(); undefined')
      await wait(async () => {
        const state = await run(`({ ready: !!document.querySelector('.ua-viewer-frame'),
          message: document.querySelector('.ua-viewer-state')?.textContent })`)
        if (!state.ready && state.message) throw new Error(state.message)
        return state.ready
      }, 'UA did not open the workspace graph')
      assert.equal(await run('!!document.querySelector(".ua-viewer-frame[aria-label]:not([title])")'), true,
        'The UA frame should have an accessible name without a hover hint')
      assert.equal(await run('!!document.querySelector(\'select[aria-label="图谱来源"], select[aria-label="Git 版本"]\')'), false)
    }
    await reload()
    // The Viewer mounts onboarding in its desktop layout. Allow for native
    // bounds being smaller than the requested canvas on a virtual display.
    const normalZoom = win.webContents.getZoomFactor()
    const normalSize = win.getContentSize()
    const setDesktopWidth = async width => {
      win.setContentSize(width, normalSize[1])
      win.webContents.setZoomFactor(Math.min(normalZoom, win.getContentSize()[0] / width))
      await wait(() => run(`innerWidth >= ${width - 20}`), 'The UA desktop viewport was not applied')
    }
    await setDesktopWidth(1580)
    await openUA()
    const readFrame = async (name, excludeOrigin) => {
      let last
      try {
        return await wait(async () => {
          // Flush responsive iframe sizing in the hidden Electron test window.
          const width = await run(`document.querySelector('.ua-viewer-frame')?.getBoundingClientRect().width`)
          last = { frameWidth: width }
          for (const child of win.webContents.mainFrame.frames.filter(f => f.url.startsWith('timber-ua://') && new URL(f.url).host !== excludeOrigin)) {
            const state = await child.executeJavaScript(`({ width: innerWidth, state: document.readyState,
              flow: !!document.querySelector('.react-flow'), text: document.body?.innerText.slice(0, 260) ?? '',
              matches: !!document.body?.innerText.includes(${JSON.stringify(name)}) })`)
            last = { frameWidth: width, ...state }
            if (state.flow && state.matches) return child
          }
        }, 'Official viewer did not render ' + name, 40_000)
      } catch (error) {
        throw new Error(`${error.message}: ${JSON.stringify(last)}`, { cause: error })
      }
    }
    const readContext = child => child.executeJavaScript(`(async () => {
      const token = location.hostname
      const graph = await fetch('/knowledge-graph.json?token=' + token).then(r => r.json())
      const source = await fetch('/file-content.json?' + new URLSearchParams({token, path: ${JSON.stringify(sourceFile)}})).then(r => r.json())
      const outside = await fetch('/file-content.json?' + new URLSearchParams({token, path:'not-on-graph.txt'}))
      const noToken = await fetch('/knowledge-graph.json')
      const config = await fetch('/config.json?token=' + token).then(r => r.json())
      return { graph:graph.project.name, analysisCommit:graph.project.gitCommitHash, source:source.content,
        outside:outside.status, noToken:noToken.status, locale:config.outputLanguage,
        timber:typeof window.timber, path:source.path }
    })()`)
    const extras = child => child.executeJavaScript(`(async () => {
      const token = location.hostname
      const read = name => fetch('/' + name + '.json?token=' + token).then(r => r.ok ? r.json() : r.status)
      const [domain, diff, lessons, flow, noToken] = await Promise.all([
        read('domain-graph'), read('diff-overlay'), read('code-lessons'),
        fetch('/file-content.json?' + new URLSearchParams({token, path: ${JSON.stringify(flowFile)}}))
          .then(r => r.ok ? r.json() : r.status), fetch('/diff-overlay.json').then(r => r.status)
      ])
      return { domain, diff, lesson: lessons.files?.[${JSON.stringify(sourceFile)}] ?? lessons, flow, noToken }
    })()`)
    const assertDiff = (diff, files) => {
      assert.deepEqual(diff.changedFiles, files)
      assert.deepEqual(diff.changedNodeIds, [fileId, symbolId])
      assert.deepEqual(diff.affectedNodeIds, [neighborId])
    }
    const firstFrame = await readFrame('UA Smoke Graph')
    const welcomeDialog = '[aria-labelledby="ua-onboarding-title"]'
    const showsWelcome = child => child.executeJavaScript(`!!document.querySelector(${JSON.stringify(welcomeDialog)})`)
    const pressEscape = child => child.executeJavaScript(`document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); undefined`)
    assert.equal(await run(`localStorage.getItem('timber-ua-welcome-dismissed-v1')`), null, 'The fixture did not start with a fresh welcome preference')
    try {
      await wait(() => showsWelcome(firstFrame), 'A fresh Timber profile did not show the UA welcome')
    } catch (error) {
      const state = await firstFrame.executeJavaScript(`({ width: innerWidth, onboard: new URLSearchParams(location.search).get('onboard'),
        stored: localStorage.getItem('ua-onboarding-dismissed-v1'), dialogs: [...document.querySelectorAll('[role="dialog"]')].map(el => el.getAttribute('aria-labelledby')),
        assets: performance.getEntriesByType('resource').filter(entry => entry.name.includes('OnboardingOverlay')).map(entry => entry.responseStatus) })`)
      throw new Error(`${error.message}: ${JSON.stringify(state)}`, { cause: error })
    }
    const oldOrigin = new URL(firstFrame.url).host
    await pressEscape(firstFrame)
    await wait(async () => !await showsWelcome(firstFrame), 'Escape did not close the welcome in this graph')
    await click('.av-toolbar .av-refresh')
    const secondFrame = await readFrame('UA Smoke Graph', oldOrigin)
    await wait(() => showsWelcome(secondFrame), 'A temporary close incorrectly changed the profile preference')
    const secondOrigin = new URL(secondFrame.url).host
    await secondFrame.executeJavaScript(`[...document.querySelectorAll(${JSON.stringify(welcomeDialog + ' button')})]
      .find(b => b.textContent.trim() === '不再显示').click(); undefined`)
    await wait(() => run(`localStorage.getItem('timber-ua-welcome-dismissed-v1') === '1'`), 'The Viewer did not persist the explicit dismissal in Timber')
    await wait(async () => !await showsWelcome(secondFrame), 'The welcome did not close after choosing 不再显示')
    assert.equal(new URL(secondFrame.url).host, secondOrigin, 'Dismissing the welcome reloaded the current graph')
    await reload()
    await openUA()
    const frame = await readFrame('UA Smoke Graph', secondOrigin)
    const graphInfo = '.ua-graph-status'
    const assertNoWelcome = async child => {
      assert.equal(new URL(child.url).searchParams.get('onboard'), 'off', 'New UA sessions did not honor the Timber profile preference')
      assert.equal(await showsWelcome(child), false, 'The welcome returned in a new graph')
    }
    await assertNoWelcome(frame)
    const tools = '[data-timber-ua-tools]'
    const inspector = '[data-timber-ua-inspector]'
    await wait(() => frame.executeJavaScript(`!!document.querySelector('${tools}')`), 'No compact UA menu')
    const toolButton = `document.querySelector('${tools} > button')`
    const toolHint = await frame.executeJavaScript(`${toolButton}.getAttribute('title')`)
    assert.ok(toolHint, 'The UA tools button lost its hint')
    await frame.executeJavaScript(`${toolButton}.querySelector('svg')
      .dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }))`)
    await wait(() => frame.executeJavaScript(`(() => {
      const tips = document.querySelectorAll('[role="tooltip"]:not([hidden])')
      return tips.length === 1 && tips[0].textContent === ${JSON.stringify(toolHint)} && ${toolButton}.getAttribute('title') === ''
    })()`), 'The UA tools button should show only Timber’s hint')
    await frame.executeJavaScript(`${toolButton}.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: document.body }))`)
    assert.equal(await frame.executeJavaScript(`getComputedStyle(document.querySelector('.react-flow')).borderRadius`), '0px')
    assert.equal(await frame.executeJavaScript(`document.querySelector('#timber-ua-tools').hidden`), true)
    await frame.executeJavaScript(`document.querySelector('${tools} > button').click(); undefined`)
    assert.equal(await frame.executeJavaScript(`document.querySelectorAll('#timber-ua-tools button').length`), 4)
    assert.equal(await frame.executeJavaScript(`[...document.querySelectorAll('#timber-ua-tools button')].every(button => {
      const box = button.getBoundingClientRect()
      return button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
    })`), true, 'The search row must not intercept the compact menu actions')
    await frame.executeJavaScript(`document.querySelector('.timber-ua-filter button').click(); undefined`)
    await wait(() => frame.executeJavaScript(`!!document.querySelector('.timber-ua-filter .absolute')`), 'Tools menu did not open the native filter')
    await pressEscape(frame)
    await pressEscape(frame)
    await wait(() => frame.executeJavaScript(`document.querySelector('#timber-ua-tools').hidden`), 'UA tools menu did not close')
    const panel = state => frame.executeJavaScript(`document.querySelector('#timber-ua-inspector').hidden === ${state}`)
    await frame.executeJavaScript(`document.querySelector('${inspector} button').click(); undefined`)
    await wait(() => panel(true), 'Could not collapse the information and files sidebar')
    await frame.executeJavaScript(`document.querySelector('${inspector} button').click(); undefined`)
    await wait(() => panel(false), 'Could not restore the information and files sidebar')
    // The remaining assertions also exercise desktop controls on a single row.
    await setDesktopWidth(Math.max(normalSize[0], 1440))
    const structuralCard = '.react-flow__node-layer-cluster > div'
    const domainCard = '.react-flow [data-id="domain:observations"] > div'
    const flowCard = '.react-flow [data-id="flow:align"] > div'
    const palettes = {
      light: { scheme: 'light', panel: '#ffffff', accent: '#1947ca', text: '#18181b', canvas: 'rgb(255, 255, 255)' },
      dark: { scheme: 'dark', panel: '#19191c', accent: '#9bb3ff', text: '#f0f0f2', canvas: 'rgb(25, 25, 28)' },
      nord: { scheme: 'dark', panel: '#3b4252', accent: '#81a1c1', text: '#d8dee9', canvas: 'rgb(59, 66, 82)' }
    }
    const assertAppearance = async (child, palette, card = structuralCard) => {
      const expected = palettes[palette]
      let seen
      try {
        await wait(async () => {
          seen = await child.executeJavaScript(`(() => {
            const root = document.documentElement
            const canvas = document.querySelector('.react-flow__background')
            const node = document.querySelector(${JSON.stringify(card)})
            return {
              scheme: root.dataset.timberAppearance,
              colorScheme: getComputedStyle(root).colorScheme,
              panel: root.style.getPropertyValue('--timber-panel').trim(),
              accent: root.style.getPropertyValue('--timber-accent').trim(),
              text: root.style.getPropertyValue('--timber-text').trim(),
              canvas: canvas && getComputedStyle(canvas).backgroundColor,
              radius: node && getComputedStyle(node).borderRadius
            }
          })()`)
          return Object.entries(expected).every(([key, value]) => seen[key] === value)
            && seen.colorScheme === expected.scheme && seen.radius === '6px'
        }, `UA Viewer did not use the ${palette} architecture appearance`)
      } catch (error) {
        throw new Error(`${error.message}: ${JSON.stringify(seen)}`, { cause: error })
      }
    }
    const pinnedViewerUrl = frame.url
    const themeSentinel = 'preserve-open-ua-document'
    await frame.executeJavaScript(`window.__timberUaSmokeDocument = ${JSON.stringify(themeSentinel)}; undefined`)
    const switchAppearance = async (palette, card) => {
      await run('document.querySelector(\'.tb-set[title="设置"]\').click(); undefined')
      await wait(() => run('!!document.querySelector(".theme-picker")'), 'Appearance settings did not open')
      const option = JSON.stringify(`.theme-option[data-theme-id="${palette}"]`)
      await wait(() => run(`!!document.querySelector(${option})`), `Theme option ${palette} is unavailable`)
      await run(`document.querySelector(${option}).click(); undefined`)
      await wait(() => run(`document.documentElement.dataset.palette === ${JSON.stringify(palette)}`), `Timber palette did not change to ${palette}`)
      await run('document.querySelector(\'.tb-set[title="返回主界面"]\').click(); undefined')
      await wait(() => run('!document.querySelector(".theme-picker") && !!document.querySelector(".ua-viewer-frame")'), 'Could not return to UA Viewer from Settings')
      assert.equal(frame.url, pinnedViewerUrl, 'Changing appearance opened a different UA session')
      assert.equal(await frame.executeJavaScript('window.__timberUaSmokeDocument'), themeSentinel, 'Changing appearance reloaded the open UA document')
      await assertAppearance(frame, palette, card)
    }
    await assertAppearance(frame, 'light')
    await switchAppearance('dark', structuralCard)
    const fullScreen = '.ua-viewer-presentation'
    const exitButton = '.graph-presentation-exit'
    const visibleChrome = () => run(`['.titlebar', '.project-sidebar', '.architecture-sidebar', '.av-toolbar', '.ua-domain-bar', '.ua-viewer-hint']
      .map(selector => !!document.querySelector(selector)?.getClientRects().length)`)
    const waitStage = active => wait(() => run(`document.querySelector('.app-surface').classList.contains('architecture-presenting') === ${active}`),
      'UA fullscreen did not synchronize with the architecture presentation stage')
    const viewport = (child) => child.executeJavaScript('window.__timberUAFlow?.getViewport()')
    const sameViewport = (a, b) => a && b && ['x', 'y', 'zoom'].every(key => Math.abs(a[key] - b[key]) < .01)
    const enterStage = async (child) => {
      const chrome = await visibleChrome()
      let previous
      const originalViewport = await wait(async () => {
        const current = await viewport(child)
        const stable = sameViewport(current, previous)
        previous = current
        return stable && current
      }, 'UA did not settle on a viewport for fullscreen')
      await click(fullScreen)
      await waitStage(true)
      assert.deepEqual(await visibleChrome(), chrome.map(() => false), 'Chrome remained visible in UA fullscreen')
      assert.equal(await run(`(() => {
        const app = document.querySelector('.app-surface').getBoundingClientRect()
        const graph = document.querySelector('.ua-viewer-frame').getBoundingClientRect()
        const bar = document.querySelector('.graph-presentation-bar')
        const barBounds = bar.getBoundingClientRect()
        const exit = bar.querySelector('.graph-presentation-exit')
        return Math.abs(app.x - graph.x) < 1 && Math.abs(app.width - graph.width) < 1 &&
          Math.abs(app.bottom - graph.bottom) < 1 && Math.abs(barBounds.bottom - graph.y) < 1 &&
          !!exit?.getClientRects().length && exit.textContent.includes('退出全屏')
      })()`), true, 'UA did not fill the app surface or keep an exit button')
      await wait(async () => (await viewport(child))?.zoom > originalViewport.zoom + .01,
        'UA fullscreen only resized the iframe, not the actual graph')
      return { chrome, originalViewport }
    }
    const assertExit = async chrome => {
      await waitStage(false)
      assert.deepEqual(await visibleChrome(), chrome, 'Exiting UA fullscreen changed the original sidebar state')
    }
    const assertViewportRestored = async (child, original) => {
      let normal
      try {
        await wait(async () => {
          normal = await viewport(child)
          return sameViewport(normal, original)
        }, 'Exiting fullscreen did not restore the original graph viewport')
      } catch (error) {
        throw new Error(`${error.message}: expected ${JSON.stringify(original)}, got ${JSON.stringify(normal)}`, { cause: error })
      }
    }
    const structuralStage = await enterStage(frame)
    const filterOpen = () => frame.executeJavaScript(`import(new URL('/assets/index-BEsMWgjw.js', location.href).href).then(({ u }) => u.getState().filterPanelOpen)`)
    await frame.executeJavaScript(`document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', bubbles: true })); undefined`)
    await wait(filterOpen, 'UA lost its filter shortcut in fullscreen')
    await pressEscape(frame)
    await wait(async () => !await filterOpen(), 'Escape could not close the UA filter in fullscreen')
    await waitStage(true)
    await pressEscape(frame)
    await assertExit(structuralStage.chrome)
    await assertViewportRestored(frame, structuralStage.originalViewport)
    assert.equal(frame.url, pinnedViewerUrl, 'Entering fullscreen replaced the structural session')
    assert.equal(await frame.executeJavaScript('window.__timberUaSmokeDocument'), themeSentinel, 'Fullscreen reloaded the structural graph')
    assert.equal(await run(`!!document.querySelector('[data-ua-domain-action="configure"]')`), true,
      'The workspace should offer business graph generation')
    assert.equal(await frame.executeJavaScript(
      `fetch('/staleness.json?token=' + location.hostname).then(r => r.json()).then(s => s.comparison)`
    ), 'workspace', 'UA should check the working tree rather than the Git artifact')
    const pinnedContext = {
      graph: 'UA Smoke Graph', analysisCommit, source: original,
      outside: 404, noToken: 403, locale: 'zh', timber: 'undefined', path: sourceFile
    }
    assert.deepEqual(await readContext(frame), pinnedContext)
    const pinnedExtras = await extras(frame)
    assert.equal(pinnedExtras.domain.project.name, 'UA Domain Fixture')
    assert.equal(pinnedExtras.flow.content, flowSource)
    assert.equal(pinnedExtras.noToken, 403)
    assertDiff(pinnedExtras.diff, [sourceFile])
    assert.deepEqual(pinnedExtras.lesson.sections, [], 'A workspace lesson should not claim an immutable line anchor')
    assert.ok(pinnedExtras.lesson.overview.includes(sectionText), 'A workspace lesson lost its explanation')
    const labels = await run(`document.querySelector('${graphInfo}')?.innerText`)
    assert.equal(labels.trim(), '重新分析结构图')
    const frameText = await frame.executeJavaScript('document.body.innerText')
    assert.match(frameText, /观测输入/)
    assert.match(frameText, /学习/)
    const learning = `[...document.querySelectorAll('button')].find(b => b.textContent.trim() === '学习' && !b.disabled)`
    await wait(() => frame.executeJavaScript(`!!(${learning})`), 'UA learning role was not ready')
    await frame.executeJavaScript(`${learning}.click(); undefined`)
    // In a narrow iframe the official viewer puts the learning panel behind
    // its Info tab instead of rendering it beside the graph.
    await frame.executeJavaScript(`
      [...document.querySelectorAll('nav button')].find(
        b => b.textContent.trim() === '信息' && b.getClientRects().length > 0)?.click()
      undefined
    `)
    try {
      await wait(() => frame.executeJavaScript(`document.body.innerText.includes('配对观测导览')`), 'UA tour did not render')
    } catch (error) {
      console.error('UA viewer state:', await frame.executeJavaScript('document.body.innerText.slice(0, 1000)'))
      throw error
    }

    const visibleButton = (label, selector = 'button') => `[...document.querySelectorAll(${JSON.stringify(selector)})].find(
      b => !b.disabled && b.getClientRects().length > 0 && getComputedStyle(b).visibility === 'visible' &&
           b.textContent.trim() === ${JSON.stringify(label)})`
    const clickViewerButton = async (child, label, selector) => {
      const query = visibleButton(label, selector)
      await wait(() => child.executeJavaScript(`!!(${query})`), `UA button missing: ${label}`)
      await child.executeJavaScript(`(${query}).click(); undefined`)
    }
    const toggleMenu = (child, label) => child.executeJavaScript(`
      document.querySelector('button[aria-label="${label} menu"]')?.click(); undefined
    `)
    await frame.executeJavaScript(`(${visibleButton('图谱', 'nav button')})?.click(); undefined`)
    await toggleMenu(frame, 'Open')
    await clickViewerButton(frame, 'Diff ON', 'button[title="隐藏差异覆盖"]')
    await clickViewerButton(frame, 'Diff OFF', 'button[title="显示差异覆盖"]')
    await clickViewerButton(frame, '领域')
    await toggleMenu(frame, 'Close')
    await wait(() => frame.executeJavaScript(`
      !!document.querySelector('.react-flow [data-id="domain:observations"]')
    `), 'UA business domain did not render')
    await assertAppearance(frame, 'dark', domainCard)
    await frame.executeJavaScript(`
      document.querySelector('.react-flow [data-id="domain:observations"] > div')
        .dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); undefined
    `)
    await wait(() => frame.executeJavaScript(`
      !!document.querySelector('.react-flow [data-id="flow:align"]') &&
      !!document.querySelector('.react-flow [data-id="step:align"]')
    `), 'UA business flow and step did not render')
    const flowHasSVG = await frame.executeJavaScript(`!!document.querySelector('.react-flow__edge-path')`)
    // Keep the user in the expanded business flow while Settings is open.
    await switchAppearance('nord', flowCard)
    await switchAppearance('light', flowCard)
    await wait(() => frame.executeJavaScript(`(() => {
      let edge = document.querySelector('.react-flow__edge-path')
      let probe
      if (!edge) {
        if (${flowHasSVG}) return false
        // React Flow can omit the SVG in the hidden test window. Check the
        // embedded stylesheet against the same SVG element and class.
        const ns = 'http://www.w3.org/2000/svg'
        probe = document.createElementNS(ns, 'svg')
        probe.style.display = 'none'
        edge = document.createElementNS(ns, 'path')
        edge.setAttribute('class', 'react-flow__edge-path')
        probe.append(edge)
        document.querySelector('.react-flow').append(probe)
      }
      const style = getComputedStyle(edge)
      const matches = style.strokeLinecap === 'round' && style.strokeLinejoin === 'round'
      probe?.remove()
      return matches
    })()`), 'UA business connections did not use the architecture stroke shape')
    await toggleMenu(frame, 'Open')
    await clickViewerButton(frame, '结构')
    await toggleMenu(frame, 'Close')
    // Desktop also has a graph-detail button named 文件. Use the file tab.
    await clickViewerButton(frame, '文件', 'nav button, button.tracking-wider:not([title])')
    const sourceFolder = `document.querySelector('button[title="src"]')`
    await wait(() => frame.executeJavaScript(`!!(${sourceFolder}) && getComputedStyle(${sourceFolder}).visibility === 'visible'`),
      'UA file explorer did not show the source folder')
    await frame.executeJavaScript(`${sourceFolder}.click(); undefined`)
    const sourceButton = `[...document.querySelectorAll('button[title]')].find(b => b.title === ${JSON.stringify(sourceFile + ' - double-click to open')})`
    await wait(() => frame.executeJavaScript(`!!(${sourceButton})`), 'UA file explorer did not show the test source')
    await frame.executeJavaScript(`
      (${sourceButton}).dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); undefined
    `)
    await wait(() => frame.executeJavaScript(`
      !!document.querySelector('button[aria-label="关闭代码查看器"], button[aria-label="关闭展开的代码查看器"]')
    `), 'UA file viewer did not open')
    const showLesson = visibleButton('显示课程')
    await wait(() => frame.executeJavaScript(`
      !!(${showLesson}) || document.body.innerText.includes(${JSON.stringify(sectionTitle)})
    `), 'UA file viewer did not offer its lesson')
    await frame.executeJavaScript(`(${showLesson})?.click(); undefined`)
    await wait(() => frame.executeJavaScript(`document.body.innerText.includes(${JSON.stringify(sectionText)})`),
      'UA workspace lesson did not show the explanation')

    await wait(() => run("!!document.querySelector('.av-ua-toolbar .graph-knowledge-action')"), 'Opening UA source did not offer a knowledge lookup')
    await click('.av-ua-toolbar .graph-knowledge-action')
    await wait(() => run(`document.querySelector('.kb:not([hidden]) .kb-graph-title strong')?.title === ${JSON.stringify(sourceFile)} &&
      document.querySelector('.kb-graph-context')?.textContent.includes('当前工作区')`), 'UA lookup did not carry the selected workspace path')

    put(sourceFile, dirty)
    put(untrackedFile, 'int local_only(void) { return 1; }\n')
    put(graphFile, graph('UA Workspace Graph'))
    await click('.av-toolbar .av-refresh')
    const workspace = await readFrame('UA Workspace Graph')
    await assertNoWelcome(workspace)
    assert.deepEqual(await readContext(workspace), { ...pinnedContext, graph: 'UA Workspace Graph', source: dirty })
    const liveExtras = await extras(workspace)
    assert.equal(liveExtras.domain.project.name, 'UA Domain Fixture')
    assertDiff(liveExtras.diff, [untrackedFile, sourceFile])
    assert.ok(liveExtras.lesson.overview.includes(sectionText), 'Unverified lesson lost its text')
    assert.deepEqual(liveExtras.lesson.sections, [], 'Dirty source kept an unverified lesson jump')
    const toolbarLayout = await run(`(() => {
      const toolbar = document.querySelector('.av-ua-toolbar')
      const action = toolbar?.querySelector('.ua-viewer-reanalyze')
      const graph = toolbar?.querySelector('[data-ua-view="structural"]')
      const center = element => { const bounds = element.getBoundingClientRect(); return bounds.top + bounds.height / 2 }
      return {
        rowDelta: action && graph ? Math.abs(center(action) - center(graph)) : null,
        width: toolbar?.clientWidth,
        extraRow: !!document.querySelector('.ua-viewer-meta, .ua-viewer-hint')
      }
    })()`)
    assert.ok(toolbarLayout.rowDelta !== null && toolbarLayout.rowDelta < 3 && !toolbarLayout.extraRow,
      'Reanalysis and graph controls must share a row, without a persistent note: ' + JSON.stringify(toolbarLayout))
    const workspaceDetails = await run(`document.querySelector('${graphInfo}')?.title`)
    assert.match(workspaceDetails, /knowledge-graph\.json/)
    assert.match(workspaceDetails, /2 个文件有变更/)
    assert.equal(await run(`![...document.querySelectorAll('.av-toolbar option')].some(o => o.value === 'refs/tags/without-graph')`), true,
      'Git refs should not be shown in workspace mode')
    assert.equal(await workspace.executeJavaScript(
      `fetch('/staleness.json?token=' + location.hostname).then(r => r.json()).then(s => s.comparison === 'workspace' && !s.graphs.knowledge)`
    ), true, 'Live mode should not claim Git freshness')
    const freshnessWarning = await workspace.executeJavaScript(`(async () => {
      const original = window.fetch
      let completed
      const refreshed = new Promise(resolve => { completed = resolve })
      window.fetch = (...args) => {
        const request = original(...args)
        if (String(args[0]).startsWith('/staleness.json?')) request.then(completed, completed)
        return request
      }
      try {
        window.dispatchEvent(new Event('focus'))
        const result = await Promise.race([refreshed, new Promise(resolve => setTimeout(resolve, 2500, null))])
        if (!result?.ok) return 'Focus did not complete the freshness request'
        await new Promise(resolve => setTimeout(resolve, 110))
        return /freshness could not be verified|could not refresh graph freshness|Refocus the window|无法验证图谱|无法刷新图谱/i.exec(document.body.innerText)?.[0] ?? ''
      } finally {
        window.fetch = original
      }
    })()`)
    assert.equal(freshnessWarning, '', 'Workspace staleness should not be reported as a refresh failure')

    put(graphFile, graph('UA Workspace Refreshed'))
    const editsBeforeRefresh = git('diff', '--')
    await run(`document.querySelector('.av-toolbar .av-refresh').click(); undefined`)
    assert.deepEqual(await readContext(await readFrame('UA Workspace Refreshed')),
      { ...pinnedContext, graph: 'UA Workspace Refreshed', source: dirty })
    assert.equal(git('diff', '--'), editsBeforeRefresh, 'Preview changed workspace files')
    assert.equal(git('rev-parse', 'HEAD'), artifactCommit, 'Preview changed Git HEAD')

    const iframeMissing = '![...document.querySelectorAll("iframe")].some(frame => frame.src.startsWith("timber-ua:"))'

    fs.unlinkSync(path.join(folder, graphFile))
    fs.unlinkSync(path.join(folder, domainFile))
    fs.unlinkSync(path.join(folder, lessonFile))
    const noGraphDiff = git('diff', '--')
    await click('.av-toolbar .av-refresh')
    const automatic = await readFrame('UA fixture')
    const generatedContext = await readContext(automatic)
    assert.equal(generatedContext.source, dirty, 'Generated graph did not open live workspace source')
    const generatedExtras = await extras(automatic)
    assert.equal(generatedExtras.domain, 404)
    assert.equal(generatedExtras.lesson, 404)
    assert.ok(generatedExtras.diff.changedFiles.includes(sourceFile), 'Native graph has no change overlay')
    assert.equal(await run('!!document.querySelector(".ua-stale-label")'), false, 'Newly analyzed dirty source should not be marked outdated')
    assert.equal(await run(`document.querySelector('${graphInfo}')?.innerText.trim()`), '重新分析结构图')
    assert.equal(await run('document.querySelector(".ua-graph-status .ua-viewer-reanalyze")?.textContent.includes("重新分析结构图")'),
      true, 'Manual reanalysis should remain available when the graph is current')
    assert.equal(fs.existsSync(path.join(folder, graphFile)), false, 'Automatic preview wrote an external UA artifact')
    assert.equal(git('diff', '--'), noGraphDiff, 'Auto-generation changed the project')
    assert.equal(fs.existsSync(path.join(folder, '.timber/ua/knowledge-graph.json')), true)

    const previousOrigin = new URL(automatic.url).host
    put('src/reaudit.c', 'int reaudit(void) { return 1; }\n')
    const editsBeforeRebuild = git('status', '--porcelain')
    await run("window.dispatchEvent(new Event('focus')); undefined")
    const hintAction = '.ua-graph-status .ua-viewer-reanalyze'
    await wait(() => run(`!!document.querySelector('.ua-status-host .ua-stale-label')`), 'Source changes did not show the reanalysis hint')
    assert.equal(await run(`document.querySelector('.ua-status-host .ua-stale-label')?.textContent`), '代码已更改')
    assert.equal(await run(`document.querySelector('.ua-status-host .ua-graph-status')?.dataset.state`), 'stale')
    await click(hintAction)
    const rebuilt = await readFrame('UA fixture', previousOrigin)
    assert.equal(await rebuilt.executeJavaScript(`
      fetch('/knowledge-graph.json?token=' + location.hostname).then(r => r.json())
        .then(g => g.nodes.some(n => n.filePath === 'src/reaudit.c'))
    `), true, 'Reanalysis did not include the new source file')
    await wait(() => run("!document.querySelector('.ua-stale-label, .ua-domain-feedback')"), 'Reanalysis did not clear the hint')
    assert.equal(git('status', '--porcelain'), editsBeforeRebuild, 'Reanalysis changed project files')

    const configureDomain = '[data-ua-domain-action="configure"]'
    const sidebar = '.architecture-sidebar:not([hidden])'
    const submitDomain = `${sidebar} [data-ua-ai-action="generate"]`
    const chatInput = `${sidebar} textarea[aria-label="业务图分析重点（可选）"]`
    const domainTurn = `${sidebar} .ai-turn[aria-label="生成业务图"]`
    const canClick = selector => `(() => {
      const button = document.querySelector(${JSON.stringify(selector)})
      return !!button && !button.disabled && button.getClientRects().length > 0
    })()`
    const setReactValue = (selector, value) => run(`(() => {
      const field = document.querySelector(${JSON.stringify(selector)})
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value').set.call(field, ${JSON.stringify(value)})
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    async function armDomain() {
      await wait(() => run(canClick(configureDomain)), 'No business graph generator button')
      await click(configureDomain)
      await wait(() => run(canClick(submitDomain)), 'No business graph send action in the right sidebar')
    }
    async function generateDomain(focus) {
      if (!await run(canClick(submitDomain))) await armDomain()
      if (focus) await setReactValue(chatInput, focus)
      await click(submitDomain)
    }
    const renderedDomain = label => wait(async () => {
      for (const child of win.webContents.mainFrame.frames.filter(f => f.url.startsWith('timber-ua://'))) {
        if (await child.executeJavaScript(`document.querySelector('.react-flow')?.innerText.includes(${JSON.stringify(label)})`)) {
          return child
        }
      }
    }, `Business view did not open ${label}`)
    assert.equal(modelRequests.length, 0, 'Opening structure or an imported domain should never run AI')
    if (await run(`!!document.querySelector(${JSON.stringify(sidebar)})`)) {
      await click('button[title="探索侧栏"]')
      await wait(() => run(`!document.querySelector(${JSON.stringify(sidebar)})`), 'Could not hide the sidebar before testing the toolbar handoff')
    }
    await armDomain()
    await wait(() => run(`document.activeElement === document.querySelector(${JSON.stringify(chatInput)})`),
      'The toolbar did not open and focus the existing chat input')
    assert.equal(modelRequests.length, 0, 'Opening the sidebar started AI before sending')
    const domainChip = `${sidebar} .ai-domain-chip`
    assert.equal(await run(`document.querySelector(${JSON.stringify(domainChip)})?.textContent.trim() === '生成业务图' &&
      !document.querySelector(${JSON.stringify(sidebar + ' [data-ua-ai-action="configure"]')})`), true,
      'The business composer did not show one compact mode indicator')
    const preservedDraft = '历元配对与观测输入'
    await setReactValue(chatInput, preservedDraft)
    await click(`${domainChip} button[aria-label="切回问答"]`)
    const normalInput = `${sidebar} textarea[aria-label="架构对话输入"]`
    await wait(() => run(`document.activeElement === document.querySelector(${JSON.stringify(normalInput)}) &&
      document.activeElement.value === ${JSON.stringify(preservedDraft)}`), 'Leaving business mode lost the text or input focus')
    assert.equal(modelRequests.length, 0, 'Switching the composer to chat ran the model')
    await armDomain()
    await click(`${sidebar} summary[aria-label="Agent 与模型配置"]`)
    const modelSelect = `${sidebar} select[aria-label="架构模型"]`
    await wait(() => run(`!!document.querySelector(${JSON.stringify(`${modelSelect} option[value="${sessionModel}"]`)})`), 'UA model picker did not load the API model')
    await run(`(() => {
      const select = document.querySelector(${JSON.stringify(modelSelect)})
      select.value = ${JSON.stringify(sessionModel)}
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })()`)
    await generateDomain('历元配对与观测输入')
    const businessFrame = await renderedDomain(modelDomainName)
    assert.match(new URL(businessFrame.url).search, /[?&]view=domain\b/)
    assert.equal(modelRequests.length, 1)
    assert.equal(modelRequests[0].model, sessionModel, 'UA ignored the current chat session model')
    assert.match(modelRequests[0].messages[0].content, /历元配对与观测输入/)
    await wait(() => run(`!!document.querySelector(${JSON.stringify(domainTurn + '[data-status="done"]')})`),
      'Business result was not recorded in the chat transcript')
    assert.equal(git('status', '--porcelain'), editsBeforeRebuild, 'Business analysis wrote project files')
    assert.equal(fs.existsSync(path.join(folder, domainFile)), false, 'Business analysis wrote a UA artifact')
    assert.equal(fs.existsSync(path.join(folder, '.timber/ua/domain-graph.json')), true, 'Business graph was not stored in the project')

    holdModelResponse = true
    await generateDomain()
    await wait(() => modelRequests.length === 2, 'No business graph model request to cancel')
    const cancelDomain = `${sidebar} [aria-label="停止当前请求"]`
    await wait(() => run(canClick(cancelDomain)), 'No cancel button during business analysis')
    await click(cancelDomain)
    await wait(() => closedModelResponses === 1, 'Cancellation did not stop the model request')
    await wait(() => run(`!!document.querySelector(${JSON.stringify(domainTurn + '[data-status="stopped"]')})`),
      'Cancellation was not recorded in the chat transcript')
    assert.equal((await renderedDomain('定位业务测试')).url, businessFrame.url, 'Cancellation discarded the previous business graph')
    holdModelResponse = false

    modelDomainName = ''
    await generateDomain()
    const failedDomainTurn = domainTurn + '[data-status="error"]'
    await wait(() => run(`!!document.querySelector(${JSON.stringify(failedDomainTurn + ' [role="alert"]')})`), 'Invalid AI output did not surface an error in chat')
    assert.equal(modelRequests.length, 3)
    assert.equal((await renderedDomain('定位业务测试')).url, businessFrame.url, 'Failed update discarded the previous business graph')

    modelDomainName = '已更新的业务测试'
    await run(`[...document.querySelector(${JSON.stringify(failedDomainTurn)}).querySelectorAll('button')]
      .find(b => b.textContent.trim() === '重试').click(); undefined`)
    await renderedDomain(modelDomainName)
    assert.equal(modelRequests.length, 4)
    assert.equal(git('status', '--porcelain'), editsBeforeRebuild, 'Business update wrote project files')

    put(graphFile, graph('UA Workspace Restored'))
    put(domainFile, importedDomain)
    await click('.av-toolbar .av-refresh')
    await renderedDomain(modelDomainName)
    const sourceSelect = 'select[aria-label="业务图来源"]'
    await wait(() => run(`!!document.querySelector(${JSON.stringify(sourceSelect)})`), 'No chooser for imported and generated business graphs')
    await run(`(() => {
      const select = document.querySelector(${JSON.stringify(sourceSelect)})
      select.value = 'understand-anything'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })()`)
    const importedFrame = await renderedDomain('观测业务')
    await assertAppearance(importedFrame, 'light', domainCard)
    await assertNoWelcome(importedFrame)
    await click('button[title="探索侧栏"]')
    const businessStage = await enterStage(importedFrame)
    assert.equal(businessStage.chrome[2], false, 'Business fullscreen fixture did not start with the right sidebar closed')
    await click(exitButton)
    await assertExit(businessStage.chrome)
    await assertViewportRestored(importedFrame, businessStage.originalViewport)
    assert.equal((await renderedDomain('观测业务')).url, importedFrame.url, 'Exiting fullscreen changed the selected business graph')
    assert.equal(fs.readFileSync(path.join(folder, domainFile), 'utf8'), importedDomain, 'Business graph source switch changed the imported artifact')
    assert.equal(modelRequests.length, 4, 'Changing graph sources should not run AI')
    await click('[data-ua-view="structural"]')
    const backToStructure = await readFrame('UA Workspace Restored', new URL(importedFrame.url).host)
    assert.equal(new URL(backToStructure.url).searchParams.get('view'), null)
    const palette = (child, selector, dot, edge) => child.executeJavaScript(`(() => {
      const surface = getComputedStyle(document.querySelector(${JSON.stringify(selector)}))
      const swatch = document.body.appendChild(document.createElement('span'))
      const color = property => {
        swatch.style.color = 'var(' + property + ')'
        return getComputedStyle(swatch).color
      }
      const result = { background: surface.backgroundColor,
        dot: color(${JSON.stringify(dot)}), edge: color(${JSON.stringify(edge)}) }
      swatch.remove()
      return result
    })()`)
    await assertAppearance(backToStructure, 'light')
    const uaPalette = await palette(backToStructure, '.react-flow', '--timber-dot', '--timber-edge')

    await run('[...document.querySelectorAll(".av-mode button")].find(b => b.textContent.trim() === "架构图").click(); undefined')
    await wait(() => run(iframeMissing), 'UA pane remained after leaving the mode')
    const architectureFrame = await wait(async () => {
      const name = await run(`document.querySelector('.av-frame')?.name`)
      if (!name) return null
      const candidate = win.webContents.mainFrame.frames.find(frame => frame.name === name)
      return await candidate?.executeJavaScript(`!!document.querySelector('#btn-present')`) ? candidate : null
    }, 'The normal architecture graph did not load after leaving UA')
    assert.deepEqual(uaPalette, await palette(architectureFrame, '.diagram-container', '--canvas-dot', '--arrow'),
      'UA did not use the architecture graph’s surface, grid and edge colors')
    const baseChrome = await visibleChrome()
    await architectureFrame.executeJavaScript(`document.querySelector('#btn-present').click(); undefined`)
    await waitStage(true)
    await pressEscape(architectureFrame)
    await assertExit(baseChrome)
    console.log('PASS: UA welcome persistence, fullscreen and sidebar restoration, business composer, appearance, freshness, knowledge, generation/cancel/retry, imports, diffs and lessons')
  }

  app.whenReady().then(startModel).then(() => import(pathToFileURL(path.join(root, 'out/main/index.js')).href))
    .then(test).then(() => app.quit(), error => { console.error(error?.stack ?? error); process.exitCode = 1; app.quit() })
}
