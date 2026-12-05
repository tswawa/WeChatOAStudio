// 保存真实运营任务、运行过程、资讯去重索引与会话，所有业务记录均按公众号隔离。
const Database = require('better-sqlite3')
const { randomUUID, createHash } = require('node:crypto')
const { messageView } = require('./message-view.cjs')

const TABLES = new Set([
  'tasks', 'runs', 'sources', 'messages', 'shortcuts', 'bot_sessions', 'bot_state', 'bot_memories', 'templates', 'images', 'attachments',
])
const uid = (prefix) => `${prefix}_${randomUUID()}`
const MESSAGE_VIEW_CACHE_LIMIT = 4

function createOpsStore(dbPath) {
  const db = new Database(dbPath)
  const messageViews = new Map()
  db.pragma('journal_mode = WAL')
  db.pragma('busy_timeout = 5000')
  for (const name of TABLES) {
    db.exec(`CREATE TABLE IF NOT EXISTS ops_${name} (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL
    ); CREATE INDEX IF NOT EXISTS ops_${name}_account ON ops_${name}(account_id, at);`)
  }
  db.exec(`CREATE TABLE IF NOT EXISTS ops_source_items (
    account_id TEXT NOT NULL, fingerprint TEXT NOT NULL, title_key TEXT NOT NULL,
    body TEXT NOT NULL, used_at INTEGER, run_id TEXT,
    PRIMARY KEY(account_id, fingerprint)
  ); CREATE INDEX IF NOT EXISTS ops_items_title ON ops_source_items(account_id, title_key);
  CREATE TABLE IF NOT EXISTS ops_schedule_slots (
    task_id TEXT NOT NULL, slot INTEGER NOT NULL, PRIMARY KEY(task_id, slot)
  ); CREATE TABLE IF NOT EXISTS ops_markers (
    account_id TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY(account_id, name)
  );`)
  db.exec(`CREATE INDEX IF NOT EXISTS ops_messages_session
    ON ops_messages(account_id, json_extract(body, '$.sessionId'), at);`)
  const table = (name) => {
    if (!TABLES.has(name)) throw new Error('无效的数据类型')
    return `ops_${name}`
  }
  const list = (name, accountId) => db.prepare(
    `SELECT body FROM ${table(name)} WHERE account_id = ? ORDER BY at, rowid`,
  ).all(accountId).map((row) => JSON.parse(row.body))
  const get = (name, accountId, id) => {
    const row = db.prepare(`SELECT body FROM ${table(name)} WHERE account_id = ? AND id = ?`).get(accountId, id)
    return row ? JSON.parse(row.body) : null
  }
  function put(name, accountId, item) {
    const existing = db.prepare(`SELECT account_id, rowid FROM ${table(name)} WHERE id = ?`).get(item.id)
    if (existing && existing.account_id !== accountId) throw new Error('记录不属于当前公众号')
    const saved = { ...item, accountId }
    const at = saved.at || saved.startedAt || saved.createdAt || Date.now()
    const result = db.prepare(`INSERT INTO ${table(name)} (id, account_id, body, at) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET body = excluded.body, at = excluded.at`).run(
      saved.id, accountId, JSON.stringify(saved), at,
    )
    if (name === 'messages') {
      let view
      for (const entry of messageViews.values()) {
        if (entry.accountId !== accountId) continue
        if (entry.sessionId !== saved.sessionId) { entry.rows.delete(saved.id); continue }
        view ||= messageView(saved)
        const previous = entry.rows.get(saved.id)
        entry.rows.set(saved.id, { view: previous?.view.viewRevision === view.viewRevision ? previous.view : view,
          at, rowid: existing?.rowid ?? result.lastInsertRowid })
      }
    }
    return saved
  }
  const remove = (name, accountId, id) => {
    const result = db.prepare(`DELETE FROM ${table(name)} WHERE account_id = ? AND id = ?`).run(accountId, id)
    if (name === 'messages') for (const entry of messageViews.values()) {
      if (entry.accountId === accountId) entry.rows.delete(id)
    }
    return result
  }
  const clear = (name, accountId) => {
    const result = db.prepare(`DELETE FROM ${table(name)} WHERE account_id = ?`).run(accountId)
    if (name === 'messages') for (const [key, entry] of messageViews) {
      if (entry.accountId === accountId) messageViews.delete(key)
    }
    return result
  }
  const all = (name) => db.prepare(`SELECT body FROM ${table(name)}`).all().map((row) => JSON.parse(row.body))
  const message = (accountId, value) => {
    const state = get('bot_state', accountId, `bot-state:${accountId}`)
    return put('messages', accountId, {
      id: uid('m'), at: Date.now(), ...(state ? { sessionId: state.sessionId } : {}), ...value,
    })
  }
  const sessionMessages = (accountId, sessionId) => db.prepare(`SELECT body FROM ops_messages
    WHERE account_id = ? AND json_extract(body, '$.sessionId') = ? ORDER BY at, rowid`)
    .all(accountId, sessionId).map((row) => JSON.parse(row.body))
  // SQLite drops protocol archives before JS parsing; only a candidate stop suffix needs its host receipt.
  const viewRows = db.prepare(`SELECT rowid, at,
    json_remove(body, '$.apiMessages', '$.toolExchanges', '$.interruptedToolResults', '$.viewRevision') AS body,
    CASE WHEN json_extract(body, '$.role') = 'bot' AND json_extract(body, '$.state') IN ('stopped', 'error')
      AND instr(json_extract(body, '$.text'), '{"interruptedToolResults":') > 0
      THEN json_extract(body, '$.interruptedToolResults') END AS receipt
    FROM ops_messages WHERE account_id = ? AND json_extract(body, '$.sessionId') = ? ORDER BY at, rowid`)
  function sessionViewRows(accountId, sessionId) {
    const key = JSON.stringify([accountId, sessionId])
    let entry = messageViews.get(key)
    if (!entry) {
      entry = { accountId, sessionId, rows: new Map(viewRows.all(accountId, sessionId).map(row => {
        const message = JSON.parse(row.body)
        if (row.receipt) message.interruptedToolResults = JSON.parse(row.receipt)
        return [message.id, { view: messageView(message), at: row.at, rowid: row.rowid }]
      })) }
    }
    messageViews.delete(key)
    messageViews.set(key, entry)
    // Only reloadable display state is evicted, never stored messages or model context.
    while (messageViews.size > MESSAGE_VIEW_CACHE_LIMIT) messageViews.delete(messageViews.keys().next().value)
    return [...entry.rows.values()].sort((a, b) => a.at - b.at || a.rowid - b.rowid).map(row => row.view)
  }
  function sessionMessageViews(accountId, sessionId) {
    return structuredClone(sessionViewRows(accountId, sessionId))
  }
  function sessionMessageViewState(accountId, sessionId, known = {}) {
    const rows = sessionViewRows(accountId, sessionId)
    return { accountId, sessionId, order: rows.map(row => row.id),
      messages: structuredClone(rows.filter(row => !Object.hasOwn(known, row.id) || known[row.id] !== row.viewRevision)) }
  }
  const removeSessionMessages = (accountId, sessionId) => {
    const result = db.prepare(`DELETE FROM ops_messages
      WHERE account_id = ? AND json_extract(body, '$.sessionId') = ?`).run(accountId, sessionId)
    messageViews.delete(JSON.stringify([accountId, sessionId]))
    return result
  }
  function freshItems(accountId, items) {
    const seen = new Set()
    return items.filter((item) => {
      item.fingerprint = createHash('sha256').update(item.url).digest('hex')
      item.titleKey = item.title.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
      if (seen.has(item.fingerprint) || seen.has(item.titleKey)) return false
      seen.add(item.fingerprint)
      seen.add(item.titleKey)
      return !db.prepare(`SELECT 1 FROM ops_source_items WHERE account_id = ? AND used_at IS NOT NULL
        AND (fingerprint = ? OR title_key = ?) LIMIT 1`).get(accountId, item.fingerprint, item.titleKey)
    })
  }
  const recordItems = db.transaction((accountId, items, runId, used) => {
    const query = db.prepare(`INSERT INTO ops_source_items
      (account_id, fingerprint, title_key, body, used_at, run_id) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_id, fingerprint) DO UPDATE SET body = excluded.body,
      used_at = COALESCE(excluded.used_at, ops_source_items.used_at), run_id = excluded.run_id`)
    for (const item of items) query.run(
      accountId, item.fingerprint, item.titleKey, JSON.stringify(item), used ? Date.now() : null, runId,
    )
  })
  const claimSlot = (taskId, slot) => db.prepare(
    'INSERT OR IGNORE INTO ops_schedule_slots (task_id, slot) VALUES (?, ?)',
  ).run(taskId, slot).changes === 1
  const claimMarker = (accountId, name) => db.prepare(
    'INSERT OR IGNORE INTO ops_markers (account_id, name) VALUES (?, ?)',
  ).run(accountId, name).changes === 1
  return {
    list, get, put, remove, clear, all, message, sessionMessages, removeSessionMessages,
    sessionMessageViews, sessionMessageViewState,
    presentationCacheState: () => ({ sessions: messageViews.size, limit: MESSAGE_VIEW_CACHE_LIMIT }),
    freshItems, recordItems, claimSlot, claimMarker,
    transaction: (action) => {
      try { return db.transaction(action)() }
      catch (error) { messageViews.clear(); throw error }
    },
    close: () => { messageViews.clear(); db.close() },
  }
}

module.exports = { createOpsStore, uid }
