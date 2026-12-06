import { strict as assert } from 'node:assert'
import test from 'node:test'
import { isAllowedOrigin, parseAllowedOrigins } from '../assistant-proxy/src/cors.ts'
import { COMPACT_ROUTE, type Env, handleRequest, RESPONSES_ROUTE } from '../assistant-proxy/src/proxy.ts'
import { OPENAI_COMPACT_URL, OPENAI_RESPONSES_URL } from '../assistant-proxy/src/openai.ts'

const SITE = 'https://earth-connect.pages.dev'
const URL_BASE = 'https://proxy.example.workers.dev'

const env: Env = {
  OPENAI_API_KEY: 'sk-test-secret',
  OPENAI_MODEL: 'test-model',
  ALLOWED_MODELS: 'test-model,gpt-6.1-terra,gpt-6-luna',
  REASONING_EFFORT: 'high',
  MAX_OUTPUT_TOKENS: '1000',
  MAX_BODY_BYTES: '2048',
  ALLOWED_ORIGINS: `${SITE},http://localhost:5173`,
}

const minimalBody = { input: [{ role: 'user', content: 'hola' }], stream: true, service_tier: 'default' }

type Call = { url: string; init: RequestInit; body: Record<string, unknown> }

function fakeUpstream(respond: () => Response = () => Response.json({ id: 'resp_1' })) {
  const calls: Call[] = []
  const upstream: typeof fetch = async (input, init = {}) => {
    calls.push({ url: String(input), init, body: JSON.parse(String(init.body)) })
    return respond()
  }
  return { calls, upstream }
}

function post(body: unknown, headers: Record<string, string> = {}) {
  return new Request(`${URL_BASE}${RESPONSES_ROUTE}`, {
    method: 'POST',
    headers: { origin: SITE, 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

async function errorOf(response: Response) {
  return ((await response.json()) as { error: { code: string; message: string } }).error
}

test('origins: exact entries and one-level wildcard subdomains only', () => {
  const allowed = parseAllowedOrigins(' https://earth-connect.pages.dev , https://*.earth-connect.pages.dev,')
  assert.deepEqual(allowed, ['https://earth-connect.pages.dev', 'https://*.earth-connect.pages.dev'])
  assert.equal(isAllowedOrigin('https://earth-connect.pages.dev', allowed), true)
  assert.equal(isAllowedOrigin('https://feature-x.earth-connect.pages.dev', allowed), true)
  assert.equal(isAllowedOrigin('https://a.b.earth-connect.pages.dev', allowed), false)
  assert.equal(isAllowedOrigin('https://evil-earth-connect.pages.dev', allowed), false)
  assert.equal(isAllowedOrigin('http://earth-connect.pages.dev', allowed), false)
  assert.equal(isAllowedOrigin(null, allowed), false)
})

test('preflight from an allowed origin is answered without credentials', async () => {
  const { calls, upstream } = fakeUpstream()
  const response = await handleRequest(
    new Request(`${URL_BASE}${RESPONSES_ROUTE}`, { method: 'OPTIONS', headers: { origin: SITE } }),
    env,
    upstream,
  )
  assert.equal(response.status, 204)
  assert.equal(response.headers.get('access-control-allow-origin'), SITE)
  assert.equal(response.headers.get('access-control-allow-methods'), 'POST, OPTIONS')
  assert.equal(response.headers.get('access-control-allow-headers'), 'content-type')
  assert.equal(response.headers.get('access-control-allow-credentials'), null)
  assert.equal(calls.length, 0)
})

test('requests from other origins, or with no origin, are refused before reaching OpenAI', async () => {
  const { calls, upstream } = fakeUpstream()
  for (const origin of ['https://evil.example', undefined]) {
    const request = new Request(`${URL_BASE}${RESPONSES_ROUTE}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) },
      body: JSON.stringify(minimalBody),
    })
    const response = await handleRequest(request, env, upstream)
    assert.equal(response.status, 403)
    assert.equal(response.headers.get('access-control-allow-origin'), null)
  }
  assert.equal(calls.length, 0)
})

test('forwards to OpenAI with the secret key and the model, cap and storage the proxy decides', async () => {
  const { calls, upstream } = fakeUpstream()
  const tools = [{ type: 'function', name: 'run_shader', description: 'Run', parameters: { type: 'object' } }]
  const response = await handleRequest(post({ ...minimalBody, instructions: 'Be brief.', tools }), env, upstream)
  assert.equal(response.status, 200)
  assert.equal(calls.length, 1)
  const [call] = calls
  assert.equal(call.url, OPENAI_RESPONSES_URL)
  assert.equal(new Headers(call.init.headers).get('authorization'), 'Bearer sk-test-secret')
  assert.deepEqual(call.body, {
    ...minimalBody,
    instructions: 'Be brief.',
    tools,
    model: 'test-model',
    max_output_tokens: 1000,
    store: false,
    reasoning: { effort: 'high' },
  })
})

test('requires service_tier and accepts allowlisted models, reasoning efforts, and service tiers', async () => {
  const { calls, upstream } = fakeUpstream()
  const missingTier = await handleRequest(post({ input: [{ role: 'user', content: 'hola' }] }), env, upstream)
  assert.equal(missingTier.status, 400)
  assert.match((await errorOf(missingTier)).message, /"service_tier" is required/)

  for (const [model, reasoning, service_tier] of [
    ['test-model', { effort: 'low' }, 'default'],
    ['gpt-6.1-terra', { effort: 'medium' }, 'fast'],
    ['gpt-6-luna', { effort: 'xhigh' }, 'default'],
    ['gpt-6-luna', { effort: 'max' }, 'fast'],
  ] as const) {
    const response = await handleRequest(
      post({ model, input: [{ role: 'user', content: 'hola' }], reasoning, service_tier }),
      env,
      upstream,
    )
    assert.equal(response.status, 200)
    assert.equal(calls.at(-1)?.body.model, model)
    assert.deepEqual(calls.at(-1)?.body.reasoning, reasoning)
    assert.equal(calls.at(-1)?.body.service_tier, service_tier)
  }
})

test('streams the upstream answer through with CORS headers and without upstream cookies', async () => {
  const events = ['event: response.output_text.delta\ndata: {"delta":"Ho"}\n\n', 'data: {"delta":"la"}\n\n']
  const { upstream } = fakeUpstream(() => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const event of events) controller.enqueue(new TextEncoder().encode(event))
        controller.close()
      },
    })
    return new Response(stream, {
      headers: { 'content-type': 'text/event-stream', 'set-cookie': '__cf_bm=abc', 'x-request-id': 'req_42' },
    })
  })
  const response = await handleRequest(post(minimalBody), env, upstream)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'text/event-stream')
  assert.equal(response.headers.get('access-control-allow-origin'), SITE)
  assert.equal(response.headers.get('x-request-id'), 'req_42')
  assert.equal(response.headers.get('set-cookie'), null)
  assert.equal(await response.text(), events.join(''))
})

test('refuses fields and content the chat does not need', async () => {
  const { calls, upstream } = fakeUpstream()
  const cases: [unknown, RegExp][] = [
    [{ ...minimalBody, model: 'gpt-6.2-astra' }, /"model": must be one of/],
    [{ ...minimalBody, tools: [{ type: 'web_search' }] }, /tools\[0\] must be a function tool/],
    [{ ...minimalBody, tools: [{ type: 'mcp', server_url: 'https://x' }] }, /must be a function tool/],
    [
      { ...minimalBody, tools: [{ type: 'function', name: 'x', parameters: {}, extra: 1 }] },
      /unsupported field "extra"/,
    ],
    [
      { input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'https://x/y.png' }] }] },
      /unsupported content type "input_image"/,
    ],
    [{ input: [{ type: 'file_search_call' }] }, /unsupported type "file_search_call"/],
    [{ ...minimalBody, include: ['file_search_call.results'] }, /"include"/],
    [{ ...minimalBody, reasoning: { effort: 'none' } }, /"reasoning": effort must be one of/],
    [{ ...minimalBody, reasoning: { effort: 'high', summary: 'auto' } }, /"reasoning": has unsupported field/],
    [{ ...minimalBody, service_tier: 'ultrafast' }, /"service_tier": must be one of/],
    [{ ...minimalBody, service_tier: 'priority' }, /"service_tier": must be one of/],
    [{ ...minimalBody, stream: 'yes' }, /"stream": must be a boolean/],
    [{ stream: true }, /"input" is required/],
    [{ input: [] }, /non-empty/],
    [[minimalBody], /JSON object/],
  ]
  for (const [body, message] of cases) {
    const response = await handleRequest(post(body), env, upstream)
    assert.equal(response.status, 400, JSON.stringify(body))
    const error = await errorOf(response)
    assert.equal(error.code, 'invalid_request')
    assert.match(error.message, message)
    assert.equal(response.headers.get('access-control-allow-origin'), SITE, 'errors stay readable by the chat')
  }
  assert.equal(calls.length, 0)
})

test('accepts the items a tool loop sends back: function calls, their outputs and reasoning', async () => {
  const { calls, upstream } = fakeUpstream()
  const input = [
    { role: 'user', content: 'Find Jezero analogues' },
    { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'opaque' },
    { type: 'function_call', call_id: 'call_1', name: 'run_shader', arguments: '{"fileId":"a"}' },
    { type: 'function_call_output', call_id: 'call_1', output: '{"ok":true}' },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] },
  ]
  const response = await handleRequest(
    post({
      input,
      include: ['reasoning.encrypted_content'],
      tool_choice: 'auto',
      parallel_tool_calls: false,
      service_tier: 'fast',
    }),
    env,
    upstream,
  )
  assert.equal(response.status, 200)
  assert.deepEqual(calls[0].body.input, input)
})

test('bodies over the limit are refused, with or without Content-Length', async () => {
  const { calls, upstream } = fakeUpstream()
  const big = JSON.stringify({ input: 'x'.repeat(4096) })
  const declared = await handleRequest(post(big), env, upstream)
  assert.equal(declared.status, 413)
  const chunked = new Request(`${URL_BASE}${RESPONSES_ROUTE}`, {
    method: 'POST',
    headers: { origin: SITE, 'content-type': 'application/json' },
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(big))
        controller.close()
      },
    }),
    duplex: 'half',
  } as RequestInit)
  const streamed = await handleRequest(chunked, env, upstream)
  assert.equal(streamed.status, 413)
  assert.equal(calls.length, 0)
})

test('malformed requests get clear errors', async () => {
  const { upstream } = fakeUpstream()
  const notJson = await handleRequest(post('{not json'), env, upstream)
  assert.equal(notJson.status, 400)
  assert.equal((await errorOf(notJson)).code, 'invalid_json')

  const text = await handleRequest(post(minimalBody, { 'content-type': 'text/plain' }), env, upstream)
  assert.equal(text.status, 415)

  const get = await handleRequest(
    new Request(`${URL_BASE}${RESPONSES_ROUTE}`, { headers: { origin: SITE } }),
    env,
    upstream,
  )
  assert.equal(get.status, 405)
  assert.equal(get.headers.get('allow'), 'POST, OPTIONS')

  const other = await handleRequest(
    new Request(`${URL_BASE}/v1/chat/completions`, { method: 'POST', headers: { origin: SITE } }),
    env,
    upstream,
  )
  assert.equal(other.status, 404)
})

test('the rate limiter is keyed by client IP and answers 429 when exceeded', async () => {
  const { calls, upstream } = fakeUpstream()
  const keys: string[] = []
  const limited: Env = {
    ...env,
    RATE_LIMITER: {
      async limit({ key }) {
        keys.push(key)
        return { success: false }
      },
    },
  }
  const response = await handleRequest(post(minimalBody, { 'cf-connecting-ip': '203.0.113.7' }), limited, upstream)
  assert.equal(response.status, 429)
  assert.equal(response.headers.get('retry-after'), '60')
  assert.deepEqual(keys, ['203.0.113.7'])
  assert.equal(calls.length, 0)
})

test('a missing key or model is a configuration error, not a call to OpenAI', async () => {
  const { calls, upstream } = fakeUpstream()
  for (const missing of ['OPENAI_API_KEY', 'OPENAI_MODEL'] as const) {
    const response = await handleRequest(post(minimalBody), { ...env, [missing]: undefined }, upstream)
    assert.equal(response.status, 500)
    assert.equal((await errorOf(response)).code, 'proxy_misconfigured')
  }
  assert.equal(calls.length, 0)
})

test('a rejected key never reaches the chat; other upstream errors pass through', async () => {
  const leaky = fakeUpstream(() =>
    Response.json({ error: { message: 'Incorrect API key provided: sk-tes****cret' } }, { status: 401 }),
  )
  const rejected = await handleRequest(post(minimalBody), env, leaky.upstream)
  assert.equal(rejected.status, 502)
  const body = await rejected.text()
  assert.equal(body.includes('sk-'), false)
  assert.match(body, /upstream_auth_failed/)

  const invalid = fakeUpstream(() =>
    Response.json({ error: { message: 'Invalid schema for function' } }, { status: 400 }),
  )
  const passed = await handleRequest(post(minimalBody), env, invalid.upstream)
  assert.equal(passed.status, 400)
  assert.match(await passed.text(), /Invalid schema/)
})

test('an unreachable provider becomes a 502', async () => {
  const response = await handleRequest(post(minimalBody), env, async () => {
    throw new TypeError('network down')
  })
  assert.equal(response.status, 502)
  assert.equal((await errorOf(response)).code, 'upstream_unreachable')
})

test('forwards /v1/responses/compact with the proxy model and accepts compaction items on both routes', async () => {
  const { calls, upstream } = fakeUpstream(() =>
    Response.json({
      object: 'response.compaction',
      output: [{ type: 'compaction', encrypted_content: 'opaque-compact' }],
    }),
  )
  const compactReq = new Request(`${URL_BASE}${COMPACT_ROUTE}`, {
    method: 'POST',
    headers: { origin: SITE, 'content-type': 'application/json' },
    body: JSON.stringify({
      instructions: 'Be brief.',
      input: [
        { role: 'user', content: 'first' },
        { type: 'compaction', encrypted_content: 'prev-compact' },
      ],
    }),
  })
  const compacted = await handleRequest(compactReq, env, upstream)
  assert.equal(compacted.status, 200)
  assert.equal(calls[0].url, OPENAI_COMPACT_URL)
  assert.deepEqual(calls[0].body, {
    model: 'test-model',
    instructions: 'Be brief.',
    input: [
      { role: 'user', content: 'first' },
      { type: 'compaction', encrypted_content: 'prev-compact' },
    ],
  })

  const rejected = await handleRequest(
    new Request(`${URL_BASE}${COMPACT_ROUTE}`, {
      method: 'POST',
      headers: { origin: SITE, 'content-type': 'application/json' },
      body: JSON.stringify({ input: [{ role: 'user', content: 'x' }], stream: true }),
    }),
    env,
    upstream,
  )
  assert.equal(rejected.status, 400)
  assert.match((await errorOf(rejected)).message, /"stream" is not accepted/)

  const followup = await handleRequest(
    post({
      input: [
        { type: 'compaction', encrypted_content: 'opaque-compact' },
        { role: 'user', content: 'next' },
      ],
      stream: true,
      service_tier: 'fast',
    }),
    env,
    upstream,
  )
  assert.equal(followup.status, 200)
  assert.equal(calls[1].url, OPENAI_RESPONSES_URL)
})
