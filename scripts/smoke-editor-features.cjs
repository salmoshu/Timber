// Exercise Word preview, Markdown table colors and blank projects in the
// production Electron renderer without touching the user's projects.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { pathToFileURL } = require('node:url')
const root = path.resolve(__dirname, '..')

if (!process.versions.electron || process.env.ELECTRON_RUN_AS_NODE) {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawnSync(require('electron'), [__filename], { cwd: root, timeout: 100_000, env, stdio: 'inherit', windowsHide: true })
  if (child.error) console.error(child.error)
  process.exitCode = child.status ?? 1
} else {
  const { app, BrowserWindow } = require('electron')
  const { Document, Paragraph, Table, TableRow, TableCell, Packer } = require('docx')
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'timber-editor-features-'))
  const profile = path.join(temp, 'profile')
  const folder = path.join(temp, 'records')
  const other = path.join(temp, 'other')
  const word = '维修记录.docx'
  const markdown = '表格颜色.md'
  const blank = '全新空白项目'
  fs.mkdirSync(folder)
  fs.mkdirSync(other)
  fs.mkdirSync(path.join(profile, 'sidecar-data'), { recursive: true })
  fs.writeFileSync(path.join(folder, markdown), '| 设备 | 状态 |\n| --- | --- |\n| 马达 | **已维护** |\n| 手柄 | 正常 |\n')
  fs.writeFileSync(path.join(profile, 'sidecar-data/projects.json'), JSON.stringify({ projects: [
    { id: 'records', name: '设备记录', path: folder, docCount: 2, addedAt: '2026-01-01T00:00:00.000Z' },
    { id: 'other', name: '较新项目', path: other, docCount: 0, addedAt: '2026-01-02T00:00:00.000Z' },
  ] }))

  app.setPath('userData', profile)
  app.setPath('sessionData', profile)
  app.getAppPath = () => root
  app.getVersion = () => require('../package.json').version
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
  app.on('browser-window-created', (_, window) => {
    window.setContentSize(1470, 920)
    window.webContents.setBackgroundThrottling(false)
    window.show = () => {}
  })
  app.on('will-quit', () => app.exit(process.exitCode || 0))

  async function wait(fn, message, max = 14_000) {
    let last
    for (const end = Date.now() + max; Date.now() < end;) {
      try { if (await fn()) return } catch (error) { last = error }
      await new Promise(resolve => setTimeout(resolve, 45))
    }
    throw new Error(message + (last ? ': ' + last.message : ''))
  }

  async function prepareWord() {
    if (process.env.TIMBER_WORD_SAMPLE) {
      fs.copyFileSync(process.env.TIMBER_WORD_SAMPLE, path.join(folder, word))
      return
    }
    const cell = text => new TableCell({ children: [new Paragraph(text)] })
    const document = new Document({ sections: [{ children: [
      new Paragraph('维修记录'),
      new Table({ rows: [new TableRow({ children: [cell('设备'), cell('状态')] }), new TableRow({ children: [cell('马达'), cell('已维修')] })] }),
    ] }] })
    fs.writeFileSync(path.join(folder, word), await Packer.toBuffer(document))
  }

  async function verify() {
    let win
    await wait(() => !!(win = BrowserWindow.getAllWindows()[0]), 'No Timber window')
    const run = async script => {
      try { return await win.webContents.executeJavaScript(script, true) }
      catch (error) { throw new Error('Renderer evaluation failed: ' + script.slice(0, 240), { cause: error }) }
    }
    const until = (script, message) => wait(() => run(script), message)
    const click = selector => run('document.querySelector(' + JSON.stringify(selector) + ').click(); undefined')
    const byText = (selector, label) => '[...document.querySelectorAll(' + JSON.stringify(selector) + ')].find(el => el.textContent.trim() === ' + JSON.stringify(label) + ')'
    const clickText = (selector, label) => run(byText(selector, label) + '?.click(); undefined')
    const fill = (selector, value) => run('(() => { const input = document.querySelector(' + JSON.stringify(selector) + '); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, ' + JSON.stringify(value) + '); input.dispatchEvent(new Event("input", {bubbles:true})); })()')
    const list = '[...document.querySelectorAll(".sb-proj-list .proj-name")].map(node => node.textContent)'
    const waitForOrder = (names, reason) => wait(async () => {
      const current = await run(list)
      return current.length === names.length && names.every((name, index) => current[index] === name)
    }, reason)
    await until('(' + list + ').length === 2', 'Initial projects not loaded')
    assert.deepEqual(await run(list), ['较新项目', '设备记录'])
    assert.equal(await run('document.querySelectorAll(".sb-proj-list .proj-item[title]").length'), 0, 'Project rows still expose path or context-menu hover hints')
    await clickText('.sb-proj-list .proj-name', '设备记录')

    const open = async name => {
      const entry = byText('.tree-doc .doc-name', name)
      await until('!!(' + entry + ')', 'File tree does not list ' + name)
      await run(entry + '.closest("button").click(); undefined')
    }
    await open(word)
    await until('!!document.querySelector("iframe.word-view")', 'Word did not render as a preview')
    assert.equal(await run('document.querySelector("iframe.word-view:not([title])")?.ariaLabel'), word)
    const rendered = await run('(() => { const frame = document.querySelector("iframe.word-view"); const page = new DOMParser().parseFromString(frame.srcdoc, "text/html"); return { sections: page.querySelectorAll("section.docx").length, cells: page.querySelectorAll("td").length, text: page.body.textContent.trim().length, sandbox: frame.getAttribute("sandbox") }; })()')
    assert.ok(rendered.sections > 0 && rendered.text > 10, JSON.stringify(rendered))
    if (!process.env.TIMBER_WORD_SAMPLE) assert.equal(rendered.cells, 4)
    assert.equal(rendered.sandbox, '')
    assert.deepEqual(await run(list), ['较新项目', '设备记录'], 'Browsing alone should not look like a modification')

    await open(markdown)
    await until('document.querySelectorAll(".mu-table-cell").length === 6', 'Markdown table did not open')
    const cellAt = (row, column) => `document.querySelector(".mu-table-cell").closest("table").rows[${row}].cells[${column}]`
    const cellEvent = (row, column, type, button = 0) => run(
      `${cellAt(row, column)}.dispatchEvent(new MouseEvent("${type}", {bubbles:true, cancelable:true, button:${button}, buttons:${type==='mousemove'?1:0}, clientX:420, clientY:200})); undefined`)
    const grip = axis => `.mu-table-drag-bar[data-drag="${axis}"]`
    const hover = async () => {
      await cellEvent(1, 1, 'mouseover')
      await until(`[...document.querySelectorAll(".mu-table-drag-container")].filter(n=>n.style.opacity==="1").length===2`, 'Did not see both row and column handles')
    }
    const clickGrip = async (axis, location) => {
      let point
      await wait(async () => {
        point = await run(`(() => {
          const handle = document.querySelector('${grip(axis)}')
          const rect = handle.getBoundingClientRect()
          const x = Math.round(rect.left + rect.width / 2)
          const y = Math.round(rect.top + rect.height / 2)
          return handle.contains(document.elementFromPoint(x, y)) ? {x, y} : null
        })()`)
        return !!point
      }, 'No clickable table handle at ' + axis)
      for (const type of ['mouseMove','mouseDown','mouseUp'])
        win.webContents.sendInputEvent({type, ...point, button:'left', clickCount:1})
      // The hidden cell menu retains both row and column actions while the
      // native mouse events are queued. Only interact with the visible grip menu.
      const item = '.mu-float-wrapper.mu-table-bar-tools [data-location="' + location + '"]'
      await until(`(() => {
        const action = document.querySelector('${item}')
        return action?.closest('.mu-float-wrapper').style.opacity === '1' && !action.closest('.mu-cell-actions')
      })()`, 'Table handle menu missing for ' + axis)
      await click(item)
    }
    const nativeDrag = async (axis, row, column, targetRow, targetColumn) => {
      await cellEvent(row, column, 'mouseover')
      await until(`[...document.querySelectorAll(".mu-table-drag-container")].filter(n=>n.style.opacity==="1").length===2`, 'Did not see both handles before native drag')
      const points = await run(`(() => {
        const handle = document.querySelector('${grip(axis)}')
        const start = handle.getBoundingClientRect()
        const end = ${cellAt(targetRow, targetColumn)}.getBoundingClientRect()
        return { start: {x: Math.round(start.left + start.width / 2), y: Math.round(start.top + start.height / 2)}, end: {x: Math.round(end.left + end.width / 2), y: Math.round(end.top + end.height / 2)} }
      })()`)
      const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
      // Electron's sendInputEvent does not preserve MouseEvent.buttons for a
      // held drag on every Windows display scale. CDP does, while still using
      // Chromium's native input pipeline and hit testing.
      win.webContents.debugger.attach('1.3')
      const dispatch = (type, point, buttons) => win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', {
        type, ...point, button: 'left', buttons, clickCount: 1,
      })
      try {
        await dispatch('mouseMoved', points.start, 0)
        await dispatch('mousePressed', points.start, 1)
        await pause(370)
        await dispatch('mouseMoved', {x:Math.round((points.start.x+points.end.x)/2), y:Math.round((points.start.y+points.end.y)/2)}, 1)
        await pause(50)
        await dispatch('mouseMoved', points.end, 1)
        await pause(50)
        await dispatch('mouseReleased', points.end, 0)
      } finally {
        win.webContents.debugger.detach()
      }
    }
    {
      await cellEvent(1, 1, 'mouseover')
      await until(`[...document.querySelectorAll(".mu-table-drag-container")].filter(n=>n.style.opacity==="1").length===2`, 'Handles missing before quick release')
      const points = await run(`(() => {
        const start = document.querySelector('${grip('right')}').getBoundingClientRect()
        const end = ${cellAt(0, 0)}.getBoundingClientRect()
        return {start:{x:Math.round(start.left+start.width/2),y:Math.round(start.top+start.height/2)},end:{x:Math.round(end.left+end.width/2),y:Math.round(end.top+end.height/2)}}
      })()`)
      win.webContents.sendInputEvent({type:'mouseMove', ...points.start})
      win.webContents.sendInputEvent({type:'mouseDown', ...points.start, button:'left', clickCount:1})
      win.webContents.sendInputEvent({type:'mouseMove', ...points.end, button:'left'})
      win.webContents.sendInputEvent({type:'mouseUp', ...points.end, button:'left', clickCount:1})
      await new Promise(resolve => setTimeout(resolve, 450))
      assert.equal(await run('document.querySelectorAll(".mu-drag-cell, .mu-cell-transform").length'), 0, 'Quick release started a stuck table drag')

      await nativeDrag('bottom', 1, 1, 1, 0)
      await until('[...document.querySelector(".mu-table-cell").closest("table").rows[0].cells].map(cell=>cell.textContent).join("|")==="状态|设备"', 'Native column drag did not reorder the table')
      await until('document.querySelectorAll(".mu-drag-cell, .mu-cell-transform").length===0', 'Column drag styles remained after mouseup')
      await until(`[...document.querySelectorAll(".mu-table-drag-container")].filter(n=>n.style.opacity==="1").length===2`, 'Column drag did not restore both handles')

      await nativeDrag('right', 1, 0, 2, 0)
      await until('document.querySelector(".mu-table-cell").closest("table").rows[1].cells[0].textContent==="正常"', 'Native row drag did not reorder the table')
      await until('document.querySelectorAll(".mu-drag-cell, .mu-cell-transform").length===0', 'Row drag styles remained after mouseup')
      await until(`[...document.querySelectorAll(".mu-table-drag-container")].filter(n=>n.style.opacity==="1").length===2`, 'Row drag did not restore both handles')
    }
    await hover()
    await clickGrip('right', 'next')
    await until('document.querySelectorAll(".mu-table-cell").length===8', 'Insert row via handle failed')
    await cellEvent(2, 1, 'contextmenu', 2)
    await until('document.querySelectorAll(".mu-cell-actions li.item").length===6', 'Row or column actions missing from cell menu')
    assert.equal(await run('Array.from(document.querySelectorAll(".mu-table-bar-tools")).every(el=>el.scrollWidth<=el.clientWidth+1)'), true, 'Table actions clipped horizontally')
    await click('.mu-cell-actions [data-target="row"][data-label="remove"]')
    await until('document.querySelectorAll(".mu-table-cell").length===6', 'Remove row failed')
    await hover()
    await clickGrip('bottom', 'right')
    await until('document.querySelectorAll(".mu-table-cell").length===9', 'Insert column via handle failed')
    await cellEvent(2, 2, 'contextmenu', 2)
    await click('.mu-cell-actions [data-target="column"][data-label="remove"]')
    await until('document.querySelectorAll(".mu-table-cell").length===6', 'Remove column failed')
    const fillCell = (color) => click(`.mu-table-paint-color[aria-label="单元格背景色 · ${color}"]`)
    await cellEvent(1, 1, 'contextmenu', 2)
    await fillCell('玫瑰')
    const countFilled = '[...document.querySelectorAll(".mu-table-cell")].filter(cell=>cell.style.backgroundColor).length'
    await until(countFilled+'===1', 'Single-cell paint leaked to its neighbours')
    await cellEvent(1, 0, 'mousedown')
    await cellEvent(1, 1, 'mousemove')
    await cellEvent(1, 1, 'mouseup')
    await until('document.querySelectorAll(".mu-table-cell-selected").length===2', 'Rectangle selection failed')
    await cellEvent(1, 1, 'contextmenu', 2)
    await fillCell('紫色')
    await until(`[...document.querySelectorAll(".mu-table-cell")].filter(cell=>cell.style.backgroundColor==='rgb(238, 228, 255)').length===2`, 'Selected cells did not get painted together')
    await cellEvent(2, 0, 'mousedown')
    await cellEvent(2, 0, 'mouseup')
    const paint = async (scope, color) => {
      await run('(() => { const table = document.querySelector(".mu-table-cell").closest("table"); const cell = ' +
        (scope === 'row' ? 'table.rows[1].cells[1]' : 'table.rows[2].cells[0]') +
        '; cell.dispatchEvent(new MouseEvent("contextmenu", {bubbles:true, cancelable:true, clientX:420, clientY:200, button:2})); })()')
      const scopeButton = '[data-paint-scope="' + scope + '"]'
      await until('!!document.querySelector(' + JSON.stringify(scopeButton) + ')', 'Table context menu did not open')
      await click(scopeButton)
      const swatch = '.mu-table-paint-color[aria-label="' + color + '"]'
      await until('!!document.querySelector(' + JSON.stringify(swatch) + ')', 'Color palette did not open for ' + scope)
      await click(swatch)
    }
    await paint('row', '整行背景色 · 琥珀')
    await until('[...document.querySelectorAll(".mu-table-cell")].filter(cell => cell.style.backgroundColor).length === 2', 'Row fill did not cover both cells')
    await paint('column', '整列字体色 · 蓝色')
    await until('[...document.querySelectorAll(".mu-table-cell")].filter(cell => cell.style.color === "rgb(53, 106, 197)").length === 3', 'Column text color did not cover header and all data rows')
    await wait(() => fs.readFileSync(path.join(folder, markdown), 'utf8').includes('timber-cell:#ffedc6,#356ac5'), 'Table colors did not save into the Markdown')
    // The file is durable before the renderer receives the save response
    // and reorders the sidebar. Check both outcomes independently.
    await waitForOrder(['设备记录', '较新项目'], 'Saving Markdown did not move the changed project to the top')

    const pinMenu = async (name, action) => {
      await run(byText('.sb-proj-list .proj-name', name) + '.closest(".proj-item").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 70, clientY: 150 })); undefined')
      await until('!!(' + byText('.ctx-item', action) + ')', 'Missing project menu action ' + action)
      await clickText('.ctx-item', action)
    }
    await pinMenu('较新项目', '置顶项目')
    await waitForOrder(['较新项目', '设备记录'], 'Pinned project did not move to the top')
    await click('.proj-create')
    assert.equal(await run('document.querySelectorAll(".project-dialog :is(.project-dialog-close, .st-close)").length'), 1)
    await clickText('.rd-choice-name', '新建空白项目')
    await until('!!document.querySelector(".new-project-form input")', 'Blank project form did not open')
    await fill('.new-project-form input', blank)
    await click('.new-project-picker')
    await until('!!document.querySelector(".path-selection-path")?.title', 'Parent directory picker did not load')
    assert.equal(await run('document.querySelectorAll("[aria-modal=true]").length'), 1)
    await run('document.querySelector(".path-address input").dispatchEvent(new KeyboardEvent("keydown", {key: "Escape", bubbles: true}))')
    await until('!!document.querySelector(".new-project-form input")', 'Escape did not return to the blank project form')
    assert.equal(await run('document.querySelector(".new-project-form input").value'), blank)
    await click('.new-project-picker')
    await until('!!document.querySelector(".path-selection-path")?.title', 'Reopened picker did not load')
    for (let i = 0; i < 35; i++) fs.mkdirSync(path.join(temp, 'dir-' + i))
    await fill('[aria-label="目录路径"]', temp)
    await click('.path-go')
    await until('document.querySelectorAll(".path-folder").length >= 35', 'Directory listing did not update')
    const scrolled = await run(`(() => {
      const list = document.querySelector('.path-folder-list')
      list.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 120 }))
      return list.scrollTop
    })()`)
    assert.ok(scrolled > 0 && scrolled < 120, 'Directory wheel was not dampened')
    await fill('.path-filter input', 'dir-21')
    await until('document.querySelectorAll(".path-folder").length === 1', 'Folder filtering failed')
    await click('.path-folder')
    await until('document.querySelector(".path-selection-path")?.title.endsWith("dir-21")', 'Failed to enter a filtered folder')
    await click('.path-address [aria-label="后退"]')
    await until('document.querySelector(".path-filter input").value === "dir-21" && document.querySelectorAll(".path-folder").length === 1', 'Back did not restore the previous folder filter')
    await click('.local-path-picker .btn-primary')
    await until('!document.querySelector(".local-path-picker") && !document.querySelector(".new-project-form button[type=submit]")?.disabled', 'Parent directory was not selected')
    await click('.new-project-form button[type=submit]')
    await until('!document.querySelector(".project-dialog") && (' + list + ').length === 3', 'Blank project was not added')
    assert.deepEqual(fs.readdirSync(path.join(temp, blank)), [], 'Blank project created unexpected files')
    await waitForOrder(['较新项目', blank, '设备记录'], 'Blank project did not appear below the pinned project')
    await pinMenu('较新项目', '取消置顶')
    await waitForOrder([blank, '设备记录', '较新项目'], 'Unpinning did not restore activity order')

    await clickText('.sb-proj-list .proj-name', '设备记录')
    await open(markdown)
    await until('[...document.querySelectorAll(".mu-table-cell")].filter(cell => cell.style.color === "rgb(53, 106, 197)").length === 3', 'Saved table lost its format on reopening')
    console.log('PASS Word (' + rendered.sections + ' pages, ' + rendered.cells + ' cells), persistent table colors, recency, pinned projects and blank creation')
  }

  app.whenReady().then(prepareWord).then(() => import(pathToFileURL(path.join(root, 'out/main/index.js')).href))
    .then(verify).then(() => app.quit(), error => { console.error(error?.stack ?? error); process.exitCode = 1; app.quit() })
}
