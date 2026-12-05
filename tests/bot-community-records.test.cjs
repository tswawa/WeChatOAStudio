const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { createOpsStore } = require('../electron/ops/store.cjs')
const { createChat } = require('../electron/ops/chat.cjs')
const { PAGE, readStoredResult, findStoredSource, modelToolContent, toolError } = require('../electron/bot/tool-records.cjs')
const { tokens } = require('../electron/bot/tokens.cjs')
const sha = value => createHash('sha256').update(value).digest('hex')

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'community-records-'))
  const store = createOpsStore(join(directory, 'test.sqlite'))
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })
  const save = (value, sessionId = 'session-a', accountId = 'a') => store.message(accountId, { role: 'bot', state: 'done', sessionId, ...value })
  return { store, save }
}
function rawExchange(result, extra = {}) {
  return { requestId: 'read-1', name: 'read_workspace', state: 'done', arguments: { kind: 'synthetic' },
    rawArguments: '{ "kind": "synthetic" }', result: JSON.stringify(result), ...extra }
}

test('community stored_result supports exact escaped pointers, bounded paging and whole-field hashes', t => {
  const { store, save } = fixture(t)
  const body = 'Exact body including unicode \ud83d\ude80 /~. '.repeat(1600)
  const message = save({ toolExchanges: [rawExchange({ 'a/b': { '~': body, '': 'empty-key' }, items: [false, 0, null] })] })
  const input = { messageId: message.id, requestId: 'read-1', pointer: '/a~1b/~0', length: Number.MAX_SAFE_INTEGER }
  let offset = 0, text = '', pages = 0
  do {
    const page = readStoredResult(store, 'a', 'session-a', { ...input, offset })
    assert.equal(page.sha256, sha(body))
    assert.equal(page.total, body.length)
    assert.ok(page.length <= PAGE)
    assert.equal(page.originalTruncated, false)
    text += page.text; offset = page.nextOffset; pages += 1
  } while (offset !== null)
  assert.ok(pages > 1)
  assert.equal(text, body)
  const empty = readStoredResult(store, 'a', 'session-a', { ...input, pointer: '/a~1b/' })
  assert.equal(empty.text, 'empty-key')
  for (const [index, value] of ['false', '0', 'null'].entries()) {
    assert.equal(readStoredResult(store, 'a', 'session-a', { ...input, pointer: `/items/${index}` }).text, value)
  }
  const pastEnd = readStoredResult(store, 'a', 'session-a', { ...input, offset: body.length + 10 })
  assert.equal(pastEnd.text, '')
  assert.equal(pastEnd.complete, false)
  assert.equal(pastEnd.nextOffset, null)
})

test('community stored arguments preserve the exact wire string and expose parsed subfields', t => {
  const { store, save } = fixture(t)
  const rawArguments = '{ "kind": "tasks", "payload": {"a/b":"argument body"} }'
  const message = save({ toolExchanges: [rawExchange({ ok: true }, { rawArguments, arguments: JSON.parse(rawArguments) })] })
  const input = { messageId: message.id, requestId: 'read-1', part: 'arguments' }
  const root = readStoredResult(store, 'a', 'session-a', input)
  assert.equal(root.text, rawArguments)
  assert.equal(root.sha256, sha(rawArguments))
  assert.equal(readStoredResult(store, 'a', 'session-a', { ...input, pointer: '/payload/a~1b' }).text, 'argument body')
})

test('community running records expose saved arguments but never fabricate an empty tool result', t => {
  const { store, save } = fixture(t)
  const exchange = { requestId: 'running', name: 'read_workspace', state: 'running', arguments: { kind: 'tasks' }, rawArguments: '{"kind":"tasks"}' }
  const message = save({ toolExchanges: [exchange] })
  const input = { messageId: message.id, requestId: 'running' }
  assert.throws(() => readStoredResult(store, 'a', 'session-a', input), /尚未返回/)
  assert.equal(readStoredResult(store, 'a', 'session-a', { ...input, part: 'arguments', pointer: '/kind' }).text, 'tasks')
})

test('community stored_result enforces account/session scope and own JSON Pointer fields', t => {
  const { store, save } = fixture(t)
  const message = save({ toolExchanges: [rawExchange({ object: { real: 1 }, array: ['zero'] })] })
  const input = { messageId: message.id, requestId: 'read-1' }
  assert.throws(() => readStoredResult(store, 'b', 'session-a', input), /账号会话/)
  assert.throws(() => readStoredResult(store, 'a', 'session-b', input), /账号会话/)
  assert.throws(() => readStoredResult(store, 'a', '', input), /账号会话/)
  assert.throws(() => readStoredResult(store, 'a', 'session-a', { ...input, requestId: 'missing' }), /不存在/)
  for (const pointer of ['object', '/~', '/~2', 3]) {
    assert.throws(() => readStoredResult(store, 'a', 'session-a', { ...input, pointer }), /Pointer/)
  }
  for (const pointer of ['/object/__proto__', '/array/01', '/array/-', '/array/length', '/object/toString']) {
    assert.throws(() => readStoredResult(store, 'a', 'session-a', { ...input, pointer }), error => error.code === 'STORED_RESULT_FIELD_NOT_FOUND')
  }
  for (const range of [{ offset: -1 }, { offset: 0.1 }, { length: 0 }, { length: Infinity }, { part: 'unknown' }]) {
    assert.throws(() => readStoredResult(store, 'a', 'session-a', { ...input, ...range }), /无效/)
  }
})

test('community missing-pointer recovery uses the exact escaped parent and scoped original reference', t => {
  const { store, save } = fixture(t)
  const message = save({ toolExchanges: [rawExchange({ 'a/b': { '~': 'correct body', real: 1 } })] })
  let error
  try { readStoredResult(store, 'a', 'session-a', { messageId: message.id, requestId: 'read-1', pointer: '/a~1b/guessed' }) }
  catch (caught) { error = caught }
  assert.equal(error.code, 'STORED_RESULT_FIELD_NOT_FOUND')
  assert.deepEqual(error.availablePointers, ['/a~1b/~0', '/a~1b/real'])
  assert.equal(error.recovery.parentPointer, '/a~1b')
  assert.equal(error.recovery.storedResult.messageId, message.id)
  assert.deepEqual(toolError(error).recovery, error.recovery)
  const recovered = readStoredResult(store, 'a', 'session-a', { ...error.recovery.storedResult, pointer: error.availablePointers[0] })
  assert.equal(recovered.text, 'correct body')
})

test('community legacy API and activity-only truncation is honestly unrecoverable', t => {
  const { store, save } = fixture(t)
  const legacy = { truncated: true, preview: '{"items":[{"body":"only saved prefix' }
  const message = save({ apiMessages: [
    { role: 'assistant', content: null, tool_calls: [{ id: 'old', function: { name: 'read_workspace', arguments: '{"kind":"source_content"}' } }] },
    { role: 'tool', tool_call_id: 'old', content: JSON.stringify(legacy) },
  ] })
  const input = { messageId: message.id, requestId: 'old' }
  const result = readStoredResult(store, 'a', 'session-a', input)
  assert.equal(result.originalTruncated, true)
  assert.match(result.text, /only saved prefix/)
  assert.throws(() => readStoredResult(store, 'a', 'session-a', { ...input, pointer: '/items/0/body' }),
    error => error.code === 'STORED_RESULT_FIELD_NOT_FOUND' && error.originalTruncated === true)
  const preview = JSON.parse(modelToolContent(legacy, { kind: 'stored_result', ...input }, 256))
  assert.equal(preview.originalTruncated, true)
  assert.match(preview.notice, /cannot recover/)
  const activityOnly = save({ activity: [{ id: 'activity', arguments: '{"kind":"tasks"}', result: 'Legacy prefix only' }] })
  assert.equal(readStoredResult(store, 'a', 'session-a', { messageId: activityOnly.id, requestId: 'activity' }).originalTruncated, true)
  assert.equal(readStoredResult(store, 'a', 'session-a', { messageId: activityOnly.id, requestId: 'activity', part: 'arguments' }).originalTruncated, true)
})

test('community previewing a stored page retains its original pointer/part rather than a preview-wrapper path', t => {
  const { store, save } = fixture(t)
  const message = save({ toolExchanges: [rawExchange({ data: { body: 'Unabridged original. '.repeat(3000) } })] })
  const input = { messageId: message.id, requestId: 'read-1', part: 'result', pointer: '/data/body' }
  const page = readStoredResult(store, 'a', 'session-a', input)
  const reference = { kind: 'stored_result', ...input, offset: page.offset, length: page.length }
  const visible = modelToolContent(page, reference, 256)
  assert.ok(tokens(visible) <= 256)
  const preview = JSON.parse(visible)
  assert.equal(preview.storedResult.pointer, '/data/body')
  assert.equal(preview.storedResult.part, 'result')
  assert.deepEqual(preview.availablePointers, [])
  assert.equal(readStoredResult(store, 'a', 'session-a', preview.storedResult).text, page.text)
})

test('community same-session source reuse rejects incomplete, binary, missing and cross-session data', t => {
  const { store, save } = fixture(t)
  const url = 'https://fixtures.example/source.md'
  const good = save({ toolExchanges: [rawExchange({ items: [{ url, content: 'Complete source.', fetchedAt: 42 }], failures: [] },
    { arguments: { kind: 'source_content', urls: [url] } })] })
  assert.equal(findStoredSource(store, 'a', 'session-a', [url]).items[0].content, 'Complete source.')
  assert.equal(findStoredSource(store, 'b', 'session-a', [url]), null)
  assert.equal(findStoredSource(store, 'a', 'session-b', [url]), null)
  assert.equal(findStoredSource(store, 'a', 'session-a', [url, url + '?missing']), null)
  for (const [suffix, result] of [
    ['binary', { items: [{ url: url + '?binary', content: '%PDF-1.7 binary' }] }],
    ['blank', { items: [{ url: url + '?blank', content: '' }] }],
    ['truncated', { truncated: true, items: [{ url: url + '?truncated', content: 'Prefix' }] }],
    ['preview', { previewOnly: true, items: [{ url: url + '?preview', content: 'Prefix' }] }],
  ]) {
    save({ toolExchanges: [rawExchange(result, { arguments: { kind: 'source_content', urls: [url + '?' + suffix] } })] })
    assert.equal(findStoredSource(store, 'a', 'session-a', [url + '?' + suffix]), null)
  }
  assert.equal(findStoredSource(store, 'a', 'session-a', [url]).storedSources[0].messageId, good.id)
})

test('community valid legacy full API source results are reusable but activity previews are not', t => {
  const { store, save } = fixture(t)
  const url = 'https://fixtures.example/legacy.md'
  const result = { items: [{ url, content: 'Complete legacy API source.', fetchedAt: 42 }], failures: [] }
  const message = save({ apiMessages: [
    { role: 'assistant', content: null, tool_calls: [{ id: 'legacy-source', function: { name: 'read_workspace',
      arguments: JSON.stringify({ kind: 'source_content', urls: [url] }) } }] },
    { role: 'tool', tool_call_id: 'legacy-source', content: JSON.stringify(result) },
  ] })
  assert.equal(findStoredSource(store, 'a', 'session-a', [url]).storedSources[0].messageId, message.id)
  save({ activity: [{ id: 'activity-source', name: 'read_workspace', state: 'done',
    arguments: JSON.stringify({ kind: 'source_content', urls: [url + '?preview'] }),
    result: JSON.stringify({ items: [{ url: url + '?preview', content: 'Activity-only prefix.' }] }) }] })
  assert.equal(findStoredSource(store, 'a', 'session-a', [url + '?preview']), null)
})

async function chatFixture(t, complete, web = null) {
  const f = fixture(t)
  const settings = { private: () => ({ model: { baseUrl: 'https://model.invalid', apiKey: 'not-a-key', name: 'synthetic',
    contextWindow: 32768 }, bot: { memoryEnabled: false } }) }
  const chat = createChat({ store: f.store, settings, mp: {}, notify() {}, getAccount: () => ({ name: 'Synthetic' }),
    act: async () => { throw new Error('No business writes in this fixture') }, complete, web })
  t.after(async () => { await chat.close() })
  return { ...f, chat }
}
const toolReply = (id, input) => ({ role: 'assistant', content: null, tool_calls: [
  { id, type: 'function', function: { name: 'read_workspace', arguments: JSON.stringify(input) } },
] })

test('community chat stored_result carries structured pointer recovery back to the injected model', async t => {
  let calls = 0, original
  const f = await chatFixture(t, async (_settings, messages) => {
    calls += 1
    if (calls === 1) return toolReply('bad-pointer', { kind: 'stored_result', messageId: original.id, requestId: 'read-1', pointer: '/a~1b/guessed' })
    if (calls === 2) {
      const error = JSON.parse(messages.findLast(message => message.role === 'tool').content)
      assert.equal(error.code, 'STORED_RESULT_FIELD_NOT_FOUND')
      assert.deepEqual(error.availablePointers, ['/a~1b/~0'])
      return toolReply('recovery', { ...error.recovery.storedResult, pointer: error.availablePointers[0] })
    }
    const result = JSON.parse(messages.findLast(message => message.role === 'tool').content)
    assert.equal(result.text, 'Recovered original text.')
    return { role: 'assistant', content: 'Recovered.' }
  })
  const sessionId = f.chat.snapshot('a').session.id
  original = f.save({ toolExchanges: [rawExchange({ 'a/b': { '~': 'Recovered original text.' } })] }, sessionId)
  await f.chat.send('a', { text: 'Read stored evidence.' })
  assert.equal(calls, 3)
})

test('community chat reuses valid raw source_content unless explicit refresh=true uses injected transport', async t => {
  const url = 'https://fixtures.example/source.md'
  let reads = 0, models = 0
  const f = await chatFixture(t, async (_settings, messages) => {
    models += 1
    if (models % 2 === 1) return toolReply(`source-${models}`, { kind: 'source_content', urls: [url], ...(models === 3 ? { refresh: true } : {}) })
    const result = JSON.parse(messages.findLast(message => message.role === 'tool').content)
    if (models === 2) { assert.equal(result.reused, true); assert.equal(result.items[0].content, 'Previously captured source.') }
    else assert.equal(result.items[0].content, 'Fresh synthetic source.')
    return { role: 'assistant', content: 'Source read.' }
  }, { network: { async fetchBytes(address) {
    reads += 1
    assert.equal(address, url)
    return { bytes: Buffer.from('Fresh synthetic source.'), type: 'text/plain', url }
  } } })
  const sessionId = f.chat.snapshot('a').session.id
  f.save({ toolExchanges: [rawExchange({ items: [{ url, content: 'Previously captured source.', fetchedAt: 42 }], failures: [] },
    { arguments: { kind: 'source_content', urls: [url] } })] }, sessionId)
  await f.chat.send('a', { text: 'Read sources.' })
  assert.equal(reads, 0)
  await f.chat.send('a', { text: 'Refresh sources.' })
  assert.equal(reads, 1)
  await f.chat.send('a', { text: 'Read sources again.' })
  assert.equal(reads, 1)
})
