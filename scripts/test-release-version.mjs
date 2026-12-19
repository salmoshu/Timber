import assert from 'node:assert/strict'
import test from 'node:test'
import { checkReleaseVersion } from './check-release-version.mjs'

test('only matching package, sidecar, release notes and optional tag are accepted', () => {
  const go = 'package main\nconst version = "1.2.3"\n'
  const notes = '## v1.2.3\r\n\r\n- 此次修复\r\n'
  assert.equal(checkReleaseVersion('1.2.3', go, notes, 'v1.2.3'), 'v1.2.3')
  assert.equal(checkReleaseVersion('1.2.3', go, notes), 'v1.2.3')
  assert.throws(() => checkReleaseVersion('1.2.3', go, notes, 'v1.2.2'), /标签/)
  assert.throws(() => checkReleaseVersion('1.2.3', go.replace('1.2.3', '1.2.1'), notes), /sidecar/)
  for (const bad of ['', '## v1.2.3', notes + '## v1.2.1\n', notes.replace('1.2.3', '1.2.2')]) {
    assert.throws(() => checkReleaseVersion('1.2.3', go, bad), /release-notes/)
  }
})
