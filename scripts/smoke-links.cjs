// Verifies link hover actions, external-page tabs and empty HTML anchors.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { spawnSync } = require('node:child_process')
const root = path.resolve(__dirname, '..')

if (!process.versions.electron || process.env.ELECTRON_RUN_AS_NODE) {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(require('electron'), [__filename], { cwd: root, env, stdio: 'inherit', windowsHide: true, timeout: 100_000 })
  if (result.error) console.error(result.error.message)
  process.exitCode = result.status ?? 1
} else {
  const { app, BrowserWindow, ipcMain } = require('electron')
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'timber-links-smoke-'))
  const project = path.join(fixture, 'project')
  const profile = path.join(fixture, 'profile')
  const systemUrls = []
  const pageRequests = []
  let externalUrl = ''
  const server = http.createServer((request, response) => {
    pageRequests.push(request.url)
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end('<!doctype html><title>Link fixture</title><h1>External page loaded</h1>')
  })
  const register = ipcMain.handle.bind(ipcMain)
  ipcMain.handle = (channel, handler) => register(channel, channel === 'shell:open-external'
    ? async (_event, url) => { systemUrls.push(url) }
    : handler)

  app.on('will-quit', () => app.exit(process.exitCode || 0))
  app.on('browser-window-created', (_event, win) => {
    win.webContents.setBackgroundThrottling(false)
    win.on('show', () => win.hide())
  })

  let win
  const run = source => win.webContents.executeJavaScript(source, true)
  const wait = async (source, message) => {
    for (const end = Date.now() + 20_000; Date.now() < end;) {
      try { if (typeof source === 'function' ? await source() : await run(source)) return } catch {}
      await new Promise(resolve => setTimeout(resolve, 80))
    }
    throw new Error(message)
  }
  const hoverLink = async () => {
    await run(`document.querySelector('.mu-link').dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); undefined`)
    await wait(`document.querySelectorAll('.mu-link-tools-container li.item').length === 3`, 'Link hover did not show all three actions')
  }

  app.whenReady().then(async () => {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    externalUrl = `http://127.0.0.1:${server.address().port}/`
    fs.mkdirSync(project, { recursive: true })
    fs.mkdirSync(path.join(profile, 'sidecar-data'), { recursive: true })
    fs.writeFileSync(path.join(project, 'links.md'), `# Links\n\n[Example](${externalUrl})\n\nbefore <a id="12-不借用流动站起点用三差解静态基线"></a> after\n`)
    fs.writeFileSync(path.join(profile, 'sidecar-data/projects.json'), JSON.stringify({ projects: [{
      id: 'links-fixture', path: project, name: 'Link fixture', docCount: 1, addedAt: new Date().toISOString()
    }] }))
    app.setPath('userData', profile)
    app.getAppPath = () => root
    app.getVersion = () => require('../package.json').version
    await import(pathToFileURL(path.join(root, 'out/main/index.js')).href)

    await wait(() => !!(win = BrowserWindow.getAllWindows()[0]), 'No Timber window')
    await wait(`!!document.querySelector('.tree-doc[title="links.md"]')`, 'Link document tree row is missing')
    await run(`document.querySelector('.tree-doc[title="links.md"]').click(); undefined`)
    await wait(`document.querySelector('.prose')?.textContent.includes('Links')`, 'Link document did not open')
    const anchor = await run(`({ id: document.querySelector('.mu-raw-html')?.id, text: document.querySelector('.prose')?.textContent })`)
    assert.equal(anchor.id, '12-不借用流动站起点用三差解静态基线')
    assert.ok(anchor.text.includes('before') && anchor.text.includes('after'))
    assert.ok(!anchor.text.includes('<a') && !anchor.text.includes('</a>'))

    await hoverLink()
    const labels = await run(`[...document.querySelectorAll('.mu-link-tools-container li.item')].map(item => item.getAttribute('aria-label'))`)
    assert.deepEqual(labels, ['断开链接', '在应用内打开链接', '使用系统浏览器打开链接'])
    await run(`document.querySelector('.mu-link-tools-container li.item.system').click(); undefined`)
    assert.deepEqual(systemUrls, [externalUrl])
    assert.equal(await run(`!!document.querySelector('.ext-page')`), false)

    await hoverLink()
    await run(`document.querySelector('.mu-link-tools-container li.item.jump').click(); undefined`)
    await wait(`document.querySelector('.ext-page-embedded webview') && [...document.querySelectorAll('.doc-tab')].some(tab => tab.textContent.includes('127.0.0.1'))`, 'External link did not open as an application tab').catch(async () => {
      const state = await run(`({ text: document.querySelector('.app-body')?.textContent.slice(0, 1400), tabs: [...document.querySelectorAll('.doc-tab')].map(tab => tab.textContent), external: document.querySelector('.ext-page')?.outerHTML.slice(0, 500), toasts: [...document.querySelectorAll('.toast')].map(toast => toast.textContent) })`)
      throw new Error('External tab diagnostics: ' + JSON.stringify(state))
    })
    assert.equal(await run(`document.querySelectorAll('.app-body > .ext-page').length`), 0)
    await wait(() => pageRequests.length > 0, 'External webview did not load the linked page')
    assert.equal(await run(`document.querySelector('.ep-toolbar button[title="用系统浏览器打开"]') !== null`), true)
    await run(`document.querySelector('.ext-page-embedded .ep-btn[title="关闭"]').click(); undefined`)
    await wait(`!document.querySelector('.ext-page-embedded')`, 'External tab did not close')
    console.log('PASS: link hover actions, system-browser dispatch, embedded external tab and blank empty anchors')
  }).then(() => app.quit(), error => { console.error(error?.stack ?? error); process.exitCode = 1; app.quit() }).finally(() => server.close())
}
