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
  const linkButton = label => `[...document.querySelectorAll('.md-link-popup button')].find(el=>el.textContent.trim()===${JSON.stringify(label)} || el.getAttribute('aria-label')===${JSON.stringify(label)})`
  const action = async label => {
    await wait('!!(' + linkButton(label) + ')', 'Missing link action ' + label)
    await run(linkButton(label) + '.click(); undefined')
  }
  const hoverLink = async (selector='.mu-link') => {
    await run(`document.querySelector(${JSON.stringify(selector)}).dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); undefined`)
    await wait(`!!document.querySelector('.md-link-tools')`, 'Link toolbar did not open')
  }

  app.whenReady().then(async () => {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    externalUrl = `http://127.0.0.1:${server.address().port}/`
    fs.mkdirSync(project, { recursive: true })
    fs.mkdirSync(path.join(profile, 'sidecar-data'), { recursive: true })
    fs.writeFileSync(path.join(project, 'links.md'), `# Links\n\nfirstpara\n\n**secondpara**\n\n[Example](${externalUrl})\n\nbefore <a id="12-不借用流动站起点用三差解静态基线"></a> after\n\n**快速跳转**　[[#五、创业方向与第一笔订单|创业方向]] · [[#九、接下来 90 天|90 天行动清单]] · [[#项目取舍]] · [[项目取舍]]\n\n\`[[#code]]\`\n\n${"正文\n\n".repeat(42)}## 五、创业方向与第一笔订单\n\n## 九、接下来 90 天\n\n## 项目取舍\n`)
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

    // Put the caret in the formatted end block first. Blurring it on Control
    // would replace the exact text node at the end of this native drag.
    win.webContents.focus()
    const points = await run(`['firstpara','secondpara'].map(text => {
      const walker = document.createTreeWalker(document.querySelector('.prose'), NodeFilter.SHOW_TEXT)
      let node
      while ((node=walker.nextNode()) && !node.data.includes(text)) {}
      const range=document.createRange()
      range.selectNodeContents(node)
      const rect=range.getBoundingClientRect()
      return {x:Math.round(text === 'firstpara' ? rect.left+1 : rect.right-1), y:Math.round(rect.top+rect.height/2)}
    })`)
    const input = data => win.webContents.sendInputEvent(data)
    for (const type of ['mouseDown','mouseUp']) input({type,...points[1],button:'left',clickCount:1})
    await new Promise(resolve => setTimeout(resolve, 90))
    input({type:'mouseDown',...points[0],button:'left',clickCount:1})
    for (let i=1;i<=8;i++) input({type:'mouseMove',buttons:1,
      x:Math.round(points[0].x+(points[1].x-points[0].x)*i/8), y:Math.round(points[0].y+(points[1].y-points[0].y)*i/8)})
    input({type:'mouseUp',...points[1],button:'left',clickCount:1})
    await wait("getSelection().toString().includes('secondpara')", 'Multi-paragraph drag failed')
    const before = await run('getSelection().toString()')
    assert.match(before, /firstpara[\s\S]*secondpara/)
    input({type:'keyDown',keyCode:'Control',modifiers:['control']})
    await new Promise(resolve => setTimeout(resolve, 80))
    assert.equal(await run('getSelection().toString()'), before)
    const copied = await run(`(() => {
      const data = new DataTransfer()
      const node = document.activeElement
      node.dispatchEvent(new KeyboardEvent('keydown',{key:'c',ctrlKey:true,bubbles:true}))
      node.dispatchEvent(new ClipboardEvent('copy',{clipboardData:data,bubbles:true,cancelable:true}))
      node.dispatchEvent(new KeyboardEvent('keyup',{key:'c',ctrlKey:true,bubbles:true}))
      return data.getData('text/plain')
    })()`)
    input({type:'keyUp',keyCode:'Control'})
    assert.match(copied,/firstpara[\s\S]*secondpara/)
    await run('getSelection().removeAllRanges()')
    await wait('document.querySelectorAll(".mu-link").length === 5', 'Double bracket references should render only outside code')
    const linkTexts = await run('[...document.querySelectorAll(".mu-link")].map(el=>el.textContent)')
    assert.deepEqual(linkTexts, ['Example','创业方向','90 天行动清单','项目取舍','项目取舍'])
    const activate = (index, ctrlKey = false) => run(`document.querySelectorAll('.mu-link')[${index}].dispatchEvent(new MouseEvent('click', {bubbles:true, cancelable:true, ctrlKey:${ctrlKey}})); undefined`)
    const pressLink = async (index, ctrlKey = false) => {
      const at = await run(`(() => {
        const rect = document.querySelectorAll('.mu-link')[${index}].getBoundingClientRect()
        return {x:Math.round(rect.left+rect.width/2), y:Math.round(rect.top+rect.height/2)}
      })()`)
      for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) input({type, ...at, button:'left', clickCount:1, modifiers:ctrlKey?['control']:[]})
    }
    await pressLink(1)
    await wait(`document.querySelector('.reader-body').scrollTop > 100`, 'Section alias did not scroll')
    await activate(2, true)
    await run("new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 170)))")
    assert.deepEqual(systemUrls, [])
    assert.equal(await run('!!document.querySelector(".ext-page")'), false)
    await run("document.querySelector('.reader-body').scrollTop = 0")
    await wait("document.querySelector('.reader-body').scrollTop === 0", 'Document did not return to links')
    await run('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())))')
    // Inspect both clipboard formats without overwriting the user's clipboard.
    await run(`Object.defineProperty(navigator, 'clipboard', {configurable: true, value: {
      writeText: async text => { window.lastCopy = {text} },
      write: async ([item]) => {
        const text = await (await item.getType('text/plain')).text()
        const html = await (await item.getType('text/html')).text()
        window.lastCopy = {text, html}
      }
    }}); undefined`)
    await run(`document.querySelectorAll('.mu-link')[1].dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}));undefined`)
    await wait("!!document.querySelector('.md-link-menu')", 'Chapter context menu missing')
    assert.equal(await run('!!(' + linkButton('复制原始网页链接') + ')'), false)
    await action('复制链接')
    await wait("window.lastCopy?.text === '#五、创业方向与第一笔订单'", 'Section copy lost its local destination')
    await run(`document.querySelector('.mu-link').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}));undefined`)
    await wait('!!(' + linkButton('复制原始网页链接') + ')', 'Missing raw link copy command')
    await action('复制原始网页链接')
    assert.deepEqual(await run('window.lastCopy'), {text: externalUrl})
    await hoverLink()
    await action('更多链接操作')
    await action('复制链接')
    await wait("!!window.lastCopy?.html", 'Missing rich clipboard link')
    assert.deepEqual(await run('window.lastCopy'), {text: externalUrl, html: `<a href="${externalUrl}">Example</a>`})
    await hoverLink()
    await action('更多链接操作')
    await action('复制')
    assert.deepEqual(await run('window.lastCopy'), {text: 'Example'})
    await run('delete navigator.clipboard; delete window.lastCopy')
    await hoverLink()
    await action('链接视图')
    await action('卡片视图')
    await wait("!!document.querySelector('.mu-link[data-link-view=card]')", 'Card view unavailable')
    await wait(() => fs.readFileSync(path.join(project, 'links.md'), 'utf8').includes('<!--timber-link:card-->'), 'Card setting was not saved')
    await run(`document.querySelector('[aria-label="源码模式"]').click(); undefined`)
    await wait("!!document.querySelector('.timber-source-editor')", 'Did not switch to source mode')
    await run(`document.querySelector('[aria-label="源码模式"]').click(); undefined`)
    await wait("!!document.querySelector('.mu-link[data-link-view=card]')", 'Saved card was not restored')
    assert.equal(pageRequests.length,0)
    await hoverLink()
    await action('链接视图')
    await action('预览视图')
    await wait("!!document.querySelector('.timber-link-preview webview')", 'Preview did not embed')
    await wait(() => pageRequests.length > 0, 'Preview did not load the linked page')
    await hoverLink()
    await action('链接视图')
    await action('标题视图')
    await wait("!document.querySelector('.mu-link[data-link-view]')", 'Title view did not replace preview')
    await hoverLink()
    await action('编辑链接')
    await wait("!!document.querySelector('.md-link-edit input')", 'Edit form did not open')
    await run(`(() => { const input=document.querySelector('.md-link-edit input')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'Edited')
      input.dispatchEvent(new Event('input',{bubbles:true})) })()`)
    await action('保存')
    await wait("document.querySelector('.mu-link')?.textContent === 'Edited'", 'Link edit failed')
    await pressLink(0, true)
    await wait(() => systemUrls.length===1,'Ctrl-click did not dispatch the system URL')
    await hoverLink()
    await action('更多链接操作')
    await action('打开系统浏览器')
    await wait(() => systemUrls.length===2,'Link menu did not dispatch system URL')
    assert.deepEqual(systemUrls, [externalUrl, externalUrl])
    assert.equal(await run('!!document.querySelector(".ext-page")'), false)
    await pressLink(0)
    await wait(`document.querySelector('.ext-page-embedded webview') && [...document.querySelectorAll('.doc-tab')].some(tab => tab.textContent.includes('127.0.0.1'))`, 'External link did not open as an application tab').catch(async () => {
      const state = await run(`({ text: document.querySelector('.app-body')?.textContent.slice(0, 1400), tabs: [...document.querySelectorAll('.doc-tab')].map(tab => tab.textContent), external: document.querySelector('.ext-page')?.outerHTML.slice(0, 500), toasts: [...document.querySelectorAll('.toast')].map(toast => toast.textContent) })`)
      throw new Error('External tab diagnostics: ' + JSON.stringify(state))
    })
    assert.equal(await run(`document.querySelectorAll('.app-body > .ext-page').length`), 0)
    await wait(() => pageRequests.length > 0, 'External webview did not load the linked page')
    assert.equal(await run(`document.querySelector('.ep-toolbar button[title="用系统浏览器打开"]') !== null`), true)
    await run(`document.querySelector('.ext-page-embedded .ep-btn[title="关闭"]').click(); undefined`)
    await wait(`!document.querySelector('.ext-page-embedded')`, 'External tab did not close')
    await wait("!!document.querySelector('.mu-link')", 'Document did not restore after browser close')
    await hoverLink()
    await action('取消链接')
    await wait("!document.querySelector('.mu-link[data-raw*=Edited]') && document.querySelector('.prose').textContent.includes('Edited')", 'Unlink did not preserve text')
    console.log('PASS: multi-paragraph copy, section navigation, link editing, display modes and browser routing')
  }).then(() => app.quit(), error => { console.error(error?.stack ?? error); process.exitCode = 1; app.quit() }).finally(() => server.close())
}
