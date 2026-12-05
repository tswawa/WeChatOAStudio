const { test } = require('node:test')
const assert = require('node:assert/strict')

const notice = import('../src/community/notice.js')
const links = import('../src/community/links.js')

function storageFixture() {
  const values = new Map()
  const storage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
  }
  return { values, storage, options: { getStorage: () => storage } }
}

test('new notices are eligible without any login or account state', async () => {
  const { createNoticePreferences, COMMUNITY_NOTICE_ID } = await notice
  const f = storageFixture()
  const preferences = createNoticePreferences(f.options)
  assert.equal(preferences.shouldShow(), true)
  assert.equal(preferences.shouldShow(COMMUNITY_NOTICE_ID), true)
  assert.equal(preferences.isHidden(), false)
  assert.equal(f.values.size, 0)
})

test('normal dismissal persists once per notice ID, including after another version', async () => {
  const { createNoticePreferences } = await notice
  const f = storageFixture()
  const first = createNoticePreferences(f.options)
  assert.equal(first.dismiss('release-a'), true)
  assert.equal(first.shouldShow('release-a'), false)
  const restarted = createNoticePreferences(f.options)
  assert.equal(restarted.shouldShow('release-a'), false)
  assert.equal(restarted.shouldShow('release-b'), true)
  restarted.dismiss('release-b')
  const later = createNoticePreferences(f.options)
  assert.equal(later.shouldShow('release-a'), false)
  assert.equal(later.shouldShow('release-b'), false)
  assert.equal(later.shouldShow('release-c'), true)
  assert.equal(later.isHidden(), false)
})

test('permanent opt-out survives new instances and future notice versions without dismissal', async () => {
  const { createNoticePreferences, NOTICE_HIDDEN_KEY } = await notice
  const f = storageFixture()
  const preferences = createNoticePreferences(f.options)
  assert.equal(preferences.setHidden(true), true)
  assert.equal(f.values.get(NOTICE_HIDDEN_KEY), '1')
  assert.equal(preferences.isDismissed('release-a'), false)
  const restarted = createNoticePreferences(f.options)
  for (const id of ['release-a', 'release-b', 'release-2099']) assert.equal(restarted.shouldShow(id), false)
  restarted.dismiss('release-b')
  assert.equal(f.values.get(NOTICE_HIDDEN_KEY), '1')
  assert.equal(createNoticePreferences(f.options).shouldShow('release-2100'), false)
})

test('unchecking opt-out persists independently without forgetting already-read notices', async () => {
  const { createNoticePreferences, NOTICE_HIDDEN_KEY } = await notice
  const f = storageFixture()
  const preferences = createNoticePreferences(f.options)
  preferences.dismiss('release-a')
  preferences.setHidden(true)
  const manual = createNoticePreferences(f.options)
  assert.equal(manual.isHidden(), true)
  assert.equal(manual.setHidden(false), true)
  assert.equal(f.values.get(NOTICE_HIDDEN_KEY), '0')
  const restarted = createNoticePreferences(f.options)
  assert.equal(restarted.isHidden(), false)
  assert.equal(restarted.shouldShow('release-a'), false)
  assert.equal(restarted.shouldShow('release-b'), true)
})

test('opening or inspecting a notice never writes a dismissal or resets opt-out', async () => {
  const { createNoticePreferences } = await notice
  const f = storageFixture()
  const preferences = createNoticePreferences(f.options)
  preferences.setHidden(true)
  const before = [...f.values]
  preferences.isHidden()
  preferences.isDismissed('release-a')
  preferences.shouldShow('release-a')
  assert.deepEqual([...f.values], before)
})

test('denied localStorage access falls back to in-memory preferences without throwing', async () => {
  const { createNoticePreferences } = await notice
  const preferences = createNoticePreferences({ getStorage() { throw new Error('Synthetic security denial') } })
  assert.equal(preferences.shouldShow('release-a'), true)
  assert.equal(preferences.dismiss('release-a'), false)
  assert.equal(preferences.shouldShow('release-a'), false)
  assert.equal(preferences.shouldShow('release-b'), true)
  assert.equal(preferences.setHidden(true), false)
  assert.equal(preferences.shouldShow('release-b'), false)
  assert.equal(preferences.setHidden(false), false)
  assert.equal(preferences.shouldShow('release-b'), true)
})

test('storage read and quota write failures retain usable in-memory state', async () => {
  const { createNoticePreferences } = await notice
  const preferences = createNoticePreferences({ getStorage: () => ({
    getItem() { throw new Error('Synthetic read failure') },
    setItem() { throw new Error('Synthetic quota failure') },
  }) })
  assert.equal(preferences.dismiss('release-a'), false)
  assert.equal(preferences.shouldShow('release-a'), false)
  assert.equal(preferences.setHidden(true), false)
  assert.equal(preferences.isHidden(), true)
})

test('missing storage and malformed preference values do not break startup', async () => {
  const { createNoticePreferences, NOTICE_HIDDEN_KEY, NOTICE_DISMISSED_PREFIX } = await notice
  const missing = createNoticePreferences({ getStorage: () => undefined })
  assert.equal(missing.shouldShow(), true)
  assert.equal(missing.dismiss(), false)
  assert.equal(missing.shouldShow(), false)
  const f = storageFixture()
  f.values.set(NOTICE_HIDDEN_KEY, '{invalid-json')
  f.values.set(NOTICE_DISMISSED_PREFIX + 'release-a', 'false')
  assert.equal(createNoticePreferences(f.options).shouldShow('release-a'), true)
})

test('approved author copy and group number remain exact plain text', async () => {
  const { COMMUNITY_NOTICE_TITLE, COMMUNITY_NOTICE_PARAGRAPHS, COMMUNITY_GROUP_NUMBER, DEVELOPMENT_PREVIEW_LABEL } = await notice
  assert.equal(COMMUNITY_NOTICE_TITLE, '说说这个版本')
  assert.deepEqual(COMMUNITY_NOTICE_PARAGRAPHS, [
    '这段时间我给软件加了不少东西，也修了不少问题。新版比最开始预想的好用很多，现在我自己也已经用进实际工作里了，所以新版的整套功能，我不打算全部开源了，想留着自己用。',
    '另外说实话，之前开源后收到的关注和反馈比较少，GitHub上的Star也不多。继续花时间把自用的整套新版整理出来公开，目前确实没太大动力。',
    '不过，已经开源的部分我还是想把它做好。这次保留原有公开功能和API接入，把Bot上下文整理、报错、兼容性这些修复补上，整理成一个能正常使用的社区版。',
    '如果这个项目确实帮到了你，欢迎点个Star，或者反馈一下使用情况。让我知道有人在用，对继续维护也挺重要的。',
  ])
  assert.equal(COMMUNITY_GROUP_NUMBER, '1125134674')
  assert.equal(DEVELOPMENT_PREVIEW_LABEL, '自用开发版预览，非本版功能')
})

test('web project links retain ordinary anchor navigation', async () => {
  const { openCommunityLink } = await links
  for (const target of ['author', 'repository']) {
    let prevented = false
    await openCommunityLink({ preventDefault() { prevented = true } }, target, null)
    assert.equal(prevented, false)
  }
})

test('desktop links use only the existing allowlisted bridge target after a click', async () => {
  const { openCommunityLink } = await links
  const calls = []
  const bridge = { openExternal: async (target) => calls.push(target) }
  let prevented = 0
  const event = { preventDefault() { prevented++ } }
  assert.deepEqual(calls, [])
  await openCommunityLink(event, 'repository', bridge)
  await openCommunityLink(event, 'author', bridge)
  assert.deepEqual(calls, ['repository', 'author'])
  assert.equal(prevented, 2)
  await assert.rejects(openCommunityLink(event, 'https://invalid.example', bridge), /无法打开/)
  assert.deepEqual(calls, ['repository', 'author'])
})

test('unavailable or rejected desktop links surface an error without web fallback', async () => {
  const { openCommunityLink } = await links
  let prevented = 0
  const event = { preventDefault() { prevented++ } }
  await assert.rejects(openCommunityLink(event, 'repository', {}), /无法打开/)
  await assert.rejects(openCommunityLink(event, 'author', { openExternal: async () => { throw new Error('Synthetic rejection') } }), /Synthetic rejection/)
  assert.equal(prevented, 2)
})
