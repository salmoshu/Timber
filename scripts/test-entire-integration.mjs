// Run against a freshly built timberd and installed Codex / Entire / Kimi Code.
// The CLIs see isolated homes and Git config. No external model or real account is used.
// --managed tests Timber's installed-CLI lookup without Entire on the sidecar PATH.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { once } from 'node:events'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'

const args = process.argv.slice(2)
const managed = args.includes('--managed')
const [sidecar, entire = 'entire', kimiCli, codexCli] = args.filter(arg => arg !== '--managed')
if (!sidecar) throw new Error('Usage: node scripts/test-entire-integration.mjs <timberd> [entire path] [kimi executable or empty] [codex executable] [--managed]')
const temporaryRoot = fs.realpathSync(os.tmpdir())
const fixturePrefix = 'timber entire integration '
const work = fs.realpathSync(fs.mkdtempSync(path.join(temporaryRoot, fixturePrefix)))
const env = {
  ...process.env,
  CODEX_HOME: path.join(work, 'codex home'),
  KIMI_CODE_HOME: path.join(work, 'kimi home'),
  KIMI_CODE_NO_AUTO_UPDATE: '1',
  KIMI_DISABLE_TELEMETRY: '1',
  ENTIRE_PLUGIN_DIR: path.join(work, 'entire plugins'),
  ENTIRE_TELEMETRY_OPTOUT: '1',
  GIT_CONFIG_GLOBAL: path.join(work, 'gitconfig'),
  GIT_CONFIG_NOSYSTEM: '1'
}
const originalPath = process.env.PATH ?? ''
function setPath(target, value) {
  for (const key of Object.keys(target)) if (key.toLowerCase() === 'path') delete target[key]
  target.PATH = value
}
for (const name of [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_CONFIG_COUNT', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR',
  'ENTIRE_TOKEN', 'ENTIRE_API_KEY', 'OPENAI_API_KEY',
]) delete env[name]
const data = path.join(work, 'sidecar')
const sidecarEnv = { ...env }
let expectedVersion
if (path.isAbsolute(entire)) {
  const result = spawnSync(entire, ['--version'], { env, encoding: 'utf8', windowsHide: true })
  assert.equal(result.status, 0, 'Cannot get the requested Entire version')
  expectedVersion = /^Entire CLI (\S+)/.exec(result.stdout)?.[1]
  assert.ok(expectedVersion, 'Unrecognized Entire version')
  if (managed) {
    const binary = process.platform === 'win32' ? 'entire.exe' : 'entire'
    const installed = path.join(data, 'tools', 'entire', 'v' + expectedVersion)
    fs.mkdirSync(installed, { recursive: true })
    fs.copyFileSync(entire, path.join(installed, binary))
    const withoutEntire = originalPath.split(path.delimiter).filter(dir =>
      dir && !['entire', 'entire.exe', 'entire.cmd', 'entire.bat', 'entire.com'].some(name =>
        fs.existsSync(path.join(dir.replace(/^"|"$/g, ''), name))))
    setPath(sidecarEnv, withoutEntire.join(path.delimiter))
    // Agent clients are independent of the app. Make the CLI discoverable
    // for their actual capture test without changing the user's PATH.
    setPath(env, [installed, ...withoutEntire].join(path.delimiter))
  } else {
    setPath(env, path.dirname(entire) + path.delimiter + originalPath)
    setPath(sidecarEnv, env.PATH)
  }
} else if (managed) {
  throw new Error('--managed needs the absolute path to the version Timber installs')
}

const token = 'test-entire-integration'
const proc = spawn(path.resolve(sidecar), ['-data', data, '-token', token], { env: sidecarEnv })
const output = createInterface({ input: proc.stdout })
let diagnostics = ''
let passed = false
proc.stderr.on('data', (data) => { diagnostics = (diagnostics + data.toString()).slice(-12_000) })
function command(executable, args, cwd, input) {
  const result = spawnSync(executable, args, { cwd, env, input, encoding: 'utf8', timeout: 40_000, windowsHide: true })
  assert.equal(result.status, 0, `${executable} ${args[0]}: ${result.error || result.stderr || result.stdout}`)
  return result.stdout.trim()
}
const git = (cwd, ...args) => command('git', args, cwd)
async function withKimiTurn(root, prompt, use) {
  // Keep the actual Kimi session open while committing. One-shot --prompt can
  // exit before Windows finishes its Stop hook, independently of Entire setup.
  const child = spawn(kimiCli, ['acp'], {
    cwd: root,
    env: { ...env, NO_PROXY: '127.0.0.1,localhost' },
    signal: AbortSignal.timeout(50_000), windowsHide: true
  })
  const lines = createInterface({ input: child.stdout })
  let nextId = 0
  let pending
  let failure
  let errors = ''
  let output = ''
  function fail(error) {
    failure = error
    pending?.reject(error)
    pending = undefined
  }
  child.on('error', fail)
  child.stdin.on('error', fail)
  child.stderr.on('data', (data) => { errors = (errors + data).slice(-8000) })
  const closed = once(child, 'close').catch(() => [])
  child.on('close', (code) => fail(new Error(`Kimi stopped (${code}) ${errors}`)))
  lines.on('line', (line) => {
    const message = JSON.parse(line)
    if (pending && message.id === pending.id) {
      const { resolve, reject } = pending
      pending = undefined
      if (message.error) reject(new Error(JSON.stringify(message.error)))
      else resolve(message.result)
    }
    const update = message.method === 'session/update' && message.params.update
    if (update?.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') output += update.content.text
  })
  function rpc(method, params) {
    if (failure) return Promise.reject(failure)
    return new Promise((resolve, reject) => {
      const id = ++nextId
      pending = { id, resolve, reject }
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  }
  try {
    await rpc('initialize', { protocolVersion: 1, clientCapabilities: {} })
    const { sessionId } = await rpc('session/new', { cwd: root, mcpServers: [] })
    const turn = await rpc('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] })
    assert.equal(turn.stopReason, 'end_turn', JSON.stringify(turn))
    await use(output, sessionId)
  } finally {
    lines.close()
    child.kill()
    await closed
  }
}
function createRepo(name) {
  const root = path.join(work, name)
  fs.mkdirSync(root)
  git(root, 'init', '-q')
  git(root, 'config', 'user.email', 'entire-test@example.invalid')
  git(root, 'config', 'user.name', 'Entire Test')
  fs.writeFileSync(path.join(root, 'answer.txt'), 'original\n')
  git(root, 'add', 'answer.txt')
  git(root, 'commit', '-qm', 'initial')
  return root
}

async function runCodex(root, prompt) {
  // Use the exact lower-case drive variant that failed in the T3 app-server.
  const cwd = process.platform === 'win32' ? root.replace(/^[A-Z](?=:)/, (drive) => drive.toLowerCase()) : root
  const child = spawn(codexCli, ['app-server', '--listen', 'stdio://'], {
    cwd: root, env: { ...env, TIMBER_TEST_CODEX_KEY: 'local-fixture-only' },
    signal: AbortSignal.timeout(35_000), windowsHide: true
  })
  const lines = createInterface({ input: child.stdout })
  const pending = new Map()
  const hookEvents = []
  let errors = ''
  let nextId = 0
  let finishTurn
  let rejectTurn
  const completed = new Promise((resolve, reject) => { finishTurn = resolve; rejectTurn = reject })
  completed.catch(() => {})
  child.stderr.on('data', (chunk) => { errors = (errors + chunk).slice(-8000) })
  child.stdin.on('error', () => {})
  function fail(error) {
    for (const { reject } of pending.values()) reject(error)
    pending.clear()
    rejectTurn(error)
  }
  child.on('error', fail)
  const closed = once(child, 'close').catch(() => [])
  child.on('close', (code) => fail(new Error(`Codex stopped (${code}) ${errors}`)))
  lines.on('line', (line) => {
    const message = JSON.parse(line)
    const request = pending.get(message.id)
    if (request) {
      pending.delete(message.id)
      if (message.error) request.reject(new Error(JSON.stringify(message.error)))
      else request.resolve(message.result)
    }
    if (message.method === 'hook/completed') hookEvents.push(message.params.run)
    if (message.method === 'turn/completed') finishTurn(message.params.turn)
  })
  const send = (message) => child.stdin.write(JSON.stringify(message) + '\n')
  function rpc(method, params) {
    return new Promise((resolve, reject) => {
      const id = ++nextId
      pending.set(id, { resolve, reject })
      send({ id, method, params })
    })
  }
  try {
    await rpc('initialize', { clientInfo: { name: 'timber_test', version: '1.0.0' }, capabilities: { experimentalApi: true } })
    send({ method: 'initialized' })
    const inventory = await rpc('hooks/list', { cwds: [cwd] })
    const projectHooks = inventory.data.flatMap((scope) => scope.hooks)
      .filter((hook) => hook.source === 'project' && hook.command.includes('entire hooks codex'))
    assert.ok(projectHooks.length >= 3)
    assert.ok(projectHooks.every((hook) => hook.enabled && hook.trustStatus === 'trusted'),
      'All Entire hooks must be trusted in the actual Codex working directory')
    const { thread } = await rpc('thread/start', { cwd, approvalPolicy: 'never' })
    await rpc('turn/start', { threadId: thread.id, cwd, input: [{ type: 'text', text: prompt }] })
    const turn = await completed
    assert.equal(turn.status, 'completed', JSON.stringify(turn))
    for (const event of ['userPromptSubmit', 'stop']) {
      assert.ok(hookEvents.some((run) => run.source === 'project' && run.eventName === event && run.status === 'completed'),
        `Entire ${event} did not run for Codex cwd ${cwd}`)
    }
  } finally {
    lines.close()
    child.kill()
    await closed
  }
}

async function withCodexFixtureModel(repo, config, answer, use) {
  const model = createServer((request, reply) => {
    if (request.method !== 'POST' || request.url !== '/v1/responses') {
      reply.writeHead(404).end()
      return
    }
    request.once('end', () => {
      fs.writeFileSync(path.join(repo, 'answer.txt'), 'changed during the Codex turn\n')
      const text = { type: 'output_text', text: answer, annotations: [], logprobs: [] }
      const item = { id: 'msg_fixture', type: 'message', role: 'assistant', status: 'completed', content: [text] }
      const response = { id: 'resp_fixture', output: [item], status: 'completed',
        usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 } }
      reply.writeHead(200, { 'Content-Type': 'text/event-stream' })
      for (const [type, payload] of [
        ['response.created', { response: { ...response, output: [], status: 'in_progress' } }],
        ['response.output_item.added', { item: { ...item, status: 'in_progress', content: [] }, output_index: 0 }],
        ['response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: answer }],
        ['response.output_text.done', { item_id: item.id, output_index: 0, content_index: 0, text: answer }],
        ['response.output_item.done', { item, output_index: 0 }],
        ['response.completed', { response }]
      ]) reply.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...payload }) + '\n\n')
      reply.end()
    })
    request.resume()
  }).listen(0, '127.0.0.1')
  const existing = fs.readFileSync(config, 'utf8')
  try {
    await once(model, 'listening')
    fs.writeFileSync(config, [
      'model_provider = "timber_fixture"', 'model = "gpt-5.4"', existing,
      '[model_providers.timber_fixture]', 'name = "Timber fixture"',
      `base_url = "http://127.0.0.1:${model.address().port}/v1"`,
      'wire_api = "responses"', 'env_key = "TIMBER_TEST_CODEX_KEY"', 'request_max_retries = 0', 'stream_max_retries = 0', ''
    ].join('\n'))
    await use()
  } finally {
    fs.writeFileSync(config, existing)
    await new Promise((resolve) => model.close(resolve))
  }
}

try {
  fs.mkdirSync(env.CODEX_HOME)
  fs.mkdirSync(env.KIMI_CODE_HOME)
  // Supply an identity to Entire in this isolated config. No sign-in is needed.
  fs.writeFileSync(env.GIT_CONFIG_GLOBAL, '[user]\nname = Entire Test\nemail = entire-test@example.invalid\n')
  const timer = AbortSignal.timeout(10_000)
  const port = await new Promise((resolve, reject) => {
    timer.addEventListener('abort', () => reject(new Error('Timber sidecar did not become ready')), { once: true })
    proc.once('error', reject)
    output.on('line', (line) => {
      const match = /^TIMBERD_READY port=(\d+)$/.exec(line)
      if (match) resolve(match[1])
    })
  })
  async function api(route, body, code = 200) {
    const response = await fetch(`http://127.0.0.1:${port}/api/projects${route}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Timber-Token': token },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(75_000)
    })
    const result = await response.json()
    assert.equal(response.status, code, `${route}: ${JSON.stringify(result)}`)
    return result
  }
  const repo = createRepo('project')
  const codexConfig = path.join(env.CODEX_HOME, 'config.toml')
  fs.writeFileSync(codexConfig, `[projects.${JSON.stringify(repo)}]\ntrust_level = "trusted"\n`)
  const codexDir = path.join(repo, '.codex')
  fs.mkdirSync(codexDir)
  const codexHooks = path.join(codexDir, 'hooks.json')
  const otherCommand = 'echo unrelated project hook'
  fs.writeFileSync(codexHooks, JSON.stringify({ hooks: {
    Stop: [{ hooks: [{ type: 'command', command: otherCommand }] }]
  } }))
  const registered = await api('', { path: repo })
  const route = `/${registered.id}/entire`

  const enabled = await api(`${route}/enable`, { agent: 'codex' })
  if (expectedVersion) assert.equal(enabled.version, expectedVersion, 'Test must use the requested Entire version')
  assert.equal(enabled.pushDisabled, true)
  assert.equal(enabled.codexState, 'review', JSON.stringify(enabled))
  assert.ok(enabled.codexReview.hooks.length >= 3)
  assert.equal(new Set(enabled.codexReview.hooks.map(({ event, command }) => event + '\0' + command)).size,
    enabled.codexReview.hooks.length, 'Drive aliases must not duplicate reviewed commands')
  assert.ok(enabled.codexReview.hooks.every((hook) => !hook.command.includes(otherCommand)))
  assert.doesNotMatch(fs.readFileSync(codexConfig, 'utf8'), /trusted_hash/)

  const edited = JSON.parse(fs.readFileSync(codexHooks, 'utf8'))
  const managedStop = edited.hooks.Stop.flatMap((group) => group.hooks).find((hook) => hook.command !== otherCommand)
  managedStop.timeout += 1
  fs.writeFileSync(codexHooks, JSON.stringify(edited))
  await api(`${route}/codex/approve`, { receipt: enabled.codexReview.receipt }, 409)
  const reviewed = await api(`${route}/status`)
  assert.notEqual(reviewed.codexReview.receipt, enabled.codexReview.receipt)
  const approved = await api(`${route}/codex/approve`, { receipt: reviewed.codexReview.receipt })
  const approvedState = managed ? 'path-needed' : 'ready'
  assert.equal(approved.codexState, approvedState, JSON.stringify(approved))
  assert.equal(approved.codexReview, undefined)
  const keyCount = reviewed.codexReview.hooks.length * (reviewed.codexReview.windowsDriveAliases ? 2 : 1)
  assert.equal((fs.readFileSync(codexConfig, 'utf8').match(/trusted_hash/g) || []).length, keyCount)

  if (codexCli) {
    const prompt = 'Observe the Codex integration fixture.'
    const answer = 'The local Codex fixture response.'
    assert.equal(approved.codexActiveSessions, 0)
    await withCodexFixtureModel(repo, codexConfig, answer, () => runCodex(repo, prompt))
    assert.ok((await api(`${route}/status`)).codexActiveSessions > 0, 'A captured Codex session should be distinguishable from approval')
    git(repo, 'add', 'answer.txt')
    git(repo, 'commit', '-qm', 'normal Git commit after a real Codex turn')
    assert.match(git(repo, 'log', '-1', '--format=%B'), /^Entire-Checkpoint: [0-9a-z]+$/mi)
    const catalog = await api(`${route}/sessions`)
    const codex = catalog.entries.find((entry) => entry.agent === 'Codex' || entry.agent === 'codex')
    assert.ok(codex, JSON.stringify(catalog))
    const transcript = await api(`${route}/transcript?id=${codex.checkpointId}&session=${codex.index}`)
    assert.ok(JSON.stringify(transcript).includes(prompt), JSON.stringify(transcript))
    assert.ok(JSON.stringify(transcript).includes(answer), JSON.stringify(transcript))
  }

  const kimiConfig = path.join(env.KIMI_CODE_HOME, 'config.toml')
  const originalKimi = '# Keep this rule\n[[hooks]]\nevent = "Stop"\ncommand = "echo test"\n'
  fs.writeFileSync(kimiConfig, originalKimi)
  const kimiGrant = (await api(`${route}/status`)).kimiReview
  assert.equal(kimiGrant.hooks.length, 4)
  await api(`${route}/enable`, { agent: 'kimi' }, 409)
  assert.equal(fs.readFileSync(kimiConfig, 'utf8'), originalKimi)
  const dual = await api(`${route}/enable`, { agent: 'kimi', receipt: kimiGrant.receipt })
  assert.equal(dual.codexState, approvedState)
  assert.equal(dual.kimiState, 'ready', JSON.stringify(dual))
  assert.equal(dual.pushDisabled, true)
  const bridge = path.join(env.ENTIRE_PLUGIN_DIR, 'bin', 'entire-agent-timber-kimi' + (process.platform === 'win32' ? '.exe' : ''))
  assert.ok(fs.readFileSync(kimiConfig, 'utf8').startsWith(originalKimi))
  assert.equal(JSON.parse(command(bridge, ['info'], repo)).name, 'timber-kimi')
  function hook(root, event, extra = {}) {
    command(bridge, ['capture'], root, JSON.stringify({
      hook_event_name: event, cwd: root, session_id: 'timber_kimi_test', ...extra
    }))
  }
  const otherRepo = createRepo('opted out')
  hook(otherRepo, 'UserPromptSubmit', { prompt: 'Must never be captured.' })
  assert.equal(fs.existsSync(path.join(env.ENTIRE_PLUGIN_DIR, 'data', 'timber-kimi', 'sessions')), false)

  hook(repo, 'SessionStart', { model: 'test-model' })
  hook(repo, 'UserPromptSubmit', { prompt: 'Update the test answer.' })
  fs.writeFileSync(path.join(repo, 'answer.txt'), 'updated\n')
  hook(repo, 'Stop', { response_text: 'The test answer was updated.' })
  hook(repo, 'SessionEnd')
  git(repo, 'add', 'answer.txt')
  git(repo, 'commit', '-m', 'normal Git commit')
  assert.match(git(repo, 'log', '-1', '--format=%B'), /^Entire-Checkpoint: [0-9a-z]+$/mi)
  const catalog = await api(`${route}/sessions`)
  const kimi = catalog.entries.find((entry) => entry.agent === 'Kimi Code')
  assert.ok(kimi && kimi.sessionId === 'timber_kimi_test', JSON.stringify(catalog))
  const transcript = await api(`${route}/transcript?id=${kimi.checkpointId}&session=${kimi.index}`)
  const rendered = JSON.stringify(transcript)
  assert.match(rendered, /Update the test answer/)
  assert.match(rendered, /The test answer was updated/)
  // Run the actual pre-push hook against a fixture-only local remote.
  const localRemote = path.join(work, 'remote.git')
  git(work, 'init', '--bare', '-q', localRemote)
  git(repo, 'push', localRemote, 'HEAD:refs/heads/main')
  assert.equal(git(localRemote, 'for-each-ref', '--format=%(refname)'), 'refs/heads/main',
    'Pushing code must not send checkpoint refs with upload disabled')

  if (kimiCli) {
    const liveRepo = createRepo('live kimi')
    const live = await api('', { path: liveRepo })
    const liveRoute = `/${live.id}/entire`
    const status = await api(`${liveRoute}/status`)
    const onlyKimi = await api(`${liveRoute}/enable`, { agent: 'kimi', receipt: status.kimiReview.receipt })
    assert.equal(onlyKimi.kimiState, 'ready', JSON.stringify(onlyKimi))
    const existingKimi = fs.readFileSync(kimiConfig, 'utf8')
    assert.equal(existingKimi.split('# Timber Entire').length - 1, 4, 'Global hooks duplicated')
    const prompt = 'Observe the local fixture file.'
    const answer = 'The local fixture response.'
    const model = createServer((request, reply) => {
      if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
        reply.writeHead(404).end()
        return
      }
      request.resume()
      request.once('end', () => {
        fs.writeFileSync(path.join(liveRepo, 'answer.txt'), 'changed during the Kimi turn\n')
        reply.writeHead(200, { 'Content-Type': 'text/event-stream' })
        for (const [delta, reason] of [[{ role: 'assistant', content: answer }, null], [{}, 'stop']]) {
          reply.write('data: ' + JSON.stringify({
            id: 'chatcmpl-fixture', object: 'chat.completion.chunk', created: 1, model: 'timber-fixture',
            choices: [{ index: 0, delta, finish_reason: reason }]
          }) + '\n\n')
        }
        reply.end('data: [DONE]\n\n')
      })
    }).listen(0, '127.0.0.1')
    try {
      await once(model, 'listening')
      fs.writeFileSync(kimiConfig, [
        'default_model = "timber-fixture"',
        '[providers.fixture]', 'type = "openai"',
        `base_url = "http://127.0.0.1:${model.address().port}/v1"`, 'api_key = "local-fixture-only"',
        '[models.timber-fixture]', 'provider = "fixture"', 'model = "timber-fixture"', 'max_context_size = 32768',
        existingKimi
      ].join('\n'))
      await withKimiTurn(liveRepo, prompt, async (liveOutput, sessionId) => {
        assert.ok(liveOutput.includes(answer), liveOutput)
        git(liveRepo, 'add', 'answer.txt')
        git(liveRepo, 'commit', '-m', 'normal Git commit after a real Kimi turn')
        assert.match(git(liveRepo, 'log', '-1', '--format=%B'), /^Entire-Checkpoint: [0-9a-z]+$/mi)
        const liveCatalog = await api(`${liveRoute}/sessions`)
        const entry = liveCatalog.entries.find((item) => item.agent === 'Kimi Code' && item.sessionId === sessionId)
        assert.ok(entry, JSON.stringify(liveCatalog))
        const liveTranscript = await api(`${liveRoute}/transcript?id=${entry.checkpointId}&session=${entry.index}`)
        assert.ok(JSON.stringify(liveTranscript).includes(prompt), JSON.stringify(liveTranscript))
        assert.ok(JSON.stringify(liveTranscript).includes(answer), JSON.stringify(liveTranscript) + '\n' + liveOutput)
      })
    } finally {
      await new Promise((resolve) => model.close(resolve))
    }
  }

  passed = true
  console.log(`Entire integration passed (Codex trust${codexCli ? ' and live capture' : ''}, ${kimiCli ? 'real ' : ''}Kimi Code capture, regular Git commit and Timber history)`)
} catch (error) {
  console.error(`Isolated fixture retained at ${work}`)
  if (diagnostics) console.error(diagnostics)
  throw error
} finally {
  if (proc.pid && proc.exitCode === null && proc.signalCode === null) {
    const exited = once(proc, 'exit')
    proc.kill()
    await exited
  }
  output.close()
  if (passed && path.dirname(work) === temporaryRoot && path.basename(work).startsWith(fixturePrefix) && fs.realpathSync(work) === work) {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 })
  }
}
