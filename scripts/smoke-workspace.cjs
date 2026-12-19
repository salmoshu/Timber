// Exercise real IndexedDB, Monaco, IPC, window vetoes and sidecar writes in a fresh profile.
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const root = path.resolve(__dirname, '..')
const packaged = process.env.TIMBER_PACKAGED_ROOT && path.resolve(process.env.TIMBER_PACKAGED_ROOT)
const appRoot = packaged ? path.join(packaged, 'resources', 'app.asar') : root

if (!process.versions.electron || process.env.ELECTRON_RUN_AS_NODE) {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'timber-workspace-test-'))
  const env = { ...process.env, TIMBER_WORKSPACE_TEST: fixture }
  delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(require('electron'), [__filename], {
    env, cwd: root, stdio: 'inherit', windowsHide: true, timeout: 160_000
  })
  if (result.error) console.error(result.error)
  process.exitCode = result.status ?? 1
  if (result.status === 0) {
    fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 })
  } else console.error('Isolated test fixture:', fixture)
} else {
  const { app, BrowserWindow } = require('electron')
  const fixture = process.env.TIMBER_WORKSPACE_TEST
  const profile = path.join(fixture, 'profile')
  const file = (id, name) => path.join(fixture, id, name)
  const original = 'enabled = false\n'
  const projects = ['Alpha', 'Beta', 'Gamma'].map((id) => {
    fs.mkdirSync(path.join(fixture, id))
    for (const name of ['a.conf', 'b.conf', 'clean.conf']) fs.writeFileSync(file(id, name), original)
    return { id, name: id, path: path.join(fixture, id), docCount: 3, addedAt: new Date().toISOString() }
  })
  fs.mkdirSync(path.join(profile, 'sidecar-data'), { recursive: true })
  fs.writeFileSync(path.join(profile, 'sidecar-data/projects.json'), JSON.stringify({ projects }))
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)
  if (packaged) require('./packaged-smoke.cjs')(packaged)
  else {
    app.getAppPath = () => appRoot
    app.getVersion = () => require(path.join(appRoot, 'package.json')).version
  }
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
  app.on('browser-window-created', (_event, win) => {
    win.webContents.setBackgroundThrottling(false)
    win.maximize = win.show = () => {}
    win.webContents.on('console-message', (_event, level, message) => {
      if (level >= 3) console.error('[renderer]', message.substring(0, 400))
    })
  })

  async function until(check, message, timeout = 15_000) {
    let last
    for (const end = Date.now() + timeout; Date.now() < end;) {
      try { const result = await check(); if (result) return result } catch (error) { last = error }
      await new Promise((done) => setTimeout(done, 75))
    }
    throw new Error(message, { cause: last })
  }

  // Serialized into the test renderer so no application test hooks are needed.
  function readProject(id) {
    return new Promise((resolve, reject) => {
      const open = indexedDB.open('timber-workspaces')
      open.onerror = () => reject(open.error)
      open.onsuccess = () => {
        const db = open.result
        const get = db.transaction('projects').objectStore('projects').get(id)
        get.onsuccess = () => { db.close(); resolve(get.result?.workspace) }
        get.onerror = () => { db.close(); reject(get.error) }
      }
    })
  }

  async function test() {
    const win = await until(() => BrowserWindow.getAllWindows()[0], 'No Timber window')
    const wc = win.webContents
    const run = (code) => wc.executeJavaScript(code, true)
    const wait = (code, message) => until(() => run(code), message)
    const byText = (selector, text) => '[...document.querySelectorAll(' + JSON.stringify(selector) +
      ')].find(node => node.textContent.trim() === ' + JSON.stringify(text) + ')'
    const query = (selector) => 'document.querySelector(' + JSON.stringify(selector) + ')'
    const row = (name) => byText('.sb-proj-list .proj-name', name)
    const click = async (target) => {
      await wait('!!' + target, 'Missing control ' + target)
      await run(target + '.click(); undefined')
    }
    const select = async (id) => {
      await click(row(id))
      await wait('!!' + byText('.proj-item.active .proj-name', id), 'Cannot switch to ' + id)
    }
    const read = (id) => run('(' + readProject.toString() + ')(' + JSON.stringify(id) + ')')
    const createShell = () => run('window.timber.terminalCreate(' + JSON.stringify({
      kind: 'local', workspaceId: 'Alpha', cwd: path.join(fixture, 'Alpha'),
      localShell: process.platform === 'win32' ? 'cmd' : 'system', cols: 80, rows: 24
    }) + ')')
    const attach = (id) => run('window.timber.terminalAttach(' + JSON.stringify(id) + ')')
    const ready = (name) => query('.code-editor-host[data-code-path="' + name + '"] textarea')
    const open = async (name) => {
      await click(byText('.tree-doc .doc-name', name))
      await wait('!!' + ready(name), 'Monaco did not open ' + name)
    }
    const edit = async (name, prefix) => {
      await open(name)
      wc.focus()
      await run(ready(name) + '.focus()')
      for (const type of ['keyDown', 'keyUp']) wc.sendInputEvent({ type, keyCode: 'Home', modifiers: ['control'] })
      await wc.insertText(prefix)
      await wait('!!' + query('.doc-tab.active .tab-close.dirty'), 'Edit was not marked dirty')
    }
    const remove = async (name, action, count) => {
      await run(row(name) + '.closest(".proj-item").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 95, clientY: 150 })); undefined')
      await click(byText('.ctx-item', '从列表移除…'))
      await wait(query('.app-dialog') + '?.textContent.includes("' + count + ' 个文件尚未保存")', 'Wrong draft count for ' + name)
      for (const button of ['[data-cancel]', '.btn-primary', '.btn-danger']) {
        assert.equal(await run('!!' + query('.app-dialog ' + button)), true)
      }
      await click(query('.app-dialog ' + action))
      await wait('!' + query('.app-dialog'), 'Removal prompt did not close')
    }

    await select('Alpha')
    await edit('a.conf', '#first ')
    await edit('b.conf', '#second ')
    await open('clean.conf')
    const stored = await until(async () => {
      const workspace = await read('Alpha')
      if (workspace?.tabs.length === 3 && workspace.tabs.filter((t) => t.dirty).length === 2) return workspace
    }, 'Dirty tabs did not reach IndexedDB')
    assert.equal(stored.tabs[0].draft, '#first ' + original)
    assert.equal(stored.tabs[1].draft, '#second ' + original)
    assert.ok(stored.tabs.every((t) => !t.doc && (!t.dirty || t.baseHash)))
    assert.equal(stored.tabs[2].draft, '')
    assert.equal(fs.readFileSync(file('Alpha', 'a.conf'), 'utf8'), original)
    const workerPorts = () => process.getActiveResourcesInfo().filter((name) => name === 'MessagePort').length
    const beforeShells = workerPorts()
    const shells = await Promise.all(Array.from({ length: process.platform === 'win32' ? 5 : 1 }, createShell))
    await until(async () => (await Promise.all(shells.map((s) => attach(s.id)))).every((s) => s?.status === 'ready' && s.scrollback),
      'Local shells did not reach their prompts')
    if (process.platform === 'win32') {
      assert.ok(workerPorts() >= beforeShells + shells.length, 'Expected a Windows output worker for each shell')
      await run('window.timber.terminalWrite(' + JSON.stringify(shells[0].id) + ', "exit\\r")')
      await until(async () => ['closed', 'error'].includes((await attach(shells[0].id))?.status), 'Shell did not exit normally')
    }
    const loaded = new Promise((resolve) => wc.once('did-finish-load', resolve))
    wc.reload()
    await loaded
    await wait(query('.recovery-notice') + '?.textContent.includes("已恢复 2 份草稿")', 'Recovery entry missing after reload')
    for (const shell of shells) assert.ok(!await attach(shell.id), 'Reload retained an orphaned shell')
    if (process.platform === 'win32') {
      await until(() => workerPorts() <= beforeShells, 'Windows terminal output workers leaked after reload')
      console.log('workspace: all five Windows output workers exited after natural exit and reload')
    }
    await click(query('.recovery-notice [aria-expanded]'))
    await click(query('.recovery-notice li button'))
    await wait(query('.code-editor-host .view-lines') + '?.textContent.includes("#first")', 'Recovered text missing from Monaco')
    console.log('workspace: restored both drafts and omitted cached clean text')

    const secondShell = await createShell()
    // A real failed unload must leave the sidecar and editable window usable.
    await run('window.savedPut = IDBObjectStore.prototype.put; window.savedSet = Storage.prototype.setItem;' +
      'IDBObjectStore.prototype.put = function(){ throw new DOMException("quota", "QuotaExceededError") };' +
      'Storage.prototype.setItem = function(k, v) { if (k.startsWith("timber-workspace-backup")) throw new DOMException("quota", "QuotaExceededError"); return window.savedSet.call(this, k, v) }; undefined')
    await edit('clean.conf', '#quota ')
    let vetoed = false
    wc.once('will-prevent-unload', () => { vetoed = true })
    win.close()
    await until(() => vetoed || win.isDestroyed(), 'No beforeunload result')
    assert.equal(win.isDestroyed(), false, 'Unrecoverable drafts were lost on close')
    await wait('[...document.querySelectorAll(".toast-err")].some(n => n.textContent.includes("已暂停退出"))', 'No actionable backup warning')
    await run('IDBObjectStore.prototype.put = window.savedPut; Storage.prototype.setItem = window.savedSet; undefined')
    assert.equal((await attach(secondShell.id)).status, 'ready', 'Vetoed close killed the shell')
    await select('Beta')
    await remove('Alpha', '[data-cancel]', 3)
    assert.equal(await run('!!' + row('Alpha')), true)
    console.log('workspace: quota failure vetoed window close and cancellation kept the inactive project')

    fs.writeFileSync(file('Alpha', 'a.conf'), 'external edit\n')
    await remove('Alpha', '.btn-primary', 3)
    await wait('[...document.querySelectorAll(".toast-err")].some(n => n.textContent.includes("a.conf"))', 'Conflict not reported')
    assert.equal(await run('!!' + row('Alpha')), true)
    assert.equal(fs.readFileSync(file('Alpha', 'a.conf'), 'utf8'), 'external edit\n')
    assert.equal((await attach(secondShell.id)).status, 'ready', 'Failed removal killed the shell')
    await select('Alpha')
    await wait('document.querySelectorAll(".tab-close.dirty").length === 3', 'Drafts disappeared after conflict')
    await select('Beta')
    fs.writeFileSync(file('Alpha', 'a.conf'), original)
    await remove('Alpha', '.btn-primary', 3)
    await wait('!' + row('Alpha'), 'Successful save did not remove Alpha')
    for (const [name, prefix] of [['a.conf', '#first '], ['b.conf', '#second '], ['clean.conf', '#quota ']]) {
      assert.equal(fs.readFileSync(file('Alpha', name), 'utf8'), prefix + original)
    }
    await until(async () => (await read('Alpha')) === null, 'Removed project remained in IndexedDB')
    await until(async () => !await attach(secondShell.id), 'Removed project retained its hidden shell')
    console.log('workspace: reload and removal closed shells while veto and conflict kept them running')
    await edit('a.conf', '#discard ')
    await remove('Beta', '.btn-danger', 1)
    await wait('!!' + byText('.proj-item.active .proj-name', 'Gamma'), 'No fallback project after discarding Beta')
    assert.equal(fs.readFileSync(file('Beta', 'a.conf'), 'utf8'), original)
    await until(async () => (await read('Beta')) === null, 'Discarded draft survived in IndexedDB')
    console.log('PASS: IndexedDB recovery, window veto, conflict protection, inactive save and explicit discard')
  }

  app.whenReady().then(async () => {
    await import(pathToFileURL(path.join(appRoot, 'out/main/index.js')).href)
    let passed = false
    app.once('will-quit', () => { if (!passed) app.exit(1) })
    await test()
    passed = true
  }).then(() => app.quit(), async (error) => {
    console.error(error)
    process.exitCode = 1
    for (const win of BrowserWindow.getAllWindows()) {
      try { console.error((await win.webContents.executeJavaScript('document.body.innerText')).slice(-550)) } catch {}
      win.destroy()
    }
    app.quit()
  })
}
