export interface Utf8Issue {
  /** First byte of the offending or incomplete sequence. */
  start: number
  /** Exclusive end of the offending bytes. */
  end: number
  /** True when the data simply ends in the middle of a valid prefix. */
  incomplete: boolean
}

/**
 * Walks UTF-8 bytes and reports the first invalid sequence, or an incomplete
 * sequence at the very end. Returns null when the input is valid UTF-8.
 */
export function findUtf8Issue(bytes: Uint8Array): Utf8Issue | null {
  let i = 0
  while (i < bytes.length) {
    const b0 = bytes[i]
    if (b0 <= 0x7f) {
      i += 1
      continue
    }
    let need: number
    let lo = 0x80
    let hi = 0xbf
    if (b0 >= 0xc2 && b0 <= 0xdf) {
      need = 1
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      need = 2
      if (b0 === 0xe0) lo = 0xa0
      if (b0 === 0xed) hi = 0x9f
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      need = 3
      if (b0 === 0xf0) lo = 0x90
      if (b0 === 0xf4) hi = 0x8f
    } else {
      return { start: i, end: i + 1, incomplete: false }
    }
    if (i + need >= bytes.length) {
      return { start: i, end: bytes.length, incomplete: true }
    }
    for (let k = 1; k <= need; k += 1) {
      const b = bytes[i + k]
      const low = k === 1 ? lo : 0x80
      const high = k === 1 ? hi : 0xbf
      if (b < low || b > high) {
        return { start: i, end: i + k + 1, incomplete: false }
      }
    }
    i += need + 1
  }
  return null
}
