export const COMMUNITY_NOTICE_ID = 'community-author-20261205'
export const COMMUNITY_NOTICE_TITLE = '说说这个版本'
export const COMMUNITY_NOTICE_PARAGRAPHS = Object.freeze([
  '这段时间我给软件加了不少东西，也修了不少问题。新版比最开始预想的好用很多，现在我自己也已经用进实际工作里了，所以新版的整套功能，我不打算全部开源了，想留着自己用。',
  '另外说实话，之前开源后收到的关注和反馈比较少，GitHub上的Star也不多。继续花时间把自用的整套新版整理出来公开，目前确实没太大动力。',
  '不过，已经开源的部分我还是想把它做好。这次保留原有公开功能和API接入，把Bot上下文整理、报错、兼容性这些修复补上，整理成一个能正常使用的社区版。',
  '如果这个项目确实帮到了你，欢迎点个Star，或者反馈一下使用情况。让我知道有人在用，对继续维护也挺重要的。',
])
export const COMMUNITY_GROUP_NUMBER = '1125134674'
export const DEVELOPMENT_PREVIEW_LABEL = '自用开发版预览，非本版功能'
export const NOTICE_HIDDEN_KEY = 'wechatoastudio:community-notice:hidden'
export const NOTICE_DISMISSED_PREFIX = 'wechatoastudio:community-notice:dismissed:'

export function createNoticePreferences({ getStorage = () => globalThis.localStorage } = {}) {
  const dismissed = new Set()
  const read = (key) => {
    try { return getStorage()?.getItem(key) }
    catch { return null }
  }
  const write = (key, value) => {
    try {
      const storage = getStorage()
      if (!storage) return false
      storage.setItem(key, value)
      return true
    } catch { return false }
  }
  let hidden = read(NOTICE_HIDDEN_KEY) === '1'

  function isDismissed(id) {
    return dismissed.has(id) || read(NOTICE_DISMISSED_PREFIX + id) === '1'
  }

  return {
    isHidden: () => hidden,
    isDismissed,
    shouldShow: (id = COMMUNITY_NOTICE_ID) => !hidden && !isDismissed(id),
    dismiss(id = COMMUNITY_NOTICE_ID) {
      dismissed.add(id)
      return write(NOTICE_DISMISSED_PREFIX + id, '1')
    },
    setHidden(value) {
      hidden = Boolean(value)
      return write(NOTICE_HIDDEN_KEY, hidden ? '1' : '0')
    },
  }
}
