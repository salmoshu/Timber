// Real store and dialog queue, isolated clocks, HTTP transport and per-window storage.
import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { buildSync } from 'esbuild'

const bundle = buildSync({
  stdin: {
    contents: `
      export * from './src/renderer/src/store'
      export * from './src/renderer/src/utils/dialogs'
      export * from './src/renderer/src/utils/markdownEditorRuntime'
      export * from './src/renderer/src/utils/resourceBottomStore'
    `, resolveDir: process.cwd()
  },
  bundle: true, write: false, format: 'cjs', platform: 'browser', define: { 'process.env.NODE_ENV': '"production"' }
}).outputFiles[0].text

function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

const projects = ['A', 'B', 'C'].map((id) => ({ id, name: id, path: '/' + id, addedAt: '', docCount: 3 }))
const sha1 = 'a'.repeat(40)
const sha2 = 'b'.repeat(40)
function fixture(saved = new Map()) {
  const window = Object.assign(new EventTarget(), {
    innerWidth: 1400, matchMedia: () => ({ matches: false, addEventListener() {} })
  })
  const document = Object.assign(new EventTarget(), {
    querySelector: () => null, documentElement: { dataset: {}, style: { setProperty() {} } }
  })
  const writes = []
  const storage = {
    get length() { return saved.size },
    key: (i) => [...saved.keys()][i],
    getItem: (key) => saved.get(key) ?? null,
    setItem: (key, value) => { writes.push(key); saved.set(key, value) },
    removeItem: (key) => { saved.delete(key) }
  }
  const timers = new Map()
  let seq = 0
  const requests = []
  const http = { respond: () => undefined }
  const fetch = async (url, init) => {
    const { pathname, searchParams } = new URL(url)
    const request = { method: init.method, project: pathname.split('/')[3], path: pathname, body: init.body && JSON.parse(init.body) }
    requests.push(request)
    const custom = await http.respond(request)
    if (custom) return custom
    const file = searchParams.get('path')
    const revision = searchParams.get('ref') ?? undefined
    if (pathname === '/api/projects') return Response.json({ projects })
    if (pathname.endsWith('/git/resolve')) return Response.json({ ok: true, sha: revision })
    if (init.method === 'GET' && file) return Response.json({
      path: file, content: 'original', hash: 'initial', ext: file.split('.').pop(), size: 8,
      revision, readOnly: !!revision
    })
    return Response.json({ ok: true, hash: 'saved-' + request.body?.content })
  }
  const env = {
    module: {}, window, document, localStorage: storage, fetch, indexedDB: undefined,
    setTimeout: (fn, ms) => { timers.set(++seq, { fn, ms }); return seq },
    clearTimeout: (id) => timers.delete(id), setInterval: () => 0
  }
  new Function(...Object.keys(env), bundle)(...Object.values(env))
  const api = env.module.exports
  const { getState: get, setState: set } = api.useStore
  set({ projects, localProjects: projects, settings: { ...get().settings, autoSaveDelayMs: 123 } })
  const tick = async (ms = 123) => {
    for (const [id, timer] of [...timers]) {
      if (timer.ms === ms && timers.delete(id)) timer.fn()
    }
    await setImmediate()
  }
  const open = async (file) => get().openTab(file, { pinned: true })
  const confirm = async (choice) => {
    await setImmediate()
    assert.ok(api.hasDialog(), 'expected a decision before discarding data')
    api.finishDialog(choice)
    await setImmediate()
  }
  const puts = () => requests.filter((r) => r.method === 'PUT')
  const close = () => {
    const event = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(event)
    return event.defaultPrevented
  }
  return { api, get, set, window, document, saved, storage, writes, http, requests, tick, open, confirm, puts, close }
}

test('removal can be cancelled for an inactive project with an unsaved tab', async () => {
  const f = fixture()
  await f.get().selectProject('A')
  await f.open('a.txt')
  f.get().setDraft('keep me')
  await f.get().selectProject('B')
  const removal = f.get().removeProject('A')
  await f.confirm(null)
  await removal
  assert.equal(f.requests.some((r) => r.method === 'DELETE'), false)
  await f.get().selectProject('A')
  assert.equal(f.get().draft, 'keep me')
  assert.equal(f.get().dirty, true)
})

test('save before removal handles every dirty tab and stops on conflict', async () => {
  const f = fixture()
  await f.get().selectProject('A')
  for (const file of ['a.txt', 'b.ts']) {
    await f.open(file)
    f.get().setDraft('updated ' + file)
  }
  await f.get().selectProject('B')
  f.http.respond = (r) => r.method === 'PUT' && r.body.path === 'b.ts' && Response.json({ error: 'conflict' }, { status: 409 })
  const remove = f.get().removeProject('A')
  await f.confirm(true)
  await remove
  assert.deepEqual(f.puts().map((r) => [r.project, r.body.path, r.body.baseHash]), [['A', 'a.txt', 'initial'], ['A', 'b.ts', 'initial']])
  assert.equal(f.requests.some((r) => r.method === 'DELETE'), false)
  await f.get().selectProject('A')
  assert.equal(f.get().draft, 'updated b.ts')
  assert.equal(f.get().dirty, true)
  f.http.respond = () => undefined
  const retry = f.get().removeProject('A')
  await f.confirm(true)
  await retry
  assert.equal(f.get().projects.some((p) => p.id === 'A'), false)
  assert.deepEqual(f.puts().map((r) => r.body.path), ['a.txt', 'b.ts', 'b.ts'])
})

test('explicit discard removes only the intended project without saving', async () => {
  const f = fixture()
  await f.get().selectProject('A')
  await f.open('a.txt')
  f.get().setDraft('discard')
  const remove = f.get().removeProject('A')
  await f.confirm('discard')
  await remove
  assert.equal(f.puts().length, 0)
  assert.equal(f.get().activeProjectId, 'B')
  assert.equal(f.get().dirty, false)
  assert.deepEqual(f.requests.filter((r) => r.method === 'DELETE').map((r) => r.project), ['A'])
})

test('a slow save does not prevent another tab from autosaving', async () => {
  const f = fixture()
  const gate = deferred()
  f.http.respond = (r) => r.method === 'PUT' && r.body.path === 'a.md' && gate.promise
  await f.get().selectProject('A')
  await f.open('a.md')
  f.get().setDraft('first')
  const saving = f.get().saveDoc()
  await f.open('b.md')
  f.get().setDraft('second')
  await f.tick()
  assert.deepEqual(f.puts().map((r) => r.body.content), ['first', 'second'])
  gate.resolve()
  await saving
  assert.equal(f.get().activeDoc.path, 'b.md')
  assert.equal(f.get().dirty, false)
})

test('selecting B then C while A is saving keeps the last selection', async () => {
  const f = fixture()
  const gate = deferred()
  f.http.respond = (r) => r.method === 'PUT' && gate.promise
  await f.get().selectProject('A')
  await f.open('a.md')
  f.get().setDraft('first')
  const earlier = f.get().selectProject('B')
  await f.get().selectProject('C')
  gate.resolve()
  await earlier
  await setImmediate()
  assert.equal(f.get().activeProjectId, 'C')
  await f.get().selectProject('A')
  assert.equal(f.get().dirty, false)
  assert.equal(f.get().draft, 'first')
})

test('an edit during a write uses its returned hash for the next autosave', async () => {
  const f = fixture()
  const gate = deferred()
  f.http.respond = (r) => r.method === 'PUT' && r.body.content === 'one' && gate.promise
  await f.get().selectProject('A')
  await f.open('a.md')
  f.get().setDraft('one')
  const save = f.get().saveDoc()
  await setImmediate()
  f.get().setDraft('two')
  await f.tick()
  assert.equal(f.puts().length, 1)
  gate.resolve()
  await save
  await f.tick()
  assert.deepEqual(f.puts().map((r) => r.body.baseHash), ['initial', 'saved-one'])
  assert.equal(f.get().dirty, false)
})

test('workspace move and delete preserve immutable historical tabs', async () => {
  const f = fixture()
  await f.get().selectProject('A')
  await f.open('a.md')
  await f.get().setWorkspaceRevision(sha1)
  await f.open('a.md')
  await f.get().setWorkspaceRevision('')
  await f.get().fsOp('move', { from: 'a.md', to: 'b.md' })
  assert.deepEqual(f.get().tabs.map((t) => t.path), ['b.md', 'a.md'])
  await f.get().fsOp('delete', { from: 'a.md' })
  assert.equal(f.get().tabs.length, 2)
  assert.equal(f.get().tabs[1].doc.path, 'a.md')
})

test('activating an earlier snapshot updates the workspace SHA and the document together', async () => {
  const f = fixture()
  await f.get().selectProject('A')
  for (const sha of [sha1, sha2]) {
    await f.get().setWorkspaceRevision(sha)
    await f.open('a.md')
  }
  await f.get().activateTab(f.get().tabs[0].id)
  assert.equal(f.get().activeDoc.revision, sha1)
  assert.equal(f.get().workspaceRevisions.A.sha, sha1)
})

test('closing flushes pending Markdown input and blocks on failed recovery storage', async () => {
  const f = fixture()
  await f.get().selectProject('A')
  await f.open('a.md')
  f.api.registerMarkdownEditor({ flush: () => f.get().setDraft('unflushed') })
  f.storage.setItem = () => { throw new Error('quota exceeded') }
  assert.equal(f.close(), true)
  assert.equal(f.get().draft, 'unflushed')
  assert.ok(f.get().toasts.some((t) => t.kind === 'err'))
})

for (const op of ['copy', 'create', 'mkdir']) {
  test(op + ' retries collisions only and never follows a project switch', async () => {
    const f = fixture()
    await f.get().selectProject('A')
    const gate = deferred()
    const calls = () => f.requests.filter((r) => r.path.endsWith('/fs'))
    const collision = () => Response.json({ code: 'target-exists', error: 'occupied' }, { status: 409 })
    f.http.respond = (r) => r.path.endsWith('/fs') && gate.promise
    const candidate = (i) => ({ from: 'a.md', to: 'copy-' + i })
    const options = { projectId: 'A', retry: { candidate, limit: 3 } }
    const run = () => f.get().fsOp(op, candidate(1), options)
    const first = run()
    await f.get().selectProject('B')
    gate.resolve(collision())
    assert.equal(await first, false)
    assert.deepEqual(calls().map((r) => r.project), ['A'])
    assert.equal(await run(), false)
    await f.get().selectProject('A')
    f.http.respond = (r) => r.body?.to === 'copy-1' && collision()
    assert.equal(await run(), true)
    assert.deepEqual(calls().map((r) => r.body.to), ['copy-1', 'copy-1', 'copy-2'])
    f.http.respond = () => Response.json({ error: 'permission denied' }, { status: 403 })
    assert.equal(await run(), false)
    assert.equal(calls().length, 4)
    assert.match(f.get().toasts.at(-1).text, /permission denied/)
  })
}

test('a late move updates the inactive workspace without touching its namesake in B', async () => {
  const f = fixture()
  const gate = deferred()
  await f.get().selectProject('A')
  await f.open('dir/a.md')
  f.http.respond = (r) => r.path.endsWith('/fs') && gate.promise
  const move = f.get().fsOp('move', { from: 'dir', to: 'new' })
  await f.get().selectProject('B')
  await f.open('dir/a.md')
  gate.resolve()
  await move
  assert.equal(f.get().activeDoc.path, 'dir/a.md')
  await f.get().selectProject('A')
  assert.equal(f.get().activeDoc.path, 'new/a.md')
})

test('legacy migration preserves original hash and refuses to autosave restored Markdown without a new edit', async () => {
  const key = 'timber-project-workspaces-v1'
  const saved = new Map([[key, JSON.stringify({
    A: { activeTabId: 't', tabs: [{ id: 't', path: 'a.md', draft: 'local recovery', dirty: true, baseHash: 'old' }] },
    B: { tabs: [{ id: 'u', path: 'other.txt', dirty: true, draft: 'B only', baseHash: 'old B' }] }
  })]])
  const f = fixture(saved)
  await f.get().init()
  assert.equal(f.get().draft, 'local recovery')
  assert.equal(f.get().dirty, true)
  assert.equal(saved.has(key), false)
  await f.tick()
  await f.get().selectProject('C')
  await f.get().selectProject('A')
  assert.equal(f.puts().length, 0)
  await f.tick(300)
  f.writes.length = 0
  f.get().setDraft('new edit')
  await f.tick(300)
  assert.equal(f.writes.filter((key) => key.startsWith('timber-workspace-backup')).length, 1)
  assert.equal([...saved.values()].some((v) => v.includes('B only') && v.includes('new edit')), false)
  const restarted = fixture(saved)
  await restarted.get().init()
  assert.equal(restarted.get().draft, 'new edit')
  await restarted.get().saveDoc()
  assert.equal(restarted.puts()[0].body.baseHash, 'old')
  await restarted.get().selectProject('B')
  assert.equal(restarted.get().draft, 'B only')
})

test('a switch and immediate restart retain the last reading position of each tab without scroll events', async () => {
  const f = fixture()
  await f.get().selectProject('A')
  await f.open('first.md')
  const first = f.get().activeTabId
  await f.open('second.md')
  const body = { scrollTop: 9320 }
  f.document.querySelector = (selector) => selector === '.reader-body' ? body : null
  await f.get().activateTab(first)
  body.scrollTop = 2640
  assert.equal(f.close(), false)
  const restarted = fixture(f.saved)
  await restarted.get().init()
  assert.equal(restarted.get().activeTabId, first)
  const positions = Object.fromEntries(restarted.get().tabs.map((tab) => [tab.path, tab.scrollTop]))
  assert.deepEqual(positions, { 'first.md': 2640, 'second.md': 9320 })
})

test('the last Markdown keystroke survives an immediate exit and restart', async () => {
  const f = fixture()
  await f.get().selectProject('A')
  await f.open('a.md')
  f.api.registerMarkdownEditor({ flush: () => f.get().setDraft('final input') })
  assert.equal(f.close(), false)
  const restarted = fixture(f.saved)
  await restarted.get().init()
  assert.equal(restarted.get().draft, 'final input')
  assert.equal(restarted.get().dirty, true)
  assert.equal(restarted.get().tabs[0].recovered, true)
})

test('disconnect keeps unsaved drafts while removing a remote requires an explicit decision', async () => {
  const f = fixture()
  const remote = { id: 'rm-one', name: 'Remote', connected: true, host: 'localhost', port: 1,
    projects: [{ id: 'x', name: 'X', path: '/x' }] }
  const id = 'rm-one:x'
  f.set({ projects: [...projects, { id, remoteId: 'rm-one', name: 'X' }], remotes: [remote] })
  await f.get().selectProject(id)
  await f.open('note.txt')
  f.get().setDraft('offline edit')
  f.get().disconnectRemote('rm-one')
  assert.equal(f.get().activeProjectId, null)
  const removal = f.get().removeRemote('rm-one')
  await f.confirm(true)
  await removal
  assert.equal(f.get().remotes.length, 1)
  assert.equal(f.puts().length, 0)
  assert.equal(f.close(), false)
  assert.ok([...f.saved.values()].some((v) => v.includes('offline edit')))
  const discard = f.get().removeRemote('rm-one')
  await f.confirm('discard')
  await discard
  assert.equal(f.get().remotes.length, 0)
  assert.equal(f.close(), false)
  assert.ok([...f.saved.values()].every((v) => !v.includes('offline edit')))
})

test('removing an inactive project closes only its own terminal group', async () => {
  const f = fixture()
  const closed = []
  await f.get().selectProject('B')
  f.window.timber = { terminalCloseProject: async (id) => closed.push(id) }
  for (const id of ['A', 'B']) {
    f.api.updateBottom(id, { tabs: [{ id, sessionId: id + '-shell', status: 'ready' }] })
  }
  const removal = f.get().removeProject('A')
  await f.confirm(true)
  await removal
  assert.deepEqual(closed, ['A'])
  assert.equal(f.api.bottomState('A').tabs.length, 0)
  assert.equal(f.api.bottomState('B').tabs.length, 1)
})

test('autosave takes the latest editor input and never flushes another tab', async () => {
  const f = fixture()
  await f.get().selectProject('A')
  await f.open('a.md')
  f.get().setDraft('intermediate')
  f.api.registerMarkdownEditor({ flush: () => f.get().setDraft('final live value') })
  await f.tick()
  assert.deepEqual(f.puts().map((r) => r.body.content), ['final live value'])
  assert.equal(f.get().dirty, false)
})

for (const action of ['closeTab', 'closeAllTabs', 'refreshActiveDoc']) {
  test(action + ' suspends autosave while discarding, and resumes it on cancel', async () => {
    const f = fixture()
    await f.get().selectProject('A')
    await f.open('a.md')
    f.get().setDraft('still mine')
    const cancel = f.get()[action](f.get().activeTabId)
    await f.tick()
    assert.equal(f.puts().length, 0)
    await f.confirm(null)
    await cancel
    await f.tick()
    assert.equal(f.puts().length, 1)
    f.get().setDraft('discard this')
    const discard = f.get()[action](f.get().activeTabId)
    await f.tick()
    await f.confirm(true)
    await discard
    await f.tick()
    assert.equal(f.puts().length, 1)
    assert.equal(f.get().dirty, false)
  })
}

test('tab groups close without overwriting drafts in the discarded tabs', async () => {
  const f = fixture()
  await f.get().selectProject('A')
  for (const file of ['one.txt', 'two.txt', 'three.md']) await f.open(file)
  f.get().setDraft('three')
  const right = f.get().closeTabsToRight(f.get().tabs[1].id)
  await f.tick()
  await f.confirm(true)
  await right
  assert.equal(f.get().activeDoc.path, 'two.txt')
  f.get().setDraft('two')
  const others = f.get().closeOtherTabs(f.get().tabs[0].id)
  await f.confirm(true)
  await others
  assert.equal(f.get().activeDoc.path, 'one.txt')
  assert.equal(f.get().tabs.length, 1)
  assert.equal(f.puts().length, 0)
})

test('moving a dirty directory pauses its writers and re-arms them on the new path', async () => {
  const f = fixture()
  const gate = deferred()
  await f.get().selectProject('A')
  await f.open('from/note.md')
  f.get().setDraft('keep my edit')
  f.http.respond = (r) => r.path.endsWith('/fs') && gate.promise
  const move = f.get().fsOp('move', { from: 'from', to: 'to' })
  await f.tick()
  await f.get().selectProject('B')
  assert.equal(f.puts().length, 0)
  gate.resolve()
  await move
  await f.tick()
  assert.deepEqual(f.puts().map((r) => [r.project, r.body.path]), [['A', 'to/note.md']])
})

test('cannot move or delete files during a pending write', async () => {
  const f = fixture()
  const gate = deferred()
  await f.get().selectProject('A')
  await f.open('a.md')
  f.get().setDraft('pending edit')
  f.http.respond = (r) => r.method === 'PUT' && gate.promise
  const save = f.get().saveDoc()
  assert.equal(await f.get().fsOp('move', { from: 'a.md', to: 'b.md' }), false)
  assert.equal(await f.get().fsOp('delete', { from: 'a.md' }), false)
  assert.equal(f.requests.some((req) => req.path.endsWith('/fs')), false)
  gate.resolve()
  await save
  assert.equal(await f.get().fsOp('move', { from: 'a.md', to: 'b.md' }), true)
})

test('a late remote handshake cannot reinstate a disconnected project or route its requests locally', async () => {
  const f = fixture()
  const remote = { id: 'rm-one', name: 'Remote', connected: false, host: 'localhost', port: 1, token: 'test' }
  const gate = deferred()
  f.set({ remotes: [remote] })
  f.http.respond = (r) => r.path === '/api/projects' && gate.promise
  const reconnect = f.get().reconnectRemote(remote.id)
  await setImmediate()
  f.get().disconnectRemote(remote.id)
  gate.resolve(Response.json({ projects }))
  assert.equal(await reconnect, false)
  assert.equal(f.get().remotes[0].connected, false)
  assert.deepEqual(f.get().projects, projects)
  const count = f.requests.length
  await assert.rejects(f.api.apiFor('rm-one:A')('PUT', '/api/projects/rm-one:A/doc'), /断开/)
  await assert.rejects(f.api.rawBaseFor('rm-missing:A'), /断开/)
  assert.equal(f.requests.length, count)
})

test('a failed remote reconnect releases terminals and keeps the last edit available offline', async () => {
  const f = fixture()
  const id = 'rm-one:x'
  const remote = { id: 'rm-one', name: 'Remote', connected: true, host: 'localhost', port: 1, token: 'test' }
  const closed = []
  f.window.timber = { terminalCloseProject: async (id) => closed.push(id) }
  f.set({ projects: [...projects, { id, remoteId: 'rm-one', name: 'X' }], remotes: [remote] })
  await f.get().selectProject(id)
  await f.open('note.txt')
  f.get().setDraft('remotely written')
  f.api.updateBottom(id, { tabs: [{ id, status: 'ready' }] })
  f.http.respond = () => Response.json({ error: 'gone' }, { status: 503 })
  assert.equal(await f.get().reconnectRemote(remote.id), false)
  assert.equal(f.get().activeProjectId, null)
  assert.deepEqual(closed, [id])
  assert.equal(f.close(), false)
  assert.ok([...f.saved.values()].some((v) => v.includes('remotely written')))
})

test('reconnecting a project does not override a newer local selection', async () => {
  const f = fixture()
  const remote = { id: 'rm-one', name: 'Remote', connected: false, host: 'localhost', port: 1, token: 'test' }
  f.set({ remotes: [remote] })
  const gate = deferred()
  f.http.respond = (r) => r.path === '/api/projects' && gate.promise
  const reconnect = f.get().openRemoteProject(remote.id, 'A')
  await setImmediate()
  await f.get().selectProject('B')
  gate.resolve(Response.json({ projects }))
  await reconnect
  assert.equal(f.get().activeProjectId, 'B')
  assert.ok(f.get().projects.some((p) => p.id === 'rm-one:A'))
})

test('overlapping remote selections share a handshake, reveal both and focus the last', async () => {
  const f = fixture()
  const remote = { id: 'rm-one', name: 'Remote', connected: false, host: 'localhost', port: 1, token: 'test' }
  f.set({ remotes: [remote] })
  const gate = deferred()
  f.http.respond = (r) => r.path === '/api/projects' && gate.promise
  const first = f.get().openRemoteProject(remote.id, 'A')
  const second = f.get().openRemoteProject(remote.id, 'B')
  gate.resolve(Response.json({ projects }))
  await Promise.all([first, second])
  assert.equal(f.requests.filter((r) => r.path === '/api/projects').length, 1)
  assert.equal(f.get().activeProjectId, 'rm-one:B')
  assert.deepEqual(f.get().projects.filter((p) => p.remoteId).map((p) => p.id), ['rm-one:A', 'rm-one:B'])
})

for (const action of ['importProject', 'createBlankProject', 'openFiles', 'importRemoteProject']) {
  test(action + ' registers a slow response without overriding the latest user selection', async () => {
    const f = fixture()
    const remote = { id: 'rm-one', name: 'Remote', connected: true, host: 'localhost', port: 1, token: 'test' }
    f.set({ remotes: [remote] })
    const gate = deferred()
    f.http.respond = (r) => r.path === '/api/projects' && gate.promise
    const args = { importProject: ['/X'], createBlankProject: ['/', 'X'], openFiles: [['/X']], importRemoteProject: [remote.id, '/X'] }
    const pending = f.get()[action](...args[action])
    await setImmediate()
    await f.get().selectProject('B')
    gate.resolve(Response.json({ id: 'X', name: 'X', path: '/X', docCount: 0 }))
    await pending
    assert.ok(f.get().projects.some((p) => p.path === '/X'))
    assert.equal(f.get().activeProjectId, 'B')
  })
}

test('a sidecar that ignores the requested commit cannot substitute worktree text for a snapshot', async () => {
  const f = fixture()
  await f.get().selectProject('A')
  await f.get().setWorkspaceRevision(sha1)
  f.http.respond = (r) => r.path.endsWith('/doc') && Response.json({ path: 'a.md', ext: 'md', content: 'current' })
  await f.open('a.md')
  assert.equal(f.get().activeDoc, null)
  assert.match(f.get().docError, /历史版本/)
  assert.equal(f.get().docLoading, false)
})
