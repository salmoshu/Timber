import assert from 'node:assert/strict'
import test from 'node:test'
import { gitChangeName } from '../src/renderer/src/utils/gitChangeName.ts'

test('Git change names preserve regular files and recover collapsed directories', () => {
  assert.equal(gitChangeName('docs/questions/Q1-双差.md'), 'Q1-双差.md')
  assert.equal(gitChangeName('docs/questions/'), 'questions/')
  assert.equal(gitChangeName('questions/'), 'questions/')
  assert.equal(gitChangeName('/'), '/')
  assert.equal(gitChangeName(''), '')
})
