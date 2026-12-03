import { strict as assert } from 'node:assert'
import test from 'node:test'
import { createChatStore } from '../src/assistant/chat/chatStore.ts'
import { ModelError } from '../src/assistant/chat/modelClient.ts'
import { createOpenAIResponsesConversation } from '../src/assistant/chat/providers/openaiResponses.ts'
import { readServerSentEvents } from '../src/assistant/chat/sse.ts'
import { availableTools, buildInstructions } from '../src/assistant/chat/systemPrompt.ts'
import { createToolLoop } from '../src/assistant/chat/toolLoop.ts'
import type { AssistantToolHost } from '../src/assistant/tools/contract.ts'
import { sourceVersion } from '../src/assistant/tools/patch.ts'

const encoder = new TextEncoder()

function streamOf(chunks: readonly string[]) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
}

/** One Responses API stream, in the shape OpenAI sends it. */
function sse(events: readonly Record<string, unknown>[]) {
  return events.map(event => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join('')
}

const usage = {
  input_tokens: 120,
  input_tokens_details: { cached_tokens: 100 },
  output_tokens: 30,
  output_tokens_details: { reasoning_tokens: 10 },
}

function textReply(text: string, id = 'msg_1') {
  const message = { type: 'message', id, role: 'assistant', content: [{ type: 'output_text', text }] }
  return sse([
    { type: 'response.created', response: { id: 'resp' } },
    { type: 'response.output_item.added', item: { ...message, content: [] } },
    ...[...text].map(delta => ({ type: 'response.output_text.delta', item_id: id, delta })),
    { type: 'response.output_item.done', item: message },
    { type: 'response.completed', response: { usage } },
  ])
}

function toolReply(name: string, args: unknown, callId = 'call_1') {
  const reasoning = { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'opaque' }
  const call = { type: 'function_call', id: 'fc_1', call_id: callId, name, arguments: JSON.stringify(args) }
  return sse([
    { type: 'response.output_item.done', item: reasoning },
    { type: 'response.output_item.added', item: { ...call, arguments: '' } },
    { type: 'response.function_call_arguments.delta', delta: call.arguments },
    { type: 'response.output_item.done', item: call },
    { type: 'response.completed', response: { usage } },
  ])
}

type Sent = { url: string; init: RequestInit; body: Record<string, unknown> }

/** A proxy that answers each request with the next scripted body. */
function fakeProxy(replies: (string | Response)[]) {
  const sent: Sent[] = []
  const send: typeof fetch = async (input, init = {}) => {
    sent.push({ url: String(input), init, body: JSON.parse(String(init.body)) })
    const reply = replies.shift()
    if (reply === undefined) throw new Error('No scripted reply left')
    return typeof reply === 'string'
      ? new Response(streamOf([reply]), { headers: { 'content-type': 'text/event-stream' } })
      : reply
  }
  return { sent, send }
}

type FakeFile = { id: string; name: string; kind: 'shader' | 'helper'; closed: boolean; source: string }

function fakeHost(written: string[] = []) {
  const files: FakeFile[] = [
    { id: 'score', name: 'score.wgsl', kind: 'shader', closed: false, source: 'fn score() {}' },
  ]
  const host = {
    listFiles: () => files.map(file => ({ ...file })),
    readFile: (id: string) => files.find(file => file.id === id),
    writeFile(id: string, source: string) {
      written.push(id)
      const file = files.find(entry => entry.id === id)
      if (file) file.source = source
    },
    createFile(name: string, kind: 'shader' | 'helper', source: string) {
      const id = `created-${files.length}`
      files.push({ id, name, kind, closed: false, source })
      return { id }
    },
  } as unknown as AssistantToolHost
  return host
}

test('a multi-byte character split between chunks is decoded intact', async () => {
  const bytes = encoder.encode('data: ¿Marte? ñ\n\n')
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes.slice(0, 7))
      controller.enqueue(bytes.slice(7))
      controller.close()
    },
  })
  const events = []
  for await (const event of readServerSentEvents(body)) events.push(event.data)
  assert.deepEqual(events, ['¿Marte? ñ'])
})

test('server-sent events split across chunks, with CRLF and multi-line data, are reassembled', async () => {
  const body = streamOf([
    'event: a\r',
    '\ndata: {"x":',
    '1}\r\n\r\n: comment\n\nevent: b\ndata: one\ndata: two\n\n',
    'data: last',
  ])
  const events = []
  for await (const event of readServerSentEvents(body)) events.push(event)
  assert.deepEqual(events, [
    { event: 'a', data: '{"x":1}' },
    { event: 'b', data: 'one\ntwo' },
    { event: 'message', data: 'last' },
  ])
})

test('the provider sends the whole conversation with function tools and streams the text', async () => {
  const { sent, send } = fakeProxy([textReply('Hola')])
  const conversation = createOpenAIResponsesConversation({ url: 'http://proxy/v1/responses', fetch: send })
  conversation.addUserMessage('hi')
  const tools = [
    {
      name: 'run_shader',
      description: 'Run',
      parameters: { type: 'object', properties: {}, additionalProperties: false } as const,
    },
  ]
  const events = []
  for await (const event of conversation.stream({ instructions: 'Be brief.', tools }, new AbortController().signal)) {
    events.push(event)
  }
  assert.deepEqual(
    events.filter(event => event.type === 'text').map(event => event.delta),
    ['H', 'o', 'l', 'a'],
  )
  assert.deepEqual(events.at(-1), {
    type: 'done',
    toolCalls: [],
    usage: { inputTokens: 120, cachedInputTokens: 100, outputTokens: 30, reasoningTokens: 10 },
  })
  const [request] = sent
  assert.equal(request.url, 'http://proxy/v1/responses')
  assert.equal(request.init.credentials, 'omit')
  assert.deepEqual(request.body, {
    input: [{ role: 'user', content: 'hi' }],
    instructions: 'Be brief.',
    tools: [{ type: 'function', ...tools[0], strict: false }],
    stream: true,
    include: ['reasoning.encrypted_content'],
    parallel_tool_calls: false,
  })
  assert.equal('model' in request.body, false, 'the proxy chooses the model')
})

test('output items, reasoning included, go back unchanged; old long tool results are compacted', async () => {
  const { sent, send } = fakeProxy([toolReply('read_shader_files', {}), textReply('Done.'), textReply('Again.')])
  const conversation = createOpenAIResponsesConversation({ url: 'http://proxy', fetch: send })
  const signal = new AbortController().signal
  const request = { instructions: '', tools: [] }
  conversation.addUserMessage('read my files')
  for await (const event of conversation.stream(request, signal)) {
    if (event.type === 'done')
      assert.deepEqual(event.toolCalls, [{ callId: 'call_1', name: 'read_shader_files', arguments: '{}' }])
  }
  const longResult = JSON.stringify({ ok: true, data: { source: 'x'.repeat(2000) } })
  conversation.addToolResult('call_1', longResult)
  for await (const _ of conversation.stream(request, signal)) void _
  assert.deepEqual(
    (sent[1].body.input as { type?: string }[]).map(item => item.type ?? 'user'),
    ['user', 'reasoning', 'function_call', 'function_call_output'],
  )
  assert.equal((sent[1].body.input as { encrypted_content?: string }[])[1].encrypted_content, 'opaque')
  assert.equal((sent[1].body.input as { output?: string }[])[3].output, longResult)

  conversation.addUserMessage('and again')
  for await (const _ of conversation.stream(request, signal)) void _
  const third = sent[2].body.input as { type?: string; output?: string }[]
  assert.deepEqual(
    third.map(item => item.type ?? 'user'),
    ['user', 'reasoning', 'function_call', 'function_call_output', 'message', 'user'],
  )
  assert.match(String(third[3].output), /removed to save context/)
})

test('proxy errors, failed responses and cut streams become readable ModelErrors, leaving history unchanged', async () => {
  const cases: [string | Response, RegExp][] = [
    [
      Response.json(
        { error: { code: 'rate_limited', message: 'Too many requests. Try again in a minute.' } },
        { status: 429 },
      ),
      /Too many requests/,
    ],
    [new Response('oops', { status: 500 }), /status 500/],
    [sse([{ type: 'response.failed', response: { error: { message: 'Model overloaded' } } }]), /Model overloaded/],
    [
      sse([{ type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' } } }]),
      /output limit/,
    ],
    [sse([{ type: 'error', code: 'server_error', message: 'Upstream exploded' }]), /Upstream exploded/],
    [sse([{ type: 'response.output_text.delta', delta: 'Hal' }]), /closed before the reply finished/],
  ]
  for (const [reply, message] of cases) {
    const { sent, send } = fakeProxy([reply, textReply('ok')])
    const conversation = createOpenAIResponsesConversation({ url: 'http://proxy', fetch: send })
    conversation.addUserMessage('hi')
    await assert.rejects(
      async () => {
        for await (const _ of conversation.stream({ instructions: '', tools: [] }, new AbortController().signal)) void _
      },
      (error: unknown) => error instanceof ModelError && message.test(error.message),
    )
    for await (const _ of conversation.stream({ instructions: '', tools: [] }, new AbortController().signal)) void _
    assert.deepEqual(sent[1].body.input, [{ role: 'user', content: 'hi' }], 'a failed response adds nothing')
  }
})

test('an unreachable proxy says where it tried', async () => {
  const conversation = createOpenAIResponsesConversation({
    url: 'http://localhost:8787/v1/responses',
    fetch: async () => {
      throw new TypeError('fetch failed')
    },
  })
  conversation.addUserMessage('hi')
  await assert.rejects(async () => {
    for await (const _ of conversation.stream({ instructions: '', tools: [] }, new AbortController().signal)) void _
  }, /Couldn't reach the assistant service at http:\/\/localhost:8787/)
})

test('the loop runs the tool the model asks for, sends back its result and streams the final answer', async () => {
  const { sent, send } = fakeProxy([
    toolReply('read_shader_files', { fileIds: ['score'] }),
    textReply('Your file is empty.'),
  ])
  const host = fakeHost()
  const loop = createToolLoop({
    conversation: createOpenAIResponsesConversation({ url: 'http://proxy', fetch: send }),
    getHost: () => host,
  })
  const store = createChatStore(loop.respond)
  await store.send('What is in my file?')
  const reply = store.getSnapshot().messages[1]
  assert.equal(reply.role, 'assistant')
  if (reply.role !== 'assistant') return
  assert.equal(reply.status, 'done')
  assert.deepEqual(reply.parts, [
    { kind: 'tool', callId: 'call_1', name: 'read_shader_files', status: 'ok', detail: undefined },
    { kind: 'text', text: 'Your file is empty.' },
  ])
  const output = (sent[1].body.input as { type?: string; output?: string }[]).at(-1)
  assert.equal(output?.type, 'function_call_output')
  const result = JSON.parse(String(output?.output))
  assert.equal(result.ok, true)
  assert.equal(result.data.files[0].version, sourceVersion('fn score() {}'))
  assert.match(String(sent[0].body.instructions), /score\.wgsl \(id: score, shader\)/)
})

test('bad arguments and a missing workspace are reported to the model as tool errors', async () => {
  for (const [host, args, code] of [
    [fakeHost(), '{not json', 'INVALID_ARGUMENTS'],
    [null, '{}', 'ENGINE_NOT_READY'],
    [fakeHost(), '{"fileIds":"score"}', 'INVALID_ARGUMENTS'],
  ] as const) {
    const call = { type: 'function_call', id: 'fc', call_id: 'call_x', name: 'read_shader_files', arguments: args }
    const { sent, send } = fakeProxy([
      sse([
        { type: 'response.output_item.added', item: call },
        { type: 'response.output_item.done', item: call },
        { type: 'response.completed', response: {} },
      ]),
      textReply('Sorry.'),
    ])
    const loop = createToolLoop({
      conversation: createOpenAIResponsesConversation({ url: 'http://proxy', fetch: send }),
      getHost: () => host,
    })
    const store = createChatStore(loop.respond)
    await store.send('go')
    const result = JSON.parse(String((sent[1].body.input as { output?: string }[]).at(-1)?.output))
    assert.equal(result.error.code, code)
    const reply = store.getSnapshot().messages[1]
    assert.equal(reply.role === 'assistant' && reply.parts[0].kind === 'tool' && reply.parts[0].detail, code)
  }
})

test('stopping during a tool answers every pending call as cancelled, so the next message still works', async () => {
  const twoCalls = sse([
    ...['call_a', 'call_b'].map(callId => ({
      type: 'response.output_item.done',
      item: {
        type: 'function_call',
        id: `fc_${callId}`,
        call_id: callId,
        name: 'sample_planetary_point',
        arguments: '{"body":"mars","latitude":18,"longitude":77}',
      },
    })),
    { type: 'response.completed', response: {} },
  ])
  const { sent, send } = fakeProxy([twoCalls, textReply('Ok.')])
  let store = createChatStore()
  const host = {
    ...(fakeHost() as object),
    samplePoint: () => {
      store.stop()
      return new Promise(() => undefined)
    },
  } as unknown as AssistantToolHost
  const loop = createToolLoop({
    conversation: createOpenAIResponsesConversation({ url: 'http://proxy', fetch: send }),
    getHost: () => host,
  })
  store = createChatStore(loop.respond)
  await store.send('sample Jezero')
  await store.send('never mind')
  const outputs = (sent[1].body.input as { type?: string; call_id?: string; output?: string }[]).filter(
    item => item.type === 'function_call_output',
  )
  assert.deepEqual(
    outputs.map(item => [item.call_id, JSON.parse(String(item.output)).error.code]),
    [
      ['call_a', 'CANCELLED'],
      ['call_b', 'CANCELLED'],
    ],
  )
})

test('the loop gives up after the round limit with a clear error', async () => {
  const { send } = fakeProxy([toolReply('read_shader_files', {}, 'c1'), toolReply('read_shader_files', {}, 'c2')])
  const loop = createToolLoop({
    conversation: createOpenAIResponsesConversation({ url: 'http://proxy', fetch: send }),
    getHost: fakeHost,
    maxRounds: 2,
  })
  const store = createChatStore(loop.respond)
  await store.send('loop forever')
  const reply = store.getSnapshot().messages[1]
  assert.equal(reply.role === 'assistant' && reply.status, 'error')
  assert.match(reply.role === 'assistant' ? String(reply.error) : '', /after 2 tool rounds/)
})

test('clearing the chat also forgets the model history', async () => {
  const { sent, send } = fakeProxy([textReply('One.'), textReply('Two.')])
  const loop = createToolLoop({
    conversation: createOpenAIResponsesConversation({ url: 'http://proxy', fetch: send }),
    getHost: fakeHost,
  })
  const store = createChatStore()
  store.setResponder(loop.respond, loop.reset)
  await store.send('first')
  store.clear()
  await store.send('second')
  assert.deepEqual(sent[1].body.input, [{ role: 'user', content: 'second' }])
})

test('tools offered depend on what the workspace supports, and the reference is in the instructions', () => {
  const host = fakeHost()
  const names = availableTools(host).map(tool => tool.name)
  assert.equal(names.includes('get_wgsl_reference'), false)
  assert.equal(names.includes('rank_regions'), false, 'this host has no topSites')
  assert.equal(names.includes('compare_region'), false)
  assert.equal(names.includes('edit_shader'), true)
  const withSites = availableTools({ ...(host as object), topSites: () => [] } as unknown as AssistantToolHost)
  assert.equal(
    withSites.some(tool => tool.name === 'rank_regions'),
    true,
  )
  assert.match(buildInstructions(null), /still loading/)
  assert.match(buildInstructions(host), /EarthCell measurement fields/)
})

/** Resolve once the store's state matches. */
function waitFor(
  store: ReturnType<typeof createChatStore>,
  matches: (state: ReturnType<typeof store.getSnapshot>) => boolean,
) {
  return new Promise<void>(resolve => {
    let unsubscribe = () => {}
    const check = () => {
      if (!matches(store.getSnapshot())) return
      unsubscribe()
      resolve()
    }
    unsubscribe = store.subscribe(check)
    check()
  })
}

function awaitingTool(state: ReturnType<ReturnType<typeof createChatStore>['getSnapshot']>) {
  const reply = state.messages.at(-1)
  return reply?.role === 'assistant'
    ? reply.parts.find(part => part.kind === 'tool' && part.status === 'awaiting')
    : undefined
}

const editScore = (newText: string, baseVersion = sourceVersion('fn score() {}'), fileId = 'score') => ({
  fileId,
  baseVersion,
  edits: [{ oldText: 'fn score() {}', newText }],
})

function editLoop(replies: string[], written: string[]) {
  const { sent, send } = fakeProxy(replies)
  const loop = createToolLoop({
    conversation: createOpenAIResponsesConversation({ url: 'http://proxy', fetch: send }),
    getHost: (
      host => () =>
        host
    )(fakeHost(written)),
  })
  const store = createChatStore()
  store.setResponder(loop.respond, loop.reset)
  return { sent, store }
}

function lastToolOutput(sent: { body: Record<string, unknown> }[], index: number) {
  return JSON.parse(String((sent[index].body.input as { output?: string }[]).at(-1)?.output))
}

test('editing a user file waits for approval, then applies the edit', async () => {
  const written: string[] = []
  const { sent, store } = editLoop(
    [toolReply('edit_shader', editScore('fn score() { return 1.0; }')), textReply('Done.')],
    written,
  )
  const sending = store.send('make it return 1')
  await waitFor(store, state => Boolean(awaitingTool(state)))
  const part = awaitingTool(store.getSnapshot())
  assert.deepEqual(part?.kind === 'tool' && part.confirmation, {
    fileName: 'score.wgsl',
    edits: [{ oldText: 'fn score() {}', newText: 'fn score() { return 1.0; }' }],
  })
  assert.deepEqual(written, [], 'nothing is written before approval')
  store.answer('call_1', true)
  await sending
  assert.deepEqual(written, ['score'])
  assert.equal(lastToolOutput(sent, 1).ok, true)
})

test('a skipped edit is not applied and the model is told the user declined it', async () => {
  const written: string[] = []
  const { sent, store } = editLoop([toolReply('edit_shader', editScore('x')), textReply('Ok, I left it.')], written)
  const sending = store.send('change it')
  await waitFor(store, state => Boolean(awaitingTool(state)))
  store.answer('call_1', false)
  await sending
  assert.deepEqual(written, [])
  const output = lastToolOutput(sent, 1)
  assert.equal(output.error.code, 'CANCELLED')
  assert.match(output.error.message, /The user chose Skip: they did not want this edit to score\.wgsl/)
  const reply = store.getSnapshot().messages[1]
  assert.deepEqual(
    reply.role === 'assistant' && reply.parts[0].kind === 'tool' && [reply.parts[0].status, reply.parts[0].detail],
    ['cancelled', 'Skipped'],
  )
})

test('files the assistant created, and edits that would fail anyway, are not asked about', async () => {
  const written: string[] = []
  const created = 'fn score(cell: EarthCell) -> f32 { return 0.0; }'
  const { sent, store } = editLoop(
    [
      toolReply('create_shader', { name: 'mine.wgsl', source: created }, 'c1'),
      toolReply(
        'edit_shader',
        { fileId: 'created-1', baseVersion: sourceVersion(created), edits: [{ oldText: '0.0', newText: '0.5' }] },
        'c2',
      ),
      toolReply('edit_shader', editScore('x', '00000000'), 'c3'),
      textReply('Done.'),
    ],
    written,
  )
  let asked = false
  store.subscribe(() => {
    if (awaitingTool(store.getSnapshot())) asked = true
  })
  await store.send('make a new analysis')
  assert.equal(asked, false)
  assert.deepEqual(written, ['created-1'])
  assert.equal(lastToolOutput(sent, 2).ok, true)
  assert.equal(lastToolOutput(sent, 3).error.code, 'VERSION_CONFLICT')
})

test('stopping while an edit waits for approval cancels it and keeps the conversation usable', async () => {
  const written: string[] = []
  const { sent, store } = editLoop([toolReply('edit_shader', editScore('x')), textReply('Fine.')], written)
  const sending = store.send('change it')
  await waitFor(store, state => Boolean(awaitingTool(state)))
  store.stop()
  await sending
  await store.send('never mind')
  assert.deepEqual(written, [])
  const outputs = (sent[1].body.input as { type?: string; output?: string }[]).filter(
    item => item.type === 'function_call_output',
  )
  assert.match(JSON.parse(String(outputs[0].output)).error.message, /stopped the reply/)
})
