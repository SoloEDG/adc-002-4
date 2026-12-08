/**
 * Byte-accurate JSON syntax error locator.
 *
 * JSON.parse() reports character positions on some engines and only a quoted
 * snippet on others (and for some errors it reports no position at all). This
 * scanner re-walks the payload and returns the character index of the first
 * offending character. `null` means the scanner accepted the payload.
 */

export interface JsonIssue {
  charPosition: number
}

class Failure {
  pos: number

  constructor(pos: number) {
    this.pos = pos
  }
}

export function locateJsonIssue(text: string): JsonIssue | null {
  const n = text.length
  let i = 0
  const fail = (pos?: number): never => {
    throw new Failure(pos ?? i)
  }
  const ws = () => {
    while (i < n && (text[i] === ' ' || text[i] === '\t' || text[i] === '\n' || text[i] === '\r')) i += 1
  }
  const literal = (word: string) => {
    if (text.slice(i, i + word.length) !== word) fail(i)
    i += word.length
  }
  const parseString = () => {
    i += 1 // opening quote
    while (i < n) {
      const ch = text[i]
      if (ch === '"') {
        i += 1
        return
      }
      if (ch === '\\') {
        const escape = text[i + 1]
        if (escape === undefined) fail(n)
        if ('"\\/bfnrt'.includes(escape)) {
          i += 2
          continue
        }
        if (escape === 'u') {
          for (let k = 2; k <= 5; k += 1) {
            const hex = text[i + k]
            if (hex === undefined) fail(n)
            if (!/[0-9a-fA-F]/.test(hex)) fail(i + k)
          }
          i += 6
          continue
        }
        fail(i + 1) // offending escape character
      }
      if (ch.charCodeAt(0) < 0x20) fail(i) // raw control character
      i += 1
    }
    fail(n) // unterminated string
  }
  const parseNumber = () => {
    const rest = text.slice(i)
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(rest)
    if (!match || match[0].length === 0) fail(i)
    i += match![0].length
    if (i < n && /[0-9]/.test(text[i])) fail(i)
  }
  const parseValue = (): void => {
    ws()
    if (i >= n) fail(n)
    const ch = text[i]
    if (ch === '{') {
      i += 1
      ws()
      if (text[i] === '}') {
        i += 1
        return
      }
      while (true) {
        ws()
        if (text[i] !== '"') fail(i)
        parseString()
        ws()
        if (text[i] !== ':') fail(i)
        i += 1
        parseValue()
        ws()
        if (text[i] === ',') {
          i += 1
          continue
        }
        if (text[i] === '}') {
          i += 1
          return
        }
        fail(i)
      }
    }
    if (ch === '[') {
      i += 1
      ws()
      if (text[i] === ']') {
        i += 1
        return
      }
      while (true) {
        parseValue()
        ws()
        if (text[i] === ',') {
          i += 1
          continue
        }
        if (text[i] === ']') {
          i += 1
          return
        }
        fail(i)
      }
    }
    if (ch === '"') {
      parseString()
      return
    }
    if (ch === 't') return literal('true')
    if (ch === 'f') return literal('false')
    if (ch === 'n') return literal('null')
    if (ch === '-' || (ch >= '0' && ch <= '9')) return parseNumber()
    fail(i)
  }
  try {
    ws()
    if (i >= n) fail(n)
    parseValue()
    ws()
    if (i < n) fail(i)
    return null
  } catch (caught) {
    if (caught instanceof Failure) return { charPosition: caught.pos }
    throw caught
  }
}
