import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { build } from 'esbuild'

const result = await build({
  entryPoints: [resolve(import.meta.dirname, '../src/main/local-code-index.ts')],
  bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent'
})
const { LocalCodeIndex } = await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64'))

test('offline navigation, references and completion include unsaved source across language families', async () => {
  const rootPath = await mkdtemp(join(tmpdir(), 'timber-symbols-'))
  const index = new LocalCodeIndex()
  try {
    const cases = [
      ['go', 'src/use.go', 'src/defs.go', 'func DecodePacket() {}', 'DecodePacket'],
      ['rust', 'src/use.rs', 'src/defs.rs', 'pub(crate) async fn collect_error() {}', 'collect_error'],
      ['python', 'tools/use.py', 'tools/defs.py', 'async def read_packet():\n    pass', 'read_packet'],
      ['vue', 'app/View.vue', 'app/Parts.vue', '<script setup>\nfunction renderPanel() {}\n</script>', 'renderPanel'],
      ['cpp', 'cpp/client.cpp', 'cpp/part.hpp', 'int run_pipeline(int mode) { return mode; }', 'run_pipeline'],
      ['java', 'java/Use.java', 'java/Definitions.java', 'public String getQuoted() { return ""; }', 'getQuoted'],
    ]
    for (const [, , definition, contents] of cases) {
      const file = join(rootPath, definition)
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, contents)
    }
    await mkdir(join(rootPath, 'node_modules'))
    await writeFile(join(rootPath, 'node_modules/fixture.go'), 'func DecodeHidden() {}')
    for (const [languageId, path, definition, , name] of cases) {
      const contents = `${name}()\n${name.slice(0, 4)}`
      const input = { rootPath, path, languageId, content: contents }
      index.sync(input)
      assert.deepEqual((await index.definitions(input, { line: 0, character: 3 })).map(item => item.path), [definition])
      assert.ok((await index.references(input, { line: 0, character: 2 })).some(item => item.path === path))
      assert.ok((await index.complete(input, { line: 1, character: 4 })).some(item => item.label === name))
    }
    assert.equal((await index.search(rootPath, 'DecodeHidden')).length, 0)
  } finally {
    await rm(rootPath, { recursive: true, force: true })
  }
})
