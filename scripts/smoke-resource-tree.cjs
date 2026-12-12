// Exercises the installed-shape renderer against an isolated project and sidecar.
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const root = path.resolve(__dirname, '..')

if (!process.versions.electron || process.env.ELECTRON_RUN_AS_NODE) {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const run = spawnSync(require('electron'), [__filename], { cwd: root, env, windowsHide: true, stdio: 'inherit', timeout: 100_000 })
  if (run.error) console.error(run.error)
  process.exitCode = run.status ?? 1
} else {
  const { app, BrowserWindow } = require('electron')
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'timber-resources-smoke-'))
  const project = path.join(fixture, 'project')
  const profile = path.join(fixture, 'profile')
  const requests = []
  let simulateOldServer = false
  for (const [name, content] of [
    ['README.md', '# Resource fixture\n'], ['config.yaml', 'project_name: fixture\n'], ['package.json', '{"name":"fixture"}\n'],
    ['src/main.ts', 'export const example = 42\n'], ['notes.custom', 'A project file without a built-in format selector\n'],
    ['RUNME', 'run the resource fixture\n'], ['node_modules/not-a-project-file.yaml', 'skip: true\n'],
    ['检查 & 输出.cjs', 'console.log("脚本执行成功"); console.error("stderr-ok"); process.exitCode = 7\n'],
    ['slow-script', '#!/usr/bin/env node\nconsole.log("started"); setTimeout(() => console.log("late"), 12000)\n'],
    ['unopened/deep/needle-target.conf', 'full_tree_lookup=true\n'],
    ...Array.from({ length: 205 }, (_, index) => [`unopened/deep/entry-${String(index).padStart(3, '0')}.txt`, 'data\n']),
    ...Array.from({ length: 435 }, (_, index) => [`dense/part-${String(index).padStart(3, '0')}.txt`, 'data\n'])
  ]) {
    const file = path.join(project, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content, 'utf8')
  }
  fs.mkdirSync(path.join(profile, 'sidecar-data'), { recursive: true })
  fs.writeFileSync(path.join(profile, 'sidecar-data/projects.json'), JSON.stringify({ projects: [{
    id: 'resource-fixture', path: project, name: 'Resource fixture', docCount: 1, addedAt: new Date().toISOString()
  }] }))
  app.setPath('userData', profile)
  app.getAppPath = () => root
  app.getVersion = () => require('../package.json').version
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
  app.on('will-quit', () => app.exit(process.exitCode || 0))
  app.on('browser-window-created', (_event, win) => {
    win.webContents.setBackgroundThrottling(false)
    win.on('show', () => win.hide())
    win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://127.0.0.1/*'] }, (details, callback) => {
      const url = new URL(details.url)
      if (url.pathname.startsWith('/api/projects/resource-fixture/')) {
        requests.push({ path: url.pathname, method: details.method, params: Object.fromEntries(url.searchParams) })
        if (simulateOldServer && details.method === 'GET' && url.pathname.endsWith('/tree') &&
            (url.searchParams.has('dir') || url.searchParams.has('nameQuery'))) {
          // An older sidecar ignores paging and filename-search options.
          for (const key of ['dir', 'offset', 'limit', 'revision', 'nameQuery', 'focus']) url.searchParams.delete(key)
          callback({ redirectURL: url.href })
          return
        }
      }
      callback({})
    })
  })

  async function until(check, message) {
    let lastError
    for (const end = Date.now() + 17_000; Date.now() < end;) {
      try { const result = await check(); if (result) return result } catch (error) { lastError = error }
      await new Promise(resolve => setTimeout(resolve, 80))
    }
    throw new Error(message, { cause: lastError })
  }

  async function test() {
    const win = await until(() => BrowserWindow.getAllWindows()[0], 'No Timber window')
    const run = code => win.webContents.executeJavaScript(code)
    const query = selector => `document.querySelector(${JSON.stringify(selector)})`
    const row = name => query(`.sb-tree .tree-doc[title="${name}"]`)
    const click = target => run(`${target}.click(); undefined`)
    const field = (target, value) => run(`(() => {
      const input = ${target};
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)});
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    const treeGets = () => requests.filter(item => item.method === 'GET' && item.path.endsWith('/tree') && !item.params.nameQuery)
    const treeChecks = () => requests.filter(item => item.method === 'POST' && item.path.endsWith('/tree/changes'))
    const rootFiles = ['README.md', 'config.yaml', 'package.json', 'notes.custom', 'RUNME']
    const rootRows = rootFiles.map(row).join(' && ')
    const filter = query('.pf-filter')
    await until(() => run(`!!(${rootRows})`), 'Unfiltered resource tree omitted project files')
    assert.equal(await run(`${filter}.getAttribute('aria-pressed')`), 'false')
    assert.ok(await run(`!!${query('.resource-sidebar .sb-proj-ops button[title="重新扫描文件"]')}`), 'The refresh button was removed with the add button')
    assert.equal(await run(`!!${query('.resource-sidebar .sb-proj-ops button[title^="新建"]')}`), false, 'The add button is still in the resource toolbar')
    assert.ok(treeGets().length > 0 && treeGets().every(item => item.params.dir === '' && item.params.all === '1'),
      'Startup should only request the visible root and one filter mode')
    assert.equal(await run(`![...document.querySelectorAll('.sb-tree .dir-name')].some(n => n.textContent === 'node_modules')`), true,
      'Excluded dependency folders should not crowd out the project tree')
    await click(`[...document.querySelectorAll('.sb-tree .tree-dir')].find(n => n.querySelector('.dir-name')?.textContent === 'src')`)
    await until(() => run(`!!(${row('src/main.ts')})`), 'Nested TypeScript file is missing')
    assert.ok(treeGets().some(item => item.params.dir === 'src'), 'Expanding a directory did not request its children')

    // A wide directory pages in place, rather than appending ever more rows.
    const nextPage = query('[data-resource-tree-page="next"]')
    const prevPage = query('[data-resource-tree-page="prev"]')
    await click(`[...document.querySelectorAll('.sb-tree .tree-dir')].find(n => n.querySelector('.dir-name')?.textContent === 'dense')`)
    await until(() => run(`!!(${row('dense/part-000.txt')}) && !(${row('dense/part-200.txt')}) && !!${nextPage}`), 'Large directory did not load one bounded first page')
    await click(nextPage)
    await until(() => run(`!!(${row('dense/part-200.txt')}) && !(${row('dense/part-000.txt')}) && !!${prevPage}`), 'Next page appended or omitted directory rows')
    await click(prevPage)
    await until(() => run(`!!(${row('dense/part-000.txt')}) && !(${row('dense/part-200.txt')})`), 'Previous directory page did not restore its rows')
    await click(`[...document.querySelectorAll('.sb-tree .tree-dir')].find(n => n.querySelector('.dir-name')?.textContent === 'dense')`)

    const search = query('input[placeholder="搜索文件与内容…"]')
    const clear = query('.resource-sidebar button[aria-label="清空搜索"]')
    const srcDir = query('[data-resource-directory="src"]')
    assert.equal(await run(`!!${clear}`), false, 'An empty search should not show a clear button')
    await field(search, 'needle-target')
    await until(() => run(`Array.from(document.querySelectorAll('[data-resource-name-result]')).some(n => n.textContent.includes('needle-target.conf'))`),
      'Filename search could not find a file in an unopened branch')
    assert.ok(await run(`(() => {
      const field = ${search}.getBoundingClientRect()
      const button = ${clear}?.getBoundingClientRect()
      return button && button.width > 0 && button.left >= field.left + field.width / 2 &&
        button.right <= field.right && button.top >= field.top && button.bottom <= field.bottom
    })()`), 'The clear button was not displayed inside the right edge of the search field')
    assert.ok(requests.some(item => item.params.nameQuery === 'needle-target'), 'Filename search did not use the independent endpoint')
    assert.ok(!treeGets().some(item => item.params.dir?.startsWith('unopened')), 'Searching eagerly expanded the unopened branch')
    await click(`Array.from(document.querySelectorAll('[data-resource-name-result]')).find(n => n.textContent.includes('needle-target.conf'))`)
    await until(() => run(`document.querySelector('.code-editor-host')?.dataset.codePath?.endsWith('needle-target.conf')`), 'A collapsed-branch filename result did not open')
    await run(`document.querySelector('.doc-tab.active').dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); undefined`)
    await click(clear)
    await until(() => run(`!!(${row('src/main.ts')}) && ${search}.value === '' && !${clear}`),
      'Clearing the search did not restore the open directory and empty the input')
    assert.equal(await run(`document.activeElement === ${search}`), true, 'Clearing search did not refocus the input')

    await run(`if (document.hidden) Object.defineProperty(document, 'hidden', { configurable: true, value: false }); undefined`)
    const checkCount = treeChecks().length
    {
      await run(`window.dispatchEvent(new Event('focus')); undefined`)
      await until(() => treeChecks().length > checkCount, 'Visible directories did not use a metadata change check')
      const before = treeGets().length
      const priorCheck = treeChecks().length
      await until(() => treeChecks().length > priorCheck, 'No follow-up check for unchanged directories')
      assert.equal(treeGets().length, before, 'Unchanged directories were downloaded again')
      fs.writeFileSync(path.join(project, 'src/external.ts'), 'export const external = true\n')
      await until(() => run(`!!(${row('src/external.ts')})`), 'External file creation did not refresh the open directory')
      assert.deepEqual(treeGets().slice(before).map(item => item.params.dir), ['src'], 'Refreshing src reloaded an unrelated directory')
    }

    const beforeCreate = treeGets().length
    await run(`${srcDir}.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 200 })); undefined`)
    await click(`[...document.querySelectorAll('.ctx-item')].find(button => button.textContent === '新建文件夹')`)
    const nameInput = query('.tree-name-input')
    await field(nameInput, 'created-in-timber')
    await run(`${nameInput}.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); undefined`)
    await until(() => run(`!!document.querySelector('[data-resource-directory="src/created-in-timber"]')`), 'New empty folder did not appear in the open directory')
    assert.equal(fs.statSync(path.join(project, 'src', 'created-in-timber')).isDirectory(), true)
    assert.deepEqual(treeGets().slice(beforeCreate).map(item => item.params.dir), ['src'], 'In-app creation reloaded an unrelated directory')

    await run(`${row('README.md')}.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 200 })); undefined`)
    await click(`[...document.querySelectorAll('.ctx-item')].find(button => button.textContent === '重命名')`)
    await field(nameInput, 'invalid:name.md')
    await run(`${nameInput}.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); undefined`)
    await until(() => run(`${nameInput}?.value === 'invalid:name.md' && !${nameInput}.readOnly`), 'Invalid rename did not remain editable after Enter')
    await run(`${nameInput}.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: ${search} })); undefined`)
    await until(() => run(`!${nameInput} && !!${row('README.md')}`), 'Invalid rename did not restore the previous filename on blur')
    assert.equal(fs.existsSync(path.join(project, 'README.md')), true)
    assert.equal(fs.existsSync(path.join(project, 'invalid:name.md')), false)

    await run(`${srcDir}.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 200 })); undefined`)
    await click(`[...document.querySelectorAll('.ctx-item')].find(button => button.textContent === '新建文件')`)
    await field(nameInput, 'invalid:name')
    await run(`${nameInput}.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: ${search} })); undefined`)
    await until(() => run(`!!${row('src/新建 Markdown 文档.md')}`), 'Invalid new-file name did not fall back to a default document on blur')
    assert.equal(fs.readFileSync(path.join(project, 'src', '新建 Markdown 文档.md'), 'utf8'), '# 新建 Markdown 文档\n\n')

    await click(filter)
    await until(() => run(`(${filter}.getAttribute('aria-pressed') === 'true') && !!(${row('README.md')}) && !(${row('config.yaml')} || ${row('package.json')} || ${row('src/main.ts')} || ${row('notes.custom')})`),
      'Document-only mode did not hide source, configuration and unlisted files')
    await click(filter)
    await until(() => run(`(${filter}.getAttribute('aria-pressed') === 'false') && !!(${rootRows})`), 'Turning document filtering off did not restore all files')
    await click(row('config.yaml'))
    await until(() => run(`document.querySelector('.code-editor-host')?.dataset.codePath?.endsWith('config.yaml') &&
      [...document.querySelectorAll('.code-editor-host .view-line')].some(n => n.textContent.includes('project_name'))`),
    'A YAML source from the resource tree did not open in the code editor')
    fs.writeFileSync(path.join(project, 'config.yaml'), 'updated_project_name: external-change\n')
    await run(`window.dispatchEvent(new Event('focus')); undefined`)
    await until(() => run(`[...document.querySelectorAll('.code-editor-host .view-line')].some(n => n.textContent.includes('external-change'))`),
      'The active document no longer receives external updates')

    const reveal = async (target) => {
      await run(`${target}.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 120 })); undefined`)
      await until(() => run(`[...document.querySelectorAll('.ctx-item')].some(n => n.textContent === '在文件树中显示')`), 'Reveal in file tree was missing from the context menu')
      await click(`[...document.querySelectorAll('.ctx-item')].find(n => n.textContent === '在文件树中显示')`)
      await until(() => run(`(${row('unopened/deep/needle-target.conf')})?.dataset.resourceRevealed === 'true' &&
        document.activeElement === (${row('unopened/deep/needle-target.conf')})`), 'The file was not expanded, highlighted and focused')
    }
    const resourceSidebar = query('.tb-btns button[title^="右侧边栏"]')
    await click(resourceSidebar)
    await until(() => run('!document.querySelector(".resource-sidebar")'), 'The resource panel could not be hidden')
    await reveal(`[...document.querySelectorAll('.doc-tab')].find(tab => tab.querySelector('.tab-name')?.textContent === 'needle-target.conf')`)
    assert.ok(treeGets().some(item => item.params.dir === 'unopened/deep' && item.params.focus === 'needle-target.conf'))
    await click(filter)
    await until(() => run(`${filter}.getAttribute('aria-pressed') === 'true'`), 'Document filter did not activate')
    await field(search, 'an unrelated search')
    await click(query('.sb-tabs button[title="最近打开的文件"]'))
    await until(() => run(`!!document.querySelector('.rf-item[title="unopened/deep/needle-target.conf"]')`), 'Recent files did not retain the opened target')
    await reveal(query('.rf-item[title="unopened/deep/needle-target.conf"]'))
    assert.equal(await run(`${filter}.getAttribute('aria-pressed')`), 'false', 'Revealing a non-document did not make source files visible')
    assert.equal(await run(`${search}.value`), '', 'The previous search hid the revealed item')

    const scriptAction = '[...document.querySelectorAll(".ctx-item")].find(item => item.textContent === "执行脚本")'
    const checkOutputIcons = async (labels) => {
      const icons = await run(`[...document.querySelectorAll('.script-output-bar button svg')].map(svg => {
        const button = svg.closest('button')
        const box = button.getBoundingClientRect()
        const icon = svg.getBoundingClientRect()
        return { label: button.ariaLabel, offset: (icon.top + icon.bottom - box.top - box.bottom) / 2 }
      })`)
      assert.deepEqual(icons.map(icon => icon.label), labels)
      for (const { label, offset } of icons) {
        assert.ok(Math.abs(offset) <= 0.5, `${label} icon is ${offset}px off center vertically`)
      }
    }
    const runMenu = async (target) => {
      await run(`${target}.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 240, clientY: 180 })); undefined`)
      await until(() => run(`!!(${scriptAction})`), 'Missing script action')
      await click(scriptAction)
      await until(() => run('!!document.querySelector(".app-dialog .btn-primary")'), 'Script confirmation did not open')
    }
    assert.equal(requests.some(r => r.path.endsWith('/script') && r.method === 'POST'), false)
    await runMenu(row('检查 & 输出.cjs'))
    assert.match(await run('document.querySelector("#dialog-description").textContent'), /检查 & 输出\.cjs.*Node\.js/s)
    await click(query('.app-dialog [data-cancel]'))
    assert.equal(requests.some(r => r.path.endsWith('/script') && r.method === 'POST'), false, 'Cancelled script was executed')
    await runMenu(row('检查 & 输出.cjs'))
    await click(query('.app-dialog .btn-primary'))
    await until(() => run('document.querySelector(".script-output")?.dataset.status === "failed"'), 'Nonzero exit status missing')
    assert.match(await run('document.querySelector(".script-output").textContent'), /退出码 7.*脚本执行成功.*stderr-ok/s)
    await click(row('slow-script'))
    await until(() => run('document.querySelector(".doc-tab.active .tab-name")?.textContent === "slow-script" && !!document.querySelector(".code-editor-host")'), 'Extensionless script tab did not open')
    await runMenu(query('.doc-tab.active'))
    await click(query('.app-dialog .btn-primary'))
    await until(() => run('document.querySelector(".script-output pre")?.textContent.includes("started")'), 'Script did not stream its output')
    await checkOutputIcons(['收起输出', '复制输出'])
    await click(query('.script-stop'))
    await until(() => run('document.querySelector(".script-output")?.dataset.status === "stopped"'), 'Stop did not cancel a running script')
    await checkOutputIcons(['收起输出', '复制输出', '关闭输出'])
    await click(query('.script-output [aria-label="收起输出"]'))
    await checkOutputIcons(['展开输出', '复制输出', '关闭输出'])
    await click(query('.script-output [aria-label="关闭输出"]'))
    assert.equal(await run('!!document.querySelector(".script-output")'), false)
    await click(row('检查 & 输出.cjs'))
    await until(() => run('document.querySelector(".code-editor-host")?.dataset.codePath === "检查 & 输出.cjs" && !!document.querySelector(".code-editor-host textarea")'), 'Script editor did not open')
    win.webContents.focus()
    await win.webContents.executeJavaScript('document.querySelector(".code-editor-host textarea").focus()', true)
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Home', modifiers: ['control'] })
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Home', modifiers: ['control'] })
    await win.webContents.insertText('console.log("saved draft"); ')
    await until(() => run('!!document.querySelector(".resource-save-button")'), 'Edited script was not dirty')
    await runMenu(query('.doc-tab.active'))
    assert.equal(await run('document.querySelector(".app-dialog .btn-primary").textContent'), '保存并执行')
    await click(query('.app-dialog .btn-primary'))
    await until(() => run('document.querySelector(".script-output pre")?.textContent.includes("saved draft")'), 'Run did not use the saved draft')
    assert.match(fs.readFileSync(path.join(project, '检查 & 输出.cjs'), 'utf8'), /saved draft/)
    assert.equal(requests.filter(r => r.path.endsWith('/script') && r.method === 'POST').length, 3)

    const brand = await run(`(async () => {
      const node = document.querySelector('.tb-name')
      const fonts = await document.fonts.load('500 14px "Inter Variable"', node.textContent)
      const style = getComputedStyle(node)
      return { label: node.textContent, font: style.fontFamily, weight: style.fontWeight, size: style.fontSize,
        height: style.lineHeight, tracking: style.letterSpacing, loaded: fonts.some(font => font.status === 'loaded') }
    })()`)
    assert.match(brand.font, /Inter Variable/)
    assert.deepEqual({ ...brand, font: undefined }, {
      label: 'Timber', font: undefined, weight: '500', size: '14px', height: '20px', tracking: '-0.35px', loaded: true
    })
    // Verify that the old response is reused for expansion and filename search.
    simulateOldServer = true
    requests.length = 0
    win.webContents.reload()
    await until(() => treeGets().some(item => !Object.hasOwn(item.params, 'dir')), 'Legacy mode did not request the old response shape')
    await until(() => run(`!!(${rootRows})`), 'Legacy tree no longer renders')
    const legacyCount = treeGets().length
    assert.equal(legacyCount, 2, 'The root capability probe should redirect to only one old tree request')
    if (!await run(`!!(${row('src/main.ts')})`)) await click(srcDir)
    await until(() => run(`!!(${row('src/main.ts')})`), 'Legacy expansion did not use cached children')
    await field(search, 'needle-target')
    await until(() => run(`!!document.querySelector('[data-resource-name-result="unopened/deep/needle-target.conf"]')`), 'Legacy filename search did not use the cached tree')
    assert.equal(treeGets().length, legacyCount, 'Legacy browsing downloaded the recursive tree again')
    assert.ok(!requests.some(item => item.params.nameQuery), 'Legacy search should not request another recursive tree')
    console.log('PASS: lazy resource directories, bounded pages, deep filename search and clear, selective refresh, filters, tab and recent-file reveal, script execution, streaming and cancellation, legacy support and title typography')
  }

  app.whenReady().then(() => import(pathToFileURL(path.join(root, 'out/main/index.js')).href)).then(test)
    .then(() => app.quit(), error => { console.error(error?.stack ?? error); process.exitCode = 1; app.quit() })
}
