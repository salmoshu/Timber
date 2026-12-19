// Regression coverage for the v0.9.7 resource, annotation, terminal and diagram workflows.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { execFileSync, spawn, spawnSync } = require('node:child_process')
const { randomBytes } = require('node:crypto')
const root = path.resolve(__dirname, '..')
const packagedRoot = process.env.TIMBER_PACKAGED_ROOT ? path.resolve(process.env.TIMBER_PACKAGED_ROOT) : null
const appRoot = packagedRoot ? path.join(packagedRoot, 'resources', 'app.asar') : root

if (!process.versions.electron || process.env.ELECTRON_RUN_AS_NODE) {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(require('electron'), [__filename], { cwd: root, env, stdio: 'inherit', windowsHide: true, timeout: 180_000 })
  if (result.error) console.error(result.error)
  process.exitCode = result.status ?? 1
} else {
  const { app, BrowserWindow, shell } = require('electron')
  // Windows CI may use a DOS short path for TEMP; the sidecar reports the long path.
  const fixture = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'timber-v097-')))
  const first = path.join(fixture, 'first')
  const second = path.join(fixture, 'second')
  const profile = path.join(fixture, 'profile')
  fs.mkdirSync(path.join(first, '.timber'), { recursive: true })
  fs.mkdirSync(path.join(first, 'nested', 'child'), { recursive: true })
  fs.mkdirSync(second, { recursive: true })
  fs.mkdirSync(path.join(profile, 'sidecar-data'), { recursive: true })
  fs.writeFileSync(path.join(first, 'note.md'), '# v0.9.7\n\n批注目标与正文。\n\n```mermaid\nflowchart LR\n  A[开始] --> B[结束]\n```\n')
  fs.writeFileSync(path.join(first, 'run.cjs'), 'console.log("script-v097-ok")\n')
  fs.writeFileSync(path.join(first, 'long page.html'), '<!doctype html><title>Preview fixture</title><main style="height:2800px">HTML preview</main>')
  fs.writeFileSync(path.join(first, 'plain.txt'), 'Plain-text preview fixture\n')
  fs.writeFileSync(path.join(first, 'diagram.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>')
  fs.writeFileSync(path.join(second, 'other.md'), '# Other project\n')
  const now = new Date().toISOString()
  fs.writeFileSync(path.join(first, '.timber', 'annotations.json'), JSON.stringify({ version: 1, docs: { 'note.md': [{
    id: 'ann-097', doc: 'note.md', quote: '批注目标', prefix: '', suffix: '与正文。',
    text: '批注预览内容', status: 'open', kind: 'tag', createdAt: now, updatedAt: now
  }] } }))
  fs.writeFileSync(path.join(profile, 'sidecar-data', 'projects.json'), JSON.stringify({ projects: [
    { id: 'v097-first', name: '第一项目', path: first, docCount: 1, addedAt: now },
    { id: 'v097-second', name: '第二项目', path: second, docCount: 1, addedAt: now }
  ] }))
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)
  if (packagedRoot) require('./packaged-smoke.cjs')(packagedRoot)
  else {
    app.getAppPath = () => appRoot
    app.getVersion = () => require(path.join(appRoot, 'package.json')).version
  }
  const openedFiles = []
  const openedUrls = []
  shell.openExternal = async (url) => { openedUrls.push(url) }
  shell.openPath = async (file) => { openedFiles.push(file); return '' }
  const distro = process.env.TIMBER_WSL_TEST_DISTRO
  const remoteProject = path.join(fixture, 'remote project')
  fs.mkdirSync(path.join(remoteProject, 'nested'), { recursive: true })
  const remotePage = '远程 页面.html'
  fs.writeFileSync(path.join(remoteProject, remotePage), '<!doctype html><link rel="stylesheet" href="nested/样式.css"><img src="nested/标志.svg">')
  fs.writeFileSync(path.join(remoteProject, 'nested/样式.css'), 'body{color:rgb(17, 34, 51)}')
  fs.writeFileSync(path.join(remoteProject, 'nested/标志.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="33" height="14"></svg>')
  const toRemotePath = (file) => distro ? execFileSync('wsl.exe', ['-d', distro, '--exec', 'wslpath', '-a', file.replaceAll('\\', '/')], {
    encoding: 'utf8', timeout: 10_000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
  }).trim() : file
  const sidecar = packagedRoot ? path.join(packagedRoot, 'resources', 'sidecar') : path.join(root, 'sidecar', 'bin')
  const binary = toRemotePath(path.join(sidecar, distro ? 'timberd-linux-amd64' : process.platform === 'win32' ? 'timberd.exe' : 'timberd'))
  const shellArgs = distro ? ['-d', distro, '--exec', 'env', 'SHELL=/bin/bash', binary] : []
  const token = randomBytes(16).toString('hex')
  const remoteRoot = toRemotePath(remoteProject)
  const remoteProcess = spawn(distro ? 'wsl.exe' : binary, [...shellArgs, '-token', token, '-data', toRemotePath(path.join(fixture, 'remote-data'))], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'ignore']
  })
  const remotePort = new Promise((resolve, reject) => {
    let output = ''
    const timeout = setTimeout(() => reject(new Error('Remote terminal fixture did not start')), 12_000)
    remoteProcess.once('error', (error) => { clearTimeout(timeout); reject(error) })
    remoteProcess.stdout.on('data', (chunk) => {
      output += chunk
      const port = /TIMBERD_READY port=(\d+)/.exec(output)?.[1]
      if (port) { clearTimeout(timeout); resolve(Number(port)) }
    })
  })
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
  app.once('will-quit', () => { remoteProcess.kill() })
  app.on('browser-window-created', (_event, win) => {
    win.webContents.setBackgroundThrottling(false)
    win.webContents.on('console-message', (_event, level, message) => { if (level >= 3) console.error('[renderer]', message) })
    win.on('show', () => win.hide())
  })

  async function until(check, message, timeout = 20_000) {
    let last
    for (const end = Date.now() + timeout; Date.now() < end;) {
      try { const result = await check(); if (result) return result } catch (error) { last = error }
      await new Promise(resolve => setTimeout(resolve, 80))
    }
    throw new Error(message, { cause: last })
  }

  async function test(port) {
    const win = await until(() => BrowserWindow.getAllWindows()[0], 'No Timber window')
    const run = code => win.webContents.executeJavaScript(code, true)
    const wait = (code, message, timeout) => until(() => run(code), message, timeout)
    const click = selector => run(`document.querySelector(${JSON.stringify(selector)})?.click(); undefined`)
    const byText = (selector, text) => `[...document.querySelectorAll(${JSON.stringify(selector)})].find(node => node.textContent.trim() === ${JSON.stringify(text)})`
    const clickText = (selector, text) => run(`${byText(selector, text)}?.click(); undefined`)
    const fill = (selector, value) => run(`(() => {
      const field = document.querySelector(${JSON.stringify(selector)})
      const prototype = field.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      Object.getOwnPropertyDescriptor(prototype, 'value').set.call(field, ${JSON.stringify(value)})
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    const select = (selector, value) => run(`(() => {
      const field = document.querySelector(${JSON.stringify(selector)})
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(field, ${JSON.stringify(value)})
      field.dispatchEvent(new Event('change', { bubbles: true }))
    })()`)
    const chooseProject = async name => {
      await clickText('.sb-proj-list .proj-name', name)
      await wait(`${byText('.proj-item.active .proj-name', name)} !== undefined`, 'Project did not activate: ' + name)
    }
    const openDoc = async name => {
      await wait(`!!${byText('.tree-doc .doc-name', name)}`, 'File tree entry did not appear: ' + name)
      await clickText('.tree-doc .doc-name', name)
      await wait(`${byText('.doc-tab.active .tab-name', name)} !== undefined`, 'Document did not open: ' + name)
    }
    const chooseTheme = async theme => {
      await click('.tb-set[title="设置"]')
      await wait(`!!document.querySelector('.theme-option[data-theme-id="${theme}"]')`, 'Theme settings did not open')
      await click(`.theme-option[data-theme-id="${theme}"]`)
      await wait(`document.documentElement.dataset.palette === "${theme}"`, 'Theme did not apply: ' + theme)
      await click('.st-close')
    }
    const verifyDiagramBackground = async theme => {
      await wait(`!!document.querySelector('.mu-diagram-preview svg')`, 'Mermaid preview did not render')
      await run(`(() => {
        const preview = document.querySelector('.mu-diagram-preview')
        const rect = preview.getBoundingClientRect()
        document.body.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: rect.left + rect.width / 2, clientY: rect.top + 35 }))
      })()`)
      await wait(`document.querySelector('.mu-preview-tools .item.view')?.closest('.mu-float-wrapper')?.style.opacity === '1'`, 'Mermaid view button did not appear')
      await click('.mu-preview-tools .item.view')
      await wait(`!!document.querySelector('.mm-lightbox .mm-canvas svg')`, 'Mermaid lightbox did not open')
      await click('[aria-label="放大图表"]')
      const colors = await run(`(() => {
        const canvas = document.querySelector('.mm-canvas')
        const probe = document.createElement('span')
        probe.style.backgroundColor = getComputedStyle(canvas).getPropertyValue('--paper')
        document.body.appendChild(probe)
        const result = { overlay: getComputedStyle(document.querySelector('.mm-lightbox')).backgroundColor,
          svg: getComputedStyle(canvas.querySelector('svg')).backgroundColor, expected: getComputedStyle(probe).backgroundColor }
        probe.remove()
        return result
      })()`)
      assert.equal(colors.svg, colors.expected, `Mermaid ${theme} SVG does not use the themed paper background`)
      assert.notEqual(colors.overlay, 'rgba(0, 0, 0, 0)', `Mermaid ${theme} overlay is transparent`)
      assert.ok(!/rgba\([^)]*, 0\.88\)/.test(colors.overlay), `Mermaid ${theme} still uses an 88% black overlay`)
      await click('[aria-label="关闭图表查看"]')
      await wait(`!document.querySelector('.mm-lightbox')`, 'Mermaid lightbox did not close')
    }

    await wait(`!!document.querySelector('.sb-proj-list .proj-name')`, 'Projects did not load').catch(async error => {
      console.error('[page]', await run('document.body.innerText'))
      throw error
    })
    await until(() => win.isMaximized(), 'Timber did not start maximized')
    const remoteBase = `http://127.0.0.1:${port}`
    const registration = await fetch(`${remoteBase}/api/projects`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Timber-Token': token }, body: JSON.stringify({ path: remoteRoot })
    })
    assert.ok(registration.ok, 'Remote terminal fixture could not register its project')
    const remoteEntry = await registration.json()
    assert.equal((await fetch(`${remoteBase}/api/projects/${remoteEntry.id}/terminal`, { method: 'POST' })).status, 401)
    const config = [{ id: 'rm-workspace', kind: 'custom', name: '终端测试服务', host: '127.0.0.1', port, token, projects: [remoteEntry] }]
    await run(`localStorage.setItem('timber-remotes', ${JSON.stringify(JSON.stringify(config))})`)
    win.webContents.reload()
    await wait(`!!document.querySelector('.proj-remote-off')`, 'Remote terminal fixture was not shown in the sidebar')
    await chooseProject('第一项目')

    await openDoc('long page.html')
    await wait(`!!document.querySelector('.html-view')`, 'A new HTML tab should open its preview')
    const frame = await until(() => win.webContents.mainFrame.frames.find((child) => child.url.includes('long%20page.html')), 'HTML preview did not navigate')
    await until(() => frame.executeJavaScript('document.readyState !== "loading" && document.documentElement?.scrollHeight > innerHeight'), 'HTML fixture has no scrollable content')
    assert.equal(await run(`(() => {
      const body = document.querySelector('.reader-body')
      return getComputedStyle(body).overflowY === 'hidden' && body.scrollHeight === body.clientHeight
    })()`), true, 'The HTML preview has an extra outer scrolling region')
    await frame.executeJavaScript('scrollTo(0, 500)')
    await until(() => frame.executeJavaScript('scrollY > 0'), 'The HTML page itself could not scroll')
    for (const target of [byText('.tree-doc .doc-name', 'long page.html'), `document.querySelector('.doc-tab.active')`]) {
      await run(`${target}.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 140, clientY: 120 })); undefined`)
      await wait(`!!${byText('.ctx-item', '在默认应用中打开')}`, 'Default HTML app action was missing')
      const count = openedFiles.length
      await clickText('.ctx-item', '在默认应用中打开')
      await until(() => openedFiles.length > count, 'The HTML file was not sent to the system opener')
      assert.equal(openedFiles.at(-1), path.join(first, 'long page.html'))
    }
    const focusWidth = await run(`document.querySelector('.resource-focus-button').offsetWidth`)
    await click('.resource-focus-button')
    await wait(`!document.querySelector('.titlebar') && !!document.querySelector('.app-body.resource-focused')`, 'Focus mode did not hide the title bar')
    const exitButton = await run(`(() => {
      const button = document.querySelector('.resource-focus-button[aria-pressed="true"]')
      return { text: button.textContent.trim(), width: button.offsetWidth, title: button.title,
        label: button.getAttribute('aria-label'), icon: button.querySelector('svg')?.getBoundingClientRect().width > 0 }
    })()`)
    assert.equal(exitButton.text, '', 'The exit focus button should only show its icon')
    assert.ok(exitButton.icon && exitButton.label && exitButton.title.includes('Esc'), 'Missing exit icon, accessible label or shortcut hint')
    assert.equal(exitButton.width, focusWidth, 'Focus mode expanded the toolbar button')
    if (process.platform === 'win32') {
      await wait(`document.querySelectorAll('.tabs-window-controls .tb-window').length === 3 && !!document.querySelector('.tabs-window-controls [title="还原"]')`, 'The three window controls did not move to the tab bar')
      await click('.tabs-window-controls [title="还原"]')
      await until(() => !win.isMaximized(), 'Restore in the tab bar did not restore the window')
      await wait(`!!document.querySelector('.tabs-window-controls [title="最大化"]')`, 'The tab bar did not update the maximize icon')
      await click('.tabs-window-controls [title="最大化"]')
      await until(() => win.isMaximized(), 'Maximize in the tab bar did not maximize the window')
    }
    win.webContents.focus()
    await run(`document.querySelector('.html-view').focus(); undefined`)
    await wait(`document.activeElement?.matches('iframe.html-view')`, 'HTML iframe did not acquire focus')
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
    await wait(`!!document.querySelector('.titlebar') && !document.querySelector('.tabs-window-controls')`, 'Escape in the HTML frame did not restore the title bar')
    await click('.resource-focus-button')
    await wait(`!!document.querySelector('.app-body.resource-focused')`, 'Could not re-enter focus mode')
    await run(`document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); undefined`)
    await wait(`!!document.querySelector('.titlebar')`, 'Parent Escape did not restore the title bar')
    await click('.resource-focus-button')
    await wait(`!!document.querySelector('.app-body.resource-focused')`, 'Could not re-enter focus mode for the icon check')
    await click('.resource-focus-button')
    await wait(`!!document.querySelector('.titlebar') && !document.querySelector('.app-body.resource-focused')`, 'Clicking the exit icon did not restore the layout')
    await click('.reader-mode-switch')
    await wait(`!!document.querySelector('.code-editor-host')`, 'HTML source remains available through the mode switch')
    await click('[aria-label="预览已保存的文件"]')
    await wait(`!!document.querySelector('.html-view')`, 'Could not return from HTML source to the preview')
    await openDoc('diagram.svg')
    await wait(`!!document.querySelector('.svg-preview')`, 'A new SVG tab should open its preview')
    await openDoc('plain.txt')
    await wait(`document.querySelector('.txt-view')?.textContent.includes('Plain-text preview fixture')`, 'A new text tab should open in reading mode')
    await openDoc('note.md')
    await wait(`!!document.querySelector('.prose')?.textContent.includes('批注目标') && !!document.getElementById('ap-ann-097')`, 'Annotation fixture did not load')
    assert.equal(await run(`document.querySelector('.ap-empty-state')`), null)

    await click('[aria-label="展开批注"]')
    await wait(`CSS.highlights.get('ann-open')?.size === 1 && !!document.querySelector('.annotation-bubble [data-annotation-id="ann-097"]')`, 'Annotation highlight or bubble is missing')
    const bubblePoint = await run(`(() => { const rect = document.querySelector('.annotation-bubble [data-annotation-id="ann-097"]').getBoundingClientRect(); return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) } })()`)
    win.webContents.sendInputEvent({ type: 'mouseMove', ...bubblePoint })
    await wait(`document.querySelector('.annotation-bubble-preview')?.textContent.includes('批注预览内容')`, 'Annotation hover preview is missing').catch(async error => {
      console.error('[bubble]', await run(`document.querySelector('.annotation-bubble')?.outerHTML`))
      throw error
    })
    await click('.annotation-bubble [data-annotation-id="ann-097"]')
    await run(`(() => {
      const prose = document.querySelector('.prose')
      prose.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
      prose.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      document.dispatchEvent(new Event('selectionchange'))
    })()`)
    await wait(`(() => { const range = [...(CSS.highlights.get('ann-open') ?? [])][0]; return CSS.highlights.get('ann-open')?.size === 1 && range?.startContainer.isConnected })()`, 'Annotation highlight was stale or lost after pointer interaction')
    assert.equal(await run(`!!document.querySelector('#ap-ann-097 [aria-label="编辑批注"], #ap-ann-097 [aria-label="完成"], #ap-ann-097 [aria-label="重开"]')`), false)
    await select('#ap-ann-097 select[aria-label="处理状态"]', 'done')
    await wait(`CSS.highlights.get('ann-done')?.size === 1 && document.querySelector('#ap-ann-097 select').value === 'done'`, 'Annotation status dropdown did not update the highlight')
    await select('#ap-ann-097 select[aria-label="处理状态"]', 'open')
    // The smoke window is deliberately hidden; Chromium rejects OS clipboard writes
    // without focus. Capture the Clipboard API payload instead of showing a window.
    await run(`window.__copied097 = ''; Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { window.__copied097 = text }, readText: async () => window.__copied097 } }); undefined`)
    await click('#ap-ann-097 [aria-label="复制批注内容"]')
    assert.equal(await run('window.__copied097'), '批注预览内容')
    await click('#ap-ann-097 .ap-card-text')
    await wait(`document.querySelector('#ap-ann-097 textarea')?.value === '批注预览内容'`, 'Clicking annotation text did not enter editing')
    await fill('#ap-ann-097 textarea', '批注内容已编辑')
    await clickText('#ap-ann-097 button', '保存')
    await wait(`document.querySelector('#ap-ann-097 .ap-card-text')?.textContent === '批注内容已编辑'`, 'Inline annotation edit did not save')
    assert.ok(await run(`[...document.querySelectorAll('#ap-ann-097 > .ap-card-ops > button')].every(button => button.getBoundingClientRect().width <= 40)`), 'Annotation buttons exceed their maximum width')

    await click('[aria-label="收起批注"]')
    await chooseProject('第二项目')
    await chooseProject('第一项目')
    await wait(`document.querySelector('.document-margin.hidden') && document.querySelector('[aria-label="展开批注"]')`, 'Collapsed annotation panel was not remembered')
    await click('[aria-label="展开批注"]')
    await chooseProject('第二项目')
    await chooseProject('第一项目')
    await wait(`document.querySelector('.document-margin.expanded:not(.hidden)')`, 'Expanded annotation panel was not remembered')

    const scriptRow = byText('.tree-doc .doc-name', 'run.cjs') + '?.closest("button")'
    await wait(`!!${scriptRow}`, 'Script file tree entry did not restore')
    await until(async () => {
      await run(`${scriptRow}?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); undefined`)
      return run(`!!${byText('.ctx-item', '执行脚本')}`)
    }, 'Script context menu did not open')
    await clickText('.ctx-item', '执行脚本')
    await wait(`!!document.querySelector('.app-dialog .btn-primary')`, 'Script confirmation did not open')
    await click('.app-dialog .btn-primary')
    await wait(`document.querySelector('.script-output')?.dataset.status === 'success'`, 'Script did not finish')
    await click('[aria-label="收起输出"]')
    await chooseProject('第二项目')
    await chooseProject('第一项目')
    await wait(`document.querySelector('.script-output.collapsed') && !document.querySelector('.script-output pre')`, 'Script output did not remain collapsed after project switching')

    await run(`document.querySelector('.sb-tree').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); undefined`)
    await clickText('.ctx-item', '新建文件夹')
    await fill('.tree-name-input', 'empty-v097')
    await run(`document.querySelector('.tree-name-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); undefined`)
    await wait(`!!document.querySelector('[data-resource-directory="empty-v097"]')`, 'New empty root directory is not visible')
    assert.ok(fs.statSync(path.join(first, 'empty-v097')).isDirectory())

    const projectRow = byText('.sb-proj-list .proj-name', '第一项目') + '?.closest(".proj-item")'
    assert.equal(await run(`document.querySelectorAll('.proj-count').length`), 0, 'Project document counts are still visible')
    await run(`${projectRow}?.querySelector('.proj-pin').click(); undefined`)
    await wait(`${projectRow}?.querySelector('.proj-pin').getAttribute('aria-pressed') === 'true'`, 'Hover pin did not pin the project')
    await run(`${projectRow}?.querySelector('.proj-pin').click(); undefined`)
    await wait(`${projectRow}?.querySelector('.proj-pin').getAttribute('aria-pressed') === 'false'`, 'Hover pin did not unpin the project')

    await click('[data-resource-directory="nested"]')
    await wait(`!!document.querySelector('[data-resource-directory="nested/child"]')`, 'Nested directory did not expand')
    await run(`(() => {
      const transfer = new DataTransfer()
      document.querySelector('[data-resource-directory="nested/child"]').dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: transfer }))
      const tree = document.querySelector('.sb-tree')
      tree.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: transfer }))
      tree.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }))
    })()`)
    await wait(`!!document.querySelector('[data-resource-directory="child"]')`, 'Nested folder could not be dropped onto the tree root')
    assert.ok(fs.statSync(path.join(first, 'child')).isDirectory())

    await select('.terminal-new', 'local:cmd')
    await wait(`document.querySelector('.terminal-session[data-session-id] .xterm-rows') && document.querySelector('.resource-bottom').dataset.status === 'ready'`, 'CMD terminal did not start')
    const sessionId = await run(`document.querySelector('.terminal-session[data-session-id]').dataset.sessionId`)
    await run(`window.timber.terminalWrite(${JSON.stringify(sessionId)}, 'echo TIMBER_V097\\r')`)
    await wait(`document.querySelector('.terminal-session[data-session-id="${sessionId}"] .xterm-rows').textContent.includes('TIMBER_V097')`, 'Real terminal output did not reach xterm')
    await select('.terminal-new', 'local:cmd')
    await wait(`document.querySelectorAll('.terminal-session[data-session-id]').length === 2`, 'Second terminal tab did not start')
    const secondSession = await run(`document.querySelector('.terminal-session:not([hidden])').dataset.sessionId`)
    assert.notEqual(secondSession, sessionId)
    await click('.terminal-tab.active .terminal-tab-close')
    await wait(`!document.querySelector('.terminal-session[data-session-id="${secondSession}"]')`, 'Closing a terminal tab did not dispose its view')
    await wait(`document.querySelector('.terminal-session[data-session-id="${sessionId}"]:not([hidden]) .xterm-rows').textContent.includes('TIMBER_V097')`, 'Existing terminal did not restore its scrollback')
    await click('[aria-label="搜索终端"]')
    await fill('.terminal-search input', 'TIMBER_V097')
    await wait(`document.querySelector('.terminal-search input').value === 'TIMBER_V097'`, 'Terminal search did not accept a query')
    await click('[aria-label="关闭搜索"]')
    await chooseProject('第二项目')
    const secondProjectSession = await wait(`document.querySelector('.resource-bottom[data-status="ready"] .terminal-session:not([hidden])')?.dataset.sessionId`, 'Open terminal did not follow the second local project')
    assert.notEqual(secondProjectSession, sessionId)
    const secondProjectInfo = await run(`window.timber.terminalAttach(${JSON.stringify(secondProjectSession)})`)
    assert.equal(secondProjectInfo.cwd, second)
    await chooseProject('第一项目')
    await wait(`document.querySelector('.terminal-session[data-session-id="${sessionId}"]:not([hidden]) .xterm-rows').textContent.includes('TIMBER_V097')`, 'Project switching did not preserve and replay terminal output')
    await click('[aria-label="重启终端"]')
    const restartedSession = await wait(`(() => {
      const session = document.querySelector('.terminal-session:not([hidden])')
      return session?.dataset.sessionId !== '${sessionId}' && document.querySelector('.resource-bottom').dataset.status === 'ready' ? session.dataset.sessionId : null
    })()`, 'Restarting a terminal did not create a ready replacement session')
    assert.notEqual(restartedSession, sessionId)
    await run(`window.timber.terminalWrite(${JSON.stringify(restartedSession)}, 'echo TIMBER_RESTART_097\\r')`)
    await wait(`document.querySelector('.terminal-session[data-session-id="${restartedSession}"]:not([hidden]) .xterm-rows').textContent.includes('TIMBER_RESTART_097')`, 'Restarted terminal did not accept input and return output')

    await click('.proj-remote-off')
    await wait(`document.querySelector('.tb-context-name')?.textContent === ${JSON.stringify(remoteEntry.name)}`, 'Remote terminal project did not connect')
    await wait(`!!document.querySelector('button.terminal-new') && !document.querySelector('select.terminal-new')`, 'Remote project exposed a transport or local shell picker')
    const remoteSession = await wait(`document.querySelector('.resource-bottom[data-status="ready"] .terminal-session:not([hidden])')?.dataset.sessionId`, 'Open terminal did not follow the remote project')
    const remoteInfo = await run(`window.timber.terminalAttach(${JSON.stringify(remoteSession)})`)
    assert.equal(remoteInfo.kind, 'remote')
    assert.equal(remoteInfo.cwd, remoteRoot)
    await run(`window.timber.terminalWrite(${JSON.stringify(remoteSession)}, 'echo remote-root > terminal-proof.txt\\r')`)
    await until(() => fs.existsSync(path.join(remoteProject, 'terminal-proof.txt')), 'Remote shell did not execute from the project root')
    await run(`window.timber.terminalWrite(${JSON.stringify(remoteSession)}, 'cd nested\\r')`)
    if (distro) await wait(`document.querySelector('.terminal-context')?.textContent.endsWith('/nested')`, 'Remote shell did not report its changed working directory')
    await click('[aria-label="重启终端"]')
    const restartedRemote = await wait(`(() => {
      const id = document.querySelector('.resource-bottom[data-status="ready"] .terminal-session:not([hidden])')?.dataset.sessionId
      return id && id !== ${JSON.stringify(remoteSession)} ? id : null
    })()`, 'Remote terminal did not restart')
    await run(`window.timber.terminalWrite(${JSON.stringify(restartedRemote)}, 'echo remote-restart > terminal-restart.txt\\r')`)
    await until(() => fs.existsSync(path.join(remoteProject, 'terminal-restart.txt')), 'Remote restart did not return to the project root')
    await openDoc(remotePage)
    const remoteUrl = `${remoteBase}/raw/${remoteEntry.id}/${encodeURIComponent(remotePage)}`
    const remoteFrame = await until(() => win.webContents.mainFrame.frames.find((child) => child.url === remoteUrl), 'Remote HTML did not load')
    await until(() => remoteFrame.executeJavaScript('document.images[0]?.naturalWidth === 33 && getComputedStyle(document.body).color === "rgb(17, 34, 51)"'), 'Relative image or CSS was lost on the remote project')
    const openRemoteHtml = async () => {
      await run(`document.querySelector('.doc-tab.active').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 155, clientY: 120 })); undefined`)
      await wait(`!!${byText('.ctx-item', '在默认应用中打开')}`, 'No remote browser action')
      await clickText('.ctx-item', '在默认应用中打开')
    }
    await openRemoteHtml()
    await until(() => openedUrls.includes(remoteUrl), 'Remote opener received a wrong URL')
    const opens = openedUrls.length
    win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://127.0.0.1/*'] }, (details, cb) => {
      cb({ cancel: details.url === remoteUrl && details.method === 'HEAD' })
    })
    await openRemoteHtml()
    await wait(`[...document.querySelectorAll('.toast-err')].some(n => n.textContent.includes('无法连接文件服务'))`, 'An unavailable remote file was not reported')
    assert.equal(openedUrls.length, opens, 'An unreachable URL was passed to the OS')
    win.webContents.session.webRequest.onBeforeRequest(null)
    await run(`document.querySelector('.proj-item.active').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 155, clientY: 120 })); undefined`)
    await wait(`!!${byText('.ctx-item', '断开远程连接')}`, 'Remote project menu did not open')
    await clickText('.ctx-item', '断开远程连接')
    await wait(`!!document.querySelector('.proj-remote-off')`, 'Remote disconnect did not leave a reconnect entry')
    await wait(`window.timber.terminalAttach(${JSON.stringify(restartedRemote)}).then(t => !t)`, 'Disconnected remote terminal was retained')
    await chooseProject('第一项目')
    await wait(`!!document.querySelector('.terminal-session[data-session-id="${restartedSession}"]:not([hidden])')`, 'The local terminal was replaced after visiting a remote project')

    await chooseTheme('light')
    await verifyDiagramBackground('light')
    await chooseTheme('dark')
    await verifyDiagramBackground('dark')
    console.log(`PASS: v${app.getVersion()} preview, focus chrome, system HTML opening, project terminals (${distro ?? 'second sidecar'}), and existing resource workflows`)
  }

  Promise.all([app.whenReady(), remotePort]).then(async ([, port]) => {
    await import(pathToFileURL(path.join(appRoot, 'out/main/index.js')).href)
    await test(port)
  })
    .then(() => app.quit(), error => {
      console.error(error?.stack ?? error)
      process.exitCode = 1
      app.once('will-quit', () => app.exit(1))
      app.quit()
    })
}
