import React from 'react'
import Renderer, { act } from 'react-test-renderer'
import { Text, TextInput, TouchableOpacity } from 'react-native'
import { CreateWorkspaceModal } from '../src/components/workspace/CreateWorkspaceModal'
import { useWorkspaceStore } from '../src/stores/workspace-store'
import { useConnectionStore } from '../src/stores/connection-store'

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
let renderer: Renderer.ReactTestRenderer
let create: jest.SpyInstance
let listDirs: jest.Mock
const onCreated = jest.fn()
beforeEach(() => {
  onCreated.mockClear()
  listDirs = jest.fn().mockResolvedValue({ current: '/home/projects', parent: '/home', entries: [{ name: 'app', path: '/home/projects/app' }] })
  useConnectionStore.setState({ channels: { fs: { listDirs } } as any })
  useWorkspaceStore.setState({ activeLocalProfileId: 'bat', profiles: [{ id: 'bat', name: 'BAT' }] as any })
  create = jest.spyOn(useWorkspaceStore.getState(), 'requestAddWorkspace').mockResolvedValue({ id: 'new' } as any)
  act(() => { renderer = Renderer.create(<CreateWorkspaceModal onClose={() => {}} onCreated={onCreated} />) })
})
afterEach(() => { act(() => renderer.unmount()); create.mockRestore() })
const input = (label: string) => renderer.root.findAllByType(TextInput).find(node => node.props.accessibilityLabel === `workspaceCreate.${label}`)!
const button = (key: string) => renderer.root.findAllByType(TouchableOpacity).find(node =>
  node.findAllByType(Text).some(text => text.props.children === `workspaceCreate.${key}`))!

test('browses host folders, defaults the name, and opens the confirmed workspace', async () => {
  await act(async () => { await button('browse').props.onPress() })
  expect(listDirs).toHaveBeenCalledWith('~')
  expect(input('folder').props.value).toBe('/home/projects')
  expect(input('name').props.placeholder).toBe('projects')
  await act(async () => { await button('create').props.onPress() })
  expect(create).toHaveBeenCalledWith('projects', '/home/projects', 'bat')
  expect(onCreated).toHaveBeenCalledWith('new', 'bat')
})

test('keeps entered values and displays errors when creation fails', async () => {
  act(() => { input('folder').props.onChangeText('/project'); input('name').props.onChangeText('Custom') })
  create.mockRejectedValue(new Error('Host rejected workspace save'))
  await act(async () => { await button('create').props.onPress() })
  expect(onCreated).not.toHaveBeenCalled()
  expect(input('name').props.value).toBe('Custom')
  expect(renderer.root.findAllByType(Text).some(node => node.props.children === 'Host rejected workspace save')).toBe(true)
})

test('ignores repeated submission and does not navigate after a connection change', async () => {
  act(() => input('folder').props.onChangeText('/project'))
  let resolve!: (value: any) => void
  create.mockReturnValue(new Promise(done => { resolve = done }))
  let pending!: Promise<void>
  act(() => { pending = button('create').props.onPress(); button('create').props.onPress() })
  expect(create).toHaveBeenCalledTimes(1)
  useConnectionStore.setState({ channels: null })
  await act(async () => { resolve({ id: 'new' }); await pending })
  expect(onCreated).not.toHaveBeenCalled()
})


test('preselects the filtered profile, and switching targets clears paths from the previous host', async () => {
  useWorkspaceStore.setState({ profiles: [{ id: 'bat', name: 'BAT' }, { id: 'remote', name: 'Remote' }] as any })
  act(() => {
    renderer.unmount()
    renderer = Renderer.create(<CreateWorkspaceModal initialProfileId="remote" onClose={() => {}} onCreated={onCreated} />)
  })
  const profileButton = (id: string) => renderer.root.findAllByType(TouchableOpacity).find(node => node.props.testID === `workspace-create-profile-${id}`)!
  expect(profileButton('remote').props.accessibilityState.selected).toBe(true)
  act(() => { input('folder').props.onChangeText('/remote/path'); input('name').props.onChangeText('Remote project') })
  await act(async () => { await button('create').props.onPress() })
  expect(create).toHaveBeenCalledWith('Remote project', '/remote/path', 'remote')
  expect(onCreated).toHaveBeenCalledWith('new', 'remote')
  act(() => profileButton('bat').props.onPress())
  expect(input('folder').props.value).toBe('')
  expect(input('name').props.value).toBe('')
  expect(useWorkspaceStore.getState().activeLocalProfileId).toBe('bat')
})
