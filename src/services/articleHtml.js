// 文章 HTML 清理：保留排版，去除可执行内容和可导航到桌面桥接的链接。
import DOMPurify from 'dompurify'

export function previewArticleHtml(html = '') {
  const preview = document.createElement('template')
  preview.innerHTML = cleanArticleHtml(html)
  const wechatImage = value => {
    try {
      const url = new URL(value)
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port
        || !/(^|\.)(qpic|qlogo)\.cn$/.test(url.hostname)) return null
      url.protocol = 'https:'
      return url.href
    } catch { return null }
  }
  for (const image of preview.content.querySelectorAll('img')) {
    const src = image.getAttribute('src') || ''
    const managed = image.hasAttribute('data-oa-image-id')
    const lazy = !managed && wechatImage(image.getAttribute('data-src'))
    if (lazy && (!src || src === 'about:blank' || /^data:image\/(?:png|gif|jpe?g|webp);/i.test(src))) {
      image.setAttribute('src', lazy)
    }
    const remote = wechatImage(image.getAttribute('src'))
    if (remote) {
      image.setAttribute('referrerpolicy', 'no-referrer')
      image.setAttribute('src', remote)
    }
  }
  return preview.innerHTML
}

export function cleanArticleHtml(html = '') {
  const clean = DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['iframe', 'form', 'input', 'button', 'object', 'embed', 'script', 'style'],
    FORBID_ATTR: ['srcdoc', 'formaction'],
  })
  if (!clean.includes('data-oa-image-id')) return clean
  const fragment = document.createElement('template')
  fragment.innerHTML = clean
  for (const image of fragment.content.querySelectorAll('img[data-oa-image-id]')) {
    const id = image.getAttribute('data-oa-image-id')
    if (/^img_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      image.src = `mp-ops://app/images/${id}.png`
    }
  }
  return fragment.innerHTML
}
