import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export function checkReleaseVersion(version, sidecar, notes, tag) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('package.json 中的版本号应为 X.Y.Z')
  const expected = 'v' + version
  const goVersion = sidecar.match(/^const\s+version\s*=\s*"([^"]+)"/m)?.[1]
  if (goVersion !== version) throw new Error(`sidecar/main.go 版本 ${goVersion} 与 package.json ${version} 不一致`)
  const title = '## ' + expected
  const headings = notes.match(/^#{1,6}\s+v\d[^\r\n]*/gm) ?? []
  if (headings.length !== 1 || headings[0] !== title || notes.trimStart().split(/\r?\n/)[0] !== title || !notes.trim().slice(title.length).trim()) {
    throw new Error(`release-notes.md 必须只含当前版本的更新，并以「${title}」开头`)
  }
  if (tag !== undefined && tag !== expected) throw new Error(`标签 ${tag} 与当前版本 ${expected} 不一致`)
  return expected
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const read = (file) => readFileSync(new URL('../' + file, import.meta.url), 'utf8')
  const tag = process.argv[2] ?? (process.env.GITHUB_REF_TYPE === 'tag' ? process.env.GITHUB_REF_NAME : undefined)
  const version = checkReleaseVersion(JSON.parse(read('package.json')).version, read('sidecar/main.go'), read('release-notes.md'), tag)
  console.log(`Timber ${version} 版本校验通过`)
}
