import { corsHeaders, isAllowedOrigin, parseAllowedOrigins, preflightHeaders } from './cors.ts'
import {
  buildCompactBody,
  buildResponsesBody,
  forwardToOpenAI,
  OPENAI_COMPACT_URL,
  OPENAI_RESPONSES_URL,
} from './openai.ts'

/**
 * Earth Connect assistant proxy: keeps the model provider's API key off the frontend (RNF-14) and forwards the
 * chat's calls to the OpenAI Responses API, streaming the answer back unchanged.
 */

type RateLimit = { limit(options: { key: string }): Promise<{ success: boolean }> }

export type Env = {
  OPENAI_API_KEY?: string
  OPENAI_MODEL?: string
  ALLOWED_MODELS?: string
  REASONING_EFFORT?: string
  MAX_OUTPUT_TOKENS?: string
  MAX_BODY_BYTES?: string
  ALLOWED_ORIGINS?: string
  RATE_LIMITER?: RateLimit
}

export const RESPONSES_ROUTE = '/v1/responses'
export const COMPACT_ROUTE = '/v1/responses/compact'
const DEFAULT_MAX_BODY_BYTES = 512 * 1024
const DEFAULT_MAX_OUTPUT_TOKENS = 4096

class BodyTooLarge extends Error {}

function parseAllowedModels(list: string | undefined): string[] {
  return (list ?? '')
    .split(',')
    .map(model => model.trim())
    .filter(Boolean)
}

function positiveInteger(value: string | undefined, fallback: number) {
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback
}

function failure(status: number, code: string, message: string, headers: Record<string, string> = {}) {
  return Response.json({ error: { code, message } }, { status, headers: { 'cache-control': 'no-store', ...headers } })
}

/** Read the body without trusting Content-Length, stopping as soon as it passes the limit. */
async function readLimitedText(request: Request, maxBytes: number) {
  if (Number(request.headers.get('content-length') ?? 0) > maxBytes) throw new BodyTooLarge()
  if (!request.body) return ''
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxBytes) {
      await reader.cancel()
      throw new BodyTooLarge()
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(bytes)
}

async function readJson(request: Request, maxBytes: number, cors: Record<string, string>) {
  const type = request.headers.get('content-type') ?? ''
  if (!/^application\/json\b/i.test(type)) {
    return { response: failure(415, 'unsupported_media_type', 'Send the request as application/json.', cors) }
  }
  try {
    return { value: JSON.parse(await readLimitedText(request, maxBytes)) as unknown }
  } catch (error) {
    if (error instanceof BodyTooLarge) {
      return { response: failure(413, 'payload_too_large', `The request is larger than ${maxBytes} bytes.`, cors) }
    }
    return { response: failure(400, 'invalid_json', 'The request body is not valid JSON.', cors) }
  }
}

/** Pass the upstream answer through as a stream, keeping only headers that are safe and useful to the chat. */
function relay(upstream: Response, cors: Record<string, string>) {
  // OpenAI's message for a rejected key quotes part of it; the chat only needs to know the proxy is misconfigured.
  if (upstream.status === 401 || upstream.status === 403) {
    void upstream.body?.cancel()
    return failure(502, 'upstream_auth_failed', "The model provider rejected the proxy's API key.", cors)
  }
  const headers: Record<string, string> = {
    ...cors,
    'content-type': upstream.headers.get('content-type') ?? 'application/json',
    'cache-control': 'no-store',
  }
  const requestId = upstream.headers.get('x-request-id')
  if (requestId) headers['x-request-id'] = requestId
  return new Response(upstream.body, { status: upstream.status, headers })
}

async function proxyOpenAI(
  pathname: typeof RESPONSES_ROUTE | typeof COMPACT_ROUTE,
  request: Request,
  env: Env,
  cors: Record<string, string>,
  upstreamFetch: typeof fetch,
) {
  if (!env.OPENAI_API_KEY || !env.OPENAI_MODEL) {
    return failure(500, 'proxy_misconfigured', 'The proxy has no API key or model configured.', cors)
  }
  if (env.RATE_LIMITER) {
    const key = request.headers.get('cf-connecting-ip') ?? 'unknown'
    const { success } = await env.RATE_LIMITER.limit({ key })
    if (!success)
      return failure(429, 'rate_limited', 'Too many requests. Try again in a minute.', { ...cors, 'retry-after': '60' })
  }
  const json = await readJson(request, positiveInteger(env.MAX_BODY_BYTES, DEFAULT_MAX_BODY_BYTES), cors)
  if (json.response) return json.response
  const isCompact = pathname === COMPACT_ROUTE
  const allowedModels = parseAllowedModels(env.ALLOWED_MODELS)
  const checked = isCompact
    ? buildCompactBody(json.value, { model: env.OPENAI_MODEL, allowedModels })
    : buildResponsesBody(json.value, {
        model: env.OPENAI_MODEL,
        allowedModels,
        maxOutputTokens: positiveInteger(env.MAX_OUTPUT_TOKENS, DEFAULT_MAX_OUTPUT_TOKENS),
        reasoningEffort: env.REASONING_EFFORT || undefined,
      })
  if (!checked.ok) return failure(400, 'invalid_request', checked.message, cors)
  const upstreamUrl = isCompact ? OPENAI_COMPACT_URL : OPENAI_RESPONSES_URL
  try {
    return relay(
      await forwardToOpenAI(checked.body, env.OPENAI_API_KEY, upstreamFetch, request.signal, upstreamUrl),
      cors,
    )
  } catch {
    return failure(502, 'upstream_unreachable', 'The model provider could not be reached.', cors)
  }
}

// Workers throw "Illegal invocation" if the global fetch is called detached from its receiver.
const globalFetch: typeof fetch = (input, init) => fetch(input, init)

export async function handleRequest(request: Request, env: Env, upstreamFetch: typeof fetch = globalFetch) {
  const origin = request.headers.get('origin')
  if (!isAllowedOrigin(origin, parseAllowedOrigins(env.ALLOWED_ORIGINS))) {
    return failure(403, 'origin_not_allowed', 'This origin may not use the assistant proxy.')
  }
  const cors = corsHeaders(origin)
  const { pathname } = new URL(request.url)
  if (pathname !== RESPONSES_ROUTE && pathname !== COMPACT_ROUTE) {
    return failure(404, 'not_found', 'Unknown route.', cors)
  }
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: preflightHeaders(origin) })
  if (request.method !== 'POST') {
    return failure(405, 'method_not_allowed', 'Use POST.', { ...cors, allow: 'POST, OPTIONS' })
  }
  return proxyOpenAI(pathname, request, env, cors, upstreamFetch)
}
