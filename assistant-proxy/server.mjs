import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import { handleRequest } from './src/proxy.ts'

const PORT = Number(process.env.PORT ?? 8080)
const RATE_LIMIT_MAX = Number(process.env.RATE_LIMIT_MAX ?? 120)
const RATE_LIMIT_WINDOW_MS = Number(process.env.RATE_LIMIT_WINDOW_MS ?? 60_000)

function createMemoryRateLimiter(limit, windowMs) {
  const buckets = new Map()
  return {
    async limit({ key }) {
      const now = Date.now()
      if (buckets.size > 4096) {
        for (const [k, entry] of buckets) {
          if (entry.resetAt <= now) buckets.delete(k)
        }
      }
      const existing = buckets.get(key)
      if (!existing || existing.resetAt <= now) {
        buckets.set(key, { count: 1, resetAt: now + windowMs })
        return { success: true }
      }
      existing.count += 1
      return { success: existing.count <= limit }
    },
  }
}

const rateLimiter = createMemoryRateLimiter(RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS)

function buildEnv() {
  return {
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    OPENAI_MODEL: process.env.OPENAI_MODEL,
    ALLOWED_MODELS: process.env.ALLOWED_MODELS,
    REASONING_EFFORT: process.env.REASONING_EFFORT,
    MAX_OUTPUT_TOKENS: process.env.MAX_OUTPUT_TOKENS,
    MAX_BODY_BYTES: process.env.MAX_BODY_BYTES,
    ALLOWED_ORIGINS: process.env.ALLOWED_ORIGINS,
    RATE_LIMITER: rateLimiter,
  }
}

function clientIp(req) {
  const flyIp = req.headers['fly-client-ip']
  if (typeof flyIp === 'string' && flyIp) return flyIp
  const forwarded = req.headers['x-forwarded-for']
  if (typeof forwarded === 'string' && forwarded) return forwarded.split(',')[0].trim()
  return req.socket.remoteAddress ?? 'unknown'
}

function toWebRequest(req, signal) {
  const headers = new Headers()
  for (const [name, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item)
    } else if (value !== undefined) {
      headers.set(name, value)
    }
  }
  if (!headers.has('cf-connecting-ip')) headers.set('cf-connecting-ip', clientIp(req))
  const method = req.method ?? 'GET'
  const url = `http://${req.headers.host ?? 'localhost'}${req.url ?? '/'}`
  const hasBody = method !== 'GET' && method !== 'HEAD'
  return new Request(url, {
    method,
    headers,
    signal,
    ...(hasBody ? { body: Readable.toWeb(req), duplex: 'half' } : {}),
  })
}

async function writeWebResponse(response, res) {
  const headers = {}
  response.headers.forEach((value, key) => {
    headers[key] = value
  })
  res.writeHead(response.status, headers)
  res.flushHeaders()
  if (!response.body) {
    res.end()
    return
  }
  const reader = response.body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!res.write(value)) {
        await new Promise(resolve => res.once('drain', resolve))
      }
    }
  } finally {
    reader.releaseLock()
    if (!res.writableEnded) res.end()
  }
}

const server = createServer(async (req, res) => {
  if (req.url === '/healthz' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' })
    res.end('ok')
    return
  }
  const controller = new AbortController()
  res.on('close', () => {
    if (!res.writableFinished) controller.abort()
  })
  try {
    const response = await handleRequest(toWebRequest(req, controller.signal), buildEnv())
    await writeWebResponse(response, res)
  } catch (error) {
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ error: { code: 'internal_error', message: 'Proxy failed.' } }))
    } else if (!res.writableEnded) {
      res.end()
    }
    if (!controller.signal.aborted) console.error('[assistant-proxy]', error)
  }
})

server.listen(PORT, '0.0.0.0', () => {
  console.log(`earth-connect-assistant listening on :${PORT}`)
})

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => process.exit(0))
  })
}
