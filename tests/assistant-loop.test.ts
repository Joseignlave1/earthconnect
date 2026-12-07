import { strict as assert } from 'node:assert'
import test from 'node:test'
import { attachChatPersistence, type ChatStorage, type PersistedChat } from '../src/assistant/chat/chatPersistence.ts'
import { createChatStore } from '../src/assistant/chat/chatStore.ts'
import { ModelError } from '../src/assistant/chat/modelClient.ts'
import { createOpenAIResponsesConversation } from '../src/assistant/chat/providers/openaiResponses.ts'
import { readServerSentEvents } from '../src/assistant/chat/sse.ts'
import { availableTools, buildInstructions } from '../src/assistant/chat/systemPrompt.ts'
import { createToolLoop } from '../src/assistant/chat/toolLoop.ts'
import type { AssistantToolHost } from '../src/assistant/tools/contract.ts'
import { sourceVersion } from '../src/assistant/tools/patch.ts'
import {
  encoder,
  streamOf,
  sse,
  textReply,
  toolReply,
  fakeProxy,
  fakeHost,
  waitFor,
  awaitingTool,
} from './assistant-fixtures.ts'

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
    model: 'gpt-6.2-sol',
    input: [{ role: 'user', content: 'hi' }],
    instructions: 'Be brief.',
    tools: [{ type: 'function', ...tools[0], strict: false }],
    stream: true,
    include: ['reasoning.encrypted_content'],
    parallel_tool_calls: true,
    reasoning: { effort: 'high' },
    service_tier: 'default',
  })
})

test('the provider forwards custom model, reasoning effort, and service tier from the chat store', async () => {
  const { sent, send } = fakeProxy([textReply('Ok')])
  const store = createChatStore()
  const loop = createToolLoop({
    conversation: createOpenAIResponsesConversation({ url: 'http://proxy/v1/responses', fetch: send }),
    getHost: () => null,
    buildRequest: () => ({ instructions: 'Test', tools: [] }),
  })
  store.setResponder(loop.respond, loop.reset, loop.compact)
  assert.equal(store.getSnapshot().model, 'gpt-6.2-sol')
  assert.equal(store.getSnapshot().reasoningEffort, 'high')
  assert.equal(store.getSnapshot().serviceTier, 'default')

  store.setModel('gpt-6.1-terra')
  store.setReasoningEffort('max')
  store.setServiceTier('fast')
  await store.send('hello')
  assert.equal(sent[0].body.model, 'gpt-6.1-terra')
  assert.deepEqual(sent[0].body.reasoning, { effort: 'max' })
  assert.equal(sent[0].body.service_tier, 'fast')

  store.clear()
  assert.equal(store.getSnapshot().model, 'gpt-6.1-terra')
  assert.equal(store.getSnapshot().reasoningEffort, 'max')
  assert.equal(store.getSnapshot().serviceTier, 'fast')
})

test('output items, reasoning included, stay intact across normal turns for prefix caching and compact when huge', async () => {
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
  assert.equal(third[3].output, longResult, 'normal multi-turn history preserves prefix for prompt caching')

  const compactOutput = [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'first' }] },
    { type: 'compaction', encrypted_content: 'opaque-compact' },
  ]
  const byTokens = fakeProxy([
    textReply('First reply.'),
    Response.json({ object: 'response.compaction', output: compactOutput }),
    textReply('Second reply.'),
  ])
  const tokenCompacting = createOpenAIResponsesConversation({
    url: 'http://proxy/v1/responses',
    fetch: byTokens.send,
    compactInputTokens: 100,
  })
  tokenCompacting.addUserMessage('first')
  for await (const _ of tokenCompacting.stream({ instructions: 'Be brief.', tools: [] }, signal)) void _
  tokenCompacting.addUserMessage('second')
  for await (const _ of tokenCompacting.stream({ instructions: 'Be brief.', tools: [] }, signal)) void _
  assert.equal(byTokens.sent[1].url, 'http://proxy/v1/responses/compact')
  assert.deepEqual(byTokens.sent[1].body, {
    instructions: 'Be brief.',
    input: [
      { role: 'user', content: 'first' },
      { type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: 'First reply.' }] },
    ],
  })
  assert.equal(byTokens.sent[2].url, 'http://proxy/v1/responses')
  assert.deepEqual(byTokens.sent[2].body.input, [...compactOutput, { role: 'user', content: 'second' }])

  const fallback = fakeProxy([
    toolReply('read_shader_files', {}),
    new Response('not found', { status: 404 }),
    textReply('Done.'),
  ])
  const compacting = createOpenAIResponsesConversation({
    url: 'http://proxy/v1/responses',
    fetch: fallback.send,
    compactHistoryChars: 1000,
  })
  compacting.addUserMessage('read my files')
  for await (const _ of compacting.stream(request, signal)) void _
  compacting.addToolResult('call_1', longResult)
  for await (const _ of compacting.stream(request, signal)) void _
  assert.equal(fallback.sent[1].url, 'http://proxy/v1/responses/compact')
  const compacted = fallback.sent[2].body.input as { type?: string; output?: string }[]
  assert.match(String(compacted[3].output), /removed to save context/)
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
  const toolPart = reply.parts[0]
  assert.equal(toolPart.kind, 'tool')
  if (toolPart.kind !== 'tool') return
  assert.equal(toolPart.callId, 'call_1')
  assert.equal(toolPart.name, 'read_shader_files')
  assert.equal(toolPart.status, 'ok')
  assert.equal(toolPart.detail, undefined)
  assert.deepEqual(toolPart.input, { fileIds: ['score'] })
  assert.equal((toolPart.output as { ok?: boolean })?.ok, true)
  assert.deepEqual(reply.parts[1], { kind: 'text', text: 'Your file is empty.' })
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
  const instructions = buildInstructions(host)
  assert.match(buildInstructions(null), /still loading/)
  assert.match(instructions, /EarthCell measurement fields/)
  assert.ok(
    instructions.indexOf('WGSL reference:') < instructions.indexOf('Project files right now:'),
    'static WGSL reference precedes the dynamic file list to preserve prompt prefix caching',
  )
})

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
  store.answer('call_1', 'apply')
  await sending
  assert.deepEqual(written, ['score'])
  assert.equal(lastToolOutput(sent, 1).ok, true)
})

test('a skipped edit is not applied and the model is told the user declined it', async () => {
  const written: string[] = []
  const { sent, store } = editLoop([toolReply('edit_shader', editScore('x')), textReply('Ok, I left it.')], written)
  const sending = store.send('change it')
  await waitFor(store, state => Boolean(awaitingTool(state)))
  store.answer('call_1', 'skip')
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

test('clearing while an edit waits for approval does not leak stale tool outputs into the next conversation', async () => {
  const written: string[] = []
  const { sent, store } = editLoop([toolReply('edit_shader', editScore('x')), textReply('Fresh start.')], written)
  const sending = store.send('change it')
  await waitFor(store, state => Boolean(awaitingTool(state)))
  store.clear()
  await sending
  await store.send('new question')
  assert.deepEqual(written, [])
  assert.deepEqual(sent[1].body.input, [{ role: 'user', content: 'new question' }])
})

test('deleting a user custom file waits for approval, while assistant-created files delete directly', async () => {
  const host = fakeHost()
  host.createFile('existing.wgsl', 'shader', 'fn score() {}')
  const { sent, send } = fakeProxy([
    toolReply('delete_shader', { fileId: 'created-1' }, 'd1'),
    toolReply('create_shader', { name: 'temp.wgsl', source: 'fn score() {}' }, 'c1'),
    toolReply('delete_shader', { fileId: 'created-1' }, 'd2'),
    textReply('Cleaned up.'),
  ])
  const loop = createToolLoop({
    conversation: createOpenAIResponsesConversation({ url: 'http://proxy', fetch: send }),
    getHost: () => host,
  })
  const store = createChatStore()
  store.setResponder(loop.respond, loop.reset)
  const sending = store.send('delete existing.wgsl and clean up')
  await waitFor(store, state => Boolean(awaitingTool(state)))
  const part = awaitingTool(store.getSnapshot())
  assert.deepEqual(part?.kind === 'tool' && part.confirmation, {
    action: 'delete',
    fileName: 'existing.wgsl',
    edits: [],
  })
  assert.ok(host.readFile('created-1'), 'user file stays until approved')
  store.answer('d1', 'apply')
  await sending
  assert.equal(host.readFile('created-1'), undefined)
  assert.equal(lastToolOutput(sent, 1).ok, true)
  assert.equal(lastToolOutput(sent, 3).ok, true)
})

test('skipping a file deletion keeps the file and tells the model', async () => {
  const host = fakeHost()
  host.createFile('keep.wgsl', 'shader', 'fn score() {}')
  const { sent, send } = fakeProxy([toolReply('delete_shader', { fileId: 'created-1' }, 'd1'), textReply('Kept it.')])
  const loop = createToolLoop({
    conversation: createOpenAIResponsesConversation({ url: 'http://proxy', fetch: send }),
    getHost: () => host,
  })
  const store = createChatStore()
  store.setResponder(loop.respond, loop.reset)
  const sending = store.send('delete keep.wgsl')
  await waitFor(store, state => Boolean(awaitingTool(state)))
  store.answer('d1', 'skip')
  await sending
  assert.ok(host.readFile('created-1'))
  const output = lastToolOutput(sent, 1)
  assert.equal(output.error.code, 'CANCELLED')
  assert.match(output.error.message, /did not want to delete keep\.wgsl/)
})

test('chat store tracks context token usage, compaction count, and clears it on reset', async () => {
  const { send } = fakeProxy([
    textReply('First.'),
    Response.json({
      object: 'response.compaction',
      output: [{ type: 'compaction', encrypted_content: 'opaque' }],
    }),
    textReply('Second.'),
  ])
  const loop = createToolLoop({
    conversation: createOpenAIResponsesConversation({
      url: 'http://proxy/v1/responses',
      fetch: send,
      compactInputTokens: 100,
    }),
    getHost: () => fakeHost(),
  })
  const store = createChatStore()
  store.setResponder(loop.respond, loop.reset)
  assert.equal(store.getSnapshot().context, undefined)

  await store.send('one')
  assert.deepEqual(store.getSnapshot().context, {
    usedTokens: 120,
    limitTokens: 100,
    cachedTokens: 100,
    compactedCount: 0,
  })

  await store.send('two')
  assert.deepEqual(store.getSnapshot().context, {
    usedTokens: 120,
    limitTokens: 100,
    cachedTokens: 100,
    compactedCount: 1,
  })

  store.clear()
  assert.equal(store.getSnapshot().context, undefined)
})

test('manual compact calls /v1/responses/compact and updates context usage immediately', async () => {
  const compactOutput = [{ type: 'compaction', encrypted_content: 'manual-compact' }]
  const { sent, send } = fakeProxy([
    textReply('First.'),
    Response.json({
      object: 'response.compaction',
      output: compactOutput,
      usage: { input_tokens: 120, output_tokens: 40, total_tokens: 160 },
    }),
    textReply('After compact.'),
  ])
  const loop = createToolLoop({
    conversation: createOpenAIResponsesConversation({ url: 'http://proxy/v1/responses', fetch: send }),
    getHost: () => fakeHost(),
    buildRequest: () => ({ instructions: 'abcd', tools: [] }),
  })
  const store = createChatStore()
  store.setResponder(loop.respond, loop.reset, loop.compact)
  assert.equal(await store.compact(), false, 'cannot compact before any messages')

  await store.send('hello')
  assert.equal(await store.compact(), true)
  assert.equal(sent[1].url, 'http://proxy/v1/responses/compact')
  assert.deepEqual(store.getSnapshot().context, {
    usedTokens: 42,
    limitTokens: 64_000,
    cachedTokens: 0,
    compactedCount: 1,
  })
  assert.equal(store.getSnapshot().compacting, undefined)

  await store.send('next')
  assert.deepEqual(sent[2].body.input, [...compactOutput, { role: 'user', content: 'next' }])
})

test('chat persistence saves messages, context, and model history across reloads, and clears on Clear', async () => {
  let saved: PersistedChat | undefined
  const storage: ChatStorage = {
    load: async () => (saved ? structuredClone(saved) : undefined),
    save: async data => {
      saved = structuredClone(data)
    },
    clear: async () => {
      saved = undefined
    },
  }

  const firstProxy = fakeProxy([textReply('Remembered.')])
  const firstLoop = createToolLoop({
    conversation: createOpenAIResponsesConversation({ url: 'http://proxy/v1/responses', fetch: firstProxy.send }),
    getHost: () => fakeHost(),
  })
  const firstStore = createChatStore()
  firstStore.setResponder(firstLoop.respond, firstLoop.reset, firstLoop.compact)
  const p1 = attachChatPersistence(firstStore, firstLoop, storage)
  await p1.ready
  await firstStore.send('remember pine')
  await p1.flush()
  p1.dispose()
  assert.equal(saved?.messages.length, 2)

  // Simulate a page reload with a fresh store, loop, and conversation.
  const secondProxy = fakeProxy([textReply('Still remember pine!')])
  const secondLoop = createToolLoop({
    conversation: createOpenAIResponsesConversation({ url: 'http://proxy/v1/responses', fetch: secondProxy.send }),
    getHost: () => fakeHost(),
  })
  const secondStore = createChatStore()
  secondStore.setResponder(secondLoop.respond, secondLoop.reset, secondLoop.compact)
  const p2 = attachChatPersistence(secondStore, secondLoop, storage)
  await p2.ready

  assert.equal(secondStore.getSnapshot().messages.length, 2)
  assert.equal(secondStore.getSnapshot().context?.usedTokens, 120)

  await secondStore.send('what did I say?')
  await p2.flush()
  assert.equal(secondStore.getSnapshot().messages.length, 4)
  assert.deepEqual(
    secondStore.getSnapshot().messages.map(m => m.id),
    ['m1', 'm2', 'm3', 'm4'],
  )
  assert.equal(
    (secondProxy.sent[0].body.input as unknown[]).length,
    3,
    'restored prior user+assistant items + new turn',
  )

  secondStore.clear()
  await p2.flush()
  p2.dispose()
  assert.equal(saved, undefined)
})

test('restoring a conversation saved mid-tool-call drops unanswered function calls cleanly', async () => {
  const { sent, send } = fakeProxy([textReply('Recovered.')])
  const conversation = createOpenAIResponsesConversation({ url: 'http://proxy/v1/responses', fetch: send })
  conversation.restore?.({
    lastInputTokens: 500,
    items: [
      { role: 'user', content: 'first' },
      { type: 'reasoning', id: 'rs_1', encrypted_content: 'x' },
      { type: 'function_call', call_id: 'orphan', name: 'read_shader_files', arguments: '{}' },
    ],
  })
  conversation.addUserMessage('try again')
  for await (const _ of conversation.stream({ instructions: '', tools: [] }, new AbortController().signal)) void _
  assert.deepEqual(sent[0].body.input, [
    { role: 'user', content: 'first' },
    { role: 'user', content: 'try again' },
  ])
})

test('auto-compaction fails fast on server errors instead of silently continuing', async () => {
  const { sent, send } = fakeProxy([
    textReply('First reply.'),
    Response.json({ error: { code: 'upstream_failed', message: 'Compact exploded.' } }, { status: 500 }),
  ])
  const conversation = createOpenAIResponsesConversation({
    url: 'http://proxy/v1/responses',
    fetch: send,
    compactInputTokens: 100,
  })
  const signal = new AbortController().signal
  conversation.addUserMessage('first')
  for await (const _ of conversation.stream({ instructions: 'Be brief.', tools: [] }, signal)) void _
  conversation.addUserMessage('second')
  await assert.rejects(
    async () => {
      for await (const _ of conversation.stream({ instructions: 'Be brief.', tools: [] }, signal)) void _
    },
    (error: unknown) => error instanceof ModelError && error.code === 'upstream_failed',
  )
  assert.equal(sent.length, 2, 'must not proceed to /v1/responses after compaction fails')
})

test('chat persistence propagates storage load and save failures instead of swallowing them', async () => {
  const failingLoad: ChatStorage = {
    load: async () => {
      throw new Error('idb read failed')
    },
    save: async () => {},
    clear: async () => {},
  }
  const loadLoop = createToolLoop({
    conversation: createOpenAIResponsesConversation({ url: 'http://proxy/v1/responses', fetch: fakeProxy([]).send }),
    getHost: () => fakeHost(),
  })
  const pLoad = attachChatPersistence(createChatStore(), loadLoop, failingLoad)
  await assert.rejects(pLoad.ready, /idb read failed/)
  pLoad.dispose()

  let failNextSave = true
  let savedCount = 0
  const flakySave: ChatStorage = {
    load: async () => undefined,
    save: async () => {
      if (failNextSave) {
        failNextSave = false
        throw new Error('quota exceeded')
      }
      savedCount++
    },
    clear: async () => {},
  }
  const store = createChatStore(async ({ appendText }) => appendText('ok'))
  store.hydrate({ messages: [{ id: 'm1', role: 'user', text: 'hi' }] })
  const saveLoop = createToolLoop({
    conversation: createOpenAIResponsesConversation({ url: 'http://proxy/v1/responses', fetch: fakeProxy([]).send }),
    getHost: () => fakeHost(),
  })
  const pSave = attachChatPersistence(store, saveLoop, flakySave)
  await pSave.ready
  await assert.rejects(pSave.flush(), /quota exceeded/)
  await pSave.flush()
  assert.equal(savedCount, 1, 'subsequent writes still succeed after a failed flush')
  pSave.dispose()
})

test('changing model, reasoning, or speed before hydration does not wipe persisted chat history', async () => {
  let resolveLoad!: (value: PersistedChat) => void
  let cleared = false
  let savedWrites = 0
  const persisted: PersistedChat = {
    version: 1,
    messages: [
      { id: 'm1', role: 'user', text: 'write me a poem' },
      { id: 'm2', role: 'assistant', status: 'done', parts: [{ kind: 'text', text: 'A Small Difference' }] },
    ],
    modelState: {
      lastInputTokens: 120,
      items: [
        { role: 'user', content: 'write me a poem' },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'A Small Difference' }] },
      ],
    },
  }
  const storage: ChatStorage = {
    load: () =>
      new Promise(resolve => {
        resolveLoad = resolve
      }),
    save: async () => {
      savedWrites++
    },
    clear: async () => {
      cleared = true
    },
  }
  const { sent, send } = fakeProxy([textReply('Still remember the poem!')])
  const loop = createToolLoop({
    conversation: createOpenAIResponsesConversation({ url: 'http://proxy/v1/responses', fetch: send }),
    getHost: () => fakeHost(),
  })
  const store = createChatStore()
  store.setResponder(loop.respond, loop.reset, loop.compact)
  const persistence = attachChatPersistence(store, loop, storage)

  // User switches model/tier while IndexedDB is still opening.
  store.setModel('gpt-6-luna')
  store.setReasoningEffort('medium')
  store.setServiceTier('fast')

  resolveLoad(persisted)
  await persistence.ready

  assert.equal(cleared, false, 'preference updates before hydrate must not clear storage')
  assert.equal(savedWrites, 0)
  assert.equal(store.getSnapshot().messages.length, 2)

  // Preference updates after hydrate also should not trigger unnecessary storage writes.
  store.setServiceTier('default')
  assert.equal(savedWrites, 0)

  await store.send('what do you remember?')
  assert.equal((sent[0].body.input as unknown[]).length, 3, 'hydrated prior turns + new turn')
  persistence.dispose()
})

test('desynced model history recovers missing earlier turns from visible chat history without undoing compaction', async () => {
  // Case 1: Model state lost earlier turns (only contains later "syo" turn).
  const { sent, send } = fakeProxy([textReply('I remember the poem and syo.')])
  const conversation = createOpenAIResponsesConversation({ url: 'http://proxy/v1/responses', fetch: send })
  conversation.restore?.({
    lastInputTokens: 100,
    items: [
      { role: 'user', content: 'syo' },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'What would you like?' }] },
    ],
  })
  const loop = createToolLoop({ conversation, getHost: () => fakeHost() })
  const store = createChatStore()
  store.setResponder(loop.respond, loop.reset, loop.compact)
  store.hydrate({
    messages: [
      { id: 'm1', role: 'user', text: 'write me a poem' },
      { id: 'm2', role: 'assistant', status: 'done', parts: [{ kind: 'text', text: 'A Small Difference' }] },
      { id: 'm3', role: 'user', text: 'syo' },
      { id: 'm4', role: 'assistant', status: 'done', parts: [{ kind: 'text', text: 'What would you like?' }] },
    ],
  })
  await store.send('what do you remember?')
  assert.deepEqual(sent[0].body.input, [
    { role: 'user', content: 'write me a poem' },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'A Small Difference' }] },
    { role: 'user', content: 'syo' },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'What would you like?' }] },
    { role: 'user', content: 'what do you remember?' },
  ])

  // Case 2: Compacted history is NOT expanded back into raw turns.
  const compactedProxy = fakeProxy([textReply('Compacted ok.')])
  const compactedConv = createOpenAIResponsesConversation({
    url: 'http://proxy/v1/responses',
    fetch: compactedProxy.send,
  })
  compactedConv.restore?.({
    lastInputTokens: 50,
    items: [{ type: 'compaction', encrypted_content: 'opaque-compact' }],
  })
  const compactedLoop = createToolLoop({ conversation: compactedConv, getHost: () => fakeHost() })
  const compactedStore = createChatStore()
  compactedStore.setResponder(compactedLoop.respond, compactedLoop.reset, compactedLoop.compact)
  compactedStore.hydrate({
    messages: [
      { id: 'm1', role: 'user', text: 'earlier' },
      { id: 'm2', role: 'assistant', status: 'done', parts: [{ kind: 'text', text: 'Earlier reply' }] },
    ],
  })
  await compactedStore.send('next')
  assert.deepEqual(compactedProxy.sent[0].body.input, [
    { type: 'compaction', encrypted_content: 'opaque-compact' },
    { role: 'user', content: 'next' },
  ])
})
