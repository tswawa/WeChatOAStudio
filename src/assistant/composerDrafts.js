// Unsent author input is local UI state, never model memory or a queued send.
import { effectScope, reactive, watch } from 'vue'

const storagePrefix = 'mp-ops.bot-composer.v1:'
export const composerDraftKey = (accountId, sessionId = 'new') => JSON.stringify([accountId, sessionId || 'new'])

export function createComposerDraftStore(getStorage = () => globalThis.localStorage) {
  const drafts = new Map()
  const persistence = effectScope(true)
  function composerDraft(key) {
    if (drafts.has(key)) return drafts.get(key)
    let saved
    try { saved = JSON.parse(getStorage()?.getItem(storagePrefix + key) || 'null') } catch {}
    const draft = reactive({ text: typeof saved?.text === 'string' ? saved.text : '',
      attachments: Array.isArray(saved?.attachments) ? saved.attachments : [], submission: null })
    drafts.set(key, draft)
    // The detached scope keeps persistence alive when the composer is remounted mid-send.
    persistence.run(() => watch(() => [draft.text, draft.attachments], () => {
      try {
        const storage = getStorage()
        if (draft.text || draft.attachments.length) storage?.setItem(storagePrefix + key,
          JSON.stringify({ text: draft.text, attachments: draft.attachments }))
        else storage?.removeItem(storagePrefix + key)
      } catch {}
    }, { deep: true, flush: 'sync' }))
    return draft
  }
  function acknowledgeComposerMessages(key, messages = []) {
    const draft = drafts.get(key), submission = draft?.submission
    if (!submission) return
    if (messages.some(message => message.role === 'user' && !submission.previousIds.includes(message.id)
      && message.text === (submission.text.trim() || '\u8bf7\u67e5\u770b\u9644\u4ef6\u3002')
      && submission.ids.every(id => message.attachments?.some(item => item.id === id)))) {
      clearComposerSubmission(draft, submission)
    }
  }
  return { composerDraft, acknowledgeComposerMessages, dispose: () => persistence.stop() }
}

export function clearComposerSubmission(draft, submission) {
  if (!submission || draft.submission !== submission) return
  if (draft.text === submission.text) draft.text = ''
  const ids = new Set(submission.ids)
  draft.attachments = draft.attachments.filter(item => !ids.has(item.id))
  draft.submission = null
}

export const { composerDraft, acknowledgeComposerMessages } = createComposerDraftStore()
