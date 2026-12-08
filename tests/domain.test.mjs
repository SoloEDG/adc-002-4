import test from 'node:test'
import assert from 'node:assert/strict'
import {
  parseChunks, parseByteStream, eofFixtures, partitionGroup, runPartitionGroup, runSignature,
  verifyCrossViews, verifyFixtureSet, coverageIssues, bytesForSpan, charOffsetToByte,
  inputChanged, byteTrace, firstDivergentByte, crossViewAgreement,
} from '../src/domain.ts'
import { locateJsonIssue } from '../src/jsonLocation.ts'
import { findUtf8Issue } from '../src/utf8.ts'
import { runReference, createStreamParser } from '../src/stream.ts'

const sizes = partitionGroup

test('the three EOF fixtures classify as newline-complete, blank-tail, truncated', () => {
  const expected = { newline: 'complete-empty', space: 'blank-tail', 'half-json': 'truncated' }
  for (const fixture of eofFixtures) {
    for (const size of sizes) {
      const run = parseChunks(fixture.input, size)
      assert.equal(run.eof.kind, expected[fixture.id], `${fixture.id} @ ${size}`)
      assert.deepEqual(coverageIssues(run), [], `${fixture.id} @ ${size} coverage`)
      assert.equal(run.eof.bufferAfter.start, run.inputBytes.length)
      assert.equal(run.eof.bufferAfter.end, run.inputBytes.length)
    }
  }
})

test('EOF classes keep the exact byte ranges', () => {
  for (const fixture of eofFixtures) {
    const run = parseChunks(fixture.input, 5)
    if (fixture.id === 'newline') {
      assert.deepEqual(run.eof.span, { start: 67, end: 67 })
      assert.equal(run.records.length, 2)
    }
    if (fixture.id === 'space') {
      assert.deepEqual(run.eof.span, { start: 67, end: 70 })
      assert.deepEqual(bytesForSpan(run, run.eof.span), new Uint8Array([0x20, 0x20, 0x20]))
      assert.equal(run.records.length, 2)
      assert.deepEqual(run.problemFrames, [])
    }
    if (fixture.id === 'half-json') {
      assert.deepEqual(run.eof.span, { start: 25, end: 65 })
      assert.equal(run.eof.frameId, 'run:f2')
      assert.equal(run.records.length, 1)
      assert.equal(run.problemFrames.length, 1)
      assert.equal(run.problemFrames[0].status, 'fragment')
      assert.deepEqual(bytesForSpan(run, run.eof.span), Uint8Array.from(new TextEncoder().encode('{"type":"metric","value":25.6,"unit":"C"')))
    }
  }
})

test('no fragment survives into a fresh stream', () => {
  const parser = createStreamParser()
  parser.feed('{"a":1}\n{"b":')
  assert.equal(parser.end().complete, false)
  parser.restart()
  assert.equal(parser.buffer, '')
  parser.feed('{"c":2}\n')
  assert.deepEqual(parser.end(), { complete: true, buffer: '', fragments: [], blankTail: null })
  assert.deepEqual(parser.feed('x'), [])
})

test('parseChunks never shares state between calls', () => {
  const first = parseChunks('{"a":1}\n{"b":', 1)
  const second = parseChunks('{"c":2}\n', 7)
  assert.equal(first.problemFrames.length, 1)
  assert.deepEqual(second.problemFrames, [])
  assert.deepEqual(second.records.map((f) => f.value), [{ c: 2 }])
})

test('identical partitions yield identical signatures across the fixture group', () => {
  for (const fixture of eofFixtures) {
    const runs = runPartitionGroup(fixture.input, sizes)
    const sig = runs.map((r) => r.signature)
    assert.ok(sig.every((s) => s === sig[0]), `${fixture.id} partition divergence`)
    for (const result of runs) assert.deepEqual(coverageIssues(result.run), [])
  }
})

test('matrix verification: trace, recovery and record list name one span', () => {
  for (const size of sizes) {
    const verifications = verifyFixtureSet(size)
    assert.equal(verifications.length, 3)
    for (const verification of verifications) {
      assert.equal(verification.agree, true, `${verification.id} @ ${size}`)
      const spans = verification.checks.map((c) => `${c.span.start}-${c.span.end}`)
      assert.deepEqual(spans, [spans[0], spans[0], spans[0]])
      for (const check of verification.checks) {
        // every reported range can be sliced right back out of the snapshot
        assert.ok(check.span.end <= verification.run.inputBytes.length)
        assert.deepEqual(check.bytes, verification.run.inputBytes.slice(check.span.start, check.span.end))
      }
    }
  }
})

test('bad JSON: error byte range maps back to the original byte stream', () => {
  const input = '{"type":"ok"}\n{"type":"metric","value":2x}\n{"type":"tail"}\n'
  const run = parseChunks(input, 3)
  assert.equal(run.errors.length, 1)
  const error = run.errors[0]
  assert.equal(error.code, 'INVALID_JSON')
  const frame = run.frames.find((f) => f.id === error.frameId)
  assert.ok(frame)
  assert.deepEqual(error.span, frame.span)
  const detail = bytesForSpan(run, error.detailSpan)
  assert.equal(new TextDecoder().decode(detail), 'x')
  assert.equal(error.detailSpan.start, input.indexOf('2x') + 1, 'detail offset')
  assert.equal(error.charOffset, 26)
  assert.equal(charOffsetToByte(run, frame, error.charOffset ?? 0), error.detailSpan.start)
})

test('bad UTF-8 inside a complete frame is reported with a byte range', () => {
  const encoder = new TextEncoder()
  const prefix = encoder.encode('{"type":"x","v":"')
  const bad = Uint8Array.from([0xff])
  const suffix = encoder.encode('"}\n')
  const bytes = new Uint8Array([...prefix, ...bad, ...suffix])
  // Encode through latin1 so the 0xff byte reaches the parser untouched.
  const raw = Array.from(bytes, (b) => String.fromCharCode(b)).join('')
  const run = parseByteStream(bytes, 4)
  const frame = run.frames[0]
  assert.equal(frame.status, 'invalid')
  assert.equal(frame.error.code, 'INVALID_UTF8')
  assert.deepEqual(bytesForSpan(run, frame.error.detailSpan), Uint8Array.from([0xff]))
})

test('JSON locator points at the first bad character', () => {
  const cases = [
    ['{"a":1,}', 7],
    ['{"a":1', 6],
    ['{"a":1}x', 7],
    ['{"a":"x}', 8],
    ['{"a":tru}', 5],
    ['{"a":01}', 6],
    ['{"a":1 "b":2}', 7],
  ]
  for (const [text, pos] of cases) {
    assert.equal(locateJsonIssue(text)?.charPosition, pos, text)
  }
  assert.equal(locateJsonIssue('{"a":1}'), null)
})

test('UTF-8 validator distinguishes incomplete prefixes from invalid bytes', () => {
  // 0xE6 0xB8 is a truncated three-byte sequence (lead byte + 1 continuation).
  const bytes = new Uint8Array([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xe6, 0xb8])
  assert.deepEqual(findUtf8Issue(bytes), { start: 6, end: 8, incomplete: true })
  assert.deepEqual(findUtf8Issue(new Uint8Array([0x61, 0xff])), { start: 1, end: 2, incomplete: false })
  assert.equal(findUtf8Issue(new TextEncoder().encode('温度')), null)
})

test('history keeps entries and refuses silent overwrite', async () => {
  const { appendHistory } = await import('../src/domain.ts')
  const first = { id: 'run-1', createdAt: 1 }
  const history = [first]
  const same = appendHistory(history, { id: 'run-1', createdAt: 2 })
  assert.equal(same.written, false)
  assert.deepEqual(same.history, history)
  const next = appendHistory(history, { id: 'run-2', createdAt: 3 })
  assert.equal(next.written, true)
  assert.equal(next.history.length, 2)
  assert.equal(next.history[0].id, 'run-1')
})

test('stale results are detectable and a new run does not overwrite old history', () => {
  const run = parseChunks(eofFixtures[2].input, 4)
  assert.equal(inputChanged(run, eofFixtures[2].input), false)
  const mutated = eofFixtures[2].input.replace('"value":25.6', '"value":26.6')
  assert.equal(inputChanged(run, mutated), true)
  const rerun = parseChunks(mutated, 4)
  assert.notEqual(firstDivergentByte(run, rerun), null)
  assert.equal(rerun.eof.kind, 'truncated')
  assert.notEqual(rerun.inputDigest, run.inputDigest)
  // Original snapshot untouched by the follow-up run.
  assert.equal(run.input, eofFixtures[2].input)
})

test('byte trace retains raw bytes for every reported range', () => {
  const run = parseChunks(eofFixtures[2].input, 5)
  const entries = byteTrace(run)
  const eofEntry = entries.find((e) => e.label.startsWith('EOF'))
  assert.ok(eofEntry)
  assert.equal(eofEntry.hex, run.inputBytes.slice(run.eof.span.start, run.eof.span.end).map((b) => b.toString(16).padStart(2, '0')).join(' '))
  const chunkEntries = entries.filter((e) => e.source === 'chunk')
  assert.equal(chunkEntries.reduce((sum, e) => sum + (e.span.end - e.span.start), 0), run.inputBytes.length)
  for (const entry of entries) {
    assert.equal(entry.hex, run.inputBytes.slice(entry.span.start, entry.span.end).map((b) => b.toString(16).padStart(2, '0')).join(' '))
  }
})

test('reference state machine agrees with the byte parser', () => {
  for (const fixture of eofFixtures) {
    for (const size of sizes) {
      const reference = runReference(fixture.input, size)
      const run = parseChunks(fixture.input, size)
      if (run.eof.kind === 'truncated') {
        assert.equal(reference.complete, false)
        assert.deepEqual(reference.fragments, [run.eof.bufferText])
      } else if (run.eof.kind === 'blank-tail') {
        assert.equal(reference.complete, true)
        assert.deepEqual(reference.blankTail, run.eof.bufferText)
      } else {
        assert.equal(reference.complete, true)
        assert.equal(reference.buffer, '')
      }
    }
  }
})

test('cross-view agreement always holds for every fixture and chunk size', () => {
  for (const fixture of eofFixtures) {
    for (const size of [...partitionGroup, 64]) {
      const run = parseChunks(fixture.input, size)
      const agreement = crossViewAgreement(run)
      assert.equal(agreement.agree, true, `${fixture.id} @ ${size}`)
      const [a, b, c] = agreement.spans
      assert.deepEqual(a.span, b.span)
      assert.deepEqual(a.span, c.span)
    }
  }
  // A plain invalid frame (not the EOF tail) must not disturb the EOF range.
  const run = parseChunks('{"a":1}\n{"b":oops}\n', 1)
  assert.equal(crossViewAgreement(run).agree, true)
  assert.deepEqual(crossViewAgreement(run).spans[0].span, run.eof.span)
})

test('EOF with invalid UTF-8 keeps the fragment span in all views and a detail span in the error', () => {
  const bytes = new TextEncoder().encode('{"ok":1}\n{"v":"')
  const raw = Uint8Array.from([...bytes, 0xff, 0x22, 0x7d])
  const run = parseByteStream(raw, 7)
  assert.equal(run.eof.kind, 'invalid-utf8')
  const [a, b, c] = crossViewAgreement(run).spans
  assert.deepEqual(a.span, b.span)
  assert.deepEqual(a.span, c.span)
  const error = run.errors.find((e) => e.code === 'INVALID_UTF8')
  assert.ok(error)
  assert.deepEqual(bytesForSpan(run, error.detailSpan), Uint8Array.from([0xff]))
})
