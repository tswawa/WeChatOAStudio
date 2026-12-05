// Synthetic SDK transports only: no provider, DNS, account or settings access.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { completion } = require('../electron/ops/model.cjs')
const { chatStream, responsesStream, isContextLimitError } = require('../electron/bot/model-stream.cjs')
const { responseMessage } = require('../electron/ops/responses.cjs')

const tools = [{ type: 'function', function: { name: 'read_fixture', description: 'Read synthetic data',
  parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] }, strict: true } }]
const settings = (apiFormat, extra = {}) => ({ private: () => ({ model: {
  apiFormat, name: 'synthetic-model', apiKey: 'synthetic-key', baseUrl: 'https://example.invalid/v1',
  reasoningEffort: 'high', ...extra,
} }) })
const iterable = values => (async function* () { yield* values })()
const sse = events => new Response(events.map(value => `${value.type ? `event: ${value.type}\n` : ''}data: ${JSON.stringify(value)}\n\n`).join(''),
  { headers: { 'content-type': 'text/event-stream' } })

function chatReply(first) {
  return sse(first ? [
    { choices: [{ index: 0, delta: { reasoning: 'Real ' } }] },
    { choices: [{ index: 0, delta: { reasoning_content: 'thought' } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'fixture-call', type: 'function',
      function: { name: 'read_fixture', arguments: '{"key":' } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"value"}' } }] }, finish_reason: 'tool_calls' }] },
    { choices: [], usage: { prompt_tokens: 30, completion_tokens: 9, completion_tokens_details: { reasoning_tokens: 5 } } },
  ] : [{ choices: [{ index: 0, delta: { content: 'Complete answer' }, finish_reason: 'stop' }] }])
}
function responsesReply(first) {
  const output = first ? [
    { type: 'reasoning', id: 'reasoning-fixture', summary: [{ type: 'summary_text', text: 'Real thought' }], encrypted_content: 'synthetic-signature' },
    { type: 'function_call', call_id: 'fixture-call', name: 'read_fixture', arguments: '{"key":"value"}' },
  ] : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Complete answer' }] }]
  return sse([
    { type: first ? 'response.reasoning_summary_text.delta' : 'response.output_text.delta', delta: first ? 'Real thought' : 'Complete answer' },
    { type: 'response.completed', response: { status: 'completed', output, usage: { input_tokens: 30, output_tokens: 9 } } },
  ])
}
function anthropicReply(first) {
  const message = { id: 'synthetic-message', type: 'message', role: 'assistant', model: 'synthetic-model', content: [],
    stop_reason: null, stop_sequence: null, usage: { input_tokens: 30, output_tokens: 0 } }
  const events = [{ type: 'message_start', message }]
  if (first) events.push(
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Real thought' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'synthetic-signature' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'fixture-call', name: 'read_fixture', input: {} } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"key":"value"}' } },
    { type: 'content_block_stop', index: 1 },
  )
  else events.push(
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Complete answer' } },
    { type: 'content_block_stop', index: 0 },
  )
  events.push({ type: 'message_delta', delta: { stop_reason: first ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 9 } },
    { type: 'message_stop' })
  return sse(events)
}
function geminiReply(first) {
  return sse([{ candidates: [{ content: { role: 'model', parts: first
    ? [{ thought: true, text: 'Real thought' }, { functionCall: { name: 'read_fixture', args: { key: 'value' } }, thoughtSignature: 'synthetic-signature' }]
    : [{ text: 'Complete answer' }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 4, thoughtsTokenCount: 5, cachedContentTokenCount: 2 } }])
}
async function sdk(format, fetch) {
  if (format === 'anthropic') {
    const { default: Anthropic } = await import('@anthropic-ai/sdk')
    return new Anthropic({ apiKey: 'synthetic-key', baseURL: 'https://example.invalid', maxRetries: 0, fetch })
  }
  if (format === 'gemini') {
    const { GoogleGenAI } = await import('@google/genai')
    return new GoogleGenAI({ apiKey: 'synthetic-key', httpOptions: { baseUrl: 'https://example.invalid', fetch,
      retryOptions: { attempts: 1 } } })
  }
  const { default: OpenAI } = await import('openai')
  return new OpenAI({ apiKey: 'synthetic-key', baseURL: 'https://example.invalid/v1', maxRetries: 0, fetch })
}

for (const format of ['chat-completions', 'responses', 'anthropic', 'gemini']) {
  test(`${format}: injected real SDK streaming preserves reasoning, signed history, tool results and usage`, async () => {
    const requests = [], events = []
    const replies = { 'chat-completions': chatReply, responses: responsesReply, anthropic: anthropicReply, gemini: geminiReply }
    const client = await sdk(format, async (url, init) => {
      assert.equal(new URL(url).hostname, 'example.invalid')
      requests.push(JSON.parse(init.body))
      return replies[format](requests.length === 1)
    })
    const messages = [{ role: 'system', content: 'Synthetic author preference' }, { role: 'user', content: 'Read the fixture' }]
    const first = await completion(settings(format), messages, { client, tools, requireComplete: true, onEvent: event => events.push(event) })
    assert.equal(first.tool_calls.length, 1)
    assert.equal(first.tool_calls[0].function.name, 'read_fixture')
    assert.deepEqual(JSON.parse(first.tool_calls[0].function.arguments), { key: 'value' })
    assert.equal(first.reasoning_content || first.reasoning, 'Real thought')
    assert.equal(first.usage.inputTokens, 30)
    assert.equal(first.usage.outputTokens, 9)
    assert.ok(events.some(event => event.type === 'reasoning'))
    first.contextReasoningTokens = 5
    const history = [...messages, first, { role: 'tool', tool_call_id: first.tool_calls[0].id, content: '{"value":42}' }]
    const before = structuredClone(history)
    const result = await completion(settings(format), history, { client, tools, json: true, requireComplete: true, onEvent() {} })
    assert.equal(result.content, 'Complete answer')
    assert.deepEqual(history, before)
    assert.equal(requests.length, 2)
    const request = requests[1]
    if (format === 'chat-completions') {
      assert.equal(request.messages[2].reasoning_content, 'Real thought')
      for (const key of ['contextReasoningTokens', 'usage', 'responsesOutput', 'anthropicContent', 'geminiContent']) {
        assert.equal(request.messages[2][key], undefined)
      }
      assert.equal(request.messages[3].tool_call_id, 'fixture-call')
      assert.equal(request.reasoning_effort, 'high')
      assert.equal(request.response_format.type, 'json_object')
    } else if (format === 'responses') {
      assert.equal(request.store, false)
      assert.equal(request.input[2].encrypted_content, 'synthetic-signature')
      assert.equal(request.input[3].call_id, 'fixture-call')
      assert.equal(request.input[4].type, 'function_call_output')
      assert.equal(request.input[4].call_id, 'fixture-call')
      assert.equal(request.tools[0].strict, true)
      assert.equal(request.text.format.type, 'json_object')
    } else if (format === 'anthropic') {
      assert.equal(request.messages[1].content[0].signature, 'synthetic-signature')
      assert.equal(request.messages[2].content[0].tool_use_id, 'fixture-call')
      assert.equal(request.output_config.effort, 'high')
      assert.equal(request.tools[0].input_schema.type, 'object')
    } else {
      assert.equal(request.contents[1].parts[1].thoughtSignature, 'synthetic-signature')
      assert.equal(request.contents[2].parts[0].functionResponse.id, first.tool_calls[0].id)
      assert.equal(request.contents[2].parts[0].functionResponse.name, 'read_fixture')
      assert.equal(request.generationConfig.thinkingConfig.thinkingLevel, 'HIGH')
      assert.equal(request.generationConfig.responseMimeType, 'application/json')
    }
  })
}

test('Chat parallel tool deltas are assembled by provider index, not first arrival order', async () => {
  const message = await chatStream(iterable([
    { choices: [{ delta: { tool_calls: [{ index: 1, id: 'second', function: { name: 'read_fixture', arguments: '{"key":' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'first', function: { name: 'read_fixture', arguments: '{"key":"one"}' } },
      { index: 1, function: { arguments: '"two"}' } }] }, finish_reason: 'tool_calls' }] },
  ]), () => {}, { requireComplete: true })
  assert.deepEqual(message.tool_calls.map(call => call.id), ['first', 'second'])
  assert.deepEqual(message.tool_calls.map(call => JSON.parse(call.function.arguments).key), ['one', 'two'])
})

for (const format of ['chat-completions', 'responses', 'anthropic', 'gemini']) {
  test(`${format}: actual SDK input-limit errors are classified without retrying the injected transport`, async () => {
    let calls = 0
    const detail = format === 'gemini'
      ? { code: 400, status: 'INVALID_ARGUMENT', message: 'The input token count (9000) exceeds the maximum number of tokens allowed (8192).' }
      : format === 'anthropic' ? { type: 'invalid_request_error', message: 'prompt is too long: 9000 tokens > 8192 maximum' }
        : { code: 'context_length_exceeded', message: 'This request exceeded the context length limit' }
    const client = await sdk(format, async () => {
      calls++
      return new Response(JSON.stringify({ error: detail }), { status: 400, headers: { 'content-type': 'application/json' } })
    })
    await assert.rejects(completion(settings(format), [{ role: 'user', content: 'Synthetic request' }], { client }), { code: 'MODEL_CONTEXT_LIMIT' })
    assert.equal(calls, 1)
  })

  test(`${format}: cancellation during a real SDK stream fences all remaining deltas`, async () => {
    const controller = new AbortController(), reason = new Error('Synthetic SDK stream cancellation'), events = []
    const client = await sdk(format, async () => format === 'chat-completions'
      ? sse([{ choices: [{ index: 0, delta: { reasoning_content: 'Received', content: 'Late text' }, finish_reason: 'stop' }] }])
      : format === 'responses' ? sse([{ type: 'response.output_text.delta', delta: 'Received' },
        { type: 'response.completed', response: { status: 'completed', output_text: 'Late text' } }])
        : format === 'anthropic' ? anthropicReply(true)
          : sse([{ candidates: [{ content: { role: 'model', parts: [{ text: 'Received' }, { text: 'Late text' }] }, finishReason: 'STOP' }] }]))
    await assert.rejects(completion(settings(format), [{ role: 'user', content: 'Synthetic request' }], { client, signal: controller.signal,
      onEvent(event) { events.push(event); controller.abort(reason) },
    }), error => error === reason)
    assert.equal(events.length, 1)
  })
}

test('completion strictness is opt-in for legacy consumers; explicit truncation is always rejected', async () => {
  const chunks = [{ choices: [{ delta: { content: 'Partial' } }] }]
  assert.equal((await chatStream(iterable(chunks), () => {})).content, 'Partial')
  await assert.rejects(chatStream(iterable(chunks), () => {}, { requireComplete: true }), { code: 'MODEL_STREAM_INTERRUPTED' })
  for (const finish_reason of ['length', 'content_filter']) {
    await assert.rejects(chatStream(iterable([{ choices: [{ delta: { content: 'Partial' }, finish_reason }] }]), () => {}))
    const client = { chat: { completions: { create: async () => ({ choices: [{ message: { content: 'Partial' }, finish_reason }] }) } } }
    await assert.rejects(completion(settings('chat-completions'), [], { client }), { code: 'MODEL_OUTPUT_INCOMPLETE' })
  }
  const client = { chat: { completions: { create: async () => ({ choices: [{ message: { content: 'Legacy complete' } }] }) } } }
  assert.equal((await completion(settings('chat-completions'), [], { client })).content, 'Legacy complete')
  await assert.rejects(completion(settings('chat-completions'), [], { client, requireComplete: true }), { code: 'MODEL_OUTPUT_INCOMPLETE' })
  const response = { output: [{ type: 'message', content: [{ type: 'output_text', text: 'Legacy complete' }] }] }
  assert.equal(responseMessage(response).content, 'Legacy complete')
  assert.throws(() => responseMessage(response, { requireComplete: true }), { code: 'MODEL_OUTPUT_INCOMPLETE' })
  await assert.rejects(responsesStream(iterable([{ type: 'response.output_text.delta', delta: 'Partial' }]), () => {}), /正常结束/)
})

test('context-limit classification uses actual input/context evidence, not quota or output limits', () => {
  for (const error of [
    { code: 'context_length_exceeded' }, { error: { code: 'input_tokens_limit_exceeded' } },
    { code: 'invalid_request_error', error: { type: 'prompt_too_long' } },
    { response: { error: { code: 'model_context_window_exceeded' } } },
    { message: 'This model maximum context length is 8192 tokens.' },
    { message: 'prompt is too long: 9000 tokens > 8192' },
    { message: 'The input token count (9000) exceeds the maximum number of tokens allowed (8192).' },
  ]) assert.equal(isContextLimitError(error), true, JSON.stringify(error))
  for (const error of [
    { status: 429, code: 'insufficient_quota', message: 'Quota exceeded' },
    { message: 'max_output_tokens exceeds the maximum supported limit' },
    { message: 'reasoning_effort is not supported' }, { message: 'context_window must be a positive integer' },
    { message: 'Request size exceeded' }, { message: 'Invalid API key' },
  ]) assert.equal(isContextLimitError(error), false, JSON.stringify(error))
})

test('Responses stream and non-stream context failures preserve MODEL_CONTEXT_LIMIT; output caps do not', async () => {
  for (const event of [
    { type: 'response.failed', response: { error: { code: 'context_length_exceeded' } } },
    { type: 'error', code: 'input_too_long', message: 'Input too long' },
  ]) await assert.rejects(responsesStream(iterable([event]), () => {}), { code: 'MODEL_CONTEXT_LIMIT' })
  assert.throws(() => responseMessage({ status: 'failed', error: { code: 'prompt_too_long' } }), { code: 'MODEL_CONTEXT_LIMIT' })
  await assert.rejects(responsesStream(iterable([{ type: 'response.incomplete', response: {
    incomplete_details: { reason: 'max_output_tokens' },
  } }]), () => {}), error => error.code !== 'MODEL_CONTEXT_LIMIT' && /输出上限/.test(error.message))
})

test('top-level errors preserve status/code and never retry or switch protocols', async () => {
  for (const format of ['chat-completions', 'responses', 'anthropic', 'gemini']) {
    for (const failure of [
      Object.assign(new Error('Context length exceeded'), { status: 400, code: 'context_length_exceeded', unsafeToReplay: true }),
      Object.assign(new Error('Invalid key'), { status: 401, code: 'invalid_api_key' }),
      Object.assign(new Error('Quota exceeded'), { status: 429, code: 'insufficient_quota' }),
    ]) {
      let calls = 0
      const reject = async () => { calls++; throw failure }
      const client = { chat: { completions: { create: reject } }, responses: { create: reject },
        messages: { create: reject }, models: { generateContent: reject } }
      await assert.rejects(completion(settings(format), [], { client }), error => {
        if (failure.code === 'context_length_exceeded') return error.code === 'MODEL_CONTEXT_LIMIT' && error.unsafeToReplay === true
        return error.status === failure.status && error.code === failure.code
      })
      assert.equal(calls, 1)
    }
  }
})

test('configured input budget is a context-limit failure before any SDK invocation', async () => {
  let calls = 0
  const client = { chat: { completions: { create: async () => { calls++; throw new Error('Unexpected SDK invocation') } } } }
  await assert.rejects(completion(settings('chat-completions', { contextWindow: 2048 }),
    [{ role: 'user', content: 'Synthetic long author input. '.repeat(3000) }], { client }), { code: 'MODEL_CONTEXT_LIMIT' })
  assert.equal(calls, 0)
})

test('all four protocols reject cancellation even when an injected transport returns a final result', async () => {
  for (const format of ['chat-completions', 'responses', 'anthropic', 'gemini']) {
    const controller = new AbortController(), reason = new Error('Synthetic cancellation')
    const stopped = result => async () => { controller.abort(reason); return result }
    const client = {
      chat: { completions: { create: stopped({ choices: [{ message: { content: 'Late answer' }, finish_reason: 'stop' }] }) } },
      responses: { create: stopped({ status: 'completed', output_text: 'Late answer' }) },
      messages: { create: stopped({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'Late answer' }] }) },
      models: { generateContent: stopped({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'Late answer' }] } }] }) },
    }
    await assert.rejects(completion(settings(format), [], { client, signal: controller.signal }), error => error === reason)
    await assert.rejects(completion(settings(format), [], { client, signal: controller.signal }), error => error === reason)
  }
})

test('stream cancellation keeps received deltas but does not accept late Chat or Responses success', async () => {
  for (const format of ['chat', 'responses']) {
    const controller = new AbortController(), reason = new Error('Stop after first delta'), events = []
    const stream = format === 'chat'
      ? iterable([{ choices: [{ delta: { content: 'Received' }, finish_reason: 'stop' }] }])
      : iterable([{ type: 'response.output_text.delta', delta: 'Received' }, { type: 'response.completed', response: { status: 'completed' } }])
    const emit = event => { events.push(event); controller.abort(reason) }
    await assert.rejects(format === 'chat' ? chatStream(stream, emit, { signal: controller.signal, requireComplete: true })
      : responsesStream(stream, emit, { signal: controller.signal }), error => error === reason)
    assert.deepEqual(events, [{ type: 'text', delta: 'Received' }])
  }
})
