<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { ArrowLeft, Copy, Users } from 'lucide-vue-next'
import DeskDialog from './DeskDialog.vue'
import CommunityFooter from './CommunityFooter.vue'
import CommunityLinks from './CommunityLinks.vue'
import groupImage from '../assets/community/qq-group.png'
import captureImage from '../assets/community/development-capture.webp'
import topicsImage from '../assets/community/development-topics.webp'
import {
  COMMUNITY_NOTICE_ID, COMMUNITY_NOTICE_TITLE, COMMUNITY_NOTICE_PARAGRAPHS,
  COMMUNITY_GROUP_NUMBER, DEVELOPMENT_PREVIEW_LABEL, createNoticePreferences,
} from '../community/notice.js'

defineProps({ demo: { type: Boolean, default: false } })

const preferences = createNoticePreferences()
const neverShow = ref(preferences.isHidden())
const preferenceStatus = ref('')
const copyStatus = ref('')
const qrUnavailable = ref(false)
const previewUnavailable = ref([false, false])
const previews = [captureImage, topicsImage]
const dialogScope = ref(null)
const visibleView = ref('')
const returnToNotice = ref(false)
const previewIndex = computed(() => Number(visibleView.value.split(':')[1] || 0))
const title = computed(() => visibleView.value === 'notice' ? COMMUNITY_NOTICE_TITLE
  : visibleView.value === 'group' ? '电商行业交流群' : DEVELOPMENT_PREVIEW_LABEL)
const width = computed(() => visibleView.value === 'notice' ? 680 : visibleView.value === 'group' ? 420 : 1000)
let requestedView = ''
let automaticRequest = false
let previousFocus = null
let noticeReturnSelector = ''
let observer = null
let scheduled = false
let disposed = false
let focusTicket = 0

function otherDialogOpen() {
  return [...document.querySelectorAll('.weui-mask, .weui-dialog, [role="dialog"], [role="alertdialog"], dialog[open]')]
    .some((element) => !element.closest('.community-dialog-scope') && element.getClientRects().length > 0)
}

function editing(element) {
  return element?.matches('input:not([type="button"]):not([type="checkbox"]):not([type="radio"]), textarea, select')
    || element?.isContentEditable || Boolean(element?.closest('[contenteditable="true"], [contenteditable=""]'))
}

function rememberFocus() {
  const element = document.activeElement
  let selection = null
  try {
    if (typeof element?.selectionStart === 'number') {
      selection = [element.selectionStart, element.selectionEnd, element.selectionDirection]
    }
  } catch { /* Some input types do not expose a text selection. */ }
  const ranges = []
  if (element?.isContentEditable) {
    const selected = document.getSelection()
    for (let index = 0; index < (selected?.rangeCount || 0); index++) ranges.push(selected.getRangeAt(index).cloneRange())
  }
  return { element, selection, ranges }
}

function focusDialog(selector = '[data-community-initial-focus]') {
  const ticket = ++focusTicket
  nextTick(() => {
    if (disposed || ticket !== focusTicket || !visibleView.value || otherDialogOpen()) return
    const control = dialogScope.value?.querySelector(selector) || dialogScope.value?.querySelector('.dialog-close')
    control?.focus({ preventScroll: true })
  })
}

function syncAvailability() {
  if (disposed) return
  // A critical dialog can appear after the notice. Yield without treating the notice as read.
  if (otherDialogOpen()) {
    if (visibleView.value) {
      visibleView.value = ''
      focusTicket++
    }
    return
  }
  if (!requestedView || visibleView.value) return
  if (automaticRequest && editing(document.activeElement)) return
  if (!previousFocus) previousFocus = rememberFocus()
  visibleView.value = requestedView
  focusDialog()
}

function scheduleAvailability() {
  if (scheduled || disposed) return
  scheduled = true
  queueMicrotask(() => {
    scheduled = false
    syncAvailability()
  })
}

function requestView(view, automatic = false) {
  requestedView = view
  automaticRequest = automatic
  returnToNotice.value = false
  copyStatus.value = ''
  syncAvailability()
}

function openSubview(view, selector) {
  noticeReturnSelector = selector
  returnToNotice.value = true
  requestedView = view
  automaticRequest = false
  visibleView.value = view
  copyStatus.value = ''
  focusDialog()
}

function openPreview(index) {
  openSubview('preview:' + index, `[data-community-preview="${index}"]`)
}

async function close() {
  if (!visibleView.value || otherDialogOpen()) return
  if (returnToNotice.value) {
    returnToNotice.value = false
    requestedView = 'notice'
    visibleView.value = 'notice'
    focusDialog(noticeReturnSelector)
    return
  }
  if (visibleView.value === 'notice') preferences.dismiss(COMMUNITY_NOTICE_ID)
  const saved = previousFocus
  const ownedFocus = dialogScope.value?.contains(document.activeElement)
  previousFocus = null
  requestedView = ''
  visibleView.value = ''
  focusTicket++
  await nextTick()
  const active = document.activeElement
  if (!ownedFocus || otherDialogOpen() || !saved?.element?.isConnected
    || (active && active !== document.body && active.isConnected)) return
  saved.element.focus({ preventScroll: true })
  if (saved.selection) saved.element.setSelectionRange(...saved.selection)
  if (saved.ranges.length) {
    const selection = document.getSelection()
    selection?.removeAllRanges()
    saved.ranges.forEach((range) => selection?.addRange(range))
  }
}

function onKeydown(event) {
  if (!visibleView.value || otherDialogOpen()) return
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    close()
  } else if (event.key === 'Tab') {
    const controls = [...dialogScope.value.querySelectorAll('a[href], button:not(:disabled), input:not(:disabled), [tabindex="0"]')]
      .filter((element) => element.getClientRects().length > 0)
    const first = controls[0]
    const last = controls.at(-1)
    if ((event.shiftKey && document.activeElement === first)
      || (!event.shiftKey && document.activeElement === last)
      || !dialogScope.value.contains(document.activeElement)) {
      event.preventDefault()
      const target = event.shiftKey ? last : first
      target?.focus({ preventScroll: true })
    }
  }
}

function onFocusIn(event) {
  if (visibleView.value && !dialogScope.value?.contains(event.target) && !otherDialogOpen()) focusDialog()
  scheduleAvailability()
}

function changePreference(event) {
  neverShow.value = event.target.checked
  preferenceStatus.value = preferences.setHidden(neverShow.value) ? '' : '无法保存偏好，本次仍会生效。'
}

async function copyGroupNumber() {
  copyStatus.value = ''
  try {
    if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable')
    await navigator.clipboard.writeText(COMMUNITY_GROUP_NUMBER)
    copyStatus.value = '群号已复制'
  } catch { copyStatus.value = '复制失败，请手动选择群号。' }
}

onMounted(() => {
  observer = new MutationObserver(scheduleAvailability)
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['open', 'hidden', 'aria-hidden', 'style', 'class'] })
  document.addEventListener('keydown', onKeydown, true)
  document.addEventListener('focusin', onFocusIn)
  document.addEventListener('focusout', scheduleAvailability)
  if (preferences.shouldShow()) requestView('notice', true)
})

onBeforeUnmount(() => {
  disposed = true
  focusTicket++
  observer?.disconnect()
  document.removeEventListener('keydown', onKeydown, true)
  document.removeEventListener('focusin', onFocusIn)
  document.removeEventListener('focusout', scheduleAvailability)
})
</script>

<template>
  <CommunityFooter :demo="demo" @notice="requestView('notice')" @group="requestView('group')" />
  <div
    ref="dialogScope"
    class="community-dialog-scope"
    :role="visibleView ? 'dialog' : undefined"
    :aria-modal="visibleView ? 'true' : undefined"
    :aria-label="visibleView ? title : undefined"
    :data-community-dialog="visibleView || undefined"
  >
    <DeskDialog v-if="visibleView" :title="title" :width="width" @close="close">
      <div v-if="visibleView === 'notice'" class="notice-copy" data-testid="community-notice-copy">
        <p v-for="paragraph in COMMUNITY_NOTICE_PARAGRAPHS" :key="paragraph">{{ paragraph }}</p>
        <div class="development-previews">
          <template v-for="(image, index) in previews" :key="image">
            <button
              v-if="!previewUnavailable[index]"
              type="button"
              class="development-preview"
              :data-community-preview="index"
              :aria-label="`放大自用开发版预览${index + 1}，非本版功能`"
              @click="openPreview(index)"
            >
              <img :src="image" :alt="`自用开发版预览${index + 1}，非本版功能`" width="440" height="248" @error="previewUnavailable[index] = true">
              <span>{{ DEVELOPMENT_PREVIEW_LABEL }}</span>
            </button>
          </template>
        </div>
        <div class="notice-links">
          <CommunityLinks />
          <button type="button" class="text-command" data-community-open="group" @click="openSubview('group', '[data-community-open=group]')">
            <Users :size="14" aria-hidden="true" />电商行业交流群
          </button>
        </div>
      </div>
      <div v-else-if="visibleView === 'group'" class="community-group">
        <img v-if="!qrUnavailable" class="group-image" :src="groupImage" alt="电商行业交流群，QQ群1125134674二维码" width="272" @error="qrUnavailable = true">
        <p v-else role="status">群二维码暂不可用</p>
        <div class="group-number">
          <label for="community-qq-number">QQ群</label>
          <input id="community-qq-number" :value="COMMUNITY_GROUP_NUMBER" readonly aria-label="QQ群号" @focus="$event.target.select()">
          <button type="button" class="copy-number" title="复制群号" aria-label="复制群号" data-community-copy data-community-initial-focus @click="copyGroupNumber">
            <Copy :size="16" aria-hidden="true" />
          </button>
        </div>
        <p class="group-status" role="status">{{ copyStatus }}</p>
      </div>
      <div v-else class="enlarged-preview">
        <img v-if="!previewUnavailable[previewIndex]" :src="previews[previewIndex]" :alt="DEVELOPMENT_PREVIEW_LABEL" @error="previewUnavailable[previewIndex] = true">
        <p v-else role="status">图片暂不可用</p>
      </div>
      <template #footer>
        <div v-if="visibleView === 'notice'" class="notice-actions">
          <label class="notice-preference">
            <input type="checkbox" :checked="neverShow" data-community-never-show @change="changePreference">
            <span>不再提示</span>
          </label>
          <button type="button" class="weui-btn weui-btn_mini weui-btn_primary" data-community-dismiss data-community-initial-focus @click="close">知道了</button>
          <p v-if="preferenceStatus" class="preference-status" role="status">{{ preferenceStatus }}</p>
        </div>
        <button v-else-if="returnToNotice" type="button" class="weui-btn weui-btn_mini weui-btn_default return-notice" data-community-back data-community-initial-focus @click="close">
          <ArrowLeft :size="15" aria-hidden="true" />返回项目说明
        </button>
        <button v-else type="button" class="weui-btn weui-btn_mini weui-btn_default" @click="close">关闭</button>
      </template>
    </DeskDialog>
  </div>
</template>

<style scoped>
.community-dialog-scope :deep(.desk-dialog) {
  max-width: calc(100vw - 32px);
  max-height: calc(100vh - 32px);
  max-height: calc(100dvh - 32px);
  border-radius: 8px;
}

.community-dialog-scope :deep(.dialog-hd),
.community-dialog-scope :deep(.dialog-ft) {
  flex: none;
}

.community-dialog-scope :deep(.dialog-hd) {
  padding-right: 64px;
  overflow-wrap: anywhere;
}

.community-dialog-scope :deep(.dialog-close) {
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  top: 12px;
  right: 12px;
}

.community-dialog-scope :deep(.dialog-bd) {
  overscroll-behavior: contain;
}

.notice-copy {
  line-height: 1.85;
  overflow-wrap: anywhere;
}

.notice-copy > p + p {
  margin-top: 14px;
}

.development-previews {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
  margin-top: 20px;
}

.development-preview {
  min-width: 0;
  padding: 0;
  border: 0;
  background: none;
  color: var(--text-2);
  font: inherit;
  font-size: 12px;
  text-align: left;
  cursor: zoom-in;
}

.development-preview img {
  display: block;
  width: 100%;
  height: auto;
  aspect-ratio: 16 / 9;
  object-fit: contain;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg-page);
}

.development-preview span {
  display: block;
  margin-top: 6px;
}

.notice-links {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px 16px;
  margin-top: 16px;
  font-size: 13px;
}

.text-command {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 32px;
  padding: 0;
  border: 0;
  background: none;
  color: var(--link);
  font: inherit;
  cursor: pointer;
}

.text-command:hover {
  text-decoration: underline;
}

.notice-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 16px;
  width: 100%;
}

.notice-preference {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-height: 32px;
  color: var(--text-2);
  cursor: pointer;
}

.notice-preference input {
  width: 16px;
  height: 16px;
  margin: 0;
  accent-color: var(--brand);
}

.preference-status {
  width: 100%;
  color: var(--text-2);
  font-size: 12px;
  text-align: left;
}

.community-group {
  text-align: center;
}

.group-image {
  display: block;
  width: 272px;
  max-width: 100%;
  height: auto;
  margin: 0 auto 16px;
}

.group-number {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
}

.group-number input {
  width: 126px;
  min-width: 0;
  padding: 5px 6px;
  border: 1px solid var(--border);
  border-radius: 4px;
  font: inherit;
  text-align: center;
  background: #fff;
  color: var(--text-1);
}

.copy-number {
  display: inline-grid;
  place-items: center;
  width: 32px;
  height: 32px;
  flex: none;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: #fff;
  color: var(--text-2);
  cursor: pointer;
}

.group-status {
  min-height: 24px;
  margin-top: 8px;
  color: var(--text-2);
  font-size: 13px;
}

.enlarged-preview img {
  display: block;
  width: 100%;
  height: auto;
}

.return-notice {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

button:focus-visible,
input:focus-visible {
  outline: 2px solid var(--link);
  outline-offset: 2px;
}

@media (max-width: 480px) {
  .community-dialog-scope :deep(.dialog-hd) {
    padding-left: 16px;
  }

  .community-dialog-scope :deep(.dialog-bd),
  .community-dialog-scope :deep(.dialog-ft) {
    padding-left: 16px;
    padding-right: 16px;
  }

  .development-previews {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
