const { test } = require('node:test')
const assert = require('node:assert/strict')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { createOpsStore } = require('../electron/ops/store.cjs')
const { createSessions } = require('../electron/bot/sessions.cjs')
const { createMemory } = require('../electron/bot/memory.cjs')
const { createBotAgent } = require('../electron/bot/agent.cjs')
const { completion } = require('../electron/ops/model.cjs')
const { transcript } = require('../electron/bot/context.cjs')
const { readStoredResult } = require('../electron/bot/tool-records.cjs')
const { estimate, budget } = require('../electron/bot/tokens.cjs')
const call = (id, args = '{}', name = 'read_workspace') => ({ id, type: 'function', function: { name, arguments: args } })
const reply = (calls, content = null) => ({ role: 'assistant', content, ...(calls ? { tool_calls: calls } : {}) })

function fixture(t, complete, operate, bot = {}, modelPatch = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'community-agent-'))
  const store = createOpsStore(join(directory, 'test.sqlite'))
  const sessions = createSessions(store), memory = createMemory(store)
  const model = { baseUrl: 'https://model.invalid/v1', name: 'synthetic', apiKey: 'not-a-key',
    apiFormat: 'chat-completions', contextWindow: 8192, ...modelPatch }
  const settings = { private: () => ({ model, bot: { memoryEnabled: false, maxSteps: 20, ...bot } }) }
  let notifications = 0
  const agent = createBotAgent({ store, sessions, memory, settings, notify: () => { notifications += 1 },
    say: (accountId, value) => store.message(accountId, value),
    tools: [{ type: 'function', function: { name: 'read_workspace', parameters: { type: 'object' } } }],
    prompt: () => 'System rules.', complete, operate })
  t.after(async () => { await agent.close(); store.close(); rmSync(directory, { recursive: true, force: true }) })
  return { agent, store, sessions, memory, model, notifications: () => notifications }
}

test('community complete raw arguments and results persist before model previews', async t => {
  const args = '{ "kind": "synthetic", "body": ' + JSON.stringify('Exact raw arguments. '.repeat(900)) + ' }'
  const rawResult = { body: 'A0b1C2d3E4f5G6h7I8j9'.repeat(2500), tail: 'RAW-TAIL' }
  let modelCalls = 0, persistedBeforePreview = false
  const f = fixture(t, async (_settings, messages, options) => {
    assert.ok(estimate(messages, options.tools) <= budget(f.model).input)
    if (!options.tools) return reply(null, 'Earlier read is complete.')
    modelCalls += 1
    if (modelCalls === 1) return reply([call('raw', args)])
    assert.equal(messages.findLast(message => message.role === 'user').content, 'Read synthetic evidence.')
    return reply(null, 'Read complete.')
  }, async () => rawResult, {}, { contextWindow: 32768 })
  const put = f.store.put
  f.store.put = (name, accountId, value) => {
    const exchange = value.toolExchanges?.[0]
    if (exchange?.result === JSON.stringify(rawResult) && exchange.modelResult === undefined) persistedBeforePreview = true
    return put(name, accountId, value)
  }
  const result = await f.agent.send('a', { text: 'Read synthetic evidence.' })
  const saved = f.store.get('messages', 'a', result.messages[1].id)
  assert.equal(persistedBeforePreview, true)
  assert.equal(saved.toolExchanges[0].rawArguments, args)
  assert.deepEqual(saved.toolExchanges[0].arguments, JSON.parse(args))
  assert.equal(saved.toolExchanges[0].result, JSON.stringify(rawResult))
  const preview = JSON.parse(saved.toolExchanges[0].modelResult)
  assert.equal(preview.previewOnly, true)
  assert.equal(preview.storedResult.requestId, 'raw')
  const full = readStoredResult(f.store, 'a', f.sessions.active('a').id, { ...preview.storedResult, pointer: '/tail' })
  assert.equal(full.text, 'RAW-TAIL')
  assert.ok(saved.activity[0].arguments.length <= 4000)
  assert.ok(saved.activity[0].result.length <= 4000)
  assert.equal(modelCalls, 2)
})

test('community stop preserves an accepted write receipt separately and dispatches no remaining calls', async t => {
  let oldEvent, oldProgress, calls = 0
  const accepted = { executed: true, submitted: true, result: { id: 'accepted-id', status: 'submitted' } }
  const f = fixture(t, async (_settings, _messages, options) => {
    oldEvent ||= options.onEvent
    if (++calls > 1) return reply(null, 'Next author turn.')
    return reply([call('accepted'), call('not-dispatched')], 'Visible answer before stop.')
  }, async (_accountId, _name, _input, context) => {
    oldProgress = context.progress
    f.agent.stop('a')
    context.progress('Must not be displayed after stop')
    return accepted
  })
  const result = await f.agent.send('a', { text: 'Do a synthetic operation.' })
  assert.equal(result.stopped, true)
  const output = result.messages[1], saved = f.store.get('messages', 'a', output.id)
  assert.equal(saved.state, 'stopped')
  assert.equal(saved.text, 'Visible answer before stop.')
  assert.equal(saved.toolExchanges.length, 1)
  assert.equal(saved.toolExchanges[0].state, 'done')
  assert.equal(saved.toolExchanges[0].result, JSON.stringify(accepted))
  assert.equal(saved.interruptedToolResults[0].result.result.id, 'accepted-id')
  const replay = transcript(f.sessions.messages('a'), f.model)
  assert.equal(replay.some(message => message.tool_calls?.length), false)
  assert.match(replay.at(-1).content, /accepted-id/)
  const notifications = f.notifications()
  oldEvent({ type: 'text', delta: 'LATE' })
  oldProgress('LATE')
  assert.equal(f.notifications(), notifications)
  await f.agent.send('a', { text: 'Another author request.' })
  oldEvent({ type: 'reasoning', delta: 'LATE' })
  oldProgress('LATE')
  assert.deepEqual(f.store.get('messages', 'a', output.id), saved)
  assert.equal(f.agent.busy.size, 0)
})

test('community stop fences deltas and rejects tools returned by a late model completion', async t => {
  let release, ready, oldEvent, toolCalls = 0
  const started = new Promise(resolve => { ready = resolve })
  const f = fixture(t, async (_settings, _messages, options) => {
    oldEvent = options.onEvent
    oldEvent({ type: 'text', delta: 'Received before stop.' })
    ready()
    await new Promise(resolve => { release = resolve })
    oldEvent({ type: 'text', delta: 'Late delta must be ignored.' })
    return reply([call('late-tool')], 'Late final must be ignored.')
  }, async () => { toolCalls += 1; return { executed: true } })
  const pending = f.agent.send('a', { text: 'Start.' })
  await started
  f.agent.stop('a')
  release()
  const result = await pending
  assert.equal(result.stopped, true)
  assert.equal(result.messages[1].text, 'Received before stop.')
  assert.equal(toolCalls, 0)
  const before = f.notifications()
  oldEvent({ type: 'text', delta: 'After return.' })
  assert.equal(f.notifications(), before)
})

test('community post-commit tool errors retain actual receipt fields and no false visible success', async t => {
  const f = fixture(t, async () => reply([call('commit')], 'Only visible model text.'), async () => {
    f.agent.stop('a')
    throw Object.assign(new Error('Cancelled after synthetic commit'), { code: 'SYNTHETIC_AFTER_COMMIT', submitted: true,
      abortedAfterCommit: true, partialResult: { id: 'committed-id' }, doNotRetry: true })
  })
  const result = await f.agent.send('a', { text: 'Synthetic operation.' })
  const output = result.messages[1]
  assert.equal(output.text, 'Only visible model text.')
  const receipt = JSON.parse(output.toolExchanges[0].result)
  assert.equal(receipt.submitted, true)
  assert.equal(receipt.partialResult.id, 'committed-id')
  assert.equal(receipt.doNotRetry, true)
  assert.equal(output.interruptedToolResults[0].result.abortedAfterCommit, true)
})

test('community settled request/tool callbacks cannot mutate the next model step', async t => {
  let oldEvent, oldProgress, models = 0
  const f = fixture(t, async (_settings, _messages, options) => {
    if (++models === 1) { oldEvent = options.onEvent; return reply([call('one')], 'First visible text.') }
    oldEvent({ type: 'text', delta: 'Late first-step model delta.' })
    oldProgress('Late first-step progress.')
    return reply(null, 'Second visible text.')
  }, async (_accountId, _name, _input, context) => { oldProgress = context.progress; return { id: 'one' } })
  const result = await f.agent.send('a', { text: 'Read.' })
  assert.equal(result.messages[1].text, 'First visible text.')
  assert.equal(result.messages[2].text, 'Second visible text.')
  assert.equal(result.messages[1].progress, '')
  const before = f.notifications()
  oldEvent({ type: 'text', delta: 'After turn.' }); oldProgress('After turn.')
  assert.equal(f.notifications(), before)
})

test('community repeated accepted call IDs reuse receipts without replaying the business operation', async t => {
  let models = 0, operations = 0
  const f = fixture(t, async () => ++models < 3 ? reply([call('same-id', '{"value":1}')]) : reply(null, 'Done.'),
    async () => { operations += 1; return { executed: true, id: 'single-receipt' } })
  const result = await f.agent.send('a', { text: 'Synthetic operation.' })
  assert.equal(operations, 1)
  assert.equal(result.messages[2].toolExchanges[0].reused, true)
  assert.equal(JSON.parse(result.messages[2].toolExchanges[0].result).id, 'single-receipt')
})

test('community duplicate IDs within one response fail before any tool dispatch', async t => {
  let operations = 0
  const f = fixture(t, async () => reply([call('duplicate'), call('duplicate')]), async () => { operations += 1 })
  await assert.rejects(f.agent.send('a', { text: 'Read.' }), error => error.code === 'MODEL_TOOL_CALL_INVALID')
  assert.equal(operations, 0)
  assert.equal(transcript(f.sessions.messages('a'), f.model).some(message => message.tool_calls?.length), false)
})

for (const maxSteps of [2, 3]) {
  test(`community context-limit retry uses the original ${maxSteps}-call budget including summarization`, async t => {
    let models = 0, summaries = 0, operations = 0
    const f = fixture(t, async (_settings, _messages, options) => {
      if (!options.tools) { summaries += 1; return reply(null, 'Earlier history summarized.') }
      models += 1
      if (models === 1) throw Object.assign(new Error('Synthetic context rejection'), { code: 'MODEL_CONTEXT_LIMIT' })
      return reply(null, 'Retried once after compaction.')
    }, async () => { operations += 1 }, { maxSteps })
    const session = f.sessions.active('a')
    f.store.message('a', { role: 'user', text: 'Earlier author.', sessionId: session.id })
    f.store.message('a', { role: 'bot', state: 'done', text: 'Earlier answer.', sessionId: session.id })
    if (maxSteps === 2) {
      await assert.rejects(f.agent.send('a', { text: 'Current author.' }), error => error.code === 'MODEL_CALL_LIMIT')
      assert.equal(models, 1)
    } else {
      const result = await f.agent.send('a', { text: 'Current author.' })
      assert.equal(result.messages.at(-1).text, 'Retried once after compaction.')
      assert.equal(models, 2)
    }
    assert.equal(summaries, 1)
    assert.equal(operations, 0)
  })
}

test('community does not retry context errors after dispatch, or generic provider errors before dispatch', async t => {
  for (const afterTool of [false, true]) {
    let models = 0, summaries = 0, operations = 0
    const f = fixture(t, async (_settings, _messages, options) => {
      if (!options.tools) { summaries += 1; return reply(null, 'Should not summarize.') }
      models += 1
      if (afterTool && models === 1) return reply([call('once')])
      throw Object.assign(new Error('Synthetic rejection'), { code: afterTool ? 'MODEL_CONTEXT_LIMIT' : 'SYNTHETIC_AUTH' })
    }, async () => { operations += 1; return { executed: true } })
    await assert.rejects(f.agent.send('a', { text: 'Current request.' }), /Synthetic rejection/)
    assert.equal(summaries, 0)
    assert.equal(models, afterTool ? 2 : 1)
    assert.equal(operations, afterTool ? 1 : 0)
  }
})

test('community a context rejection with no eligible history is not replayed unchanged', async t => {
  let calls = 0
  const f = fixture(t, async () => { calls += 1; throw Object.assign(new Error('No room'), { code: 'MODEL_CONTEXT_LIMIT' }) }, async () => {})
  await assert.rejects(f.agent.send('a', { text: 'Only current author.' }), error => error.code === 'MODEL_CONTEXT_LIMIT')
  assert.equal(calls, 1)
})

test('community large interrupted receipts retain exact accepted outcome fields independently of previews', async t => {
  const f = fixture(t, async () => reply([call('accepted-large')], 'Visible text only.'), async () => {
    f.agent.stop('a')
    return { body: 'Large raw receipt body. '.repeat(4000), executed: true, submitted: true,
      result: { body: 'Large nested receipt body. '.repeat(2000), id: 'actual-accepted-id', status: 'submitted' } }
  })
  const result = await f.agent.send('a', { text: 'Synthetic operation.' })
  const output = result.messages[1], receipt = output.interruptedToolResults[0].result
  assert.equal(output.text, 'Visible text only.')
  assert.equal(receipt.executed, true)
  assert.equal(receipt.submitted, true)
  assert.equal(receipt.result.id, 'actual-accepted-id')
  assert.equal(receipt.result.status, 'submitted')
  assert.ok(JSON.parse(output.toolExchanges[0].result).body.length > 40000)
})

test('community shutdown does not start queued scheduled work and rejects new sends', async t => {
  let ready, calls = 0
  const started = new Promise(resolve => { ready = resolve })
  const f = fixture(t, async (_settings, _messages, options) => {
    calls += 1
    ready()
    await new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true }))
    return reply(null, 'Late response after shutdown.')
  }, async () => { throw new Error('No tools expected') })
  const active = f.agent.send('a', { text: 'Active request.' })
  await started
  const scheduled = f.agent.sendScheduled('a', { text: 'Queued scheduled request.', taskId: 'synthetic-task' })
  const rejected = assert.rejects(scheduled, /关闭/)
  await f.agent.close()
  await rejected
  assert.equal((await active).stopped, true)
  assert.equal(calls, 1)
  assert.equal(f.sessions.messages('a').filter(message => message.role === 'user').length, 1)
  await assert.rejects(f.agent.send('a', { text: 'Cannot start after shutdown.' }), /关闭/)
})

test('community a second context-size rejection is final, not another retry', async t => {
  let calls = 0, summaries = 0
  const f = fixture(t, async (_settings, _messages, options) => {
    if (!options.tools) { summaries += 1; return reply(null, 'Older context summarized.') }
    calls += 1
    throw Object.assign(new Error('Still too large'), { code: 'MODEL_CONTEXT_LIMIT' })
  }, async () => { throw new Error('No tool dispatch permitted') })
  const sessionId = f.sessions.active('a').id
  f.store.message('a', { role: 'bot', state: 'done', sessionId, text: 'Earlier context.' })
  await assert.rejects(f.agent.send('a', { text: 'Current request.' }), error => error.code === 'MODEL_CONTEXT_LIMIT')
  assert.equal(calls, 2)
  assert.equal(summaries, 1)
})

test('community Bot requires completion markers and never dispatches an unfinished streamed tool call', async t => {
  let dispatched = 0, calls = 0
  const client = { chat: { completions: { async create() {
    calls += 1
    return (async function * () {
      yield { choices: [{ index: 0, delta: { content: 'Only the received partial answer.', tool_calls: [
        { index: 0, id: 'unfinished', function: { name: 'read_workspace', arguments: '{}' } },
      ] } }] }
    })()
  } } } }
  const f = fixture(t, (settings, messages, options) => {
    assert.equal(options.requireComplete, true)
    return completion(settings, messages, { ...options, client })
  }, async () => { dispatched += 1 })
  await assert.rejects(f.agent.send('a', { text: 'Read.' }), error => error.code === 'MODEL_STREAM_INTERRUPTED')
  assert.equal(calls, 1)
  assert.equal(dispatched, 0)
  const output = f.sessions.messages('a').at(-1)
  assert.equal(output.state, 'error')
  assert.equal(output.text, 'Only the received partial answer.')
  assert.equal(output.apiMessages, undefined)
})
