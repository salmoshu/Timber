// Exercises the production main/preload/renderer with an isolated profile and temporary documents.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { spawn, spawnSync } = require('node:child_process')
const root = path.resolve(__dirname, '..')
const temp = path.join(root, 'tmp', 'app-smoke-' + (process.env.TIMBER_APP_SMOKE_ID || Date.now()))
const projectDir = path.join(temp, 'folder with spaces')
const first = path.join(projectDir, '首次打开 & 空格.md')
const second = path.join(projectDir, 'second.markdown')
const extraDocs = Array.from({ length: 18 }, (_, index) => `overflow-${String(index + 1).padStart(2, '0')}.md`)
const longDoc = 'progressive.md'

if (!process.versions.electron || process.env.ELECTRON_RUN_AS_NODE) {
  fs.mkdirSync(temp, { recursive: true })
  const env = { ...process.env, TIMBER_APP_SMOKE_ID: path.basename(temp).replace('app-smoke-', '') }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(require('electron'), [__filename, first], { cwd: root, windowsHide: true, env, stdio: ['ignore', 'pipe', 'pipe'] })
  let diagnostics = ''
  child.stdout.on('data', chunk => { diagnostics += chunk })
  child.stderr.on('data', chunk => { diagnostics += chunk })
  child.on('error', error => { console.error(error); process.exitCode = 1 })
  child.on('exit', code => {
    const report = path.join(temp, 'result.json')
    if (fs.existsSync(report)) console.log(fs.readFileSync(report, 'utf8'))
    if (code) console.error(diagnostics.slice(-12000))
    process.exitCode = code || 0
  })
} else {
  const { app, BrowserWindow } = require('electron')
  app.on('will-quit', () => app.exit(process.exitCode || 0))
  app.setPath('userData', path.join(temp, 'profile'))
  app.getAppPath = () => root
  app.getVersion = () => require('../package.json').version
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
  app.on('browser-window-created', (_event, window) => {
    window.webContents.setBackgroundThrottling(false)
    // Leave the initially hidden renderer painting across reloads. Showing and
    // immediately hiding a window discards the capture surface on Windows.
    // The separate startup smoke exercises actual maximization and visibility.
    window.maximize = () => {}
    window.show = () => {}
  })
  const secondary = process.env.TIMBER_APP_SMOKE_SECONDARY === '1'
  let ordinaryDir
  if (!secondary) {
    fs.mkdirSync(path.join(temp, 'profile/sidecar-data'), { recursive: true })
    fs.mkdirSync(projectDir, { recursive: true })
    fs.writeFileSync(first, '# first-open\n\nAnnotation text.\n')
    fs.writeFileSync(second, '# second-open\n\n![large](large.png)\n')
    fs.copyFileSync(path.join(root, 'build/icon.png'), path.join(projectDir, 'large.png'))
    fs.writeFileSync(path.join(projectDir, 'index.ts'), 'export const answer = 42\n')
    for (const name of extraDocs) fs.writeFileSync(path.join(projectDir, name), `# ${name}\n`)
    // Many short lines and task items, like a yearly journal. The old 32K
    // character threshold missed this even though it builds hundreds of blocks.
    const longChecklist = [
      '# Long document', 'Read the [shared reference][example] below.',
      ...Array.from({ length: 12 }, (_, section) => [
        `## Section ${section + 1}`,
        ...Array.from({ length: 58 }, (_, i) => i % 3 === 0 ? `- 记录 ${i + 1}` : `- [ ] 复核 ${i + 1}`)
      ]).flat(),
      '## Continuation sentinel', '[example]: https://example.com/timber'
    ].join('\n\n')
    if (longChecklist.length >= 32 * 1024) throw new Error('Compact checklist fixture must stay below the old character threshold')
    fs.writeFileSync(path.join(projectDir, longDoc), longChecklist)
    const gitCommand = (args, input) => {
      const result = spawnSync('git', args, { cwd: projectDir, encoding: 'utf8', input, stdio: 'pipe' })
      if (result.status !== 0) throw new Error('Git fixture setup failed: ' + result.stderr)
      return result.stdout.trim()
    }
    const git = (...args) => gitCommand(args)
    const identity = ['-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.com']
    git('init')
    git('add', '.')
    git(...identity, 'commit', '-m', 'initial', '-m', '扫描入口与依赖，并记录校验结果。')
    git('tag', 'smoke-base')
    fs.writeFileSync(path.join(projectDir, 'index.ts'), 'export const answer = 43\n')
    const checkpoint = '01M0123456789ABCDEFGHJKMNP'
    const legacy = 'ab0123456789'
    git(...identity, 'commit', '-am', 'fix: update answer', '-m', `Entire-Checkpoint: ${checkpoint}\nEntire-Checkpoint: ${legacy}`)
    fs.mkdirSync(path.join(projectDir, 'docs/questions'), { recursive: true })
    fs.writeFileSync(path.join(projectDir, 'docs/questions/Q1-双差.md'), '# Q1\n')
    fs.writeFileSync(path.join(projectDir, 'docs/questions/Q2-宽巷.md'), '# Q2\n')

    const codeTree = git('rev-parse', 'HEAD^{tree}')
    const side = git(...identity, 'commit-tree', codeTree, '-p', 'smoke-base', '-m', 'smoke parallel change')
    const merge = git(...identity, 'commit-tree', codeTree, '-p', 'HEAD', '-p', side, '-m', 'smoke merge')
    git('update-ref', 'refs/heads/smoke-merge', merge)

    const blob = (content) => gitCommand(['hash-object', '-w', '--stdin'], content)
    const tree = (...entries) => gitCommand(['mktree'], entries.join('\n') + '\n')
    const session = tree(
      `100644 blob ${blob('{"session_id":"codex-smoke","agent":"codex","model":"smoke-model","files_touched":["index.ts"]}')}\tmetadata.json`,
      `100644 blob ${blob('更新测试用的答案')}\tprompt.txt`,
      `100644 blob ${blob([
        { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>不应显示内部路径</environment_context>' }] } },
        { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '更新测试用的答案' }] } },
        { type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch' } },
        { type: 'assistant', content: [{ type: 'text', text: '答案已更新。\n\n**修改已完成。**' }] },
        { type: 'user', content: [{ type: 'text', text: '接着检查差异' }] },
        { type: 'assistant', content: [{ type: 'text', text: '差异检查完成。' }] }
      ].map(JSON.stringify).join('\n'))}\tfull.jsonl`
    )
    const checkpointTree = (id) => tree(
      `040000 tree ${session}\t0`,
      `100644 blob ${blob(JSON.stringify({
        checkpoint_id: id, branch: 'smoke',
        sessions: [{ metadata: '0/metadata.json', prompt: '0/prompt.txt', transcript: '0/full.jsonl' }]
      }))}\tmetadata.json`
    )
    const modernCommit = git(...identity, 'commit-tree', checkpointTree(checkpoint), '-m', 'modern checkpoint')
    git('update-ref', `refs/entire/checkpoints/01/${checkpoint}`, modernCommit)
    const legacyTree = tree(`040000 tree ${tree(`040000 tree ${checkpointTree(legacy)}\t${legacy.slice(2)}`)}\t${legacy.slice(0, 2)}`)
    git('update-ref', 'refs/heads/entire/checkpoints/v1', git(...identity, 'commit-tree', legacyTree, '-m', 'legacy checkpoint'))
    // The fixture must be outside the Timber worktree, including when the checkout ignores tmp/.
    ordinaryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'timber-ordinary-'))
    for (const [file, source] of [
      ['浏览页/index.ts', "import { read } from '../服务/core'\nexport const value = read()\n"],
      ['服务/core.ts', 'export function read() { return 42 }\n']
    ]) {
      const absolute = path.join(ordinaryDir, file)
      fs.mkdirSync(path.dirname(absolute), { recursive: true })
      fs.writeFileSync(absolute, source)
    }
    if (spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: ordinaryDir, stdio: 'ignore' }).status === 0) {
      throw new Error('Ordinary directory fixture is accidentally inside a Git worktree')
    }
    fs.writeFileSync(path.join(temp, 'profile/sidecar-data/projects.json'), JSON.stringify({ projects: [
      { id: 'smoke-folder', name: 'Project folder', path: projectDir, addedAt: new Date().toISOString(), docCount: 2 },
      { id: 'smoke-ordinary', name: 'Ordinary folder', path: ordinaryDir, addedAt: new Date().toISOString(), docCount: 0 }
    ] }))
  }
  let win
  const consoleErrors = []
  const checks = []
  const screenshotWarnings = []
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
  const evaluate = source => win.webContents.executeJavaScript(source, true)
  const choose = (selector, value) => evaluate(`(() => {
    const select = document.querySelector(${JSON.stringify(selector)})
    select.value = ${JSON.stringify(value)}
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })()`)
  const openViewMenu = async () => {
    await evaluate("if (!document.querySelector('.tb-view-menu')) document.querySelector('.tb-view-trigger').click(); undefined")
    await wait(() => evaluate("!!document.querySelector('.tb-view-menu')"), 'Workspace menu did not open')
  }
  const chooseView = async (value) => {
    await openViewMenu()
    const selector = JSON.stringify(`.tb-view-menu [data-view="${value}"]:not(:disabled)`)
    await wait(() => evaluate(`!!document.querySelector(${selector})`), 'Workspace view is not available: ' + value)
    await evaluate(`document.querySelector(${selector}).click()`)
    await wait(() => evaluate(`document.querySelector('.tb-view-trigger').dataset.view === ${JSON.stringify(value)}`), 'Workspace view did not change')
  }
  const fill = (selector, value) => evaluate(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)})
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, ${JSON.stringify(value)})
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  const screenshot = async (name, optional = false) => {
    // Wake a hidden compositor before taking the review image. A capture without
    // priming can return the previous page, and an invisible RAF can stay paused.
    let timer
    try {
      const capture = async () => {
        for (let attempt = 0; ; attempt++) {
          try { return await win.webContents.capturePage(undefined, { stayAwake: true }) }
          catch (error) {
            if (!String(error).includes('Current display surface not available') || attempt >= 4) throw error
            await pause(150)
          }
        }
      }
      const captured = await Promise.race([
        (async () => {
          await capture()
          await pause(150)
          return capture()
        })(),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Screenshot timed out: ' + name)), 15000) })
      ])
      fs.writeFileSync(path.join(temp, name), captured.toPNG())
    } catch (error) {
      // The final overview is diagnostic; Windows can discard a hidden surface
      // after reload even though all live DOM and native-input checks passed.
      if (!optional || !String(error).includes('Current display surface not available')) throw error
      screenshotWarnings.push({ name, error: String(error) })
    } finally { clearTimeout(timer) }
  }
  const wait = async (predicate, message, timeout = 20000) => {
    const end = Date.now() + timeout
    while (Date.now() < end) {
      if (await predicate()) return
      await pause(80)
    }
    throw new Error(message)
  }
  const check = (condition, message) => { if (!condition) throw new Error(message) }
  const key = (keyCode, modifiers = []) => {
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
  }
  const timeout = secondary ? null : setTimeout(() => {
    fs.writeFileSync(path.join(temp, 'result.json'), JSON.stringify({ passed: false, error: 'Application smoke timed out', checks, consoleErrors }))
    process.exitCode = 1
    app.quit()
  }, 180_000)

  import(pathToFileURL(path.join(root, 'out/main/index.js')).href).then(async () => {
    if (secondary) return
    try {
      await wait(() => { win = BrowserWindow.getAllWindows()[0]; return !!win }, 'Main window was not created')
      win.webContents.on('console-message', (_event, level, message) => { if (level >= 3) consoleErrors.push(message) })
      await wait(() => evaluate("document.querySelector('.prose')?.textContent.includes('first-open')").catch(() => false), 'Cold-start Markdown argument was not opened')
      const logoSource = fs.readFileSync(path.join(root, 'resources', 'logo.svg'), 'utf8')
      check(await evaluate(`(async () => {
        const expected = new DOMParser().parseFromString(${JSON.stringify(logoSource)}, 'image/svg+xml').documentElement
        const titlebar = document.querySelector('.tb-wordmark > svg')
        const drawing = node => [...node.querySelectorAll('rect, path, circle')].map(shape =>
          [...shape.attributes].filter(attr => ['d', 'x', 'y', 'width', 'height', 'rx', 'cx', 'cy', 'r', 'stroke'].includes(attr.name))
            .map(attr => [attr.name, attr.value]))
        const favicon = document.querySelector('link[rel="icon"]')
        if (!titlebar || !favicon || JSON.stringify(drawing(titlebar)) !== JSON.stringify(drawing(expected))) return false
        const image = new Image()
        image.src = favicon.href
        await image.decode()
        return image.naturalWidth === image.naturalHeight && image.naturalWidth > 0
      })()`), 'Titlebar logo and packaged favicon must come from the current Timber artwork')
      checks.push('current source artwork renders in the titlebar and packaged favicon')
      const readingSwitch = '.reader-mode-switch'
      await evaluate(`document.querySelector('${readingSwitch} > span:last-child svg')
        .dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }))`)
      await wait(() => evaluate(`(() => {
        const control = document.querySelector('${readingSwitch}')
        const tip = document.querySelector('#timber-ui-hint:not([hidden])')
        return tip?.textContent === '切换到源码模式' && control.getAttribute('title') === '' && !control.querySelector('[title]')
      })()`), 'Reader mode should show one hint for the whole switch')
      await evaluate(`document.querySelector('${readingSwitch}').dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: document.body }))`)
      check(await evaluate("document.querySelector('[aria-label=\"源码模式\"]')?.getAttribute('aria-checked') === 'false'"), 'Markdown did not default to reading mode')
      win.webContents.send('update-status-changed', { type: 'update-available', version: '9.9.1' })
      await wait(() => evaluate("document.querySelector('.update-card .uc-title')?.textContent === '发现新版本 v9.9.1'"), 'The startup update card waited for download instead of announcing discovery')
      await evaluate("document.querySelector('.update-card button[aria-label=\"稍后\"]').click()")
      await wait(() => evaluate("!document.querySelector('.update-card')"), 'The startup update card cannot be dismissed')
      checks.push('Markdown defaults to reading and an update is announced before download')
      await openViewMenu()
      check(await evaluate("document.querySelector('.tb-view-trigger').dataset.view === 'resources' && [...document.querySelectorAll('.tb-view-menu button:disabled')].map(option => option.dataset.view).join(',') === 'history'"), 'A single file should offer Explore for knowledge without offering Git history')
      await evaluate("document.querySelector('.tb-view-menu [aria-checked=true]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))")
      await wait(() => evaluate("!document.querySelector('.tb-view-menu') && document.activeElement === document.querySelector('.tb-view-trigger')"), 'Workspace menu Escape did not restore focus')
      await openViewMenu()
      const titleBlank = await evaluate(`(() => {
        const area = document.querySelector('.tb-drag')
        const rect = area.getBoundingClientRect()
        const x = Math.round(rect.right - 20), y = Math.round(rect.top + rect.height / 2)
        return { x, y, blank: document.elementFromPoint(x, y) === area, region: getComputedStyle(area).getPropertyValue('-webkit-app-region') }
      })()`)
      check(titleBlank.blank && titleBlank.region === 'no-drag', 'Titlebar blank area remains a native dragging region with the menu open')
      win.webContents.sendInputEvent({ type: 'mouseDown', x: titleBlank.x, y: titleBlank.y, button: 'left', clickCount: 1 })
      win.webContents.sendInputEvent({ type: 'mouseUp', x: titleBlank.x, y: titleBlank.y, button: 'left', clickCount: 1 })
      await wait(() => evaluate("!document.querySelector('.tb-view-menu') && document.querySelector('.tb-view-trigger').dataset.view === 'resources' && getComputedStyle(document.querySelector('.tb-drag')).getPropertyValue('-webkit-app-region') === 'drag'"), 'Native click on titlebar whitespace did not dismiss the menu')
      const singleFileSidebar = await evaluate("!!document.querySelector('.resource-sidebar')")
      await chooseView('architecture')
      await wait(() => evaluate("!!document.querySelector('.explore-empty') && !!document.querySelector('[data-explore-pane=architecture]:disabled') && !!document.querySelector('.kb:not([hidden])')"), 'Knowledge was inaccessible without a folder selected')
      await chooseView('resources')
      if (!singleFileSidebar) await evaluate("document.querySelector('.tb-btns button[title^=右侧边栏][aria-pressed=true]')?.click()")
      await wait(() => evaluate("document.querySelector('.prose')?.textContent.includes('first-open')"), 'Returning from Explore did not restore the Markdown view')
      await openViewMenu()
      await evaluate("document.querySelector('.app-body').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))")
      await wait(() => evaluate("!document.querySelector('.tb-view-menu')"), 'Click on workspace whitespace did not dismiss the menu')
      checks.push('workspace dropdown closes on native titlebar whitespace and outside the menu')
      check(await evaluate("!document.querySelector('.writing-toolbar, .ann-pop')"), 'Removed Timber toolbars remain')
      check(await evaluate("document.querySelector('[aria-label=\"源码模式\"]')?.getAttribute('role') === 'switch' && document.querySelector('[aria-label=\"源码模式\"]')?.querySelectorAll('svg').length === 2 && document.querySelector('[aria-label=\"源码模式\"]')?.textContent.trim() === '' && document.querySelector('[aria-label=\"分页预览\"]')?.tagName === 'BUTTON' && document.querySelector('[aria-label=\"分页预览\"]')?.hasAttribute('aria-pressed') && document.querySelector('[aria-label=\"分页预览\"]')?.querySelector('svg') && document.querySelector('[aria-label=\"分页预览\"]')?.textContent.trim() === ''"), 'Read/source switch and page preview are not accessible icon controls')
      checks.push('cold-start file argument with Chinese, spaces and ampersand; single-file feature gates')

      const drag = await evaluate(`(() => {
        const walker = document.createTreeWalker(document.querySelector('.prose'), NodeFilter.SHOW_TEXT)
        let node
        while ((node = walker.nextNode())) if (node.data.includes('first-open')) break
        const range = document.createRange()
        range.selectNodeContents(node)
        const rect = range.getBoundingClientRect()
        return { startX: Math.round(rect.left + 2), endX: Math.round(rect.right - 2), y: Math.round(rect.top + rect.height / 2) }
      })()`)
      win.webContents.sendInputEvent({ type: 'mouseDown', x: drag.startX, y: drag.y, button: 'left', clickCount: 1 })
      for (let step = 1; step <= 8; step++) win.webContents.sendInputEvent({ type: 'mouseMove', x: Math.round(drag.startX + (drag.endX - drag.startX) * step / 8), y: drag.y, buttons: 1 })
      win.webContents.sendInputEvent({ type: 'mouseUp', x: drag.endX, y: drag.y, button: 'left', clickCount: 1 })
      await wait(() => evaluate("window.getSelection().toString().includes('first-open')"), 'Native drag selection disappeared')
      await wait(() => evaluate("Number(getComputedStyle(document.querySelector('.mu-format-picker-container')).opacity) === 1"), 'Native drag selection did not show the format toolbar')
      await evaluate(`(() => {
        window.__rangeRectOriginal = Range.prototype.getBoundingClientRect
        Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0)
        document.querySelector('.reader-body').dispatchEvent(new Event('scroll'))
      })()`)
      await pause(250)
      const recoveredToolbar = await evaluate(`(() => {
        const rect = document.querySelector('.mu-format-picker-container').getBoundingClientRect()
        return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, viewport: innerWidth, opacity: getComputedStyle(document.querySelector('.mu-format-picker-container')).opacity }
      })()`)
      check(recoveredToolbar.left > 24 && recoveredToolbar.top > 24 && recoveredToolbar.right <= recoveredToolbar.viewport && recoveredToolbar.opacity === '1', 'Detached text range moved the format toolbar to the application corner: ' + JSON.stringify(recoveredToolbar))
      await evaluate("Range.prototype.getBoundingClientRect = window.__rangeRectOriginal; delete window.__rangeRectOriginal; undefined")
      checks.push('format toolbar retains valid coordinates when a native text range is detached')
      check(await evaluate("Number(getComputedStyle(document.querySelector('.titlebar')).zIndex) > Number(getComputedStyle(document.querySelector('.tabs-bar')).zIndex)"), 'Block hover controls can overlap the titlebar')
      checks.push('native drag selection preserves the selected text and format toolbar')

      await evaluate("document.querySelector('[aria-label=\"源码模式\"]').click()")
      await wait(() => evaluate("!!document.querySelector('.CodeMirror textarea')"), 'Source switch did not mount CodeMirror')
      win.webContents.focus()
      await evaluate("document.querySelector('.CodeMirror').CodeMirror.focus()")
      key('A', ['control'])
      await win.webContents.insertText('# edited-native\n')
      await wait(() => evaluate("document.querySelector('.CodeMirror')?.textContent.includes('edited-native')"), 'Native source input did not reach the editor')
      const titlebarHeight = await evaluate("document.querySelector('.titlebar').getBoundingClientRect().height")
      check(Math.abs(titlebarHeight - 48) < 1, 'Titlebar does not use the 48px workspace chrome height: ' + titlebarHeight)
      check(await evaluate(`(() => {
        const rail = document.querySelector('.project-sidebar').getBoundingClientRect()
        const heading = document.querySelector('.tb-leading').getBoundingClientRect()
        return Math.abs(rail.right - heading.right) <= 1 &&
          document.querySelector('.tb-sidebar-toggle').getAttribute('aria-pressed') === 'true'
      })()`), 'Titlebar leading group is not aligned to the open project rail')
      check(await evaluate(`(() => {
        const preview = document.querySelector('.reader-preview-button').getBoundingClientRect()
        return [...document.querySelectorAll('.tabs-actions .rt-btn')].every(button => {
          const rect = button.getBoundingClientRect()
          return rect.width === preview.width && rect.height === preview.height
        })
      })()`), 'Focus and annotation buttons do not match the page-preview button size')
      check(await evaluate(`(() => {
        const name = document.querySelector('.doc-tab.active .tab-name').getBoundingClientRect()
        const dot = document.querySelector('.doc-tab.active .tab-close.dirty .tc-dot').getBoundingClientRect()
        return Math.abs((name.top + name.height / 2) - (dot.top + dot.height / 2)) <= 1
      })()`), 'Dirty dot is not vertically centered with the tab filename')
      checks.push('standard titlebar, matching tab action sizes and centered dirty indicator')
      key('Z', ['control'])
      await wait(() => evaluate("document.querySelector('.CodeMirror')?.textContent.includes('first-open')"), 'Native Ctrl+Z failed')
      key('Y', ['control'])
      await wait(() => evaluate("document.querySelector('.CodeMirror')?.textContent.includes('edited-native')"), 'Native Ctrl+Y failed')
      key('S', ['control'])
      await wait(() => fs.readFileSync(first, 'utf8') === '# edited-native\n', 'Single-file save did not reach the original file')
      checks.push('real keyboard undo, redo and save through production preload and sidecar')

      await evaluate("[...document.querySelectorAll('.sb-tabs button')].find(button => button.textContent.trim() === '最近').click()")
      await wait(() => evaluate("!!document.querySelector('.rf-item')"), 'Recent file is missing')
      await evaluate("document.querySelector('.rf-item').dispatchEvent(new MouseEvent('contextmenu', {bubbles:true,cancelable:true,clientX:1100,clientY:210}))")
      check(await evaluate("['打开文档','复制相对路径','复制绝对路径','在资源管理器中显示','从最近记录移除'].every(label => [...document.querySelectorAll('.ctx-item')].some(item => item.textContent === label))"), 'Recent-file context menu is incomplete')
      const exportFormats = ['导出 PDF', '导出 Word', '导出 HTML', '导出长图']
      const hasExports = menu => evaluate(`(() => {
        const items = [...document.querySelectorAll(${JSON.stringify(menu)} + ' .ctx-item')]
        return ${JSON.stringify(exportFormats)}.every(format => items.some(item => item.textContent.startsWith(format)))
      })()`)
      check(await hasExports('.ctx-menu'), 'Recent-file context menu does not have all Markdown exports')
      await evaluate("[...document.querySelectorAll('.ctx-item')].find(button => button.textContent === '从最近记录移除').click()")
      await wait(() => evaluate("!document.querySelector('.rf-item')"), 'Removing a recent entry did not refresh the list')
      check(fs.existsSync(first), 'Removing a recent entry deleted the document')
      checks.push('recent-file context menu and removal without deleting the file')

      await evaluate("document.querySelector('.proj-import').click()")
      await wait(() => evaluate("!!document.querySelector('.remote-dialog .rd-choice')"), 'Add-project choices did not open')
      check(await evaluate("document.querySelectorAll('.project-dialog :is(.st-close, .project-dialog-close)').length === 1"), 'Add-project dialog should only have one close button')
      await evaluate("[...document.querySelectorAll('.remote-dialog .rd-choice')].find(button => button.querySelector('.rd-choice-name')?.textContent === '本地文件夹').click()")
      await wait(() => evaluate("!!document.querySelector('.local-path-picker .path-selection-path')?.title && !!document.querySelector('.path-folder-icon svg')"), 'Local project directory picker did not open')
      check(await evaluate("document.querySelector('.path-list-head')?.textContent.includes('子文件夹') && !!document.querySelector('.path-folder-icon svg') && !!document.querySelector('.path-selection-meta')"), 'Directory picker is missing its structured list, icons or selection metadata')
      await screenshot('project-directory-picker.png')
      await evaluate("document.querySelector('.local-path-picker [data-cancel]').click()")
      await wait(() => evaluate("!document.querySelector('.local-path-picker')"), 'Directory picker did not close')
      await evaluate("document.querySelector('.project-dialog-close').click()")
      await wait(() => evaluate("!document.querySelector('.remote-dialog')"), 'Add-project dialog did not close')
      checks.push('structured project directory picker with folder counts and current selection')

      await evaluate("document.querySelector('.tb-set[title=\"设置\"]').click()")
      await wait(() => evaluate("!!document.querySelector('.theme-picker')"), 'Appearance settings did not open')
      check(await evaluate("[...document.querySelectorAll('.theme-option')].map(button => button.dataset.themeId).join(',') === 'system,light,dark,rose-pine-dawn,nord,catppuccin-mocha,everforest-dark'"), 'Appearance picker did not show the seven curated themes')
      const chooseStockPalette = async (label, theme, canvas) => {
        await evaluate(`Array.from(document.querySelectorAll('.theme-option')).find(button => button.textContent.trim().endsWith(${JSON.stringify(label)})).click()`)
        await wait(() => evaluate(`document.documentElement.dataset.palette === ${JSON.stringify(theme)} && document.documentElement.style.getPropertyValue('--Bg-Primary') === ${JSON.stringify(canvas)}`), 'Stock workspace palette did not apply: ' + theme)
        await pause(220) // Let the controls finish interpolating from the previous palette before capture.
      }
      await chooseStockPalette('深色', 'dark', '#111113')
      await screenshot('studio-settings-dark.png', true)
      await chooseStockPalette('浅色', 'light', '#fcfcfc')
      await screenshot('studio-settings-light.png', true)
      checks.push('seven curated appearances, including stock light and dark workspace palettes')
      await evaluate("[...document.querySelectorAll('.theme-option')].find(button => button.textContent.endsWith('Nord')).click()")
      await wait(() => evaluate("document.documentElement.dataset.palette === 'nord'"), 'Nord palette did not apply')
      await screenshot('settings-nord.png')
      check(await evaluate("!document.querySelector('[data-section=\"reading\"]')"), 'The old reading settings are still visible')
      await evaluate(`(() => {
        const original = window.fetch.bind(window)
        window.fetch = (input, init) => {
          if (!new URL(typeof input === 'string' || input instanceof URL ? input : input.url, location.href).pathname.endsWith('/api/ai/models')) return original(input, init)
          const provider = JSON.parse(init.body).agent
          const models = provider === 'codex' ? ['codex-default-smoke', 'codex-hide-smoke'] : ['kimi-default-fixture']
          return Promise.resolve(new Response(JSON.stringify({ models: models.map(id => ({ id, label: id })) }), { headers: { 'Content-Type': 'application/json' } }))
        }
      })()`)
      await evaluate("document.querySelector('[data-section=\"ai\"]').click()")
      await wait(() => evaluate("!!document.querySelector('[aria-label=\"一键生成提示词\"]')"), 'Architecture generation prompt is missing from AI settings')
      const timeoutField = '#architecture-timeout'
      check(await evaluate(`document.querySelector('${timeoutField}')?.valueAsNumber === 30`), 'Architecture deepening did not default to 30 minutes')
      const setTimeoutMinutes = async (value) => {
        await evaluate(`document.querySelector('${timeoutField}').focus()`)
        await fill(timeoutField, value)
        await evaluate(`document.querySelector('${timeoutField}').blur()`)
      }
      await setTimeoutMinutes('47')
      check(await evaluate("JSON.parse(localStorage.getItem('timber-settings')).ai.architectureTimeoutMinutes === 47"), 'Custom timeout did not persist')
      await setTimeoutMinutes('0')
      check(await evaluate(`document.querySelector('${timeoutField}').valueAsNumber === 47`), 'Invalid timeout replaced the saved value')
      checks.push('shared 30-minute architecture deadline, editable minutes and invalid-value handling')
      const defaultPrompt = await evaluate("document.querySelector('[aria-label=\"一键生成提示词\"]').value")
      check(defaultPrompt.includes('系统架构总览') && defaultPrompt.includes('14 个节点、18 条连线') &&
        defaultPrompt.includes('每个节点占唯一的 row/col'), 'Default prompt did not use the requested grid overview')
      await evaluate(`(() => {
        const input = document.querySelector('[aria-label="一键生成提示词"]')
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, '自定义架构提示词')
        input.dispatchEvent(new Event('input', {bubbles:true}))
      })()`)
      await evaluate("[...document.querySelectorAll('.ai-settings-heading button')].find(button => button.textContent === '恢复默认').click()")
      check(await evaluate("document.querySelector('[aria-label=\"一键生成提示词\"]').value") === defaultPrompt, 'Generation prompt reset did not restore the default')
      checks.push('grid-based system overview prompt, editable in settings and restored by reset')
      await evaluate(`(() => {
        const originalFetch = window.fetch.bind(window)
        window.__agentLoginCalls = 0
        window.__agentStatusOriginal = originalFetch
        window.fetch = (input, init) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
          const agent = /[?&]agent=(kimi|codex)(?:&|$)/.exec(url)?.[1]
          if (url.includes('/ai/cli/login')) {
            window.__agentLoginCalls++
            return Promise.resolve(new Response(JSON.stringify({ ok: true, message: 'login mocked' }), { status: 202, headers: { 'Content-Type': 'application/json' } }))
          }
          if (agent) return Promise.resolve(new Response(JSON.stringify({ ok: true, cli: agent, installed: true, authenticated: false }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
          return originalFetch(input, init)
        }
      })()`)
      await wait(() => evaluate("[...document.querySelectorAll('.ai-settings-heading button')].some(button => button.textContent === '重新检测' && !button.disabled)"), 'Initial Agent status check did not settle')
      await evaluate("[...document.querySelectorAll('.ai-settings-heading button')].find(button => button.textContent === '重新检测').click()")
      await wait(() => evaluate("document.querySelectorAll('.st-agent-card').length === 2 && [...document.querySelectorAll('.st-agent-status')].every(status => status.textContent === '未登录')"), 'Direct Kimi and Codex agent cards did not load their connection state')
      await evaluate("[...document.querySelectorAll('.st-agent-card')].find(card => card.textContent.includes('Kimi Code')).querySelector('.btn-primary').click()")
      await wait(() => evaluate("window.__agentLoginCalls === 1"), 'Agent card did not invoke the login endpoint')
      await wait(() => evaluate("!!document.querySelector('select[aria-label=\"Codex 模型\"] option[value=\"codex-default-smoke\"]')"), 'The default model picker did not discover Codex models')
      await choose('[aria-label="Codex 模型"]', 'codex-default-smoke')
      check(await evaluate("JSON.parse(localStorage.getItem('timber-settings')).aiAgent.providers.codex.model === 'codex-default-smoke'"), 'AI defaults were not persisted')
      await evaluate("[...document.querySelectorAll('.st-agent-card')].find(card => card.textContent.includes('Codex')).querySelector('.ai-model-directory > summary').click()")
      const hideModel = '[aria-label="显示 codex-hide-smoke"]'
      await wait(() => evaluate(`!!document.querySelector(${JSON.stringify(hideModel)})`), 'AI settings model list did not load')
      await evaluate(`document.querySelector(${JSON.stringify(hideModel)}).click()`)
      await wait(() => evaluate("!document.querySelector('select[aria-label=\"Codex 模型\"] option[value=\"codex-hide-smoke\"]')"), 'Hidden model was still available in the picker')
      await evaluate(`document.querySelector(${JSON.stringify(hideModel)}).click()`)
      await wait(() => evaluate("!!document.querySelector('select[aria-label=\"Codex 模型\"] option[value=\"codex-hide-smoke\"]')"), 'Restored model was not available in the picker')
      await evaluate(`document.querySelector(${JSON.stringify(hideModel)}).click()`)
      const kimiCard = "[...document.querySelectorAll('.st-agent-card')].find(card => card.textContent.includes('Kimi Code'))"
      await evaluate(`${kimiCard}.querySelector('.ai-model-directory > summary').click()`)
      await wait(() => evaluate("!!document.querySelector('[aria-label=\"Kimi Code 自定义模型 ID\"]')"), 'Kimi custom model settings did not open')
      await fill('[aria-label="Kimi Code 自定义模型 ID"]', 'kimi-session-smoke')
      await evaluate(`${kimiCard}.querySelector('.ai-model-directory form button').click()`)
      await wait(() => evaluate("!!document.querySelector('select[aria-label=\"Kimi Code 模型\"] option[value=\"kimi-session-smoke\"]')"), 'A custom model did not enter the available list')
      await evaluate("window.fetch = window.__agentStatusOriginal; undefined")
      checks.push('Kimi/Codex cards expose direct connection state and login action without launching a real login in tests')
      await evaluate("document.querySelector('[data-section=\"editor\"]').click()")
      await wait(() => evaluate("!!document.querySelector('.editor-settings .typography-settings') && !!document.querySelector('#editor-codeBlockLineNumbers')"), 'Editor settings do not include fonts and behavior controls')
      let fonts = await evaluate('window.timber.listFontFamilies()')
      // The first native font query can time out on a busy Windows runner.
      // Exercise the same refresh used in Settings and still require the native catalog.
      if (fonts.error) fonts = await evaluate('window.timber.listFontFamilies(true)')
      check(!fonts.error && fonts.families.length > 0, 'Native system font enumeration failed: ' + JSON.stringify(fonts))
      check(new Set(fonts.families.map(font => font.toLowerCase())).size === fonts.families.length, 'Font catalog contains duplicate families')
      await evaluate(`(() => {
        const width = document.getElementById('editor-line-width')
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(width, 'invalid-width')
        width.dispatchEvent(new Event('input', {bubbles:true}))
      })()`)
      await wait(() => evaluate("document.getElementById('editor-line-width').getAttribute('aria-invalid') === 'true'"), 'Invalid width did not show validation feedback')
      await evaluate("document.querySelector('.tp-reset').click()")
      check(await evaluate("document.getElementById('editor-line-width').value === '' && document.getElementById('editor-font-size-number').value === '16' && document.documentElement.dataset.palette === 'nord'"), 'Reset did not restore typography fields or changed the selected theme')
      const bodyFont = fonts.families.find(font => font === 'Georgia') || fonts.families.find(font => font !== 'Open Sans' && font !== 'DejaVu Sans Mono')
      const codeFont = fonts.families.find(font => font === 'Consolas') || bodyFont
      const cjkFont = fonts.families.find(font => /[^\x00-\x7F]/.test(font) && font !== bodyFont)
      let activeFontField = 'editor-font-family'
      const openPicker = async field => {
        activeFontField = field
        await evaluate(`document.getElementById(${JSON.stringify(field)}).scrollIntoView({block:'center'}); document.getElementById(${JSON.stringify(field)}).click()`)
        await wait(() => evaluate("!!document.querySelector('.font-picker-popup')"), 'Font dropdown did not open')
      }
      const searchFont = async font => {
        await evaluate(`(() => {
          const input = document.getElementById(${JSON.stringify(activeFontField)})
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(font)})
          input.dispatchEvent(new Event('input', {bubbles:true}))
        })()`)
      }
      const chooseFont = async (field, font) => {
        await openPicker(field)
        await searchFont(font)
        await wait(() => evaluate(`[...document.querySelectorAll('.font-picker-option')].some(button => button.dataset.fontFamily === ${JSON.stringify(font)})`), 'System font missing from picker: ' + font)
        await evaluate(`[...document.querySelectorAll('.font-picker-option')].find(button => button.dataset.fontFamily === ${JSON.stringify(font)}).click()`)
        await wait(() => evaluate("!document.querySelector('.font-picker-popup')"), 'Font picker stayed open after selecting a font')
      }
      await openPicker('editor-font-family')
      check(await evaluate(`(() => { const names = [...document.querySelectorAll('.font-picker-option')].map(button => button.dataset.fontFamily); return ${JSON.stringify(fonts.families)}.every(font => names.includes(font)) })()`), 'Dropdown does not contain the complete installed font catalog')
      check(await evaluate("document.getElementById('editor-font-family').getAttribute('role') === 'combobox' && !document.querySelector('.font-tag, .font-stack-add')"), 'Fonts still use tags rather than a single-choice dropdown')
      await screenshot('font-picker-all.png')
      await searchFont('Nonexistent-Timber-Font-12345')
      await wait(() => evaluate("!!document.querySelector('.font-picker-empty')"), 'Unmatched search did not show an empty state')
      const beforeInvalidFont = await evaluate("localStorage.getItem('timber-settings')")
      await evaluate("document.getElementById('editor-font-family').dispatchEvent(new KeyboardEvent('keydown', {key:'Enter',code:'Enter',bubbles:true,isComposing:true})); document.getElementById('editor-font-family').dispatchEvent(new KeyboardEvent('keydown', {key:'Enter',code:'Enter',bubbles:true}))")
      check(await evaluate("localStorage.getItem('timber-settings')") === beforeInvalidFont, 'IME or unmatched search inserted a nonexistent font')
      await evaluate("document.getElementById('editor-font-family').dispatchEvent(new KeyboardEvent('keydown', {key:'Escape',code:'Escape',bubbles:true,cancelable:true}))")
      check(await evaluate("!document.querySelector('.font-picker-popup') && !!document.querySelector('.typography-settings')"), 'Escape closed settings instead of the font picker')
      await chooseFont('editor-font-family', bodyFont)
      if (cjkFont) {
        await chooseFont('editor-font-family', cjkFont)
        check(await evaluate("document.getElementById('editor-font-family').value") === cjkFont, 'Chinese font did not become the selected dropdown value')
        await chooseFont('editor-font-family', bodyFont)
      }
      await chooseFont('code-font-family', codeFont)
      check(await evaluate("document.getElementById('editor-font-family').value") === bodyFont, 'Selecting a code font changed the body font')
      const faces = await evaluate(`(async () => {
        const result = []
        for (const family of ['Open Sans', 'DejaVu Sans Mono']) {
          for (const style of ['normal', 'italic']) for (const weight of [400, 700]) {
            const loaded = await document.fonts.load(style + ' ' + weight + ' 16px "' + family + '"', 'Timber 0123')
            result.push({ family, style, weight, loaded: loaded.length > 0 && loaded.every(face => face.status === 'loaded') })
          }
        }
        return result
      })()`)
      check(faces.every(face => face.loaded), 'Bundled font faces failed to load: ' + JSON.stringify(faces))
      checks.push('complete native font catalog, single-choice searchable dropdowns, Chinese fonts, IME/empty search and bundled font faces')
      await evaluate(`(() => {
        const set = (id, value) => {
          const input = document.getElementById(id)
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value)
          input.dispatchEvent(new Event('input', { bubbles: true }))
        }
        set('editor-font-size', '22')
        set('editor-line-height', '1.9')
        set('code-font-size', '18')
        set('editor-line-width', '640px')
        document.getElementById('editor-line-width').dispatchEvent(new KeyboardEvent('keydown', {key:'Enter',code:'Enter',bubbles:true,cancelable:true}))
        document.getElementById('code-wrap').click()
      })()`)
      check(await evaluate(`(() => {
        const settings = JSON.parse(localStorage.getItem('timber-settings'))
        return settings.editorFontFamily.startsWith(${JSON.stringify(JSON.stringify(bodyFont))}) && settings.fontSize === 22 && settings.lineHeight === 1.9 && settings.codeFontFamily === ${JSON.stringify(JSON.stringify(codeFont))} && settings.codeFontSize === 18 && settings.wrapCodeBlocks === false && settings.editorLineWidth === '640px'
      })()`), 'Typography controls did not persist their values')
      check(await evaluate("getComputedStyle(document.querySelector('.tp-preview-body')).fontSize === '22px' && getComputedStyle(document.querySelector('.tp-preview-code')).fontSize === '18px'"), 'Live preview did not use the chosen typography')
      await evaluate("document.querySelector('.st-body-wrap').scrollTop = 0")
      await screenshot('settings-typography.png')
      await evaluate(`(() => {
        const size = document.getElementById('editor-tab-size')
        size.value = '4'
        size.dispatchEvent(new Event('change', {bubbles:true}))
        for (const id of ['editor-codeBlockLineNumbers', 'editor-sourceCodeLineNumbers', 'editor-hideQuickInsertHint', 'writing-autoPairBracket']) document.getElementById(id).click()
      })()`)
      check(await evaluate("(() => { const settings = JSON.parse(localStorage.getItem('timber-settings')); const writing = JSON.parse(localStorage.getItem('timber-writing-v1')); return settings.tabSize === 4 && settings.codeBlockLineNumbers === false && settings.sourceCodeLineNumbers === false && settings.hideQuickInsertHint === true && writing.autoPairBracket === false && writing.autoPairQuote === true })()"), 'Editor behavior controls did not persist independently')
      await evaluate("document.querySelector('.editor-behavior-settings').scrollIntoView({block:'start'})")
      await screenshot('settings-editor-behavior.png')
      await evaluate("document.querySelector('.st-close').click()")
      await wait(() => evaluate("!!document.querySelector('.CodeMirror')"), 'Editor did not restore after settings')
      check(await evaluate("document.documentElement.dataset.palette === 'nord'"), 'Theme was lost outside settings')
      const sourceTypography = await evaluate(`(() => {
        const element = document.querySelector('.CodeMirror')
        const style = getComputedStyle(element)
        return { fontSize: style.fontSize, fontFamily: style.fontFamily, wrapping: element.CodeMirror.getOption('lineWrapping'), lineNumbers: element.CodeMirror.getOption('lineNumbers'), tabSize: element.CodeMirror.getOption('tabSize'), width: element.getBoundingClientRect().width, maxWidth: style.maxWidth, readerWidth: getComputedStyle(document.documentElement).getPropertyValue('--reader-width') }
      })()`)
      check(sourceTypography.fontSize === '18px' && sourceTypography.fontFamily.includes(codeFont) && !sourceTypography.wrapping && sourceTypography.width <= 641, 'Saved typography did not reach the restored source editor: ' + JSON.stringify(sourceTypography))
      check(sourceTypography.lineNumbers === false && sourceTypography.tabSize === 4, 'Source line numbers and tab width did not reach CodeMirror')
      await evaluate("document.querySelector('.CodeMirror').CodeMirror.focus(); document.querySelector('.CodeMirror').CodeMirror.setCursor({line:1,ch:0})")
      key('Tab')
      await wait(() => evaluate("document.querySelector('.CodeMirror').CodeMirror.getValue().endsWith('\\n    ')"), 'Configured Tab did not insert four spaces')
      key('Z', ['control'])
      await wait(() => evaluate("document.querySelector('.CodeMirror').CodeMirror.getValue() === '# edited-native\\n'"), 'Configured indentation could not be undone')
      const persistedFonts = await evaluate("JSON.parse(localStorage.getItem('timber-settings')).editorFontFamily")
      await evaluate(`(() => {
        const settings = JSON.parse(localStorage.getItem('timber-settings'))
        localStorage.setItem('timber-settings', JSON.stringify({ ...settings, theme: 'one-dark' }))
      })()`)
      win.webContents.reload()
      await wait(() => evaluate("!!document.querySelector('.prose, .CodeMirror') && document.documentElement.dataset.palette === 'one-dark'").catch(() => false), 'Editor or saved legacy theme did not restore after renderer restart')
      check(await evaluate("JSON.parse(localStorage.getItem('timber-settings')).editorFontFamily") === persistedFonts, 'Font selection was lost on restart')
      await evaluate("document.querySelector('.tb-set[title=\"设置\"]').click()")
      await wait(() => evaluate("document.querySelector('.theme-current-legacy')?.dataset.legacyTheme === 'one-dark' && !document.querySelector('.theme-option[data-theme-id=one-dark]')"), 'A saved legacy palette was not kept outside the theme choices')
      await evaluate("document.querySelector('.theme-option[data-theme-id=nord]').click()")
      await wait(() => evaluate("document.documentElement.dataset.palette === 'nord' && !document.querySelector('.theme-current-legacy')"), 'Picking a curated theme did not replace the saved legacy palette')
      await evaluate("document.querySelector('[data-section=\"editor\"]').click()")
      await wait(() => evaluate("!!document.getElementById('editor-font-family')"), 'Font dropdown did not restore after restart')
      check(await evaluate("document.getElementById('editor-font-family').value") === bodyFont, 'Restored font dropdown lost its selection')
      check(await evaluate("document.getElementById('editor-tab-size').value === '4' && !document.getElementById('writing-autoPairBracket').checked && document.getElementById('writing-autoPairQuote').checked"), 'Editor preferences were lost on restart')
      await evaluate("document.querySelector('.st-close').click()")
      checks.push('live preview, saved font dropdown selections, line numbers, four-space Tab and split pairing restored after restart')
      checks.push('a saved legacy palette remains active until a curated theme is selected')

      const env = { ...process.env, TIMBER_APP_SMOKE_SECONDARY: '1', TIMBER_APP_SMOKE_ID: path.basename(temp).replace('app-smoke-', '') }
      delete env.ELECTRON_RUN_AS_NODE
      const child = spawn(process.execPath, [__filename, second], { cwd: root, windowsHide: true, env, stdio: 'ignore' })
      await new Promise((resolve, reject) => { child.on('error', reject); child.on('exit', code => code ? reject(new Error('Secondary launch failed: ' + code)) : resolve()) })
      await wait(() => evaluate("document.querySelector('.prose')?.textContent.includes('second-open')"), 'Running instance did not receive the second file argument')
      checks.push('actual second process forwards Markdown to the existing application')

      await evaluate("[...document.querySelectorAll('.proj-item')].find(button => button.textContent.includes('Project folder')).click()")
      await openViewMenu()
      await wait(() => evaluate("[...document.querySelectorAll('.tb-view-menu button:not(:disabled)')].map(b => b.dataset.view).join(',') === 'resources,architecture,history' && document.querySelector('.tb-view-menu [data-view=architecture] strong')?.textContent === '探索'"), 'Git folder did not show the merged Explore entry')
      await wait(() => evaluate("!!document.querySelector('.tree-doc .doc-icon')"), 'Project file tree did not finish loading')
      await wait(() => evaluate("[...document.querySelectorAll('.sb-tabs button')].some(button => button.textContent.trim() === 'Git' && !button.disabled)"), 'Git tab did not become available')
      await evaluate("[...document.querySelectorAll('.sb-tabs button')].find(button => button.textContent.trim() === 'Git').click()")
      await wait(() => evaluate(`(() => {
        const names = [...document.querySelectorAll('.git-name')].map(name => name.textContent.trim())
        return names.includes('Q1-双差.md') && names.includes('Q2-宽巷.md') && names.every(Boolean)
      })()`), 'Nested untracked files were collapsed or displayed with blank names')
      await evaluate("[...document.querySelectorAll('.sb-tabs button')].find(button => button.textContent.trim() === '文件').click()")
      checks.push('nested untracked files expand correctly and every Git change has a readable name')
      check(await evaluate(`(() => {
        const icon = document.querySelector('.tree-doc .doc-icon')?.getBoundingClientRect()
        const name = document.querySelector('.tree-doc .doc-name')?.getBoundingClientRect()
        return icon && name && Math.abs(icon.top + icon.height / 2 - name.top - name.height / 2) <= 1
      })()`), 'File-tree icon and filename are not vertically centered')
      await evaluate(`document.querySelector('.tree-doc[title="overflow-01.md"]').click()`)
      await wait(() => evaluate("!!document.querySelector('.doc-tab.active')"), 'A project document tab did not open')
      await evaluate("document.querySelector('.doc-tab.active').dispatchEvent(new MouseEvent('contextmenu', {bubbles:true,cancelable:true,clientX:420,clientY:92}))")
      await wait(() => evaluate("!!document.querySelector('.ctx-menu')"), 'Tab context menu did not open')
      check(await hasExports('.ctx-menu'), 'Markdown tab context menu does not have all export formats')
      check(await evaluate("!document.querySelector('.tabs-actions [aria-label=导出文档]')"), 'Export is still present in the tab toolbar')
      check(await evaluate(`(() => {
        const menu = document.querySelector('.ctx-menu')
        const rect = menu.getBoundingClientRect()
        return menu.parentElement === document.body && menu.contains(document.elementFromPoint(rect.left + 12, rect.top + 12))
      })()`), 'Tab context menu remains inside a clipping stacking context')
      key('Escape')
      await wait(() => evaluate("!document.querySelector('.ctx-menu')"), 'Tab context menu did not close')
      await evaluate("document.querySelector('.resource-sidebar .sb-tree').dispatchEvent(new MouseEvent('contextmenu', {bubbles:true,cancelable:true,clientX:420,clientY:92}))")
      await wait(() => evaluate("!!document.querySelector('.ctx-menu')"), 'File tree root context menu did not open')
      await evaluate("[...document.querySelectorAll('.ctx-item')].find(button => button.textContent === '新建文件夹').click()")
      await evaluate(`(() => {
        const input = document.querySelector('.tree-name-input')
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'empty-smoke')
        input.dispatchEvent(new Event('input', {bubbles:true}))
        input.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter',bubbles:true}))
      })()`)
      await wait(() => evaluate("[...document.querySelectorAll('.tree-dir .dir-name')].some(name => name.textContent === 'empty-smoke')"), 'New empty folder is missing from the file tree')
      checks.push('centered file-tree rows, unobstructed tab menu and visible empty directories')
      for (const name of extraDocs) {
        await evaluate(`document.querySelector('.tree-doc[title="${name}"]').dispatchEvent(new MouseEvent('dblclick', {bubbles:true}))`)
      }
      await wait(() => evaluate("document.querySelectorAll('.doc-tab').length >= 18 && !!document.querySelector('.tabs-overflow')"), 'Tab overflow controls did not appear')
      check(await evaluate("getComputedStyle(document.querySelector('.tabs-scroll')).scrollbarWidth === 'none'"), 'The old scrollbar remains visible')
      const beforeScroll = await evaluate("document.querySelector('.tabs-scroll').scrollLeft")
      await evaluate("document.querySelector('[aria-label=\"向左滚动标签\"]').click()")
      await wait(() => evaluate(`document.querySelector('.tabs-scroll').scrollLeft < ${beforeScroll}`), 'Tab arrow did not scroll the tab strip')
      await wait(() => evaluate("document.querySelector('.prose')?.textContent.includes('overflow-18.md')"), 'The active overflow tab did not load')
      await evaluate("document.querySelector('[aria-label=\"源码模式\"]').click()")
      await wait(() => evaluate("!!document.querySelector('.CodeMirror')?.CodeMirror"), 'Source editor did not mount for the active tab')
      await evaluate("document.querySelector('.CodeMirror').CodeMirror.setValue('# unsaved tab draft\\n')")
      const requestCloseAll = async () => {
        await evaluate("document.querySelector('.doc-tab.active').dispatchEvent(new MouseEvent('contextmenu', { bubbles:true, cancelable:true, clientX:420, clientY:92 }))")
        await evaluate("[...document.querySelectorAll('.ctx-item')].find(button => button.textContent === '关闭所有标签').click()")
      }
      await requestCloseAll()
      await wait(() => evaluate("document.querySelector('#dialog-description')?.textContent.includes('未保存')"), 'Close all tabs did not confirm unsaved changes')
      await evaluate("document.querySelector('.app-dialog [data-cancel]').click()")
      check(await evaluate("document.querySelectorAll('.doc-tab').length >= 18 && !!document.querySelector('.tab-close.dirty')"), 'Canceling close all lost the open tabs or unsaved edit')
      await requestCloseAll()
      await evaluate("document.querySelector('.app-dialog button[type=submit]').click()")
      await wait(() => evaluate("!document.querySelector('.doc-tab, .tabs-overflow')"), 'Close all tabs left documents or controls behind')
      check(fs.readFileSync(path.join(projectDir, extraDocs.at(-1)), 'utf-8') === '# overflow-18.md\n', 'Closing all tabs wrote a discarded edit to disk')
      checks.push('scrollable overflow controls, close all tabs and unsaved changes confirmation')

      await evaluate(`(() => {
        const original = window.fetch.bind(window)
        window.__previewRace = { started: false, aborted: false, delivered: false }
        window.fetch = (input, init) => {
          const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, location.href)
          if (!url.pathname.endsWith('/doc') || url.searchParams.get('path') !== 'overflow-01.md') return original(input, init)
          window.__previewRace.started = true
          init?.signal?.addEventListener('abort', () => { window.__previewRace.aborted = true }, { once: true })
          // Simulate an obsolete result that arrives even though cancellation was requested.
          return original(input, { ...init, signal: undefined }).then(response => new Promise(resolve => {
            setTimeout(() => { window.__previewRace.delivered = true; window.fetch = original; resolve(response) }, 320)
          }))
        }
        document.querySelector('.tree-doc[title="overflow-01.md"]').click()
      })()`)
      await wait(() => evaluate("window.__previewRace.started"), 'The first preview read did not start')
      await evaluate(`document.querySelector('.tree-doc[title="overflow-02.md"]').click()`)
      await wait(() => evaluate("window.__previewRace.delivered && document.querySelector('.prose')?.textContent.includes('overflow-02.md')"), 'An obsolete file read replaced the reused preview tab')
      check(await evaluate("window.__previewRace.aborted && document.querySelectorAll('.doc-tab').length === 1 && document.querySelector('.doc-tab.active .tab-name')?.textContent === 'overflow-02.md'"), 'Superseded preview did not cancel or reuse its tab')
      checks.push('rapid file selection cancels old reads and rejects late preview responses')

      const rightClickFile = name => evaluate(`document.querySelector(${JSON.stringify('.tree-doc[title="' + name + '"]')}).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 930, clientY: 160 }))`)
      await rightClickFile('second.markdown')
      await wait(() => evaluate("!!document.querySelector('.ctx-menu')"), 'File-tree context menu did not open')
      check(await hasExports('.ctx-menu'), 'Markdown file-tree menu does not have all export formats')
      await evaluate("[...document.querySelectorAll('.ctx-item')].find(item => item.textContent.startsWith('导出 HTML')).click()")
      await wait(() => evaluate("document.querySelector('.path-folders')?.getAttribute('aria-busy') === 'false' && document.querySelector('.path-filename input')?.value === 'second.html'"), 'Export from an inactive Markdown file did not select the target')
      await fill('.path-address input', temp)
      await evaluate("document.querySelector('.local-path-picker .btn-primary').click()")
      const exportedHtml = path.join(temp, 'second.html')
      await wait(() => fs.existsSync(exportedHtml) && fs.statSync(exportedHtml).size > 0, 'HTML export from the file menu did not write a file')
      const html = fs.readFileSync(exportedHtml, 'utf8')
      check(html.includes('second-open') && html.includes('data:image/png;base64,'), 'File-tree export used the wrong document or omitted embedded assets')
      await rightClickFile('index.ts')
      check(await evaluate("![...document.querySelectorAll('.ctx-menu .ctx-item')].some(item => item.textContent.startsWith('导出'))"), 'A code file displays Markdown export actions')
      await evaluate("document.dispatchEvent(new MouseEvent('mousedown', {bubbles:true}))")
      checks.push('four Markdown export actions in tree, recent file and tab menus; inactive-file HTML export embeds its local image')

      await evaluate(`(() => {
        const observe = window.__longRead = { workerMessages: 0, firstBatch: false, switched: false }
        const OriginalWorker = window.Worker
        window.__restoreLongWorker = () => { window.Worker = OriginalWorker }
        window.Worker = new Proxy(OriginalWorker, {
          construct(target, args) {
            const worker = new target(...args)
            if (String(args[0]).includes('markdownParse')) {
              worker.addEventListener('message', event => { if (event.data.state) observe.workerMessages++ })
            }
            return worker
          }
        })
        const observer = new MutationObserver(() => {
          const body = document.querySelector('.markdown-editor[data-loading-stage="render"]')
          if (!body?.querySelector('h1')?.textContent.includes('Long document')) return
          if ([...body.querySelectorAll('h2')].some(h => h.textContent.includes('Continuation sentinel'))) return
          observe.firstBatch = body.getAttribute('aria-busy') === 'true' && body.querySelector('.prose').inert
          observe.status = document.querySelector('.writing-status [role=status]')?.textContent
          observe.inline = !!document.querySelector('.reader-body .markdown-progress')
          observer.disconnect()
          const smallTab = [...document.querySelectorAll('.doc-tab')].find(tab => tab.querySelector('.tab-name').textContent === 'second.markdown')
          smallTab.click()
          requestAnimationFrame(() => {
            observe.switched = smallTab.classList.contains('active') && !body.isConnected
          })
        })
        observer.observe(document.querySelector('.reader-wrap'), { subtree: true, childList: true })
        document.querySelector('.tree-doc[title="${longDoc}"]').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      })()`)
      await wait(() => evaluate("window.__longRead?.switched && document.querySelector('.prose')?.textContent.includes('second-open')"), 'The reader could not switch away while a long document was still mounting')
      const observed = await evaluate("window.__longRead")
      check(observed.status === '文档加载中...' && !observed.inline, 'Long document loading notice is missing from the status bar or is still in the body')
      check(await evaluate("!document.querySelector('.markdown-progress')"), 'Switched tabs retained a loading notice')
      check(observed.firstBatch && observed.workerMessages === 1, 'The compact checklist did not use a real parser worker and a locked first batch: ' + JSON.stringify(observed))
      const selectTab = name => evaluate(`[...document.querySelectorAll('.doc-tab')].find(tab => tab.querySelector('.tab-name').textContent === ${JSON.stringify(name)}).click()`)
      await evaluate(`(() => {
        const observer = new MutationObserver(() => {
          if (document.querySelector('.doc-tab.active .tab-name')?.textContent !== "${longDoc}") return
          window.__longRead.selectedBeforeBody = !!document.querySelector('.reader-body .reader-preparing') && !document.querySelector('.reader-body .markdown-editor')
          observer.disconnect()
        })
        observer.observe(document.querySelector('.reader-wrap'), { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] })
        // Simulate a minimized compositor while Muya mounts the remaining
        // batches. A completed edit must not depend on another paint.
        const request = window.requestAnimationFrame
        const cancel = window.cancelAnimationFrame
        const delayed = new Map()
        let paused = 0
        window.requestAnimationFrame = (callback) => {
          if (!document.querySelector('.markdown-editor[data-loading-stage="render"]')) return request.call(window, callback)
          const id = -(++paused)
          delayed.set(id, callback)
          return id
        }
        window.cancelAnimationFrame = (id) => {
          if (!delayed.delete(id)) cancel.call(window, id)
        }
        window.__restoreLongFrames = () => {
          window.requestAnimationFrame = request
          window.cancelAnimationFrame = cancel
          for (const callback of delayed.values()) request.call(window, callback)
          delete window.__restoreLongFrames
          return paused
        }
      })()`)
      let suspendedFrames
      try {
        await selectTab(longDoc)
        await wait(() => evaluate("document.querySelector('.markdown-editor[aria-busy=false] [data-editor=muya]')?.textContent.includes('Continuation sentinel')"), 'Remaining Markdown did not finish with rendering frames suspended')
      } finally {
        suspendedFrames = await evaluate("window.__restoreLongFrames()")
      }
      check(suspendedFrames > 0, 'The long document did not exercise paused rendering frames')
      check(await evaluate("window.__longRead.selectedBeforeBody"), 'The cached long tab did not activate before mounting its document')
      check(await evaluate("!document.querySelector('.markdown-progress')"), 'Completed Markdown still shows a loading notice')
      check(await evaluate(`!!document.querySelector('.prose a[href="https://example.com/timber"]') && window.__longRead.workerMessages === 1`), 'Long Markdown lost a late reference or reparsed unchanged content on return')
      await evaluate("window.__longRead.liveEditor = document.querySelector('[data-editor=muya]')")
      await selectTab('second.markdown')
      await wait(() => evaluate("document.querySelector('.prose')?.textContent.includes('second-open')"), 'The short document did not open before testing live-editor reuse')
      await selectTab(longDoc)
      await wait(() => evaluate("document.querySelector('.markdown-editor[aria-busy=false] [data-editor=muya]')?.textContent.includes('Continuation sentinel')"), 'The live long-document editor did not reattach')
      check(await evaluate("document.querySelector('[data-editor=muya]') === window.__longRead.liveEditor && window.__longRead.workerMessages === 1"), 'Returning to an opened document rebuilt its editor or reparsed its Markdown')
      for (const name of extraDocs.slice(0, 5)) {
        await evaluate(`document.querySelector('.tree-doc[title="${name}"]').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
        await wait(() => evaluate(`document.querySelector('.doc-tab.active .tab-name')?.textContent === ${JSON.stringify(name)} && document.querySelector('.markdown-editor[aria-busy=false] [data-editor=muya]')?.textContent.includes(${JSON.stringify(name)})`), 'Overflow document did not open: ' + name)
      }
      await selectTab(longDoc)
      await wait(() => evaluate("document.querySelector('.markdown-editor[aria-busy=false] [data-editor=muya]')?.textContent.includes('Continuation sentinel')"), 'The long document did not return after opening five more tabs')
      check(await evaluate("document.querySelector('[data-editor=muya]') === window.__longRead.liveEditor && window.__longRead.workerMessages === 1"), 'An opened document was evicted after opening five more tabs')
      await evaluate("window.__restoreLongWorker()")

      const beforeFocus = await evaluate("document.querySelector('.reader-wrap').getBoundingClientRect().width")
      await evaluate("document.querySelector('.resource-focus-button').click()")
      await wait(() => evaluate("document.querySelectorAll('.focus-outline-item').length === 14"), 'Focus mode did not expose the full document outline')
      check(await evaluate(`(() => {
        const app = document.querySelector('.app-body').getBoundingClientRect()
        const reader = document.querySelector('.reader-wrap').getBoundingClientRect()
        return !document.querySelector('.titlebar') && reader.width >= app.width - 1 && reader.width > ${beforeFocus} &&
          Math.abs(reader.top - app.top) < 2 && Math.abs(app.top) < 2 && Math.abs(app.bottom - innerHeight) < 2
      })()`), 'Focus mode did not hide the header and fill the window')
      await fill('.focus-outline-filter input', 'Continuation sentinel')
      await wait(() => evaluate("document.querySelectorAll('.focus-outline-item').length === 1"), 'Outline filtering did not isolate the requested heading')
      await evaluate("document.querySelector('.focus-outline-item').click()")
      await wait(() => evaluate("document.querySelector('.reader-body').scrollTop > 1000 && document.querySelector('.focus-outline-item[aria-current=location]')?.textContent === 'Continuation sentinel'"), 'Outline jump did not scroll to or highlight the final heading')
      const savedTop = await evaluate("document.querySelector('.reader-body').scrollTop")
      await evaluate("document.querySelector('.focus-outline-toggle').click()")
      check(await evaluate("document.querySelector('.focus-outline-toggle').getAttribute('aria-expanded') === 'false' && !document.querySelector('.focus-outline-list')"), 'Focus outline cannot be collapsed')
      await evaluate("document.querySelector('.focus-outline-toggle').click()")
      await wait(() => evaluate("document.querySelectorAll('.focus-outline-item').length === 14"), 'Focus outline cannot be reopened')
      await selectTab('second.markdown')
      await wait(() => evaluate("document.querySelector('.focus-outline-item')?.textContent === 'second-open'"), 'Focus mode did not follow the active tab')
      await selectTab(longDoc)
      await wait(() => evaluate(`document.querySelector('.reader-body').scrollTop >= ${Math.floor(savedTop * 0.8)}`), 'Deep reading position was lost when returning to a progressive document')
      await evaluate("document.querySelector('[aria-label=源码模式]').click()")
      await wait(() => evaluate("!!document.querySelector('.virtual-source .CodeMirror')?.CodeMirror"), 'Long Markdown source did not mount a virtual viewport')
      check(await evaluate(`(() => {
        const cm = document.querySelector('.virtual-source .CodeMirror').CodeMirror
        const { from, to } = cm.getViewport()
        return cm.lineCount() > 1300 && to - from < 180 && cm.getScrollInfo().height > cm.getScrollInfo().clientHeight
      })()`), 'Long source rendered beyond the visible region instead of virtualizing lines')
      await wait(() => evaluate("document.querySelectorAll('.focus-outline-item').length === 14"), 'The source outline did not finish loading')
      await fill('.focus-outline-filter input', 'Continuation sentinel')
      await wait(() => evaluate("document.querySelectorAll('.focus-outline-item').length === 1 && document.querySelector('.focus-outline-item').textContent === 'Continuation sentinel'"), 'No filtered source heading available')
      await evaluate("document.querySelector('.focus-outline-item').click()")
      await wait(() => evaluate(`(() => {
        const cm = document.querySelector('.virtual-source .CodeMirror').CodeMirror
        return cm.getCursor().line > cm.lineCount() - 10 && cm.getScrollInfo().top > 1000
      })()`), 'Outline jump did not reach the late source heading')
      const sourceTop = await evaluate(`(() => {
        const cm = document.querySelector('.virtual-source .CodeMirror').CodeMirror
        cm.scrollTo(0, 5000)
        const top = cm.getScrollInfo().top
        // Switch in the same task, before the browser can send the scroll event.
        const next = [...document.querySelectorAll('.doc-tab')].find(tab => tab.querySelector('.tab-name').textContent === 'second.markdown')
        next.click()
        return top
      })()`)
      check(sourceTop > 1000, 'The virtual source did not reach the requested viewport')
      await wait(() => evaluate("document.querySelector('.prose')?.textContent.includes('second-open')"), 'The source tab did not release the workspace')
      await selectTab(longDoc)
      await wait(() => evaluate(`Math.abs((document.querySelector('.virtual-source .CodeMirror')?.CodeMirror.getScrollInfo().top ?? 0) - ${sourceTop}) < 120`), 'Virtual source lost its scroll position after a tab switch')
      await selectTab('second.markdown')
      await evaluate("document.querySelector('[aria-label=分页预览]').click()")
      await wait(() => evaluate("document.querySelector('.paged-preview[data-ready=true]') && document.querySelector('.focus-outline-item')?.textContent === 'second-open'"), 'The focus outline did not work in paged preview')
      await evaluate("document.querySelector('.doc-tab.active').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 420, clientY: 92 }))")
      await evaluate("[...document.querySelectorAll('.ctx-item')].find(item => item.textContent.startsWith('导出 PDF')).click()")
      await wait(() => evaluate("document.querySelector('.path-folders')?.getAttribute('aria-busy') === 'false' && document.querySelector('.path-filename input')?.value === 'second.pdf'"), 'PDF export from the tab menu did not open the save picker')
      await fill('.path-address input', temp)
      await evaluate("document.querySelector('.local-path-picker .btn-primary').click()")
      const exportedPdf = path.join(temp, 'second.pdf')
      await wait(() => fs.existsSync(exportedPdf) && fs.statSync(exportedPdf).size > 0, 'Paged PDF export did not write a file')
      check(fs.readFileSync(exportedPdf).subarray(0, 5).toString() === '%PDF-', 'Paged export is not a PDF')
      await evaluate("document.querySelector('.resource-focus-button').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))")
      await wait(() => evaluate("!!document.querySelector('.titlebar') && !document.querySelector('.resource-focused, .focus-outline') && document.querySelector('.resource-focus-button').getAttribute('aria-pressed') === 'false'"), 'Escape did not restore the resource layout')
      check(await evaluate(`Math.abs(document.querySelector('.reader-wrap').getBoundingClientRect().width - ${beforeFocus}) < 2`), 'Leaving focus mode changed sidebar layout preferences')
      checks.push('compact long checklist selects its tab before mounting, with worker parsing, cancellable progressive rendering, live-editor reuse and deep scroll restoration')
      checks.push('virtual source scroll and outline navigation, paged outline and tab-menu PDF export')
      checks.push('full-window focus with persistent outline, filter, jump, collapse and Escape restores the title bar and sidebars')

      await evaluate(`(() => {
        const originalFetch = window.fetch.bind(window)
        window.fetch = (input, init) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
          const agent = url.includes('/ai/cli') && /[?&]agent=(kimi|codex)(?:&|$)/.exec(url)?.[1]
          if (agent) return Promise.resolve(new Response(JSON.stringify({ ok: true, cli: agent, installed: true, authenticated: true }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
          return originalFetch(input, init)
        }
        window.__archRenderOriginal = window.timber.archRender
        window.timber.archRender = (...args) => new Promise(resolve => setTimeout(() => resolve(window.__archRenderOriginal(...args)), 900))
        return undefined
      })()`)
      await chooseView('architecture')
      await wait(() => evaluate("document.querySelector('.av-load-progress')?.getAttribute('aria-valuenow') === '65'"), 'Architecture initialization did not reach the data-ready progress stage')
      check(await evaluate("document.querySelector('.av-load-progress-track span')?.style.width === '65%'"), 'Architecture progress bar is not rendering its stage percentage')
      check(await evaluate("document.querySelector('.av-ai-title')?.textContent === 'AI 对话' && !!document.querySelector('.av-ai-optimize') && !document.querySelector('.av-ai-footnote') && ![...document.querySelectorAll('.av-ai-mode button')].length"), 'AI panel did not merge into a unified conversation with one-click optimization')
      check(await evaluate("document.querySelector('.architecture-sidebar .av-ai-panel') && !document.querySelector('.arch-view .av-ai-panel') && !document.querySelector('.tb-set[title=\"探索侧栏\"]').disabled"), 'AI conversation was not retained in the Explore sidebar')
      check(await evaluate(`(() => {
        const composer = document.querySelector('.av-ai-composer')
        const input = composer.querySelector('textarea')
        const send = composer.querySelector('.av-ai-send')
        return getComputedStyle(composer).borderRadius === '16px' && getComputedStyle(input).borderTopWidth === '0px' &&
          send.getBoundingClientRect().width === send.getBoundingClientRect().height && !!composer.querySelector('.av-ai-actions select')
      })()`), 'Architecture input and compact controls are not using the unified composer surface')
      check(await evaluate("document.querySelector('.av-ai-optimize path')?.getAttribute('d') !== 'M12 5v14M5 12h14' && !!document.querySelector('.av-ai-model-menu') && getComputedStyle(document.querySelector('.av-ai-input')).resize === 'none'"), 'Optimization icon or unified model menu was not updated')
      await evaluate(`(() => {
        const input = document.querySelector('.av-ai-input')
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, 'one\\ntwo\\nthree\\nfour')
        input.dispatchEvent(new Event('input', {bubbles:true}))
      })()`)
      await wait(() => evaluate("document.querySelector('.av-ai-input').getBoundingClientRect().height > 64"), 'Input did not grow automatically with multiline content')
      check(await evaluate("getComputedStyle(document.querySelector('.av-ai-current-model')).display !== 'none' && !!document.querySelector('.av-ai-model-menu summary')?.getClientRects().length"), 'Compact AI sidebar does not expose the model picker')
      await evaluate("document.querySelector('.architecture-sidebar').style.width = '560px'")
      await wait(() => evaluate("getComputedStyle(document.querySelector('.av-ai-current-model')).display !== 'none' && getComputedStyle(document.querySelector('.av-ai-action-label')).display !== 'none'"), 'Wide AI sidebar did not reveal additional controls')
      await evaluate("document.querySelector('.architecture-sidebar').style.width = '280px'")
      await wait(() => evaluate("getComputedStyle(document.querySelector('.av-ai-current-model')).display !== 'none' && getComputedStyle(document.querySelector('.av-ai-action-label')).display === 'none'"), 'AI sidebar did not restore its compact layout')
      const pane = (mode) => evaluate(`document.querySelector('[data-explore-pane="${mode}"]').click()`)
      const focusedCanvas = () => evaluate("document.querySelector('.architecture-workspace:not([hidden]) .av-frame')?.name")
      let graph
      await wait(async () => {
        const name = await focusedCanvas()
        graph = win.webContents.mainFrame.frames.find((child) => name && child.name === name)
        return !!graph
      }, 'No architecture canvas for the graph lookup')
      const canvasName = graph.name
      const nodeName = await graph.executeJavaScript(`(() => {
        const node = document.querySelector('.diagram-container svg [data-node-id]')
        node.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        return node.getAttribute('data-node-label') || node.getAttribute('data-node-id')
      })()`)
      await wait(() => evaluate("!!document.querySelector('.graph-knowledge-action')"), 'Focusing an architecture node did not offer knowledge lookup')
      await evaluate("document.querySelector('.graph-knowledge-action').click()")
      await wait(() => evaluate(`document.querySelector('.kb:not([hidden]) .kb-graph-title strong')?.textContent === ${JSON.stringify(nodeName)} && !!document.querySelector('.kb-new:not(:disabled)')`), 'The node did not appear as a knowledge search hint')
      check(await focusedCanvas() === canvasName, 'Knowledge lookup reloaded the architecture canvas')
      await evaluate(`(() => {
        const original = window.fetch
        window.__knowledgeCalls = []
        window.fetch = (input, init) => {
          const pathname = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, location.href).pathname
          if (pathname.endsWith('/knowledge/index') && !window.__releaseKnowledgeIndex) {
            return new Promise(resolve => { window.__releaseKnowledgeIndex = () => resolve(original(input, init)) })
          }
          if (pathname === '/api/knowledge/answer') {
            window.__knowledgeCalls.push(JSON.parse(init.body))
            return new Promise(resolve => { window.__releaseKnowledgeAnswer = () => resolve(new Response(
              JSON.stringify({ answer: '固定提交中的答案是 43 [1]。', citationCount: 1, provider: 'codex' }),
              { headers: { 'Content-Type': 'application/json' } }
            )) })
          }
          return original(input, init)
        }
      })()`)
      await evaluate("document.querySelector('.kb-new').click()")
      await wait(() => evaluate("!!document.querySelector('.kb-manager[open]')"), 'Knowledge management drawer did not open')
      await fill('#kb-name', '烟测知识库')
      await evaluate("(() => { const project = Array.from(document.querySelectorAll('.kb-project-choice')).find(label => label.textContent.includes('Project folder')).querySelector('input'); if (!project.checked) project.click() })()")
      await evaluate("document.querySelector('.kb-create button[type=submit]').click()")
      await wait(() => evaluate("!!window.__releaseKnowledgeIndex && !!document.querySelector('.kb-manager progress')"), 'Management drawer did not report index progress')
      await evaluate("document.querySelector('[aria-label=\"关闭知识库管理\"]').click()")
      await pane('architecture')
      check(await evaluate("document.querySelector('.av-ai-input').value === 'one\\ntwo\\nthree\\nfour'"), 'Switching sidebar scope lost the architecture draft')
      await evaluate("window.__releaseKnowledgeIndex()")
      await pane('knowledge')
      await wait(() => evaluate("!!document.querySelector('.kb-search textarea')"), 'Indexing did not finish after switching scopes')
      check(await evaluate(`document.getElementById('kb-query').value === ${JSON.stringify(nodeName)} && document.querySelector('.kb-graph-context')?.textContent.includes('不跟随图谱版本')`), 'Live graph lookup did not preserve the node or distinguish the pinned version')
      check(await evaluate(`(() => {
        const composer = document.querySelector('.kb-search')
        return getComputedStyle(composer).borderRadius === '16px' &&
          getComputedStyle(composer.querySelector('textarea')).borderTopWidth === '0px' &&
          !!composer.querySelector('.kb-composer-submit')
      })()`), 'Knowledge input does not share the unified composer surface')
      await screenshot('studio-knowledge-composer.png', true)
      await fill('#kb-query', 'answer')
      await evaluate("document.querySelector('.kb-composer-submit button:first-child').click()")
      await wait(() => evaluate("document.querySelector('.kb-hit')?.textContent.includes('index.ts')"), 'Knowledge sidebar did not return actual Git evidence')
      check(await evaluate("window.__knowledgeCalls.length === 0"), 'Offline search called the model')
      await evaluate("document.querySelector('.kb-composer-send[type=submit]').click()")
      await wait(() => evaluate("!!window.__releaseKnowledgeAnswer"), 'Knowledge question did not reach the model request')
      await chooseView('resources')
      await evaluate("window.__releaseKnowledgeAnswer()")
      await chooseView('architecture')
      await wait(() => evaluate("!!document.querySelector('.kb:not([hidden]) button.kb-citation')"), 'Knowledge answer was lost while outside Explore')
      check(await evaluate("window.__knowledgeCalls[0].evidence.some(hit => hit.path === 'index.ts' && hit.text.includes('answer = 43') && /^[a-f0-9]{40}$/.test(hit.commit))"), 'Knowledge question did not use committed evidence')
      await evaluate("document.querySelector('button.kb-citation').click()")
      await wait(() => evaluate("document.querySelector('.kb-source-dialog[open] .kb-code-line[data-cited] code')?.textContent.includes('answer = 43')"), 'Knowledge citation did not open highlighted original source')
      await evaluate("document.querySelector('[aria-label=\"关闭原文\"]').click()")
      const selectedBase = await evaluate("document.querySelector('[aria-label=\"选择知识库\"]').value")
      await evaluate("[...document.querySelectorAll('.proj-item')].find(button => button.textContent.includes('Ordinary folder')).click()")
      await wait(() => evaluate("document.querySelector('.tb-context-name')?.textContent === 'Ordinary folder'"), 'Could not switch projects during Explore')
      await evaluate("[...document.querySelectorAll('.proj-item')].find(button => button.textContent.includes('Project folder')).click()")
      await wait(() => evaluate(`document.querySelector('.kb:not([hidden]) [aria-label="选择知识库"]')?.value === ${JSON.stringify(selectedBase)} && !!document.querySelector('.kb-answer')`), 'Changing projects lost the selected knowledge base or the answer')
      await pane('architecture')
      checks.push('Explore naming, shared sidebar, background indexing and Q&A, node hints, pinned citations and project-independent knowledge selection')
      await evaluate("document.querySelector('.av-ai-model-menu > summary').click()")
      await choose('[aria-label="架构 Agent"]', 'codex')
      check(await evaluate("document.querySelector('[aria-label=\"架构模型\"]').value === 'codex-default-smoke' && !!document.querySelector('[aria-label=\"速度\"]') && !!document.querySelector('[aria-label=\"权限\"]')"), 'Codex defaults or runtime options are missing')
      check(await evaluate("!document.querySelector('select[aria-label=\"架构模型\"] option[value=\"codex-hide-smoke\"]')"), 'A model hidden in Settings is selectable in chat')
      check(await evaluate("!document.querySelector('.av-ai-config-pop').textContent.includes('切换服务商不新建会话')"), 'Removed provider handoff tip reappeared')
      await choose('[aria-label="速度"]', 'priority')
      await choose('[aria-label="权限"]', 'workspace-write')
      await choose('[aria-label="思考强度"]', 'high')
      await choose('[aria-label="架构 Agent"]', 'kimi')
      check(await evaluate("!document.querySelector('[aria-label=\"速度\"], [aria-label=\"权限\"]') && !document.querySelector('[aria-label=\"架构模型\"]').value && !!document.querySelector('[aria-label=\"思考强度\"] option[value=\"max\"]')"), 'Kimi is showing unsupported Codex options')
      await wait(() => evaluate("!!document.querySelector('select[aria-label=\"架构模型\"] option[value=\"kimi-session-smoke\"]')"), 'The chat model picker did not retain the configured Kimi model across the restart')
      await choose('[aria-label="架构模型"]', 'kimi-session-smoke')
      await choose('[aria-label="架构 Agent"]', 'codex')
      check(await evaluate("document.querySelector('[aria-label=\"速度\"]').value === 'priority' && document.querySelector('[aria-label=\"权限\"]').value === 'workspace-write' && document.querySelector('[aria-label=\"思考强度\"]').value === 'high' && document.querySelector('[aria-label=\"架构模型\"]').value === 'codex-default-smoke'"), 'Switching providers dropped the existing per-provider preferences')
      await choose('[aria-label="架构 Agent"]', 'kimi')
      check(await evaluate("document.querySelector('[aria-label=\"架构模型\"]').value === 'kimi-session-smoke'"), 'Kimi session model was not restored')
      await screenshot('architecture-agent-options.png', true)
      checks.push('AI settings and per-conversation Kimi/Codex options remain independent')
      await wait(() => evaluate("!!document.querySelector('.architecture-workspace:not([hidden]) .av-frame')"), 'Architecture diagram did not render after initialization')
      await evaluate("window.timber.archRender = window.__archRenderOriginal; undefined")
      check(await evaluate("!document.querySelector('.av-load-progress')"), 'Architecture progress stayed visible after rendering completed')
      checks.push('real architecture initialization progress and unified AI conversation')
      await evaluate(`(() => {
        window.__archOriginalFetch = window.fetch.bind(window)
        window.__archRequests = []
        window.fetch = (input, init) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
          if (url.includes('/git/log?')) return new Promise(resolve => setTimeout(resolve, 800)).then(() => window.__archOriginalFetch(input, init))
          if (!url.includes('/ai/arch')) return window.__archOriginalFetch(input, init)
          window.__archRequests.push(JSON.parse(init.body))
          const index = window.__archRequests.length
          const encoder = new TextEncoder()
          const stream = new ReadableStream({
            start(controller) {
              const emit = value => controller.enqueue(encoder.encode(JSON.stringify(value) + '\\n'))
              const command = { event: 'progress', stage: 'tool', label: '执行命令', detail: 'git status', toolId: 'smoke-tool' }
              emit({ ...command, status: 'running', ...(index === 1 ? { toolKind: 'command', output: 'Scanning worktree…' } : {}) })
              if (index >= 3) {
                window.__archEmitRunning = () => emit({ event: 'progress', stage: 'tool', status: 'running', label: '读取更多上下文', detail: 'src/background.ts', toolId: 'smoke-extra-' + Date.now() })
                return
              }
              if (index === 1) {
                window.__archAdvanceFirstTool = () => emit({ ...command, status: 'running', toolKind: 'command', output: 'Reading index…' })
                window.__archCompleteFirstTool = () => {
                  emit({ ...command, status: 'done', toolKind: 'command', output: 'working tree clean', exitCode: 0 })
                  emit({ event: 'progress', stage: 'answer', status: 'running', label: '正在整理回答', text: '工作区干净，接下来检查入口。' })
                  emit({ event: 'progress', stage: 'tool', status: 'done', label: '读取文件', detail: 'src/entry.ts', toolId: 'read-tool', toolKind: 'read', output: 'export const entry = 1' })
                  emit({ event: 'progress', stage: 'tool', status: 'done', label: '修改文件', toolId: 'edit-tool', toolKind: 'write', files: [
                    { path: 'src/entry.ts', kind: 'modified' }, { path: 'src/old.ts', kind: 'deleted' }
                  ] })
                  emit({ event: 'progress', stage: 'answer', status: 'running', label: '正在整理回答', text: '**模拟**' })
                }
                window.__archFinishFirstTurn = () => {
                  emit({ event: 'result', result: { ok: true, answer: '工作区干净，接下来检查入口。**模拟**完成 1', backend: 'cli', cli: 'kimi' } })
                  controller.close()
                }
                return
              }
              setTimeout(() => {
                emit({ event: 'progress', stage: 'tool', status: 'done', label: '工具执行完成', detail: 'clean', toolId: 'smoke-tool' })
                emit({ event: 'progress', stage: 'answer', status: 'running', label: '正在整理回答', text: '**模拟**' })
              }, 500)
              setTimeout(() => {
                emit({ event: 'result', result: { ok: true, answer: '**模拟**完成 ' + index, backend: 'cli', cli: 'kimi' } })
                controller.close()
              }, 1000)
            }
          })
          return Promise.resolve(new Response(stream, { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } }))
        }
      })()`)
      await choose('[aria-label="会话模式"]', 'ask')
      await fill('.av-ai-input', '当前架构如何工作？')
      await evaluate("document.querySelector('[aria-label=\"发送\"]').click()")
      await wait(() => evaluate("document.querySelector('.av-ai-live-time')?.textContent.length > 0 && document.querySelector('.av-ai-live-detail')?.textContent === 'git status'"), 'Live Agent stage, elapsed time and tool preview did not render')
      await evaluate("document.querySelector('.arch-work-tool[data-kind=command] button').click(); window.__archAdvanceFirstTool()")
      await wait(() => evaluate("document.querySelector('.arch-work-tool[data-kind=command][data-status=running] .arch-work-output')?.textContent === 'Reading index…'"), 'A command output update did not arrive in the open row')
      await evaluate("window.__archCompleteFirstTool()")
      await wait(() => evaluate("document.querySelector('[aria-label=\"AI 回答\"] strong')?.textContent === '模拟' && !!document.querySelector('.av-ai-live')"), 'Partial Markdown did not render while the request was running')
      await evaluate("window.__archFinishFirstTurn()")
      await wait(() => evaluate("document.querySelector('[aria-label=\"AI 回答\"]')?.textContent === '模拟完成 1'"), 'Streamed Agent answer did not complete')
      check(await evaluate(`(() => {
        const command = document.querySelector('.arch-work-tool[data-kind=command]')
        const note = document.querySelector('.arch-work-message')
        const read = document.querySelector('.arch-work-tool[data-kind=read]')
        return command?.querySelector('.arch-work-input')?.textContent === 'git status' &&
          command.querySelector('.arch-work-output')?.textContent === 'working tree clean' &&
          command.querySelector('.arch-work-exit code')?.textContent === '0' &&
          note?.textContent === '工作区干净，接下来检查入口。' &&
          Boolean(command.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING) &&
          Boolean(note.compareDocumentPosition(read) & Node.DOCUMENT_POSITION_FOLLOWING)
      })()`), 'Command invocation, final output, exit code or chronological commentary was lost')
      await evaluate("document.querySelector('.arch-work-group-toggle').click(); document.querySelector('.arch-work-tool[data-kind=read] button').click(); document.querySelector('.arch-work-tool[data-kind=write] button').click()")
      check(await evaluate(`(() => {
        const read = document.querySelector('.arch-work-tool[data-kind=read]')
        const files = [...document.querySelectorAll('.arch-work-files li')].map(row => [row.querySelector('span').dataset.change, row.querySelector('code').textContent])
        return read?.querySelector('.arch-work-output')?.textContent === 'export const entry = 1' &&
          JSON.stringify(files) === JSON.stringify([['modified', 'src/entry.ts'], ['deleted', 'src/old.ts']])
      })()`), 'Expanded read and change operations did not show their reported data')
      await evaluate("document.querySelector('.av-ai-model-menu > summary').click()")
      await choose('[aria-label="架构 Agent"]', 'codex')
      await fill('.av-ai-input', '进一步说明调用链')
      await evaluate("document.querySelector('[aria-label=\"发送\"]').click()")
      await wait(() => evaluate("document.querySelectorAll('[aria-label=\"AI 回答\"]').length === 2 && document.querySelector('.ai-turn:last-child [aria-label=\"AI 回答\"]')?.textContent === '模拟完成 2'"), 'A follow-up replaced the previous turn or did not finish')
      check(await evaluate("document.querySelector('.ai-turn:last-child .arch-work-fold[aria-expanded=false]')?.textContent.startsWith('用时')"), 'Completed activity did not fold into its elapsed summary')
      await evaluate("document.querySelector('.ai-turn:last-child .arch-work-fold').click(); document.querySelector('.ai-turn:last-child .arch-work-tool button').click()")
      check(await evaluate("document.querySelector('.ai-turn:last-child .arch-work-output')?.textContent === 'clean'"), 'Activity from an older gateway did not retain its output')
      check(await evaluate(`(() => {
        const current = window.__archRequests[1]
        return current?.agent === 'codex' && current.options.model === 'codex-default-smoke' &&
          current.prompt === '进一步说明调用链' && current.history?.[0]?.prompt === '当前架构如何工作？' &&
          current.history[0].answer.includes('模拟') && current.history[0].provider.startsWith('kimi') &&
          !JSON.stringify(current.history).includes('Reading index') &&
          document.querySelector('.ai-turn:last-child .ai-handoff')?.textContent.includes('Kimi Code → Codex')
      })()`), 'The model switch did not carry the original goal and attributed answer into the same session')
      await fill('.av-ai-input', '停止这轮请求')
      await evaluate("document.querySelector('[aria-label=\"发送\"]').click()")
      await wait(() => evaluate("window.__archRequests.length === 3 && !!document.querySelector('[aria-label=\"停止当前请求\"]')"), 'Stop control did not appear')
      await evaluate(`(() => {
        const transcript = document.querySelector('.av-ai-conversation')
        transcript.style.maxHeight = '140px'
        transcript.scrollTop = transcript.scrollHeight
        transcript.dispatchEvent(new Event('scroll', { bubbles: true }))
      })()`)
      await evaluate("document.querySelector('.av-ai-conversation').scrollTop = 0; document.querySelector('.av-ai-conversation').dispatchEvent(new Event('scroll', { bubbles: true })); window.__archEmitRunning()")
      await wait(() => evaluate("[...document.querySelectorAll('.arch-work-tool-label')].some(label => label.textContent === '读取更多上下文') && !!document.querySelector('.ai-jump-latest')"), 'Reading older messages did not suspend bottom following')
      check(await evaluate("document.querySelector('.av-ai-conversation').scrollTop === 0"), 'New process output pulled the transcript away from older messages')
      await evaluate("document.querySelector('.ai-jump-latest').click(); window.__archEmitRunning()")
      await wait(() => evaluate(`(() => {
        const transcript = document.querySelector('.av-ai-conversation')
        return transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 2 && !document.querySelector('.ai-jump-latest')
      })()`), 'Transcript did not stick to the latest process output at the bottom')
      await screenshot('architecture-chat-polish.png', true)
      await evaluate("document.querySelector('.av-ai-conversation').style.maxHeight = ''")
      checks.push('chat follows new output at the bottom, preserves upward reading and jumps back to latest')
      await evaluate("document.querySelector('[aria-label=\"停止当前请求\"]').click()")
      await wait(() => evaluate("document.querySelector('.ai-turn:last-child .ai-outcome')?.textContent === '已停止'"), 'Stopping a turn lost its status')
      const sessionId = await evaluate("document.querySelector('.ai-thread-select').value")
      await evaluate("document.querySelector('[aria-label=\"新建会话\"]').click()")
      await wait(() => evaluate("document.querySelectorAll('.ai-thread-select option').length === 2 && !document.querySelector('.ai-turn')"), 'The new thread shows previous messages')
      await fill('.av-ai-input', '保留的草稿')
      await chooseView('history')
      await wait(() => evaluate("!!document.querySelector('.history-progress[role=progressbar]') && !!document.querySelector('.history-initial-loading')"), 'First history load did not show progress')
      await wait(() => evaluate("!!document.querySelector('.hv-row.selected') && document.querySelector('.cd-subject')?.textContent === 'fix: update answer'"), 'History did not load and select the newest commit')
      await chooseView('architecture')
      await wait(() => evaluate("document.querySelector('.av-ai-input')?.value === '保留的草稿'"), 'Leaving the architecture view did not persist the draft')
      await choose('.ai-thread-select', sessionId)
      await wait(() => evaluate("document.querySelectorAll('.ai-turn').length === 3 && document.querySelectorAll('[aria-label=\"AI 回答\"]').length === 2"), 'Reopening a session lost turns or answers')
      await evaluate("window.fetch = window.__archOriginalFetch; undefined")
      checks.push('persistent project sessions, multi-turn context, Markdown streaming, tool timeline and stop without a real model call')

      await evaluate(`(() => {
        const original = window.fetch.bind(window)
        window.__backgroundOriginalFetch = original
        window.__backgroundRun = { started: false, aborted: false, finished: false }
        window.fetch = (input, init) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
          if (!url.includes('/ai/arch')) return original(input, init)
          window.__backgroundRun.started = true
          init?.signal?.addEventListener('abort', () => { window.__backgroundRun.aborted = true }, { once: true })
          return new Promise(resolve => setTimeout(() => {
            const encoder = new TextEncoder()
            const stream = new ReadableStream({
              start(controller) {
                controller.enqueue(encoder.encode(JSON.stringify({ event: 'result', result: { ok: true, answer: '后台回答已完成', cli: 'kimi' } }) + '\\n'))
                controller.close()
              }
            })
            window.__backgroundRun.finished = true
            resolve(new Response(stream, { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } }))
          }, 700))
        }
      })()`)
      await choose('[aria-label="会话模式"]', 'ask')
      await fill('.av-ai-input', '切换项目后仍要继续吗？')
      await evaluate("document.querySelector('[aria-label=\"发送\"]').click()")
      await wait(() => evaluate("window.__backgroundRun.started"), 'Background project request did not start')
      await evaluate("[...document.querySelectorAll('.proj-item')].find(button => button.textContent.includes('Ordinary folder')).click()")
      await wait(() => evaluate("window.__backgroundRun.finished && document.querySelector('.architecture-workspace')?.hidden && document.querySelector('.architecture-sidebar .ai-turn:last-child .av-ai-answer')?.textContent === '后台回答已完成'"), 'Switching projects stopped or hid the background result').catch(async () => {
        const state = await evaluate(`(() => ({
          run: window.__backgroundRun,
          workspaces: [...document.querySelectorAll('.architecture-workspace')].map(workspace => ({ hidden: workspace.hidden, text: workspace.querySelector('.ai-turn:last-child')?.textContent, answers: [...workspace.querySelectorAll('.av-ai-answer')].map(answer => answer.textContent) })),
          activeProject: document.querySelector('.proj-item.active')?.textContent,
          view: document.querySelector('.tb-view-trigger')?.dataset.view
        }))()`)
        throw new Error('Background switch diagnostics: ' + JSON.stringify(state))
      })
      check(await evaluate("window.__backgroundRun.aborted === false"), 'Project switching aborted the AI request signal')
      await evaluate("[...document.querySelectorAll('.proj-item')].find(button => button.textContent.includes('Project folder')).click()")
      await wait(() => evaluate("!document.querySelector('.architecture-workspace')?.hidden && document.querySelector('.architecture-sidebar .ai-turn:last-child .av-ai-answer')?.textContent === '后台回答已完成' && !document.querySelector('[aria-label=\"停止当前请求\"]')"), 'The original project did not restore its completed AI session')
      await evaluate("window.fetch = window.__backgroundOriginalFetch; undefined")
      checks.push('AI streams keep running across project switches and restore in their original workspace')

      await chooseView('history')
      await wait(() => evaluate("document.querySelector('.tb-view-trigger').dataset.view === 'history' && document.querySelectorAll('.hv-row').length === 2 && !!document.querySelector('.hv-day h3')"), 'Folder history navigation or date grouping failed')
      await fill('[aria-label="搜索提交"]', 'initial')
      await wait(() => evaluate("document.querySelectorAll('.hv-row').length === 1 && document.querySelector('.cd-subject')?.textContent === 'initial'"), 'Git log search did not narrow or select the result')
      await evaluate("document.querySelector('[aria-label=\"清除提交搜索\"]').click()")
      await wait(() => evaluate("document.querySelectorAll('.hv-row').length === 2 && !!document.querySelector('[aria-label=\"历史分支或标签\"] option[value=\"refs/tags/smoke-base\"]')"), 'Commit search reset or tag discovery failed')
      await choose('[aria-label="历史分支或标签"]', 'refs/tags/smoke-base')
      await wait(() => evaluate("document.querySelectorAll('.hv-row').length === 1 && document.querySelector('.cd-subject')?.textContent === 'initial'"), 'Commit history did not follow the selected tag')
      const workspaceFont = await evaluate(`(() => {
        const probe = document.createElement('span')
        probe.hidden = true
        probe.style.fontFamily = 'var(--system-fonts)'
        document.body.append(probe)
        const font = getComputedStyle(probe).fontFamily
        probe.remove()
        return font
      })()`)
      const detailType = await evaluate(`(() => {
        const font = (selector) => {
          const element = document.querySelector(selector)
          return element && getComputedStyle(element).fontFamily
        }
        return {
          message: document.querySelector('.cd-body')?.textContent,
          title: font('.cd-subject'), details: font('.cd-body'), path: font('.cd-path'), sha: font('.cd-sha')
        }
      })()`)
      check(detailType.message?.includes('扫描入口与依赖') && workspaceFont === detailType.title && workspaceFont === detailType.details &&
        workspaceFont === detailType.path && detailType.sha && workspaceFont !== detailType.sha,
        'Commit subjects, messages and file names must share the UI font while the SHA stays monospaced: ' + JSON.stringify(detailType))
      await fill('[aria-label="筛选变更文件"]', 'index.ts')
      await wait(() => evaluate("document.querySelectorAll('.cd-file').length === 1 && document.querySelector('.cd-path')?.textContent.trim() === 'index.ts'"), 'Changed-file filter did not work')
      await evaluate("document.querySelector('.cd-file').click()")
      await wait(() => evaluate("document.querySelector('.cd-diff-line.add')?.textContent.includes('answer = 42')"), 'Inline diff does not show the selected file')
      await evaluate("document.querySelector('.cd-diff-wrap').click()")
      check(await evaluate("document.querySelector('.cd-diff-scroll').classList.contains('wrap') && !!document.querySelector('[aria-label=\"下一处差异\"]')"), 'Diff controls did not apply wrapping or show hunk navigation')
      check(await evaluate(`getComputedStyle(document.querySelector('.cd-diff-text')).fontFamily.includes(${JSON.stringify(codeFont)}) &&
        getComputedStyle(document.querySelector('.cd-diff-tools')).fontFamily === ${JSON.stringify(workspaceFont)}`), 'Diff code must honor the configured code face while the controls use the UI face')
      checks.push('history reference and commit search, auto selection, file filtering and inline diff controls')

      const chooseHistoryView = (label) => evaluate(`[...document.querySelectorAll('.history-view-switch button')].find(button => button.textContent === ${JSON.stringify(label)}).click()`)
      await choose('[aria-label="历史分支或标签"]', 'all-branches')
      await chooseHistoryView('分支图')
      await wait(() => evaluate("document.querySelectorAll('.history-graph-row').length === 4 && !!document.querySelector('.history-node-core') && document.querySelector('.history-graph-rows').textContent.includes('smoke-merge')"), 'All-refs commit graph did not show branch topology')
      await chooseHistoryView('活动概览')
      await wait(() => evaluate("document.querySelectorAll('.history-activity-chart > button').length === 28 && document.querySelector('.history-activity-totals dd')?.textContent === '4'"), 'Activity view did not aggregate commits')
      await evaluate("[...document.querySelectorAll('.history-activity-controls button')].find(button => button.textContent === '变更行').click()")
      await wait(() => evaluate("!!document.querySelector('.history-activity-add')"), 'Activity metric did not switch to added and removed lines')
      await chooseHistoryView('AI 会话')
      await wait(() => evaluate("document.querySelectorAll('.history-session-list button').length === 1 && document.querySelectorAll('.history-checkpoints button').length === 2"), 'Modern and legacy checkpoints did not group into one session')
      await wait(() => evaluate("!!document.querySelector('.ec-transcript-btn') && document.querySelector('.history-session-detail > h3')?.textContent === '接着检查差异' && document.querySelector('.history-session-commits button')?.textContent.includes('fix: update answer')"), 'Checkpoint did not use the latest user prompt or link back to Git')
      await evaluate("document.querySelector('.ec-transcript-btn').click()")
      await wait(() => evaluate(`(() => {
        const transcript = document.querySelector('.ec-transcript')
        return transcript?.textContent.includes('更新测试用的答案') &&
          transcript.querySelector('.ec-chat-assistant .av-ai-answer strong')?.textContent === '修改已完成。' &&
          transcript.querySelector('.ec-tool-activity summary')?.textContent.includes('完成 1 项操作') &&
          !transcript.textContent.includes('custom_tool_call') && !transcript.textContent.includes('不应显示内部路径') &&
          !document.querySelector('.ec-msg') && !document.querySelector('.ec-id')
      })()`), 'Codex dialogue was not rendered as clean chat Markdown with friendly tool activity')
      await screenshot('history-ai-chat.png', true)
      await evaluate("document.querySelector('.history-session-commits button').click()")
      await wait(() => evaluate("document.querySelector('.cd-subject')?.textContent === 'fix: update answer' && document.querySelectorAll('.entire-card').length === 2"), 'Session drill-down dropped one of the commit checkpoints')

      await evaluate(`(() => {
        window.__entireOriginalFetch = window.fetch.bind(window)
        window.__entireEnabled = false
        window.__entireTrusted = false
        window.__entireKimi = false
        window.fetch = (input, init) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
          if (!['status', 'enable', 'codex/approve'].some((route) => url.endsWith('/entire/' + route))) return window.__entireOriginalFetch(input, init)
          const body = init?.body ? JSON.parse(init.body) : {}
          if (url.endsWith('/enable') && init?.method === 'POST') {
            if (body.agent === 'codex') window.__entireEnabled = true
            if (body.agent === 'kimi' && body.receipt === 'kimi-review') window.__entireKimi = true
          }
          if (url.endsWith('/codex/approve') && init?.method === 'POST') window.__entireTrusted = body.receipt === 'codex-review'
          return Promise.resolve(new Response(JSON.stringify({
            repo: true, root: 'smoke-folder', cli: true, version: '0.11.5', configured: window.__entireEnabled,
            enabled: window.__entireEnabled, agents: window.__entireEnabled ? ['Codex'] : [], codexAvailable: true, pushDisabled: true, checkpoints: 2,
            codexState: window.__entireEnabled ? window.__entireTrusted ? 'ready' : 'review' : undefined,
            codexActiveSessions: window.__entireTrusted ? 1 : undefined,
            codexReview: window.__entireEnabled && !window.__entireTrusted ? {
              source: '.codex/hooks.json', receipt: 'codex-review', windowsDriveAliases: true, hooks: [{ event: 'stop', command: 'entire hooks codex stop' }]
            } : undefined,
            kimiAvailable: true, kimiState: window.__entireKimi ? 'ready' : 'review',
            kimiActiveSessions: window.__entireKimi ? 0 : undefined,
            kimiReview: window.__entireKimi ? undefined : {
              source: '.kimi-code/config.toml', receipt: 'kimi-review', hooks: [{ event: 'Stop', command: 'timber-kimi capture' }]
            }
          }), { headers: { 'Content-Type': 'application/json' } }))
        }
      })()`)
      await chooseHistoryView('AI 会话')
      await evaluate("document.querySelector('.entire-setup-trigger').click()")
      await wait(() => evaluate("!!document.querySelector('.entire-setup-dialog[open] .btn-primary')"), 'Entire setup did not offer Codex activation')
      await evaluate("document.querySelector('.entire-setup-dialog .btn-primary').click()")
      await wait(() => evaluate("window.__entireEnabled && !window.__entireTrusted && document.querySelector('.entire-hook-review ul')?.textContent.includes('entire hooks codex stop') && document.querySelector('.entire-setup-dialog')?.textContent.includes('大小写盘符')"), 'Codex commands or drive-alias review were not shown before explicit trust')
      await evaluate("[...document.querySelectorAll('.entire-hook-actions button')].find(button => button.textContent.includes('信任这 1 项')).click()")
      await wait(() => evaluate("window.__entireTrusted && document.querySelector('.entire-agent-state')?.textContent === '钩子已审核' && document.querySelector('.entire-agent-captured')?.textContent === '已采集 1 个活动会话'"), 'Entire setup did not distinguish verified Codex trust from actual capture')
      await evaluate("[...document.querySelectorAll('.entire-agent-head button')].find(button => button.textContent === '查看并启用').click()")
      await wait(() => evaluate("!window.__entireKimi && document.querySelector('.entire-hook-review ul')?.textContent.includes('timber-kimi capture')"), 'Kimi commands were not shown before opt-in')
      await evaluate("[...document.querySelectorAll('.entire-hook-actions button')].find(button => button.textContent === '启用 Kimi Code 采集').click()")
      await wait(() => evaluate("window.__entireKimi && [...document.querySelectorAll('.entire-agent')][1]?.querySelector('.entire-agent-state')?.textContent === '钩子已配置' && [...document.querySelectorAll('.entire-agent')][1]?.textContent.includes('尚未检测到活动会话')"), 'Kimi capture could not be enabled alongside Codex')
      await evaluate("document.querySelector('[aria-label=\"关闭 Entire 配置\"]').click(); window.fetch = window.__entireOriginalFetch; undefined")
      checks.push('history progress, topology, activity, Entire session drill-down, and Codex/Kimi hook review')

      await evaluate(`(() => {
        const original = window.fetch.bind(window)
        window.__plainRequests = { checked: false, history: [] }
        window.__restorePlainFetch = () => { window.fetch = original }
        window.fetch = async (input, init) => {
          const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, location.href)
          const local = url.pathname.startsWith('/api/projects/smoke-ordinary/')
          if (local && (url.pathname.includes('/git/') || url.pathname.includes('/entire/'))) window.__plainRequests.history.push(url.pathname)
          const response = await original(input, init)
          if (local && url.pathname.endsWith('/arch/refs')) {
            window.__plainRequests.checked ||= (await response.clone().json()).error === 'not-a-repo'
          }
          return response
        }
        ;[...document.querySelectorAll('.proj-item')].find(button => button.textContent.includes('Ordinary folder')).click()
      })()`)
      await wait(() => evaluate("window.__plainRequests?.checked && document.querySelector('.tb-view-trigger').dataset.view === 'resources' && !document.querySelector('.history-view, .history-sidebar')"), 'Switching to a non-Git folder did not exit history')
      await openViewMenu()
      check(await evaluate("!!document.querySelector('.tb-view-menu [data-view=architecture]:not(:disabled)') && !document.querySelector('.tb-view-menu [data-view=history]')"), 'Plain folder should allow architecture but not show history')
      check(await evaluate("![...document.querySelectorAll('.resource-sidebar .sb-tabs button')].some(button => button.textContent.trim() === 'Git')"), 'Resource sidebar showed Git for an ordinary folder')
      await chooseView('architecture')
      await wait(() => evaluate("document.querySelector('.architecture-workspace:not([hidden]) .av-frame')?.srcdoc.includes('浏览页') && document.querySelector('.architecture-workspace:not([hidden]) .av-frame').srcdoc.includes('服务')"), 'Source files without Git did not produce a real architecture diagram')
      check(await evaluate(`(() => {
        const workspace = document.querySelector('.architecture-workspace:not([hidden])')
        return workspace && !workspace.querySelector('.av-toolbar select') && ![...workspace.querySelectorAll('.av-mode button')].some(button => button.textContent.trim() === '对比') && document.querySelector('.architecture-sidebar:not([hidden]) .ai-ref-chip')?.textContent === '当前目录'
      })()`), 'Ordinary architecture exposed Git refs or used a Git reference in AI')

      const extra = path.join(ordinaryDir, 'refresh-module')
      fs.mkdirSync(extra)
      fs.writeFileSync(path.join(extra, 'index.ts'), 'export const added = true\n')
      await evaluate("document.querySelector('.av-refresh').click()")
      await wait(() => evaluate("document.querySelector('.architecture-workspace:not([hidden]) .av-frame')?.srcdoc.includes('refresh-module')"), 'Refreshing architecture did not rescan current working files')
      const chooseArchMode = label => evaluate(`[...document.querySelectorAll('.av-mode button')].find(button => button.textContent.trim() === ${JSON.stringify(label)}).click()`)
      check(await evaluate("![...document.querySelectorAll('.av-mode button')].some(button => button.textContent.trim() === '矩阵')"), 'Explore still exposes the old matrix tab')
      await chooseArchMode('架构分析')
      await wait(() => evaluate("document.querySelector('.av-insights')?.textContent.includes('最强耦合') && document.querySelector('.av-insights').textContent.includes('浏览页 → 服务')"), 'Static insights were not available without Git')
      check(await evaluate("!/热点|热度|近 300 提交/.test(document.querySelector('.av-insights').textContent) && window.__plainRequests.history.length === 0"), 'Ordinary insights exposed or requested history-only data')
      await evaluate("window.__restorePlainFetch()")
      check(!fs.existsSync(path.join(ordinaryDir, '.git')), 'Architecture analysis initialized Git in a plain folder')
      checks.push('ordinary folder architecture, refreshed sources and static analysis with no Git history')

      const repairedSavedGraph = await evaluate(`(async () => {
        const components = Array.from({ length: 28 }, (_, index) => ({ id: 'module_' + index, type: 'backend', label: 'Module ' + index,
          row: Math.floor(index / 6), col: index % 6, pos: [40, 40 + 112 * index], size: [160, 80] }))
        const old = { diagram_type: 'architecture', schema_version: 1, meta: { title: 'Saved portrait', quality_profile: 'standard', output: 'architecture.html' },
          components, connections: [], boundaries: [] }
        const result = await window.timber.archRender(JSON.stringify(old), 'current:portrait-migration-smoke')
        const svg = new DOMParser().parseFromString(result.html || '', 'text/html').querySelector('.diagram-container > svg')
        const [, , width, height] = (svg?.getAttribute('viewBox') || '').split(/\\s+/).map(Number)
        return { ok: result.ok, error: result.error, ratio: width / height, columns: new Set(result.spec?.components?.map(node => node.pos[0])).size }
      })()`)
      check(repairedSavedGraph.ok && repairedSavedGraph.columns === 6 && repairedSavedGraph.ratio >= 1.5 && repairedSavedGraph.ratio <= 2.2,
        'A valid old single-column save did not reflow through desktop archRender: ' + JSON.stringify(repairedSavedGraph))
      checks.push('desktop renderer reflows old single-column architecture saves into a real landscape SVG')

      const chooseProject = (name) => evaluate(`[...document.querySelectorAll('.sb-proj-list .proj-item')].find(project => project.textContent.includes(${JSON.stringify(name)})).click()`)
      const canvas = async () => {
        let result
        await wait(async () => {
          const frameName = await evaluate("[...document.querySelectorAll('.av-frame')].find(frame => frame.getClientRects().length)?.name")
          if (!frameName) return false
          for (const frame of win.webContents.mainFrame.frames) {
            if (frame.name !== frameName) continue
            if (await frame.executeJavaScript("!!document.getElementById('btn-present')").catch(() => false)) { result = frame; return true }
          }
          return false
        }, 'The visible architecture presentation control did not load')
        return result
      }
      const waitStage = (active) => wait(() => evaluate(`document.querySelector('.app-surface').classList.contains('architecture-presenting') === ${active}`), 'Presentation stage did not synchronize with the application')
      const sidebars = () => evaluate(`['.project-sidebar', '.architecture-sidebar'].map(selector => !!document.querySelector(selector)?.getClientRects().length)`)
      await chooseArchMode('架构图')
      check(await evaluate("!!document.querySelector('.av-new-diagram:not(:disabled)') && !!document.querySelector('.sb-arch-row[aria-pressed=true]')"), 'First architecture visit did not offer a new diagram or a source diagram')
      check((await sidebars()).every(Boolean), 'Presentation fixture did not start with both sidebars open')
      const sourceCanvas = await canvas()
      check(await evaluate("!!document.querySelector('.architecture-workspace:not([hidden]) .av-frame[aria-label]:not([title])')"),
        'The architecture frame name should be accessible without producing a native hint')
      await sourceCanvas.executeJavaScript(`(() => {
        const node = document.querySelector('g[data-node-id]')
        node.querySelector('rect').dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse', clientX: 3, clientY: 3 }))
      })()`)
      await wait(() => sourceCanvas.executeJavaScript(`(() => {
        const tips = document.querySelectorAll('[role="tooltip"]:not([hidden])')
        const [tip] = tips
        const svg = document.querySelector('.diagram-container > svg')
        const node = svg.querySelector('g[data-node-id]')
        const rect = tip?.getBoundingClientRect()
        return tips.length === 1 && svg.getAttribute('aria-label') && document.getElementById(svg.getAttribute('aria-describedby'))?.localName === 'desc' &&
          !svg.querySelector(':scope > title') && tip.querySelector('strong')?.textContent === node.dataset.nodeLabel &&
          node.getAttribute('aria-describedby')?.includes(tip.id) && !node.querySelector(':scope > title') && rect.left >= 0 && rect.top >= 0
      })()`), 'The themed architecture tooltip should be the only hint and keep the diagram accessible')
      const dismissedHint = await sourceCanvas.executeJavaScript(`(() => {
        const node = document.querySelector('g[data-node-id]')
        const tip = document.querySelector('#timber-ui-hint')
        const before = { hidden: tip.hidden, native: !!node.querySelector(':scope > title') }
        node.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
        return { before, hidden: tip.hidden, native: !!node.querySelector(':scope > title') }
      })()`)
      check(dismissedHint.hidden && !dismissedHint.native,
        'Closing the card under a stationary pointer must not bring back a native tooltip: ' + JSON.stringify(dismissedHint))
      await sourceCanvas.executeJavaScript(`document.querySelector('g[data-node-id] rect')
        .dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: document.querySelector('.diagram-container > svg') }))`)
      check(await sourceCanvas.executeJavaScript("!!document.querySelector('g[data-node-id]').querySelector(':scope > title') && !document.querySelector('.diagram-container > svg > title')"),
        'Leaving the node should restore its own title without restoring the canvas title')
      checks.push('a single themed hint per architecture node or reader switch, with native titles suppressed through dismissal')
      await sourceCanvas.executeJavaScript("document.getElementById('btn-present').click()")
      await waitStage(true)
      check((await sidebars()).every(visible => !visible) && await evaluate(`(() => {
        const app = document.querySelector('.app-surface').getBoundingClientRect()
        const map = document.querySelector('.architecture-workspace:not([hidden]) .av-frame').getBoundingClientRect()
        const bar = document.querySelector('.graph-presentation-bar')
        const barBounds = bar.getBoundingClientRect()
        return Math.abs(app.x - map.x) < 1 && Math.abs(app.width - map.width) < 1 &&
          Math.abs(app.bottom - map.bottom) < 1 && Math.abs(app.y - barBounds.y) < 1 &&
          Math.abs(barBounds.bottom - map.y) < 1 &&
          bar.querySelector('.graph-presentation-exit').textContent.includes('退出全屏')
      })()`), 'Architecture presentation did not use the entire application surface')
      await sourceCanvas.executeJavaScript("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))")
      await waitStage(false)
      check((await sidebars()).every(Boolean), 'Both sidebars did not restore after leaving presentation stage')

      const newDiagram = async (name, selector) => {
        await evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`)
        await wait(() => evaluate("document.querySelector('.app-dialog h2')?.textContent === '新建架构图'"), 'New architecture dialog did not open')
        await fill('.app-dialog input', name)
        await evaluate("document.querySelector('.app-dialog button[type=submit]').click()")
        await wait(() => evaluate(`document.querySelector('.sb-arch-row[aria-pressed=true] span')?.textContent === ${JSON.stringify(name)} && !!document.querySelector('.av-empty-draft .timber-logo') && !document.querySelector('.sb-arch-row[aria-pressed=true] small') && !document.querySelector('.architecture-workspace:not([hidden]) .av-frame')`), 'A new named diagram did not show the animated blank state: ' + name)
      }
      const diagramMenu = async (name, action) => {
        await evaluate(`[...document.querySelectorAll('.sb-arch-row')].find(button => button.querySelector('span')?.textContent === ${JSON.stringify(name)}).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 200 }))`)
        await wait(() => evaluate("!!document.querySelector('.ctx-menu')"), 'Diagram context menu did not open')
        await evaluate(`[...document.querySelectorAll('.ctx-item')].find(button => button.textContent === ${JSON.stringify(action)}).click()`)
      }
      await newDiagram('部署拓扑', '.av-new-diagram')
      await evaluate(`(async () => {
        const original = window.fetch
        const {base, token} = await window.timber.getApiInfo()
        const seed = await fetch(base + '/api/projects/smoke-ordinary/arch/spec?ref=HEAD', {headers:{'X-Timber-Token':token}}).then(r => r.json())
        if (!Array.isArray(seed.components)) throw new Error('Could not read the source fixture')
        window.__restoreFirstDiagram = () => { window.fetch = original }
        window.fetch = (input, init) => {
          const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, location.href)
          if (!url.pathname.endsWith('/ai/arch')) return original(input, init)
          const encoder = new TextEncoder()
          const stream = new ReadableStream({ start(controller) {
            const emit = event => controller.enqueue(encoder.encode(JSON.stringify(event) + '\\n'))
            emit({ event: 'source', spec: seed })
            emit({ event: 'progress', stage: 'agent', status: 'running', label: '生成第一版架构图' })
            window.__finishFirstDiagram = () => { emit({ event: 'result', result: { ok: true, spec: seed } }); controller.close() }
          } })
          return Promise.resolve(new Response(stream, { headers: { 'Content-Type': 'application/x-ndjson' } }))
        }
      })()`)
      await wait(() => evaluate("!!document.querySelector('.architecture-ai-host:not([hidden]) .av-ai-optimize:not(:disabled)')"), 'AI cannot generate a draft')
      await evaluate("document.querySelector('.architecture-ai-host:not([hidden]) .av-ai-optimize').click()")
      await wait(() => evaluate("document.querySelector('.architecture-ai-host:not([hidden]) .av-ai-live strong')?.textContent === '生成第一版架构图'"), 'Draft AI stage did not start')
      check(await evaluate("!!document.querySelector('.av-empty-draft') && !document.querySelector('.architecture-workspace:not([hidden]) .av-frame')"), 'The draft showed the intermediate source graph before AI finished')
      await evaluate("window.__finishFirstDiagram()")
      await wait(() => evaluate("document.querySelector('.architecture-workspace:not([hidden]) .av-frame')?.ariaLabel === '部署拓扑'"), 'The draft did not show the AI-generated graph')
      await evaluate("window.__restoreFirstDiagram()")
      checks.push('new named architecture stays blank through source preparation and renders only after AI saves it')
      await newDiagram('模块依赖', '.sb-arch-new')
      await evaluate(`(async () => {
        const original = window.fetch
        const library = await window.timber.readArchLibrary(${JSON.stringify(ordinaryDir)})
        const seed = library.diagrams.find(item => item.name === '部署拓扑').spec
        window.__namedSpec = {
          ...seed,
          meta: { ...seed.meta, title: 'AI 更新的规格', quality_profile: 'showcase' },
          components: seed.components.map((component, index) => ({
            ...component,
            pos: [40 + index * 100, 308],
            size: [120, 60],
            ...(index === 0 ? { label: 'CPowerSolut 相对定位', sublabel: 'COptionalDualSolut · 逐频质控/宽巷辅助' } : {})
          })),
          connections: seed.connections.map((connection, index) => index === 0 ? {
            ...connection, variant: 'return', fromSide: 'left', toSide: 'right', via: [[160, 308], [1920, 308]]
          } : connection)
        }
        window.__restoreNamedFetch = () => { window.fetch = original }
        window.fetch = (input, init) => {
          const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, location.href)
          if (!url.pathname.endsWith('/ai/arch')) return original(input, init)
          window.__namedRequest = JSON.parse(init.body)
          return new Promise(resolve => {
            window.__resolveNamedRequest = () => resolve(new Response(JSON.stringify({ ok: true, spec: window.__namedSpec }), {
              headers: { 'Content-Type': 'application/json' }
            }))
          })
        }
      })()`)
      await wait(() => evaluate("!!document.querySelector('.architecture-ai-host:not([hidden]) .av-ai-optimize:not(:disabled)')"), 'Named optimization did not become available')
      await evaluate("document.querySelector('.architecture-ai-host:not([hidden]) .av-ai-optimize').click()")
      await wait(() => evaluate(`window.__namedRequest?.action === 'optimize' && window.__namedRequest.prompt === ${JSON.stringify(defaultPrompt)}`), 'One-click generation did not send the system overview prompt')
      check(await evaluate("window.__namedRequest.timeoutMinutes === 47"), 'Generation did not use the configured timeout after reload')
      const openDiagram = (name) => evaluate(`[...document.querySelectorAll('.sb-arch-row')].find(button => button.querySelector('span')?.textContent === ${JSON.stringify(name)}).click()`)
      await openDiagram('部署拓扑')
      await wait(() => evaluate("document.querySelector('.architecture-workspace:not([hidden]) .av-frame')?.ariaLabel === '部署拓扑'"), 'Could not switch diagrams while optimization ran')
      await evaluate("window.__resolveNamedRequest()")
      await wait(() => evaluate(`(async () => {
        const library = await window.timber.readArchLibrary(${JSON.stringify(ordinaryDir)})
        const diagram = library.diagrams.find(item => item.name === '模块依赖')
        return diagram.spec?.meta.title === 'AI 更新的规格' && ['showcase', 'standard'].includes(diagram.spec.meta.quality_profile) &&
          diagram.spec.layout === undefined && diagram.spec.components.every(component => component.size && component.pos) &&
          diagram.spec.connections.every(connection => connection.variant !== 'return')
      })()`), 'The optimization result was not saved with schema-safe connections to the diagram that started it')
      check(await evaluate(`(async () => {
        const library = await window.timber.readArchLibrary(${JSON.stringify(ordinaryDir)})
        return document.querySelector('.architecture-workspace:not([hidden]) .av-frame')?.ariaLabel === '部署拓扑' && library.diagrams.find(item => item.name === '部署拓扑').spec.meta.title !== 'AI 更新的规格'
      })()`), 'An in-flight optimization replaced the diagram the user switched to')
      await evaluate("window.__restoreNamedFetch()")
      await openDiagram('模块依赖')
      await wait(() => evaluate("document.querySelector('.architecture-workspace:not([hidden]) .av-frame')?.ariaLabel === '模块依赖'"), 'Could not reopen the optimized diagram')
      checks.push('in-flight optimization updates only its original saved diagram')

      await evaluate(`(async () => {
        const original = window.fetch
        const library = await window.timber.readArchLibrary(${JSON.stringify(ordinaryDir)})
        window.__beforeTimeout = JSON.stringify(library.diagrams)
        const source = library.diagrams.find(item => item.name === '部署拓扑').spec
        window.__restoreTimeoutFetch = () => { window.fetch = original }
        window.fetch = (input, init) => {
          const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, location.href)
          if (!url.pathname.endsWith('/ai/arch')) return original(input, init)
          window.__stagedRequest = JSON.parse(init.body)
          const encoder = new TextEncoder()
          const stream = new ReadableStream({ start(controller) {
            const emit = event => controller.enqueue(encoder.encode(JSON.stringify(event) + '\\n'))
            emit({ event: 'source', spec: source })
            emit({ event: 'progress', stage: 'agent', status: 'running', label: '正在核对关键实现并深化架构图' })
            window.__finishWithTimeout = () => {
              emit({ event: 'result', result: { ok: false, error: 'timeout', message: 'AI 深化超过 4 分钟', output: 'RAW_CPP_TOOL_OUTPUT' } })
              controller.close()
            }
          } })
          return Promise.resolve(new Response(stream, { headers: { 'Content-Type': 'application/x-ndjson' } }))
        }
      })()`)
      await evaluate("document.querySelector('.architecture-ai-host:not([hidden]) .av-ai-optimize').click()")
      await wait(() => evaluate("document.querySelector('.architecture-ai-host:not([hidden]) .av-ai-live strong')?.textContent === '正在核对关键实现并深化架构图'"), 'Optimization did not enter the model stage')
      check(await evaluate("window.__stagedRequest.action === 'optimize' && !window.__stagedRequest.context.spec && document.querySelector('.architecture-workspace:not([hidden]) .av-frame')?.ariaLabel === '模块依赖'"), 'Optimization resent the saved spec or replaced the current diagram with its preview')
      await evaluate("document.querySelector('.av-source').click()")
      await wait(() => evaluate("document.querySelector('.architecture-workspace:not([hidden]) .av-frame')?.ariaLabel === '源码预览' && !!document.querySelector('.architecture-ai-host:not([hidden]) .av-ai-live')"), 'Source preview was unavailable while the model was running')
      await evaluate("window.__finishWithTimeout()")
      await wait(() => evaluate("document.querySelector('.architecture-ai-host:not([hidden]) .ai-turn:last-child .av-ai-error strong')?.textContent === 'AI 深化超时'"), 'Deepening timeout did not show a phase-specific status')
      check(await evaluate(`(async () => {
        const library = await window.timber.readArchLibrary(${JSON.stringify(ordinaryDir)})
        return JSON.stringify(library.diagrams) === window.__beforeTimeout &&
          document.querySelector('.architecture-workspace:not([hidden]) .av-frame')?.ariaLabel === '源码预览' &&
          !document.querySelector('.architecture-ai-host:not([hidden]) .ai-turn:last-child .av-ai-error').textContent.includes('RAW_CPP_TOOL_OUTPUT')
      })()`), 'Timeout lost the preview, changed a saved diagram, or exposed tool output as an error')
      await evaluate("window.__restoreTimeoutFetch()")
      await openDiagram('模块依赖')
      await wait(() => evaluate("document.querySelector('.architecture-workspace:not([hidden]) .av-frame')?.ariaLabel === '模块依赖'"), 'Could not reopen the retained diagram after timeout')
      checks.push('source preview survives AI timeout without overwriting saved diagrams')

      await diagramMenu('部署拓扑', '重命名…')
      await fill('.app-dialog input', '部署架构')
      await evaluate("document.querySelector('.app-dialog button[type=submit]').click()")
      await wait(() => evaluate("[...document.querySelectorAll('.sb-arch-row span')].some(label => label.textContent === '部署架构') && document.querySelector('.architecture-workspace:not([hidden]) .av-frame')?.ariaLabel === '模块依赖'"), 'Renaming one diagram replaced the other')
      await diagramMenu('部署架构', '删除…')
      await evaluate("document.querySelector('.app-dialog button[type=submit]').click()")
      await wait(() => evaluate("document.querySelector('.sb-arch-count')?.textContent === '1' && document.querySelector('.architecture-workspace:not([hidden]) .av-frame')?.ariaLabel === '模块依赖'"), 'Deleting one diagram deleted or replaced another')

      await evaluate("document.querySelector('.tb-set[title=\"探索侧栏\"]').click()")
      check((await sidebars()).join(',') === 'true,false', 'Could not start with only one sidebar open')
      const savedCanvas = await canvas()
      await savedCanvas.executeJavaScript("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', bubbles: true }))")
      await waitStage(true)
      await evaluate("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))")
      await waitStage(false)
      check((await sidebars()).join(',') === 'true,false', 'Leaving presentation changed the previously closed sidebar')
      checks.push('presentation uses the full app and restores both open and mixed sidebar preferences')

      await evaluate(`(() => {
        window.__projectViewTransitions = []
        const trigger = document.querySelector('.tb-view-trigger')
        const record = () => {
          const view = trigger?.dataset.view
          if (view && window.__projectViewTransitions.at(-1) !== view) window.__projectViewTransitions.push(view)
        }
        window.__projectViewObserver = new MutationObserver(record)
        window.__projectViewObserver.observe(trigger, { attributes: true, attributeFilter: ['data-view'] })
        record()
      })()`)
      await chooseProject('Project folder')
      await wait(() => evaluate("document.querySelector('.tb-view-trigger')?.dataset.view === 'history'"), 'The Git project did not remember its history view')
      await wait(() => evaluate("!document.querySelector('.history-initial-loading') && (!!document.querySelector('.cd-subject') || !!document.querySelector('.history-sessions .history-session-detail'))"), 'Restored history stayed loading after Git refs became ready')
      await pause(300)
      const projectViewTransitions = await evaluate("window.__projectViewObserver.disconnect(); window.__projectViewTransitions")
      check(!projectViewTransitions.includes('resources'), 'Project switch briefly rendered resources before history: ' + JSON.stringify(projectViewTransitions))
      await chooseProject('Ordinary folder')
      await wait(() => evaluate("document.querySelector('.tb-view-trigger')?.dataset.view === 'architecture' && document.querySelector('.architecture-workspace:not([hidden]) .av-frame')?.ariaLabel === '模块依赖'"), 'The other project did not remember its own architecture view and diagram')

      const knownOffline = Array.from({ length: 9 }, (_, i) => ({ id: `fixture-${i}`, name: `Offline project ${i}`, path: `/code/project-${i}`, docCount: 0 }))
      const localCount = await evaluate("document.querySelectorAll('.sb-proj-list .proj-item').length")
      const previousDefault = `完全基于当前项目的源码、配置和可用的 Git 事实重新生成架构图，不要参考现有 AI 画布的命名、分组、布局或推测。

- 画一张信息充足的系统架构图，不要把它简化成一条主流程。先盘点子系统、入口与接口、业务与公共模块、数据存储、后台任务、消息通道及外部集成，保留项目中实际存在且职责独立的部分。
- 用边界组织服务、进程、包或部署单元。在分组内保留关键子模块的职责和技术，用有方向的连线展示调用、数据读写、消息或 IPC 等依赖。主路径之外的重要支撑关系、跨边界连接和并行路径也要呈现。
- 按项目规模决定组件数量，不要为了凑固定数量而省略模块或拆碎实现。只聚合职责相同的内部细节，缩短文字、拉开分组和连线的间距，保持图可读。
- 每个组件、边界和连接均须有源码、配置或静态分析证据。无法确认的关系不画，不用虚构的服务或协议补全。
- 这是全量再生成，输出一份完整、可渲染的 archify architecture spec。不输出解释文字。`
      await evaluate(`(async () => {
        const library = await window.timber.readArchLibrary(${JSON.stringify(ordinaryDir)})
        const legacy = library.diagrams[0]
        localStorage.setItem(${JSON.stringify(`timber-current-architecture:${projectDir}`)}, JSON.stringify({ ...legacy, spec: { ...legacy.spec, meta: { ...legacy.spec.meta, title: '旧版保存架构' } } }))
        const settings = JSON.parse(localStorage.getItem('timber-settings'))
        localStorage.setItem('timber-settings', JSON.stringify({ ...settings, ai: { ...settings.ai, architecturePrompt: ${JSON.stringify(previousDefault)} } }))
        localStorage.setItem('timber-remotes', ${JSON.stringify(JSON.stringify([{
          id: 'remote-smoke', name: 'Offline fixture', host: '127.0.0.1', port: 9, token: 'smoke', connected: false,
          projects: knownOffline, projectPaths: [...knownOffline.map(row => row.path), '/code/registration-pending']
        }]))})
      })()`)
      win.webContents.reload()
      await wait(() => evaluate("document.querySelector('.tb-view-trigger')?.dataset.view === 'architecture' && document.querySelector('.architecture-workspace:not([hidden]) .av-frame')?.ariaLabel === '模块依赖'").catch(() => false), 'The project view or named diagram was lost on restart')
      await evaluate("document.querySelector('.tb-set[title=\"设置\"]').click()")
      await wait(() => evaluate("!!document.querySelector('[data-section=\"ai\"]')"), 'Settings did not open after restart')
      await evaluate("document.querySelector('[data-section=\"ai\"]').click()")
      await wait(() => evaluate("!!document.querySelector('[aria-label=\"一键生成提示词\"]')"), 'Generation prompt setting did not reopen')
      check(await evaluate("document.querySelector('[aria-label=\"一键生成提示词\"]').value") === defaultPrompt, 'The previously installed default prompt was not migrated')
      await evaluate("document.querySelector('.st-close').click()")
      await wait(() => evaluate("!!document.querySelector('.sb-proj-list')"), 'Project sidebar did not reopen after checking the migrated prompt')
      const projectsLayout = await evaluate(`(() => {
        const list = document.querySelector('.sb-proj-list')
        list.scrollTop = list.scrollHeight
        return { shownTotal: Number(document.querySelector('.sb-proj-total').textContent), count: list.childElementCount,
          height: list.clientHeight, scroll: list.scrollTop, pending: list.lastElementChild?.textContent.includes('registration-pending') }
      })()`)
      check(projectsLayout.shownTotal === localCount + 10 && projectsLayout.count === localCount + 10 && projectsLayout.height <= 358 && projectsLayout.scroll > 0 && projectsLayout.pending,
        'The project list did not count offline projects once and scroll after ten rows: ' + JSON.stringify(projectsLayout))
      await evaluate("document.querySelector('.sb-proj-list').scrollTop = 0")
      checks.push('per-project workspace memory across switches and restart, named diagrams, and scrolling offline projects')

      await chooseProject('Project folder')
      await wait(() => evaluate("document.querySelector('.tb-view-trigger')?.dataset.view === 'history'"), 'The Git project lost its history preference on restart')
      await chooseView('architecture')
      await wait(() => evaluate("document.querySelector('.sb-arch-row[aria-pressed=true] span')?.textContent === '旧版保存架构' && document.querySelector('.architecture-workspace:not([hidden]) .av-frame')?.ariaLabel === '旧版保存架构'"), 'Legacy architecture did not migrate into the new library')
      check([projectDir, ordinaryDir].every(folder => fs.existsSync(path.join(folder, '.timber/arch/diagrams.json'))), 'Saved diagrams were not stored separately in each project')
      checks.push('the previous default prompt and saved diagram migrate without losing the original architecture')
      await wait(() => evaluate("[...document.querySelectorAll('.architecture-workspace:not([hidden]) .av-mode button')].some(button => button.textContent.trim() === '对比') && !!document.querySelector('.architecture-workspace:not([hidden]) .av-toolbar select option[value=smoke-base]')"), 'Returning to Git did not restore architecture comparison or tag selection')
      await chooseArchMode('对比')
      let comparison
      await wait(async () => {
        const name = await evaluate("[...document.querySelectorAll('.av-frame')].find(frame => frame.getClientRects().length)?.name")
        if (!name) return false
        comparison = win.webContents.mainFrame.frames.find((frame) => frame.name === name)
        return comparison?.executeJavaScript("!!document.querySelector('.proof-head h1')").catch(() => false)
      }, 'Architecture comparison did not open')
      const appearance = await comparison.executeJavaScript(`(() => {
        const heading = document.querySelector('.proof-head h1')
        const tab = document.querySelector('[data-target="base"]')
        const inheritedFont = getComputedStyle(heading).fontFamily
        tab.click()
        return { heading: heading.textContent, inheritedFont, tabFont: getComputedStyle(tab).fontFamily, switched: tab.getAttribute('aria-selected') === 'true' }
      })()`)
      check(appearance.heading === 'See what changed' && appearance.inheritedFont === workspaceFont && appearance.tabFont === workspaceFont && appearance.switched,
        'Architecture comparison typography, heading or tab behavior regressed: ' + JSON.stringify(appearance))
      checks.push('shared UI typography in architecture compare and commit detail, plus the shorter comparison heading')
      await chooseView('history')
      await evaluate("[...document.querySelectorAll('.proj-item')].find(button => button.textContent.includes('second.markdown')).click()")
      await wait(() => evaluate("document.querySelector('.tb-view-trigger').dataset.view === 'resources' && document.querySelector('.prose')?.textContent.includes('second-open')"), 'Selecting a file from history did not restore the resource view')
      checks.push('folder features enable correctly and returning to a single file exits history')
      await wait(() => evaluate("document.querySelector('.prose .mu-inline-image img')?.complete && document.querySelector('.prose .mu-inline-image img')?.naturalWidth > 0"), 'Fullscreen image fixture did not load')
      await evaluate(`(() => {
        const toolbar = document.querySelector('.mu-image-toolbar-container') || document.body.appendChild(document.createElement('div'))
        toolbar.classList.add('mu-float-wrapper', 'mu-image-toolbar-container')
        toolbar.style.opacity = '1'
      })()`)
      check(await evaluate("getComputedStyle(document.querySelector('.mu-image-toolbar-container')).display !== 'none'"), 'Muya image toolbar fixture is not visible before fullscreen')
      await evaluate("document.querySelector('.prose .mu-inline-image img').dispatchEvent(new MouseEvent('click', {bubbles:true,cancelable:true,detail:2}))")
      await wait(() => evaluate("!!document.querySelector('.img-lightbox-stage img')"), 'Image lightbox did not open in the application')
      await pause(100)
      const lightboxLayout = await evaluate(`(() => {
        const image = document.querySelector('.img-lightbox-stage img').getBoundingClientRect()
        const stage = document.querySelector('.img-lightbox-stage').getBoundingClientRect()
        const toolbar = document.querySelector('.img-lightbox-meta')
        const toolbarRect = toolbar.getBoundingClientRect()
        const actions = [...document.querySelectorAll('.img-lightbox-action')]
        return {
          imageBottom: image.bottom, stageBottom: stage.bottom, toolbarTop: toolbarRect.top, toolbarPosition: getComputedStyle(toolbar).position,
          muyaToolbarDisplay: getComputedStyle(document.querySelector('.mu-image-toolbar-container')).display,
          actionCount: actions.length,
          actionStyles: actions.map(button => ({ display: getComputedStyle(button).display, icons: button.querySelectorAll('svg').length })),
          styledActions: actions.length === 2 && actions.every(button => ['flex', 'inline-flex'].includes(getComputedStyle(button).display) && button.querySelector('svg')),
        }
      })()`)
      check(lightboxLayout.muyaToolbarDisplay === 'none', 'Muya edit/alignment toolbar is still visible over the fullscreen image: ' + JSON.stringify(lightboxLayout))
      check(lightboxLayout.toolbarPosition === 'static' && lightboxLayout.stageBottom <= lightboxLayout.toolbarTop && lightboxLayout.imageBottom <= lightboxLayout.toolbarTop, 'Fullscreen image toolbar still covers the picture: ' + JSON.stringify(lightboxLayout))
      check(lightboxLayout.styledActions, 'Fullscreen copy actions still use native buttons: ' + JSON.stringify(lightboxLayout))
      await screenshot('image-lightbox.png', true)
      await evaluate("document.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape',bubbles:true}))")
      await wait(() => evaluate("!document.querySelector('.img-lightbox')"), 'Image lightbox did not close')
      check(await evaluate("getComputedStyle(document.querySelector('.mu-image-toolbar-container')).display !== 'none'"), 'Muya image toolbar did not restore after fullscreen closed')
      checks.push('fullscreen hides Muya image controls and uses separate styled copy actions without covering picture content')
      await screenshot('editor-nord.png', true)
      check(consoleErrors.length === 0, 'Renderer errors: ' + consoleErrors.join('\n'))
      fs.writeFileSync(path.join(temp, 'result.json'), JSON.stringify({ passed: true, checks, consoleErrors, screenshots: temp, screenshotWarnings }, null, 2))
      clearTimeout(timeout)
      app.quit()
    } catch (error) {
      if (win && !win.isDestroyed()) await screenshot('failure.png').catch(() => {})
      const editorState = win && !win.isDestroyed() ? await evaluate(`(() => {
        const cm = document.querySelector('.CodeMirror')?.CodeMirror
        return {
          focused: document.hasFocus(), activeElement: document.activeElement?.tagName,
          documentVisibility: document.visibilityState, activeTab: document.querySelector('.doc-tab.active .tab-name')?.textContent,
          loadingStage: document.querySelector('.markdown-editor')?.dataset.loadingStage,
          renderedSections: document.querySelectorAll('.markdown-editor h2').length,
          value: cm?.getValue().slice(0, 300), cursor: cm?.getCursor(), sourceScroll: cm?.getScrollInfo(),
          outline: document.querySelector('.focus-outline-item')?.textContent,
          input: document.querySelector('.CodeMirror textarea')?.value.slice(0, 120)
        }
      })()`).catch(() => null) : null
      fs.writeFileSync(path.join(temp, 'result.json'), JSON.stringify({ passed: false, checks, error: String(error.stack || error), editorState, consoleErrors, screenshots: temp }, null, 2))
      clearTimeout(timeout)
      process.exitCode = 1
      app.quit()
    }
  }).catch(error => { console.error(error); process.exitCode = 1; clearTimeout(timeout); app.quit() })
}
