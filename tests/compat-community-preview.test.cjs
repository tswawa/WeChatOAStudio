// Real Chromium DOMPurify checks in an empty temporary Electron profile, with network blocked.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

if (process.argv.includes('--compat-preview-child')) {
  const { app, BrowserWindow } = require('electron')
  const profile = process.argv[process.argv.indexOf('--compat-preview-child') + 1]
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)
  app.setAppLogsPath(profile)
  app.whenReady().then(async () => {
    const window = new BrowserWindow({ show: false, width: 420, height: 800,
      webPreferences: { partition: 'compat-community-preview', nodeIntegration: false, contextIsolation: true, sandbox: true } })
    let blockedRequests = 0
    window.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_details, callback) => {
      blockedRequests++
      callback({ cancel: true })
    })
    await window.loadURL('about:blank')
    const purifier = fs.readFileSync(path.join(path.dirname(require.resolve('dompurify')), 'purify.min.js'), 'utf8')
    const source = fs.readFileSync(path.join(__dirname, '../src/services/articleHtml.js'), 'utf8')
      .replace("import DOMPurify from 'dompurify'", 'const DOMPurify = window.DOMPurify')
      .replaceAll('export function ', 'function ')
    const result = await window.webContents.executeJavaScript(`${purifier}\n(() => {\n${source}\n
      const draft = { html: '<p>Before</p>'
        + '<img id="first" data-src="http://mmbiz.qpic.cn/first.png" onerror="window.executed=true">'
        + '<p>Between</p><img id="second" src="about:blank" data-src="https://third.qlogo.cn/second.png">'
        + '<img id="third" src="data:image/png;base64,AA==" data-src="https://qpic.cn/third.png">'
        + '<img id="suffix" data-src="https://qpic.cn.attacker.example/fourth.png">'
        + '<img id="credentials" data-src="https://name:password@mmbiz.qpic.cn/fifth.png">'
        + '<img id="port" data-src="https://mmbiz.qpic.cn:444/sixth.png">'
        + '<img id="managed" data-oa-image-id="img_12345678-1234-1234-1234-123456789abc" data-src="https://mmbiz.qpic.cn/replacement.png">'
        + '<img id="real" src="https://source.example.com/real.png" data-src="https://mmbiz.qpic.cn/placeholder.png">'
        + '<img id="unsafe" src="javascript:alert(1)" data-src="javascript:alert(2)">'
        + '<img id="existing" src="http://mmbiz.qpic.cn/existing.png">'
        + '<a href="javascript:alert(1)">Unsafe link</a><script>window.executed=true<\/script>'
        + '<iframe srcdoc="bad"></iframe><p>After</p>' }
      const original = draft.html
      const clean = cleanArticleHtml(draft.html)
      const preview = previewArticleHtml(draft.html)
      const template = document.createElement('template')
      template.innerHTML = preview
      return { originalUnchanged: draft.html === original, clean, preview,
        text: template.content.textContent,
        images: [...template.content.querySelectorAll('img')].map(image => ({ id: image.id,
          src: image.getAttribute('src'), policy: image.getAttribute('referrerpolicy'), onerror: image.getAttribute('onerror') })),
        executable: Boolean(template.content.querySelector('script,iframe,[onerror],a[href^="javascript:"]')),
        ranScript: window.executed === true, supported: DOMPurify.isSupported }
    })()`)
    result.blockedRequests = blockedRequests
    console.log(`COMPAT_PREVIEW_RESULT=${JSON.stringify(result)}`)
    window.destroy()
    app.quit()
  }).catch(error => { console.error(error); app.exit(1) })
} else {
  const { test } = require('node:test')
  const { spawnSync } = require('node:child_process')
  test('preview restores only sanitized qpic/qlogo lazy images, preserves order and never changes saved HTML', t => {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-compat-preview-'))
    t.after(() => fs.rmSync(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }))
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    const child = spawnSync(require('electron'), [__filename, '--compat-preview-child', profile], {
      env, encoding: 'utf8', timeout: 45000, windowsHide: true,
    })
    assert.equal(child.error, undefined, child.error?.message)
    assert.equal(child.status, 0, child.stderr)
    const line = child.stdout.split(/\r?\n/).find(value => value.startsWith('COMPAT_PREVIEW_RESULT='))
    assert.ok(line, child.stdout + child.stderr)
    const result = JSON.parse(line.slice('COMPAT_PREVIEW_RESULT='.length))
    assert.equal(result.supported, true)
    assert.equal(result.executable, false)
    assert.equal(result.ranScript, false)
    assert.equal(result.originalUnchanged, true)
    assert.equal(result.blockedRequests, 0)
    assert.deepEqual(result.images.map(image => image.id), ['first', 'second', 'third', 'suffix', 'credentials', 'port', 'managed', 'real', 'unsafe', 'existing'])
    const images = Object.fromEntries(result.images.map(image => [image.id, image]))
    assert.equal(images.first.src, 'https://mmbiz.qpic.cn/first.png')
    assert.equal(images.second.src, 'https://third.qlogo.cn/second.png')
    assert.equal(images.third.src, 'https://qpic.cn/third.png')
    assert.equal(images.existing.src, 'https://mmbiz.qpic.cn/existing.png')
    for (const id of ['first', 'second', 'third', 'existing']) assert.equal(images[id].policy, 'no-referrer')
    for (const id of ['suffix', 'credentials', 'port', 'unsafe']) assert.equal(images[id].src, null)
    assert.equal(images.managed.src, 'mp-ops://app/images/img_12345678-1234-1234-1234-123456789abc.png')
    assert.equal(images.real.src, 'https://source.example.com/real.png')
    assert.doesNotMatch(result.clean, /src="https:\/\/mmbiz\.qpic\.cn\/first\.png"/)
    assert.ok(result.text.indexOf('Before') < result.text.indexOf('Between') && result.text.indexOf('Between') < result.text.indexOf('After'))
  })

  test('the article gallery retains source array order and declares no-referrer before src', () => {
    const { parse } = require('@vue/compiler-sfc')
    const { parse: parseTemplate } = require('@vue/compiler-dom')
    const component = fs.readFileSync(path.join(__dirname, '../src/components/ArticleRender.vue'), 'utf8')
    const { descriptor } = parse(component)
    const ast = parseTemplate(descriptor.template.content)
    const pending = [...ast.children]
    let image
    while (pending.length) {
      const node = pending.shift()
      if (node.tag === 'img') { image = node; break }
      if (node.children) pending.push(...node.children)
    }
    assert.ok(image)
    const policy = image.props.findIndex(prop => prop.name === 'referrerpolicy' && prop.value.content === 'no-referrer')
    const src = image.props.findIndex(prop => prop.name === 'bind' && prop.arg.content === 'src')
    assert.ok(policy >= 0 && policy < src)
    assert.equal(image.props.find(prop => prop.name === 'for').exp.content, '(image, index) in draft.images')
    assert.match(descriptor.template.content, /previewArticleHtml\(draft\.html\)/)
    assert.doesNotMatch(descriptor.scriptSetup.content, /draft\.html\s*=/)
  })
}
