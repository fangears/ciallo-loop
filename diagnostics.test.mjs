import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { createDiagnosticWriter, diagnosticDirectory, redactDiagnostic } from './diagnostics.js'

const key = id => createHash('sha256').update(id).digest('hex')
const rows = async file => (await readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line))

test('journal is outside source/profile, hashed per session, durable across writer instances', async () => {
  assert.match(diagnosticDirectory(), /deepseek-harness\/plugins-data\/ciallo-loop\/traces$/)
  const dir = join(await mkdtemp(join(tmpdir(), 'ciallo-diagnostics-')), 'traces')
  const writer = createDiagnosticWriter(dir)
  const id = '../../escape'
  await writer(id, { stage: 'start', original: '原始回复', sessionId: id })
  const restarted = createDiagnosticWriter(dir)
  await restarted(id, { stage: 'complete', final: '改写回复' })
  const file = join(dir, `${key(id)}.jsonl`)
  assert.deepEqual((await rows(file)).map(row => row.stage), ['start', 'complete'])
  assert.deepEqual(await readdir(dir), [`${key(id)}.jsonl`])
  if (process.platform !== 'win32') {
    assert.equal((await stat(file)).mode & 0o777, 0o600)
    assert.equal((await stat(dir)).mode & 0o777, 0o700)
  }
})

test('concurrent sessions and records remain separate valid JSONL', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ciallo-parallel-')), writer = createDiagnosticWriter(dir)
  await Promise.all(Array.from({ length: 24 }, (_, n) => writer(n % 2 ? 'a' : 'b', { n })))
  for (const id of ['a', 'b']) assert.equal((await rows(join(dir, `${key(id)}.jsonl`))).length, 12)
})

test('bounded journal rotates to one backup and recovers from rejected writes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ciallo-rotation-')), writer = createDiagnosticWriter(dir, 250)
  await assert.rejects(writer('a', { text: 'x'.repeat(300) }))
  for (let n = 0; n < 5; n++) await writer('a', { n, text: 'x'.repeat(80) })
  const file = join(dir, `${key('a')}.jsonl`)
  assert.equal((await rows(file)).at(-1).n, 4)
  assert.ok((await stat(file)).size <= 250)
  assert.ok((await stat(`${file}.previous`)).size <= 250)
  assert.equal((await readdir(dir)).length, 2)
})

test('obvious secrets and inline images are redacted with a marker, without mutating input', async () => {
  const record = { text: 'Bearer abc.def.ghi sk-1234567890123456 api_key=secretValue password:myPassword data:image/png;base64,QUJDRA==', nested: [{ text: 'plain' }] }
  const safe = redactDiagnostic(record)
  assert.equal(safe.redacted, true)
  assert.doesNotMatch(safe.text, /abc\.def|sk-123|secretValue|myPassword|QUJDRA/)
  assert.equal(safe.nested[0].text, 'plain')
  assert.match(record.text, /secretValue/)
  assert.equal(redactDiagnostic({ text: '没有敏感信息' }).redacted, false)
})

test('JSON-wrapped context, escaped assignments and PEM keys are redacted', () => {
  const secret = 'ordinary-private-value'
  for (const raw of [`api_key="${secret}"`, JSON.stringify({ api_key: secret }), `password='${secret}'`]) {
    for (let layers = 0; layers <= 3; layers++) {
      let text = raw
      for (let n = 0; n < layers; n++) text = JSON.stringify({ text })
      const result = redactDiagnostic({ context: { content: [{ type: 'text', text }] } })
      assert.equal(result.redacted, true)
      assert.ok(!JSON.stringify(result).includes(secret))
    }
  }
  const result = redactDiagnostic({ original: '-----BEGIN OPENSSH PRIVATE KEY-----\nPRIVATE_KEY_BYTES\n-----END OPENSSH PRIVATE KEY-----' })
  assert.equal(result.redacted, true)
  assert.ok(!JSON.stringify(result).includes('PRIVATE_KEY_BYTES'))
})

test('disk failures reject instead of pretending a trace was saved', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ciallo-failure-')), path = join(dir, 'not-a-directory')
  await writeFile(path, 'occupied')
  await assert.rejects(createDiagnosticWriter(path)('a', { stage: 'start' }))
})
