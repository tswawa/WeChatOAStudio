// Synthetic fixtures only: temporary SQLite/settings and injected public services, no live transports.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { performance } = require('node:perf_hooks')
const { createOpsStore } = require('../electron/ops/store.cjs')
const { messageView, messageResultView, stripLegacyReceiptText } = require('../electron/ops/message-view.cjs')

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'community-performance-'))
  const path = join(directory, 'empty.sqlite')
  let store = createOpsStore(path)
  const closing = []
  t.after(async () => {
    for (const close of closing) await close()
    store.close(); rmSync(directory, { recursive: true, force: true })
  })
  return { directory, path, get store() { return store }, beforeClose(close) { closing.push(close) },
    reopen() { store.close(); store = createOpsStore(path) } }
}
const knownOf = messages => Object.fromEntries(messages.map(message => [message.id, message.viewRevision]))
const record = (id, patch = {}) => ({ id, sessionId: 's', role: 'bot', text: id, state: 'done', at: 100, ...patch })

test('projections preserve full cards, author attachments and traces without exposing protocol archives', t => {
  const f = fixture(t)
  const html = '<p>Complete authored article and citation.</p>'.repeat(5000)
  const card = record('card', { role: 'card', card: { type: 'action', action: 'draft.create', state: 'open',
    payload: { title: 'Synthetic article', author: 'Synthetic author', html, digest: 'All retained',
      cover: { url: 'https://example.invalid/cover', mediaId: 'synthetic-cover' },
      images: [{ id: 'image', author: 'Synthetic photographer', license: 'author-chosen' }], metadata: { preserved: true } } } })
  const original = record('bot', { reasoning: 'Observed reasoning', activity: [{ id: 'call', name: 'read_workspace',
    arguments: '{"kind":"stats"}', result: 'Complete public trace', state: 'done' }],
    usage: { inputTokens: 123, reasoningTokens: 4 }, protocol: 'synthetic',
    apiMessages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'call', type: 'function', function: { name: 'read_workspace', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'call', content: JSON.stringify({ nested: { source: 'x'.repeat(200000) } }) }],
    toolExchanges: [{ requestId: 'call', result: { full: 'y'.repeat(200000) } }],
    interruptedToolResults: [{ requestId: 'call', result: { committed: true } }] })
  const user = record('user', { role: 'user', text: 'Do not alter this author input.', attachments: [
    { id: 'attachment', name: 'author.txt', text: 'All author attachment data', metadata: { preserved: true } },
  ] })
  for (const message of [original, card, user]) f.store.put('messages', 'a', message)
  const views = f.store.sessionMessageViews('a', 's')
  assert.deepEqual(views[1].card, card.card)
  assert.deepEqual(views[2].attachments, user.attachments)
  assert.deepEqual(views[0].activity, original.activity)
  assert.equal(views[0].reasoning, original.reasoning)
  for (const key of ['apiMessages', 'toolExchanges', 'interruptedToolResults']) assert.equal(Object.hasOwn(views[0], key), false)
  assert.deepEqual(f.store.sessionMessages('a', 's'), [original, card, user].map(message => ({ ...message, accountId: 'a' })))
  views[1].card.payload.html = 'Renderer mutation'
  assert.equal(f.store.sessionMessageViews('a', 's')[1].card.payload.html, html)
  f.reopen()
  assert.deepEqual(f.store.get('messages', 'a', 'bot').apiMessages, original.apiMessages)
  assert.deepEqual(f.store.get('messages', 'a', 'bot').toolExchanges, original.toolExchanges)
  assert.equal(f.store.sessionMessageViews('a', 's')[1].card.payload.html, html)
})

test('stop suffix hiding requires exact stored host receipts and never edits transcript or author text', t => {
  const f = fixture(t)
  const receipts = [{ requestId: 'one', name: 'read_workspace', state: 'done', result: { committed: true, id: 'saved' } }]
  const suffix = JSON.stringify({ interruptedToolResults: receipts })
  const stopped = record('stop', { state: 'stopped', text: 'Received content.\n\n' + suffix,
    activity: [{ id: 'one', state: 'done' }], interruptedToolResults: receipts })
  assert.equal(stripLegacyReceiptText(stopped), 'Received content.')
  assert.equal(stripLegacyReceiptText({ ...stopped, text: suffix }), '')
  for (const patch of [
    { role: 'user' }, { state: 'done' }, { interruptedToolResults: undefined },
    { interruptedToolResults: [{ ...receipts[0], result: { committed: false, id: 'saved' } }] },
    { text: 'A quoted receipt: ' + suffix }, { text: stopped.text + '\nMore authored text.' },
    { text: stopped.text.slice(0, -1) },
    { text: 'Received content.\n\n' + JSON.stringify({ interruptedToolResults: receipts, authored: true }) },
  ]) {
    const message = { ...stopped, ...patch }
    assert.equal(stripLegacyReceiptText(message), message.text)
  }
  f.store.put('messages', 'a', stopped)
  const first = f.store.sessionMessageViews('a', 's')[0]
  assert.equal(first.text, 'Received content.')
  assert.equal(f.store.get('messages', 'a', 'stop').text, stopped.text)
  f.store.put('messages', 'a', stopped)
  assert.equal(f.store.sessionMessageViewState('a', 's', knownOf([first])).messages.length, 0)
  f.reopen()
  assert.deepEqual(f.store.sessionMessageViews('a', 's')[0], first)
})

test('known/order updates cover no-op, archive-only changes, ties, reordering, deletes and session moves', t => {
  const f = fixture(t), store = f.store
  store.put('messages', 'a', record('one'))
  store.put('messages', 'a', record('two'))
  store.put('messages', 'a', record('three', { at: 101 }))
  const first = store.sessionMessageViews('a', 's'), known = knownOf(first)
  assert.deepEqual(store.sessionMessageViewState('a', 's', known), { accountId: 'a', sessionId: 's',
    order: ['one', 'two', 'three'], messages: [] })
  store.put('messages', 'a', record('one', { apiMessages: [{ content: 'An updated complete model archive' }] }))
  assert.equal(store.sessionMessageViewState('a', 's', known).messages.length, 0)
  store.put('messages', 'a', record('two', { text: 'Streamed update', at: 99 }))
  let delta = store.sessionMessageViewState('a', 's', known)
  assert.deepEqual(delta.order, ['two', 'one', 'three'])
  assert.deepEqual(delta.messages.map(message => message.id), ['two'])
  store.remove('messages', 'a', 'one')
  store.put('messages', 'a', record('three', { sessionId: 'other' }))
  delta = store.sessionMessageViewState('a', 's', known)
  assert.deepEqual(delta.order, ['two'])
  assert.equal(store.sessionMessageViews('a', 'other')[0].id, 'three')
  store.removeSessionMessages('a', 's')
  assert.deepEqual(store.sessionMessageViews('a', 's'), [])
  store.clear('messages', 'a')
  assert.deepEqual(store.sessionMessageViews('a', 'other'), [])
})

test('bounded LRU projections reload safely and transaction rollback cannot leave phantom display state', t => {
  const f = fixture(t), store = f.store
  const saved = store.put('messages', 'a', record('one'))
  const first = store.sessionMessageViews('a', 's')
  for (let index = 0; index < 12; index++) {
    const accountId = 'synthetic-' + index
    store.put('messages', accountId, record('m-' + index, { text: accountId }))
    assert.equal(store.sessionMessageViews(accountId, 's')[0].accountId, accountId)
    assert.ok(store.presentationCacheState().sessions <= store.presentationCacheState().limit)
  }
  assert.equal(store.presentationCacheState().limit, 4)
  assert.deepEqual(store.sessionMessageViews('a', 's'), first)
  assert.throws(() => store.transaction(() => {
    store.put('messages', 'a', { ...saved, text: 'Rolled back update' })
    store.put('messages', 'a', record('phantom'))
    assert.equal(store.sessionMessageViews('a', 's').length, 2)
    throw new Error('Synthetic rollback')
  }), /rollback/)
  assert.deepEqual(store.sessionMessageViews('a', 's'), first)
  assert.deepEqual(store.sessionMessages('a', 's'), [saved])
  assert.equal(store.get('messages', 'b', saved.id), null)
  assert.throws(() => store.put('messages', 'b', saved), /\u4e0d\u5c5e\u4e8e/)
})

test('public workspace snapshot accepts only matching account/session deltas and preserves non-chat payloads', async t => {
  const f = fixture(t)
  const session = { id: 's', title: 'Synthetic session', createdAt: 1, updatedAt: 1 }
  f.store.put('bot_sessions', 'a', session)
  f.store.put('bot_state', 'a', { id: 'bot-state:a', sessionId: 's' })
  f.store.put('messages', 'a', record('one', { apiMessages: [{ content: 'Stored only' }] }))
  const settingsPath = join(f.directory, 'empty-settings.json')
  writeFileSync(settingsPath, JSON.stringify({ bot: { presetVersion: 1, memoryEnabled: false } }))
  const { createOpsService } = require('../electron/ops/index.cjs')
  const { createWorkspaceService } = require('../electron/workspace.cjs')
  const accounts = { find: id => id === 'a' ? { id, name: 'Synthetic account' } : null }
  const mp = { getApiConfig: () => ({ connected: false }), getApiPublications: () => [] }
  const ops = createOpsService({ dbPath: f.path, settingsPath, imageDirectory: join(f.directory, 'images'),
    mp, getAccount: accounts.find, notify: () => {} })
  const workspace = createWorkspaceService({ dbPath: join(f.directory, 'workspace.sqlite'), mp, ops, accounts, notify: () => {} })
  f.beforeClose(async () => { await workspace.close(); await ops.close() })
  const draft = { id: 'draft', author: 'Synthetic author', html: '<p>Entire article.</p>'.repeat(8000),
    cover: { mediaId: 'synthetic-cover' }, metadata: { keep: true } }
  await workspace.savedDraft('a', draft)
  const full = await workspace.handle('workspace.get', 'a')
  assert.deepEqual(full.drafts[0], { ...draft, origin: 'manual' })
  assert.equal(full.chatMessages.length, 1)
  assert.equal(full.chatMessages[0].apiMessages, undefined)
  const chatView = { accountId: 'a', sessionId: 's', known: knownOf(full.chatMessages) }
  const delta = await workspace.handle('workspace.get', 'a', { chatView })
  assert.deepEqual(delta.chatMessageViewDelta, { accountId: 'a', sessionId: 's', order: ['one'] })
  assert.deepEqual(delta.chatMessages, [])
  assert.deepEqual(delta.drafts, full.drafts)
  assert.equal((await workspace.handle('workspace.get', 'a', { chatView: { ...chatView, accountId: 'b' } })).chatMessageViewDelta, undefined)
  assert.equal((await workspace.handle('workspace.get', 'a', { chatView: { ...chatView, sessionId: 'other' } })).chatMessages.length, 1)
  const source = { ...record('result'), apiMessages: [{ content: 'x'.repeat(10000) }], toolExchanges: [{ result: 'nested' }] }
  assert.equal(messageResultView({ messages: [source], stopped: true }).messages[0].apiMessages, undefined)
  assert.equal(messageResultView({ message: source, result: { saved: true } }).message.toolExchanges, undefined)
  assert.equal(messageResultView(source).apiMessages, undefined)
  assert.ok(source.apiMessages)
})

test('synthetic large history reports measured full/projection/delta byte and timing comparisons', t => {
  const f = fixture(t)
  const archive = 'Synthetic nested source bytes. '.repeat(2048)
  f.store.transaction(() => {
    for (let index = 0; index < 256; index++) f.store.put('messages', 'a', record('m-' + index, {
      at: index + 1, text: 'Visible message ' + index, activity: [{ id: 'tool-' + index, state: 'done', result: 'Observed result' }],
      apiMessages: [{ role: 'tool', content: JSON.stringify({ nested: { archive } }) }],
      toolExchanges: [{ requestId: 'tool-' + index, result: { nested: { archive } } }],
      ...(index === 0 ? { card: { payload: { title: 'Full article retained', html: '<p>Author body.</p>'.repeat(16000), author: 'Synthetic author' } } } : {}),
    }))
  })
  const measure = (fn, rounds = 7) => {
    let value
    const times = Array.from({ length: rounds }, () => { const start = performance.now(); value = fn(); return performance.now() - start })
    return { value, medianMs: Number(times.sort((a, b) => a - b)[Math.floor(rounds / 2)].toFixed(3)) }
  }
  const baseline = measure(() => JSON.stringify(f.store.sessionMessages('a', 's')))
  const start = performance.now()
  const views = f.store.sessionMessageViews('a', 's')
  const coldMs = Number((performance.now() - start).toFixed(3))
  const projected = measure(() => JSON.stringify(f.store.sessionMessageViews('a', 's')))
  const known = knownOf(views)
  const noop = measure(() => JSON.stringify(f.store.sessionMessageViewState('a', 's', known)))
  const update = f.store.get('messages', 'a', 'm-255')
  f.store.put('messages', 'a', { ...update, text: 'Next streaming chunk' })
  const changed = measure(() => JSON.stringify(f.store.sessionMessageViewState('a', 's', known)))
  const bytes = value => Buffer.byteLength(value)
  assert.ok(bytes(projected.value) < bytes(baseline.value) / 40)
  assert.ok(bytes(changed.value) < bytes(projected.value) / 20)
  assert.equal(JSON.parse(noop.value).messages.length, 0)
  assert.equal(JSON.parse(changed.value).messages.length, 1)
  assert.equal(f.store.sessionMessages('a', 's').length, 256)
  assert.deepEqual(f.store.get('messages', 'a', 'm-255').apiMessages, update.apiMessages)
  t.diagnostic(JSON.stringify({ messages: 256, rounds: 7, unit: 'bytes/ms',
    baseline: { bytes: bytes(baseline.value), medianMs: baseline.medianMs },
    projection: { bytes: bytes(projected.value), coldMs, medianMs: projected.medianMs },
    noopDelta: { bytes: bytes(noop.value), medianMs: noop.medianMs },
    oneMessageDelta: { bytes: bytes(changed.value), medianMs: changed.medianMs } }))
})
