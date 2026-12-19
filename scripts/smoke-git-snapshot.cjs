// Verifies read-only Git snapshots across resources, architecture and history.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { execFileSync, spawnSync } = require('node:child_process')
const root = path.resolve(__dirname, '..')

if (!process.versions.electron || process.env.ELECTRON_RUN_AS_NODE) {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(require('electron'), [__filename], { cwd: root, env, stdio: 'inherit', windowsHide: true, timeout: 150_000 })
  if (result.error) console.error(result.error.message)
  process.exitCode = result.status ?? 1
} else {
  const { app, BrowserWindow, shell } = require('electron')
  const openedUrls = []
  shell.openExternal = async (url) => { openedUrls.push(url) }
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'timber-git-snapshot-'))
  const project = path.join(fixture, 'project')
  const profile = path.join(fixture, 'profile')
  const archRequests = []
  fs.mkdirSync(project, { recursive: true })
  const write = (name, content) => {
    const file = path.join(project, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
  }
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=Snapshot Smoke', '-c', 'user.email=snapshot@example.test', '-c', 'commit.gpgSign=false', ...args
  ], { cwd: project, windowsHide: true, encoding: 'utf8', stdio: 'pipe' }).trim()
  git('init', '-q')
  write('README.md', '# Snapshot old\n\n![icon](assets/icon.svg)\n')
  write('快照 页面.html', '<!doctype html><link rel="stylesheet" href="assets/style.css"><img src="assets/icon.svg">')
  write('assets/style.css', 'body{color:rgb(54, 32, 10)}')
  write('src/old.ts', "export const version = 'old'\n")
  write('src/module.ts', "export const moduleName = 'old-module'\n")
  write('revision.conf', 'historic_value\n')
  write('assets/icon.svg', '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="12"><text y="10">old-icon</text></svg>\n')
  git('add', '.')
  git('commit', '-qm', 'snapshot old')
  const oldSha = git('rev-parse', 'HEAD')
  git('tag', 'snapshot-old')
  write('README.md', '# Snapshot current\n\n![icon](assets/icon.svg)\n')
  write('assets/style.css', 'body{color:rgb(10, 32, 54)}')
  write('src/new.ts', "export const version = 'new'\n")
  write('src/module.ts', "export const moduleName = 'new-module'\n")
  write('revision.conf', 'workspace_value\n')
  write('assets/icon.svg', '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="12"><text y="10">new-icon</text></svg>\n')
  fs.rmSync(path.join(project, 'src/old.ts'))
  git('add', '-A')
  git('commit', '-qm', 'snapshot current')
  const currentSha = git('rev-parse', 'HEAD')
  write('README.md', '# Working tree\n\n![icon](assets/icon.svg)\n')
  write('src/untracked.ts', 'export const untracked = true\n')

  fs.mkdirSync(path.join(profile, 'sidecar-data'), { recursive: true })
  fs.writeFileSync(path.join(profile, 'sidecar-data/projects.json'), JSON.stringify({ projects: [{
    id: 'snapshot-fixture', path: project, name: 'Snapshot fixture', docCount: 1, addedAt: new Date().toISOString()
  }] }))
  app.on('will-quit', () => app.exit(process.exitCode || 0))
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)
  app.getAppPath = () => root
  app.getVersion = () => require('../package.json').version
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
  app.on('browser-window-created', (_event, win) => {
    console.log('snapshot smoke: window created')
    win.setSize(1280, 850)
    win.webContents.setBackgroundThrottling(false)
    win.show = () => {}
    win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://127.0.0.1/*'] }, (details, callback) => {
      const url = new URL(details.url)
      if (url.pathname.endsWith('/arch/spec')) archRequests.push(url.searchParams.get('ref'))
      callback({})
    })
  })

  let win
  const run = source => win.webContents.executeJavaScript(source, true).catch(cause => {
    throw new Error('Renderer check failed: ' + source, { cause })
  })
  const wait = async (source, message) => {
    let lastError
    for (const end = Date.now() + 35_000; Date.now() < end;) {
      try { if (typeof source === 'function' ? await source() : await run(source)) return } catch (error) { lastError = error }
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    throw new Error(message, { cause: lastError })
  }
  const query = selector => `document.querySelector(${JSON.stringify(selector)})`
  const click = selector => run(`${query(selector)}.click(); undefined`)
  const treeFile = name => `.sb-tree .tree-doc[title="${name}"]`
  const choose = (selector, value) => run(`(() => {
    const select = ${query(selector)}
    select.value = ${JSON.stringify(value)}
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })()`)
  const chooseView = async value => {
    await run("if (!document.querySelector('.tb-view-menu')) document.querySelector('.tb-view-trigger').click(); undefined")
    await wait(`!!document.querySelector('.tb-view-menu [data-view="${value}"]:not(:disabled)')`, 'Workspace view unavailable: ' + value)
    await click(`.tb-view-menu [data-view="${value}"]`)
  }
  const openReadme = async expected => {
    await wait(`!!${query(treeFile('README.md'))}`, 'README tree row is not available')
    await click(treeFile('README.md'))
    await wait(`document.querySelector('.prose')?.textContent.includes(${JSON.stringify(expected)})`, 'README did not show ' + expected)
  }
  const selectSidebarTab = async label => {
    const control = `[...document.querySelectorAll('.sb-tabs button')].find(button => button.textContent.trim() === ${JSON.stringify(label)})`
    await wait(`!!(${control})`, 'Sidebar tab is unavailable: ' + label)
    await run(`${control}.click(); undefined`)
  }
  const sectionToggle = label => `.git-section-toggle[data-git-section=${JSON.stringify(label)}]`
  const openCommitHistory = async () => {
    await wait(`!!${query(sectionToggle('提交记录'))}`, 'Commit history toggle is missing')
    if (await run(`${query(sectionToggle('提交记录'))}.getAttribute('aria-expanded') !== 'true'`)) await click(sectionToggle('提交记录'))
    await wait(`!!document.querySelector('.git-history .history-filters')`, 'Commit history did not expand')
  }

  app.whenReady().then(() => {
    console.log('snapshot smoke: loading main')
    return import(pathToFileURL(path.join(root, 'out/main/index.js')).href)
  }).then(() => console.log('snapshot smoke: main imported')).then(async () => {
    await wait(() => !!(win = BrowserWindow.getAllWindows()[0]), 'No Timber window')
    await wait(`!!${query(treeFile('README.md'))}`, 'Snapshot project did not load')
    await openReadme('Working tree')
    assert.equal(await run(`${query('[data-editor="muya"]')}.contentEditable`), 'true')
    await selectSidebarTab('Git')
    await wait(`!!document.querySelector('.git-tree [aria-label="资源与架构版本"]')`, 'Version control is not inside the Git sidebar tab')
    assert.equal(await run(`!!document.querySelector('.resource-workspace > .workspace-revision-control')`), false)
    await wait(`document.querySelector('.git-history .history-side-head span')?.textContent === '2 条提交'`, 'Git sidebar did not load commit history')
    assert.equal(await run(`[...document.querySelectorAll('.workspace-revision-control button')].some(button => button.textContent.includes('提交 SHA'))`), false)
    const sectionFonts = await run(`['更改', '提交记录'].map(label => {
      const style = getComputedStyle(document.querySelector('.git-section-toggle[data-git-section="' + label + '"] strong'))
      return [style.fontFamily, style.fontSize, style.fontWeight, style.lineHeight]
    })`)
    assert.deepEqual(sectionFonts[0], sectionFonts[1])
    assert.equal(await run(`${query(sectionToggle('提交记录'))}.getAttribute('aria-expanded')`), 'false')
    assert.ok(await run(`${query(sectionToggle('更改'))}.closest('.git-change-section').querySelectorAll('.git-row').length > 0`))
    await openCommitHistory()
    await wait(`document.querySelectorAll('.git-history .hv-row').length === 2`, 'Commit history rows did not open')
    assert.equal(await run(`${query(sectionToggle('更改'))}.getAttribute('aria-expanded')`), 'false')
    assert.equal(await run(`${query(sectionToggle('更改'))}.closest('.git-change-section').querySelectorAll('.git-row').length`), 0)
    const accordionSizes = await run(`({
      history: document.querySelector('.git-history').getBoundingClientRect().height,
      changes: document.querySelector('.git-list').getBoundingClientRect().height
    })`)
    assert.ok(accordionSizes.history > accordionSizes.changes * 3, JSON.stringify(accordionSizes))
    await click(sectionToggle('更改'))
    await wait(`!document.querySelector('.git-history .history-filters')`, 'Opening changes did not collapse commit history')
    assert.ok(await run(`${query(sectionToggle('更改'))}.closest('.git-change-section').querySelectorAll('.git-row').length > 0`))
    await click(sectionToggle('更改'))
    await wait(`${query(sectionToggle('更改'))}.getAttribute('aria-expanded') === 'false'`, 'Changes section did not collapse')
    await wait(`!!document.querySelector('.git-history .history-filters')`, 'Collapsing changes did not expand commit history')
    assert.equal(await run(`${query(sectionToggle('提交记录'))}.getAttribute('aria-expanded')`), 'true')
    await click(sectionToggle('更改'))
    await wait(`!document.querySelector('.git-history .history-filters')`, 'Reopening changes did not collapse commit history')
    await openCommitHistory()
    console.log('snapshot smoke: consistent accordion sections with expanded commit history')
    await choose('[aria-label="资源与架构版本"]', 'refs/tags/snapshot-old')
    await wait(`${query('[data-workspace-revision]')}.dataset.workspaceRevision === ${JSON.stringify(oldSha)}`, 'Tag did not resolve to its immutable commit')
    assert.equal(await run(`document.querySelector('.sb-tabs button.active')?.textContent.trim()`), 'Git')
    await selectSidebarTab('文件')
    await wait(`!!${query(treeFile('README.md'))}`, 'Snapshot file tree did not load')
    await openReadme('Snapshot old')
    console.log('snapshot smoke: old README')
    assert.equal(await run(`${query('[data-editor="muya"]')}.contentEditable`), 'false')
    assert.equal(await run(`!!${query('.resource-save-button')}`), false)
    assert.equal(await run(`!!${query('.ap-compose')}`), false)
    await wait(`!!document.querySelector('.mu-inline-image img')`, 'Snapshot Markdown image did not render')
    const imageUrl = await run(`document.querySelector('.mu-inline-image img')?.src`)
    const imageBody = await (await fetch(imageUrl)).text()
    assert.ok(imageUrl.includes(`/raw/snapshot-fixture/git/${oldSha}/assets/icon.svg`), imageUrl)
    assert.ok(imageBody.includes('old-icon'))
    console.log('snapshot smoke: image')
    const htmlName = '快照 页面.html'
    await wait(`!!${query(treeFile(htmlName))}`, 'Snapshot HTML row did not load')
    await click(treeFile(htmlName))
    const htmlUrl = new URL(encodeURIComponent(htmlName), imageUrl.replace(/assets\/icon\.svg$/, '')).href
    await wait(() => win.webContents.mainFrame.frames.some((frame) => frame.url === htmlUrl), 'HTML did not use its immutable URL')
    const htmlFrame = win.webContents.mainFrame.frames.find((frame) => frame.url === htmlUrl)
    await wait(() => htmlFrame.executeJavaScript('document.images[0]?.naturalWidth === 20 && getComputedStyle(document.body).color === "rgb(54, 32, 10)"'), 'Snapshot HTML used the wrong image or CSS version')
    await run(`${query(treeFile(htmlName))}.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 120 })); undefined`)
    const menuAction = "[...document.querySelectorAll('.ctx-item')].find(el => el.textContent.trim() === '在默认应用中打开')"
    await wait(`!!${menuAction}`, 'Snapshot HTML opener missing')
    await run(`${menuAction}.click(); undefined`)
    await wait(() => openedUrls.includes(htmlUrl), 'Snapshot browser action lost its commit or escaped the project')
    console.log('snapshot smoke: immutable HTML, image and CSS')

    await run(`[...document.querySelectorAll('.sb-tree .tree-dir')].find(node => node.querySelector('.dir-name')?.textContent === 'assets').click(); undefined`)
    await wait(`!!${query(treeFile('assets/icon.svg'))}`, 'SVG file is missing from the snapshot')
    await click(treeFile('assets/icon.svg'))
    await wait(`${query('.svg-preview-image:not([hidden])')}?.naturalWidth === 20`, 'SVG preview did not render the selected commit')
    await click('.reader-mode-switch[aria-checked="false"]')
    await wait(`${query('.code-editor-host')}?.dataset.readOnly === 'true' && ${query('.code-editor-host .view-lines')}?.textContent.includes('old-icon')`,
      'SVG source did not show the read-only version from the selected commit')
    assert.equal(await run(`!!${query('.resource-save-button')}`), false)

    await run(`[...document.querySelectorAll('.sb-tree .tree-dir')].find(node => node.querySelector('.dir-name')?.textContent === 'src').click(); undefined`)
    await wait(`!!${query(treeFile('src/old.ts'))}`, 'Deleted file is missing from the old snapshot')
    assert.equal(await run(`!!${query(treeFile('src/new.ts'))} || !!${query(treeFile('src/untracked.ts'))}`), false)
    await click(treeFile('src/old.ts'))
    await wait(`(${query('.code-editor-host')})?.dataset.readOnly === 'true' && document.querySelector('.code-editor-host')?.textContent.includes("'old'")`, 'Monaco did not open the read-only snapshot')
    console.log('snapshot smoke: Monaco')
    await run(`${query(treeFile('README.md'))}.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 120 })); undefined`)
    await wait(`!!${query('.ctx-menu')}`, 'Snapshot context menu did not open')
    assert.equal(await run(`[...document.querySelectorAll('.ctx-item')].some(node => ['重命名', '删除…', '新建文件', '执行脚本'].includes(node.textContent))`), false)
    await run('document.body.click()')
    assert.equal(fs.readFileSync(path.join(project, 'README.md'), 'utf8'), '# Working tree\n\n![icon](assets/icon.svg)\n')
    console.log('snapshot smoke: resource checks passed')

    await selectSidebarTab('Git')
    await openCommitHistory()
    await wait(`document.querySelector('.git-history .hv-row[data-sha="${oldSha}"]')?.classList.contains('selected')`, 'Git history did not mark the active snapshot')
    assert.equal(await run(`document.querySelector('.git-commit textarea')?.disabled`), true)
    assert.equal(await run(`!!document.querySelector('.git-entire-entry')`), false)
    await click(`.git-history .hv-row[data-sha="${currentSha}"]`)
    await wait(`${query('[data-workspace-revision]')}.dataset.workspaceRevision === ${JSON.stringify(currentSha)}`, 'Commit row did not switch the workspace snapshot')
    await selectSidebarTab('文件')
    await openReadme('Snapshot current')
    console.log('snapshot smoke: commit row switched snapshot')

    await selectSidebarTab('Git')
    await openCommitHistory()
    await click(`[data-commit-detail="${oldSha}"]`)
    await wait(`document.querySelector('.tb-view-trigger')?.dataset.view === 'history'`, 'Commit detail action did not open history')
    await wait(`document.querySelectorAll('.hv-row').length === 2 && !!${query('.hv-row[data-sha="' + oldSha + '"]')}`, 'History did not list both fixture commits')
    await wait(`!!${query('.cd-browse-files')}`, 'Commit snapshot action is missing')
    await click('.cd-browse-files')
    console.log('snapshot smoke: browse clicked')
    await wait(`document.querySelector('.tb-view-trigger')?.dataset.view === 'resources'`, 'History action did not return to resources')
    await selectSidebarTab('Git')
    await wait(`${query('[data-workspace-revision]')}.dataset.workspaceRevision === ${JSON.stringify(oldSha)}`, 'History action did not open the commit snapshot')
    await selectSidebarTab('文件')
    await openReadme('Snapshot old')
    console.log('snapshot smoke: history opened snapshot')
    await chooseView('history')
    await wait(`!!${query('.hv-row[data-sha="' + oldSha + '"] .hv-browsing')}`, 'History did not mark the browsed commit')
    assert.equal(await run(`${query('[aria-label="历史分支或标签"]')}.value`), 'HEAD')
    console.log('snapshot smoke: history marker')

    await chooseView('architecture')
    console.log('snapshot smoke: architecture selected')
    await wait(`[...document.querySelectorAll('.av-field select')].some(select => select.value === ${JSON.stringify(oldSha)})`, 'Architecture did not follow the workspace commit')
    await wait(`document.querySelector('.av-frame')?.ariaLabel === '架构图'`, 'Architecture snapshot did not render')
    await wait(() => archRequests.includes(oldSha), 'Architecture analysis did not read the selected commit')
    assert.equal(await run(`[...document.querySelectorAll('button')].find(node => node.textContent === 'UA 图谱')?.disabled`), true)
    await run(`[...document.querySelectorAll('button')].find(node => node.textContent === '对比').click(); undefined`)
    await wait(`[...document.querySelectorAll('.av-field select')].length === 2`, 'Architecture comparison did not open')
    const comparison = await run(`[...document.querySelectorAll('.av-field select')].map(select => select.value)`)
    assert.deepEqual(comparison, [oldSha, 'HEAD'])

    await run(`[...document.querySelectorAll('button')].find(node => node.textContent === '架构图').click(); undefined`)
    await wait(`[...document.querySelectorAll('.av-field select')].length === 1`, 'Architecture snapshot mode did not return')
    await choose('.av-field select', 'HEAD')
    await wait(`!${query('.workspace-revision-control.snapshot')}`, 'Returning from architecture did not restore the worktree')
    await chooseView('resources')
    await selectSidebarTab('Git')
    await wait(`!${query('.workspace-revision-control.snapshot')}`, 'Returning from architecture did not restore the worktree')
    await selectSidebarTab('文件')
    await wait(`document.querySelector('.prose')?.textContent.includes('Working tree') && ${query('[data-editor="muya"]')}.contentEditable === 'true'`, 'Worktree content and editing did not restore')
    assert.equal(fs.existsSync(path.join(project, 'src/untracked.ts')), true)
    // Editing one URI and browsing the same path at a commit must preserve Monaco's undo stack.
    const modelText = query('.code-editor-host .view-lines') + '?.textContent'
    const focusEditor = async () => {
      win.webContents.focus()
      await run(`${query('.code-editor-host textarea')}.focus()`)
    }
    const key = (keyCode) => {
      for (const type of ['keyDown', 'keyUp']) win.webContents.sendInputEvent({ type, keyCode, modifiers: ['control'] })
    }
    await wait(`!!${query(treeFile('revision.conf'))}`, 'Working tree did not finish loading')
    await click(treeFile('revision.conf'))
    await wait(modelText + '?.includes("workspace_value")', 'Working file did not open')
    await focusEditor()
    key('Home')
    await win.webContents.insertText('X')
    await wait(modelText + '?.includes("Xworkspace_value") && !!document.querySelector(".doc-tab.active .tab-close.dirty")', 'Working file could not be edited')
    await selectSidebarTab('Git')
    await choose('[aria-label="资源与架构版本"]', 'refs/tags/snapshot-old')
    await wait(`${query('[data-workspace-revision]')}.dataset.workspaceRevision === ${JSON.stringify(oldSha)}`, 'Could not revisit first commit')
    await selectSidebarTab('文件')
    await wait(`!!${query(treeFile('revision.conf'))}`, 'File missing from old tree')
    await click(treeFile('revision.conf'))
    await wait(modelText + '?.includes("historic_value")', 'Historical content did not open')
    await run('document.querySelector(".doc-tab .tab-close.dirty").closest(".doc-tab").click(); undefined')
    await wait(modelText + '?.includes("Xworkspace_value")', 'Snapshot overwrote live editor state')
    await focusEditor()
    key('Z')
    await wait(modelText + '?.includes("workspace_value") && !document.querySelector(".doc-tab.active .tab-close.dirty")',
      'Undo history lost after viewing historical source at the same path')
    assert.equal(fs.readFileSync(path.join(project, 'revision.conf'), 'utf8'), 'workspace_value\n')
    console.log('snapshot smoke: same-path snapshot preserved the dirty working editor and undo history')
    console.log('PASS: immutable Git tree/docs/assets, read-only editors, history navigation, architecture snapshots and independent comparison')
  }).then(() => app.quit(), error => { console.error(error?.stack ?? error); process.exitCode = 1; app.quit() })
}
