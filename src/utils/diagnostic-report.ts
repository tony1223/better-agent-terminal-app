import { Platform } from 'react-native'
import { fromByteArray } from 'base64-js'
import { createFsChannel } from '@/api/channels/fs'
import { useConnectionStore } from '@/stores/connection-store'
import { appVersionLabel } from '@/native/app-info'
import { getDebugLogText } from './debug-log'
import { getRecoveryDiagnostics } from './recovery-diagnostics'
import { flushPerformanceDiagnostics } from './performance-diagnostics'
import { getIncidentDiagnostics } from './incident-diagnostics'
import { captureRuntimeDiagnostics } from '@/native/runtime-diagnostics'
import { encodeUploadChunks, yieldUploadWork } from './utf8-upload'
import { recoverySpan } from './recovery-diagnostics'

export interface DiagnosticUploadProgress { phase: 'preparing' | 'uploading'; sentBytes: number; totalBytes: number }

export function redactDiagnosticText(text: string): string {
  return text
    .replace(/("(?:token|password|secret|api[_-]?key)"\s*:\s*)"(?:\\.|[^"\\])*"/gi, '$1"[redacted]"')
    .replace(/(\b(?:token|password|secret|api[_-]?key)\s*[=:]\s*)[^\s,;)]+/gi, '$1[redacted]')
    .replace(/(\bBearer\s+)[A-Za-z0-9._~+/-]+=*/gi, '$1[redacted]')
    .replace(/(\b(?:wss?|https?):\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[redacted]@')
}

export function getDiagnosticLogText(): string {
  flushPerformanceDiagnostics('export')
  return `Performance incidents\n${getIncidentDiagnostics()}\nRecovery timings\n${getRecoveryDiagnostics()}\nDebug logs\n${redactDiagnosticText(getDebugLogText())}`
}

/** Use the entry host, even when a remote profile is selected or unavailable. */
export async function uploadDiagnosticReport(onProgress?: (progress: DiagnosticUploadProgress) => void): Promise<string> {
  const state = useConnectionStore.getState()
  const client = state.client
  if (!client || state.status !== 'connected') throw new Error('Not connected to host')
  const check = () => {
    const latest = useConnectionStore.getState()
    if (latest.client !== client) throw new Error('Connection changed during upload')
    if (latest.status !== 'connected') throw new Error('Not connected to host')
  }
  onProgress?.({ phase: 'preparing', sentBytes: 0, totalBytes: 0 })
  await yieldUploadWork()
  check()
  const createdAt = new Date().toISOString()
  flushPerformanceDiagnostics('export')
  const runtimeDiagnostics = await captureRuntimeDiagnostics('export', true)
  if (useConnectionStore.getState().client !== client) throw new Error('Connection changed during upload')
  const report = JSON.stringify({
    schemaVersion: 1,
    createdAt,
    appVersion: appVersionLabel,
    platform: Platform.OS,
    platformVersion: Platform.Version,
    hostVersion: client.serverVersion,
    runtimeDiagnostics,
    performanceIncidents: getIncidentDiagnostics(),
    connection: { status: state.status, tls: state.tls, profileStatus: state.profileStatus,
      selectedProfileId: state.selectedProfileId, supportsMobileSync: client.supportsMobileSync },
    recoveryEvents: getRecoveryDiagnostics(),
    debugLog: redactDiagnosticText(getDebugLogText()),
  }, null, 2)
  const chunks = await encodeUploadChunks(report, check)
  const totalBytes = chunks.reduce((total, chunk) => total + chunk.length, 0)
  const fs = createFsChannel(client)
  const finish = recoverySpan('diagnostic.upload', { totalBytes, chunks: chunks.length })
  let uploadId: string | undefined
  let sentBytes = 0
  let phase = 'begin'
  try {
    check()
    onProgress?.({ phase: 'uploading', sentBytes, totalBytes })
    const begin = await fs.uploadTmpBegin(`bat-mobile-diagnostics-${createdAt.replace(/[:.]/g, '-')}.json`, totalBytes)
    uploadId = begin?.uploadId
    if (!uploadId) throw new Error('Host did not return uploadId')
    for (const chunk of chunks) {
      await yieldUploadWork()
      check()
      phase = 'chunk'
      await fs.uploadTmpChunk(uploadId, fromByteArray(chunk))
      sentBytes += chunk.length
      onProgress?.({ phase: 'uploading', sentBytes, totalBytes })
    }
    check()
    phase = 'finish'
    const end = await fs.uploadTmpEnd(uploadId)
    check()
    if (!end?.path) throw new Error('Host did not return final path')
    finish('ok', { sentBytes })
    return end.path
  } catch (error) {
    finish('error', { phase, sentBytes })
    if (uploadId) {
      // Cleanup is best effort; a stalled transport must not keep the UI busy
      // for another RPC timeout after we already know the upload failed.
      fs.uploadTmpAbort(uploadId).catch(() => {})
    }
    throw error
  }
}
