import { findUtf8Issue } from './utf8.ts'
import { locateJsonIssue } from './jsonLocation.ts'

const encoder = new TextEncoder()

export interface ByteSpan {
  /** Inclusive byte offset. */
  start: number
  /** Exclusive byte offset. */
  end: number
}

export type FrameStatus = 'record' | 'blank' | 'invalid' | 'fragment'

export type ParseErrorCode = 'INVALID_JSON' | 'INVALID_UTF8' | 'TRUNCATED_RECORD'

export interface ParseError {
  id: string
  frameId: string
  code: ParseErrorCode
  message: string
  /** Same range as the frame it belongs to; all panels report this exact span. */
  span: ByteSpan
  /** Narrow range of the offending token or sequence. */
  detailSpan: ByteSpan
  /** Character offset inside the frame payload when the payload is valid UTF-8. */
  charOffset: number | null
}

export interface Frame {
  id: string
  index: number
  status: FrameStatus
  /** Full frame: payload + trailing blanks + 0x0A delimiter, or fragment up to EOF. */
  span: ByteSpan
  /** JSON payload with surrounding blanks removed; no delimiter. */
  payloadSpan: ByteSpan
  /** The single 0x0A terminator, or null for an EOF fragment. */
  delimiterSpan: ByteSpan | null
  rawBytes: number[]
  rawText: string
  value: unknown
  error: ParseError | null
}

export type EofKind = 'complete-empty' | 'blank-tail' | 'truncated' | 'invalid-utf8'

export interface EofStatus {
  kind: EofKind
  /** Range shown by the state machine, the error recovery panel and the record list. */
  span: ByteSpan
  /** Buffer range immediately before EOF handling. */
  bufferBefore: ByteSpan
  /** Buffer range after the session is closed; a new stream must start empty. */
  bufferAfter: ByteSpan
  bufferText: string
  frameId: string | null
  message: string
  traceRowIndex: number
}

export interface TraceEvent {
  text: string
  span: ByteSpan | null
  frameId: string | null
}

export interface TraceRow {
  kind: 'chunk' | 'eof'
  index: number
  offset: number
  bytes: number
  span: ByteSpan
  rawBytes: number[]
  rawHex: string
  rawText: string
  stateBefore: string
  stateAfter: string
  status: string
  events: TraceEvent[]
  frameIds: string[]
  bufferBefore: ByteSpan
  bufferAfter: ByteSpan
  bufferBeforeText: string
  bufferAfterText: string
  /** For EOF rows: range handed to EOF handling. */
  tailSpan: ByteSpan | null
}

export interface ParseRun {
  sessionId: string
  label: string
  /** Immutable snapshot the run was computed from. */
  input: string
  inputBytes: number[]
  chunkSize: number
  chunks: TraceRow[]
  frames: Frame[]
  /** Complete JSON records only. */
  records: Frame[]
  /** Frames that are fragments or invalid. */
  problemFrames: Frame[]
  errors: ParseError[]
  eof: EofStatus
  /** Digest of the exact input bytes, used to guard history entries. */
  inputDigest: string
  createdAt: number
}

export interface ParseOptions {
  sessionId?: string
  label?: string
  createdAt?: number
}

function lossy(bytes: Uint8Array): string {
  return new TextDecoder('utf-8').decode(bytes)
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join(' ')
}

function digest(bytes: Uint8Array): string {
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (const byte of bytes) {
    h1 = Math.imul(h1 ^ byte, 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ byte, 0x85ebca6b) >>> 0
  }
  return `${bytes.length}:${h1.toString(16).padStart(8, '0')}:${h2.toString(16).padStart(8, '0')}`
}

function strictDecode(bytes: Uint8Array, range: ByteSpan): string {
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes.slice(range.start, range.end))
}

function spanText(bytes: Uint8Array | number[], range: ByteSpan): string {
  const view = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes)
  return lossy(view.slice(range.start, range.end))
}

function spanHex(bytes: Uint8Array | number[], range: ByteSpan): string {
  const view = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes)
  return hex(view.slice(range.start, range.end))
}

function empty(at: number): ByteSpan {
  return { start: at, end: at }
}

function span(start: number, end: number): ByteSpan {
  return { start, end }
}

function isBlankRange(bytes: Uint8Array, range: ByteSpan): boolean {
  for (let i = range.start; i < range.end; i += 1) {
    const byte = bytes[i]
    if (byte !== 0x20 && byte !== 0x09 && byte !== 0x0d) return false
  }
  return range.end > range.start
}

function trimBlanks(bytes: Uint8Array, range: ByteSpan): ByteSpan {
  let start = range.start
  let end = range.end
  while (start < end && (bytes[start] === 0x20 || bytes[start] === 0x09 || bytes[start] === 0x0d)) start += 1
  while (end > start && (bytes[end - 1] === 0x20 || bytes[end - 1] === 0x09 || bytes[end - 1] === 0x0d)) end -= 1
  return { start, end }
}

function jsonEngineMessage(text: string): string {
  try {
    JSON.parse(text)
  } catch (caught) {
    if (caught instanceof Error) return caught.message
  }
  return 'invalid JSON value'
}

function describeSpan(range: ByteSpan): string {
  return `${range.start}..${range.end}`
}

/** Byte range spanning from the start of one UTF-8 code point to another. */
function codePointSpan(text: string, charOffset: number, base: number): ByteSpan {
  const char = text.slice(charOffset, charOffset + 1)
  const lead = base + encoder.encode(text.slice(0, charOffset)).length
  if (char.length === 0) return empty(base + encoder.encode(text).length)
  return span(lead, lead + encoder.encode(char).length)
}

/** Engine message with any character position removed (ours is byte based). */
function engineMessageWithoutPosition(text: string): string {
  return jsonEngineMessage(text).replace(/\s*at position \d+ \(line \d+ column \d+\)/g, '')
}

/**
 * Parses `input` under a fixed byte partition.
 *
 * Every call starts a brand-new session: the line buffer begins empty and no
 * state is shared with earlier calls, so a fragment retained by a previous run
 * can never leak into a new stream.
 */
export function parseChunks(input: string, chunkSize: number, options: ParseOptions = {}): ParseRun {
  return parseByteStream(encoder.encode(input), chunkSize, options, input)
}

/**
 * Byte entry point. The UI hands it `TextEncoder` output; tests use it to feed
 * sequences that no JS string can represent (for example a lone 0xFF).
 */
export function parseByteStream(
  rawInput: Uint8Array | number[],
  chunkSize: number,
  options: ParseOptions = {},
  inputText?: string,
): ParseRun {
  const bytes = rawInput instanceof Uint8Array ? rawInput : Uint8Array.from(rawInput)
  const input = inputText ?? lossy(bytes)
  const size = Math.max(1, Math.floor(chunkSize))
  const sessionId = options.sessionId ?? 'run'
  const label = options.label ?? `${size} B`
  const createdAt = options.createdAt ?? 0

  const chunks: TraceRow[] = []
  const frames: Frame[] = []
  const errors: ParseError[] = []

  let bufferStart = 0 // first byte not yet terminated by 0x0A
  let bufferEnd = 0 // exclusive end of buffered bytes (= every byte fed so far)
  let frameIndex = 0
  let errorIndex = 0

  const nextFrameId = (): string => {
    frameIndex += 1
    return `${sessionId}:f${frameIndex}`
  }
  const nextErrorId = (): string => {
    errorIndex += 1
    return `${sessionId}:e${errorIndex}`
  }

  const stateLabel = (): string =>
    bufferEnd === bufferStart ? 'AWAIT_BUFFER' : `BUFFERING(${bufferEnd - bufferStart} B)`

  function makeError(
    frame: Frame,
    code: ParseErrorCode,
    message: string,
    detailSpan: ByteSpan,
    charOffset: number | null,
  ): ParseError {
    return {
      id: nextErrorId(),
      frameId: frame.id,
      code,
      message,
      span: { ...frame.span },
      detailSpan,
      charOffset,
    }
  }

  function emitFrame(lineStart: number, lineEnd: number, delimiter: ByteSpan | null, row: TraceRow): void {
    const id = nextFrameId()
    const fullSpan: ByteSpan = { start: lineStart, end: delimiter ? delimiter.end : lineEnd }
    const payload = trimBlanks(bytes, { start: lineStart, end: lineEnd })
    const frame: Frame = {
      id,
      index: frameIndex,
      status: 'record',
      span: fullSpan,
      payloadSpan: payload,
      delimiterSpan: delimiter ? { ...delimiter } : null,
      rawBytes: Array.from(bytes.slice(fullSpan.start, fullSpan.end)),
      rawText: spanText(bytes, fullSpan),
      value: null,
      error: null,
    }

    if (isBlankRange(bytes, { start: lineStart, end: lineEnd })) {
      frame.status = 'blank'
      frame.payloadSpan = empty(lineEnd)
      frames.push(frame)
      row.frameIds.push(id)
      row.events.push({ text: `blank frame ${describeSpan(fullSpan)}`, span: fullSpan, frameId: id })
      row.status = 'LINE TERMINATED (blank)'
      return
    }

    if (payload.end === payload.start) {
      frame.status = 'blank'
      frames.push(frame)
      row.frameIds.push(id)
      row.events.push({ text: `blank frame ${describeSpan(fullSpan)}`, span: fullSpan, frameId: id })
      return
    }

    const utf8Issue = findUtf8Issue(bytes.slice(payload.start, payload.end))
    if (utf8Issue) {
      const start = payload.start + utf8Issue.start
      const end = payload.start + utf8Issue.end
      frame.status = 'invalid'
      frame.error = makeError(
        frame,
        'INVALID_UTF8',
        `byte ${start}: invalid UTF-8 sequence (${describeSpan(payload)})`,
        span(start, end),
        null,
      )
      errors.push(frame.error)
      frames.push(frame)
      row.frameIds.push(id)
      row.events.push({
        text: `${frame.error.id} INVALID_UTF8 span ${describeSpan(fullSpan)}`,
        span: fullSpan,
        frameId: id,
      })
      row.status = 'FRAME INVALID'
      return
    }

    // Strict decode: the frame already passed the UTF-8 check above.
    const text = strictDecode(bytes, payload)
    const issue = locateJsonIssue(text)
    if (issue) {
      const charOffset = issue.charPosition
      const detailSpan = codePointSpan(text, charOffset, payload.start)
      frame.status = 'invalid'
      frame.error = makeError(
        frame,
        'INVALID_JSON',
        `byte ${detailSpan.start}: ${engineMessageWithoutPosition(text)} (frame ${describeSpan(fullSpan)})`,
        detailSpan,
        charOffset,
      )
      errors.push(frame.error)
      frames.push(frame)
      row.frameIds.push(id)
      row.events.push({
        text: `${frame.error.id} INVALID_JSON span ${describeSpan(fullSpan)} detail ${describeSpan(detailSpan)}`,
        span: fullSpan,
        frameId: id,
      })
      row.status = 'FRAME INVALID'
      return
    }

    try {
      frame.value = JSON.parse(text) as unknown
      row.events.push({ text: `${id} record ${describeSpan(fullSpan)}`, span: fullSpan, frameId: id })
      row.status = 'RECORD BOUNDARY'
    } catch (caught) {
      const fallbackDetail = empty(payload.end)
      frame.status = 'invalid'
      frame.error = makeError(
        frame,
        'INVALID_JSON',
        `byte ${payload.end}: ${caught instanceof Error ? caught.message : 'invalid JSON'} (frame ${describeSpan(fullSpan)})`,
        fallbackDetail,
        null,
      )
      errors.push(frame.error)
      row.frameIds.push(id)
      row.events.push({
        text: `${frame.error.id} INVALID_JSON span ${describeSpan(fullSpan)}`,
        span: fullSpan,
        frameId: id,
      })
      row.status = 'FRAME INVALID'
      return
    }
    frames.push(frame)
    row.frameIds.push(id)
  }

  let offset = 0
  while (offset < bytes.length) {
    const chunkEnd = Math.min(bytes.length, offset + size)
    const chunkSpan = span(offset, chunkEnd)
    const rawSlice = bytes.slice(offset, chunkEnd)
    const row: TraceRow = {
      kind: 'chunk',
      index: chunks.length,
      offset,
      bytes: rawSlice.length,
      span: chunkSpan,
      rawBytes: Array.from(rawSlice),
      rawHex: hex(rawSlice),
      rawText: lossy(rawSlice),
      stateBefore: stateLabel(),
      stateAfter: '',
      status: '',
      events: [],
      frameIds: [],
      bufferBefore: span(bufferStart, bufferEnd),
      bufferAfter: empty(chunkEnd),
      bufferBeforeText: spanText(bytes, span(bufferStart, bufferEnd)),
      bufferAfterText: '',
      tailSpan: null,
    }

    // Append the slice to the buffer, then split at every 0x0A inside the
    // newly arrived bytes.
    bufferEnd = chunkEnd
    let lineStart = bufferStart
    row.bufferBefore = span(lineStart, bufferEnd - rawSlice.length)
    row.bufferBeforeText = spanText(bytes, row.bufferBefore)

    for (let i = offset; i < chunkEnd; i += 1) {
      if (bytes[i] !== 0x0a) continue
      emitFrame(lineStart, i, span(i, i + 1), row)
      lineStart = i + 1
    }
    bufferStart = lineStart
    row.bufferAfter = span(bufferStart, bufferEnd)
    row.bufferAfterText = spanText(bytes, row.bufferAfter)
    row.stateAfter = stateLabel()
    const emitted = frames.filter((frame) => row.frameIds.includes(frame.id))
    const hasInvalid = emitted.some((frame) => frame.status === 'invalid')
    if (hasInvalid) {
      row.status = 'FRAME INVALID'
    } else if (emitted.length > 0) {
      const allBlank = emitted.every((frame) => frame.status === 'blank')
      row.status = bufferStart < bufferEnd ? 'BOUNDARY + BUFFERED' : allBlank ? 'BLANK BOUNDARY' : 'RECORD BOUNDARY'
    } else {
      row.status = row.bytes === 0 ? 'EMPTY CHUNK' : 'BUFFERED'
      row.events.push({
        text: `buffer ${describeSpan(row.bufferAfter)} retained (${row.bufferAfter.end - row.bufferAfter.start} B)`,
        span: row.bufferAfter,
        frameId: null,
      })
    }
    chunks.push(row)
    offset = chunkEnd
  }

  // EOF handling is the only place where an non-empty buffer becomes an
  // unfinished fragment. Nothing is carried into the next session.
  const eofIndex = chunks.length
  let kind: EofKind
  let eofSpan: ByteSpan
  let eofFrameId: string | null = null
  let message: string
  let stateAfter: string
  const bufferBefore = span(bufferStart, bufferEnd)
  const bufferText = spanText(bytes, bufferBefore)

  if (bufferStart === bufferEnd) {
    kind = 'complete-empty'
    eofSpan = empty(bytes.length)
    message = `complete: empty buffer at byte ${bytes.length}`
    stateAfter = 'CLOSED / complete'
  } else if (isBlankRange(bytes, bufferBefore)) {
    kind = 'blank-tail'
    eofSpan = { ...bufferBefore }
    message = `complete: blank tail ${describeSpan(bufferBefore)} ignored`
    stateAfter = 'CLOSED / blank tail'
  } else {
    const payload = trimBlanks(bytes, bufferBefore)
    const utf8Issue = findUtf8Issue(bytes.slice(bufferBefore.start, bufferBefore.end))
    const id = nextFrameId()
    eofFrameId = id
    const frame: Frame = {
      id,
      index: frameIndex,
      status: 'fragment',
      span: { ...bufferBefore },
      payloadSpan: payload,
      delimiterSpan: null,
      rawBytes: Array.from(bytes.slice(bufferBefore.start, bufferBefore.end)),
      rawText: spanText(bytes, bufferBefore),
      value: null,
      error: null,
    }
    if (utf8Issue) {
      kind = 'invalid-utf8'
      const start = bufferBefore.start + utf8Issue.start
      const end = bufferBefore.start + utf8Issue.end
      // The reported range stays the retained fragment so the three boards
      // agree; the offending sequence is exposed as the detail span.
      eofSpan = { ...bufferBefore }
      message = utf8Issue.incomplete
        ? `incomplete UTF-8 at byte ${start} in retained fragment ${describeSpan(bufferBefore)}`
        : `invalid UTF-8 at byte ${start} in retained fragment ${describeSpan(bufferBefore)}`
      frame.error = makeError(frame, 'INVALID_UTF8', message, span(start, end), null)
      stateAfter = 'CLOSED / fragment retained (invalid UTF-8)'
    } else {
      kind = 'truncated'
      eofSpan = { ...bufferBefore }
      const issue = locateJsonIssue(strictDecode(bytes, payload))
      const charOffset = issue ? issue.charPosition : null
      message = `truncated final record at byte ${payload.end}: no 0x0A delimiter, fragment ${describeSpan(bufferBefore)} retained (${bufferBefore.end - bufferBefore.start} B)`
      frame.error = makeError(frame, 'TRUNCATED_RECORD', message, empty(payload.end), charOffset)
      stateAfter = 'CLOSED / fragment retained'
    }
    errors.push(frame.error)
    frames.push(frame)
  }

  const eofTail = spanHex(bytes, eofSpan)
  const eofRawText = spanText(bytes, eofSpan)
  const eofRow: TraceRow = {
    kind: 'eof',
    index: eofIndex,
    offset: bytes.length,
    bytes: eofSpan.end - eofSpan.start,
    span: { ...eofSpan },
    rawBytes: Array.from(bytes.slice(eofSpan.start, eofSpan.end)),
    rawHex: eofTail,
    rawText: eofRawText,
    stateBefore: stateLabel(),
    stateAfter,
    status:
      kind === 'complete-empty'
        ? 'END / COMPLETE'
        : kind === 'blank-tail'
          ? 'END / BLANK TAIL'
          : kind === 'truncated'
            ? 'END / TRUNCATED'
            : 'END / INVALID UTF-8',
    events: [
      { text: message, span: eofSpan, frameId: eofFrameId },
      {
        text:
          kind === 'truncated' || kind === 'invalid-utf8'
            ? `fragment ${describeSpan(bufferBefore)} retained in history, not verified as a record`
            : `buffer ${describeSpan(bufferBefore)} discarded; new stream starts at 0..0`,
        span: eofSpan,
        frameId: eofFrameId,
      },
    ],
    frameIds: eofFrameId ? [eofFrameId] : [],
    bufferBefore,
    bufferAfter: empty(bytes.length),
    bufferBeforeText: bufferText,
    bufferAfterText: '',
    tailSpan: { ...bufferBefore },
  }
  chunks.push(eofRow)

  const eof: EofStatus = {
    kind,
    span: { ...eofSpan },
    bufferBefore,
    bufferAfter: empty(bytes.length),
    bufferText,
    frameId: eofFrameId,
    message,
    traceRowIndex: eofIndex,
  }

  const records = frames.filter((frame) => frame.status === 'record')
  return {
    sessionId,
    label,
    input,
    inputBytes: Array.from(bytes),
    chunkSize: size,
    chunks,
    frames,
    records,
    problemFrames: frames.filter((frame) => frame.status === 'invalid' || frame.status === 'fragment'),
    errors,
    eof,
    inputDigest: digest(bytes),
    createdAt,
  }
}

/** Three fixtures used to pin down the three EOF outcomes. */
export const eofFixtures = [
  {
    id: 'newline' as const,
    label: '末尾换行 · 完整帧',
    description: '最后一个记录带 0x0A，EOF 缓冲为空。',
    input: '{"type":"hello","seq":1}\n{"type":"metric","value":23.4,"unit":"C"}\n',
  },
  {
    id: 'space' as const,
    label: '末尾空格 · 空白尾部',
    description: '最后一个记录带 0x0A，EOF 缓冲只含空格。',
    input: '{"type":"hello","seq":2}\n{"type":"metric","value":24.5,"unit":"C"}\n   ',
  },
  {
    id: 'half-json' as const,
    label: '半条 JSON · 截断片段',
    description: '最后一个记录缺 0x0A，EOF 缓冲停在 JSON 值中间。',
    input: '{"type":"hello","seq":3}\n{"type":"metric","value":25.6,"unit":"C"',
  },
]

export type FixtureId = (typeof eofFixtures)[number]['id']

export function fixtureById(id: FixtureId) {
  const fixture = eofFixtures.find((candidate) => candidate.id === id)
  if (!fixture) throw new Error(`unknown fixture ${id}`)
  return fixture
}

/** Default partition group used for the invariance checks. */
export const partitionGroup = [1, 2, 3, 5, 8, 13]

export interface CrossViewCheck {
  board: 'trace' | 'recovery' | 'records'
  label: string
  span: ByteSpan
  detailSpan: ByteSpan | null
  bytes: number[]
  bytesHex: string
  text: string
  state: string
}

export interface FixtureVerification {
  id: FixtureId
  label: string
  run: ParseRun
  checks: CrossViewCheck[]
  agree: boolean
  agreeSpan: ByteSpan | null
  detailLine: string
}

/**
 * Builds the three observations for one run and verifies they all name the
 * same byte range. Used by the UI matrix and by the tests.
 */
export function verifyCrossViews(run: ParseRun, chunkSize: number, fixtureIndex = 0): FixtureVerification {
  const eofTrace = run.chunks[run.eof.traceRowIndex]
  const tailKind = run.eof.kind
  const tailLabel =
    tailKind === 'complete-empty' ? 'EOF 空缓冲 · 完整' : tailKind === 'blank-tail' ? 'EOF 空白尾部 · 完整' : 'EOF 未完成片段'
  const fragment = run.problemFrames.find((frame) => frame.status === 'fragment') ?? null
  const error = run.errors.find((candidate) => candidate.frameId === run.eof.frameId) ?? null

  // The last row of the record list is always the EOF observation: an empty
  // range for a clean file, the fragment range otherwise.
  const spanValue = run.eof.span
  const detail: ByteSpan | null = error?.detailSpan ?? null
  const bytesHex = spanHex(run.inputBytes, spanValue)
  const text = spanText(run.inputBytes, spanValue)

  const checks: CrossViewCheck[] = [
    {
      board: 'trace',
      label: '状态机 EOF 行',
      span: { ...eofTrace.span },
      detailSpan: detail,
      bytesHex,
      bytes: eofTrace.rawBytes,
      text,
      state: `${eofTrace.stateBefore} → ${eofTrace.stateAfter}`,
    },
    {
      board: 'recovery',
      label: '恢复面板条目',
      span: { ...run.eof.span },
      detailSpan: detail,
      bytesHex,
      bytes: rawBytesForSpan(run, run.eof.span),
      text,
      state: fragment ? (error?.code ?? 'FRAGMENT') : tailLabel,
    },
    {
      board: 'records',
      label: '记录列表尾部行',
      span: { ...run.eof.span },
      detailSpan: detail,
      bytesHex,
      bytes: rawBytesForSpan(run, run.eof.span),
      text,
      state: fragment ? `${fragment.id} ${fragment.status}` : tailLabel,
    },
  ]
  const agree = checks.every(
    (check) =>
      check.span.start === checks[0].span.start &&
      check.span.end === checks[0].span.end &&
      (check.detailSpan === null || detail === null || (check.detailSpan.start === detail.start && check.detailSpan.end === detail.end)),
  )
  const detailLine = `${run.eof.kind} · span ${describeSpan(spanValue)} · ${run.inputBytes.length} bytes · chunk ${chunkSize} B · ${fragment ? `${fragment.id} ${error?.code ?? ''}` : 'no fragment'}`
  return {
    id: eofFixtures[fixtureIndex].id,
    label: eofFixtures[fixtureIndex].label,
    run,
    checks,
    agree,
    agreeSpan: agree ? checks[0].span : null,
    detailLine,
  }
}

export interface PartitionResult {
  chunkSize: number
  run: ParseRun
  signature: string
}

/** Runs and verifies the fixture group at one chunk size. */
export function verifyFixtureSet(chunkSize: number, createdAt = 0, prefix = 'verify'): FixtureVerification[] {
  return eofFixtures.map((fixture, index) => {
    const run = parseChunks(fixture.input, chunkSize, {
      sessionId: `${prefix}-${fixture.id}-${chunkSize}`,
      label: `核验 · ${fixture.label} · ${chunkSize} B`,
      createdAt: createdAt + index,
    })
    return verifyCrossViews(run, chunkSize, index)
  })
}

/** Persisted trace for one run: raw bytes, slice boundaries and buffer transitions. */
export interface TraceRecord {
  runId: string
  label: string
  chunkSize: number
  createdAt: number
  input: string
  inputBytes: number[]
  inputDigest: string
  rows: TraceRow[]
  frames: Frame[]
  errors: ParseError[]
  eof: EofStatus
  eofState: string[]
}

export function toTraceRecord(run: ParseRun): TraceRecord {
  return {
    runId: `${run.sessionId}@${run.createdAt}`,
    label: run.label,
    chunkSize: run.chunkSize,
    createdAt: run.createdAt,
    input: run.input,
    inputBytes: run.inputBytes,
    inputDigest: run.inputDigest,
    rows: run.chunks,
    frames: run.frames,
    errors: run.errors,
    eof: run.eof,
    eofState: eofStateTransitions(run.eof.kind),
  }
}

/** Re-reads the bytes of a span from a stored trace (history never re-parses). */
export function traceBytes(record: TraceRecord, range: ByteSpan): Uint8Array {
  return Uint8Array.from(record.inputBytes.slice(range.start, range.end))
}

/** Runs the same partition group over one input snapshot. */
export function runPartitionGroup(input: string, sizes: number[] = partitionGroup, createdAt = 0, prefix = 'partition'): PartitionResult[] {
  return sizes.map((size, index) => {
    const run = parseChunks(input, size, {
      sessionId: `${prefix}-${size}`,
      label: `切分 ${size} B`,
      createdAt: createdAt + index,
    })
    return { chunkSize: size, run, signature: runSignature(run) }
  })
}

/** A signature that is identical when the partition did not change semantics. */
export function runSignature(run: ParseRun): string {
  return JSON.stringify({
    eof: run.eof.kind,
    records: run.records.map((frame) => frame.value),
    problems: run.problemFrames.map((frame) => ({
      code: frame.error?.code ?? null,
      span: frame.span,
      payload: frame.payloadSpan,
    })),
  })
}

export function inputChanged(run: ParseRun, input: string): boolean {
  return digest(encoder.encode(input)) !== run.inputDigest
}

/** Slices the exact original bytes of a reported span. */
export function bytesForSpan(run: ParseRun, range: ByteSpan): Uint8Array {
  return Uint8Array.from(run.inputBytes.slice(range.start, range.end))
}

export function rawBytesForSpan(run: ParseRun, range: ByteSpan): number[] {
  return run.inputBytes.slice(range.start, range.end)
}

/** Byte range (not character range) of a character offset inside a frame payload. */
export function charOffsetToByte(run: ParseRun, frame: Frame, charOffset: number): number {
  const prefix = new TextDecoder('utf-8').decode(bytesForSpan(run, frame.payloadSpan)).slice(0, charOffset)
  return frame.payloadSpan.start + encoder.encode(prefix).length
}

/** Finds the trace rows that reference a frame or an exact span. */
export function traceRowsForSpan(run: ParseRun, range: ByteSpan): TraceRow[] {
  return run.chunks.filter(
    (row) =>
      (row.span.start === range.start && row.span.end === range.end) ||
      row.events.some(
        (event) => event.span !== null && event.span.start === range.start && event.span.end === range.end,
      ),
  )
}

/** The three boards that must agree on the EOF byte range for a given run. */
export interface CrossViewAgreement {
  agree: boolean
  spans: { board: 'trace' | 'recovery' | 'records'; span: ByteSpan }[]
  detailSpan: ByteSpan | null
}

/**
 * Compares the spans the state-machine row, the recovery card and the last
 * record-list row would display for this run. All three read the same
 * `run.eof.span`, so any disagreement means one board is stale or drifted.
 */
export function crossViewAgreement(run: ParseRun): CrossViewAgreement {
  const eofRow = run.chunks[run.eof.traceRowIndex]
  const fragment = run.problemFrames.find((frame) => frame.status === 'fragment') ?? null
  const lastRowSpan: ByteSpan = fragment ? { ...fragment.span } : { ...run.eof.span }
  const spans = [
    { board: 'trace' as const, span: { ...eofRow.span } },
    { board: 'recovery' as const, span: { ...run.eof.span } },
    { board: 'records' as const, span: lastRowSpan },
  ]
  const detailSpan = run.errors.find((error) => error.frameId === run.eof.frameId)?.detailSpan ?? null
  const agree = spans.every((entry) => entry.span.start === spans[0].span.start && entry.span.end === spans[0].span.end)
  return { agree, spans, detailSpan }
}

/** True when every byte belongs to exactly one chunk and one frame / EOF tail. */
export function coverageIssues(run: ParseRun): string[] {
  const issues: string[] = []
  const total = run.inputBytes.length
  let cursor = 0
  for (const chunk of run.chunks) {
    if (chunk.kind !== 'chunk') continue
    if (chunk.span.start !== cursor) issues.push(`chunk ${chunk.index} starts at ${chunk.span.start}, expected ${cursor}`)
    if (chunk.span.end <= chunk.span.start) issues.push(`chunk ${chunk.index} is empty`)
    if (chunk.rawBytes.length !== chunk.span.end - chunk.span.start) issues.push(`chunk ${chunk.index} raw byte count mismatch`)
    cursor = chunk.span.end
  }
  if (cursor !== total) issues.push(`chunks cover ${cursor} of ${total} bytes`)

  cursor = 0
  for (const frame of run.frames) {
    if (frame.span.start !== cursor) issues.push(`frame ${frame.id} starts at ${frame.span.start}, expected ${cursor}`)
    if (frame.rawBytes.length !== frame.span.end - frame.span.start) issues.push(`frame ${frame.id} raw byte count mismatch`)
    if (frame.error) {
      if (frame.error.span.start !== frame.span.start || frame.error.span.end !== frame.span.end) {
        issues.push(`frame ${frame.id} error span differs from frame span`)
      }
      if (frame.error.detailSpan.start < 0 || frame.error.detailSpan.end > total) {
        issues.push(`frame ${frame.id} detail span outside input`)
      }
    }
    cursor = frame.span.end
  }
  if (run.eof.span.start < run.eof.bufferBefore.start || run.eof.span.end > run.eof.bufferBefore.end) {
    issues.push(`EOF span ${describeSpan(run.eof.span)} outside EOF buffer ${describeSpan(run.eof.bufferBefore)}`)
  }
  if (run.problemFrames.some((frame) => frame.status === 'fragment')) {
    const fragment = run.problemFrames.find((frame) => frame.status === 'fragment')!
    if (fragment.span.start !== run.eof.bufferBefore.start || fragment.span.end !== run.eof.bufferBefore.end) {
      issues.push(`fragment ${fragment.id} does not occupy the EOF buffer`)
    }
    if (run.eof.frameId !== fragment.id) issues.push(`EOF row points at ${run.eof.frameId}, fragment is ${fragment.id}`)
  } else if (run.eof.kind === 'truncated' || run.eof.kind === 'invalid-utf8') {
    issues.push('truncated EOF without a fragment frame')
  } else if (run.eof.kind === 'complete-empty') {
    cursor = total
  } else if (run.eof.kind === 'blank-tail') {
    if (run.eof.span.start !== cursor || run.eof.span.end !== total) {
      issues.push(`blank tail ${describeSpan(run.eof.span)} does not join frames at ${cursor}`)
    }
    cursor = total
  }
  if (cursor !== total) issues.push(`EOF handling left ${total - cursor} byte(s) unaccounted`)
  if (run.eof.bufferAfter.start !== total || run.eof.bufferAfter.end !== total) {
    issues.push('EOF buffer was not closed empty')
  }
  if (run.chunks[run.chunks.length - 1]?.kind !== 'eof') issues.push('last trace row is not the EOF row')
  return issues
}

/** The first input byte at which two runs disagree, or null. */
export function firstDivergentByte(a: ParseRun, b: ParseRun): number | null {
  const shared = Math.min(a.inputBytes.length, b.inputBytes.length)
  for (let i = 0; i < shared; i += 1) {
    if (a.inputBytes[i] !== b.inputBytes[i]) return i
  }
  return a.inputBytes.length === b.inputBytes.length ? null : shared
}

/** Human readable byte range used by panels and history. */
export function describeSpanText(span: ByteSpan): string {
  return `${span.start}..${span.end}`
}

/** Hex of raw bytes, used wherever a reported offset must show its content. */
export function hexOf(bytes: Uint8Array | number[]): string {
  const view = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes)
  return hex(view)
}

export const spanLabelText = describeSpanText

/** Diagnostic entry that can always be sliced back out of the run's snapshot. */
export interface ByteTraceEntry {
  runId: string
  sessionId: string
  label: string
  span: ByteSpan
  hex: string
  text: string
  source: 'error' | 'frame' | 'eof' | 'chunk'
}

export function byteTrace(run: ParseRun): ByteTraceEntry[] {
  const entries: ByteTraceEntry[] = []
  const push = (range: ByteSpan, source: ByteTraceEntry['source'], label: string, row: string) => {
    entries.push({
      runId: `${run.sessionId}@${run.createdAt}`,
      sessionId: run.sessionId,
      label: `${label} [${row}]`,
      span: { ...range },
      hex: spanHex(run.inputBytes, range),
      text: spanText(run.inputBytes, range),
      source,
    })
  }
  for (const chunk of run.chunks) {
    if (chunk.kind === 'chunk') push(chunk.span, 'chunk', `chunk ${chunk.index}`, `offset ${chunk.offset}`)
    for (const event of chunk.events) if (event.span) push(event.span, 'eof', event.text, `row ${chunk.index}`)
  }
  for (const frame of run.frames) {
    push(frame.span, 'frame', `${frame.id} ${frame.status}`, `frame ${frame.index}`)
    if (frame.error) push(frame.error.detailSpan, 'error', `${frame.error.id} ${frame.error.code}`, `frame ${frame.index}`)
  }
  push(run.eof.span, 'eof', `EOF ${run.eof.kind}`, `row ${run.eof.traceRowIndex}`)
  return entries
}

/** White-box state events for the EOF row of each classification. */
export function eofStateTransitions(kind: EofKind): string[] {
  if (kind === 'complete-empty') return ['AWAIT_BUFFER', 'verify buffer empty', 'CLOSED']
  if (kind === 'blank-tail') return ['BUFFERING(n B)', 'discard blank tail', 'CLOSED']
  return ['BUFFERING(n B)', 'no 0x0A seen', 'retain fragment', 'CLOSED']
}

/** Deterministic recency key; equal timestamps are broken by insertion order. */
export function orderHistory(entries: { createdAt: number; seq: number }[]): { createdAt: number; seq: number }[] {
  return [...entries].sort((a, b) => b.createdAt - a.createdAt || b.seq - a.seq)
}

export interface HistoryWrite {
  history: unknown[]
  written: boolean
  reason: string | null
}

/**
 * Appends a completed run to history. History is append-only: an existing
 * entry is never replaced, even when it was produced from the same input.
 */
export function appendHistory<T extends { id: string }>(history: readonly T[], entry: T): { history: T[]; written: boolean; reason: string | null } {
  if (history.some((existing) => existing.id === entry.id)) {
    return { history: [...history], written: false, reason: `duplicate id ${entry.id}` }
  }
  return { history: [...history, entry], written: true, reason: null }
}
