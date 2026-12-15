/**
 * Claude Store - manages Claude agent sessions, messages, streaming, permission requests
 * Reference: BAT Desktop src/components/ClaudeAgentPanel.tsx event subscriptions
 */

import { create } from 'zustand'
import { shallow } from 'zustand/vanilla/shallow'
import type {
  ClaudeMessage,
  ClaudeToolCall,
  SessionMeta,
  SessionStateSnapshot,
  PermissionRequest,
  AskUserRequest,
  ClaudeStreamData,
  ClaudeResult,
} from '@/types'
import type { ClaudeChannel, SyncCursor } from '@/api/channels/claude'
import { acknowledgeSessionHistory, subscribeSessionReplay, usesLegacySessionEvents } from './session-replay-sync'
import { useConnectionStore } from '@/stores/connection-store'
import { useUsageStore } from '@/stores/usage-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
import { useSessionPreviewStore } from '@/stores/session-preview-store'
import { dlog } from '@/utils/debug-log'
import { recoveryEvent } from '@/utils/recovery-diagnostics'
import { performanceNow, recordPerformance } from '@/utils/performance-diagnostics'
import { isCompactSummaryMessage } from '@/utils/compact-summary'
import { isRemoteHistoryGap, remoteCursor } from '@/utils/read-archive-page'

interface SessionState {
  // The object also identifies the transcript while an archive read is pending.
  archive?: { before?: number; total?: number; key?: string }
  remoteHistoryUnavailable?: boolean
  syncCursor?: SyncCursor
  runtimeExists?: boolean
  messages: (ClaudeMessage | ClaudeToolCall)[]
  isStreaming: boolean
  streamingText: string
  streamingThinking: string
  meta: SessionMeta | null
  // Local-clock timestamp of the last meta.runtimeStatus change —
  // meta.runtimeStatusStartedAt is host time and may be skewed.
  runtimeStatusSince: number | null
  // Local-clock timestamp the current turn started working, spanning the whole
  // turn (waiting → thinking → responding → tools) until turn-end — drives the
  // persistent "Working… · Xs" bar, mirroring the host's turn status line.
  turnStartedAt: number | null
  /** Only observed successful turn endings; history loads do not set this. */
  lastCompletedAt?: number | null
  /** Server timestamp, never the time this phone fetched a snapshot. */
  lastDataAt?: number | null
}

export const EMPTY_SESSION: SessionState = {
  messages: [],
  isStreaming: false,
  streamingText: '',
  streamingThinking: '',
  meta: null,
  runtimeStatusSince: null,
  turnStartedAt: null,
}

// Zeroed usage counters, for building a meta out of a host snapshot that only
// carries model/permissionMode (no turn has been billed yet).
const EMPTY_META: SessionMeta = {
  totalCost: 0,
  inputTokens: 0,
  outputTokens: 0,
  durationMs: 0,
  numTurns: 0,
  contextWindow: 0,
}

function createEmptySession(): SessionState {
  return {
    archive: {},
    messages: [],
    isStreaming: false,
    streamingText: '',
    streamingThinking: '',
    meta: null,
    runtimeStatusSince: null,
    turnStartedAt: null,
  }
}

// The host broadcasts the cleared status itself, but also drop it locally on
// any frame that proves the model responded (stream/result/turn-end/error) so
// a missed event can't leave a stale "waiting" banner.
function clearedRuntimeMeta(meta: SessionMeta | null): SessionMeta | null {
  if (!meta?.runtimeStatus && !meta?.runtimeMessage && !meta?.runtimeStatusStartedAt) return meta
  return { ...meta, runtimeStatus: null, runtimeMessage: null, runtimeStatusStartedAt: null }
}

function stringifyForDisplay(value: unknown): string {
  if (typeof value === 'string') return value
  if (value == null) return ''
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value)
  }
  if (Array.isArray(value)) {
    return value
      .map(item => stringifyForDisplay(item))
      .filter(Boolean)
      .join('\n')
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>
    if (typeof obj.text === 'string') return obj.text
    if (typeof obj.content === 'string') return obj.content
    if (Array.isArray(obj.content)) return stringifyForDisplay(obj.content)
    if (typeof obj.result === 'string') return obj.result
    if (typeof obj.message === 'string') return obj.message
    try {
      return JSON.stringify(value, null, 2)
    } catch {
      return String(value)
    }
  }
  return String(value)
}

function normalizeRole(role: unknown): ClaudeMessage['role'] {
  return role === 'user' || role === 'assistant' || role === 'system'
    ? role
    : 'system'
}

function normalizeClaudeMessage(sessionId: string, msg: ClaudeMessage): ClaudeMessage {
  const raw = msg as unknown as Record<string, unknown>
  const content = stringifyForDisplay(raw.content)
  const thinking = stringifyForDisplay(raw.thinking)
  const role = normalizeRole(raw.role)
  return {
    ...msg,
    id: stringifyForDisplay(raw.id) || `msg-${Date.now()}`,
    sessionId: stringifyForDisplay(raw.sessionId) || sessionId,
    role,
    content,
    thinking: thinking || undefined,
    timestamp: typeof raw.timestamp === 'number' ? raw.timestamp : Date.now(),
    // Both the live stream and replayed history land here, so tagging it once
    // covers every way a compaction summary reaches the chat.
    isCompactSummary: isCompactSummaryMessage(role, content, raw.isCompactSummary) || undefined,
  }
}

function normalizeToolCall(sessionId: string, tool: ClaudeToolCall): ClaudeToolCall {
  const raw = tool as unknown as Record<string, unknown>
  const status = raw.status === 'running' || raw.status === 'completed' || raw.status === 'error'
    ? raw.status
    : 'running'
  return {
    ...tool,
    id: stringifyForDisplay(raw.id) || `tool-${Date.now()}`,
    sessionId: stringifyForDisplay(raw.sessionId) || sessionId,
    toolName: stringifyForDisplay(raw.toolName) || stringifyForDisplay(raw.name) || 'tool',
    input: raw.input && typeof raw.input === 'object' && !Array.isArray(raw.input)
      ? raw.input as Record<string, unknown>
      : {},
    status,
    result: raw.result == null ? undefined : stringifyForDisplay(raw.result),
    description: raw.description == null ? undefined : stringifyForDisplay(raw.description),
    denyReason: raw.denyReason == null ? undefined : stringifyForDisplay(raw.denyReason),
    timestamp: typeof raw.timestamp === 'number' ? raw.timestamp : Date.now(),
  }
}

function normalizeHistoryItem(sessionId: string, item: ClaudeMessage | ClaudeToolCall): ClaudeMessage | ClaudeToolCall {
  const normalized = 'toolName' in item
    ? normalizeToolCall(sessionId, item)
    : normalizeClaudeMessage(sessionId, item)
  // Missing historical time is unknown, not the time we reloaded the history.
  return { ...normalized, timestamp: typeof item.timestamp === 'number' ? item.timestamp : 0 }
}

function hasAssistantTextSinceLastUser(messages: (ClaudeMessage | ClaudeToolCall)[], text: string): boolean {
  let lastUserIndex = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    const item = messages[i]
    if (!('toolName' in item) && item.role === 'user') {
      lastUserIndex = i
      break
    }
  }
  const candidates = lastUserIndex >= 0 ? messages.slice(lastUserIndex + 1) : messages
  return candidates.some(m => {
    if ('toolName' in m || m.role !== 'assistant') return false
    return m.content === text || m.content.includes(text) || text.includes(m.content)
  })
}

/**
 * The host scrubs these out of an assistant message before echoing it
 * (node-sidecar claude-send.mjs) but streams the deltas raw, so the streamed
 * copy and the echoed message only line up once both went through the same
 * scrub. Without it a notification block sitting mid-reply makes each copy a
 * non-substring of the other, and the reply gets shown twice.
 */
function scrubHostNoise(text: string): string {
  return text
    .replace(/<task-notification>[\s\S]*?<\/task-notification>/g, '')
    .replace(/Full transcript available at:.*$/gm, '')
    .trim()
}

/** Recovery can return a completed assistant item in both history and the
 * host's stream buffer. Reconcile only the latest main-agent reply in this
 * turn; matching older turns, subagents or substrings can hide new output.
 * Text and thinking are independent: tools/new reasoning may follow a reply.
 */
function reconcileRecoveredStream(
  messages: (ClaudeMessage | ClaudeToolCall)[],
  streamingText: string,
  streamingThinking: string,
): Pick<SessionState, 'streamingText' | 'streamingThinking'> {
  let checkedText = !streamingText
  let checkedThinking = !streamingThinking
  for (let i = messages.length - 1; i >= 0 && (!checkedText || !checkedThinking); i--) {
    const message = messages[i]
    if ('toolName' in message || message.parentToolUseId) continue
    if (message.role === 'user') break
    if (message.role !== 'assistant') continue
    if (!checkedText && message.content.trim()) {
      checkedText = true
      if (scrubHostNoise(streamingText) === scrubHostNoise(message.content)) streamingText = ''
    }
    if (!checkedThinking && message.thinking?.trim()) {
      checkedThinking = true
      if (scrubHostNoise(streamingThinking) === scrubHostNoise(message.thinking)) streamingThinking = ''
    }
  }
  return { streamingText, streamingThinking }
}

/**
 * Fold the in-flight streamed reply into the message list.
 *
 * Streamed assistant text lives only in session.streamingText until something
 * commits it, and handleResult was the only path that did. Every other terminal
 * path just cleared it, so a turn that ended via turn-end/error — or whose
 * result frame never arrived, e.g. the host reporting "LiveQuery is closed" —
 * silently lost the entire reply while its tool calls survived.
 *
 * `echoedContent` is the message about to be appended by the caller: when the
 * host both streams the text and re-sends it as a message, committing would
 * show it twice.
 */
function commitStreamedText(
  sessionId: string,
  session: SessionState,
  echoedContent?: string,
  timestamp = Date.now(),
): (ClaudeMessage | ClaudeToolCall)[] {
  const text = session.streamingText
  if (!text.trim()) return session.messages
  const scrubbed = scrubHostNoise(text)
  if (echoedContent) {
    const echoed = scrubHostNoise(echoedContent)
    if (echoed.includes(scrubbed) || scrubbed.includes(echoed)) return session.messages
  }
  // Exact match only: a looser check would treat a long reply that happens to
  // quote an earlier short one as a duplicate and drop it — the very bug this
  // function exists to fix.
  const alreadyCommitted = session.messages.some(
    m => !('toolName' in m) && m.role === 'assistant' && scrubHostNoise(m.content) === scrubbed,
  )
  if (alreadyCommitted) return session.messages

  dlog('CLAUDE_STORE', `commitStreamedText sid=${sessionId} chars=${text.length}`)
  return [...session.messages, {
    id: `stream-${session.messages.length}-${Date.now()}`,
    sessionId,
    role: 'assistant',
    // Scrubbed, so this bubble reads the same as the host's own echo of it.
    content: scrubbed,
    thinking: session.streamingThinking || undefined,
    timestamp,
  }]
}

function normalizeStreamData(data: ClaudeStreamData): ClaudeStreamData {
  const raw = data as unknown as Record<string, unknown>
  return {
    text: stringifyForDisplay(raw.text),
    thinking: stringifyForDisplay(raw.thinking),
    parentToolUseId: raw.parentToolUseId == null ? undefined : stringifyForDisplay(raw.parentToolUseId),
  }
}

function findLocalDuplicateUserMessage(
  messages: (ClaudeMessage | ClaudeToolCall)[],
  msg: ClaudeMessage,
): number {
  if (msg.role !== 'user') return -1
  const normalizedContent = normalizeUserContentForDedupe(msg.content)
  return messages.findIndex(existing =>
    !('toolName' in existing) &&
    existing.role === 'user' &&
    existing.id.startsWith('user-local-') &&
    normalizeUserContentForDedupe(existing.content) === normalizedContent &&
    Math.abs(existing.timestamp - msg.timestamp) < 60_000,
  )
}

function normalizeUserContentForDedupe(content: string): string {
  return content
    .replace(/^\[\d+\s+image\(s\)\]\s*/i, '')
    .replace(/\n?\[\d+\s+images?\s+attached\]\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * The mirror of findLocalDuplicateUserMessage: that one finds our copy in a
 * list so the host's can replace it, this one asks whether the host's copy is
 * already present so ours isn't put back alongside it.
 */
function hostEchoedLocalSend(
  messages: (ClaudeMessage | ClaudeToolCall)[],
  local: ClaudeMessage,
): boolean {
  const content = normalizeUserContentForDedupe(local.content)
  if (!content) return false
  return messages.some(existing =>
    !('toolName' in existing) &&
    existing.role === 'user' &&
    !existing.id.startsWith('user-local-') &&
    normalizeUserContentForDedupe(existing.content) === content &&
    Math.abs(existing.timestamp - local.timestamp) < 60_000,
  )
}

/**
 * Un-acked local sends have to survive a merge. Nothing else local does.
 *
 * Every merge below rebuilds the transcript out of the host's copy, and a
 * message the host never acked is by definition not in that copy — so the merge
 * deletes it. Which lands at the worst possible moment: the send failed because
 * the socket dropped, and the reconnect that follows immediately resyncs the
 * transcript and takes the failed bubble down with it. The composer was already
 * cleared when the send started, so at that point the text exists nowhere and
 * there is no retry left to tap. That is what "輸入消失" is.
 *
 * 'sending' is carried for the same reason — an in-flight send has not been
 * echoed yet either. If it did land, the host's echo is already in the merged
 * list and hostEchoedLocalSend drops our copy rather than showing both.
 */
function carryPendingLocalSends(
  local: (ClaudeMessage | ClaudeToolCall)[],
  merged: (ClaudeMessage | ClaudeToolCall)[],
): (ClaudeMessage | ClaudeToolCall)[] {
  if (local === merged) return merged
  const pending = local.filter((item): item is ClaudeMessage =>
    !('toolName' in item) &&
    item.id.startsWith('user-local-') &&
    (item.status === 'sending' || item.status === 'failed') &&
    !merged.some(existing => existing.id === item.id) &&
    !hostEchoedLocalSend(merged, item),
  )
  if (pending.length === 0) return merged
  dlog('!CLAUDE_STORE', `carried ${pending.length} un-acked local send(s) across a transcript merge`)
  return [...merged, ...pending]
}

/**
 * The assistant counterpart of findLocalDuplicateUserMessage: locate the
 * locally committed copy of the reply the host is now echoing.
 *
 * commitStreamedText's `echoedContent` guard only stops a commit happening in
 * the same call as the echo. When the stream was committed earlier — a turn
 * that ended while the socket was down, then the host's message arriving after
 * the reconnect — nothing linked the two and the reply showed up twice.
 *
 * Only stream-committed messages after the last user turn are candidates, so a
 * reply that quotes an older one can't cannibalise it.
 */
function findCommittedStreamDuplicate(
  messages: (ClaudeMessage | ClaudeToolCall)[],
  msg: ClaudeMessage,
): number {
  if (msg.role !== 'assistant') return -1
  const content = scrubHostNoise(msg.content)
  if (!content) return -1
  for (let i = messages.length - 1; i >= 0; i--) {
    const existing = messages[i]
    if ('toolName' in existing) continue
    if (existing.role === 'user') return -1
    if (existing.role !== 'assistant' || !existing.id.startsWith('stream-')) continue
    const committed = scrubHostNoise(existing.content)
    if (committed === content || committed.includes(content) || content.includes(committed)) return i
  }
  return -1
}

/**
 * What a host snapshot did to the transcript on screen.
 *
 * - `adopted`    — the snapshot replaced the list (empty screen, or it is longer)
 * - `stitched`   — the host's window was spliced in over our tail, filling a gap
 * - `kept-local` — no shared id to anchor the window to, so nothing changed
 * - `no-messages`— the snapshot carried no `messages` field at all
 */
export type SessionStateMerge = 'adopted' | 'stitched' | 'kept-local' | 'no-messages'

interface ClaudeState {
  scopeKey: string
  switchScope: (key: string) => void
  sessions: Record<string, SessionState>
  activeSessionId: string | null

  // Global modal state
  pendingPermission: (PermissionRequest & { sessionId: string }) | null
  pendingAskUser: (AskUserRequest & { sessionId: string }) | null
  promptSuggestions: string[]

  // Session management
  initSession: (sessionId: string) => void
  setActiveSession: (sessionId: string | null) => void
  getSession: (sessionId: string) => SessionState

  // Event handlers (called by subscription setup)
  handleMessage: (sessionId: string, msg: ClaudeMessage) => void
  handleToolUse: (sessionId: string, tool: ClaudeToolCall) => void
  handleToolResult: (sessionId: string, result: { id: string; status: string; result?: string; description?: string; payloadPreview?: ClaudeToolCall['payloadPreview'] }) => void
  handleStream: (sessionId: string, data: ClaudeStreamData, observedAt?: number) => void
  handleResult: (sessionId: string, result: ClaudeResult, observedAt?: number) => void
  handleTurnEnd: (sessionId: string, observedAt?: number) => void
  handleInterruptConfirmed: (sessionId: string) => void
  handleError: (sessionId: string, error: string) => void
  handleStatus: (sessionId: string, meta: SessionMeta) => void
  setSyncCursor: (sessionId: string, cursor: SyncCursor, runtimeExists?: boolean) => void
  handleRuntimeMissing: (sessionId: string) => void
  /**
   * Reconciles the host's live window with what is already on screen and reports
   * which way it went, because only the caller knows whether 'kept-local' is
   * benign. On a plain refocus it means "the host's window is inside what we
   * already have"; right after a reconnect it means "we could not anchor the
   * window, so a gap may still be there".
   */
  handleSessionState: (sessionId: string, snapshot: SessionStateSnapshot | null | undefined) => SessionStateMerge
  handleLastDataAt: (sessionId: string, timestamp: number | null) => void
  handlePermissionRequest: (sessionId: string, data: PermissionRequest) => void
  handlePermissionResolved: (sessionId: string, toolUseId: string) => void
  handleAskUser: (sessionId: string, data: AskUserRequest) => void
  handleAskUserResolved: (sessionId: string, toolUseId: string) => void
  handleHistory: (sessionId: string, items: (ClaudeMessage | ClaudeToolCall)[]) => void
  prependArchive: (sessionId: string, items: (ClaudeMessage | ClaudeToolCall)[], before: number, total: number) => void
  handleModeChange: (sessionId: string, mode: string) => void
  handlePromptSuggestion: (sessionId: string, suggestion: string) => void
  handleSessionReset: (sessionId: string) => void
  setUserMessageStatus: (sessionId: string, id: string, status: ClaudeMessage['status'], failureReason?: string, reconnectRetry?: ClaudeMessage['reconnectRetry']) => void
  // Deliver an already-rendered optimistic user message, tracking its status
  // and rebuilding the host session once if it turns out to have gone missing.
  deliverUserMessage: (
    sessionId: string,
    id: string,
    payload: NonNullable<ClaudeMessage['sendPayload']>,
    automatic?: boolean,
  ) => Promise<void>
  // Re-deliver a 'failed' optimistic user message using its stored payload.
  retryUserMessage: (sessionId: string, id: string, automatic?: boolean) => void

  // UI Actions
  clearPermission: () => void
  clearAskUser: () => void
  clearPromptSuggestions: () => void
}

/**
 * "session has no cwd" means the host lost the session underneath us — its
 * sidecar restarted, or the runtime was torn down while the phone was asleep —
 * and this end never noticed, so nothing re-established it. The send fails
 * against a session that is not there, and so does every retry after it,
 * because retrying only re-sends: it does not rebuild what is missing. Tapping
 * the retry link then does nothing forever, which reads as the app being stuck.
 *
 * BAT Desktop matches the same string for the same reason
 * (renderer/src/utils/agent-send-recovery.ts) — the host names the condition in
 * the error text and nowhere else, so there is nothing better to key off.
 */
export function isMissingSessionCwdError(message: string): boolean {
  return /session has no cwd/i.test(message)
}

function assertSendSucceeded(result: unknown): void {
  if (!result || typeof result !== 'object') return
  const response = result as { ok?: unknown; error?: unknown; cancelled?: unknown }
  if (response.ok !== false) return
  throw new Error(
    typeof response.error === 'string' && response.error.trim()
      ? response.error
      : response.cancelled === true ? 'Message send cancelled' : 'Host rejected the message',
  )
}

/**
 * How to put a lost host session back, registered by the screen that owns it.
 *
 * Re-establishing needs the cwd, model, agent preset and worktree options that
 * only ClaudeScreen has assembled, so the store cannot do it alone. But the
 * retry that needs it is triggered from a bubble deep inside the message list,
 * which has no route back to the screen. Registering the capability keeps the
 * knowledge where it already lives and still lets the store reach it.
 */
type SessionRecovery = () => Promise<void>
const sessionRecoveries = new Map<string, SessionRecovery>()
const scopedSessions = new Map<string, Record<string, SessionState>>()

export function registerSessionRecovery(sessionId: string, recover: SessionRecovery): () => void {
  const key = `${useClaudeStore.getState().scopeKey}/${sessionId}`
  sessionRecoveries.set(key, recover)
  return () => {
    // Identity-checked: a remount registers before the old screen unregisters,
    // and deleting blindly would strip the new screen's own entry.
    if (sessionRecoveries.get(key) === recover) sessionRecoveries.delete(key)
  }
}

export const useClaudeStore = create<ClaudeState>((set, get) => ({
  scopeKey: 'legacy',
  switchScope: (key) => {
    const state = get()
    if (state.scopeKey === key) return
    scopedSessions.set(state.scopeKey, state.sessions)
    set({ scopeKey: key, sessions: scopedSessions.get(key) ?? {}, activeSessionId: null,
      pendingPermission: null, pendingAskUser: null, promptSuggestions: [] })
  },
  sessions: {},
  setSyncCursor: (sessionId, cursor, runtimeExists) => set(state => ({ sessions: { ...state.sessions,
    [sessionId]: { ...(state.sessions[sessionId] ?? createEmptySession()), syncCursor: cursor,
      ...(runtimeExists !== undefined ? { runtimeExists } : {}) } } })),
  activeSessionId: null,
  pendingPermission: null,
  pendingAskUser: null,
  promptSuggestions: [],

  initSession: (sessionId) => {
    const { sessions } = get()
    if (!sessions[sessionId]) {
      set({
        sessions: { ...sessions, [sessionId]: createEmptySession() },
      })
    }
  },

  setActiveSession: (sessionId) => {
    set({ activeSessionId: sessionId })
  },

  getSession: (sessionId) => {
    return get().sessions[sessionId] || EMPTY_SESSION
  },

  // ---- Event Handlers ----

  handleMessage: (sessionId, rawMsg) => {
    const { sessions } = get()
    const session = sessions[sessionId] || createEmptySession()
    const msg = normalizeClaudeMessage(sessionId, rawMsg)
    dlog('CLAUDE_STORE', `handleMessage sid=${sessionId} msgId=${msg.id} role=${msg.role} content.len=${msg.content?.length}`)

    // Deduplicate by id
    if (session.messages.some(m => m.id === msg.id)) {
      dlog('CLAUDE_STORE', `handleMessage DEDUPE skip msgId=${msg.id}`)
      return
    }

    const localDuplicateIndex = findLocalDuplicateUserMessage(session.messages, msg)
    if (localDuplicateIndex >= 0) {
      dlog('CLAUDE_STORE', `handleMessage replace local duplicate with msgId=${msg.id}`)
      // Copy: commitStreamedText returns session.messages by reference when
      // there is nothing to commit, and the splice below must not mutate it.
      const messages = [...commitStreamedText(sessionId, session, msg.content)]
      messages[localDuplicateIndex] = msg
      set({
        sessions: {
          ...sessions,
          [sessionId]: {
            ...session,
            messages,
            isStreaming: false,
            streamingText: '',
            streamingThinking: '',
          },
        },
      })
      return
    }

    // A subagent's reply is its own conversation: it must neither fold nor
    // clear the main agent's in-flight text, which is still mid-reply.
    const fromSubagent = !!(msg as { parentToolUseId?: string }).parentToolUseId
    if (fromSubagent) {
      set({
        sessions: {
          ...sessions,
          [sessionId]: { ...session, messages: [...session.messages, msg] },
        },
      })
      return
    }

    // The host is authoritative: when we already committed this reply locally,
    // swap our copy for the host's instead of stacking both.
    const committedIndex = findCommittedStreamDuplicate(session.messages, msg)
    let messages: (ClaudeMessage | ClaudeToolCall)[]
    if (committedIndex >= 0) {
      dlog('CLAUDE_STORE', `handleMessage replace committed stream copy at ${committedIndex} with msgId=${msg.id}`)
      messages = [...session.messages]
      messages[committedIndex] = msg
    } else {
      messages = [...commitStreamedText(sessionId, session, msg.content), msg]
    }

    // An optimistic local send opens a turn so the working bar appears the
    // instant the user hits send, before the host's first status frame.
    const startsTurn = msg.role === 'user' && msg.status === 'sending'
    set({
      sessions: {
        ...sessions,
        [sessionId]: {
          ...session,
          messages,
          isStreaming: false,
          streamingText: '',
          streamingThinking: '',
          turnStartedAt: startsTurn ? (session.turnStartedAt ?? Date.now()) : session.turnStartedAt,
          lastCompletedAt: msg.role === 'user' ? null : session.lastCompletedAt,
        },
      },
    })
  },

  // Flip a still-pending optimistic user message to 'sent' / 'failed'. No-op if
  // the message was already replaced by the host's echoed copy (id not found),
  // so a late invoke timeout cannot resurrect an already-confirmed message.
  setUserMessageStatus: (sessionId, id, status, failureReason, reconnectRetry) => {
    const { sessions } = get()
    const session = sessions[sessionId]
    if (!session) return
    const idx = session.messages.findIndex(m => m.id === id)
    if (idx < 0) return
    const existing = session.messages[idx]
    if ('toolName' in existing) return
    const messages = [...session.messages]
    messages[idx] = { ...existing, status, failureReason: status === 'failed' ? failureReason : undefined,
      reconnectRetry: existing.reconnectRetry === 'used' ? 'used' : reconnectRetry ?? existing.reconnectRetry }
    const failedBeforeStream = status === 'failed' && !session.isStreaming
    set({ sessions: { ...sessions, [sessionId]: {
      ...session, messages,
      ...(failedBeforeStream ? { turnStartedAt: null, runtimeStatusSince: null, meta: clearedRuntimeMeta(session.meta), lastCompletedAt: null } : {}),
    } } })
  },

  deliverUserMessage: async (sessionId, id, payload, automatic = false) => {
    const scopeKey = get().scopeKey
    const updateStatus = (status: ClaudeMessage['status'], reason?: string, reconnectRetry?: ClaudeMessage['reconnectRetry']) => {
      if (get().scopeKey === scopeKey) {
        get().setUserMessageStatus(sessionId, id, status, reason, reconnectRetry)
        return
      }
      const sessions = scopedSessions.get(scopeKey)
      const session = sessions?.[sessionId]
      if (!sessions || !session) return
      scopedSessions.set(scopeKey, { ...sessions, [sessionId]: { ...session,
        ...(status === 'failed' && !session.isStreaming
          ? { turnStartedAt: null, runtimeStatusSince: null, meta: clearedRuntimeMeta(session.meta), lastCompletedAt: null } : {}),
        messages: session.messages.map(m => m.id === id && !('toolName' in m)
          ? { ...m, status, failureReason: reason,
            reconnectRetry: m.reconnectRetry === 'used' ? 'used' : reconnectRetry ?? m.reconnectRetry } : m) } })
    }
    const connection = useConnectionStore.getState()
    const channels = connection.channels
    const { messageText, images } = payload
    if (!channels || connection.status !== 'connected' || connection.client?.isConnected === false
      || (connection.client?.supportsProfileContext && connection.profileStatus !== 'ready')) {
      updateStatus('failed', 'Not connected to the host or selected profile', 'pending')
      return
    }
    // Flip to the ghosted state first, so a retry looks like a fresh send:
    // success solidifies it, another failure re-arms the retry affordance.
    updateStatus('sending')
    try {
      assertSendSucceeded(await channels.claude.sendMessage(sessionId, messageText, images))
      updateStatus('sent')
      return
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e)
      const recover = get().scopeKey === scopeKey && useConnectionStore.getState().channels === channels
        ? sessionRecoveries.get(`${scopeKey}/${sessionId}`) : undefined
      if (automatic || !isMissingSessionCwdError(reason) || !recover) {
        dlog('!CLAUDE_STORE', `sendMessage failed sid=${sessionId} id=${id} `
          + `promptLen=${messageText.length} images=${images?.length ?? 0}: ${reason}`)
        // These errors are thrown before transport send. A closed connection
        // or invoke timeout may instead have lost only the ack: never auto-send
        // those without host-side idempotency support.
        const unsent = /^Not connected to (?:remote server|host)\b|^Profile is not ready$/i.test(reason)
        updateStatus('failed', reason, unsent ? 'pending' : undefined)
        return
      }
      // Once, and only once: rebuild the session, then re-send the same
      // payload. A second no-cwd means the rebuild itself isn't landing, and
      // looping on that would only bury the reason under identical attempts.
      dlog('!CLAUDE_STORE', `sendMessage hit no-cwd sid=${sessionId}; re-establishing the host session and retrying once`)
      try {
        await recover()
        if (get().scopeKey !== scopeKey || useConnectionStore.getState().channels !== channels) throw new Error('Profile selection changed')
        assertSendSucceeded(await channels.claude.sendMessage(sessionId, messageText, images))
        updateStatus('sent')
      } catch (retryError) {
        const retryReason = retryError instanceof Error ? retryError.message : String(retryError)
        dlog('!CLAUDE_STORE', `no-cwd recovery failed sid=${sessionId} id=${id}: ${retryReason}`)
        updateStatus('failed', retryReason)
      }
    }
  },

  retryUserMessage: (sessionId, id, automatic = false) => {
    const session = get().sessions[sessionId]
    if (!session) return
    const existing = session.messages.find(m => m.id === id)
    if (!existing || 'toolName' in existing || existing.status !== 'failed' || !existing.sendPayload) return
    if (automatic && existing.reconnectRetry !== 'pending') return
    // Claim synchronously, before any invoke/await, including a manual retry.
    // A later failure cannot re-arm the reconnect budget.
    get().setUserMessageStatus(sessionId, id, 'sending', undefined, 'used')
    void get().deliverUserMessage(sessionId, id, existing.sendPayload, automatic)
  },

  handleToolUse: (sessionId, rawTool) => {
    const { sessions } = get()
    const session = sessions[sessionId] || createEmptySession()
    const tool = normalizeToolCall(sessionId, rawTool)

    if (session.messages.some(m => m.id === tool.id)) return

    set({
      sessions: {
        ...sessions,
        [sessionId]: {
          ...session,
          messages: [...session.messages, tool],
          // Tool execution is part of the active turn; keep the bar alive
          // through tool gaps where nothing is streaming.
          turnStartedAt: session.turnStartedAt ?? Date.now(),
          lastCompletedAt: null,
        },
      },
    })
  },

  handleToolResult: (sessionId, result) => {
    const { sessions } = get()
    const session = sessions[sessionId] || createEmptySession()
    const normalizedResult = {
      ...result,
      result: result.result == null ? undefined : stringifyForDisplay(result.result),
      description: result.description == null ? undefined : stringifyForDisplay(result.description),
    }

    const messages = session.messages.map(m => {
      if ('toolName' in m && m.id === normalizedResult.id) {
        return {
          ...m,
          status: normalizedResult.status as ClaudeToolCall['status'],
          result: normalizedResult.result ?? m.result,
          description: normalizedResult.description ?? m.description,
          payloadPreview: {
            input: m.payloadPreview?.input || normalizedResult.payloadPreview?.input,
            result: normalizedResult.result === undefined
              ? m.payloadPreview?.result
              : !!normalizedResult.payloadPreview?.result,
          },
        }
      }
      return m
    })

    set({
      sessions: {
        ...sessions,
        [sessionId]: { ...session, messages },
      },
    })
  },

  handleStream: (sessionId, rawData, observedAt = Date.now()) => {
    const started = performanceNow()
    const { sessions } = get()
    const session = sessions[sessionId] || createEmptySession()
    const data = normalizeStreamData(rawData)
    if (!session.isStreaming) {
      dlog('CLAUDE_STORE', `handleStream START sid=${sessionId}`)
    }

    // Subagent deltas belong to a nested conversation. The host keeps them out
    // of the session's streamingText (state.mjs appendSessionStream) and the
    // desktop buckets them per task; we have no task view, so we drop them.
    // Merging them in interleaved the main reply with subagent chatter, which
    // then failed the echo check and got the whole reply rendered twice.
    // The turn is still live, so the working bar keeps running.
    const fromSubagent = !!data.parentToolUseId

    set({
      sessions: {
        ...sessions,
        [sessionId]: {
          ...session,
          isStreaming: true,
          streamingText: data.text && !fromSubagent
            ? session.streamingText + data.text
            : session.streamingText,
          streamingThinking: data.thinking && !fromSubagent
            ? session.streamingThinking + data.thinking
            : session.streamingThinking,
          meta: clearedRuntimeMeta(session.meta),
          runtimeStatusSince: null,
          turnStartedAt: session.turnStartedAt ?? observedAt,
          lastCompletedAt: null,
        },
      },
    })
    recordPerformance('stream-dispatch', (data.text?.length ?? 0) + (data.thinking?.length ?? 0), performanceNow() - started)
  },

  handleResult: (sessionId, result, observedAt = Date.now()) => {
    const { sessions } = get()
    const session = sessions[sessionId] || createEmptySession()
    dlog('CLAUDE_STORE', `handleResult sid=${sessionId} streamingText.len=${session.streamingText.length} msgs=${session.messages.length}`)

    // If there's streaming/result text that wasn't captured as a message, preserve it.
    // Some desktop Claude events carry a null message id/content and rely on result.result
    // as the final display text.
    let messages = commitStreamedText(sessionId, session, undefined, observedAt)
    const resultText = stringifyForDisplay(result?.result).trim()
    if (resultText && result?.subtype === 'success' && !hasAssistantTextSinceLastUser(messages, resultText)) {
      messages = [...messages, {
        id: `result-${Date.now()}`,
        sessionId,
        role: 'assistant',
        content: resultText,
        timestamp: observedAt,
      }]
      dlog('CLAUDE_STORE', `preserved result text as message (${resultText.length} chars)`)
    }

    set({
      sessions: {
        ...sessions,
        [sessionId]: {
          ...session,
          messages,
          isStreaming: false,
          streamingText: '',
          streamingThinking: '',
          meta: clearedRuntimeMeta(session.meta),
          runtimeStatusSince: null,
          turnStartedAt: null,
          lastCompletedAt: result?.subtype === 'success' ? observedAt : null,
        },
      },
    })
  },

  handleTurnEnd: (sessionId, observedAt = Date.now()) => {
    const { sessions } = get()
    const session = sessions[sessionId] || createEmptySession()
    set({
      sessions: {
        ...sessions,
        [sessionId]: {
          ...session,
          messages: commitStreamedText(sessionId, session, undefined, observedAt),
          isStreaming: false,
          streamingText: '',
          streamingThinking: '',
          meta: clearedRuntimeMeta(session.meta),
          runtimeStatusSince: null,
          turnStartedAt: null,
          lastCompletedAt: session.turnStartedAt != null || session.isStreaming
            ? observedAt : session.lastCompletedAt,
        },
      },
    })
  },

  // The interrupt RPC confirms the turn ended even if its broadcast was missed.
  // Keep the conversation and partial output, without reporting a successful completion.
  handleInterruptConfirmed: sessionId => {
    const { sessions, pendingPermission, pendingAskUser } = get()
    const session = sessions[sessionId]
    if (!session) return
    set({
      sessions: { ...sessions, [sessionId]: {
        ...session,
        messages: commitStreamedText(sessionId, session),
        isStreaming: false,
        streamingText: '',
        streamingThinking: '',
        meta: clearedRuntimeMeta(session.meta),
        runtimeStatusSince: null,
        turnStartedAt: null,
        lastCompletedAt: null,
      } },
      pendingPermission: pendingPermission?.sessionId === sessionId ? null : pendingPermission,
      pendingAskUser: pendingAskUser?.sessionId === sessionId ? null : pendingAskUser,
    })
  },

  handleError: (sessionId, error) => {
    const { sessions } = get()
    const session = sessions[sessionId] || createEmptySession()

    const errorMsg: ClaudeMessage = {
      id: `error-${Date.now()}`,
      sessionId,
      role: 'system',
      content: stringifyForDisplay(error),
      timestamp: Date.now(),
    }

    set({
      sessions: {
        ...sessions,
        [sessionId]: {
          ...session,
          isStreaming: false,
          streamingText: '',
          // An error ends the turn too — keep whatever the model had already
          // said instead of replacing the reply with just the error line.
          messages: [...commitStreamedText(sessionId, session), errorMsg],
          meta: clearedRuntimeMeta(session.meta),
          runtimeStatusSince: null,
          turnStartedAt: null,
          lastCompletedAt: null,
        },
      },
    })
  },

  handleLastDataAt: (sessionId, timestamp) => {
    const session = get().sessions[sessionId] || createEmptySession()
    const valid = timestamp === null || (Number.isFinite(timestamp) && timestamp > 0)
    if (!valid || (session.lastDataAt != null && (timestamp == null || timestamp <= session.lastDataAt)) || session.lastDataAt === timestamp) return
    set(state => ({ sessions: { ...state.sessions, [sessionId]: { ...session, lastDataAt: timestamp } } }))
  },

  handleRuntimeMissing: (sessionId) => {
    const session = get().sessions[sessionId]
    if (!session) return
    // A new send can be queued on the host while its runtime is starting.
    // Let delivery succeed/fail before reconciling that optimistic turn.
    if (session.messages.some(item => 'role' in item && item.role === 'user' && item.status === 'sending')) return
    if (!session.isStreaming && session.turnStartedAt == null && !session.meta?.runtimeStatus && session.meta?.fastMode === undefined) return
    set(state => ({ sessions: { ...state.sessions, [sessionId]: {
      ...session,
      messages: commitStreamedText(sessionId, session),
      isStreaming: false,
      streamingText: '',
      streamingThinking: '',
      turnStartedAt: null,
      runtimeStatusSince: null,
      lastCompletedAt: null,
      meta: session.meta ? clearedRuntimeMeta({ ...session.meta, isStreaming: false,
        fastMode: undefined, supportsFastMode: undefined, fastModeState: undefined, fastModeDisabledReason: undefined }) : null,
    } } }))
  },

  handleStatus: (sessionId, meta) => {
    if (meta) useWorkspaceStore.getState().applySessionMeta(sessionId, meta)
    if (meta?.lastDataAt !== undefined) get().handleLastDataAt(sessionId, meta.lastDataAt)
    const { sessions } = get()
    const previous = sessions[sessionId] || createEmptySession()
    const nextSdkSessionId = meta?.sdkSessionId
    const identityChanged = !!previous.meta?.sdkSessionId && !!nextSdkSessionId
      && previous.meta.sdkSessionId !== nextSdkSessionId
    if (identityChanged) useSessionPreviewStore.getState().forget(sessionId)
    // A different SDK id is a different transcript, even if the BAT panel id
    // stays the same. Do not splice the old conversation into the new one.
    const session = identityChanged
      ? { ...createEmptySession(), messages: carryPendingLocalSends(previous.messages, []) }
      : previous
    // A status meta is a turn/usage snapshot and does not always carry the
    // session's model or permission mode. Replacing wholesale would drop the
    // host model adopted by handleSessionState (which reads it from the
    // snapshot's top level), so the model chip would blink out on every
    // refresh. Keep the last known value when the incoming meta omits one.
    const activityMeta = meta && meta.isStreaming === undefined && meta.runtimeStatus === undefined
      ? { ...session.meta, ...meta } : meta
    const mergedMeta = activityMeta
      ? {
          sdkSessionId: session.meta?.sdkSessionId,
          codexSandboxMode: session.meta?.codexSandboxMode,
          codexApprovalPolicy: session.meta?.codexApprovalPolicy,
          fastMode: session.meta?.fastMode,
          supportsFastMode: session.meta?.supportsFastMode,
          fastModeState: session.meta?.fastModeState,
          fastModeDisabledReason: session.meta?.fastModeDisabledReason,
          ...activityMeta,
          ...(meta.model == null && session.meta?.model ? { model: session.meta.model } : {}),
          ...(meta.permissionMode == null && session.meta?.permissionMode
            ? { permissionMode: session.meta.permissionMode }
            : {}),
          ...(meta.autoCompactWindow == null && session.meta?.autoCompactWindow != null
            ? { autoCompactWindow: session.meta.autoCompactWindow }
            : {}),
        }
      : meta
    const runtimeStatusSince = activityMeta?.runtimeStatus
      ? (session.meta?.runtimeStatus === activityMeta.runtimeStatus
        ? (session.runtimeStatusSince ?? Date.now())
        : Date.now())
      : null
    // Codex's status/meta carries isStreaming for the entire turn, including
    // quiet tool/API waits. A null runtimeStatus alone does NOT mean idle.
    const hostActive = meta?.isStreaming === true || !!activityMeta?.runtimeStatus
    const hostIdle = meta?.isStreaming === false && !activityMeta?.runtimeStatus
    const turnStartedAt = hostActive
      ? (session.turnStartedAt ?? Date.now())
      : hostIdle ? null : session.turnStartedAt

    set({
      sessions: {
        ...sessions,
        [sessionId]: {
          ...session, meta: mergedMeta, runtimeStatusSince, turnStartedAt,
          isStreaming: hostIdle ? false : meta?.isStreaming === true ? true : session.isStreaming,
          ...(hostActive ? { lastCompletedAt: null } : {}),
          // Correcting a missed turn-end must not discard the partial reply,
          // nor label an arbitrarily old completion as "just completed".
          ...(hostIdle ? {
            messages: commitStreamedText(sessionId, session),
            streamingText: '',
            streamingThinking: '',
          } : {}),
        },
      },
    })

  },

  handleSessionState: (sessionId, snapshot) => {
    if (!snapshot || typeof snapshot !== 'object') return 'no-messages'
    const { sessions } = get()
    const previous = sessions[sessionId] || createEmptySession()
    const nextSdkSessionId = snapshot.meta?.sdkSessionId
    const identityChanged = !!previous.meta?.sdkSessionId && !!nextSdkSessionId
      && previous.meta.sdkSessionId !== nextSdkSessionId
    if (identityChanged) useSessionPreviewStore.getState().forget(sessionId)
    // A different SDK id is a different transcript, even if the BAT panel id
    // stays the same. Do not splice the old conversation into the new one.
    const session = identityChanged
      ? { ...createEmptySession(), messages: carryPendingLocalSends(previous.messages, []) }
      : previous
    const gap = isRemoteHistoryGap(snapshot.messages)
    const rawMessages = Array.isArray(snapshot.messages) && !gap ? snapshot.messages : null
    const cursor = remoteCursor(rawMessages)
    const nextMessages = rawMessages
      ? rawMessages.map(item => normalizeHistoryItem(sessionId, item))
      : session.messages
    // A snapshot carrying fewer messages than we already show is the host's
    // live tail, not a shorter conversation. Long sessions get archived out of
    // the host's memory, so `getSessionState` can answer with the last handful
    // while the real transcript runs to hundreds — and this runs on every
    // refocus and reconnect. Replacing on sight traded the conversation on
    // screen for that handful, which is what "讀不到歷史對話" looks like:
    // a blank scrollback above the few newest tool calls.
    //
    // Compaction is the one legitimate shrink — the host really does swap the
    // conversation for a summary plus recent turns — and it announces itself
    // with a summary message, so that still comes through. /new clears via
    // handleSessionReset, which empties the list and lets the next snapshot in.
    const carriesCompactSummary = nextMessages.some(item => 'role' in item
      && isCompactSummaryMessage(item.role, item.content ?? '', item.isCompactSummary))

    // Anchoring the window by id beats comparing lengths, so try it first.
    //
    // Length cannot tell a healthy list that outruns the host's window apart
    // from one a disconnect left holed — an old prefix with the newest turns
    // appended straight onto it. Ids can: `appendSessionMessage` stores the very
    // object that went out over `claude:message`, and `getSessionState` hands
    // that array back verbatim, so the snapshot's records carry the same ids the
    // live events did. The snapshot is contiguous by construction, so everything
    // from the first shared id onward can be swapped for it — filling any gap
    // inside the window while keeping what we hold from before it.
    //
    // That last part is why this runs ahead of the length rule and not after:
    // adopting a longer snapshot wholesale silently drops whatever we still have
    // from before the host's window, which the splice keeps.
    let stitched: (ClaudeMessage | ClaudeToolCall)[] | null = null
    if (rawMessages !== null && nextMessages.length > 0 && session.messages.length > 0) {
      const start = session.messages.length - nextMessages.length
      if (start >= 0 && nextMessages.every((item, i) => shallow(item, session.messages[start + i]))) {
        // Preserve FlatList data and memoized filters on an unchanged refocus.
        stitched = session.messages
      } else {
        const snapshotIds = new Set(nextMessages.map(item => item.id))
        const firstCovered = session.messages.findIndex(item => snapshotIds.has(item.id))
        if (firstCovered >= 0) {
          stitched = [...session.messages.slice(0, firstCovered), ...nextMessages]
        }
      }
    }
    const shouldReplaceMessages = !stitched && rawMessages !== null && (
      session.messages.length === 0
      || (nextMessages.length > 0
        && (nextMessages.length >= session.messages.length || carriesCompactSummary || !!cursor))
    )
    const verdict: SessionStateMerge = rawMessages === null ? 'no-messages'
      : stitched ? 'stitched'
        : shouldReplaceMessages ? 'adopted'
          : 'kept-local'
    if (verdict === 'stitched') {
      dlog('!CLAUDE_STORE', `spliced the host window into ${session.messages.length} local messages `
        + `-> ${stitched!.length} sid=${sessionId}`)
    } else if (verdict === 'kept-local') {
      // No shared id at all: the host has churned past everything we hold, so
      // there is nothing to anchor the window to. Caller decides whether that is
      // benign (a plain refocus) or a gap worth escalating (a reconnect).
      dlog('!CLAUDE_STORE', `kept ${session.messages.length} local messages over a ${nextMessages.length}-message snapshot, no shared id sid=${sessionId}`)
    }
    dlog('CLAUDE_STORE', `handleSessionState sid=${sessionId} messages=${rawMessages?.length ?? 'n/a'} streaming=${snapshot.isStreaming === true} merge=${verdict}`)

    // Authoritative correction on (re)focus: if the host is clearly working,
    // make sure the bar shows; if it's clearly idle, drop a turn that may have
    // ended while we were away. Ambiguous snapshots leave the local turn alone.
    const hostActive = snapshot.isStreaming === true || !!snapshot.meta?.runtimeStatus
    const hostIdle = snapshot.isStreaming === false && snapshot.meta != null && !snapshot.meta.runtimeStatus
    const turnStartedAt = hostActive
      ? (session.turnStartedAt ?? Date.now())
      : hostIdle
        ? null
        : session.turnStartedAt

    // The host's getSessionState carries the authoritative model / permission
    // mode at the TOP LEVEL (not nested under meta). Adopt them so a model
    // change made on the host or another client shows up the moment we refocus
    // and re-pull state — the model chip reads session.meta.model, and the host
    // never broadcasts a status event for a bare setModel. Remote state is
    // host-owned, so the host's value overrides our last-known meta.
    // A session the host has never billed a turn for has no meta at all, so
    // don't gate on baseMeta: synthesize one from the top-level fields, or the
    // model/permission chips stay blank until the first result lands.
    const baseMeta = snapshot.meta ?? session.meta
    const hostModel = typeof snapshot.model === 'string' ? snapshot.model : undefined
    const hostPermissionMode = typeof snapshot.permissionMode === 'string' ? snapshot.permissionMode : undefined
    const hasCodexPermissions = snapshot.codexSandboxMode !== undefined || snapshot.codexApprovalPolicy !== undefined
    const nextMeta = baseMeta || hostModel || hostPermissionMode || hasCodexPermissions
      ? {
          sdkSessionId: session.meta?.sdkSessionId,
          codexSandboxMode: session.meta?.codexSandboxMode,
          codexApprovalPolicy: session.meta?.codexApprovalPolicy,
          fastMode: session.meta?.fastMode,
          supportsFastMode: session.meta?.supportsFastMode,
          fastModeState: session.meta?.fastModeState,
          fastModeDisabledReason: session.meta?.fastModeDisabledReason,
          ...(baseMeta ?? EMPTY_META),
          ...(hostModel ? { model: hostModel } : {}),
          ...(hostPermissionMode ? { permissionMode: hostPermissionMode } : {}),
          ...(snapshot.codexSandboxMode !== undefined ? { codexSandboxMode: snapshot.codexSandboxMode } : {}),
          ...(snapshot.codexApprovalPolicy !== undefined ? { codexApprovalPolicy: snapshot.codexApprovalPolicy } : {}),
        }
      : baseMeta

    const messages = carryPendingLocalSends(
      session.messages,
      stitched ?? (shouldReplaceMessages ? nextMessages : session.messages),
    )
    const recoveredStream = reconcileRecoveredStream(
      messages,
      snapshot.streamingText ?? session.streamingText,
      snapshot.streamingThinking ?? session.streamingThinking,
    )

    set({
      sessions: {
        ...sessions,
        [sessionId]: {
          ...session,
          messages,
          archive: cursor && (shouldReplaceMessages || cursor.key !== session.archive?.key)
            ? cursor : session.archive,
          remoteHistoryUnavailable: gap || (!cursor && session.remoteHistoryUnavailable),
          runtimeExists: true,
          isStreaming: snapshot.isStreaming ?? session.isStreaming,
          ...recoveredStream,
          meta: nextMeta,
          turnStartedAt,
        },
      },
    })
    if (nextMeta) useWorkspaceStore.getState().applySessionMeta(sessionId, nextMeta)
    return verdict
  },

  handlePermissionRequest: (sessionId, data) => {
    set({ pendingPermission: { ...data, sessionId } })
  },

  handlePermissionResolved: (sessionId, toolUseId) => {
    const { pendingPermission } = get()
    if (
      pendingPermission &&
      pendingPermission.sessionId === sessionId &&
      pendingPermission.toolUseId === toolUseId
    ) {
      set({ pendingPermission: null })
    }
  },

  handleAskUser: (sessionId, data) => {
    set({ pendingAskUser: { ...data, sessionId } })
  },

  handleAskUserResolved: (sessionId, toolUseId) => {
    const { pendingAskUser } = get()
    if (
      pendingAskUser &&
      pendingAskUser.sessionId === sessionId &&
      pendingAskUser.toolUseId === toolUseId
    ) {
      set({ pendingAskUser: null })
    }
  },

  prependArchive: (sessionId, items, before, total) => {
    const { sessions } = get()
    const session = sessions[sessionId]
    if (!session) return
    // Archive reads race live events. A newer tool result or a local pending
    // send must survive even if the older page contains the same id.
    const seen = new Set(session.messages.map(item => item.id))
    const older: SessionState['messages'] = []
    for (const item of items) {
      if (!item || typeof item !== 'object' || seen.has(item.id)) continue
      const row = normalizeHistoryItem(sessionId, item)
      if (seen.has(row.id)) continue
      seen.add(row.id)
      older.push(row)
    }
    const messages = older.length ? [...older, ...session.messages] : session.messages
    set({ sessions: { ...sessions, [sessionId]: {
      ...session, messages, archive: { ...session.archive, before, total },
      ...reconcileRecoveredStream(messages, session.streamingText, session.streamingThinking),
    } } })
  },

  handleHistory: (sessionId, items) => {
    const { sessions } = get()
    const session = sessions[sessionId] || createEmptySession()
    const incoming = items || []
    if (isRemoteHistoryGap(incoming)) {
      set({ sessions: { ...sessions, [sessionId]: { ...session, remoteHistoryUnavailable: true } } })
      return
    }
    const cursor = remoteCursor(incoming)
    dlog('CLAUDE_STORE', `handleHistory sid=${sessionId} items=${incoming.length}`)
    // The host answers a transcript it could not read with an empty list rather
    // than an error (claude-history.mjs emits `items: []` in its catch), and
    // this event now also arrives on reconnect, not only against a blank screen
    // at mount. Replacing on sight would turn an unreadable file into a wiped
    // conversation — the exact failure the repair exists to prevent.
    if (incoming.length === 0 && session.messages.length > 0) {
      dlog('!CLAUDE_STORE', `ignored an empty history payload over ${session.messages.length} local messages sid=${sessionId}`)
      return
    }
    const normalized = incoming.map(item => normalizeHistoryItem(sessionId, item))
    const anchor = cursor && cursor.key === session.archive?.key
      ? session.messages.findIndex(item => item.id === normalized[0]?.id) : -1
    const messages = carryPendingLocalSends(
      session.messages, anchor > 0 ? [...session.messages.slice(0, anchor), ...normalized] : normalized,
    )
    const recoveredStream = reconcileRecoveredStream(messages, session.streamingText, session.streamingThinking)

    set({
      sessions: {
        ...sessions,
        [sessionId]: {
          ...session,
          // A full SDK transcript supersedes any in-flight archive fallback.
          archive: anchor >= 0 ? session.archive : cursor ?? (incoming.length ? { before: 0 } : {}),
          remoteHistoryUnavailable: false,
          messages,
          ...recoveredStream,
        },
      },
    })
  },

  handleModeChange: (sessionId, mode) => {
    const { sessions } = get()
    const session = sessions[sessionId] || createEmptySession()

    set({
      sessions: {
        ...sessions,
        [sessionId]: {
          ...session,
          meta: session.meta ? { ...session.meta, permissionMode: mode } : null,
        },
      },
    })
  },

  handlePromptSuggestion: (_sessionId, suggestion) => {
    set({ promptSuggestions: [suggestion] })
  },

  handleSessionReset: (sessionId) => {
    recoveryEvent('chat.reset.received', {
      sessionId,
      previousSdkSessionId: get().sessions[sessionId]?.meta?.sdkSessionId,
      previousMessageCount: get().sessions[sessionId]?.messages.length ?? 0,
    })
    useSessionPreviewStore.getState().forget(sessionId)
    useWorkspaceStore.getState().applySessionMeta(sessionId, { sdkSessionId: null })
    const { sessions } = get()
    dlog('CLAUDE_STORE', `handleSessionReset sid=${sessionId}`)
    set({
      sessions: {
        ...sessions,
        [sessionId]: createEmptySession(),
      },
      promptSuggestions: [],
    })
  },

  // ---- UI Actions ----

  clearPermission: () => set({ pendingPermission: null }),
  clearAskUser: () => set({ pendingAskUser: null }),
  clearPromptSuggestions: () => set({ promptSuggestions: [] }),
}))

/**
 * Subscribe to all Claude events from the WebSocket client.
 * Call this once after connection is established.
 * Returns unsubscribe function.
 */
export function subscribeClaudeEvents(claude: ClaudeChannel): () => void {
  const unsubs: Array<() => void> = []
  if (useConnectionStore.getState().client?.supportsMobileSync) {
    unsubs.push(subscribeSessionReplay(claude))
  }

  // Legacy listeners are dormant while sequenced replay owns the session.
  // If a moving snapshot or second-hop RPC fails, they preserve live updates
  // until a fresh snapshot can establish a safe checkpoint.
  const guarded = <Args extends unknown[]>(handler: (sid: string, ...args: Args) => void) =>
    (sid: string, ...args: Args) => { if (usesLegacySessionEvents(claude, sid)) handler(sid, ...args) }

  unsubs.push(claude.onMessage(guarded((sid, msg) => useClaudeStore.getState().handleMessage(sid, msg))))
  unsubs.push(claude.onToolUse(guarded((sid, tool) => useClaudeStore.getState().handleToolUse(sid, tool))))
  unsubs.push(claude.onToolResult(guarded((sid, result) => useClaudeStore.getState().handleToolResult(sid, result))))
  unsubs.push(claude.onStream(guarded((sid, data) => useClaudeStore.getState().handleStream(sid, data))))
  unsubs.push(claude.onResult(guarded((sid, result) => useClaudeStore.getState().handleResult(sid, result))))
  unsubs.push(claude.onTurnEnd(guarded((sid) => useClaudeStore.getState().handleTurnEnd(sid))))
  unsubs.push(claude.onError(guarded((sid, error) => useClaudeStore.getState().handleError(sid, error))))
  unsubs.push(claude.onStatus(guarded((sid, meta) => useClaudeStore.getState().handleStatus(sid, meta))))
  unsubs.push(claude.onPermissionRequest(guarded((sid, data) => useClaudeStore.getState().handlePermissionRequest(sid, data))))
  unsubs.push(claude.onPermissionResolved(guarded((sid, toolUseId) => useClaudeStore.getState().handlePermissionResolved(sid, toolUseId))))
  unsubs.push(claude.onAskUser(guarded((sid, data) => useClaudeStore.getState().handleAskUser(sid, data))))
  unsubs.push(claude.onAskUserResolved(guarded((sid, toolUseId) => useClaudeStore.getState().handleAskUserResolved(sid, toolUseId))))
  // Full transcripts may exceed the replay retention/frame budget, and the
  // runtime snapshot only contains a tail. History replacement is idempotent;
  // always keep this established delivery path even for sequenced clients.
  unsubs.push(claude.onHistory((sid, items) => {
    useClaudeStore.getState().handleHistory(sid, items)
    if (items?.length && !isRemoteHistoryGap(items)) acknowledgeSessionHistory(claude, sid)
  }))
  unsubs.push(claude.onModeChange(guarded((sid, mode) => useClaudeStore.getState().handleModeChange(sid, mode))))
  unsubs.push(claude.onPromptSuggestion(guarded((sid, sug) => useClaudeStore.getState().handlePromptSuggestion(sid, sug))))
  unsubs.push(claude.onSessionReset(guarded((sid) => useClaudeStore.getState().handleSessionReset(sid))))
  unsubs.push(claude.onUsage((snapshot) => useUsageStore.getState().applyHostSnapshot(snapshot)))

  return () => {
    for (const unsub of unsubs) unsub()
  }
}
