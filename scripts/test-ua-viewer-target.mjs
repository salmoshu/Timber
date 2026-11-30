import assert from 'node:assert/strict'
import test from 'node:test'
import { uaViewerTarget } from '../src/main/ua-viewer-target.ts'

test('UA pins URLs and credentials to the selected local or remote project sidecar', () => {
  const local = { base: 'http://127.0.0.1:9211', token: 'local-fixture' }
  const remote = { id: 'rm-fixture', base: 'http://[::1]:9212/', token: 'remote-fixture' }
  const info = { base: 'http://[::1]:9212', token: 'remote-fixture' }
  assert.deepEqual(uaViewerTarget(local, 'same-project', remote), { projectId: 'same-project', info: local })
  assert.deepEqual(uaViewerTarget(local, 'rm-fixture:same-project', remote), { projectId: 'same-project', info, remoteInfo: info })
  assert.throws(() => uaViewerTarget(local, 'rm-other:same-project', remote), /先连接/)
  assert.throws(() => uaViewerTarget(null, 'same-project'), /尚未就绪/)
  assert.throws(() => uaViewerTarget(local, 'rm-fixture:../same-project', remote), /无效/)
  for (const base of ['file:///tmp', 'http://user@host', 'http://host/project', 'http://host/?secret=foo', 'https://host/#other']) {
    assert.throws(() => uaViewerTarget(local, 'rm-fixture:same-project', { ...remote, base }), /地址无效/)
  }
})
