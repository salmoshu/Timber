import assert from 'node:assert/strict'
import { test } from 'node:test'
import { portableConversation } from '../src/renderer/src/utils/portableConversation.ts'

test('handoff retains the initial goal, recent attributed outcomes and no hidden state', () => {
  const turns = Array.from({ length: 24 }, (_, i) => ({
    prompt: '目标 ' + i, answer: i ? '接续结果'.repeat(90) : '',
    result: '已保存业务图',
    action: 'ua-domain', backend: i ? 'kimi' : 'codex', model: 'test-model',
    status: i === 23 ? 'running' : i === 22 ? 'stopped' : 'done',
    steps: [{ text: 'raw tool transcript' }], secret: 'not transferable',
  }))
  const history = portableConversation(turns, 5000)
  assert.equal(history[0].prompt, '目标 0')
  assert.equal(history[0].answer, '已保存业务图')
  assert.equal(history[0].provider, 'codex / test-model')
  assert.equal(history.at(-1).prompt, '目标 22')
  assert.equal(history.at(-1).provider, 'kimi / test-model')
  assert.equal(history.at(-1).status, 'stopped')
  assert.ok(!JSON.stringify(history).includes('transcript') && !JSON.stringify(history).includes('secret'))
  assert.ok(Buffer.byteLength(JSON.stringify(history)) <= 5000)
})
