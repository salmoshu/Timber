// Regression test for switching saved diagrams without moving or clearing the canvas.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { pathToFileURL } = require('node:url')
const { spawnSync } = require('node:child_process')
const root = path.resolve(__dirname, '..')

if (!process.versions.electron || process.env.ELECTRON_RUN_AS_NODE) {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(require('electron'), [__filename], {
    cwd: root, env, stdio: 'inherit', windowsHide: true, timeout: 55000,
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
  fs.writeFileSync(path.join(folder, 'index.ts'), 'export const app = true')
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
    connections: [{ from: 'module_0', to: 'module_1' }, { from: 'module_1', to: 'module_2' }], boundaries: [],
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
  app.getAppPath = () => root
  app.getVersion = () => require('../package.json').version
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
  app.on('browser-window-created', (_, window) => {
    window.setSize(1140, 800)
    window.webContents.setBackgroundThrottling(false)
    window.on('show', () => window.hide())
  })

  let releaseRender
  const register = ipcMain.handle.bind(ipcMain)
  const pauseLayout = '<script>const originalLayout = Archify.layoutStability.whenStable; ' +
    'Archify.layoutStability.whenStable = () => new Promise((resolve, reject) => {' +
    'window.releaseTestLayout = () => originalLayout().then(resolve, reject); });</script>'
  ipcMain.handle = (channel, handler) => register(channel, channel === 'arch:render' ? async (event, ...args) => {
    if (!args[1].endsWith(':long')) return handler(event, ...args)
    await new Promise(resolve => { releaseRender = resolve })
    const rendered = await handler(event, ...args)
    return rendered.html ? { ...rendered, html: rendered.html.replace('</body>', pauseLayout + '</body>') } : rendered
  } : handler)

  let win
  const evaluate = source => win.webContents.executeJavaScript(source, true)
  const until = (source, message) => wait(() => evaluate(source), message)
  const openDiagram = title => evaluate('Array.from(document.querySelectorAll(".sb-arch-row")).find(row=>row.textContent.trim()===' +
    JSON.stringify(title) + ').click()')
  const snapshot = () => evaluate('(' + (() => {
    const body = document.querySelector('.av-body').getBoundingClientRect()
    const frame = document.querySelector('.av-frame')
    return { rect: [body.x, body.y, body.width, body.height], title: frame?.title ?? null }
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
    await until('document.querySelector(".av-frame")?.title === ' + JSON.stringify(short), 'First diagram did not load')
    const first = await snapshot()

    await openDiagram(long)
    await wait(() => !!releaseRender, 'Next diagram did not request rendering')
    assert.deepEqual(await snapshot(), first, 'The old canvas disappeared or moved during rendering')
    releaseRender()
    await until('!!document.querySelector(".av-frame-preload")', 'The next diagram was not preloaded')
    const pendingName = await evaluate('window.savedTestPreview = document.querySelector(".av-frame-preload"); window.savedTestPreview.name')
    let pending
    await wait(() => {
      pending = win.webContents.mainFrame.frames.find(frame => frame.name === pendingName)
      return pending?.executeJavaScript('typeof window.releaseTestLayout === "function"')
    }, 'The inner layout did not begin')
    assert.deepEqual(await snapshot(), first, 'The next canvas became visible before its layout settled')
    assert.equal(await evaluate('getComputedStyle(window.savedTestPreview).opacity'), '0')
    await pending.executeJavaScript('window.releaseTestLayout(); undefined')
    await until('document.querySelector(".av-frame")?.title === ' + JSON.stringify(long), 'The new diagram was not revealed')
    assert.deepEqual(await snapshot(), { rect: first.rect, title: long }, 'A long title moved the canvas')
    assert.ok(await evaluate('window.savedTestPreview === document.querySelector(".av-frame")'), 'Revealing the canvas reloaded its document')

    await openDiagram(short)
    await until('document.querySelector(".av-frame")?.title === ' + JSON.stringify(short), 'Switching back did not reopen the first diagram')
    assert.deepEqual(await snapshot(), first, 'The canvas moved when switching back')
    console.log('PASS: continuous, fixed-size architecture canvas through both render and layout readiness')
  }).then(() => app.quit(), error => { console.error(error.stack); process.exitCode = 1; app.quit() })
}
