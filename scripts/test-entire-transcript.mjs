import assert from 'node:assert/strict'
import test from 'node:test'
import { entireToolLabel, entireTranscriptEntries } from '../src/renderer/src/utils/entireTranscript.ts'

test('Codex messages become chat entries with grouped friendly tool activity', () => {
  const entries = entireTranscriptEntries([
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '更新答案' }] } },
    { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', arguments: '{"command":"internal"}' } },
    { type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', input: 'raw patch' } },
    { type: 'assistant', timestamp: '2026-12-02T12:00:00Z', message: { role: 'assistant', content: [{ type: 'text', text: '**已完成**\n\n- 添加测试' }] } }
  ])
  assert.equal(entries.length, 3)
  assert.deepEqual(entries[0], { key: 'message-0', kind: 'message', role: 'user', text: '更新答案', tools: [], timestamp: undefined })
  assert.deepEqual(entries[1], { key: 'tools-1', kind: 'tools', tools: ['exec_command', 'apply_patch'] })
  assert.equal(entries[2].kind, 'message')
  assert.equal(entries[2].text, '**已完成**\n\n- 添加测试')
  assert.equal(entries[2].timestamp, '2026-12-02T12:00:00Z')
  assert.equal(entireToolLabel('exec_command'), '执行终端命令')
  assert.equal(entireToolLabel('apply_patch'), '修改项目文件')
})

test('Kimi nested messages render without internal context or raw tool output', () => {
  const entries = entireTranscriptEntries([
    { type: 'user', content: [{ text: 'Context handoff (full_thread_summary):\nprivate thread state' }] },
    { type: 'assistant', content: [{ text: '[Historical assistant; command_execution]\nraw historical output' }] },
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '<environment_context>secret paths</environment_context>' }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '解释这个模块' }] } },
    { type: 'response_item', payload: { type: 'function_call_output', output: 'raw tool output' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '模块负责解析输入。' }] } }
  ])
  assert.equal(entries.length, 2)
  assert.equal(entries[0].text, '解释这个模块')
  assert.equal(entries[1].text, '模块负责解析输入。')
  assert.equal(JSON.stringify(entries).includes('secret paths'), false)
  assert.equal(JSON.stringify(entries).includes('raw tool output'), false)
})

test('plain string content and attached tools remain supported', () => {
  const entries = entireTranscriptEntries([
    { role: 'user', content: ' plain prompt ' },
    { role: 'assistant', content: [
      { type: 'output_text', text: '回答' },
      { type: 'tool_use', name: 'read_file', input: { path: 'private' } }
    ] }
  ])
  assert.equal(entries.length, 2)
  assert.equal(entries[1].kind, 'message')
  assert.deepEqual(entries[1].tools, ['read_file'])
  assert.equal(entireToolLabel('read_file'), '读取项目文件')
})
