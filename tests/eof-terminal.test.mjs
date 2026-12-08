import test from 'node:test'
import assert from 'node:assert/strict'

// Isolated re-implementation of the terminal-state policy so the behavior can
// be checked without the UI: chunking must not pick up a previous fragment.
function lineMachine() {
  let buffer = ''
  let seen = []
  return {
    feed(chunk) {
      buffer += chunk
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) if (line.trim()) seen.push(line)
    },
    eof() {
      if (buffer === '') return { kind: 'complete', retain: '' }
      if (/^[ \t\r]*$/.test(buffer)) return { kind: 'blank-tail', retain: '' }
      return { kind: 'truncated', retain: buffer }
    },
    reset() { buffer = '' },
    get records() { return seen.slice() },
  }
}

test('terminal policy separates complete, blank tail and fragment', () => {
  const m = lineMachine()
  m.feed('{"a":1}\n')
  assert.deepEqual(m.eof(), { kind: 'complete', retain: '' })

  const blank = lineMachine()
  blank.feed('{"a":1}\n   ')
  assert.deepEqual(blank.eof(), { kind: 'blank-tail', retain: '' })

  const half = lineMachine()
  half.feed('{"a":1}\n{"b":')
  assert.deepEqual(half.eof(), { kind: 'truncated', retain: '{"b":' })
})

test('reopening a stream starts with an empty buffer', () => {
  const m = lineMachine()
  m.feed('{"a":')
  assert.deepEqual(m.eof().kind, 'truncated')
  m.reset()
  // The old fragment is gone; this stream has no newline at all.
  m.feed('1}')
  assert.equal(m.records.length, 0)
  assert.deepEqual(m.eof(), { kind: 'truncated', retain: '1}' })
})
