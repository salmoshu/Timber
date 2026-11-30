// A separate real sidecar and repo exercise the renderer, cross-process route
// binding, and source permissions without a WSL or SSH account on CI.
const assert = require('node:assert/strict')
const { execFileSync, spawn, spawnSync } = require('node:child_process')
const { randomBytes } = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const root = path.resolve(__dirname, '..')

if (!process.versions.electron || process.env.ELECTRON_RUN_AS_NODE) {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(require('electron'), [__filename], { cwd: root, env, windowsHide: true, stdio: 'inherit', timeout: 85_000 })
  if (result.error) console.error(result.error)
  process.exitCode = result.status ?? 1
} else {
  const { app, BrowserWindow, protocol } = require('electron')
  protocol.registerSchemesAsPrivileged([{ scheme: 'timber-ua', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }])
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'timber-ua-remote-'))
  const project = path.join(fixture, 'Remote Timber')
  const profile = path.join(fixture, 'profile')
  const artifact = '.ua/knowledge-graph.json'
  const source = 'src/entry.go'
  const planned = 'package main\nfunc main() {} // committed\n'
  const worktree = 'package main\nfunc main() {} // remote worktree\n'
  const write = (name, text) => {
    const dest = path.join(project, name)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.writeFileSync(dest, text)
  }
  const git = (...args) => execFileSync('git', ['-c', 'user.name=UA Smoke', '-c', 'user.email=smoke@example.test',
    '-c', 'commit.gpgSign=false', '-c', 'core.autocrlf=false', ...args], { cwd: project, windowsHide: true, encoding: 'utf8' }).trim()
  write(source, planned)
  write('outside.txt', 'not on the graph')
  git('init', '-q')
  git('add', '.')
  git('commit', '-qm', 'Pin source')
  const commit = git('rev-parse', 'HEAD')
  write(artifact, JSON.stringify({ version: '1.0.0', project: { name: 'Pinned Remote UA', languages: ['go'], frameworks: [],
    description: 'Pinned remote fixture', analyzedAt: new Date().toISOString(), gitCommitHash: commit },
    nodes: [{ id: 'file:entry', type: 'file', name: 'entry.go', filePath: source, summary: 'Go entry', complexity: 'simple', tags: [] }], edges: [], layers: [], tour: [] }))
  git('add', '.')
  git('commit', '-qm', 'Record graph')
  fs.unlinkSync(path.join(project, artifact))
  write(source, worktree)

  app.setPath('userData', profile)
  app.getAppPath = () => root
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
  app.on('browser-window-created', (_event, win) => {
    win.setOpacity(0)
    win.setSkipTaskbar(true)
    win.webContents.setBackgroundThrottling(false)
  })
  const token = randomBytes(16).toString('hex')
  const remoteProcess = spawn(path.join(root, 'sidecar', 'bin', process.platform === 'win32' ? 'timberd.exe' : 'timberd'),
    ['-token', token, '-data', path.join(fixture, 'remote-data')], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
  app.on('will-quit', () => { remoteProcess.kill(); app.exit(process.exitCode || 0) })
  const portReady = new Promise((resolve, reject) => {
    let startup = ''
    const timeout = setTimeout(() => reject(new Error('Remote sidecar did not start')), 10_000)
    remoteProcess.once('error', (error) => { clearTimeout(timeout); reject(error) })
    remoteProcess.stdout.on('data', (chunk) => {
      startup += chunk
      const port = /TIMBERD_READY port=(\d+)/.exec(startup)?.[1]
      if (port) { clearTimeout(timeout); resolve(Number(port)) }
    })
  })
  async function wait(check, message) {
    let cause
    for (const end = Date.now() + 16_000; Date.now() < end;) {
      try { const result = await check(); if (result) return result } catch (error) { cause = error }
      await new Promise((resolve) => setTimeout(resolve, 80))
    }
    throw new Error(message, { cause })
  }

  async function verify(port) {
    const config = { id: 'rm-uatest', host: '127.0.0.1', port, token, kind: 'custom', name: 'Remote UA test' }
    const created = await fetch(`http://127.0.0.1:${port}/api/projects`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Timber-Token': token }, body: JSON.stringify({ path: project }) })
    assert.ok(created.ok, 'Remote project registration failed')
    const entry = await created.json()
    await import(pathToFileURL(path.join(root, 'out/main/index.js')).href)
    const win = await wait(() => BrowserWindow.getAllWindows()[0], 'Timber did not start')
    const run = (code) => win.webContents.executeJavaScript(code)
    const click = (selector) => run(`document.querySelector(${JSON.stringify(selector)}).click(); undefined`)
    await wait(() => run('!!document.querySelector(".tb-view-trigger")'), 'Timber did not load its workspace')
    await run(`localStorage.setItem('timber-remotes', ${JSON.stringify(JSON.stringify([{ ...config, projects: [entry] }]))})`)
    win.webContents.reload()
    await wait(() => run('!!document.querySelector(".proj-remote-off")'), 'Remote project placeholder did not load')
    await click('.proj-remote-off')
    await wait(() => run(`document.querySelector('.tb-context-name')?.textContent === ${JSON.stringify(entry.name)}`), 'Timber did not connect to the remote project')
    await click('.tb-view-trigger')
    await click('.tb-view-menu [data-view="architecture"]')
    await wait(() => run('[...document.querySelectorAll(".av-mode button")].some(b => b.textContent.trim() === "UA 图谱")'), 'Remote workspace has no UA mode')
    await run('[...document.querySelectorAll(".av-mode button")].find(b => b.textContent.trim() === "UA 图谱").click()')
    const frame = (previous) => wait(async () => {
      for (const child of win.webContents.mainFrame.frames) {
        if (child.url.startsWith('timber-ua://') && child.url !== previous &&
            await child.executeJavaScript('!!document.querySelector(".react-flow")')) return child
      }
    }, 'The remote UA graph did not render')
    const read = (child) => child.executeJavaScript(`(async () => {
      const token = location.hostname
      const readFile = path => fetch('/file-content.json?' + new URLSearchParams({token,path}))
      const allowed = await readFile(${JSON.stringify(source)}).then(r => r.json())
      const forbidden = await readFile('outside.txt')
      const graph = await fetch('/knowledge-graph.json?token=' + token).then(r => r.json())
      return { name: graph.project.name, content: allowed.content, forbidden: forbidden.status, bridge: typeof window.timber }
    })()`)
    const workspace = await frame()
    const workspaceUrl = workspace.url
    const live = await read(workspace)
    assert.equal(live.content, worktree)
    assert.equal(live.forbidden, 404)
    assert.equal(live.bridge, 'undefined')
    assert.match(await run(`document.querySelector('.ua-graph-versions')?.textContent`), /远端分析/)
    await run(`(() => { const select = document.querySelector('select[aria-label="图谱来源"]'); select.value = 'git';
      select.dispatchEvent(new Event('change', { bubbles:true })); })()`)
    const pinned = await read(await frame(workspaceUrl))
    assert.deepEqual(pinned, { name: 'Pinned Remote UA', content: planned, forbidden: 404, bridge: 'undefined' })
    console.log('PASS: remote UA auto-generation, committed graph, current and pinned source, and isolated boundaries')
  }

  Promise.all([app.whenReady(), portReady]).then(([, port]) => verify(port))
    .then(() => app.quit(), (error) => { console.error(error); process.exitCode = 1; app.quit() })
}
