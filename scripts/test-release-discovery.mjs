import assert from 'node:assert/strict'
import test from 'node:test'
import { newerMacInstaller } from '../src/main/latest-release.ts'

test('macOS startup selects a newer published DMG matching its architecture', () => {
  const release = {
    tag_name: 'v0.10.1', body: 'Current notes', assets: [
      { name: 'Timber-0.10.1-x64.dmg', state: 'uploaded' },
      { name: 'Timber-0.10.1-arm64.dmg', state: 'uploaded', browser_download_url: 'https://not-a-release.example/' },
    ],
  }
  assert.deepEqual(newerMacInstaller(release, '0.9.10', 'arm64'), {
    version: '0.10.1', releaseNotes: 'Current notes', downloadUrl: 'https://github.com/salmoshu/Timber/releases/download/v0.10.1/Timber-0.10.1-arm64.dmg',
  })
  assert.match(newerMacInstaller(release, '0.9.10', 'x64').downloadUrl, /-x64\.dmg$/)
  for (const [item, previous, arch] of [
    [release, '0.10.1', 'arm64'], [release, '0.11.0', 'arm64'], [release, '0.10.2', 'arm64'],
    [release, '0.9.1', 'ia32'], [{ ...release, prerelease: true }, '0.9.1', 'arm64'],
    [{ ...release, draft: true }, '0.9.1', 'arm64'], [{ ...release, assets: [release.assets[0]] }, '0.9.1', 'arm64'],
    [{ ...release, assets: [{ name: 'Timber-0.10.1-arm64.dmg', state: 'new' }] }, '0.9.1', 'arm64'],
  ]) assert.equal(newerMacInstaller(item, previous, arch), null)
})
