import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, open, rename, stat } from 'node:fs/promises'
import { constants } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export function diagnosticDirectory() {
  const base = process.platform === 'darwin'
    ? join(homedir(), 'Library', 'Application Support')
    : process.platform === 'win32'
      ? (process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'))
      : (process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'))
  return join(base, 'deepseek-harness', 'plugins-data', 'ciallo-loop', 'traces')
}

/** Best-effort protection for common secrets; this is not a general DLP filter. */
export function redactDiagnostic(record) {
  let changes = 0
  const secretKey = /^(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret|authorization)$/i
  const visit = (value, depth = 0) => {
    if (depth > 32) { changes++; return '[REDACTED NESTING]' }
    if (typeof value === 'string') {
      // Conversation blocks may themselves contain JSON, including escaped JSON.
      // Decode for inspection only; never alter the actual model request.
      if (/^\s*[\[{"]/.test(value)) {
        try {
          const parsed = JSON.parse(value)
          const before = changes
          const safe = visit(parsed, depth + 1)
          if (changes !== before) return JSON.stringify(safe)
        } catch {}
      }
      const cleaned = value
        .replace(/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----/g, '[REDACTED PRIVATE KEY]')
        .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi, 'Bearer [REDACTED]')
        .replace(/\bsk-[A-Za-z0-9_-]{12,}/g, '[REDACTED]')
        .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret)\s*(?:\\?["'])?\s*[:=]\s*(?:\\?["'])?)[^\s,"'\\}]+/gi, '$1[REDACTED]')
        .replace(/data:image\/[^;,\s]+;base64,[A-Za-z0-9+/=]+/gi, '[REDACTED IMAGE DATA]')
      if (cleaned !== value) changes++
      return cleaned
    }
    if (Array.isArray(value)) return value.map(item => visit(item, depth + 1))
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => {
      if (secretKey.test(key)) { changes++; return [key, '[REDACTED]'] }
      return [key, visit(item, depth + 1)]
    }))
    return value
  }
  const result = visit(record)
  return { ...result, redacted: changes > 0 }
}

/** One serialized, permission-restricted JSONL journal per session, plus one backup. */
export function createDiagnosticWriter(directory = diagnosticDirectory(), maxBytes = 5 * 1024 * 1024) {
  const pending = new Map()
  return async (sessionId, record) => {
    const key = createHash('sha256').update(String(sessionId)).digest('hex')
    const file = join(directory, `${key}.jsonl`)
    const line = JSON.stringify(redactDiagnostic(record)) + '\n'
    if (Buffer.byteLength(line) > maxBytes) throw new Error('diagnostic record exceeds journal budget')
    const previous = pending.get(key) ?? Promise.resolve()
    const task = previous.catch(() => {}).then(async () => {
      await mkdir(directory, { recursive: true, mode: 0o700 })
      await chmod(directory, 0o700)
      let size = 0
      try { size = (await stat(file)).size } catch (error) { if (error.code !== 'ENOENT') throw error }
      if (size + Buffer.byteLength(line) > maxBytes) await rename(file, `${file}.previous`)
      const handle = await open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600)
      try {
        await handle.chmod(0o600)
        await handle.writeFile(line, 'utf8')
        await handle.sync()
      } finally { await handle.close() }
    })
    pending.set(key, task)
    try { await task } finally { if (pending.get(key) === task) pending.delete(key) }
  }
}

const appendDiagnostic = createDiagnosticWriter()

export function createTrace(options, enabled, writer = appendDiagnostic) {
  const identity = { version: 1, runId: randomUUID(), sessionId: options.sessionId, provider: options.provider, model: options.model }
  return {
    async record(stage, data) {
      if (enabled) await writer(options.sessionId, { ...identity, time: new Date().toISOString(), stage, ...data })
    },
  }
}
