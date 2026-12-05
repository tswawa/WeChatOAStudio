// Display projections never replace the stored transcript or model/tool context.
const { createHash } = require('node:crypto')
const { isDeepStrictEqual } = require('node:util')

function stripLegacyReceiptText(message) {
  const text = message.text || ''
  if (message.role !== 'bot' || !['stopped', 'error'].includes(message.state)
    || !Array.isArray(message.interruptedToolResults) || !message.interruptedToolResults.length) return text
  const start = text.lastIndexOf('{"interruptedToolResults":')
  if (start < 0 || (start > 0 && text.slice(start - 2, start) !== '\n\n')) return text
  let receipt
  try { receipt = JSON.parse(text.slice(start)) } catch { return text }
  if (Object.keys(receipt).length !== 1
    || !isDeepStrictEqual(receipt.interruptedToolResults, message.interruptedToolResults)) return text
  return text.slice(0, start).trimEnd()
}

function messageView(message) {
  const { apiMessages, toolExchanges, interruptedToolResults, viewRevision, ...value } = message
  if (Object.hasOwn(message, 'text')) value.text = stripLegacyReceiptText(message)
  const body = JSON.stringify(value)
  return { ...JSON.parse(body), viewRevision: createHash('sha256').update(body).digest('hex') }
}

function messageResultView(result) {
  if (!result || typeof result !== 'object') return result
  if (result.role && result.id) return messageView(result)
  return { ...result,
    ...(Array.isArray(result.messages) ? { messages: result.messages.map(messageView) } : {}),
    ...(result.message?.role ? { message: messageView(result.message) } : {}),
  }
}

module.exports = { messageView, messageResultView, stripLegacyReceiptText }
