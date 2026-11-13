/** Bound each encoding pass and yield to the UI; do not percent-encode an
 * entire diagnostic report or keep a second full-sized base64 copy. */
export const yieldUploadWork = () => new Promise<void>(resolve => setTimeout(resolve, 0))

export async function encodeUploadChunks(text: string, check: () => void = () => {}) {
  const chunks: Uint8Array[] = []
  let buffer = new Uint8Array(256 * 1024)
  let used = 0
  for (let offset = 0; offset < text.length;) {
    await yieldUploadWork()
    check()
    let end = Math.min(offset + 16 * 1024, text.length)
    const last = text.charCodeAt(end - 1)
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--
    const bytes = encodeURIComponent(text.slice(offset, end)).replace(/%([0-9A-F]{2})/g,
      (_match, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    for (let i = 0; i < bytes.length; i++) {
      buffer[used++] = bytes.charCodeAt(i)
      if (used === buffer.length) {
        chunks.push(buffer)
        buffer = new Uint8Array(256 * 1024)
        used = 0
      }
    }
    offset = end
  }
  if (used) chunks.push(buffer.slice(0, used))
  return chunks
}
