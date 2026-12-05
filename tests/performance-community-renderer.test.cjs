// Pure timers, synthetic renderer state and compiled script-setup only; no app/profile/network access.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { pathToFileURL } = require('node:url')
const { parse: parseModule } = require('@babel/parser')
const { parse: parseSfc, compileScript, compileTemplate } = require('@vue/compiler-sfc')
const vue = require('vue')
const root = join(__dirname, '..')
const source = path => readFileSync(join(root, path), 'utf8')
const imported = path => import(pathToFileURL(join(root, path)).href)
const deferred = () => {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
async function flush() { for (let index = 0; index < 12; index++) await Promise.resolve(); await vue.nextTick() }

// Resolve source imports with explicit synthetic dependencies using the JS parser, not the app's globals.
function evaluate(code, dependencies) {
  const ast = parseModule(code, { sourceType: 'module' })
  const bindings = {}, edits = [], exports = []
  for (const node of ast.program.body) {
    if (node.type === 'ImportDeclaration') {
      const dependency = dependencies[node.source.value]
      assert.notEqual(dependency, undefined, 'Missing fixture dependency ' + node.source.value)
      for (const item of node.specifiers) bindings[item.local.name] = item.type === 'ImportDefaultSpecifier'
        ? dependency : item.type === 'ImportNamespaceSpecifier' ? dependency : dependency[item.imported.name]
      edits.push({ start: node.start, end: node.end, text: '' })
    } else if (node.type === 'ExportDefaultDeclaration') {
      edits.push({ start: node.start, end: node.declaration.start, text: 'const __default__ = ' })
      exports.push('default: __default__')
    } else if (node.type === 'ExportNamedDeclaration') {
      assert.ok(node.declaration)
      edits.push({ start: node.start, end: node.declaration.start, text: '' })
      if (node.declaration.type === 'VariableDeclaration') {
        for (const item of node.declaration.declarations) exports.push(item.id.name)
      } else exports.push(node.declaration.id.name)
    }
  }
  for (const edit of edits.sort((a, b) => b.start - a.start)) code = code.slice(0, edit.start) + edit.text + code.slice(edit.end)
  return new Function(...Object.keys(bindings), code + '\nreturn {' + exports.join(',') + '}')(...Object.values(bindings))
}
function scriptComponent(path, dependencies) {
  const descriptor = parseSfc(source(path)).descriptor
  const script = compileScript(descriptor, { id: 'synthetic-community-performance' })
  return evaluate(script.content, dependencies).default
}
function mountScript(t, component, props = {}) {
  let state
  const renderer = vue.createRenderer({ insert() {}, remove() {}, createElement: () => ({}), createText: () => ({}),
    createComment: () => ({}), setText() {}, setElementText() {}, parentNode: () => null, nextSibling: () => null, patchProp() {} })
  const app = renderer.createApp({ ...component, setup(input, context) {
    state = component.setup(input, context)
    return () => null
  } }, props)
  app.mount({})
  let mounted = true
  state.unmountFixture = () => { if (mounted) { app.unmount(); mounted = false } }
  t.after(state.unmountFixture)
  return state
}
function memoryStorage() {
  const values = new Map()
  return { values, getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) }
}
function fakeClock() {
  let now = 0, id = 0
  const timers = new Map()
  return { timers, get now() { return now }, setTimer(fn, delay) { timers.set(++id, { fn, due: now + delay }); return id },
    clearTimer(key) { timers.delete(key) }, async tick(ms) {
      const target = now + ms
      while (true) {
        const next = [...timers].filter(([, value]) => value.due <= target).sort((a, b) => a[1].due - b[1].due)[0]
        if (!next) break
        now = next[1].due; timers.delete(next[0]); next[1].fn(); await flush()
      }
      now = target; await flush()
    } }
}

test('continuous events cannot postpone the first read; in-flight events coalesce into one bounded follow-up', async () => {
  const { createWorkspaceRefresh } = await imported('src/store/workspaceRefresh.js')
  const clock = fakeClock(), reads = [], applied = []
  const refresh = createWorkspaceRefresh({ ...clock, read(accountId) {
    const request = deferred(); reads.push({ accountId, at: clock.now, ...request }); return request.promise
  }, apply: (id, value) => applied.push([id, value]), failed: error => assert.fail(error) })
  refresh.schedule('a')
  for (let index = 0; index < 8; index++) { await clock.tick(10); refresh.schedule('a') }
  assert.deepEqual(reads.map(read => read.at), [80])
  assert.equal(clock.timers.size, 0)
  for (let index = 0; index < 100; index++) refresh.schedule('a')
  assert.equal(refresh.load('a'), refresh.pending('a'))
  reads[0].resolve('first'); await flush()
  assert.equal(clock.timers.size, 1)
  await clock.tick(79); assert.equal(reads.length, 1)
  await clock.tick(1); assert.equal(reads.length, 2)
  reads[1].resolve('latest'); await flush()
  await clock.tick(500)
  assert.deepEqual(applied, [['a', 'first'], ['a', 'latest']])
  assert.equal(reads.length, 2)
  assert.equal(clock.timers.size, 0)
})

test('coalescing follows in-flight failures, deduplicates explicit reads and fences invalidated account generations', async () => {
  const { createWorkspaceRefresh } = await imported('src/store/workspaceRefresh.js')
  const clock = fakeClock(), reads = [], applied = [], errors = []
  const refresh = createWorkspaceRefresh({ ...clock, read(accountId) {
    const request = deferred(); reads.push({ accountId, ...request }); return request.promise
  }, apply: (id, value) => applied.push([id, value]), failed: (id, error) => errors.push([id, error.message]) })
  refresh.schedule('a')
  const first = refresh.load('a')
  assert.equal(first, refresh.load('a'))
  assert.equal(clock.timers.size, 0)
  await flush(); refresh.schedule('a')
  reads[0].reject(new Error('Synthetic read failure')); await first
  assert.deepEqual(errors, [['a', 'Synthetic read failure']])
  await clock.tick(80)
  assert.equal(reads.length, 2)
  refresh.invalidate('a')
  const newer = refresh.load('a'); await flush()
  reads[2].resolve('new account generation'); await newer
  reads[1].resolve('stale account generation'); await flush()
  assert.deepEqual(applied, [['a', 'new account generation']])
  const removed = refresh.load('a'); await flush(); refresh.invalidate('a')
  reads[3].reject(new Error('Late old-account failure')); await removed
  assert.equal(errors.length, 1)
  assert.equal(refresh.loading('a'), false)
  assert.equal(clock.timers.size, 0)
})

test('renderer known/order merge reuses objects and no-op arrays, resets scope and rejects incomplete deltas', async () => {
  const { chatViewRequest, mergeChatMessageViews } = await imported('src/assistant/messageViews.js')
  const one = { id: 'one', accountId: 'a', sessionId: 's', viewRevision: 'r1', text: 'one' }
  const two = { id: 'two', accountId: 'a', sessionId: 's', viewRevision: 'r2', text: 'two' }
  const previous = { bot: { session: { id: 's' } }, chatMessages: [one, two] }
  assert.deepEqual(chatViewRequest('a', previous), { chatView: { accountId: 'a', sessionId: 's', known: { one: 'r1', two: 'r2' } } })
  const incoming = { bot: previous.bot, chatMessages: [], chatMessageViewDelta: { accountId: 'a', sessionId: 's', order: ['one', 'two'] } }
  assert.equal(mergeChatMessageViews('a', previous, incoming), previous.chatMessages)
  assert.equal(mergeChatMessageViews('a', previous, { bot: previous.bot, chatMessages: [{ ...one }, { ...two }] }), previous.chatMessages)
  const update = { ...two, text: 'next streamed chunk', viewRevision: 'r3' }
  const merged = mergeChatMessageViews('a', previous, { ...incoming, chatMessages: [update],
    chatMessageViewDelta: { ...incoming.chatMessageViewDelta, order: ['two', 'one'] } })
  assert.equal(merged[0], update); assert.equal(merged[1], one)
  assert.deepEqual(mergeChatMessageViews('a', previous, { ...incoming, chatMessageViewDelta: { ...incoming.chatMessageViewDelta, order: ['two'] } }), [two])
  for (const patch of [
    { accountId: 'b' }, { sessionId: 'another-session' }, { order: ['missing'] }, { order: ['one', 'one'] },
  ]) assert.throws(() => mergeChatMessageViews('a', previous, { ...incoming,
    chatMessageViewDelta: { ...incoming.chatMessageViewDelta, ...patch } }), { code: 'CHAT_VIEW_RESET' })
  assert.throws(() => mergeChatMessageViews('a', previous, { ...incoming, chatMessages: [{ ...update, accountId: 'b' }] }), { code: 'CHAT_VIEW_RESET' })
  assert.throws(() => mergeChatMessageViews('a', previous, { ...incoming, chatMessages: [update, update] }), { code: 'CHAT_VIEW_RESET' })
  const newSession = { ...one, sessionId: 'new' }
  assert.equal(mergeChatMessageViews('a', previous, { bot: { session: { id: 'new' } }, chatMessages: [newSession] })[0], newSession)
})

async function workspaceFixture(t) {
  const refresh = await imported('src/store/workspaceRefresh.js')
  const views = await imported('src/assistant/messageViews.js')
  const composer = await imported('src/assistant/composerDrafts.js')
  const storage = memoryStorage(), drafts = composer.createComposerDraftStore(() => storage)
  const session = vue.reactive({ accountId: null }), accounts = vue.reactive([{ id: 'a' }, { id: 'b' }])
  const settings = vue.reactive({ model: {}, bot: {}, images: {}, search: {} }), requests = []
  let notify
  const emptyWorkspace = () => ({ drafts: [], chatMessages: [], loaded: false })
  const scope = vue.effectScope()
  const workspace = scope.run(() => evaluate(source('src/store/workspace.js'), {
    vue, './session.js': { session, accounts }, './settings.js': { settings }, './emptyWorkspace.js': { emptyWorkspace },
    './seed/aiObserver.js': { aiObserverData() {} }, './seed/demoTech.js': { demoTechData() {} },
    './seed/tasks.js': { seedTasks() {}, seedRuns() {} }, '../utils/time.js': { uid() {}, fmtDateTime() {}, onDayOf() {} },
    '../services/desktop.js': { isDesktop: true }, './workspaceRefresh.js': refresh,
    '../assistant/messageViews.js': views, '../assistant/composerDrafts.js': { ...composer, ...drafts },
    '../services/workspace.js': { invokeAction(action, payload, accountId) {
      const request = deferred(); requests.push({ action, payload, accountId, ...request }); return request.promise
    }, subscribeWorkspace(callback) { notify = callback } },
  }))
  t.after(() => scope.stop())
  const snapshot = (accountId, patch = {}) => ({ tasks: [], runs: [], chatMessages: [], drafts: [],
    bot: { session: { id: 's-' + accountId } }, settings: { model: { name: 'model-' + accountId }, bot: {}, images: {}, search: {} }, ...patch })
  return { ...workspace, requests, session, settings, accounts, drafts, composer, snapshot, notify: value => notify(value) }
}

test('actual workspace wiring fences late old-account snapshots/settings and retries a mismatched delta once', async t => {
  const f = await workspaceFixture(t)
  f.session.accountId = 'a'; await flush()
  f.session.accountId = 'b'; await flush()
  f.requests[1].resolve(f.snapshot('b')); await flush()
  f.requests[0].resolve(f.snapshot('a')); await flush()
  assert.equal(f.settings.model.name, 'model-b')
  assert.equal(f.db.data.a.loaded, false)
  assert.equal(f.db.data.b.loaded, true)
  f.session.accountId = 'a'; await flush()
  const one = { id: 'one', sessionId: 's-a', accountId: 'a', role: 'user', text: 'Saved author text', viewRevision: 'r1' }
  const article = { id: 'full', html: '<p>All author article bytes.</p>'.repeat(1000), author: 'Synthetic author' }
  f.requests[2].resolve(f.snapshot('a', { chatMessages: [one], drafts: [article] })); await flush()
  const previous = f.db.data.a.chatMessages
  const pending = f.loadWorkspace('a'); await flush()
  assert.equal(f.requests[3].payload.chatView.accountId, 'a')
  f.requests[3].resolve(f.snapshot('a', { chatMessageViewDelta: { accountId: 'b', sessionId: 's-a', order: ['one'] } })); await flush()
  assert.deepEqual(f.requests[4].payload, {})
  f.requests[4].resolve(f.snapshot('a', { chatMessages: [{ ...one }], drafts: [article] })); await pending
  assert.equal(f.db.data.a.chatMessages[0], previous[0])
  assert.deepEqual(JSON.parse(JSON.stringify(f.db.data.a.drafts[0])), article)
})

test('failed public actions still refresh accepted user receipts without clearing another account draft', async t => {
  const f = await workspaceFixture(t)
  f.session.accountId = 'a'; await flush(); f.requests[0].resolve(f.snapshot('a')); await flush()
  const key = f.composer.composerDraftKey('a', 's-a'), draft = f.drafts.composerDraft(key)
  draft.text = 'Accepted before model failure'
  draft.submission = { text: draft.text, ids: [], previousIds: [] }
  const other = f.drafts.composerDraft(f.composer.composerDraftKey('b', 's-b'))
  other.text = draft.text
  const rejection = assert.rejects(f.executeAction('chat.send', { text: draft.text }), /Synthetic model failure/)
  await flush(); f.requests[1].reject(new Error('Synthetic model failure')); await flush()
  assert.equal(f.requests[2].action, 'workspace.get')
  f.requests[2].resolve(f.snapshot('a', { chatMessages: [{ id: 'accepted', accountId: 'a', sessionId: 's-a', role: 'user', text: draft.text, viewRevision: 'r1' }] }))
  await rejection
  assert.equal(draft.text, '')
  assert.equal(other.text, 'Accepted before model failure')
})

test('chat store pins new-conversation focus and send busy callbacks to their original account', async t => {
  const session = vue.reactive({ accountId: 'a' }), accounts = [{ id: 'a' }, { id: 'b' }], requests = []
  const scope = vue.effectScope()
  const store = scope.run(() => evaluate(source('src/assistant/chatStore.js'), { vue,
    '../store/session.js': { session, accounts }, '../utils/time.js': { uid: () => 'id' }, './seedChat.js': { greeting: () => [] },
    '../store/workspace.js': { ws: vue.ref({ chatMessages: [] }), executeAction(action, payload, accountId) {
      const request = deferred(); requests.push({ action, payload, accountId, ...request }); return request.promise
    } }, '../services/desktop.js': { isDesktop: true }, '../store/ui.js': { toast() {} },
  }))
  t.after(() => scope.stop())
  store.chat.value.focusDraftId = 'a-focus'
  const pending = store.clearChat()
  session.accountId = 'b'; store.chat.value.focusDraftId = 'b-focus'
  requests[0].resolve({}); await pending
  assert.equal(store.chat.value.focusDraftId, 'b-focus')
  session.accountId = 'a'; assert.equal(store.chat.value.focusDraftId, null)
  const sending = store.sendMessage('Synthetic input')
  assert.equal(requests[1].accountId, 'a')
  session.accountId = 'b'; store.chat.value.busy = true
  requests[1].resolve({}); await sending
  assert.equal(store.chat.value.busy, true)
  session.accountId = 'a'; assert.equal(store.chat.value.busy, false)
})

async function composerFixture(t, submit) {
  const composer = await imported('src/assistant/composerDrafts.js'), storage = memoryStorage()
  const drafts = composer.createComposerDraftStore(() => storage)
  const session = vue.reactive({ accountId: 'a' })
  const data = vue.reactive({ a: { bot: { session: { id: 's-a' } }, chatMessages: [] }, b: { bot: { session: { id: 's-b' } }, chatMessages: [] } })
  const requests = []
  const state = mountScript(t, scriptComponent('src/views/ops/ChatComposer.vue', { vue,
    'lucide-vue-next': {}, './ChatQuickTasks.vue': {}, './ChatAttachments.vue': {},
    '../../assistant/composerDrafts.js': { ...composer, ...drafts }, '../../store/session.js': { session },
    '../../store/workspace.js': { ws: vue.computed(() => data[session.accountId]) }, '../../services/desktop.js': { isDesktop: true },
    '../../services/workspace.js': { invokeAction(action, payload, accountId) {
      const request = deferred(); requests.push({ action, payload, accountId, ...request }); return request.promise
    } },
  }), { submit })
  return { state, session, requests, drafts, storage, composer }
}

test('composer persistence restores full unsent text and attachment references by account/session with no submission replay', async () => {
  const { createComposerDraftStore, composerDraftKey } = await imported('src/assistant/composerDrafts.js')
  const storage = memoryStorage(), store = createComposerDraftStore(() => storage)
  const a = store.composerDraft(composerDraftKey('a', 'one')), b = store.composerDraft(composerDraftKey('b', 'one'))
  a.text = 'Complete unsent author text. '.repeat(2000)
  a.attachments.push({ id: 'synthetic-document', name: 'author.txt', metadata: { author: 'Synthetic author' } })
  a.submission = { text: 'Never replay this submission', ids: [], previousIds: [] }
  b.text = 'Other account unsent input'
  const restored = createComposerDraftStore(() => storage)
  assert.equal(restored.composerDraft(composerDraftKey('a', 'one')).text, a.text)
  assert.deepEqual(JSON.parse(JSON.stringify(restored.composerDraft(composerDraftKey('a', 'one')).attachments)), JSON.parse(JSON.stringify(a.attachments)))
  assert.equal(restored.composerDraft(composerDraftKey('a', 'one')).submission, null)
  assert.equal(restored.composerDraft(composerDraftKey('b', 'one')).text, b.text)
  assert.equal(restored.composerDraft(composerDraftKey('a', 'two')).text, '')
  const unavailable = createComposerDraftStore(() => { throw new Error('Synthetic storage denial') })
  unavailable.composerDraft('key').text = 'Still editable'
  assert.equal(unavailable.composerDraft('key').text, 'Still editable')
  a.submission = { text: a.text, ids: ['synthetic-document'], previousIds: ['old'] }
  store.acknowledgeComposerMessages(composerDraftKey('a', 'one'), [{ id: 'old', role: 'user', text: a.text, attachments: a.attachments }])
  assert.notEqual(a.text, '')
  a.text += ' New input while the send is running.'
  a.attachments.push({ id: 'new-attachment', name: 'keep.txt' })
  store.acknowledgeComposerMessages(composerDraftKey('a', 'one'), [{ id: 'new', role: 'user', text: a.submission.text.trim(), attachments: [{ id: 'synthetic-document' }] }])
  assert.match(a.text, /New input/)
  assert.deepEqual(a.attachments.map(item => item.id), ['new-attachment'])
})

test('late composer send failures cannot set error or clear another account in-flight state', async t => {
  const sends = []
  const f = await composerFixture(t, () => { const request = deferred(); sends.push(request); return request.promise })
  const a = f.state.draft.value; a.text = 'Account A unsent text'
  const first = f.state.send()
  f.session.accountId = 'b'
  const b = f.state.draft.value; b.text = 'Account B unsent text'
  const second = f.state.send()
  assert.equal(f.state.sending.value, true)
  sends[0].reject(new Error('Old account failure')); await first
  assert.equal(f.state.error.value, '')
  assert.equal(f.state.sending.value, true)
  assert.equal(a.text, 'Account A unsent text')
  assert.equal(b.text, 'Account B unsent text')
  sends[1].resolve(true); await second
  assert.equal(b.text, '')
  assert.equal(a.text, 'Account A unsent text')
})

test('late prepared attachments stay in their original persisted draft and do not finish another upload', async t => {
  const f = await composerFixture(t)
  const file = { name: 'synthetic.txt', size: 3, type: 'text/plain', arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }
  const a = f.state.draft.value
  const first = f.state.files([file]); await flush()
  assert.equal(f.requests[0].accountId, 'a')
  f.session.accountId = 'b'
  const b = f.state.draft.value
  const second = f.state.files([file]); await flush()
  f.requests[0].resolve({ id: 'a-attachment', name: file.name }); await first
  assert.deepEqual(a.attachments.map(item => item.id), ['a-attachment'])
  assert.equal(b.attachments.length, 0)
  assert.equal(f.state.uploading.value, true)
  f.requests[1].reject(new Error('Current upload failure')); await second
  assert.equal(f.state.error.value, 'Current upload failure')
  assert.equal(f.state.uploading.value, false)
  const restored = f.composer.createComposerDraftStore(() => f.storage)
  assert.equal(restored.composerDraft(f.composer.composerDraftKey('a', 's-a')).attachments[0].id, 'a-attachment')
})

test('composer remounts and late uploads keep persisting author data after the original view is disposed', async t => {
  const f = await composerFixture(t)
  const key = f.composer.composerDraftKey('a', 's-a')
  const draft = f.state.draft.value
  draft.text = 'Before remount'
  const pending = f.state.files([{ name: 'late.txt', type: 'text/plain', size: 1,
    arrayBuffer: async () => new Uint8Array([1]).buffer }])
  await flush()
  f.state.unmountFixture()
  f.drafts.composerDraft(key).text = 'After remount, keep every author byte.'
  f.requests[0].resolve({ id: 'late-attachment', name: 'late.txt' }); await pending
  const restored = f.composer.createComposerDraftStore(() => f.storage)
  assert.equal(restored.composerDraft(key).text, 'After remount, keep every author byte.')
  assert.deepEqual(restored.composerDraft(key).attachments.map(item => item.id), ['late-attachment'])
  f.drafts.dispose(); restored.dispose()
})

test('Bot view keeps same-session callbacks active and fences late account errors, navigation and confirmations', async t => {
  t.mock.method(console, 'error', () => {})
  const session = vue.reactive({ accountId: 'a' }), sends = [], actions = [], confirmations = [], stops = []
  const chats = vue.reactive({ a: { messages: [], busy: false, focusDraftId: 'a-focus' }, b: { messages: [], busy: false, focusDraftId: 'b-focus' } })
  const data = vue.reactive(Object.fromEntries(['a', 'b'].map(id => [id, { loaded: true, drafts: [],
    bot: { session: { id: 's-' + id }, model: { name: 'synthetic' } }, settings: { model: { apiKeyConfigured: true } } }])))
  const chat = vue.computed(() => chats[session.accountId]), ws = vue.computed(() => data[session.accountId])
  const state = mountScript(t, scriptComponent('src/views/ops/BotView.vue', { vue,
    'vue-router': { useRouter: () => ({}) }, 'lucide-vue-next': {}, './ChatMessage.vue': {}, './BotComposerArea.vue': {},
    './BotHeader.vue': {}, './BotContextStatus.vue': {}, '../../assets/wechat-oa-copilot-logo.png': 'synthetic-logo',
    '../../store/session.js': { session }, '../../services/desktop.js': { isDesktop: true },
    '../../assistant/handlers.js': { handleInput() { assert.fail('No demo dispatch') } },
    '../../assistant/chatStore.js': { chat, pushUser() {}, setBusy() {}, setFocusDraft() {}, clearChat: async () => {},
      sendMessage() { const request = deferred(); sends.push(request); return request.promise } },
    '../../store/workspace.js': { ws, db: vue.reactive({ runs: [] }), executeAction(action, payload, accountId) {
      const request = deferred(); actions.push({ action, payload, accountId, ...request }); return request.promise
    } }, '../../store/ui.js': { confirmAction() { const request = deferred(); confirmations.push(request); return request.promise } },
    '../../services/workspace.js': { invokeAction(action, payload, accountId) {
      const request = deferred(); stops.push({ action, payload, accountId, ...request }); return request.promise
    } },
  }))
  const sameSession = state.send('Same-session synthetic input')
  data.a = { ...data.a, bot: { ...data.a.bot, profile: { name: 'Synthetic profile update' } } }
  sends[0].reject(new Error('Current account failure'))
  await sameSession
  assert.equal(state.sendError.value, 'Current account failure')
  const oldSend = state.send('Old-account input')
  session.accountId = 'b'
  sends[1].reject(new Error('Old account failure')); await oldSend
  assert.equal(state.sendError.value, '')
  session.accountId = 'a'
  const first = state.sessionAction('chat.session.select', { id: 'a-target' })
  session.accountId = 'b'
  const second = state.sessionAction('chat.session.select', { id: 'b-target' })
  actions[0].resolve({}); await first
  assert.equal(actions[0].accountId, 'a')
  assert.equal(chat.value.focusDraftId, 'b-focus')
  assert.equal(state.resetting.value, true)
  actions[1].reject(new Error('Current navigation failure')); await second
  assert.equal(state.sendError.value, 'Current navigation failure')
  assert.equal(state.resetting.value, false)
  const deleting = state.deleteSession({ id: 'b-delete', title: 'Synthetic session' })
  session.accountId = 'a'
  confirmations[0].resolve(true); await deleting
  assert.equal(actions.length, 2)
  const stopping = state.stop()
  session.accountId = 'b'
  stops[0].reject(new Error('Old stop failure')); await stopping
  assert.equal(stops[0].accountId, 'a')
  assert.equal(state.sendError.value, '')
})

test('owned Vue templates and script-setup remain syntactically valid without building or launching the app', () => {
  for (const path of ['src/views/ops/BotView.vue', 'src/views/ops/ChatComposer.vue']) {
    const descriptor = parseSfc(source(path)).descriptor
    const script = compileScript(descriptor, { id: 'synthetic-syntax' })
    parseModule(script.content, { sourceType: 'module' })
    const template = compileTemplate({ source: descriptor.template.content, filename: path, id: 'synthetic-syntax' })
    assert.deepEqual(template.errors, [])
  }
})
