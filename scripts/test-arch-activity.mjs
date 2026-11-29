import assert from 'node:assert/strict'
import test from 'node:test'
import { activityKind, appendArchActivity, formatActivityElapsed, presentArchActivity, summarizeArchTools } from '../src/renderer/src/utils/archActivity.ts'
import { finishArchTurn } from '../src/renderer/src/utils/archConversation.ts'

const turn = (steps, answer, status = 'running') => ({
  id: 'turn', prompt: '解释这段代码', action: 'ask', backend: 'codex', startedAt: 1000, status, steps, answer
})
const tool = (toolId, toolKind, status = 'running', fields = {}) => ({
  stage: 'tool', toolId, toolKind, status, label: toolKind ?? '工具执行完成', ...fields
})
const add = (steps, event, now = 1000) => appendArchActivity(steps, event, now, false)
const message = (text) => ({ stage: 'answer', status: 'running', label: '正在整理回答', text })

test('updates one command row in place with invocation, tail, status and zero exit code', () => {
  const started = add([], tool('command', 'command', 'running', { detail: 'git status' }))
  const running = add(started, tool('command', 'command', 'running', { output: 'tail', outputTruncated: true }), 1500)
  const done = add(running, tool('command', 'command', 'done', { output: 'clean', exitCode: 0 }), 3500)
  assert.equal(running.length, 1)
  assert.equal(running[0].outputTruncated, true)
  assert.equal(done.length, 1)
  assert.equal(done[0].key, started[0].key)
  assert.deepEqual([done[0].detail, done[0].output, done[0].exitCode, done[0].outputTruncated], ['git status', 'clean', 0, undefined])
  assert.deepEqual([done[0].startedAt, done[0].finishedAt, done[0].status], [1000, 3500, 'done'])
})

test('older labeled events keep their invocation and completion output separately', () => {
  const started = add([], tool('old', undefined, 'running', { label: '执行命令', detail: 'git status' }))
  const done = add(started, tool('old', undefined, 'done', { detail: 'clean' }))
  assert.equal(activityKind(done[0]), 'command')
  assert.deepEqual([done[0].label, done[0].detail, done[0].output], ['执行命令', 'git status', 'clean'])
  assert.equal(activityKind({ key: 'read', stage: 'tool', label: '读取更多上下文' }), 'read')
})

test('sparse terminal command events retain the invocation kind and label', () => {
  const read = add([], tool('read', 'read', 'running', { label: '读取项目文件', detail: 'Get-Content README.md' }))
  const failed = add(read, tool('read', undefined, 'error', { label: '执行命令', output: 'File not found', exitCode: 1 }))
  assert.equal(failed[0].label, '读取项目文件')
  assert.equal(failed[0].toolKind, 'read')
  assert.equal(failed[0].status, 'error')
})

test('consecutive tools group, intermediate Markdown stays in order, and live draft stays below', () => {
  let steps = add([], tool('cmd', 'command', 'done'))
  steps = add(steps, message('先检查入口。'))
  steps = add(steps, tool('read', 'read', 'done'))
  steps = add(steps, tool('edit', 'write', 'done'))
  const inProgress = presentArchActivity(turn(steps, '先检查入口。'))
  assert.equal(inProgress.answer, undefined)
  assert.deepEqual(inProgress.entries.map((entry) => entry.type), ['tools', 'message', 'tools'])
  assert.equal(inProgress.entries[1].step.message, '先检查入口。')
  assert.equal(inProgress.entries[2].steps.length, 2)
  steps = add(steps, message('**完成**'))
  assert.equal(presentArchActivity(turn(steps, '先检查入口。\n\n**完成**')).answer, '**完成**')
  const final = presentArchActivity(turn(steps, '**完成**，文件都已检查。', 'done'))
  assert.equal(final.answer, '**完成**，文件都已检查。')
  assert.equal(final.entries.length, 3)
  const concatenated = presentArchActivity(turn(steps, '先检查入口。**完成**，文件都已检查。', 'done'))
  assert.equal(concatenated.answer, final.answer)
  assert.deepEqual(concatenated.entries, final.entries)
})

test('adjacent stream text deltas combine without inserting paragraph breaks', () => {
  let steps = appendArchActivity([], message('**'), 1000, true)
  steps = appendArchActivity(steps, message('完成**'), 2000, true)
  const draft = presentArchActivity(turn(steps, '**完成**'))
  assert.equal(draft.answer, '**完成**')
  assert.deepEqual(draft.entries, [])
})

test('failed tools stay failed and unresolved tools do not become successful on a terminal turn', () => {
  const steps = add(add([], tool('cmd', 'command', 'error', { exitCode: 7 })), tool('pending', 'read'))
  assert.deepEqual(finishArchTurn(turn(steps), 'done').steps.map((step) => step.status), ['error', 'unreported'])
  assert.deepEqual(finishArchTurn(turn(steps), 'error').steps.map((step) => step.status), ['error', 'unreported'])
  assert.deepEqual(finishArchTurn(turn(steps), 'stopped').steps.map((step) => step.status), ['error', 'stopped'])
})

test('compact summaries list two categories and how many operations remain', () => {
  const steps = ['read', 'command', 'read', 'write', 'search'].reduce((items, kind, index) => add(items, tool(String(index), kind)), [])
  assert.equal(summarizeArchTools(steps), '1 条命令 · 1 项文件变更 · 还有 3 项操作')
  assert.equal(formatActivityElapsed(65500), '1分05秒')
})
