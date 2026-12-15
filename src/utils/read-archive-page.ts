import type { ClaudeChannel } from '@/api/channels/claude'

export function isRemoteHistoryGap(items: unknown): boolean {
  if (!Array.isArray(items) || items.length !== 1) return false
  return items[0]?.historyGap?.id === 'hist-remote-gap' || items[0]?.id === 'hist-remote-gap'
}

export function remoteCursor(items: unknown) {
  const page = Array.isArray(items) && items[0]?.remotePage
  if (typeof page?.key !== 'string' || !page.key || !Number.isSafeInteger(page.before) || page.before < 0) return
  return { key: page.key as string, before: page.before as number, total: page.before as number }
}

// The wire offset counts backwards from the newest row. Keep an absolute
// boundary so a desktop append between taps cannot move the requested page.
export async function readArchivePage(
  channel: ClaudeChannel,
  id: string,
  position: { total?: number; before?: number; key?: string },
  isCurrent: () => boolean,
) {
  const limit = 100
  let total = position.total ?? 0
  if (position.key && position.before !== undefined && isCurrent()) {
    const page = await channel.remoteHistory(id, position.key, position.before, limit)
    if (!isCurrent()) return null
    if (page.end !== position.before || !Number.isSafeInteger(page.start) || page.start < 0 ||
      page.start >= page.end || !Array.isArray(page.messages) || page.messages.length !== page.end - page.start ||
      isRemoteHistoryGap(page.messages)) throw new Error('Invalid remote history range')
    return { messages: page.messages, before: page.start, total }
  }
  for (let attempt = 0; attempt < 3 && isCurrent(); attempt++) {
    const offset = position.before === undefined ? 0 : total - position.before
    const result = await channel.loadArchived(id, offset, limit)
    if (!isCurrent() || !result) return null
    if (!Array.isArray(result.messages)) throw new Error('Invalid archive page')
    const nextTotal = Number.isSafeInteger(result.total) ? result.total : result.messages.length
    if (position.before !== undefined && nextTotal !== total) {
      if (nextTotal < total) throw new Error('Archive replaced while reading')
      total = nextTotal
      continue
    }
    const end = nextTotal - offset
    // New hosts may shorten a page to stay within the frame size limit.
    const before = result.start ?? Math.max(0, end - result.messages.length)
    if (end < 0 || (result.end !== undefined && result.end !== end) ||
      !Number.isSafeInteger(before) || before < 0 || before > end ||
      (result.hasMore && before === end)) throw new Error('Invalid archive range')
    return { messages: result.messages, before: result.hasMore ? before : 0, total: nextTotal }
  }
  if (isCurrent()) throw new Error('Archive changed while reading')
  return null
}
