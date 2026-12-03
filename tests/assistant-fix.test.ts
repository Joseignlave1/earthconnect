import { strict as assert } from 'node:assert'
import test from 'node:test'
import { createChatStore } from '../src/assistant/chat/chatStore.ts'
import { failureDetail, MAX_FIX_ATTEMPTS } from '../src/assistant/chat/fixAttempts.ts'
import { fixRequestMessage } from '../src/assistant/chat/fixRequest.ts'
import { createOpenAIResponsesConversation } from '../src/assistant/chat/providers/openaiResponses.ts'
import { createToolLoop } from '../src/assistant/chat/toolLoop.ts'
import type { AssistantToolHost, RunOutcome } from '../src/assistant/tools/contract.ts'
import { sourceVersion } from '../src/assistant/tools/patch.ts'
import { awaitingTool, fakeHost, fakeProxy, textReply, toolReply, waitFor } from './assistant-fixtures.ts'

const summary = (fileId: string, source: string) => ({
  fileId,
  sourceVersion: sourceVersion(source),
  validCells: 10,
  best: 1,
  quantiles: { p50: 0.5, p90: 0.9, p99: 1, p999: 1 },
  cellsAtLeast: { '0.5': 5, '0.8': 2, '0.9': 1 },
})

/**
 * A workspace whose score.wgsl compiles only once it no longer contains BROKEN, or, with `compiles`, as scripted
 * for each run.
 */
function brokenWorkspace(compiles?: boolean[]) {
  const written: string[] = []
  const runs: string[] = []
  const host: AssistantToolHost = fakeHost(written, {
    async runShader(fileId: string): Promise<RunOutcome> {
      const file = host.readFile(fileId)
      runs.push(file?.source ?? '')
      const base = { fileId, partialPlanetaryData: false }
      if (compiles ? compiles.shift() : !file?.source.includes('BROKEN')) {
        return { ...base, status: 'ok', diagnostics: [], summary: summary(fileId, file?.source ?? '') }
      }
      const diagnostic = {
        fileId,
        fileName: 'score.wgsl',
        line: 1,
        column: 14,
        severity: 'error' as const,
        message: "unresolved value 'BROKEN'",
        lineText: file.source,
      }
      return { ...base, status: 'compile_error', diagnostics: [diagnostic], summary: null }
    },
    cancelRun: () => false,
    lastSummary: () => undefined,
  })
  host.readFile('score')!.source = 'fn score() { BROKEN }'
  return { host, written, runs }
}

function fixLoop(host: AssistantToolHost, replies: string[]) {
  const { sent, send } = fakeProxy(replies)
  const loop = createToolLoop({
    conversation: createOpenAIResponsesConversation({ url: 'http://proxy', fetch: send }),
    getHost: () => host,
  })
  const store = createChatStore()
  store.setResponder(loop.respond, loop.reset)
  return { sent, store }
}

/** The tool output sent back in request `index`. */
function output(sent: { body: Record<string, unknown> }[], index: number) {
  return JSON.parse(String((sent[index].body.input as { output?: string }[]).at(-1)?.output))
}

function toolRows(store: ReturnType<typeof createChatStore>) {
  const reply = store.getSnapshot().messages.at(-1)
  if (reply?.role !== 'assistant') return []
  return reply.parts.flatMap(part => (part.kind === 'tool' ? [[part.name, part.status, part.detail ?? '']] : []))
}

const run = (callId: string) => toolReply('run_shader', { fileId: 'score' }, callId)
const edit = (callId: string, from: string, to: string) =>
  toolReply(
    'edit_shader',
    { fileId: 'score', baseVersion: sourceVersion(from), edits: [{ oldText: 'BROKEN', newText: to }] },
    callId,
  )

test('a failed run shows as an error with its line, and the model is told which attempt it was', async () => {
  const { host } = brokenWorkspace()
  const { sent, store } = fixLoop(host, [run('call_1'), textReply('It does not compile.')])
  await store.send('run it')
  assert.deepEqual(toolRows(store), [['run_shader', 'error', 'compile error · line 1']])
  const result = output(sent, 1)
  assert.equal(result.ok, true, 'the tool itself worked: the shader did not')
  assert.equal(result.data.status, 'compile_error')
  assert.match(result.note, /attempt 1 of 3 in this reply/)
})

test('Apply and allow fixes lets the assistant fix the file until it compiles, then asks again next reply', async () => {
  const { host, written, runs } = brokenWorkspace()
  const broken = 'fn score() { BROKEN }'
  const halfFixed = 'fn score() { BROKEN_TOO }'
  const { sent, store } = fixLoop(host, [
    run('call_1'),
    edit('call_2', broken, 'BROKEN_TOO'),
    run('call_3'),
    toolReply(
      'edit_shader',
      {
        fileId: 'score',
        baseVersion: sourceVersion(halfFixed),
        edits: [{ oldText: 'BROKEN_TOO', newText: 'return 1.0;' }],
      },
      'call_4',
    ),
    run('call_5'),
    textReply('Fixed: it compiles now.'),
    toolReply(
      'edit_shader',
      {
        fileId: 'score',
        baseVersion: sourceVersion('fn score() { return 1.0; }'),
        edits: [{ oldText: 'return 1.0;', newText: 'return 0.5;' }],
      },
      'call_6',
    ),
    textReply('Ok.'),
  ])
  const sending = store.send('fix my shader')
  await waitFor(store, state => Boolean(awaitingTool(state)))
  store.answer('call_2', 'allow')
  await sending
  assert.deepEqual(written, ['score', 'score'], 'the second fix went through without a card')
  assert.deepEqual(runs.at(-1), 'fn score() { return 1.0; }')
  assert.deepEqual(toolRows(store), [
    ['run_shader', 'error', 'compile error · line 1'],
    ['edit_shader', 'ok', ''],
    ['run_shader', 'error', 'compile error · line 1'],
    ['edit_shader', 'ok', ''],
    ['run_shader', 'ok', ''],
  ])
  assert.match(output(sent, 3).note, /attempt 2 of 3/)
  assert.equal(output(sent, 5).note, undefined, 'a run that compiles carries no note')

  // The permission lasted one reply: the next edit to the same file asks again.
  const next = store.send('one more change')
  await waitFor(store, state => Boolean(awaitingTool(state)))
  store.answer('call_6', 'skip')
  await next
  assert.deepEqual(written, ['score', 'score'])
})

test(`after ${MAX_FIX_ATTEMPTS} failed runs the model must stop, and another run is not executed`, async () => {
  const { host, runs } = brokenWorkspace()
  const { sent, store } = fixLoop(host, [
    run('call_1'),
    run('call_2'),
    run('call_3'),
    run('call_4'),
    textReply('I could not fix it.'),
  ])
  await store.send('keep trying')
  assert.equal(runs.length, 3)
  assert.match(output(sent, 3).note, /failed 3 times in this reply, the limit: do not edit or run this file again/)
  const blocked = output(sent, 4)
  assert.equal(blocked.error.code, 'CANCELLED')
  assert.match(blocked.error.message, /score\.wgsl already failed 3 times in this reply/)
  assert.deepEqual(toolRows(store).at(-1), ['run_shader', 'error', 'Retry limit reached'])

  // A new reply starts a new count.
  const next = fixLoop(host, [run('call_1'), textReply('Still broken.')])
  await next.store.send('try once more')
  assert.match(output(next.sent, 1).note, /attempt 1 of 3/)
})

test('a run that compiles resets the count for that file', async () => {
  const { host } = brokenWorkspace([false, false, true, false])
  const { sent, store } = fixLoop(host, [run('call_1'), run('call_2'), run('call_3'), run('call_4'), textReply('ok')])
  await store.send('go')
  assert.match(output(sent, 2).note, /attempt 2 of 3/)
  assert.equal(output(sent, 3).note, undefined)
  assert.match(output(sent, 4).note, /attempt 1 of 3/)
})

test('the row names the other file when the error is in a helper', () => {
  const outcome = {
    fileId: 'score',
    status: 'compile_error',
    partialPlanetaryData: false,
    summary: null,
    diagnostics: [
      { fileId: 'score', fileName: 'score.wgsl', line: 0, column: 1, severity: 'error', message: 'x', lineText: '' },
      { fileId: 'h', fileName: 'helpers.wgsl', line: 4, column: 2, severity: 'error', message: 'y', lineText: 'z' },
    ],
  } satisfies RunOutcome
  assert.equal(failureDetail(outcome), 'compile error · helpers.wgsl:4')
  assert.equal(failureDetail({ ...outcome, status: 'runtime_error', diagnostics: [] }), 'runtime error')
})

test('the quick fix asks in one short line, whatever the compiler wrote', () => {
  assert.equal(
    fixRequestMessage({ fileName: 'score.wgsl', line: 12, message: "unresolved value\n  'missing'" }),
    "Fix the error in score.wgsl at line 12: unresolved value 'missing'",
  )
  const long = fixRequestMessage({ fileName: 'a.wgsl', line: 1, message: 'x'.repeat(1000) })
  assert.ok(long.length < 360 && long.endsWith('…'))
})
