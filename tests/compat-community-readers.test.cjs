// Bounded synthetic responses and local generated PDFs; no external network requests.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { Readable } = require('node:stream')
const zlib = require('node:zlib')
const { createImageNetwork } = require('../electron/images/network.cjs')
const { createPublicResolver } = require('../electron/images/public-dns.cjs')
const { fetchText, collectSources } = require('../electron/ops/content.cjs')
const { readImageSource } = require('../electron/images/sources.cjs')
const { extractDocument } = require('../electron/bot/documents.cjs')
const address = 'https://source.example.com/article'
const payload = Buffer.from('<html><body><article><h1>Source fixture</h1><p>'
  + 'Actual synthetic source facts and a readable article. '.repeat(20) + '</p><img src="/first.png"></article></body></html>')
const response = (bytes, headers = {}, statusCode = 200) => ({ statusCode, headers, body: Readable.from([bytes]) })
const networkFor = (requester, extra = {}) => createImageNetwork({
  resolver: async () => [{ address: '8.8.8.8', family: 4 }], requester,
  publicResolver: async () => { throw new Error('Unexpected public-DNS verification') },
  connectionFactory: url => ({ url: url.href, dispatcher: { destroy: async () => {} } }), ...extra,
})
const encoders = { gzip: zlib.gzipSync, br: zlib.brotliCompressSync, deflate: zlib.deflateSync, zstd: zlib.zstdCompressSync }

for (const [encoding, encode] of Object.entries(encoders)) test(`${encoding}: source decoding is opt-in, bounded and returns actual article text`, async () => {
  assert.equal(typeof encode, 'function')
  const compressed = encode(payload)
  const network = networkFor(async (_url, options) => {
    assert.equal(options.headers.Cookie, undefined)
    assert.equal(options.headers.Authorization, undefined)
    return response(compressed, { 'content-encoding': encoding, 'content-type': 'text/html; charset=utf-8' })
  })
  assert.ok((await network.fetchBytes(address)).bytes.equals(compressed))
  const fetched = await fetchText(address, undefined, network)
  assert.equal(fetched.text, payload.toString())
  const collected = await collectSources([{ id: 'source', name: 'Fixture', url: address }], undefined, { network })
  assert.equal(collected.items.length, 1)
  assert.match(collected.items[0].content, /Actual synthetic source facts/)
  assert.equal(collected.items[0].images[0].imageUrl, 'https://source.example.com/first.png')
})

test('stacked encodings are undone in reverse order and identity remains unchanged', async () => {
  const stacked = zlib.brotliCompressSync(zlib.gzipSync(payload))
  const network = networkFor(async () => response(stacked, { 'content-encoding': 'GZip, identity, BR' }))
  assert.ok((await network.fetchBytes(address, { decodeContent: true })).bytes.equals(payload))
  const identity = networkFor(async () => response(payload, { 'content-encoding': 'identity' }))
  assert.ok((await identity.fetchBytes(address, { decodeContent: true })).bytes.equals(payload))
})

test('compressed bytes and every expanded stage retain the existing byte limit', async () => {
  const small = Buffer.from('Synthetic expansion. '.repeat(10000))
  for (const encode of Object.values(encoders)) {
    const compressed = encode(small)
    const encoding = Object.keys(encoders).find(key => encoders[key] === encode)
    assert.ok(compressed.length < 1024)
    let calls = 0, disposed = 0
    const network = networkFor(async () => { calls++; return response(compressed, { 'content-encoding': encoding }) }, {
      connectionFactory: url => ({ url: url.href, dispatcher: { destroy() { disposed++ } } }),
    })
    await assert.rejects(network.fetchBytes(address, { maxBytes: 1024, decodeContent: true }), /大小/)
    assert.equal(calls, 1)
    assert.equal(disposed, 1)
  }
  const network = networkFor(async () => response(Buffer.alloc(20), { 'content-length': '20', 'content-encoding': 'gzip' }))
  await assert.rejects(network.fetchBytes(address, { maxBytes: 10, decodeContent: true }), /大小/)
})

test('unsupported, corrupt and empty compressed responses are failures, never raw source text', async () => {
  for (const [bytes, encoding] of [[Buffer.from('not gzip'), 'gzip'], [payload, 'unknown'], [zlib.gzipSync(Buffer.alloc(0)), 'gzip']]) {
    const network = networkFor(async () => response(bytes, { 'content-encoding': encoding, 'content-type': 'text/plain' }))
    await assert.rejects(fetchText(address, undefined, network), /压缩|空内容/)
  }
})

test('the injected reader network is reused for feed entries and compressed entry bodies', async () => {
  const requested = []
  const feed = { version: 'https://jsonfeed.org/version/1.1', title: 'Synthetic feed', items: [
    { id: 'entry', url: 'https://source.example.com/entry', title: 'Entry', content_html: '<p>Short summary</p>' },
  ] }
  const network = networkFor(async url => {
    requested.push(url)
    return url.endsWith('/feed')
      ? response(zlib.gzipSync(Buffer.from(JSON.stringify(feed))), { 'content-type': 'application/feed+json', 'content-encoding': 'gzip' })
      : response(zlib.brotliCompressSync(payload), { 'content-type': 'text/html', 'content-encoding': 'br' })
  })
  const result = await collectSources([{ id: 'feed', name: 'Feed', url: 'https://source.example.com/feed' }], undefined, { network })
  assert.deepEqual(requested, ['https://source.example.com/feed', 'https://source.example.com/entry'])
  assert.match(result.items[0].content, /Actual synthetic source facts/)
  assert.equal(result.items[0].images[0].imageUrl, 'https://source.example.com/first.png')
})

test('source-image readers decode compressed HTML and do not parse binary documents as pages', async () => {
  const network = networkFor(async () => response(zlib.deflateSync(payload), { 'content-type': 'text/html', 'content-encoding': 'deflate' }))
  const result = await readImageSource(network, address)
  assert.equal(result.images[0].imageUrl, 'https://source.example.com/first.png')
  for (const bytes of [Buffer.from('%PDF-1.4 synthetic binary'), Buffer.from([1, 0, 3, 4])]) {
    const binary = { fetchBytes: async () => ({ bytes, type: 'text/plain' }) }
    await assert.rejects(readImageSource(binary, address), /二进制/)
  }
})

function pdf(text = 'Synthetic PDF source facts 42') {
  const stream = `BT /F1 12 Tf 40 100 Td (${text}) Tj ET`
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>']
  let value = '%PDF-1.4\n'
  const offsets = []
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(value))
    value += `${index + 1} 0 obj\n${object}\nendobj\n`
  }
  const xref = Buffer.byteLength(value)
  value += `xref\n0 6\n0000000000 65535 f \n${offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`
    + `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(value)
}

test('PDF MIME types and signatures use the existing local worker, never raw binary context', async () => {
  for (const type of ['application/pdf', 'text/plain']) {
    const network = { fetchBytes: async (_url, options) => {
      assert.equal(options.maxBytes, 3_000_000)
      assert.equal(options.timeout, 30000)
      assert.equal(options.decodeContent, true)
      return { bytes: pdf(), type, url: 'https://source.example.com/reference.pdf' }
    } }
    const result = await collectSources([{ id: 'pdf', name: 'PDF', url: address }], undefined, { network })
    assert.equal(result.items[0].format, 'pdf')
    assert.equal(result.items[0].pages, 1)
    assert.equal(result.items[0].extractedPages, 1)
    assert.match(result.items[0].content, /Synthetic PDF source facts 42/)
    assert.doesNotMatch(result.items[0].content, /%PDF-|endobj|xref/)
    assert.deepEqual(result.items[0].images, [])
  }
})

test('blank, corrupt PDFs and NUL-containing sources are rejected without raw fallback', async () => {
  for (const [bytes, type] of [[pdf(''), 'application/pdf'], [Buffer.from('%PDF-1.4 broken'), 'text/plain'],
    [Buffer.from('bad PDF response'), 'application/pdf'], [Buffer.from('binary\0text'), 'text/plain']]) {
    await assert.rejects(fetchText(address, undefined, { fetchBytes: async () => ({ bytes, type }) }))
  }
})

test('local document cancellation works before and during a worker invocation', async () => {
  const controller = new AbortController(), reason = new Error('Synthetic document cancellation')
  const pending = extractDocument(pdf(), '.pdf', { signal: controller.signal })
  controller.abort(reason)
  await assert.rejects(pending, error => error === reason)
  await assert.rejects(extractDocument(pdf(), '.pdf', { signal: controller.signal }), error => error === reason)
})

test('reader cancellation after an injected response cannot return successful content', async () => {
  const controller = new AbortController(), reason = new Error('Synthetic source cancellation')
  await assert.rejects(collectSources([{ id: 'source', name: 'Source', url: address }], controller.signal, {
    network: { fetchBytes: async () => { controller.abort(reason); return { bytes: payload, type: 'text/html' } } },
  }), error => error === reason)
})

test('late injected responses are destroyed after cancellation and the dispatcher is disposed', async () => {
  const controller = new AbortController(), reason = new Error('Synthetic request cancellation')
  let finish, started, disposed = 0
  const ready = new Promise(resolve => { started = resolve })
  const network = networkFor(() => { started(); return new Promise(resolve => { finish = resolve }) }, {
    connectionFactory: url => ({ url: url.href, dispatcher: { destroy() { disposed++ } } }),
  })
  const pending = network.fetchBytes(address, { signal: controller.signal, decodeContent: true })
  await ready
  controller.abort(reason)
  await assert.rejects(pending, error => error === reason)
  const late = response(zlib.gzipSync(payload), { 'content-encoding': 'gzip' })
  finish(late)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(late.body.destroyed, true)
  assert.equal(disposed, 1)
})

const dnsAnswer = host => ({ Status: 0, Question: [{ name: host, type: 1 }], Answer: [{ name: host, type: 1, data: '8.8.8.8' }] })

test('shared public DNS keeps each consumer cancellation independent', async () => {
  let finish, shared, calls = 0
  const resolve = createPublicResolver({ queryDns: async (_endpoint, host, signal) => {
    calls++; shared = signal
    return new Promise(done => { finish = () => done(dnsAnswer(host)) })
  } })
  const one = new AbortController(), two = new AbortController(), reason = new Error('Cancel first DNS consumer')
  const first = resolve('source.example.com', one.signal)
  const second = resolve('SOURCE.example.com.', two.signal)
  one.abort(reason)
  await assert.rejects(first, error => error === reason)
  assert.equal(shared.aborted, false)
  finish()
  assert.deepEqual(await second, [{ address: '8.8.8.8', family: 4 }])
  assert.equal(calls, 1)
})

test('the second DNS consumer can cancel promptly without waiting for the first', async () => {
  let finish
  const resolve = createPublicResolver({ queryDns: async (_endpoint, host) => new Promise(done => { finish = () => done(dnsAnswer(host)) }) })
  const first = resolve('source.example.com')
  const controller = new AbortController(), reason = new Error('Cancel second DNS consumer')
  const second = resolve('source.example.com', controller.signal)
  controller.abort(reason)
  await assert.rejects(second, error => error === reason)
  finish()
  assert.deepEqual(await first, [{ address: '8.8.8.8', family: 4 }])
})

test('all cancelled DNS consumers release the shared lookup and permit a fresh request', async () => {
  const signals = [], finishes = []
  const resolve = createPublicResolver({ queryDns: async (_endpoint, host, signal) => {
    signals.push(signal)
    return new Promise(done => { finishes.push(() => done(dnsAnswer(host))) })
  } })
  const controller = new AbortController(), reason = new Error('Cancel only DNS consumer')
  const first = resolve('source.example.com', controller.signal)
  controller.abort(reason)
  await assert.rejects(first, error => error === reason)
  assert.equal(signals[0].aborted, true)
  const fresh = resolve('source.example.com')
  finishes[0]()
  await new Promise(done => setImmediate(done))
  assert.equal(resolve('source.example.com'), fresh)
  finishes[1]()
  assert.deepEqual(await fresh, [{ address: '8.8.8.8', family: 4 }])
  assert.equal(signals.length, 2)
})
