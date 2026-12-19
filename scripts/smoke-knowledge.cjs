// Exercises the packaged renderer and real sidecar with isolated Git projects.
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { pathToFileURL } = require('node:url')
const { spawn, execFileSync } = require('node:child_process')
const root = path.resolve(__dirname, '..')
const temp = process.env.TIMBER_KNOWLEDGE_SMOKE_DIR
const built = process.env.TIMBER_KNOWLEDGE_SMOKE_BUILD || path.join(root, 'out')

if (!process.versions.electron || process.env.ELECTRON_RUN_AS_NODE) {
  const workDir = fs.mkdtempSync(path.join(root, 'tmp', 'knowledge-smoke-'))
  const env = { ...process.env, TIMBER_KNOWLEDGE_SMOKE_DIR: workDir }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(require('electron'), [__filename], { cwd: root, env, windowsHide: true, stdio: 'inherit' })
  const timer = setTimeout(() => child.kill(), 110_000)
  child.on('error', (error) => { clearTimeout(timer); console.error(error); process.exitCode = 1 })
  child.on('exit', (code) => {
    clearTimeout(timer)
    const report = path.join(workDir, 'result.json')
    if (fs.existsSync(report)) console.log(fs.readFileSync(report, 'utf8'))
    process.exitCode = code ?? 1
  })
} else {
  const { app, BrowserWindow } = require('electron')
  const profile = path.join(temp, 'profile')
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)
  app.getAppPath = () => root
  app.getVersion = () => require('../package.json').version
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
  app.on('will-quit', () => app.exit(process.exitCode || 0))
  app.on('browser-window-created', (_event, win) => {
    win.webContents.setBackgroundThrottling(false)
    win.on('show', () => win.hide())
  })

  const checkGit = (cwd, ...args) => execFileSync('git', [
    '-c', 'user.name=Knowledge Smoke', '-c', 'user.email=smoke@example.test', '-c', 'commit.gpgSign=false', ...args
  ], { cwd, encoding: 'utf8', windowsHide: true, stdio: 'pipe' }).trim()
  const commit = (cwd, label) => {
    checkGit(cwd, 'add', '-A')
    checkGit(cwd, 'commit', '-qm', label)
    return checkGit(cwd, 'rev-parse', 'HEAD')
  }
  const projects = ['Open-GNSS fixture', 'StarRTK fixture'].map((name, index) => {
    const dir = path.join(temp, index ? '接收机 Beta' : '信号 Alpha')
    fs.mkdirSync(dir, { recursive: true })
    checkGit(dir, 'init', '-q', '-b', 'main')
    fs.writeFileSync(path.join(dir, index ? 'decoder.cpp' : '历元 & 时间.md'),
      index ? '// rtkepoch handles receiver alignment\n' : '# 原始设计\n\nrtkepoch original-epoch\n')
    if (!index) fs.writeFileSync(path.join(dir, 'removed.md'), 'deprecatedrtkmarker\n')
    const sha = commit(dir, 'baseline')
    if (!index) fs.writeFileSync(path.join(dir, '历元 & 时间.md'), 'rtkepoch uncommittedrtk\n')
    return { id: 'fixture-' + index, name, path: dir, sha, addedAt: new Date().toISOString(), docCount: index ? 0 : 2 }
  })
  fs.mkdirSync(path.join(profile, 'sidecar-data'), { recursive: true })
  fs.writeFileSync(path.join(profile, 'sidecar-data', 'projects.json'), JSON.stringify({ projects }))

  let modelCalls = 0
  let modelPrompt = ''
  let holdModel = false
  let releaseModel
  let abortedModelReplies = 0
  const mock = http.createServer(async (request, response) => {
    if (request.method === 'GET' && request.url === '/v1/models') {
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'fixture-model' }] }))
      return
    }
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404).end()
      return
    }
    const chunks = []
    for await (const part of request) chunks.push(part)
    modelCalls++
    modelPrompt = Buffer.concat(chunks).toString('utf8')
    if (holdModel) {
      holdModel = false
      await new Promise((resolve) => {
        releaseModel = resolve
        response.once('close', () => {
          if (!response.writableEnded) abortedModelReplies++
          resolve()
        })
      })
    }
    if (response.destroyed) return
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ choices: [{ message: { content: '工程中定义了历元处理 [1]。' } }] }))
  })

  const checks = []
  let win
  const evaluate = (code) => win.webContents.executeJavaScript(code, true)
  const wait = async (predicate, reason) => {
    const end = Date.now() + 25_000
    while (Date.now() < end) {
      if (await predicate()) return
      await new Promise((resolve) => setTimeout(resolve, 70))
    }
    throw new Error(reason)
  }
  const element = (selector) => `document.querySelector(${JSON.stringify(selector)})`
  const has = (selector) => evaluate(`!!${element(selector)}`)
  const click = (selector) => evaluate(`${element(selector)}.click()`)
  const fill = (selector, value) => evaluate(`(() => {
    const el = ${element(selector)}
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, ${JSON.stringify(value)})
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  const choose = (selector, value) => evaluate(`(() => {
    const el = ${element(selector)}
    el.value = ${JSON.stringify(value)}
    el.dispatchEvent(new Event('change', { bubbles: true }))
  })()`)
  const openView = async (view) => {
    await click('.tb-view-trigger')
    const surface = view === 'knowledge' ? 'architecture' : view
    const option = `.tb-view-menu [data-view="${surface}"]:not(:disabled)`
    await wait(() => has(option), 'Missing workspace ' + view)
    await click(option)
    if (view === 'knowledge') {
      const pane = '.architecture-sidebar:not([hidden]) [data-explore-pane="knowledge"]'
      await wait(() => has(pane), 'Knowledge pane missing in Explore')
      await click(pane)
      await wait(() => has('.kb:not([hidden])'), 'Cannot activate knowledge pane')
    }
  }
  const manage = async () => {
    await click('[aria-label="管理知识库"]')
    await wait(() => has('.kb-manager[open]'), 'Knowledge manager did not open')
  }
  const closeManager = () => click('[aria-label="关闭知识库管理"]')
  const search = async (query, ai = false) => {
    await fill('#kb-query', query)
    await click(ai ? '.kb-composer-send[type=submit]' : '.kb-composer-submit button:first-child')
    await wait(() => evaluate(`document.querySelector('.kb-result-title h2')?.textContent === ${JSON.stringify(query)}`), 'Expected search results for ' + query)
  }

  async function main() {
    mock.listen(0, '127.0.0.1')
    await once(mock, 'listening')
    await import(pathToFileURL(path.join(built, 'main/index.js')).href)
    await wait(() => { win = BrowserWindow.getAllWindows()[0]; return !!win }, 'No main window')
    await wait(() => has('.tb-view-trigger'), 'No production renderer')
    const baseUrl = `http://127.0.0.1:${mock.address().port}/v1`
    await evaluate(`localStorage.setItem('timber-settings', ${JSON.stringify(JSON.stringify({
      ai: { baseUrl, apiKey: 'fixture-key', model: 'fixture-model' }
    }))})`)
    const loaded = once(win.webContents, 'did-finish-load')
    win.webContents.reload()
    await loaded
    await wait(() => has('.tb-view-trigger'), 'Renderer did not reload')
    await openView('knowledge')
    await wait(() => has('.kb-new:not(:disabled)'), 'Knowledge list could not load')
    await click('.kb-new')
    await wait(() => has('.kb-manager[open] #kb-name'), 'New knowledge drawer is missing')
    await fill('#kb-name', '跨项目解算知识')
    for (const index of [1, 2]) await click(`.kb-project-choice:nth-of-type(${index}) input`)
    await click('.kb-create button[type=submit]')
    await wait(() => has('.kb-base-summary'), 'Multi-project build failed')
    assert.equal(await evaluate("document.querySelector('.kb-base-summary strong').textContent"), '跨项目解算知识')
    assert.equal(await evaluate("document.querySelectorAll('.kb-source-row').length"), 2)
    await closeManager()
    await choose('#kb-agent', 'api')
    assert.deepEqual(await evaluate("[...document.querySelector('#kb-writing-skill').options].map(option => option.value)"), ['', 'humanizer-zh', 'humanizer'])
    assert.equal(await evaluate("document.querySelector('#kb-writing-skill').value"), '')
    checks.push('multi-project knowledge base creation')

    await search('rtkepoch')
    assert.equal(modelCalls, 0)
    assert.equal(await evaluate("document.querySelectorAll('.kb-hit').length"), 2)
    assert.equal(await evaluate("!!document.querySelector('.kb-results').textContent.includes('uncommittedrtk')"), false)
    await click('.kb-hit button')
    await wait(() => has('.kb-source-dialog [data-cited]'), 'Pinned file view did not open')
    const citedCommit = await evaluate("document.querySelector('.kb-source-dialog header code').textContent")
    assert.ok(projects.some(({ sha }) => sha === citedCommit))
    await click('.kb-source-dialog header button')
    checks.push('offline cross-project search and exact-commit source lines')

    await choose('#kb-writing-skill', 'humanizer-zh')
    holdModel = true
    await search('rtkepoch', true)
    await wait(() => !!releaseModel, 'Mock provider did not start answering')
    await openView('resources')
    await wait(() => has('.kb[hidden]'), 'Knowledge workspace should stay mounted but hidden')
    assert.equal(await has('.kb[hidden] .kb-composer-send.stop'), true)
    await openView('knowledge')
    await wait(() => has('.kb:not([hidden]) .kb-composer-send.stop'), 'In-progress answer did not survive returning to knowledge')
    assert.equal(await evaluate("document.querySelector('#kb-query').value"), 'rtkepoch')
    assert.equal(await evaluate("document.querySelector('#kb-writing-skill').value"), 'humanizer-zh')
    await openView('resources')
    await wait(() => has('.kb[hidden]'), 'Knowledge workspace should be hidden again')
    releaseModel()
    await wait(() => has('.kb[hidden] .kb-answer button.kb-citation'), 'AI answer did not finish while knowledge was hidden')
    assert.equal(abortedModelReplies, 0)
    await openView('knowledge')
    await wait(() => has('.kb-answer button.kb-citation'), 'AI answer is missing a clickable citation')
    assert.equal(modelCalls, 1)
    assert.match(modelPrompt, /original-epoch/)
    assert.match(modelPrompt, /# Humanizer-zh/)
    assert.doesNotMatch(modelPrompt, /uncommittedrtk|fixture-key/)
    assert.match(await evaluate("document.querySelector('.kb-writing-skill-tag').textContent"), /Humanizer-ZH/)
    await click('.kb-answer button.kb-citation')
    await wait(() => has('.kb-source-dialog [data-cited]'), 'AI citation did not open original')
    await click('.kb-source-dialog header button')
    checks.push('AI answer finishes off-screen with the selected Chinese skill and exact citations')

    await choose('#kb-writing-skill', 'humanizer')
    await search('rtkepoch', true)
    await wait(() => has('.kb-answer .kb-writing-skill-tag'), 'English skill did not appear on the answer')
    assert.equal(modelCalls, 2)
    assert.match(modelPrompt, /# Humanizer: remove AI writing patterns/)
    assert.doesNotMatch(modelPrompt, /# Humanizer-zh/)
    assert.equal(await evaluate("localStorage.getItem('timber-knowledge-writing-skill-v1')"), 'humanizer')
    checks.push('the English skill is selectable and remembered separately from the provider')

    const repo = projects[0].path
    fs.writeFileSync(path.join(repo, '历元 & 时间.md'), '# 新阶段\n\nrtkepoch newrtkphase\n')
    fs.unlinkSync(path.join(repo, 'removed.md'))
    const next = commit(repo, 'updated source')
    await evaluate(`(() => {
      const original = window.fetch
      window.fetch = (input, init) => {
        if (String(input).includes('/knowledge/index')) {
          window.fetch = original
          return new Promise(resolve => { window.__resumeKnowledgeIndex = resolve })
            .then(() => original.call(window, input, init))
        }
        return original.call(window, input, init)
      }
    })()`)
    await manage()
    await click('.kb-manager .kb-actions button:first-child')
    await wait(() => evaluate("!!window.__resumeKnowledgeIndex"), 'Index request was not issued')
    await closeManager()
    await openView('resources')
    await wait(() => has('.kb[hidden] .kb-status button'), 'Indexing was lost after switching workspaces')
    await evaluate("window.__resumeKnowledgeIndex(); undefined")
    await wait(() => evaluate("document.querySelector('.kb[hidden] .kb-status')?.textContent.includes('已更新到新提交')"), 'Index update did not complete while hidden')
    await openView('knowledge')
    await manage()
    await wait(() => has(`.kb-source-row code[title="${next}"]`), 'New commit was not pinned')
    assert.match(await evaluate("document.querySelector('.kb-status').textContent"), /修改 1、移除 1/)
    await closeManager()
    await search('newrtkphase')
    assert.equal(await evaluate("document.querySelector('.kb-hit code')?.title"), next)
    await search('deprecatedrtkmarker')
    assert.equal(await has('.kb-no-results'), true)
    checks.push('incremental update completes in the background and replaces modified and deleted evidence')

    await fill('#kb-query', 'an unsent draft')
    await openView('resources')
    await openView('knowledge')
    await manage()
    await wait(() => has('.kb-base-summary'), 'Knowledge manifest did not persist')
    assert.equal(await has(`.kb-source-row code[title="${next}"]`), true)
    assert.equal(await evaluate("document.querySelector('#kb-query').value"), 'an unsent draft')
    assert.equal(await evaluate("document.querySelector('.kb-result-title h2')?.textContent"), 'deprecatedrtkmarker')
    await click('.kb-manager .kb-danger')
    await wait(() => has('.kb-delete-confirm .kb-danger'), 'Delete confirmation did not open')
    await click('.kb-delete-confirm .kb-danger')
    await wait(() => evaluate("document.querySelector('.kb-manager .kb-status')?.textContent.includes('已删除')"), 'Knowledge base deletion did not finish')
    await closeManager()
    await wait(() => has('.kb-new'), 'Base did not disappear after deletion')
    assert.ok(fs.existsSync(path.join(repo, '历元 & 时间.md')))
    checks.push('workspace re-entry preserves the draft and results; deletion preserves project files')
  }

  main().catch(async (error) => {
    process.exitCode = 1
    const details = win?.isDestroyed() === false ? await evaluate("document.querySelector('.kb')?.innerText").catch(() => '') : ''
    console.error(error.stack + '\n' + (details ?? '').slice(0, 2000))
    fs.writeFileSync(path.join(temp, 'result.json'), JSON.stringify({ passed: false, error: error.message, checks }))
  }).finally(() => {
    if (!process.exitCode) fs.writeFileSync(path.join(temp, 'result.json'), JSON.stringify({ passed: true, checks }))
    releaseModel?.()
    mock.close()
    app.quit()
  })
}
