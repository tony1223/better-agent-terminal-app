import { AppState } from 'react-native'
import type {
  ClaudeChannel,
  RecordedAgentEvent,
  SessionSyncEvent,
  SyncCursor,
} from '@/api/channels/claude'
import { eventParamsToArgs } from '@/api/websocket-client'
import { useClaudeStore } from './claude-store'
import { useConnectionStore } from './connection-store'
import { dlog } from '@/utils/debug-log'
import { recoveryEvent, recoverySpan } from '@/utils/recovery-diagnostics'
import { isRemoteHistoryGap } from '@/utils/read-archive-page'

const refreshers = new Map<
  ClaudeChannel,
  (sessionId: string) => Promise<boolean>
>()
const legacyFallbacks = new Map<ClaudeChannel, Set<string>>()
const transcriptGaps = new Map<ClaudeChannel, Set<string>>()
// Large transcripts can arrive exclusively over the unsequenced history
// channel. Once accepted, later deltas must not trigger another full repair.
export function acknowledgeSessionHistory(channel: ClaudeChannel, id: string) {
  transcriptGaps.get(channel)?.delete(id)
}
export const sessionReplayHasTranscriptGap = (
  channel: ClaudeChannel,
  id: string,
) => transcriptGaps.get(channel)?.has(id) ?? false
export const usesLegacySessionEvents = (channel: ClaudeChannel, id: string) =>
  !legacyFallbacks.has(channel) || legacyFallbacks.get(channel)!.has(id)
export async function refreshSessionReplay(
  channel: ClaudeChannel,
  id: string,
): Promise<boolean> {
  return refreshers.get(channel)?.(id) ?? false
}

// Only adjacent, ordinary stream fragments can be joined. Preserve the exact
// ordering of messages, tools, subagents, and turn boundaries.
function streamFragment(event: RecordedAgentEvent) {
  if (event.channel !== 'claude:stream' && event.channel !== 'agent:stream') return
  const data = event.params.data as { text?: string; thinking?: string; parentToolUseId?: string } | undefined
  if (!data || data.parentToolUseId ||
    (data.text != null && typeof data.text !== 'string') ||
    (data.thinking != null && typeof data.thinking !== 'string') ||
    (!data.text && !data.thinking)) return
  return data
}

export function applyRecordedAgentEvent(event: RecordedAgentEvent) {
  const store = useClaudeStore.getState()
  const channel = event.channel.replace(/^agent:/, 'claude:')
  const handlers = {
    'claude:message': store.handleMessage,
    'claude:tool-use': store.handleToolUse,
    'claude:tool-result': store.handleToolResult,
    'claude:stream': store.handleStream,
    'claude:result': store.handleResult,
    'claude:turn-end': store.handleTurnEnd,
    'claude:error': store.handleError,
    'claude:status': store.handleStatus,
    'claude:permission-request': store.handlePermissionRequest,
    'claude:permission-resolved': store.handlePermissionResolved,
    'claude:ask-user': store.handleAskUser,
    'claude:ask-user-resolved': store.handleAskUserResolved,
    'claude:history': store.handleHistory,
    'claude:modeChange': store.handleModeChange,
    'claude:prompt-suggestion': store.handlePromptSuggestion,
    'claude:session-reset': store.handleSessionReset,
  }
  const handler = handlers[channel as keyof typeof handlers] as
    | ((...args: unknown[]) => void)
    | undefined
  const args = eventParamsToArgs(channel, event.params)
  const at =
    typeof event.at === 'number' && Number.isFinite(event.at) && event.at > 0
      ? event.at
      : undefined
  if (channel === 'claude:turn-end') args[1] = at
  else if (channel === 'claude:stream' || channel === 'claude:result')
    args[2] = at
  handler?.(...args)
  if (at && typeof event.params.sessionId === 'string') {
    const data = event.params.data as
      | { text?: string; thinking?: string }
      | undefined
    const message = event.params.message as { role?: string } | undefined
    const output =
      channel === 'claude:stream'
        ? !!(data?.text || data?.thinking)
        : channel === 'claude:message'
        ? message?.role === 'assistant'
        : [
            'claude:tool-use',
            'claude:tool-result',
            'claude:result',
            'claude:turn-end',
            'claude:error',
            'claude:permission-request',
            'claude:ask-user',
          ].includes(channel)
    if (output)
      useClaudeStore.getState().handleLastDataAt(event.params.sessionId, at)
  }
}

export function subscribeSessionReplay(channel: ClaudeChannel): () => void {
  const scope = useClaudeStore.getState().scopeKey
  const client = useConnectionStore.getState().client
  let disposed = false
  let foreground =
    AppState.currentState !== 'background' &&
    AppState.currentState !== 'inactive'
  const queues = new Map<string, { batches: SessionSyncEvent[]; bytes: number }>()
  const flights = new Map<string, Promise<boolean>>()
  const overflow = new Set<string>()
  const needsTranscript = new Set<string>()
  transcriptGaps.set(channel, needsTranscript)
  const fallbacks = new Set<string>()
  const retryAfter = new Map<string, number>()
  legacyFallbacks.set(channel, fallbacks)
  let generation = 0
  let queueBytes = 0
  const current = () =>
    !disposed &&
    foreground &&
    useConnectionStore.getState().status === 'connected' &&
    (!client?.supportsProfileContext || useConnectionStore.getState().profileStatus === 'ready') &&
    useClaudeStore.getState().scopeKey === scope &&
    useConnectionStore.getState().client === client &&
    useConnectionStore.getState().channels?.claude === channel
  const cursorFor = (id: string) =>
    useClaudeStore.getState().sessions[id]?.syncCursor
  const apply = (
    id: string,
    cursor: SyncCursor,
    events: RecordedAgentEvent[],
    expectedSequence?: number,
  ) => {
    let sequence = cursor.seq
    // Validate the whole batch before mutating streamed text.
    for (const event of events) {
      if (
        !Number.isSafeInteger(event.seq) ||
        event.seq < 0 ||
        event.params?.sessionId !== id ||
        typeof event.channel !== 'string'
      )
        throw new Error('Invalid replay event')
      if (event.seq <= sequence) continue
      if (event.seq !== sequence + 1) throw new Error('Replay sequence gap')
      sequence = event.seq
    }
    if (expectedSequence !== undefined && sequence !== expectedSequence)
      throw new Error('Incomplete replay checkpoint')
    sequence = cursor.seq
    for (let index = 0; index < events.length; index++) {
      const event = events[index]
      if (event.seq <= sequence) continue
      const fragment = index + 1 < events.length && streamFragment(event)
      if (fragment && streamFragment(events[index + 1])) {
        let text = fragment.text ?? ''
        let thinking = fragment.thinking ?? ''
        const firstAt = event.at && Number.isFinite(event.at) && event.at > 0 ? event.at : undefined
        let latest = firstAt ?? 0
        while (index + 1 < events.length) {
          const next = events[index + 1]
          const data = streamFragment(next)
          if (!data || next.seq !== events[index].seq + 1) break
          text += data.text ?? ''
          thinking += data.thinking ?? ''
          if (next.at && Number.isFinite(next.at)) latest = Math.max(latest, next.at)
          index++
        }
        useClaudeStore.getState().handleStream(id, { text, thinking }, firstAt)
        if (latest) useClaudeStore.getState().handleLastDataAt(id, latest)
      } else {
        applyRecordedAgentEvent(event)
      }
      const history = event.params.items ?? event.params.payload
      if (event.channel.endsWith(':session-reset') ||
        (event.channel.endsWith(':history') && Array.isArray(history) && history.length && !isRemoteHistoryGap(history)))
        needsTranscript.delete(id)
      sequence = events[index].seq
      useClaudeStore
        .getState()
        .setSyncCursor(
          id,
          { epoch: cursor.epoch, seq: sequence },
          event.channel.endsWith(':history') ||
            event.channel.endsWith(':history-checkpoint')
            ? undefined
            : true,
        )
    }
    return sequence
  }
  const clearQueue = (id: string) => {
    queueBytes -= queues.get(id)?.bytes ?? 0
    queues.delete(id)
  }
  function sync(id: string): Promise<boolean> {
    if (!current()) return Promise.resolve(false)
    if ((retryAfter.get(id) ?? 0) > Date.now()) return Promise.resolve(false)
    const previous = flights.get(id)
    if (previous) {
      recoveryEvent('session.sync.join', { sessionId: id })
      return previous
    }
    const started = generation
    const endSync = recoverySpan('session.sync', { sessionId: id, foreground })
    const task = (async () => {
      try {
        // Bounded pages and memory; when overwhelmed retain the view and use
        // snapshot recovery rather than keeping an unbounded event queue.
        for (let page = 0; page < 64; page++) {
          const previousCursor = fallbacks.has(id) ? undefined : cursorFor(id)
          const reply = await channel.syncSession(id, previousCursor)
          if (!current() || generation !== started) {
            endSync('superseded')
            return false
          }
          if (
            reply?.sessionId !== id ||
            typeof reply.cursor?.epoch !== 'string' ||
            !Number.isSafeInteger(reply.cursor?.seq) ||
            reply.cursor.seq < 0
          )
            throw new Error('Invalid sync checkpoint')
          if (reply.mode === 'snapshot') {
            if (reply.state) {
              const verdict = useClaudeStore
                .getState()
                .handleSessionState(id, reply.state)
              if (verdict === 'kept-local' || isRemoteHistoryGap(reply.state.messages)) needsTranscript.add(id)
              else needsTranscript.delete(id)
              if (reply.state.pendingPermission)
                useClaudeStore
                  .getState()
                  .handlePermissionRequest(id, reply.state.pendingPermission)
              else if (
                reply.state.pendingPermission === null &&
                useClaudeStore.getState().pendingPermission?.sessionId === id
              )
                useClaudeStore.getState().clearPermission()
              if (reply.state.pendingAskUser)
                useClaudeStore
                  .getState()
                  .handleAskUser(id, reply.state.pendingAskUser)
              else if (
                reply.state.pendingAskUser === null &&
                useClaudeStore.getState().pendingAskUser?.sessionId === id
              )
                useClaudeStore.getState().clearAskUser()
            } else useClaudeStore.getState().handleRuntimeMissing(id)
            useClaudeStore
              .getState()
              .setSyncCursor(id, reply.cursor, !!reply.state)
          } else if (
            reply.mode === 'delta' &&
            previousCursor &&
            reply.cursor.epoch === previousCursor.epoch &&
            Array.isArray(reply.events)
          ) {
            const sequence = apply(id, previousCursor, reply.events, reply.cursor.seq)
            if (reply.hasMore && sequence === previousCursor.seq)
              throw new Error('Replay did not advance')
          } else throw new Error('Invalid sync mode')
          recoveryEvent('session.sync.page-applied', { sessionId: id, page, mode: reply.mode,
            events: reply.events?.length ?? 0, hasMore: reply.hasMore })
          if (reply.hasMore) continue
          // Live frames received during the pull are replayed only after its
          // checkpoint, in sequence, so text deltas never appear twice.
          const queued = queues.get(id)?.batches ?? []
          clearQueue(id)
          let cursor = cursorFor(id)!
          let pullAgain = overflow.delete(id)
          for (const batch of queued) {
            if (batch.epoch !== cursor.epoch) {
              pullAgain = true
              continue
            }
            if (pullAgain) continue
            const sequence = apply(id, cursor, batch.events)
            cursor = { ...cursor, seq: sequence }
          }
          if (pullAgain) continue
          fallbacks.delete(id)
          retryAfter.delete(id)
          endSync(needsTranscript.has(id) ? 'needs-transcript' : 'applied', { pages: page + 1 })
          return !needsTranscript.has(id)
        }
        throw new Error('Replay exceeds recovery budget')
      } catch (error) {
        if (disposed || generation !== started) {
          endSync('superseded')
          return false
        }
        endSync('error')
        if (current()) {
          dlog(
            '!SESSION_SYNC',
            `sync ${id} failed; preserving view and snapshot fallback: ${String(
              error,
            )}`,
          )
          fallbacks.add(id)
          const oversized = (error as { code?: string })?.code === 'REMOTE_RESPONSE_TOO_LARGE'
            || /REMOTE_RESPONSE_TOO_LARGE|exceeds the serialized size budget/i.test(String(error))
          // Keep live legacy events. Repeating an oversized snapshot on every
          // stream delta cannot succeed. A fresh connection installs a new subscription.
          retryAfter.set(id, oversized ? Infinity : Date.now() + 1000)
        }
        clearQueue(id)
        return false
      }
    })()
    flights.set(id, task)
    void task.finally(() => {
      if (flights.get(id) === task) flights.delete(id)
    })
    return task
  }
  const unsubEvent = channel.onSyncEvent(batch => {
    if (
      !current() ||
      typeof batch?.sessionId !== 'string' ||
      typeof batch.epoch !== 'string' ||
      !Array.isArray(batch.events)
    )
      return
    const id = batch.sessionId
    if ((retryAfter.get(id) ?? 0) > Date.now()) return
    const cursor = cursorFor(id)
    if (
      !fallbacks.has(id) &&
      !flights.has(id) &&
      cursor?.epoch === batch.epoch
    ) {
      try {
        apply(id, cursor, batch.events)
        return
      } catch {
        /* Fill the gap before applying more live text. */
      }
    }
    const bytes = JSON.stringify(batch).length
    if (queueBytes + bytes < 1024 * 1024) {
      const queue = queues.get(id) ?? { batches: [], bytes: 0 }
      queue.batches.push(batch)
      queue.bytes += bytes
      queues.set(id, queue)
      queueBytes += bytes
    } else overflow.add(id)
    void sync(id)
  })
  const syncVisible = () => {
    const state = useClaudeStore.getState()
    if (state.activeSessionId) void sync(state.activeSessionId)
  }
  let active = useClaudeStore.getState().activeSessionId
  const unsubStore = useClaudeStore.subscribe(state => {
    if (state.activeSessionId !== active) {
      active = state.activeSessionId
      syncVisible()
    }
  })
  const appState = AppState.addEventListener('change', state => {
    const wasForeground = foreground
    foreground = state === 'active'
    if (foreground && !wasForeground) {
      syncVisible()
    } else if (!foreground && wasForeground) {
      generation++
      // A suspended RPC can take an entire socket timeout to settle. A new
      // foreground generation can pull immediately from the last valid cursor.
      flights.clear()
      queues.clear()
      overflow.clear()
      queueBytes = 0
    }
  })
  refreshers.set(channel, sync)
  syncVisible()
  return () => {
    disposed = true
    unsubEvent()
    unsubStore()
    appState.remove()
    queues.clear()
    if (refreshers.get(channel) === sync) refreshers.delete(channel)
    if (legacyFallbacks.get(channel) === fallbacks)
      legacyFallbacks.delete(channel)
    if (transcriptGaps.get(channel) === needsTranscript)
      transcriptGaps.delete(channel)
  }
}
