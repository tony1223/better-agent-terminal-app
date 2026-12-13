import type { ClaudeChannel } from '@/api/channels/claude'

// The wire offset counts backwards from the newest row. Keep an absolute
// boundary so a desktop append between taps cannot move the requested page.
export async function readArchivePage(
  channel: ClaudeChannel,
  id: string,
  position: { total?: number; before?: number },
  isCurrent: () => boolean,
) {
  const limit = 100
  let total = position.total ?? 0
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
