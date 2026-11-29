import { lstat, opendir, readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { codeLanguageForPath, languageServiceFor, type CodeCompletion, type CodeDocumentInput, type CodeDocumentRef,
  type CodeLanguageId, type CodeLocation, type CodePosition, type CodeSymbol } from '../shared/code'

// Lightweight offline fallback, not a type checker. Symbol matches are scoped
// to project files and explicitly labelled as approximate in the editor.
const excluded = new Set(['.git', '.timber', '.ua', '.understand-anything', '.entire', 'node_modules', 'vendor',
  'dist', 'build', 'target', 'coverage', '__pycache__', '.venv', '.next', '.nuxt', '.svelte-kit', 'bin', 'obj'])
const maxFile = 192 * 1024
const budget = 18 * 1024 * 1024
const id = /[\p{L}\p{N}_$-]/u
const keywords: Partial<Record<CodeLanguageId, string>> = {
  go: 'package import func type struct interface map chan select defer go range switch case return const var if else for',
  rust: 'fn let mut pub use mod impl struct enum trait match return async await move crate super Self Option Result where',
  python: 'def async await class import from return yield lambda if elif else for while with as try except finally raise',
  java: 'package import public private protected class interface enum static final void return new extends implements',
  kotlin: 'package import fun val var data sealed class object interface suspend override when is as',
  csharp: 'using namespace public private record class struct interface async await return var new',
  vue: 'defineProps defineEmits defineModel defineExpose ref reactive computed onMounted watch',
  svelte: '$state $derived $effect $props $bindable onMount onDestroy tick',
}

type Rule = readonly [number, RegExp]
const common: Rule[] = [
  [12, /^\s*(?:(?:export|default|declare|async|public|private|protected|protected|override|static|final|open)\s+)*(?:function|fun|fn|def)\s+([\p{L}_$][\p{L}\p{N}_$]*)/u],
  [5, /^\s*(?:(?:export|default|public|private|abstract|sealed|data|partial|final|open)\s+)*(?:class|record)\s+(\w+)/],
  [8, /^\s*(?:(?:export|pub|private|public|static|let|mut)\s+)*(?:const|var|val|let|type|interface|enum|struct|module|namespace|trait|mod)\s+([\w$]+)/],
  [12, /^\s*(?:(?:public|private|protected|internal|static|async|const|virtual|override|inline|final|export|extern)\s+)*(?:[\w:<>,.?*&\[\]]+\s+)+([A-Za-z_$][\w$]*)\s*\([^;]*\)\s*(?:\{|\s*$)/],
]
const language: Partial<Record<CodeLanguageId, Rule[]>> = {
  go: [[12, /^\s*func\s+(?:\([^)]*\)\s+)?(\w+)\s*\(/]],
  rust: [[12, /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:(?:async|unsafe|const)\s+)*fn\s+(\w+)/],
    [8, /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:type|struct|enum|trait|mod|static|const)\s+(\w+)/]],
  python: [[13, /^([A-Za-z_]\w*)\s*(?::[^=]+)?=(?!=)/]],
  sql: [[12, /^\s*create\s+(?:or\s+replace\s+)?(?:table|view|function|procedure|trigger)\s+(?:if\s+not\s+exists\s+)?([\w.]+)/i]],
  shell: [[12, /^\s*(?:function\s+)?([\w-]+)\s*\(\s*\)\s*\{/]],
  css: [[8, /^\s*([.#][\w-]+)\s*[^;{]*\{/], [8, /^\s*(--[\w-]+)\s*:/]],
  json: [[20, /^\s*"([^"\\]{1,96})"\s*:/]],
  yaml: [[20, /^\s*([\w.-]+)\s*:/]],
  toml: [[20, /^\s*([\w.-]+)\s*=/]],
  html: [[8, /\bid\s*=\s*["']([\w-]+)["']/]],
}

function rules(id: CodeLanguageId): Rule[] {
  if (id === 'css' || id === 'scss' || id === 'less') return language.css ?? []
  const extra = id === 'vue' || id === 'svelte' || id === 'astro' ? language.html : language[id]
  return [...(extra ?? []), ...common]
}

export function collectCodeSymbols(path: string, id: CodeLanguageId, content: string): CodeSymbol[] {
  const out: CodeSymbol[] = []
  const patterns = rules(id).map(([kind, rule]) => [kind, new RegExp(rule.source, `${rule.flags}d`)] as const)
  const lines = content.split(/\r?\n/)
  for (let line = 0; line < lines.length && out.length < 450; line++) {
    const text = lines[line]
    if (text.length > 1500) continue
    for (const [kind, pattern] of patterns) {
      const match = pattern.exec(text)
      if (!match || /^(?:if|else|for|while|switch|catch|return|assert|new)$/.test(match[1])) continue
      const character = match.indices![1][0]
      const range = { start: { line, character }, end: { line, character: character + match[1].length } }
      out.push({ name: match[1], kind, path, detail: text.trim(), range, selectionRange: range })
      break
    }
  }
  return out
}

interface IndexedFile { path: string; languageId: CodeLanguageId; content: string; symbols: CodeSymbol[] }
interface Snapshot { until: number; files: Promise<IndexedFile[]> }

function family(id: CodeLanguageId): string {
  const service = languageServiceFor(id)
  if (service !== 'local') return service
  if (['html', 'vue', 'svelte', 'astro', 'css', 'scss', 'less'].includes(id)) return 'web'
  return id
}

function index(path: string, languageId: CodeLanguageId, content: string): IndexedFile {
  return { path, languageId, content, symbols: collectCodeSymbols(path, languageId, content) }
}

async function scan(root: string): Promise<IndexedFile[]> {
  const queue = ['', 'src', 'app', 'lib']
  const seen = new Set<string>()
  const results: IndexedFile[] = []
  const end = Date.now() + 2100
  let bytes = 0, visited = 0
  const available = () => bytes < budget && visited < 24_000 && results.length < 2600 && Date.now() < end
  for (let i = 0; i < queue.length && available(); i++) {
    const rel = queue[i]
    if (seen.has(rel)) continue
    seen.add(rel)
    try {
      if (rel && !(await lstat(join(root, rel))).isDirectory()) continue
      const dir = await opendir(join(root, rel))
      for await (const entry of dir) {
        if (!available()) break
        visited++
        if (entry.isSymbolicLink() || entry.name.startsWith('.')) continue
        const path = rel ? `${rel}/${entry.name}` : entry.name
        if (entry.isDirectory()) {
          if (!excluded.has(entry.name.toLowerCase())) queue.push(path)
          continue
        }
        const languageId = entry.isFile() ? codeLanguageForPath(path) : null
        if (!languageId) continue
        try {
          const absolute = join(root, path)
          const info = await lstat(absolute)
          if (!info.isFile() || info.size > maxFile || bytes + info.size > budget) continue
          const content = await readFile(absolute, 'utf8')
          if (content.includes('\0') || content.length > maxFile) continue
          bytes += info.size
          results.push(index(path, languageId, content))
        } catch { /* A file can be removed while scanning. */ }
      }
    } catch { /* Permission or directory changed. */ }
  }
  return results
}

function wordAt(text: string, character: number, prefixOnly = false): string {
  let start = Math.max(0, Math.min(character, text.length))
  let end = start
  while (start > 0 && id.test(text[start - 1])) start--
  if (!prefixOnly) while (end < text.length && id.test(text[end])) end++
  return text.slice(start, end)
}

export class LocalCodeIndex {
  private readonly snapshots = new Map<string, Snapshot>()
  private readonly buffers = new Map<string, IndexedFile>()

  sync(input: CodeDocumentInput): void {
    const key = this.key(input)
    if (this.buffers.get(key)?.content === input.content) return
    this.buffers.delete(key)
    this.buffers.set(key, index(input.path, input.languageId, input.content.slice(0, maxFile)))
    while (this.buffers.size > 36) this.buffers.delete(this.buffers.keys().next().value!)
  }

  private key(input: CodeDocumentRef): string { return `${resolve(input.rootPath)}\0${input.path}` }

  private async files(rootPath: string): Promise<IndexedFile[]> {
    const root = resolve(rootPath)
    let saved = this.snapshots.get(root)
    if (!saved || saved.until < Date.now()) {
      saved = { until: Date.now() + 7000, files: scan(root) }
      this.snapshots.delete(root)
      this.snapshots.set(root, saved)
      while (this.snapshots.size > 2) this.snapshots.delete(this.snapshots.keys().next().value!)
    }
    const files = new Map((await saved.files).map((file) => [file.path, file]))
    for (const [key, file] of this.buffers) if (key.startsWith(`${root}\0`)) files.set(file.path, file)
    return Array.from(files.values())
  }

  private async document(input: CodeDocumentRef): Promise<IndexedFile | undefined> {
    return this.buffers.get(this.key(input)) ?? (await this.files(input.rootPath)).find((file) => file.path === input.path)
  }

  async symbols(input: CodeDocumentRef): Promise<CodeSymbol[]> { return (await this.document(input))?.symbols ?? [] }

  async search(root: string, query: string, languageId?: CodeLanguageId): Promise<CodeSymbol[]> {
    const term = query.trim().toLowerCase()
    if (!term) return []
    const symbols = (await this.files(root)).filter(file => !languageId || family(file.languageId) === family(languageId))
      .flatMap(file => file.symbols.filter(symbol => symbol.name.toLowerCase().includes(term)))
    return symbols.sort((a, b) => Number(b.name.toLowerCase().startsWith(term)) - Number(a.name.toLowerCase().startsWith(term))).slice(0, 100)
  }

  async definitions(input: CodeDocumentRef, position: CodePosition): Promise<CodeLocation[]> {
    const word = wordAt((await this.document(input))?.content.split(/\r?\n/)[position.line] ?? '', position.character)
    if (!word) return []
    const files = await this.files(input.rootPath)
    const matches = files.filter(file => family(file.languageId) === family(input.languageId))
      .flatMap(file => file.symbols.filter(symbol => symbol.name.replace(/^[.#]/, '') === word))
    const rank = (item: CodeSymbol) => item.path === input.path ? 0 : dirname(item.path) === dirname(input.path) ? 1 : 2
    matches.sort((a, b) => rank(a) - rank(b))
    const best = matches[0] ? rank(matches[0]) : 2
    return matches.filter(symbol => rank(symbol) === best).slice(0, 16).map(symbol => ({ path: symbol.path, range: symbol.range, preview: symbol.detail }))
  }

  async references(input: CodeDocumentRef, position: CodePosition): Promise<CodeLocation[]> {
    const word = wordAt((await this.document(input))?.content.split(/\r?\n/)[position.line] ?? '', position.character)
    if (!word) return []
    const result: CodeLocation[] = []
    for (const file of await this.files(input.rootPath)) {
      if (family(file.languageId) !== family(input.languageId) || !file.content.includes(word)) continue
      const lines = file.content.split(/\r?\n/)
      for (let line = 0; line < lines.length; line++) {
        const text = lines[line]
        let character = text.indexOf(word)
        while (character >= 0) {
          const end = character + word.length
          if (!id.test(text[character - 1] ?? '') && !id.test(text[end] ?? '')) {
            result.push({ path: file.path, range: { start: { line, character }, end: { line, character: end } }, preview: text.trim().slice(0, 180) })
            if (result.length >= 160) return result
          }
          character = text.indexOf(word, end)
        }
      }
    }
    return result
  }

  async complete(input: CodeDocumentRef, position: CodePosition): Promise<CodeCompletion[]> {
    const file = await this.document(input)
    const prefix = wordAt(file?.content.split(/\r?\n/)[position.line] ?? '', position.character, true).toLowerCase()
    if (!prefix) return []
    const choices = new Map<string, CodeCompletion>()
    const add = (label: string, detail: string) => {
      if (label.toLowerCase().startsWith(prefix) && label.toLowerCase() !== prefix && !choices.has(label)) choices.set(label, { label, detail })
    }
    for (const item of file?.symbols ?? []) add(item.name, item.detail)
    for (const word of (keywords[input.languageId] ?? '').split(' ')) add(word, '语言关键字')
    if (prefix.length >= 2) for (const item of await this.search(input.rootPath, prefix, input.languageId)) add(item.name, item.path)
    return Array.from(choices.values()).slice(0, 45)
  }
}
