import React from 'react'
import Renderer, { act } from 'react-test-renderer'
import { Alert, Clipboard, Image, Keyboard, Linking, Modal, Text, TouchableOpacity } from 'react-native'
import { ChatFilePreviewProvider, FilePreviewModal } from '../src/components/claude/FilePreviewModal'
import { RemoteImagePreview } from '../src/components/claude/RemoteImagePreview'
import { ToolCallCard } from '../src/components/claude/ToolCallCard'
import { MessageBubble } from '../src/components/claude/MessageBubble'
import { StreamingText } from '../src/components/claude/StreamingText'
import type { ClaudeToolCall } from '../src/types'

// Exercise the real parser and render rules, not the global text-only mock.
jest.unmock('react-native-markdown-display')
const mockT = (key: string) => key
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: mockT }) }))
let mockChannels: any
let mockProfileStatus = 'ready'
let mockUsesProfileContext = false
const mockRetryConnection = jest.fn()
jest.mock('../src/stores/connection-store', () => ({ useConnectionStore: (selector: any) => selector({ channels: mockChannels, profileStatus: mockProfileStatus, client: { supportsProfileContext: mockUsesProfileContext }, retryNow: mockRetryConnection }) }))
const mockSave = jest.fn().mockResolvedValue(true)
const mockOpen = jest.fn()
jest.mock('../src/utils/file-export', () => ({
  ...jest.requireActual('../src/utils/file-export'),
  saveBase64File: (...args: any[]) => mockSave(...args),
  openBase64File: (...args: any[]) => mockOpen(...args),
}))

const png = 'data:image/png;base64,aGVsbG8='
const tool: ClaudeToolCall = { id: 'image', sessionId: 's', toolName: 'image_view', input: { path: 'C:\\project\\pitcher-box.png' }, status: 'completed', timestamp: 1 }
let renderer: Renderer.ReactTestRenderer
beforeEach(() => {
  mockChannels = { fs: { readFile: jest.fn().mockResolvedValue({ content: 'hello' }), readImageAsDataUrl: jest.fn().mockResolvedValue(png) } }
  mockSave.mockClear()
  mockOpen.mockReset()
  mockProfileStatus = 'ready'
  mockUsesProfileContext = false
  mockRetryConnection.mockClear()
})
afterEach(() => { if (renderer) act(() => renderer.unmount()); jest.restoreAllMocks() })

async function render(element: React.ReactElement) {
  await act(async () => { renderer = Renderer.create(element) })
}
async function pressButton(label: string) {
  const button = renderer.root.findAllByType(TouchableOpacity).find(node => node.props.accessibilityLabel === label || node.findAllByType(Text).some(text => text.props.children === label))
  expect(button).toBeDefined()
  await act(async () => { button!.props.onPress() })
}
async function pressFirstLink() {
  await act(async () => { renderer.root.findAllByProps({ accessibilityRole: 'link' })[0].props.onPress() })
}

test('opens Word and PDF from a chat list on the selected host, reusing original bytes for download', async () => {
  const dismiss = jest.spyOn(Keyboard, 'dismiss').mockImplementation(() => {})
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {})
  const content = '更新後的申請單\n\n- [下載 Word 申請單](sandbox:/var/agents/easyflow/申請%20單.docx)\n- [下載 PDF 預覽](./預覽.PDF#page=2)'
  await render(<ChatFilePreviewProvider>
    <MessageBubble cwd="/var/agents/easyflow" message={{ id: 'm', sessionId: 's', role: 'assistant', content, timestamp: 1 }} />
  </ChatFilePreviewProvider>)
  const links = () => renderer.root.findAllByType(Text).filter(node => node.props.accessibilityRole === 'link')
  expect(links()).toHaveLength(2)
  expect(mockChannels.fs.readImageAsDataUrl).not.toHaveBeenCalled()
  await act(async () => { links()[0].props.onPress() })
  expect(dismiss).toHaveBeenCalled()
  expect(mockChannels.fs.readImageAsDataUrl).toHaveBeenCalledWith('/var/agents/easyflow/申請 單.docx')
  expect(renderer.root.findAllByType(Modal)).toHaveLength(1)
  for (let parent = links()[0].parent; parent; parent = parent.parent) expect(parent.type).not.toBe(Text)
  expect(renderer.root.findAllByType(Text).every(node => !node.findAllByType(Modal).length)).toBe(true)
  expect(mockOpen).not.toHaveBeenCalled()
  await pressButton('filePreview.openDocument')
  expect(mockOpen).toHaveBeenCalledWith('申請 單.docx', png)
  await pressButton('common.close')
  await act(async () => { links()[1].props.onPress() })
  expect(mockChannels.fs.readImageAsDataUrl).toHaveBeenLastCalledWith('/var/agents/easyflow/預覽.PDF')
  mockOpen.mockRejectedValueOnce(new Error('No reader'))
  await pressButton('filePreview.openDocument')
  expect(alert).toHaveBeenCalledWith('filePreview.documentUnavailable')
  await pressButton('workspaceDetail.button.download')
  expect(mockSave).toHaveBeenCalledWith('預覽.PDF', png)
  expect(mockChannels.fs.readImageAsDataUrl).toHaveBeenCalledTimes(2)
  expect(mockChannels.fs.readFile).not.toHaveBeenCalled()
})

test('streaming document preview survives row removal and waits for the remote profile', async () => {
  mockUsesProfileContext = true
  mockProfileStatus = 'loading'
  await render(<ChatFilePreviewProvider><StreamingText text="[Word](file:///var/report.doc)" /></ChatFilePreviewProvider>)
  await pressFirstLink()
  expect(mockChannels.fs.readImageAsDataUrl).not.toHaveBeenCalled()
  mockProfileStatus = 'ready'
  await act(async () => { renderer.update(<ChatFilePreviewProvider />) })
  expect(mockChannels.fs.readImageAsDataUrl).toHaveBeenCalledWith('/var/report.doc')
  await pressButton('filePreview.openDocument')
  expect(mockOpen).toHaveBeenCalledWith('report.doc', png)
})

test('inline links retain their text and allow a retry if the host cannot read the document', async () => {
  mockChannels.fs.readImageAsDataUrl.mockRejectedValueOnce(new Error('File unavailable'))
  await render(<ChatFilePreviewProvider><StreamingText text="請看 [報告](/var/report.pdf) 第 2 頁。" /></ChatFilePreviewProvider>)
  const link = renderer.root.findAllByType(Text).find(node => node.props.accessibilityRole === 'link')!
  expect(link.props.children).toEqual(['報告'])
  await pressFirstLink()
  expect(renderer.root.findAllByType(Text).some(node => node.props.children === 'Error: File unavailable')).toBe(true)
  expect(mockOpen).not.toHaveBeenCalled()
  await pressButton('connection.retry')
  await pressButton('filePreview.openDocument')
  expect(mockOpen).toHaveBeenCalledWith('report.pdf', png)
  expect(mockChannels.fs.readImageAsDataUrl).toHaveBeenCalledTimes(2)
})

test('unresolved host links show an error without invoking an external app', async () => {
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {})
  const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined).mockClear()
  await render(<StreamingText text="[PDF](report.pdf)" />)
  await pressFirstLink()
  expect(alert).toHaveBeenCalledWith('filePreview.unsupportedLink')
  expect(open).not.toHaveBeenCalled()
  expect(mockChannels.fs.readImageAsDataUrl).not.toHaveBeenCalled()
})

test('image_view reads the host image without expanding JSON, opens full preview and downloads it', async () => {
  await render(<ToolCallCard tool={tool} />)
  expect(mockChannels.fs.readImageAsDataUrl).toHaveBeenCalledWith('C:/project/pitcher-box.png')
  expect(renderer.root.findByType(Image).props.source.uri).toBe(png)
  await pressButton('filePreview.openImage')
  expect(renderer.root.findAllByType(Modal)).toHaveLength(1)
  await pressButton('workspaceDetail.button.download')
  expect(mockSave).toHaveBeenCalledWith('pitcher-box.png', png)
  expect(mockChannels.fs.readFile).not.toHaveBeenCalled()
})

test.each(['photo.jfif', 'image-without-extension'])('image_view opens %s using the loaded image instead of reading it as text', async filename => {
  await render(<ToolCallCard tool={{ ...tool, input: { path: `C:/project/${filename}` } }} />)
  await pressButton('filePreview.openImage')
  expect(renderer.root.findAllByType(Image)).toHaveLength(2)
  expect(renderer.root.findAllByType(Image).every(node => node.props.source.uri === png)).toBe(true)
  expect(mockChannels.fs.readImageAsDataUrl).toHaveBeenCalledTimes(1)
  expect(mockChannels.fs.readFile).not.toHaveBeenCalled()
})

test('a JFIF file opens directly as an image', async () => {
  await render(<FilePreviewModal filePath="C:/project/photo.JFIF" visible onClose={() => {}} />)
  expect(mockChannels.fs.readImageAsDataUrl).toHaveBeenCalledWith('C:/project/photo.JFIF')
  expect(renderer.root.findByType(Image).props.source.uri).toBe(png)
  expect(mockChannels.fs.readFile).not.toHaveBeenCalled()
})

test('does not fetch running tools and supports desktop inline results after completion', async () => {
  await render(<ToolCallCard tool={{ ...tool, status: 'running' }} />)
  expect(mockChannels.fs.readImageAsDataUrl).not.toHaveBeenCalled()
  await act(async () => { renderer.update(<ToolCallCard tool={{ ...tool, result: JSON.stringify({ type: 'image_generation', dataUrl: png }) }} />) })
  expect(renderer.root.findByType(Image).props.source.uri).toBe(png)
  expect(mockChannels.fs.readImageAsDataUrl).not.toHaveBeenCalled()
  await pressButton('filePreview.openImage')
  await pressButton('workspaceDetail.button.download')
  expect(mockSave).toHaveBeenCalledWith('image.png', png)
})

test('unavailable images show a retry and recover', async () => {
  mockChannels.fs.readImageAsDataUrl.mockRejectedValueOnce(new Error('File missing'))
  await render(<ToolCallCard tool={tool} />)
  expect(renderer.root.findAllByType(Image)).toHaveLength(0)
  expect(renderer.root.findAllByType(Text).some(text => String(text.props.children).includes('File missing'))).toBe(true)
  await pressButton('connection.retry')
  expect(renderer.root.findByType(Image).props.source.uri).toBe(png)
})

test('late responses from a previous path cannot overwrite the displayed image', async () => {
  let finish!: (data: string) => void
  mockChannels.fs.readImageAsDataUrl.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  await render(<RemoteImagePreview path="/old.png" />)
  await act(async () => { renderer.update(<RemoteImagePreview path="/new.png" />) })
  await act(async () => { finish('data:image/png;base64,b2xk') })
  expect(renderer.root.findByType(Image).props.source.uri).toBe(png)
})

test('Markdown links traverse multiple host previews and back within one native modal', async () => {
  const close = jest.fn()
  mockChannels.fs.readFile.mockImplementation(async (path: string) => ({ content: path.endsWith('root.md') ? '[next](next/second.md)' : '[image](../pitcher.png)' }))
  await render(<FilePreviewModal filePath="C:\\project\\docs\\root.md" visible onClose={close} />)
  await pressFirstLink()
  expect(mockChannels.fs.readFile).toHaveBeenLastCalledWith('C:/project/docs/next/second.md')
  expect(renderer.root.findAllByType(Modal)).toHaveLength(1)
  await pressFirstLink()
  expect(mockChannels.fs.readImageAsDataUrl).toHaveBeenLastCalledWith('C:/project/docs/pitcher.png')
  expect(renderer.root.findByType(Image).props.source.uri).toBe(png)
  await act(async () => { renderer.root.findByType(Modal).props.onRequestClose() })
  expect(mockChannels.fs.readFile).toHaveBeenLastCalledWith('C:/project/docs/next/second.md')
  await pressButton('filePreview.back')
  expect(mockChannels.fs.readFile).toHaveBeenLastCalledWith('C:/project/docs/root.md')
  expect(close).not.toHaveBeenCalled()
  await act(async () => { renderer.root.findByType(Modal).props.onRequestClose() })
  expect(close).toHaveBeenCalledTimes(1)
})

test('Markdown has source toggle and selectable copy, and inline local images open another page', async () => {
  const copy = jest.spyOn(Clipboard, 'setString').mockImplementation(() => {})
  const body = '# Read me\n\n![pitcher](../pitcher.png)'
  mockChannels.fs.readFile.mockResolvedValue({ content: body })
  await render(<FilePreviewModal filePath="/project/docs/root.md" visible onClose={jest.fn()} />)
  expect(mockChannels.fs.readImageAsDataUrl).toHaveBeenCalledWith('/project/pitcher.png')
  await pressButton('common.copy')
  expect(copy).toHaveBeenCalledWith(body)
  await pressButton('filePreview.source')
  expect(renderer.root.findAllByType(Text).some(text => text.props.children === body && text.props.selectable)).toBe(true)
  await pressButton('filePreview.rendered')
  await pressButton('filePreview.openImage')
  expect(renderer.root.findAllByType(Modal)).toHaveLength(1)
  expect(renderer.root.findAllByProps({ accessibilityLabel: 'filePreview.back' }).length).toBeGreaterThan(0)
})

test('chat Markdown uses session cwd and accepts file URLs, not the mobile filesystem', async () => {
  await render(<MessageBubble cwd="C:/project" message={{ id: 'm', sessionId: 's', role: 'assistant', content: '[file](docs/start.md)', timestamp: 1 }} />)
  await pressFirstLink()
  expect(mockChannels.fs.readFile).toHaveBeenCalledWith('C:/project/docs/start.md')
})

test('external Markdown links open externally without reading a host file', async () => {
  const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined)
  mockChannels.fs.readFile.mockResolvedValue({ content: '[web](https://example.com/docs)' })
  await render(<FilePreviewModal filePath="/project/root.md" visible onClose={jest.fn()} />)
  await pressFirstLink()
  expect(open).toHaveBeenCalledWith('https://example.com/docs')
  expect(mockChannels.fs.readFile).toHaveBeenCalledTimes(1)
})

test.each([
  'https://castleridge-ai1.tail0f9e5.ts.net:8452/l5-index.html',
  'http://127.0.0.1:8452/page.html?q=one&view=two#section',
  'https://example.com/home/user/report.md',
])('bare URL opens its complete address, not a file preview: %s', async url => {
  const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined).mockClear()
  await render(<MessageBubble message={{ id: 'm', sessionId: 's', role: 'assistant', content: `**${url}**`, timestamp: 1 }} />)
  expect(renderer.root.findAllByType(Text).filter(node => node.props.accessibilityRole === 'link')).toHaveLength(1)
  await pressFirstLink()
  expect(open).toHaveBeenCalledTimes(1)
  expect(open).toHaveBeenCalledWith(url)
  expect(mockChannels.fs.readFile).not.toHaveBeenCalled()
  expect(renderer.root.findAllByType(Modal)).toHaveLength(0)
})

test('streamed responses and Markdown file previews also link complete bare URLs', async () => {
  const url = 'https://example.com:8452/view.html?q=1#part'
  const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined).mockClear()
  await render(<StreamingText text={url} />)
  await pressFirstLink()
  expect(open).toHaveBeenLastCalledWith(url)
  act(() => renderer.unmount())
  mockChannels.fs.readFile.mockResolvedValue({ content: url })
  await render(<FilePreviewModal filePath="/project/root.md" visible onClose={jest.fn()} />)
  await pressFirstLink()
  expect(open).toHaveBeenCalledTimes(2)
  expect(open).toHaveBeenLastCalledWith(url)
  expect(mockChannels.fs.readFile).toHaveBeenCalledTimes(1)
})

test('bare filenames and code literals are not guessed to be web links', async () => {
  await render(<MessageBubble message={{ id: 'm', sessionId: 's', role: 'assistant', content: 'README.md\n\n`https://example.com:8452/a`', timestamp: 1 }} />)
  expect(renderer.root.findAllByProps({ accessibilityRole: 'link' })).toHaveLength(0)
})

test('downloads original bytes even when the text preview fails', async () => {
  mockChannels.fs.readFile.mockResolvedValue({ error: 'File too large' })
  await render(<FilePreviewModal filePath="/project/big.txt" visible onClose={jest.fn()} />)
  await pressButton('workspaceDetail.button.download')
  expect(mockSave).toHaveBeenCalledWith('big.txt', png)
})

test('a profile change discards its old in-flight file response', async () => {
  let finish!: (data: { content: string }) => void
  mockChannels.fs.readFile.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  await render(<FilePreviewModal filePath="/project/file.txt" visible onClose={jest.fn()} />)
  mockChannels = { fs: { readFile: jest.fn().mockResolvedValue({ content: 'new profile' }) } }
  await act(async () => { renderer.update(<FilePreviewModal filePath="/project/file.txt" visible onClose={jest.fn()} />) })
  await act(async () => { finish({ content: 'old profile' }) })
  expect(renderer.root.findAllByType(Text).some(text => text.props.children === 'new profile')).toBe(true)
  expect(renderer.root.findAllByType(Text).some(text => text.props.children === 'old profile')).toBe(false)
})

test('preview waits for the selected remote profile before issuing a file request', async () => {
  mockUsesProfileContext = true
  mockProfileStatus = 'loading'
  await render(<FilePreviewModal filePath="/remote/readme.md" visible onClose={jest.fn()} />)
  expect(mockChannels.fs.readFile).not.toHaveBeenCalled()
  expect(mockChannels.fs.readImageAsDataUrl).not.toHaveBeenCalled()
  mockProfileStatus = 'ready'
  await act(async () => { renderer.update(<FilePreviewModal filePath="/remote/readme.md" visible onClose={jest.fn()} />) })
  expect(mockChannels.fs.readFile).toHaveBeenCalledWith('/remote/readme.md')
})

test('an unavailable remote profile retries its connection, not the stale file channel', async () => {
  mockUsesProfileContext = true
  mockProfileStatus = 'unavailable'
  await render(<FilePreviewModal filePath="/remote/image.png" visible onClose={jest.fn()} />)
  expect(renderer.root.findAllByType(Text).some(node => node.props.children === 'filePreview.profileUnavailable')).toBe(true)
  await pressButton('connection.retry')
  expect(mockRetryConnection).toHaveBeenCalledTimes(1)
  expect(mockChannels.fs.readImageAsDataUrl).not.toHaveBeenCalled()
  mockProfileStatus = 'ready'
  await act(async () => { renderer.update(<FilePreviewModal filePath="/remote/image.png" visible onClose={jest.fn()} />) })
  expect(mockChannels.fs.readImageAsDataUrl).toHaveBeenCalledWith('/remote/image.png')
})
