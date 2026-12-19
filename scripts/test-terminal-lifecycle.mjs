import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import { buildSync } from 'esbuild'

const bundle = buildSync({
  entryPoints: ['src/main/terminal.ts'], external: ['electron'],
  bundle: true, write: false, format: 'cjs', platform: 'node'
}).outputFiles[0].text
const require = createRequire(import.meta.url)

function fixture(fetch, clock = globalThis) {
  const handles = []
  const spawn = () => {
    const pty = {
      onData(fn) { this.output = fn },
      onExit(fn) { this.exit = fn },
      kill() { this.killed = true }
    }
    handles.push(pty)
    return pty
  }
  const module = {}
  const load = (name) => {
    if (name === 'electron') return { app: { getAppPath: () => process.cwd() } }
    if (name === 'node:module') return { createRequire: () => Object.assign(() => ({ spawn }), { resolve: require.resolve }) }
    return require(name)
  }
  new Function('module', 'require', 'fetch', 'setTimeout', 'clearTimeout', bundle)(module, load, fetch, clock.setTimeout, clock.clearTimeout)
  const service = new module.exports.TimberTerminalService(() => {})
  const create = (workspaceId) => service.create({ workspaceId, cols: 80, rows: 24, kind: 'local', cwd: process.cwd(), localShell: 'cmd' })
  return { service, create, handles }
}

test('exited terminals release their slots, and only a bounded transcript remains', async () => {
  const { create, service, handles } = fixture()
  const ids = []
  for (let i = 0; i < 48; i++) {
    const tab = await create('A')
    handles[i].output('x'.repeat(70_000))
    handles[i].exit({ exitCode: i % 2 })
    ids.push(tab.id)
  }
  assert.equal(service.attach(ids[0]), undefined)
  assert.equal(service.attach(ids.at(-1)).status, 'error')
  assert.ok(service.attach(ids.at(-1)).scrollback.length <= 65_536)
  service.closeProject('A')
  assert.equal(service.attach(ids.at(-1)), undefined)
})

test('project disposal isolates remote namespaces and frees all 32 live slots', async () => {
  const { create, service, handles } = fixture()
  const retained = await create('rm-left:same')
  for (let i = 1; i < 32; i++) await create('rm-right:same')
  await assert.rejects(create('unrelated'), /会话过多/)
  service.closeProject('rm-right:same')
  assert.equal(service.attach(retained.id).status, 'ready')
  assert.doesNotThrow(() => service.write('already-closed', '\x1b[1;2R'))
  assert.ok(handles.slice(1).every((p) => p.killed))
  for (let i = 0; i < 80; i++) {
    await create('project-' + i)
    service.closeProject('project-' + i)
  }
  service.closeAll()
  assert.ok(handles.every((p) => p.killed))
})

test('closing a remote project cancels a terminal even while the handshake is pending', async () => {
  let signal
  const { service } = fixture((_url, options) => {
    signal = options.signal
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled'))))
  })
  const pending = service.create({
    workspaceId: 'rm-test:one', kind: 'remote', projectId: 'one', cols: 80, rows: 24,
    remote: { base: 'http://127.0.0.1:12345', token: 'fixture' }
  })
  service.closeProject('rm-test:one')
  assert.ok(signal.aborted)
  assert.equal(service.pendingClose(), undefined)
  await assert.rejects(pending, /连接失败/)
})

test('shutdown waits for detached local shells and late exits cannot revive their tabs', async () => {
  const { service, create, handles } = fixture()
  assert.equal(service.pendingClose(), undefined)
  const first = await create('A')
  const second = await create('B')
  service.closeProject('A')
  service.closeAll()
  const closed = service.pendingClose()
  assert.ok(closed)
  let complete = false
  void closed.then(() => { complete = true })
  handles[1].exit({ exitCode: 1 })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(complete, false)
  assert.equal(service.attach(second.id), undefined)
  handles[0].exit({ exitCode: 0 })
  await closed
  assert.equal(complete, true)
  assert.equal(service.pendingClose(), undefined)
  assert.equal(service.attach(first.id), undefined)
})

test('already exited sessions and failed kills never delay shutdown', async () => {
  const { service, create, handles } = fixture()
  const local = await create('A')
  handles[0].exit({ exitCode: 0 })
  assert.equal(service.attach(local.id).status, 'closed')
  await create('B')
  handles[1].kill = () => { throw new Error('already exited') }
  service.closeAll()
  assert.equal(service.pendingClose(), undefined)
})

test('a missing PTY exit callback cannot hold the application open indefinitely', async () => {
  let expire
  const clock = {
    setTimeout(fn, delay) {
      assert.equal(delay, 4000)
      expire = fn
      return { unref() {} }
    },
    clearTimeout() {}
  }
  const { service, create, handles } = fixture(undefined, clock)
  const term = await create('A')
  service.closeAll()
  const pending = service.pendingClose()
  assert.ok(pending)
  expire()
  await pending
  assert.equal(service.pendingClose(), undefined)
  handles[0].exit({ exitCode: 1 })
  assert.equal(service.attach(term.id), undefined)
})
