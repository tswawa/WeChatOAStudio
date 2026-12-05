// Synthetic DOM only: no Electron launch, real profiles, provider transport or external navigation.
const { test, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { parseHTML } = require('linkedom')
const { parse, compileScript, compileStyle } = require('@vue/compiler-sfc')
const { parse: parseJavaScript } = require('@babel/parser')

const { window } = parseHTML('<!doctype html><html><body></body></html>')
const { document } = window
const originalGlobals = new Map()
function setGlobal(key, value) {
  if (!originalGlobals.has(key)) originalGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
}
for (const key of ['window', 'document', 'Element', 'HTMLElement', 'SVGElement', 'Node', 'MutationObserver']) {
  setGlobal(key, key === 'window' ? window : window[key])
}
setGlobal('navigator', {})
setGlobal('fetch', async () => { throw new Error('Network forbidden in community notice tests') })
let focused = document.body
Object.defineProperty(document, 'activeElement', { get: () => focused?.isConnected ? focused : document.body })
window.HTMLElement.prototype.focus = function () {
  const previous = document.activeElement
  if (previous === this) return
  focused = this
  previous.dispatchEvent(new window.Event('focusout', { bubbles: true }))
  this.dispatchEvent(new window.Event('focusin', { bubbles: true }))
}
window.HTMLElement.prototype.blur = function () { document.body.focus() }
window.HTMLElement.prototype.getClientRects = function () {
  let current = this
  while (current) {
    if (current.hidden || current.style?.display === 'none') return []
    current = current.parentElement
  }
  return this.isConnected ? [{}] : []
}
window.HTMLInputElement.prototype.setSelectionRange = function (start, end, direction) {
  this.selectionStart = start
  this.selectionEnd = end
  this.selectionDirection = direction || 'none'
}
window.HTMLInputElement.prototype.select = function () { this.setSelectionRange(0, this.value.length) }
Object.defineProperty(window.HTMLInputElement.prototype, 'checked', {
  get() { return this.hasAttribute('checked') },
  set(value) { this.toggleAttribute('checked', Boolean(value)) },
})
const { createApp, nextTick } = require('vue')
const rootDirectory = path.resolve(__dirname, '..')
const componentUrls = new Map()
const syntheticPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a9sAAAAASUVORK5CYII='
const moduleUrl = (source) => 'data:text/javascript;base64,' + Buffer.from(source).toString('base64')

async function componentUrl(filename) {
  if (componentUrls.has(filename)) return componentUrls.get(filename)
  const promise = (async () => {
    const { descriptor, errors } = parse(fs.readFileSync(filename, 'utf8'), { filename })
    assert.deepEqual(errors, [], filename)
    let source = compileScript(descriptor, { id: path.basename(filename), inlineTemplate: true }).content
    const ast = parseJavaScript(source, { sourceType: 'module' })
    const replacements = []
    for (const node of ast.program.body.filter((item) => item.type === 'ImportDeclaration')) {
      const specifier = node.source.value
      const target = specifier.startsWith('.') ? path.resolve(path.dirname(filename), specifier) : require.resolve(specifier)
      const url = target.endsWith('.vue') ? await componentUrl(target)
        : /\.(png|webp)$/.test(target) ? moduleUrl('export default ' + JSON.stringify(syntheticPng))
          : pathToFileURL(target).href
      replacements.push({ start: node.source.start, end: node.source.end, value: JSON.stringify(url) })
    }
    for (const replacement of replacements.sort((a, b) => b.start - a.start)) {
      source = source.slice(0, replacement.start) + replacement.value + source.slice(replacement.end)
    }
    return moduleUrl(source)
  })()
  componentUrls.set(filename, promise)
  return promise
}

async function settle() {
  await nextTick()
  await new Promise((resolve) => setImmediate(resolve))
  await nextTick()
}

async function mountNotice(t, options = {}) {
  document.body.replaceChildren()
  focused = document.body
  const values = options.values || new Map()
  const storage = {
    getItem: (key) => values.get(key) ?? null,
    setItem(key, value) {
      if (options.failWrites) throw new Error('Synthetic quota failure')
      values.set(key, value)
    },
  }
  setGlobal('localStorage', storage)
  globalThis.navigator.clipboard = options.clipboard
  window.mpDesktop = options.bridge
  const { NOTICE_HIDDEN_KEY, NOTICE_DISMISSED_PREFIX, COMMUNITY_NOTICE_ID } = await import('../src/community/notice.js')
  if (options.hidden) values.set(NOTICE_HIDDEN_KEY, '1')
  let input = null
  if (options.editing) {
    input = document.createElement('input')
    input.value = 'Synthetic unsaved text'
    document.body.append(input)
    input.focus()
  }
  const foreign = options.critical ? foreignDialog() : null
  const container = document.createElement('div')
  document.body.append(container)
  const { default: Component } = await import(await componentUrl(path.join(rootDirectory, 'src/components/CommunityNotice.vue')))
  const app = createApp(Component, { demo: Boolean(options.demo) })
  app.mount(container)
  await settle()
  t.after(async () => {
    app.unmount()
    await settle()
    document.body.replaceChildren()
    focused = document.body
    delete window.mpDesktop
  })
  return { container, values, input, foreign, hiddenKey: NOTICE_HIDDEN_KEY, dismissedKey: NOTICE_DISMISSED_PREFIX + COMMUNITY_NOTICE_ID }
}

function foreignDialog() {
  const element = document.createElement('section')
  element.className = 'weui-dialog'
  element.setAttribute('role', 'alertdialog')
  element.innerHTML = '<button>Critical synthetic confirmation</button>'
  document.body.append(element)
  return element
}
const visibleDialog = () => document.querySelector('[data-community-dialog]')
async function click(element, focus = true) {
  assert.ok(element, 'Expected clickable control')
  if (focus) element.focus()
  element.dispatchEvent(new window.Event('click', { bubbles: true, cancelable: true }))
  await settle()
}
async function key(key, shiftKey = false) {
  const event = new window.Event('keydown', { bubbles: true, cancelable: true })
  event.key = key
  event.shiftKey = shiftKey
  document.dispatchEvent(event)
  await settle()
  return event
}

for (const action of ['button', 'X', 'mask', 'Escape']) {
  test(`normal ${action} dismissal persists once and footer can reopen`, async (t) => {
    const f = await mountNotice(t)
    assert.equal(visibleDialog()?.getAttribute('aria-label'), '说说这个版本')
    if (action === 'Escape') await key('Escape')
    else await click(document.querySelector(action === 'button' ? '[data-community-dismiss]' : action === 'X' ? '.dialog-close' : '.weui-mask'), action !== 'mask')
    assert.equal(visibleDialog(), null)
    assert.equal(f.values.get(f.dismissedKey), '1')
    assert.equal(f.values.has(f.hiddenKey), false)
    const footerButton = document.querySelector('[data-community-open="notice"]')
    await click(footerButton)
    assert.equal(visibleDialog()?.dataset.communityDialog, 'notice')
    await key('Escape')
    assert.equal(document.activeElement, footerButton)
    assert.equal(document.querySelectorAll('[data-testid="community-footer"]').length, 1)
  })
}

test('startup shows exact copy with no login dependency, QR or external calls', async (t) => {
  const calls = []
  await mountNotice(t, { bridge: { openExternal: async (target) => calls.push(target) } })
  const { COMMUNITY_NOTICE_PARAGRAPHS } = await import('../src/community/notice.js')
  assert.deepEqual([...document.querySelectorAll('.notice-copy > p')].map((element) => element.textContent), COMMUNITY_NOTICE_PARAGRAPHS)
  assert.equal(document.querySelector('.group-image'), null)
  assert.equal(document.querySelectorAll('.development-preview').length, 2)
  for (const caption of document.querySelectorAll('.development-preview span')) assert.equal(caption.textContent, '自用开发版预览，非本版功能')
  assert.deepEqual(calls, [])
})

test('browser demo keeps its data disclaimer within the single global footer', async (t) => {
  await mountNotice(t, { demo: true, hidden: true })
  assert.equal(document.querySelectorAll('[data-testid="community-footer"]').length, 1)
  assert.equal(document.querySelector('.community-mode').textContent, '演示数据，不连接真实公众平台')
})

test('permanent opt-out still permits manual notice and group access', async (t) => {
  const f = await mountNotice(t, { hidden: true })
  assert.equal(visibleDialog(), null)
  await click(document.querySelector('[data-community-open="notice"]'))
  assert.equal(document.querySelector('[data-community-never-show]').checked, true)
  await click(document.querySelector('[data-community-dismiss]'))
  assert.equal(f.values.get(f.hiddenKey), '1')
  await click(document.querySelector('[data-community-open="group"]'))
  assert.equal(visibleDialog()?.dataset.communityDialog, 'group')
})

test('checkbox persists immediately and independently of knowing or closing the notice', async (t) => {
  const f = await mountNotice(t)
  const checkbox = document.querySelector('[data-community-never-show]')
  checkbox.checked = true
  checkbox.dispatchEvent(new window.Event('change', { bubbles: true }))
  await settle()
  assert.equal(f.values.get(f.hiddenKey), '1')
  assert.equal(f.values.has(f.dismissedKey), false)
  assert.equal(visibleDialog()?.dataset.communityDialog, 'notice')
  checkbox.checked = false
  checkbox.dispatchEvent(new window.Event('change', { bubbles: true }))
  await settle()
  assert.equal(f.values.get(f.hiddenKey), '0')
  assert.equal(f.values.has(f.dismissedKey), false)
})

test('failed preference writes are honest and do not prevent dismissal or reopening', async (t) => {
  const f = await mountNotice(t, { failWrites: true })
  const checkbox = document.querySelector('[data-community-never-show]')
  checkbox.checked = true
  checkbox.dispatchEvent(new window.Event('change', { bubbles: true }))
  await settle()
  assert.match(document.querySelector('.preference-status').textContent, /无法保存偏好，本次仍会生效/)
  await key('Escape')
  assert.equal(visibleDialog(), null)
  assert.equal(f.values.size, 0)
  await click(document.querySelector('[data-community-open="notice"]'))
  assert.equal(document.querySelector('[data-community-never-show]').checked, true)
})

test('startup waits for an existing critical dialog without consuming Escape', async (t) => {
  const f = await mountNotice(t, { critical: true })
  assert.equal(visibleDialog(), null)
  assert.equal((await key('Escape')).defaultPrevented, false)
  assert.equal(f.foreign.isConnected, true)
  assert.equal(f.values.has(f.dismissedKey), false)
  f.foreign.remove()
  await settle()
  assert.equal(visibleDialog()?.dataset.communityDialog, 'notice')
})

test('a newly opened critical dialog suspends notice without marking it read or taking focus', async (t) => {
  const f = await mountNotice(t)
  const foreign = foreignDialog()
  const criticalControl = foreign.querySelector('button')
  criticalControl.focus()
  await settle()
  assert.equal(visibleDialog(), null)
  assert.equal(document.activeElement, criticalControl)
  assert.equal(f.values.has(f.dismissedKey), false)
  assert.equal((await key('Escape')).defaultPrevented, false)
  foreign.remove()
  await settle()
  assert.equal(visibleDialog()?.dataset.communityDialog, 'notice')
})

test('automatic notice waits while an input is being edited and preserves its value', async (t) => {
  const f = await mountNotice(t, { editing: true })
  assert.equal(visibleDialog(), null)
  assert.equal(document.activeElement, f.input)
  f.input.value = 'Additional synthetic draft text'
  f.input.blur()
  await settle()
  assert.equal(visibleDialog()?.dataset.communityDialog, 'notice')
  await key('Escape')
  assert.equal(f.input.value, 'Additional synthetic draft text')
})

test('manual opening preserves input contents, selection and return focus', async (t) => {
  const f = await mountNotice(t, { hidden: true, editing: true })
  f.input.setSelectionRange(2, 8, 'forward')
  await click(document.querySelector('[data-community-open="notice"]'), false)
  assert.equal(document.activeElement.hasAttribute('data-community-dismiss'), true)
  await key('Escape')
  assert.equal(document.activeElement, f.input)
  assert.equal(f.input.value, 'Synthetic unsaved text')
  assert.deepEqual([f.input.selectionStart, f.input.selectionEnd, f.input.selectionDirection], [2, 8, 'forward'])
})

test('Tab and Shift+Tab cycle within the active notice', async (t) => {
  await mountNotice(t)
  assert.equal(document.activeElement.hasAttribute('data-community-dismiss'), true)
  await key('Tab')
  assert.equal(document.activeElement.className, 'dialog-close')
  await key('Tab', true)
  assert.equal(document.activeElement.hasAttribute('data-community-dismiss'), true)
})

test('group QR is click-only and clipboard failures never claim success', async (t) => {
  const copied = []
  await mountNotice(t, { hidden: true, clipboard: { writeText: async () => { throw new Error('Synthetic clipboard denial') } } })
  assert.equal(document.querySelector('.group-image'), null)
  await click(document.querySelector('[data-community-open="group"]'))
  assert.equal(document.querySelector('.group-image').getAttribute('src'), syntheticPng)
  assert.equal(document.querySelector('#community-qq-number').value, '1125134674')
  await click(document.querySelector('[data-community-copy]'))
  assert.equal(document.querySelector('.group-status').textContent, '复制失败，请手动选择群号。')
  navigator.clipboard = { writeText: async (text) => copied.push(text) }
  await click(document.querySelector('[data-community-copy]'))
  assert.deepEqual(copied, ['1125134674'])
  assert.equal(document.querySelector('.group-status').textContent, '群号已复制')
})

test('both development thumbnails enlarge in a single labeled dialog and return focus', async (t) => {
  const f = await mountNotice(t)
  for (const index of [0, 1]) {
    await click(document.querySelector(`[data-community-preview="${index}"]`))
    assert.equal(visibleDialog()?.dataset.communityDialog, 'preview:' + index)
    assert.equal(visibleDialog()?.getAttribute('aria-label'), '自用开发版预览，非本版功能')
    assert.equal(document.querySelectorAll('.weui-dialog').length, 1)
    await key('Escape')
    assert.equal(visibleDialog()?.dataset.communityDialog, 'notice')
    assert.equal(document.activeElement.getAttribute('data-community-preview'), String(index))
    assert.equal(f.values.has(f.dismissedKey), false)
  }
  await click(visibleDialog().querySelector('[data-community-open="group"]'))
  assert.equal(visibleDialog()?.dataset.communityDialog, 'group')
  await click(document.querySelector('[data-community-back]'))
  assert.equal(visibleDialog()?.dataset.communityDialog, 'notice')
  assert.equal(document.activeElement.getAttribute('data-community-open'), 'group')
})

test('desktop link failures remain visible without opening a web fallback', async (t) => {
  const calls = []
  await mountNotice(t, { hidden: true, bridge: { openExternal: async (target) => { calls.push(target); throw new Error('Synthetic external-link failure') } } })
  await click(document.querySelector('[data-community-link="repository"]'))
  assert.deepEqual(calls, ['repository'])
  assert.equal(document.querySelector('.link-error').textContent, 'Synthetic external-link failure')
  const anchor = document.querySelector('[data-community-link="repository"]')
  assert.equal(anchor.getAttribute('href'), 'https://github.com/tswawa/WeChatOAStudio')
  assert.equal(anchor.getAttribute('rel'), 'noopener noreferrer')
})

test('owned SFC scripts and scoped styles compile; global host is outside the session gate', () => {
  for (const relative of ['src/App.vue', 'src/views/login/LoginView.vue', 'src/components/CommunityNotice.vue', 'src/components/CommunityFooter.vue', 'src/components/CommunityLinks.vue']) {
    const { descriptor, errors } = parse(fs.readFileSync(path.join(rootDirectory, relative), 'utf8'), { filename: relative })
    assert.deepEqual(errors, [], relative)
    assert.doesNotThrow(() => compileScript(descriptor, { id: 'notice-focused', inlineTemplate: true }), relative)
    for (const style of descriptor.styles) {
      const result = compileStyle({ source: style.content, filename: relative, id: 'data-v-notice-focused', scoped: style.scoped })
      assert.deepEqual(result.errors, [], relative)
    }
    if (relative === 'src/App.vue') {
      const appShell = descriptor.template.ast.children.find((node) => node.tag === 'div')
      assert.ok(appShell.children.some((node) => node.tag === 'CommunityNotice' && !node.props.some((prop) => prop.name === 'if')))
    }
    if (relative.endsWith('LoginView.vue')) assert.doesNotMatch(descriptor.template.content, /<footer/)
  }
})

after(() => {
  for (const [key, descriptor] of originalGlobals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else delete globalThis[key]
  }
})
