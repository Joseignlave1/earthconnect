import { strict as assert } from 'node:assert'
import test from 'node:test'
import { type ChatResponder, type ChatTurn, createChatStore } from '../src/assistant/chat/chatStore.ts'
import { EDITOR_LAYOUT_KEY, initialPreviewFileId, loadSavedEditorLayout } from '../src/workspace/shaderLayout.ts'

function deferred() {
  let resolve!: () => void
  let reject!: (error: unknown) => void
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** A responder the test drives step by step. */
function controlledResponder() {
  const turns: ChatTurn[] = []
  const done = deferred()
  const responder: ChatResponder = turn => {
    turns.push(turn)
    return done.promise
  }
  return { turns, done, responder }
}

test('send records the user message and streams the reply into one text part', async () => {
  const { turns, done, responder } = controlledResponder()
  const store = createChatStore(responder)
  const sending = store.send('  Find Jezero analogues  ')

  let state = store.getSnapshot()
  assert.equal(state.busy, true)
  assert.deepEqual(state.messages[0], { id: 'm1', role: 'user', text: 'Find Jezero analogues' })
  assert.equal(state.messages[1]?.role === 'assistant' && state.messages[1].status, 'streaming')
  assert.deepEqual(
    turns[0]?.history.map(message => message.id),
    ['m1'],
  )

  turns[0]?.appendText('Sampling ')
  turns[0]?.appendText('Jezero.')
  done.resolve()
  assert.equal(await sending, true)

  state = store.getSnapshot()
  assert.equal(state.busy, false)
  assert.deepEqual(state.messages[1], {
    id: 'm2',
    role: 'assistant',
    status: 'done',
    error: undefined,
    parts: [{ kind: 'text', text: 'Sampling Jezero.' }],
  })
})

test('tool calls appear between text parts and record their outcome', async () => {
  const store = createChatStore(async ({ appendText, startTool, setToolInput, finishTool }) => {
    appendText('Running.')
    startTool('call-1', 'run_shader')
    setToolInput?.('call-1', { fileId: 'score' })
    finishTool('call-1', true, 'best 0.998', { ok: true, data: { best: 0.998 } })
    startTool('call-2', 'rank_regions')
    finishTool('call-2', false, 'NOT_AVAILABLE')
    appendText('Done.')
  })
  await store.send('Run it')
  const reply = store.getSnapshot().messages[1]
  assert.equal(reply?.role, 'assistant')
  assert.deepEqual(reply?.role === 'assistant' && reply.parts, [
    { kind: 'text', text: 'Running.' },
    {
      kind: 'tool',
      callId: 'call-1',
      name: 'run_shader',
      status: 'ok',
      detail: 'best 0.998',
      input: { fileId: 'score' },
      output: { ok: true, data: { best: 0.998 } },
    },
    { kind: 'tool', callId: 'call-2', name: 'rank_regions', status: 'error', detail: 'NOT_AVAILABLE' },
    { kind: 'text', text: 'Done.' },
  ])
})

test('empty messages and messages sent while busy are ignored', async () => {
  const { done, responder } = controlledResponder()
  const store = createChatStore(responder)
  assert.equal(await store.send('   '), false)
  const first = store.send('first')
  assert.equal(await store.send('second'), false)
  done.resolve()
  await first
  assert.deepEqual(
    store.getSnapshot().messages.map(message => message.role),
    ['user', 'assistant'],
  )
})

test('stop aborts the turn, cancels running tools and ignores late output', async () => {
  const { turns, responder } = controlledResponder()
  const store = createChatStore(responder)
  void store.send('Run it')
  const turn = turns[0]
  assert.ok(turn)
  turn.startTool('call-1', 'run_shader')
  store.stop()

  assert.equal(turn.signal.aborted, true)
  turn.appendText('late text')
  turn.finishTool('call-1', true)
  const state = store.getSnapshot()
  assert.equal(state.busy, false)
  const reply = state.messages[1]
  assert.equal(reply?.role === 'assistant' && reply.status, 'stopped')
  assert.deepEqual(reply?.role === 'assistant' && reply.parts, [
    { kind: 'tool', callId: 'call-1', name: 'run_shader', status: 'cancelled' },
  ])
})

test('a failing responder leaves an error on the reply', async () => {
  const store = createChatStore(async () => {
    throw new Error('The proxy rejected the request.')
  })
  await store.send('Hello')
  const reply = store.getSnapshot().messages[1]
  assert.equal(reply?.role === 'assistant' && reply.status, 'error')
  assert.equal(reply?.role === 'assistant' && reply.error, 'The proxy rejected the request.')
})

test('clear empties the conversation and a new responder serves later turns', async () => {
  const { turns, responder } = controlledResponder()
  const store = createChatStore(responder)
  void store.send('first')
  store.clear()
  assert.equal(turns[0]?.signal.aborted, true)
  assert.deepEqual(store.getSnapshot(), {
    messages: [],
    busy: false,
    model: 'gpt-6.2-sol',
    reasoningEffort: 'high',
    serviceTier: 'default',
  })

  store.setResponder(async ({ appendText }) => appendText('from the new responder'))
  await store.send('second')
  const reply = store.getSnapshot().messages[1]
  assert.deepEqual(reply?.role === 'assistant' && reply.parts, [{ kind: 'text', text: 'from the new responder' }])
})

test('subscribers are notified and can unsubscribe', async () => {
  const store = createChatStore(async ({ appendText }) => appendText('ok'))
  let calls = 0
  const unsubscribe = store.subscribe(() => calls++)
  await store.send('Hello')
  assert.ok(calls > 0)
  const seen = calls
  unsubscribe()
  store.clear()
  assert.equal(calls, seen)
})

function withStorage(saved: unknown, run: () => void) {
  const values = new Map<string, string>([[EDITOR_LAYOUT_KEY, JSON.stringify(saved)]])
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: (key: string) => values.get(key) ?? null },
  })
  try {
    run()
  } finally {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous)
    else delete (globalThis as { localStorage?: unknown }).localStorage
  }
}

test('a saved layout keeps the assistant tab and its group', () => {
  const saved = {
    layout: { orientation: 0, groups: [{ size: 0.4 }, { size: 0.6 }] },
    groups: [
      { tabs: ['score', { assistant: true }], active: { assistant: true } },
      { tabs: [{ previewFileId: 'score' }], active: { previewFileId: 'score' } },
    ],
    activeGroup: 0,
  }
  withStorage(saved, () => {
    const loaded = loadSavedEditorLayout('score')
    assert.equal(loaded?.addPreview, false)
    assert.deepEqual(loaded?.snapshot.groups, saved.groups)
    // The active assistant tab is not mistaken for a preview to prewarm.
    assert.equal(initialPreviewFileId([{ id: 'score' }], 'score'), 'score')
  })
})

test('a saved layout whose preview file was deleted falls back to prewarming the active file', () => {
  const saved = {
    layout: { orientation: 0, groups: [{ size: 0.4 }, { size: 0.6 }] },
    groups: [
      { tabs: [{ assistant: true }], active: { assistant: true } },
      { tabs: [{ previewFileId: 'deleted-custom' }], active: { previewFileId: 'deleted-custom' } },
    ],
    activeGroup: 0,
  }
  withStorage(saved, () => {
    assert.equal(initialPreviewFileId([{ id: 'score' }, { id: 'hello-world' }], 'hello-world'), 'hello-world')
  })

  const noPreview = {
    layout: { orientation: 0, groups: [{ size: 1 }] },
    groups: [{ tabs: [{ assistant: true }], active: { assistant: true } }],
    activeGroup: 0,
  }
  withStorage(noPreview, () => {
    assert.equal(initialPreviewFileId([{ id: 'score' }, { id: 'hello-world' }], 'hello-world'), undefined)
  })

  const hiddenBehindReference = {
    layout: { orientation: 0, groups: [{ size: 0.4 }, { size: 0.6 }] },
    groups: [
      { tabs: ['score'], active: 'score' },
      { tabs: [{ previewFileId: 'score' }, { dataReference: true }], active: { dataReference: true } },
    ],
    activeGroup: 1,
  }
  withStorage(hiddenBehindReference, () => {
    const loaded = loadSavedEditorLayout('score')
    assert.deepEqual(loaded?.snapshot.groups, hiddenBehindReference.groups)
    assert.equal(initialPreviewFileId([{ id: 'score' }], 'score'), undefined)
  })
})

test('a saved layout with an unknown tab shape is ignored', () => {
  const saved = {
    layout: { orientation: 0, groups: [{}] },
    groups: [{ tabs: [{ assistant: 'yes' }] }],
    activeGroup: 0,
  }
  withStorage(saved, () => assert.equal(loadSavedEditorLayout('score'), undefined))
})

test('a tool waiting for approval shows its confirmation and resumes with the answer', async () => {
  const { turns, done, responder } = controlledResponder()
  const store = createChatStore(responder)
  const sending = store.send('edit my file')
  const [turn] = turns
  turn.startTool('call-1', 'edit_shader')
  const confirmation = { fileName: 'score.wgsl', edits: [{ oldText: 'a', newText: 'b' }] }
  const answer = turn.confirm('call-1', confirmation)
  const waiting = store.getSnapshot().messages[1]
  assert.deepEqual(waiting.role === 'assistant' && waiting.parts[0], {
    kind: 'tool',
    callId: 'call-1',
    name: 'edit_shader',
    status: 'awaiting',
    confirmation,
  })
  store.answer('call-1', 'apply')
  assert.equal(await answer, 'apply')
  const resumed = store.getSnapshot().messages[1]
  assert.deepEqual(resumed.role === 'assistant' && resumed.parts[0], {
    kind: 'tool',
    callId: 'call-1',
    name: 'edit_shader',
    status: 'running',
  })
  store.answer('call-1', 'skip')
  turn.finishTool('call-1', 'cancelled', 'Skipped')
  const finished = store.getSnapshot().messages[1]
  assert.equal(
    finished.role === 'assistant' && finished.parts[0].kind === 'tool' && finished.parts[0].status,
    'cancelled',
  )
  done.resolve()
  await sending
})

test('stopping or clearing answers a pending approval with skip', async () => {
  for (const end of ['stop', 'clear'] as const) {
    const { turns, responder } = controlledResponder()
    const store = createChatStore(responder)
    void store.send('edit my file')
    turns[0].startTool('call-1', 'edit_shader')
    const answer = turns[0].confirm('call-1', { fileName: 'score.wgsl', edits: [] })
    store[end]()
    assert.equal(await answer, 'skip')
    const reply = store.getSnapshot().messages[1]
    if (end === 'stop') {
      assert.equal(reply.role === 'assistant' && reply.parts[0].kind === 'tool' && reply.parts[0].status, 'cancelled')
    } else {
      assert.equal(reply, undefined)
    }
    assert.equal(await turns[0].confirm('call-2', { fileName: 'x', edits: [] }), 'skip', 'a dead turn never asks')
  }
})

test('clearing synchronously from a subscriber when entering awaiting settles confirm cleanly', async () => {
  const { turns, done, responder } = controlledResponder()
  const store = createChatStore(responder)
  const sending = store.send('edit my file')
  const [turn] = turns
  turn.startTool('call-1', 'edit_shader')
  const unsubscribe = store.subscribe(() => {
    const reply = store.getSnapshot().messages.at(-1)
    if (reply?.role === 'assistant' && reply.parts.some(part => part.kind === 'tool' && part.status === 'awaiting')) {
      store.clear()
    }
  })
  const approval = await turn.confirm('call-1', { fileName: 'score.wgsl', edits: [] })
  unsubscribe()
  assert.equal(approval, 'skip')
  done.resolve()
  await sending
})
