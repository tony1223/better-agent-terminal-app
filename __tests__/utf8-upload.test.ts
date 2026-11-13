import { encodeUploadChunks } from '../src/utils/utf8-upload'
import { Buffer } from 'buffer'

test('yields during preparation and preserves Unicode across encoding and upload boundaries', async () => {
  const text = 'a'.repeat(16383) + '📱重連\n'.repeat(30000)
  let uiRan = false
  setTimeout(() => { uiRan = true }, 0)
  const check = jest.fn()
  const chunks = await encodeUploadChunks(text, check)
  expect(uiRan).toBe(true)
  expect(check.mock.calls.length).toBeGreaterThan(1)
  expect(chunks.length).toBeGreaterThan(1)
  expect(chunks.every(chunk => chunk.length <= 256 * 1024)).toBe(true)
  expect(Buffer.concat(chunks.map(chunk => Buffer.from(chunk))).toString('utf8')).toBe(text)
})

test('stops preparing when the host changes', async () => {
  const check = jest.fn().mockImplementationOnce(() => {}).mockImplementation(() => { throw new Error('host changed') })
  await expect(encodeUploadChunks('x'.repeat(50000), check)).rejects.toThrow('host changed')
  expect(check).toHaveBeenCalledTimes(2)
})
