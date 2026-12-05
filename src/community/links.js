const targets = new Set(['repository', 'author'])

export async function openCommunityLink(event, target, bridge = globalThis.window?.mpDesktop) {
  if (!targets.has(target)) {
    event.preventDefault()
    throw new Error('无法打开此项目链接')
  }
  if (!bridge) return
  event.preventDefault()
  if (typeof bridge.openExternal !== 'function') throw new Error('当前环境无法打开外部链接')
  await bridge.openExternal(target)
}
