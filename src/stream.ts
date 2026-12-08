import { parseChunks } from './domain.ts'

export interface BufferState {
  buffer: string
  frames: string[]
}

/** Reference state machine that mirrors the byte parser's EOF rules. */
export function emptyState(): BufferState {
  return { buffer: '', frames: [] }
}

export function feed(state: BufferState, chunk: string): BufferState {
  const frames = [...state.frames]
  const lines = (state.buffer + chunk).split('\n')
  const buffer = lines.pop() ?? ''
  for (const line of lines) frames.push(line)
  return { buffer, frames }
}

export interface Settled {
  complete: boolean
  buffer: string
  fragments: string[]
  blankTail: string | null
}

/** EOF rule: empty -> complete, blanks -> ignored tail, anything else -> fragment. */
export function settle(state: BufferState): Settled {
  if (state.buffer === '') return { complete: true, buffer: '', fragments: [], blankTail: null }
  if (/^[ \t\r]*$/.test(state.buffer)) {
    return { complete: true, buffer: '', fragments: [], blankTail: state.buffer }
  }
  return { complete: false, buffer: state.buffer, fragments: [state.buffer], blankTail: null }
}

/** Feed all chunks then settle. A fresh state is created for every call. */
export function runReference(input: string, chunkSize: number): Settled {
  const encoder = new TextEncoder()
  const bytes = encoder.encode(input)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let state = emptyState()
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    state = feed(state, decoder.decode(bytes.slice(offset, Math.min(bytes.length, offset + chunkSize)), { stream: true }))
  }
  state = feed(state, decoder.decode())
  return settle(state)
}

export interface StreamParser {
  buffer: string
  session: number
  feed: (chunk: string) => string[]
  end: () => Settled
  /** Opens a new stream. The buffer is explicitly reset, never inherited. */
  restart: () => void
}

export function createStreamParser(): StreamParser {
  let state = emptyState()
  let session = 0
  return {
    get buffer() {
      return state.buffer
    },
    get session() {
      return session
    },
    feed(chunk: string): string[] {
      const before = state.frames.length
      state = feed(state, chunk)
      return state.frames.slice(before)
    },
    end(): Settled {
      return settle(state)
    },
    restart(): void {
      state = emptyState()
      session += 1
    },
  }
}

/** Convenience used by tests: parse bytes and report the decoded payloads. */
export function plainRecords(input: string, chunkSize: number): unknown[] {
  const encoder = new TextEncoder()
  const bytes = encoder.encode(input)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let buffer = ''
  const out: unknown[] = []
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    buffer += decoder.decode(bytes.slice(offset, Math.min(bytes.length, offset + chunkSize)), { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) if (line.trim()) out.push(JSON.parse(line))
  }
  return out
}

// Re-export to make accidental drift easy to spot in one import.
export const parserUnderTest = parseChunks
