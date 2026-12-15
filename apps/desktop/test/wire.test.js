import assert from 'node:assert/strict'
import test from 'node:test'
import { encodeEvent } from '../backend-dist/protocol.js'
import { decodeRecord, encodeRequest, numberBytes, pageNumber } from '../src/wire.ts'

const text = (value) => Buffer.from(value)
test('UI and backend agree on Unicode paths and record boundaries', () => {
  const fields = [
    '/store',
    '',
    '',
    'C:\\My files\\日本語.zip',
    'app',
    '1',
    '/tmp/save file.zip',
    '0',
    '25',
  ]
  const request = Buffer.from(encodeRequest(text('publish'), fields.map(text)))
    .toString('ascii')
    .split('\n')
  assert.equal(request.shift(), 'publish')
  assert.deepEqual(
    request.map((value) => Buffer.from(value, 'hex').toString()),
    fields,
  )
  const line = encodeEvent({
    kind: 'artifact',
    name: 'app',
    version: '1',
    filename: '日本語.zip',
    size: 1048576,
    sha256: 'a'.repeat(64),
  }).trimEnd()
  const record = decodeRecord(text(line))
  assert.ok(record)
  assert.equal(Buffer.from(record.kind).toString(), 'artifact')
  assert.deepEqual(
    record.fields.map((value) => Buffer.from(value).toString()),
    ['app', '1', '日本語.zip', '1048576', 'a'.repeat(64)],
  )
})

test('UI rejects malformed records and paginates exact decimal offsets', () => {
  for (const line of ['error\t0', 'error\tzz', 'state', 'x'.repeat(4097)])
    assert.equal(decodeRecord(text(line)), null)
  for (const value of [0, 1, 25, 999975, 1000000]) {
    assert.equal(Buffer.from(numberBytes(value)).toString(), String(value))
    assert.equal(pageNumber(numberBytes(value)), value)
  }
})
