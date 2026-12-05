// Complete tool records are account/session scoped; previews never replace their originals.
const { createHash } = require('node:crypto')
const { tokens, truncate } = require('./tokens.cjs')
const PAGE = 12000
const escapePointer = key => key.replace(/~/g, '~0').replace(/\//g, '~1')
const validPointer = pointer => typeof pointer === 'string' && (!pointer || pointer.startsWith('/')) && !/~(?:[^01]|$)/.test(pointer)
const encodeResult = value => JSON.stringify(value === undefined ? null : value)
function parseResult(exchange) {
  try { return JSON.parse(exchange.result) } catch { return exchange.result ?? null }
}
function resultPointers(value, prefix = '') {
  return value && typeof value === 'object'
    ? Object.keys(value).slice(0, 30).map(key => prefix + '/' + escapePointer(key)) : []
}
function storedReference(messageId, requestId, extra = {}) {
  return { kind: 'stored_result', messageId, requestId, ...extra }
}
function legacyTruncated(value) {
  return Boolean(value && typeof value === 'object' && (value.truncated === true || value.originalTruncated === true)
    && (typeof value.preview === 'string' || value.originalTruncated === true))
}
function modelToolContent(value, reference, limit = 2048) {
  const text = encodeResult(value)
  const originalTruncated = legacyTruncated(value)
  if (!originalTruncated && tokens(text) <= limit) return text
  const envelope = {
    previewOnly: true, characters: text.length, storedResult: reference,
    ...(originalTruncated ? { originalTruncated: true } : {}),
    availablePointers: value?.messageId === reference.messageId && value?.requestId === reference.requestId
      && value?.pointer === reference.pointer && Array.isArray(value?.availablePointers)
      ? value.availablePointers : resultPointers(value),
    notice: originalTruncated
      ? 'Legacy record contains only a truncated preview; paging cannot recover the missing original.'
      : 'Complete data is stored. Read stored_result with pointer and offset/length.',
  }
  let preview = truncate(originalTruncated ? value.preview || text : text, Math.max(0, limit - tokens(encodeResult(envelope)) - 32))
  let content = encodeResult({ ...envelope, preview })
  while (tokens(content) > limit && preview) {
    preview = truncate(preview, Math.floor(tokens(preview) * 0.7))
    content = encodeResult({ ...envelope, preview })
  }
  if (tokens(content) > limit) content = encodeResult({ previewOnly: true, storedResult: reference,
    ...(originalTruncated ? { originalTruncated: true } : {}) })
  return content
}
function exchangeSummary(exchange, messageId) {
  const value = parseResult(exchange), reference = storedReference(messageId, exchange.requestId)
  let result = JSON.parse(modelToolContent(value, reference, 512))
  if (result?.previewOnly && value && typeof value === 'object') {
    const pickReceipt = object => Object.fromEntries(['error', 'code', 'status', 'submitted', 'saved', 'committed', 'executed',
      'id', 'draftId', 'messageId', 'transport', 'massNotify', 'pendingConfirmation', 'doNotRetry', 'unsafeToReplay',
      'abortedAfterCommit', 'reused'].filter(key => ['boolean', 'number', 'string'].includes(typeof object?.[key])
        && (typeof object[key] !== 'string' || object[key].length <= 512)).map(key => [key, object[key]]))
    result = { ...result, ...pickReceipt(value) }
    for (const key of ['result', 'partialResult']) {
      const receipt = pickReceipt(value[key])
      if (Object.keys(receipt).length) result[key] = receipt
    }
  }
  return { requestId: exchange.requestId, name: exchange.name, state: exchange.state, result, storedResult: reference }
}
function toolError(error) {
  const result = { error: error instanceof SyntaxError ? '工具参数 JSON 无效' : error?.message || '工具执行已中断' }
  for (const key of ['code', 'status', 'submitted', 'saved', 'committed', 'executed', 'id', 'draftId', 'messageId',
    'doNotRetry', 'unsafeToReplay', 'partialResult', 'result', 'savedDraftId', 'publicationState', 'abortedAfterCommit', 'pointer', 'availablePointers', 'recovery', 'originalTruncated']) {
    if (error?.[key] !== undefined) result[key] = error[key]
  }
  return result
}
function findExchange(message, requestId) {
  const exchange = message.toolExchanges?.find(item => item.requestId === requestId)
  if (exchange) return exchange
  const call = (message.apiMessages || []).flatMap(item => item.tool_calls || []).find(item => item.id === requestId)
  const response = message.apiMessages?.find(item => item.role === 'tool' && item.tool_call_id === requestId)
  const step = message.activity?.find(item => item.id === requestId)
  if (!response && !step) return null
  const rawArguments = call?.function?.arguments ?? step?.arguments
  let args
  try { args = JSON.parse(rawArguments) } catch { args = rawArguments ?? null }
  return { requestId, name: call?.function?.name || step?.name, arguments: args, rawArguments,
    result: response?.content ?? step?.result ?? 'null', state: step?.state || message.state,
    legacyResultPreview: !response, legacyArgumentsPreview: typeof call?.function?.arguments !== 'string' }
}
function readStoredResult(store, accountId, sessionId, input) {
  const message = store.get('messages', accountId, input.messageId)
  if (!sessionId || message?.accountId !== accountId || message.sessionId !== sessionId) throw new Error('资料不属于当前账号会话')
  const exchange = findExchange(message, input.requestId)
  if (!exchange) throw new Error('已存工具结果不存在')
  const part = input.part ?? 'result'
  if (!['result', 'arguments'].includes(part)) throw new Error('资料部分无效')
  if (part === 'result' && exchange.result === undefined) throw new Error('工具尚未返回结果')
  let value = part === 'arguments' ? exchange.arguments : parseResult(exchange)
  const originalTruncated = part === 'arguments' ? Boolean(exchange.legacyArgumentsPreview)
    : Boolean(exchange.legacyResultPreview || legacyTruncated(value))
  const pointer = input.pointer ?? ''
  if (!validPointer(pointer)) throw new Error('pointer 必须是有效的 JSON Pointer')
  const traversed = []
  for (const token of pointer ? pointer.slice(1).split('/') : []) {
    const key = token.replace(/~1/g, '/').replace(/~0/g, '~')
    if (!value || typeof value !== 'object' || Array.isArray(value) && !/^(0|[1-9]\d*)$/.test(key) || !Object.hasOwn(value, key)) {
      const parentPointer = traversed.length ? '/' + traversed.join('/') : ''
      const availablePointers = resultPointers(value, parentPointer)
      throw Object.assign(new Error('资料字段不存在' + (originalTruncated ? '；旧记录只有截断预览，不能恢复原文字段' : '')), {
        code: 'STORED_RESULT_FIELD_NOT_FOUND', pointer, availablePointers, originalTruncated,
        recovery: { action: 'choose_available_pointer', tool: 'read_workspace', pointer, parentPointer,
          availablePointers, storedResult: storedReference(message.id, exchange.requestId, { part }) },
      })
    }
    traversed.push(escapePointer(key))
    value = value[key]
  }
  const text = part === 'arguments' && !pointer && typeof exchange.rawArguments === 'string'
    ? exchange.rawArguments : typeof value === 'string' ? value : encodeResult(value)
  const offset = input.offset ?? 0, requestedLength = input.length ?? PAGE
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(requestedLength) || requestedLength < 1) {
    throw new Error('资料读取范围无效')
  }
  const page = text.slice(offset, offset + Math.min(requestedLength, PAGE)), next = offset + page.length
  return { messageId: message.id, requestId: exchange.requestId, part, pointer, text: page, offset,
    total: text.length, length: page.length, nextOffset: next < text.length ? next : null,
    complete: offset === 0 && next === text.length, originalTruncated,
    availablePointers: resultPointers(value, pointer),
    sha256: createHash('sha256').update(text).digest('hex') }
}
function findStoredSource(store, accountId, sessionId, urls) {
  if (!sessionId || !Array.isArray(urls) || !urls.length || urls.some(url => typeof url !== 'string')) return null
  const found = new Map()
  for (const message of [...store.sessionMessages(accountId, sessionId)].reverse()) {
    const exchanges = [...(message.toolExchanges || [])]
    for (const response of message.apiMessages || []) {
      if (response.role !== 'tool' || exchanges.some(exchange => exchange.requestId === response.tool_call_id)) continue
      const exchange = findExchange(message, response.tool_call_id)
      if (exchange && !exchange.legacyResultPreview && !exchange.legacyArgumentsPreview) exchanges.push(exchange)
    }
    for (const exchange of exchanges.reverse()) {
      if (exchange.name !== 'read_workspace' || exchange.arguments?.kind !== 'source_content' || exchange.state !== 'done') continue
      const result = parseResult(exchange)
      if (result?.truncated || result?.previewOnly || !Array.isArray(result?.items)) continue
      for (const item of result.items) {
        if (!urls.includes(item.url) || found.has(item.url) || typeof item.content !== 'string' || !item.content.trim()
          || item.content.trimStart().startsWith('%PDF-') || item.truncated || item.previewOnly || item.error) continue
        found.set(item.url, { item, messageId: message.id, requestId: exchange.requestId })
      }
    }
  }
  if (!urls.every(url => found.has(url))) return null
  return { items: urls.map(url => found.get(url).item), failures: [], reused: true,
    storedSources: urls.map(url => ({ url, messageId: found.get(url).messageId, requestId: found.get(url).requestId })),
    note: 'Reused complete source content from this session; pass refresh=true to fetch again.' }
}
module.exports = { PAGE, encodeResult, parseResult, storedReference, modelToolContent, exchangeSummary, toolError,
  findExchange, readStoredResult, findStoredSource, resultPointers }
