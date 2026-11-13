import React from 'react'
import Renderer, { act } from 'react-test-renderer'
import { Text, TouchableOpacity } from 'react-native'
import { SettingsScreen } from '../src/screens/SettingsScreen'
import { useConnectionStore } from '../src/stores/connection-store'
import { getDiagnosticLogText, uploadDiagnosticReport } from '../src/utils/diagnostic-report'

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }), initReactI18next: { type: '3rdParty', init: () => {} } }))
jest.mock('react-native-safe-area-context', () => ({ ...jest.requireActual('react-native-safe-area-context'), useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }))
jest.mock('../src/utils/diagnostic-report', () => ({ getDiagnosticLogText: jest.fn(() => 'snapshot'), uploadDiagnosticReport: jest.fn() }))
let renderer: Renderer.ReactTestRenderer
beforeEach(() => {
  jest.clearAllMocks()
  useConnectionStore.setState({ status: 'connected', channels: null, client: null })
  act(() => { renderer = Renderer.create(<SettingsScreen />) })
})
afterEach(() => act(() => renderer.unmount()))
const button = (label: string) => renderer.root.findAllByType(TouchableOpacity).find(node =>
  node.findAllByType(Text).some(text => text.props.children === label))!

test('hidden viewer does not collect logs during upload progress renders', async () => {
  expect(getDiagnosticLogText).not.toHaveBeenCalled()
  ;(uploadDiagnosticReport as jest.Mock).mockImplementation(async progress => {
    progress({ phase: 'preparing', sentBytes: 0, totalBytes: 0 })
    progress({ phase: 'uploading', sentBytes: 64, totalBytes: 128 })
    return '/tmp/log.json'
  })
  await act(async () => { await button('settings.uploadLogs').props.onPress() })
  expect(uploadDiagnosticReport).toHaveBeenCalledTimes(1)
  expect(getDiagnosticLogText).not.toHaveBeenCalled()
})

test('viewer collects one snapshot on demand, not on each settings render', () => {
  act(() => button('settings.viewLogs').props.onPress())
  expect(getDiagnosticLogText).toHaveBeenCalledTimes(1)
  act(() => useConnectionStore.setState({ status: 'reconnecting' }))
  expect(getDiagnosticLogText).toHaveBeenCalledTimes(1)
})
