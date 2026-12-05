// Coalesce from the first event, and retain one follow-up when a read is in flight.
export function createWorkspaceRefresh({ read, apply, failed, changed = () => {}, delay = 80,
  setTimer = setTimeout, clearTimer = clearTimeout }) {
  const entries = new Map()
  function entryFor(accountId) {
    if (!entries.has(accountId)) entries.set(accountId, { request: null, timer: null, dirty: false })
    return entries.get(accountId)
  }
  function schedule(accountId) {
    if (!accountId) return
    const entry = entryFor(accountId)
    entry.dirty = true
    if (entry.request || entry.timer !== null) return
    entry.timer = setTimer(() => {
      entry.timer = null
      void load(accountId)
    }, delay)
  }
  function load(accountId) {
    if (!accountId) return Promise.resolve()
    const entry = entryFor(accountId)
    if (entry.request) return entry.request
    if (entry.timer !== null) clearTimer(entry.timer)
    entry.timer = null
    entry.dirty = false
    const current = () => entries.get(accountId) === entry
    entry.request = Promise.resolve().then(() => current() ? read(accountId) : undefined).then(value => {
      if (current()) return apply(accountId, value)
    }).catch(error => {
      if (current()) failed(accountId, error)
    }).finally(() => {
      entry.request = null
      if (!current()) return
      changed()
      if (entry.dirty) schedule(accountId)
      else entries.delete(accountId)
    })
    changed()
    return entry.request
  }
  function invalidate(accountId) {
    const entry = entries.get(accountId)
    if (entry?.timer !== null && entry?.timer !== undefined) clearTimer(entry.timer)
    entries.delete(accountId)
    changed()
  }
  return { load, schedule, invalidate,
    pending: accountId => entries.get(accountId)?.request,
    loading: accountId => Boolean(entries.get(accountId)?.request),
  }
}
