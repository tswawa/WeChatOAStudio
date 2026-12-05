// Revisions and known/order deltas are scoped to one account and one selected session.
export function chatViewRequest(accountId, data) {
  const sessionId = data.bot?.session?.id
  const messages = data.chatMessages
  if (!sessionId || !Array.isArray(messages) || !messages.every(message => message.viewRevision)) return {}
  return { chatView: { accountId, sessionId,
    known: Object.fromEntries(messages.map(message => [message.id, message.viewRevision])) } }
}

function invalidDelta() {
  const error = new Error('Invalid account/session chat view delta')
  error.code = 'CHAT_VIEW_RESET'
  return error
}

export function mergeChatMessageViews(accountId, previous, incoming) {
  const messages = incoming.chatMessages
  if (messages === undefined && !incoming.chatMessageViewDelta) return previous.chatMessages || []
  if (!Array.isArray(messages)) throw invalidDelta()
  const sessionId = incoming.bot?.session?.id
  const sameSession = sessionId && sessionId === previous.bot?.session?.id
  const old = new Map((sameSession ? previous.chatMessages || [] : []).map(message => [message.id, message]))
  const seen = new Set()
  for (const message of messages) {
    if (!message || typeof message.id !== 'string' || seen.has(message.id)
      || (message.accountId !== undefined && message.accountId !== accountId)
      || (message.sessionId !== undefined && message.sessionId !== sessionId)) throw invalidDelta()
    seen.add(message.id)
    const existing = old.get(message.id)
    if (!message.viewRevision || existing?.viewRevision !== message.viewRevision) old.set(message.id, message)
  }
  const delta = incoming.chatMessageViewDelta
  let result
  if (delta) {
    const order = new Set(Array.isArray(delta.order) ? delta.order : [])
    if (!sameSession || delta.accountId !== accountId || delta.sessionId !== sessionId || !Array.isArray(delta.order)
      || order.size !== delta.order.length || delta.order.some(id => typeof id !== 'string' || !old.has(id))
      || messages.some(message => !order.has(message.id))) throw invalidDelta()
    result = delta.order.map(id => old.get(id))
  } else result = messages.map(message => old.get(message.id))
  const before = previous.chatMessages
  return sameSession && before?.length === result.length && result.every((message, index) => message === before[index])
    ? before : result
}
