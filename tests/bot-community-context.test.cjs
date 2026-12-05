const { test } = require('node:test')
const assert = require('node:assert/strict')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { createOpsStore } = require('../electron/ops/store.cjs')
const { createSessions } = require('../electron/bot/sessions.cjs')
const { createContext, transcript, signature, summaryRecord } = require('../electron/bot/context.cjs')
const { completion } = require('../electron/ops/model.cjs')
const { estimate, budget, truncate } = require('../electron/bot/tokens.cjs')

function fixture(t, complete, extra = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'community-context-'))
  const store = createOpsStore(join(directory, 'test.sqlite'))
  const sessions = createSessions(store), session = sessions.active('a')
  const model = { baseUrl: 'https://model.invalid/v1', name: 'synthetic', apiKey: 'not-a-key',
    apiFormat: 'chat-completions', contextWindow: 8192 }
  const settings = { private: () => ({ model, bot: { memoryEnabled: false } }) }
  const context = createContext({ sessions, settings, memory: {}, complete, ...extra })
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })
  const message = value => store.message('a', { sessionId: session.id, ...value })
  return { store, sessions, session, model, context, message }
}
const hugeText = 'Unabridged evidence /~ chapter: 0123456789. '.repeat(1800) + '\ud83d\ude80 end'

test('community compacts one huge record in budgeted fragments without changing raw history', async t => {
  const fragments = []
  const f = fixture(t, async (_settings, messages) => {
    assert.ok(estimate(messages) <= budget(f.model).input)
    const batch = JSON.parse(messages[1].content).records
    fragments.push(...batch)
    return { content: 'Earlier evidence was read; do not repeat completed actions.' }
  })
  const old = f.message({ role: 'bot', state: 'done', text: hugeText })
  const author = f.message({ role: 'user', text: 'Keep my exact current instruction.' })
  const raw = f.sessions.messages('a', f.session.id)
  const prepared = await f.context.prepare('a', f.session.id, { system: 'System rules.', tools: [], currentMessageId: author.id })
  assert.ok(fragments.length > 1)
  assert.equal(fragments.map(part => part.recordFragment).join(''), JSON.stringify(summaryRecord(old)))
  assert.equal(fragments.at(-1).last, true)
  assert.equal(f.sessions.get('a', f.session.id).summaryThrough, old.id)
  assert.equal(prepared.messages.at(-1).content, author.text)
  assert.ok(estimate(prepared.messages, []) <= prepared.limits.input)
  assert.deepEqual(f.sessions.messages('a', f.session.id), raw)
})

for (const failure of ['blank', 'failed', 'cancelled']) {
  test(`community ${failure} fragment cannot advance the durable summary cursor`, async t => {
    const controller = new AbortController()
    let calls = 0
    const f = fixture(t, async () => {
      calls += 1
      if (calls === 2) {
        if (failure === 'blank') return { content: '  ' }
        if (failure === 'failed') throw new Error('Synthetic summary failure')
        controller.abort(new Error('Synthetic cancellation'))
      }
      return { content: 'Partial summary, not a committed record.' }
    })
    const covered = f.message({ role: 'user', text: 'Previously summarized.' })
    f.sessions.update('a', f.session.id, { summary: 'Stable summary.', summaryThrough: covered.id })
    const old = f.message({ role: 'bot', state: 'done', text: hugeText })
    const author = f.message({ role: 'user', text: 'Continue.' })
    await assert.rejects(f.context.prepare('a', f.session.id, { system: 'Rules.', tools: [],
      currentMessageId: author.id, signal: controller.signal }), /摘要|failure|cancellation/)
    const saved = f.sessions.get('a', f.session.id)
    assert.equal(calls, 2)
    assert.equal(saved.summaryThrough, covered.id)
    assert.equal(saved.summary, 'Stable summary.')
    assert.equal(f.store.get('messages', 'a', old.id).text, hugeText)
  })
}

test('community same-author long tool turns retain exact current text and attachments with real overhead', async t => {
  const authorText = 'Current author instruction: preserve this verbatim. '.repeat(70)
  const attachmentParts = [{ type: 'text', text: authorText }, { type: 'text', text: 'att-synthetic document body. '.repeat(100) }]
  let summaries = 0
  const f = fixture(t, async (_settings, messages) => {
    summaries += 1
    assert.ok(estimate(messages) <= budget(f.model).input)
    return { content: 'Read-only tool progress is complete. Continue from the latest receipts.' }
  }, { attachments: { context: async (_account, records) => new Map(records.filter(record => record.attachments?.length)
    .map(record => [record.id, attachmentParts])) } })
  const author = f.message({ role: 'user', text: authorText, attachments: [{ id: 'att-synthetic', kind: 'document', name: 'source.txt' }] })
  for (let i = 0; i < 18; i += 1) {
    f.message({ role: 'bot', state: 'done', protocol: signature(f.model), text: '', apiMessages: [
      { role: 'assistant', content: null, reasoning_content: 'Reason in this same turn.', tool_calls: [
        { id: `call-${i}`, type: 'function', function: { name: 'read_workspace', arguments: '{"kind":"tasks"}' } },
      ] }, { role: 'tool', tool_call_id: `call-${i}`, content: JSON.stringify({ item: i, body: 'Full receipt content. '.repeat(160) }) },
    ] })
  }
  const before = f.sessions.messages('a', f.session.id)
  const tools = [{ type: 'function', function: { name: 'read_workspace', description: 'Full tool schema. '.repeat(130), parameters: { type: 'object' } } }]
  const prepared = await f.context.prepare('a', f.session.id, { system: 'Actual system instructions. '.repeat(210), tools,
    currentMessageId: author.id })
  assert.ok(summaries > 0)
  assert.deepEqual(prepared.messages.find(message => message.role === 'user').content, attachmentParts)
  assert.ok(estimate(prepared.messages, tools) <= prepared.limits.input)
  assert.ok(before.findIndex(record => record.id === f.sessions.get('a', f.session.id).summaryThrough) > 0)
  assert.deepEqual(f.sessions.messages('a', f.session.id), before)
  const pending = new Set()
  for (const message of prepared.messages) {
    for (const call of message.tool_calls || []) pending.add(call.id)
    if (message.role === 'tool') assert.ok(pending.delete(message.tool_call_id))
  }
  assert.equal(pending.size, 0)
})

test('community impossible current author/system/tool budget fails without a summary request', async t => {
  let calls = 0
  const f = fixture(t, async () => { calls += 1; throw new Error('Must not call') })
  f.message({ role: 'bot', state: 'done', text: hugeText })
  const author = f.message({ role: 'user', text: 'Exact current author request.' })
  await assert.rejects(f.context.prepare('a', f.session.id, { system: 'Indivisible system rule. '.repeat(3000), tools: [],
    currentMessageId: author.id }), /上下文预算/)
  assert.equal(calls, 0)
  assert.equal(f.sessions.get('a', f.session.id).summaryThrough, '')
})

test('community complete batches can commit but a later failed huge record cannot be skipped', async t => {
  let calls = 0
  const f = fixture(t, async () => {
    calls += 1
    if (calls === 3) throw new Error('Later fragment failed')
    return { content: 'Only fully processed earlier records are durable.' }
  })
  const earlier = f.message({ role: 'bot', state: 'done', text: 'Earlier small record.' })
  f.message({ role: 'bot', state: 'done', text: hugeText })
  const author = f.message({ role: 'user', text: 'Continue.' })
  await assert.rejects(f.context.prepare('a', f.session.id, { system: 'Rules.', tools: [], currentMessageId: author.id }), /Later fragment failed/)
  assert.equal(f.sessions.get('a', f.session.id).summaryThrough, earlier.id)
})

test('community incomplete done exchanges replay receipts as inert data, not dangling calls', () => {
  const model = { baseUrl: 'https://model.invalid', name: 'synthetic', apiFormat: 'chat-completions' }
  const records = [{ id: 'm', role: 'bot', state: 'done', protocol: signature(model), text: 'Visible answer.', apiMessages: [
    { role: 'assistant', content: null, tool_calls: [{ id: 'one' }, { id: 'two' }] },
    { role: 'tool', tool_call_id: 'one', content: '{"executed":true,"id":"actual-id"}' },
  ] }]
  const messages = transcript(records, model)
  assert.equal(messages.length, 1)
  assert.equal(messages[0].role, 'assistant')
  assert.equal(messages[0].tool_calls, undefined)
  assert.match(messages[0].content, /Visible answer/)
  assert.match(messages[0].content, /actual-id/)
  assert.match(messages[0].content, /interruptedToolResults/)
})

test('community summary space shrinks to fit a nearly full actual system/tools/current-user budget', async t => {
  const f = fixture(t, async () => ({ content: 'Summary evidence must fit the remaining space. '.repeat(400) }))
  f.message({ role: 'bot', state: 'done', text: hugeText })
  const author = f.message({ role: 'user', text: 'Preserve the current request exactly.' })
  const tools = [{ type: 'function', function: { name: 'read_workspace', parameters: { type: 'object' } } }]
  const input = budget(f.model).input
  const userTokens = estimate([{ role: 'user', content: author.text }], tools)
  const system = truncate('Indivisible actual system instructions. '.repeat(4000), Math.floor(input * 0.94) - userTokens)
  assert.ok(estimate([{ role: 'system', content: system }, { role: 'user', content: author.text }], tools) > input * 0.9)
  const prepared = await f.context.prepare('a', f.session.id, { system, tools, currentMessageId: author.id })
  assert.equal(prepared.messages[0].content.startsWith(system), true)
  assert.equal(prepared.messages.at(-1).content, author.text)
  assert.ok(estimate(prepared.messages, tools) <= input)
})

test('community leading whitespace cannot consume the entire durable summary budget', async t => {
  const f = fixture(t, async () => ({ content: ' '.repeat(12000) + 'Actual nonblank summary.' }))
  const old = f.message({ role: 'bot', state: 'done', text: hugeText })
  const author = f.message({ role: 'user', text: 'Current author.' })
  await f.context.prepare('a', f.session.id, { system: 'Rules.', tools: [], currentMessageId: author.id })
  assert.equal(f.sessions.get('a', f.session.id).summary, 'Actual nonblank summary.')
  assert.equal(f.sessions.get('a', f.session.id).summaryThrough, old.id)
})

test('community an existing summary can shrink for a larger current instruction without moving its cursor', async t => {
  let calls = 0
  const f = fixture(t, async () => { calls += 1; return { content: 'Recompacted earlier evidence.' } })
  const covered = f.message({ role: 'bot', state: 'done', text: 'Already covered raw record.' })
  f.sessions.update('a', f.session.id, { summary: 'Existing long summary. '.repeat(800), summaryThrough: covered.id })
  const author = f.message({ role: 'user', text: 'Current instruction.' })
  const input = budget(f.model).input
  const system = truncate('System instructions. '.repeat(4000), Math.floor(input * 0.9))
  const prepared = await f.context.prepare('a', f.session.id, { system, tools: [], currentMessageId: author.id })
  assert.equal(calls, 1)
  assert.equal(f.sessions.get('a', f.session.id).summaryThrough, covered.id)
  assert.equal(prepared.summaryUpdated, true)
  assert.equal(prepared.compactedRecords, 0)
  assert.ok(estimate(prepared.messages) <= input)
})

test('community duplicate call IDs across records replay once and keep reused receipts as inert data', () => {
  const model = { baseUrl: 'https://model.invalid', name: 'synthetic', apiFormat: 'chat-completions' }
  const exchange = { requestId: 'same', name: 'read_workspace', state: 'done', arguments: {}, result: '{"executed":true,"id":"actual"}' }
  const records = [0, 1].map(index => ({ id: `m-${index}`, role: 'bot', state: 'done', protocol: signature(model),
    apiMessages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'same', function: { name: 'read_workspace', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'same', content: exchange.result }], toolExchanges: [exchange] }))
  const messages = transcript(records, model)
  assert.equal(messages.filter(message => message.tool_calls?.length).length, 1)
  assert.equal(messages.filter(message => message.role === 'tool').length, 1)
  assert.match(messages.at(-1).content, /actual/)
})

for (const format of ['anthropic', 'gemini', 'responses']) {
  test(`community ${format} legacy signed pending calls keep their native block and gain an honest unknown result`, () => {
    const model = { baseUrl: 'https://model.invalid', name: 'synthetic', apiFormat: format }
    const nativeField = format === 'anthropic' ? 'anthropicContent' : format === 'gemini' ? 'geminiContent' : 'responsesOutput'
    const native = format === 'anthropic' ? [
      { type: 'thinking', thinking: 'Signed reasoning.', signature: 'signed' },
      { type: 'tool_use', id: 'signed-call', name: 'read_workspace', input: {} },
    ] : format === 'gemini' ? [{ functionCall: { id: 'signed-call', name: 'read_workspace', args: {} }, thoughtSignature: 'signed' }]
      : [{ type: 'reasoning', encrypted_content: 'signed' }, { type: 'function_call', call_id: 'signed-call', name: 'read_workspace', arguments: '{}' }]
    const record = { role: 'bot', state: 'done', protocol: signature(model), apiMessages: [{ role: 'assistant', content: null,
      tool_calls: [{ id: 'signed-call', function: { name: 'read_workspace', arguments: '{}' } }], [nativeField]: native }] }
    const before = structuredClone(record)
    const messages = transcript([record, { role: 'user', text: 'Another author turn.' }], model)
    assert.deepEqual(messages[0][nativeField], native)
    assert.equal(messages[1].role, 'tool')
    assert.equal(messages[1].tool_call_id, 'signed-call')
    const unknown = JSON.parse(messages[1].content)
    assert.equal(unknown.code, 'HISTORICAL_TOOL_RESULT_MISSING')
    assert.equal(unknown.outcomeUnknown, true)
    assert.equal(unknown.doNotRetry, true)
    assert.equal(unknown.executed, undefined)
    assert.deepEqual(record, before)
    const stopped = transcript([{ ...record, state: 'stopped', text: 'Partial answer.' }], model)
    assert.deepEqual(stopped, [{ role: 'assistant', content: 'Partial answer.' }])
  })
}

test('community summaries require completion markers and an incomplete summary cannot advance the cursor', async t => {
  const client = { chat: { completions: { async create() {
    return { choices: [{ message: { role: 'assistant', content: 'Unfinished summary must not commit.' } }] }
  } } } }
  const f = fixture(t, (settings, messages, options) => {
    assert.equal(options.requireComplete, true)
    return completion(settings, messages, { ...options, client })
  })
  f.message({ role: 'bot', state: 'done', text: hugeText })
  const author = f.message({ role: 'user', text: 'Current request.' })
  await assert.rejects(f.context.prepare('a', f.session.id, { system: 'Rules.', tools: [], currentMessageId: author.id }),
    error => error.code === 'MODEL_OUTPUT_INCOMPLETE')
  assert.equal(f.sessions.get('a', f.session.id).summaryThrough, '')
  assert.equal(f.sessions.get('a', f.session.id).summary, '')
})
