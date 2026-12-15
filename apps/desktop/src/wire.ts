export type Operation =
  | "status"
  | "create"
  | "join"
  | "open"
  | "close"
  | "refresh"
  | "trust"
  | "untrust"
  | "publish"
  | "fetch"
  | "mirror"
  | "seed_start"
  | "seed_stop"
  | "choose_store"
  | "choose_source"
  | "choose_destination"
  | "history"
  | "retry"
  | "preferences"
  | "diagnostics"
  | "backup"
  | "restore"
  | "cleanup_preview"
  | "cleanup"
  | "update_check"
  | "update_stage"

export function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) return false
  }
  return true
}

export function splitBytes(input: Uint8Array, delimiter: number): Uint8Array[] {
  const parts: Uint8Array[] = []
  let start = 0
  for (let index = 0; index < input.length; index++) {
    if (input[index] === delimiter) {
      parts.push(input.slice(start, index))
      start = index + 1
    }
  }
  parts.push(input.slice(start))
  return parts
}

export function joinBytes(parts: readonly Uint8Array[], delimiter: number): Uint8Array {
  let length = parts.length > 0 ? parts.length - 1 : 0
  for (const part of parts) length += part.length
  const output = new Uint8Array(length)
  let offset = 0
  for (let index = 0; index < parts.length; index++) {
    if (index > 0) {
      output[offset] = delimiter
      offset += 1
    }
    output.set(parts[index], offset)
    offset += parts[index].length
  }
  return output
}

export function hexBytes(input: Uint8Array): Uint8Array {
  const output = new Uint8Array(input.length * 2)
  for (let index = 0; index < input.length; index++) {
    const high = input[index] >> 4
    const low = input[index] & 15
    output[index * 2] = high < 10 ? high + 48 : high + 87
    output[index * 2 + 1] = low < 10 ? low + 48 : low + 87
  }
  return output
}

function hexDigit(byte: number): number {
  if (byte >= 48 && byte <= 57) return byte - 48
  if (byte >= 97 && byte <= 102) return byte - 87
  return -1
}

export function unhexBytes(input: Uint8Array): Uint8Array | null {
  if (input.length % 2 !== 0 || input.length > 8192) return null
  const output = new Uint8Array(input.length >> 1)
  for (let index = 0; index < output.length; index++) {
    const high = hexDigit(input[index * 2])
    const low = hexDigit(input[index * 2 + 1])
    if (high < 0 || low < 0) return null
    output[index] = high * 16 + low
  }
  return output
}

export function numberBytes(value: number): Uint8Array {
  const powers = [1000000, 100000, 10000, 1000, 100, 10, 1]
  const output = new Uint8Array(7)
  let remaining = value
  for (let index = 0; index < powers.length; index++) {
    let digit = 0
    while (remaining >= powers[index] && digit < 9) {
      remaining -= powers[index]
      digit += 1
    }
    output[index] = digit + 48
  }
  let start = 0
  while (start < 6 && output[start] === 48) start += 1
  return output.slice(start)
}

export function pageNumber(bytes: Uint8Array): number {
  if (bytes.length > 7) return 0
  let value = 0
  for (const byte of bytes) {
    if (byte < 48 || byte > 57) return 0
    value = value * 10 + byte - 48
  }
  // biome-ignore lint/complexity/useMathMinMax: Explicit bounds let the Native SDK prove integer ranges.
  return value <= 1000000 ? value : 1000000
}

export function encodeRequest(operation: Uint8Array, fields: readonly Uint8Array[]): Uint8Array {
  return joinBytes([operation, ...fields.map(hexBytes)], 10)
}

export interface WireRecord {
  readonly kind: Uint8Array
  readonly fields: readonly Uint8Array[]
}

export function decodeRecord(line: Uint8Array): WireRecord | null {
  if (line.length > 4096) return null
  const parts = splitBytes(line, 9)
  if (parts.length < 2) return null
  const fields: Uint8Array[] = []
  for (let index = 1; index < parts.length; index++) {
    const decoded = unhexBytes(parts[index])
    if (decoded === null) return null
    fields.push(decoded)
  }
  return { kind: parts[0], fields }
}
