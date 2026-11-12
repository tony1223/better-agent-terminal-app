// A workspace save must target the profile the device is VIEWING.
//
// Regression test for a data-loss bug. The host lists one active profile per
// desktop window, in window order, so activeProfileIds[0] is unrelated to what
// this device is looking at. The save paths used to re-resolve their target
// from that list instead of the device's pinned profile, so adding a session
// while viewing "bat" sent bat's whole workspace list under profileId "game" —
// and the host, which trusts the client's profileId, overwrote game's list with
// it. Nothing detects this afterwards: the ids are opaque to the host, and on
// the next restart the desktop's duplicate-identity repair renumbered the
// adopted copies, cementing the loss.
//
// The invariant: the profileId sent with a save is the same one the data was
// loaded from, never a fresh resolve.

import { useConnectionStore } from '../src/stores/connection-store'
import { useWorkspaceStore } from '../src/stores/workspace-store'

// "game" is first in the host's active set — the trap the old code fell into.
const profileSummary = {
  profiles: [
    { id: 'game', name: 'Game', type: 'local' },
    { id: 'bat', name: 'Bat', type: 'local' },
  ],
  activeProfileIds: ['game', 'bat'],
}

const batWorkspace = {
  id: 'bat-ws',
  name: 'better-terminal',
  folderPath: 'C:\\workspaces\\tools\\better-terminal',
  createdAt: 1,
}

const batTerminal = {
  id: 'bat-term',
  workspaceId: 'bat-ws',
  type: 'terminal',
  title: 'Terminal',
  cwd: 'C:\\workspaces\\tools\\better-terminal',
  scrollbackBuffer: [],
}

beforeEach(() => {
  useWorkspaceStore.setState({
    workspaces: [batWorkspace],
    terminals: [batTerminal as any],
    activeWorkspaceId: 'bat-ws',
    activeTerminalId: 'bat-term',
    // The device is pinned to "bat" while the host's list starts with "game".
    activeLocalProfileId: 'bat',
    profiles: profileSummary.profiles as any,
    activeProfileIds: profileSummary.activeProfileIds,
    loadStatus: 'ok',
    loadError: null,
  })
  useConnectionStore.setState({ status: 'connected', channels: null })
})

afterEach(() => {
  useConnectionStore.setState({ status: 'disconnected', channels: null })
})

function connect(overrides: Record<string, unknown> = {}) {
  const save = jest.fn().mockResolvedValue(true)
  const channels = {
    workspace: {
      save,
      load: jest.fn().mockResolvedValue(JSON.stringify({
        workspaces: [batWorkspace],
        terminals: [batTerminal],
        activeWorkspaceId: 'bat-ws',
        activeTerminalId: 'bat-term',
      })),
    },
    profile: {
      list: jest.fn().mockResolvedValue(profileSummary),
      loadSnapshot: jest.fn(),
    },
    ...overrides,
  }
  useConnectionStore.setState({ channels: channels as any })
  return { channels, save }
}

test('adding a session saves to the viewed profile, not the host active list head', async () => {
  const { save } = connect()

  await useWorkspaceStore.getState().requestAddSession('bat-ws', 'claude-code')

  expect(save).toHaveBeenCalledTimes(1)
  const [data, profileId] = save.mock.calls[0]
  expect(profileId).toBe('bat')

  // And the payload really is bat's list — proving the pair is consistent, not
  // just that the id happens to read "bat".
  expect(JSON.parse(data).workspaces).toEqual([batWorkspace])
})

test('closing a session saves to the viewed profile', async () => {
  const { save } = connect({ pty: { kill: jest.fn().mockResolvedValue(true) } })

  await useWorkspaceStore.getState().requestCloseSession('bat-term')

  expect(save).toHaveBeenCalledTimes(1)
  expect(save.mock.calls[0][1]).toBe('bat')
})

test('with no pin the save falls back to the host active set', async () => {
  useWorkspaceStore.setState({ activeLocalProfileId: null })
  const { save } = connect()

  await useWorkspaceStore.getState().requestAddSession('bat-ws', 'claude-code')

  expect(save.mock.calls[0][1]).toBe('game')
})

test('rename saves desktop-compatible alias to the viewed profile and preserves fresh host data', async () => {
  const { channels, save } = connect()
  const snapshot = {
    workspaces: [batWorkspace], terminals: [batTerminal, { ...batTerminal, id: 'new-on-desktop' }],
    activeTerminalId: 'new-on-desktop', unknownHostField: { keep: true },
  }
  channels.workspace.load.mockResolvedValue(JSON.stringify(snapshot))
  await useWorkspaceStore.getState().renameSession('bat-term', '  Release job  ')
  expect(channels.workspace.load).toHaveBeenCalledWith('bat')
  expect(save.mock.calls[0][1]).toBe('bat')
  expect(JSON.parse(save.mock.calls[0][0])).toEqual({ ...snapshot,
    terminals: [{ ...batTerminal, alias: 'Release job' }, snapshot.terminals[1]] })
  expect(useWorkspaceStore.getState().terminals[0].alias).toBe('Release job')
  expect(useWorkspaceStore.getState().terminals[0].title).toBe('Terminal')
})

test('a rejected rename leaves the original name intact', async () => {
  const { save } = connect()
  save.mockResolvedValue(false)
  await expect(useWorkspaceStore.getState().renameSession('bat-term', 'New')).rejects.toThrow('rejected')
  expect(useWorkspaceStore.getState().terminals[0].alias).toBeUndefined()
})

test('rename aborts before save when the viewed profile changes during load', async () => {
  const { channels, save } = connect()
  let finish!: (raw: string) => void
  channels.workspace.load.mockReturnValue(new Promise(resolve => { finish = resolve }))
  const operation = useWorkspaceStore.getState().renameSession('bat-term', 'New')
  useWorkspaceStore.setState({ activeLocalProfileId: 'game' })
  finish(JSON.stringify({ terminals: [batTerminal] }))
  await expect(operation).rejects.toThrow('Profile changed')
  expect(save).not.toHaveBeenCalled()
})

test('rename refuses blank names and sessions deleted on the host', async () => {
  const { channels, save } = connect()
  await expect(useWorkspaceStore.getState().renameSession('bat-term', '   ')).rejects.toThrow('empty')
  channels.workspace.load.mockResolvedValue(JSON.stringify({ terminals: [] }))
  await expect(useWorkspaceStore.getState().renameSession('bat-term', 'New')).rejects.toThrow('no longer exists')
  expect(save).not.toHaveBeenCalled()
})

test('rename finishing in an old profile does not change the new profile UI', async () => {
  const { save } = connect()
  let finish!: (saved: boolean) => void
  save.mockReturnValue(new Promise(resolve => { finish = resolve }))
  const operation = useWorkspaceStore.getState().renameSession('bat-term', 'Old profile name')
  await Promise.resolve()
  useWorkspaceStore.setState({ activeLocalProfileId: 'game', terminals: [{ ...batTerminal, alias: 'Game name' } as any] })
  finish(true)
  await operation
  expect(useWorkspaceStore.getState().terminals[0].alias).toBe('Game name')
})

function connectCreation() {
  const { channels, save } = connect({ fs: { listDirs: jest.fn().mockResolvedValue({ current: 'C:/projects/new', entries: [] }) } })
  const original = { workspaces: [batWorkspace], terminals: [batTerminal, { ...batTerminal, id: 'fresh-host-session' }],
    activeWorkspaceId: 'bat-ws', activeTerminalId: 'fresh-host-session', extraSettings: { keep: true } }
  channels.workspace.load.mockResolvedValue(JSON.stringify(original))
  save.mockImplementation(async (data: string) => { channels.workspace.load.mockResolvedValue(data); return true })
  return { channels, save, original }
}

test('creation preserves fresh host sessions, settings and focus, and targets the viewed profile', async () => {
  const { save, original } = connectCreation()
  const workspace = await useWorkspaceStore.getState().requestAddWorkspace(' New ', 'C:/projects/new')
  expect(save.mock.calls[0][1]).toBe('bat')
  expect(JSON.parse(save.mock.calls[0][0])).toEqual({ ...original, workspaces: [...original.workspaces, workspace] })
  expect(workspace.name).toBe('New')
  expect(useWorkspaceStore.getState().workspaces).toContainEqual(workspace)
})

test('creation validates the host folder and never saves invalid paths', async () => {
  const { save } = connectCreation()
  const channels = useConnectionStore.getState().channels!
  ;(channels.fs.listDirs as jest.Mock).mockResolvedValue({ error: 'Not a directory' })
  await expect(useWorkspaceStore.getState().requestAddWorkspace('New', '/missing')).rejects.toThrow('Not a directory')
  expect(save).not.toHaveBeenCalled()
})

test('creation opens an existing Windows folder despite case and separator differences', async () => {
  const { channels, save } = connectCreation()
  const existing = { ...batWorkspace, folderPath: 'c:/PROJECTS/new/' }
  channels.workspace.load.mockResolvedValue(JSON.stringify({ workspaces: [existing], terminals: [] }))
  await expect(useWorkspaceStore.getState().requestAddWorkspace('New', 'C:/projects/new')).resolves.toEqual(existing)
  expect(save).not.toHaveBeenCalled()
})

test('rejected creation does not appear locally', async () => {
  const { save } = connectCreation()
  save.mockResolvedValue(false)
  await expect(useWorkspaceStore.getState().requestAddWorkspace('New', '/new')).rejects.toThrow('rejected')
  expect(useWorkspaceStore.getState().workspaces).toEqual([batWorkspace])
})

test('creation stops before saving if the profile changes during the host read', async () => {
  const { channels, save, original } = connectCreation()
  channels.workspace.load.mockImplementation(async () => {
    useWorkspaceStore.setState({ activeLocalProfileId: 'game' })
    return JSON.stringify(original)
  })
  await expect(useWorkspaceStore.getState().requestAddWorkspace('New', '/new')).rejects.toThrow('Profile changed')
  expect(save).not.toHaveBeenCalled()
})

test('creation supports a confirmed empty profile without a persisted snapshot', async () => {
  const { channels, save } = connectCreation()
  useWorkspaceStore.setState({ workspaces: [], terminals: [] })
  useConnectionStore.setState({ profileStatus: 'ready', profileContext: { profileId: 'bat' } as any })
  channels.workspace.load.mockResolvedValue(null)
  const workspace = await useWorkspaceStore.getState().requestAddWorkspace('New', '/new')
  expect(JSON.parse(save.mock.calls[0][0]).workspaces).toEqual([workspace])
})

test('missing snapshots cannot overwrite a nonempty profile', async () => {
  const { channels, save } = connectCreation()
  channels.workspace.load.mockResolvedValue(null)
  await expect(useWorkspaceStore.getState().requestAddWorkspace('New', '/new')).rejects.toThrow('unavailable')
  expect(save).not.toHaveBeenCalled()
})
