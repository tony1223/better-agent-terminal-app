import { useConnectionStore } from '../src/stores/connection-store'
import { useWorkspaceStore } from '../src/stores/workspace-store'
import { useWorkspaceBrowserStore } from '../src/stores/workspace-browser-store'
import { withWorkspaceProfile } from '../src/stores/workspace-profile-access'
import { useWorkspaceNavigationStore } from '../src/stores/workspace-navigation-store'

function setup() {
  let snapshot = JSON.stringify({ workspaces: [], terminals: [{ id: 'remote-session' }], settings: { keep: true } })
  const invoke = jest.fn().mockResolvedValue({ current: '/remote/project', entries: [] })
  const invokeParams = jest.fn(async (channel: string, params: any) => {
    if (channel === 'workspace:load') return snapshot
    if (channel === 'workspace:save') { snapshot = params.data; return true }
    throw new Error(channel)
  })
  const rootInvoke = jest.fn().mockImplementation(async (channel: string) => channel === 'profile:open'
    ? { profileId: 'remote', contextId: 'temporary', status: 'ready' } : true)
  const client = { supportsProfileContext: true, invokeParams: rootInvoke, scoped: jest.fn(() => ({ invoke, invokeParams, on: jest.fn() })) }
  const channels = { fs: { listDirs: jest.fn() }, workspace: { save: jest.fn() } }
  useConnectionStore.setState({ channels: channels as any, client: client as any, host: 'host', port: 1 })
  useWorkspaceStore.setState({ activeLocalProfileId: 'bat', workspaces: [{ id: 'local' }] as any,
    terminals: [{ id: 'local-session' }] as any, profiles: [{ id: 'bat', name: 'Bat' }, { id: 'remote', name: 'Remote', type: 'remote' }] as any })
  useWorkspaceBrowserStore.setState({ servers: {} })
  useWorkspaceBrowserStore.getState().configure('host:1', { query: 'original search', profileId: 'remote', mode: 'pinned' })
  const preferences = useWorkspaceBrowserStore.getState().servers['host:1']
  return { client, channels, invoke, invokeParams, rootInvoke, preferences }
}

test('creates through the target context, preserves viewed state and browser preferences, and closes the context', async () => {
  const { client, channels, rootInvoke, invokeParams, preferences } = setup()
  const workspace = await useWorkspaceStore.getState().requestAddWorkspace('Project', '/project', 'remote')
  expect(rootInvoke).toHaveBeenCalledWith('profile:open', { profileId: 'remote' })
  expect(client.scoped).toHaveBeenCalledWith('temporary')
  const save = invokeParams.mock.calls.find(call => call[0] === 'workspace:save')!
  expect(save[1].profileId).toBe('remote')
  expect(JSON.parse(save[1].data)).toMatchObject({ workspaces: [workspace], terminals: [{ id: 'remote-session' }], settings: { keep: true } })
  expect(channels.workspace.save).not.toHaveBeenCalled()
  expect(useWorkspaceStore.getState().activeLocalProfileId).toBe('bat')
  expect(useWorkspaceStore.getState().workspaces).toEqual([{ id: 'local' }])
  expect(useWorkspaceStore.getState().terminals).toEqual([{ id: 'local-session' }])
  const updated = useWorkspaceBrowserStore.getState().servers['host:1']
  expect(updated).toMatchObject({ query: preferences.query, mode: preferences.mode, profileId: preferences.profileId, pins: preferences.pins })
  expect(updated.catalog.remote[0].workspaceId).toBe(workspace.id)
  expect(rootInvoke).toHaveBeenLastCalledWith('profile:close', { contextId: 'temporary' })
  const load = jest.spyOn(useWorkspaceStore.getState(), 'loadProfileWorkspace').mockImplementation(async profileId => {
    useWorkspaceStore.setState({ activeLocalProfileId: profileId, workspaces: [workspace] })
  })
  try {
    useWorkspaceNavigationStore.setState({ pending: null })
    await useWorkspaceNavigationStore.getState().open({ profileId: 'remote', workspaceId: workspace.id })
    expect(load).toHaveBeenCalledWith('remote')
    expect(useWorkspaceNavigationStore.getState().pending).toMatchObject({ profileId: 'remote', workspaceId: workspace.id, ready: true })
    expect(useWorkspaceBrowserStore.getState().servers['host:1']).toEqual(updated)
  } finally {
    load.mockRestore()
    useWorkspaceNavigationStore.setState({ pending: null })
  }
})

test('directory browsing uses the remote profile without changing the current profile', async () => {
  const { channels, invoke, rootInvoke } = setup()
  await withWorkspaceProfile('remote', 'bat', access => access.channels.fs.listDirs('~'))
  expect(invoke).toHaveBeenCalledWith('fs:list-dirs', '~')
  expect(channels.fs.listDirs).not.toHaveBeenCalled()
  expect(rootInvoke).toHaveBeenLastCalledWith('profile:close', { contextId: 'temporary' })
})

test('failed creation closes its temporary context without falling back to the viewed profile', async () => {
  const { invoke, channels, rootInvoke } = setup()
  invoke.mockResolvedValue({ error: 'Remote folder unavailable' })
  await expect(useWorkspaceStore.getState().requestAddWorkspace('Project', '/project', 'remote')).rejects.toThrow('Remote folder unavailable')
  expect(channels.workspace.save).not.toHaveBeenCalled()
  expect(rootInvoke).toHaveBeenLastCalledWith('profile:close', { contextId: 'temporary' })
})

test('old hosts cannot silently create on the wrong profile', async () => {
  const { client, channels } = setup()
  client.supportsProfileContext = false
  await expect(useWorkspaceStore.getState().requestAddWorkspace('Project', '/project', 'remote')).rejects.toThrow('Update BAT')
  expect(channels.workspace.save).not.toHaveBeenCalled()
})

test('a connection change during context opening cancels creation and releases the context', async () => {
  const { rootInvoke, invokeParams } = setup()
  rootInvoke.mockImplementation(async () => {
    useConnectionStore.setState({ channels: null })
    return { profileId: 'remote', contextId: 'temporary', status: 'ready' }
  })
  await expect(useWorkspaceStore.getState().requestAddWorkspace('Project', '/project', 'remote')).rejects.toThrow('Connection changed')
  expect(invokeParams).not.toHaveBeenCalled()
  expect(rootInvoke).toHaveBeenLastCalledWith('profile:close', { contextId: 'temporary' })
})
