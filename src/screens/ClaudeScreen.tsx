/**
 * ClaudeScreen - Claude agent chat interface
 */

import { CODEX_SANDBOX_MODES, CODEX_APPROVAL_POLICIES, resolveCodexPermissions } from '@/utils/codex-permissions'
import React, { useState, useRef, useCallback, useEffect, useMemo, useLayoutEffect } from 'react'
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  ActivityIndicator,
  Dimensions,
  Keyboard,
  Platform,
  FlatList,
  ScrollView,
  Modal,
  Image,
  Alert,
  AppState,
} from 'react-native'
import type { KeyboardEvent } from 'react-native'
import { launchImageLibrary } from 'react-native-image-picker'
import { useTranslation } from 'react-i18next'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { useClaudeStore, registerSessionRecovery, EMPTY_SESSION, type SessionStateMerge } from '@/stores/claude-store'
import { useConnectionStore } from '@/stores/connection-store'
import { isRemoteMethodNotFound } from '@/api/websocket-client'
import { useUsageStore, type UsageWindow } from '@/stores/usage-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
import { useAgentPreferencesStore, agentPreferenceScope, resolveEffort } from '@/stores/agent-preferences-store'
import { useSessionDraft } from '@/stores/session-drafts-store'
import { refreshSessionReplay, usesLegacySessionEvents, sessionReplayHasTranscriptGap } from '@/stores/session-replay-sync'
import { appColors, spacing, fontSize } from '@/theme/colors'
import { MessageBubble } from '@/components/claude/MessageBubble'
import { ToolCallCard } from '@/components/claude/ToolCallCard'
import { RemoteHistoryDetail } from '@/components/claude/RemoteHistoryDetail'
import { StreamingText } from '@/components/claude/StreamingText'
import { ChatHistoryList } from '@/components/claude/ChatHistoryList'
import { ChatFilterButton } from '@/components/claude/ChatFilterButton'
import { ChatFilterStrip } from '@/components/claude/ChatFilterStrip'
import { filterChatEntries, type ListEntry } from '@/utils/filter-chat-entries'
import { HiddenBlocksPlaceholder } from '@/components/claude/HiddenBlocksPlaceholder'
import { RuntimeStatusBar } from '@/components/claude/RuntimeStatusBar'
import { FastModeControl } from '@/components/claude/FastModeControl'
import { useSessionReload } from '@/hooks/useSessionReload'
import { SessionContextBar } from '@/components/session/SessionContextBar'
import { SessionHeaderTitle } from '@/components/session/SessionHeaderTitle'
import { SessionWorkspaceTabs } from '@/components/session/SessionWorkspaceTabs'
import { MessageSelectionProvider } from '@/components/claude/MessageSelection'
import { ChatFilePreviewProvider } from '@/components/claude/FilePreviewModal'
import { useChatFilterStore, type FilterMap } from '@/stores/chat-filter-store'
import { dlog } from '@/utils/debug-log'
import { readArchivePage } from '@/utils/read-archive-page'
import { recoveryEvent, recoverySpan } from '@/utils/recovery-diagnostics'
import { classifyChatItem, type ChatItemKind } from '@/utils/classify-chat-item'
import {
  baseModelId,
  contextLimitForModel,
  formatContextLimit,
  isSameModelSelection,
  setModelArgsForClaudeSelection,
} from '@/utils/claude-model-presets'
import type { ClaudeMessage, ClaudeToolCall } from '@/types'
import type { Channels } from '@/api/channels'
import { HostAccountManager, type AccountProvider } from '@/components/accounts/HostAccountManager'
import { isToolCall } from '@/types'
import { useFocusEffect, useIsFocused } from '@react-navigation/native'
import type { NativeStackScreenProps } from '@react-navigation/native-stack'

type Props = NativeStackScreenProps<any, 'Claude'>

function fmtRemaining(resetDate: Date): string {
  const diff = resetDate.getTime() - Date.now()
  if (diff <= 0) return 'now'
  const d = Math.floor(diff / 86_400_000)
  const h = Math.floor((diff % 86_400_000) / 3_600_000)
  const m = Math.floor((diff % 3_600_000) / 60_000)
  if (d > 0) return `${d}d${h}h`
  if (h > 0) return `${h}h${m}m`
  return `${m}m`
}

/**
 * One quota window: how much is spent, and how long until it resets.
 *
 * Renders nothing until the host has broadcast a snapshot. There is no way to
 * ask for the current figure — the host polls on its own ~150s cadence and
 * pushes — so a freshly connected phone shows no chip rather than a zero that
 * would read as "plenty left".
 */
function UsageChip({ label, window }: { label: string; window?: UsageWindow | null }) {
  if (!window || window.utilization == null) return null
  const pct = Math.round(window.utilization * 100)
  const reset = window.resetsAt ? new Date(window.resetsAt) : null
  return (
    <Text style={[
      styles.infoText,
      pct >= 80 ? styles.usageHigh : pct >= 50 ? styles.usageWarn : styles.usageOk,
    ]}>
      {label}:{pct}%
      {reset && !Number.isNaN(reset.getTime()) ? ` ↻${fmtRemaining(reset)}` : ''}
    </Text>
  )
}

const PERMISSION_MODES = ['default', 'acceptEdits', 'bypassPermissions', 'planBypass', 'plan'] as const
const PERMISSION_LABELS: Record<string, string> = {
  default: '\u270F Default',
  acceptEdits: '\u270F Auto-edit',
  bypassPermissions: '\u26A0 Bypass',
  planBypass: '\uD83D\uDCCB Plan+',
  plan: '\uD83D\uDCCB Plan',
}

const CLAUDE_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
const CODEX_EFFORT_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh'] as const
const MAX_IMAGES = 5
// ~2 MiB decoded. Larger images go through fs:upload-tmp-* to the host's tmp
// dir instead of riding inline in the agent:send-message frame.
const MAX_INLINE_IMAGE_BASE64_CHARS = 2 * 1398104
// …and the same ceiling again for the frame as a whole. The per-image limit
// alone let five images ride together as a single ~10 MB send-message frame,
// which on a phone uplink occupies the socket for minutes and holds up every
// frame behind it. Past this, the rest go to the host's tmp dir, where they're
// chunked and acked one piece at a time.
const MAX_INLINE_TOTAL_BASE64_CHARS = 2 * 1398104
const INITIAL_LOAD_UI_TIMEOUT_MS = 6_000

function selectedTint(color: string): string {
  if (color === appColors.agentCodex) return 'rgba(16, 163, 127, 0.18)'
  if (color === appColors.info) return 'rgba(59, 130, 246, 0.18)'
  return 'rgba(217, 119, 6, 0.18)'
}

interface SessionSummary {
  sdkSessionId: string
  timestamp: number
  preview: string
  messageCount: number
  customTitle?: string
  firstPrompt?: string
  gitBranch?: string
  createdAt?: number
  summary?: string
}

interface ModelOption {
  value: string
  displayName: string
  description?: string
  /** Pre-formatted context budget ("300k", "1M"), when one can be determined. */
  contextLimit?: string
}

function normalizeModelOptions(raw: unknown): ModelOption[] {
  if (!Array.isArray(raw)) return []

  return raw.flatMap((item): ModelOption[] => {
    if (typeof item === 'string') {
      return [{ value: item, displayName: item }]
    }
    if (!item || typeof item !== 'object') return []

    const record = item as Record<string, unknown>
    const value = typeof record.value === 'string'
      ? record.value
      : typeof record.id === 'string' ? record.id
        : typeof record.name === 'string' ? record.name : null
    if (!value) return []

    // Prefer whatever window the host names for the option; fall back to the
    // budget encoded in the preset id so the list still lines up with the chip
    // on hosts that only send ids.
    const hostWindow = [record.contextWindow, record.contextLimit, record.maxTokens]
      .find(candidate => typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0)

    return [{
      value,
      displayName: typeof record.displayName === 'string' ? record.displayName : value,
      description: typeof record.description === 'string' ? record.description : undefined,
      contextLimit: formatContextLimit((hostWindow as number | undefined) ?? contextLimitForModel(value)) ?? undefined,
    }]
  })
}

function normalizeStringOptions(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap(item => typeof item === 'string' && item.trim() ? [item.trim()] : [])
}

function optionalText(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return undefined
}

function numericValue(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return fallback
}

function normalizeSessionSummaries(raw: unknown): SessionSummary[] {
  if (!Array.isArray(raw)) return []

  return raw.flatMap((item): SessionSummary[] => {
    if (!item || typeof item !== 'object') return []
    const record = item as Record<string, unknown>
    const sdkSessionId = optionalText(record.sdkSessionId ?? record.sessionId ?? record.id)
    if (!sdkSessionId) return []

    const timestamp = numericValue(record.timestamp ?? record.createdAt, Date.now())
    return [{
      sdkSessionId,
      timestamp,
      preview: optionalText(record.preview) ?? '',
      messageCount: numericValue(record.messageCount, 0),
      customTitle: optionalText(record.customTitle),
      firstPrompt: optionalText(record.firstPrompt),
      gitBranch: optionalText(record.gitBranch),
      createdAt: record.createdAt == null ? undefined : numericValue(record.createdAt, timestamp),
      summary: optionalText(record.summary),
    }]
  })
}

interface SessionRead {
  verdict: SessionStateMerge | null
  liveCount: number
  isStreaming: boolean
  exists: boolean
}

export function ClaudeScreen({ route, navigation }: Props) {
  const { t } = useTranslation()
  const sessionId = route.params?.sessionId as string
  const focused = useIsFocused()
  // A live socket is not usable until its selected profile has opened.
  const channels = useConnectionStore(s => s.status === 'connected' &&
    (!s.client?.supportsProfileContext || s.profileStatus === 'ready') ? s.channels : null)
  const connectionStatus = useConnectionStore(s => s.status)
  const checkConnection = useConnectionStore(s => s.checkConnection)
  const session = useClaudeStore(s => s.sessions[sessionId] || EMPTY_SESSION)
  const chatFilters = useChatFilterStore(s => s.getFilter(sessionId))
  const promptSuggestions = useClaudeStore(s => s.promptSuggestions)
  const terminal = useWorkspaceStore(s => s.terminals.find(item => item.id === sessionId))
  const loadStatus = useWorkspaceStore(s => s.loadStatus)

  const profileId = useWorkspaceStore(s => s.activeLocalProfileId)
  const preferenceScope = useConnectionStore(s => agentPreferenceScope(s, profileId))
  // Peeking at hidden content must never create a persisted session override.
  // Scope expansions to this view and filter selection; a restart follows the
  // saved global/session preference again.
  const [expandedHidden, setExpandedHidden] = useState<{
    sessionId: string; scope: string; sdkSessionId: string | undefined; filters: FilterMap; groups: Set<string>
  } | null>(null)
  const expandedGroups = expandedHidden?.sessionId === sessionId &&
    expandedHidden.scope === preferenceScope && expandedHidden.filters === chatFilters &&
    expandedHidden.sdkSessionId === session.meta?.sdkSessionId ? expandedHidden.groups : undefined
  const { inputText, setInputText, attachedImages, setAttachedImages } = useSessionDraft(preferenceScope, sessionId)
  const [loading, setLoading] = useState(true)
  const [permissionMode, setPermissionMode] = useState('bypassPermissions')
  const [effortLevel, setEffortLevel] = useState(() => resolveEffort(session.meta?.effort, session.meta?.effortLevel,
    useAgentPreferencesStore.getState().sessionEffort(preferenceScope, sessionId), terminal?.agentParams?.effortLevel,
    useAgentPreferencesStore.getState().defaultEffort(preferenceScope, terminal?.agentPreset)))
  const [codexSandboxMode, setCodexSandboxMode] = useState('workspace-write')
  const [codexApprovalPolicy, setCodexApprovalPolicy] = useState('on-request')
  const [showFab, setShowFab] = useState(false)
  const [showModelPicker, setShowModelPicker] = useState(false)
  const [showEffortPicker, setShowEffortPicker] = useState(false)
  const [showSandboxPicker, setShowSandboxPicker] = useState(false)
  const [showApprovalPicker, setShowApprovalPicker] = useState(false)
  const [accountManager, setAccountManager] = useState<{ provider: AccountProvider; channels: Channels } | null>(null)
  const [showMoreActions, setShowMoreActions] = useState(false)
  const [creatingSession, setCreatingSession] = useState(false)
  const newSessionInFlight = useRef(false)
  const [stopping, setStopping] = useState(false)
  const interruptRequestRef = useRef<symbol | null>(null)
  const [availableModels, setAvailableModels] = useState<ModelOption[]>([])
  const [supportedEffortOptions, setSupportedEffortOptions] = useState<string[]>([])
  const [supportedSandboxOptions, setSupportedSandboxOptions] = useState<string[]>([])
  const [supportedApprovalOptions, setSupportedApprovalOptions] = useState<string[]>([])
  const [previewImageUri, setPreviewImageUri] = useState<string | null>(null)
  const [historyLoadingInBackground, setHistoryLoadingInBackground] = useState(false)
  // Set when a session's history could not be loaded so the empty view can
  // explain *why* (connection dropped vs. the host no longer has the rollout)
  // instead of the misleading "no messages yet".
  const [loadError, setLoadError] = useState<null | 'connection' | 'missing'>(null)
  useEffect(() => {
    recoveryEvent('chat.view', { sessionId, loading, historyLoadingInBackground, loadError })
  }, [sessionId, loading, historyLoadingInBackground, loadError])
  const [showResumeList, setShowResumeList] = useState(false)
  const [resumeSessions, setResumeSessions] = useState<SessionSummary[]>([])
  const [resumeLoading, setResumeLoading] = useState(false)
  const listRef = useRef<FlatList<ListEntry>>(null)
  const sendInFlightRef = useRef(false)
  const resetRequestRef = useRef<symbol | null>(null)
  const loadSeqRef = useRef(0)
  const loadedSessionKeyRef = useRef<string | null>(null)
  const inFlightSessionKeyRef = useRef<string | null>(null)
  const focusRefreshedRef = useRef(false)
  const isFocusedRef = useRef(false)
  const recoveryInFlightRef = useRef(false)
  const snapshotFlightRef = useRef<{
    channels: NonNullable<typeof channels>
    sessionId: string
    scope: string
    promise: Promise<SessionRead>
  } | null>(null)
  // A reconnect that happens while the user is on another screen still leaves a
  // hole; remember it and repair on the way back rather than pulling a whole
  // transcript for a view nobody is looking at.
  const pendingRecoveryRef = useRef<string | null>(null)
  const agentPreset = terminal?.agentPreset
  const isCodexAgent = agentPreset === 'codex-agent' || agentPreset === 'codex-agent-worktree'
  // Codex sessions burn a different quota than Claude ones; the host polls and
  // broadcasts both, so pick the one this session actually spends.
  const usage = useUsageStore(s => s.byProvider[isCodexAgent ? 'codex' : 'claude'])
  const isClaudeCodeAgent = agentPreset === 'claude-code' || agentPreset === 'claude-code-v2' || agentPreset === 'claude-code-worktree'
  const isOpenAIAgent = agentPreset === 'openai-agent'
  const agentColor = isCodexAgent
    ? appColors.agentCodex
    : isOpenAIAgent ? appColors.info : appColors.agentClaudeCode
  const agentSelectedBg = selectedTint(agentColor)
  const fallbackEffortOptions = useMemo(
    () => isCodexAgent ? [...CODEX_EFFORT_LEVELS] : [...CLAUDE_EFFORT_LEVELS],
    [isCodexAgent],
  )
  const effortOptions = useMemo(
    () => supportedEffortOptions.length > 0 ? supportedEffortOptions : fallbackEffortOptions,
    [fallbackEffortOptions, supportedEffortOptions],
  )
  const sandboxOptions = useMemo(
    () => supportedSandboxOptions.length > 0 ? supportedSandboxOptions : [...CODEX_SANDBOX_MODES],
    [supportedSandboxOptions],
  )
  const approvalOptions = useMemo(
    () => supportedApprovalOptions.length > 0 ? supportedApprovalOptions : [...CODEX_APPROVAL_POLICIES],
    [supportedApprovalOptions],
  )
  const terminalCwd = terminal?.cwd
  const terminalSdkSessionId = terminal?.sdkSessionId
  const terminalModel = terminal?.model
  const terminalWorktreePath = terminal?.worktreePath
  const terminalBranchName = terminal?.branchName
  const terminalSandboxMode = terminal?.agentParams?.sandboxMode
  const terminalApprovalPolicy = terminal?.agentParams?.approvalPolicy
  const insets = useSafeAreaInsets()
  const [keyboardHeight, setKeyboardHeight] = useState(0)
  // Lift the input above the keyboard on both platforms. Android can't rely on
  // windowSoftInputMode=adjustResize here: RN 0.84 enables edge-to-edge by
  // default, which stops the window from resizing for the keyboard, so we apply
  // the measured keyboard height as a bottom margin just like iOS does.
  const keyboardBottomInset = Math.max(0, keyboardHeight)
  const inputAreaPaddingBottom = keyboardHeight > 0
    ? spacing.sm
    : Math.max(insets.bottom, spacing.lg)

  useLayoutEffect(() => {
    navigation.setOptions({
      headerLeft: () => (
        <TouchableOpacity
          style={styles.headerBackButton}
          onPress={() => navigation.goBack()}
        >
          <Text style={styles.headerBackText}>{'\u2190'}</Text>
        </TouchableOpacity>
      ),
      headerRight: () => <ChatFilterButton sessionId={sessionId} />,
      headerTitle: () => <SessionHeaderTitle sessionId={sessionId} />,
    })
  }, [navigation, sessionId])

  useEffect(() => {
    if ((loadStatus === 'ok' || loadStatus === 'empty') && !terminal) {
      useClaudeStore.getState().setActiveSession(null)
      navigation.goBack()
    }
  }, [loadStatus, navigation, terminal])

  useEffect(() => {
    // Note: deliberately not calling Keyboard.scheduleLayoutAnimation here.
    // On the New Architecture (Fabric) LayoutAnimation drives a mount tick that
    // can crash in RCTPerformMountInstructions; we update the inset directly and
    // let the keyboard track without an interpolated layout animation.
    const updateKeyboardInset = (event: KeyboardEvent) => {
      const screenY = event.endCoordinates?.screenY
      const frameHeight = typeof screenY === 'number'
        ? Math.max(0, Dimensions.get('screen').height - screenY)
        : 0
      const fallbackHeight = Math.max(0, event.endCoordinates?.height ?? 0)
      setKeyboardHeight(frameHeight > 0 ? frameHeight : fallbackHeight)
    }

    const resetKeyboardInset = () => {
      setKeyboardHeight(0)
    }

    const subscriptions = Platform.OS === 'ios'
      ? [
          Keyboard.addListener('keyboardWillChangeFrame', updateKeyboardInset),
          Keyboard.addListener('keyboardWillHide', resetKeyboardInset),
        ]
      : [
          Keyboard.addListener('keyboardDidShow', updateKeyboardInset),
          Keyboard.addListener('keyboardDidHide', resetKeyboardInset),
        ]

    return () => {
      subscriptions.forEach(subscription => subscription.remove())
    }
  }, [])

  // The model to (re)start a host session with. The host owns the live value:
  // switching the model here only updates the host's session record, while
  // terminal.model comes from the workspace snapshot that only the desktop
  // rewrites — so resuming with the terminal's copy would push a stale model
  // back and silently undo the switch.
  const resolveSessionModel = useCallback(
    () => useClaudeStore.getState().sessions[sessionId]?.meta?.model ?? terminalModel,
    [sessionId, terminalModel],
  )

  const resolveSessionPermissions = useCallback(() => resolveCodexPermissions(
    useClaudeStore.getState().sessions[sessionId]?.meta,
    { sandboxMode: terminalSandboxMode, approvalPolicy: terminalApprovalPolicy },
  ), [sessionId, terminalSandboxMode, terminalApprovalPolicy])
  // Worktree sessions must declare useWorktree + the host-side worktree path so
  // the host sidecar validates the folder and fails loudly when it is missing
  // instead of silently running in the original checkout.
  const worktreeOptions = useMemo(() => (
    terminalWorktreePath
      ? { useWorktree: true, worktreePath: terminalWorktreePath, worktreeBranch: terminalBranchName }
      : {}
  ), [terminalWorktreePath, terminalBranchName])

  // Shared by the mount load and the reconnect repair. Resuming with different
  // options than the session was opened with rewrites the host's session
  // record, so the two callers must not drift apart.
  const buildResumeOptions = useCallback((model: string | undefined) => {
    const { autoCompactWindow } = setModelArgsForClaudeSelection(model ?? '')
    return {
      agentPreset,
      effort: effortLevel,
      ...(isClaudeCodeAgent ? { permissionMode } : {}),
      ...(autoCompactWindow !== undefined ? { autoCompactWindow } : {}),
      ...resolveSessionPermissions(),
      ...worktreeOptions,
    }
  }, [agentPreset, effortLevel, isClaudeCodeAgent, permissionMode, resolveSessionPermissions, worktreeOptions])

  // Mount, refocus and reconnect can happen on the same render. Share both
  // the request and the store merge, including on hosts without event replay.
  const readSession = useCallback((): Promise<SessionRead> => {
    if (!channels || !terminalCwd) return Promise.reject(new Error('Session unavailable'))
    const scope = useClaudeStore.getState().scopeKey
    const flight = snapshotFlightRef.current
    if (flight?.channels === channels && flight.sessionId === sessionId && flight.scope === scope) return flight.promise
    const checkOwner = () => {
      const conn = useConnectionStore.getState()
      if (snapshotFlightRef.current?.promise !== promise || conn.channels !== channels ||
        conn.status !== 'connected' || (conn.client?.supportsProfileContext && conn.profileStatus !== 'ready') ||
        useClaudeStore.getState().scopeKey !== scope) throw new Error('Session read superseded')
    }
    // Give the app-level replay subscription a chance to attach on reconnect.
    const promise: Promise<SessionRead> = Promise.resolve().then(async () => {
      checkOwner()
      const synced = await refreshSessionReplay(channels.claude, sessionId)
      checkOwner()
      const missing = { exists: false, liveCount: 0, isStreaming: false, verdict: null }
      if (synced || !usesLegacySessionEvents(channels.claude, sessionId)) {
        if (!synced && !sessionReplayHasTranscriptGap(channels.claude, sessionId))
          throw new Error('Session synchronization pending')
        const state = useClaudeStore.getState().sessions[sessionId]
        if (!state || state.runtimeExists === false) return missing
        return { exists: true, liveCount: state.messages.length, isStreaming: state.isStreaming,
          verdict: synced ? 'stitched' : 'kept-local' }
      }
      const state = await channels.claude.getSessionState(sessionId)
      checkOwner()
      if (!state) return missing
      const verdict = useClaudeStore.getState().handleSessionState(sessionId, state)
      if (state.meta) useClaudeStore.getState().handleStatus(sessionId, state.meta)
      return { exists: true, liveCount: state.messages?.length ?? 0, isStreaming: state.isStreaming === true, verdict }
    })
    snapshotFlightRef.current = { channels, sessionId, scope, promise }
    const clear = () => {
      if (snapshotFlightRef.current?.promise === promise) snapshotFlightRef.current = null
    }
    void promise.then(clear, clear)
    return promise
  }, [channels, sessionId, terminalCwd])

  const refreshSessionState = useCallback(async () => {
    try {
      return (await readSession()).verdict
    } catch (error) {
      dlog('CLAUDE_SCREEN', `focus refresh failed: ${error}`)
      return null
    }
  }, [readSession])

  /**
   * Put back what the socket dropped.
   *
   * When replay is unavailable or its cursor expired, the host's bounded
   * snapshot may have no overlap with our cached history. In that case a
   * complete transcript is needed to bridge the gap.
   *
   * `client-resume` is the one channel that re-serves the whole thing: the host
   * reads the SDK's .jsonl off disk and emits `claude:history` unconditionally
   * (claude-history.mjs:187), while `preserveLiveMessages` stops it disturbing a
   * turn that is still running. Note the deliberate absence of the mount path's
   * `resumeSession` fallback — that one tears the session down, which is a fine
   * trade when the alternative is a blank screen but not when we already have
   * most of the conversation and a turn may be in flight.
   */
  const recoverTranscript = useCallback(async (why: string) => {
    if (!channels || !terminalCwd) return false
    if (recoveryInFlightRef.current || inFlightSessionKeyRef.current) {
      dlog('CLAUDE_SCREEN', `transcript recovery (${why}) skipped, a load is already running sessionId=${sessionId}`)
      return false
    }
    // The host's own id wins; ours may predate a compaction that rewrote it.
    const sdkSessionId = useClaudeStore.getState().sessions[sessionId]?.meta?.sdkSessionId || terminalSdkSessionId
    if (!sdkSessionId) {
      dlog('CLAUDE_SCREEN', `transcript recovery (${why}) skipped, no sdkSessionId sessionId=${sessionId}`)
      return false
    }
    recoveryInFlightRef.current = true
    const before = useClaudeStore.getState().sessions[sessionId]?.messages.length ?? 0
    try {
      const model = resolveSessionModel()
      // The transcript itself comes back over claude:history, not in this reply.
      await channels.claude.clientResume(sessionId, sdkSessionId, terminalCwd, model, buildResumeOptions(model))
      const after = useClaudeStore.getState().sessions[sessionId]?.messages.length ?? 0
      dlog('!CLAUDE_SCREEN', `transcript recovery (${why}) sessionId=${sessionId} messages ${before} -> ${after}`)
      return useConnectionStore.getState().channels === channels
    } catch (e) {
      // '!' tag: a failed repair means the user is looking at a conversation
      // that is quietly not the whole conversation, which is worth being able
      // to find in the logs afterwards.
      dlog('!CLAUDE_SCREEN', `transcript recovery (${why}) failed sessionId=${sessionId}: ${e instanceof Error ? e.message : String(e)}`)
      return false
    } finally {
      recoveryInFlightRef.current = false
    }
  }, [channels, sessionId, terminalCwd, terminalSdkSessionId, resolveSessionModel, buildResumeOptions])

  /**
   * Put the host session back after it vanished underneath us.
   *
   * A send against a session the host no longer holds comes back as "session
   * has no cwd" — its sidecar restarted, or the runtime was torn down while the
   * phone was asleep. Re-sending cannot fix that; something has to rebuild the
   * session first, which is exactly what the desktop does at the same point
   * (renderer ClaudeAgentPanel.tsx `recoverMissingSession`). Without it the
   * retry link is a dead button: every tap re-sends into the same hole.
   *
   * stopSession clears whatever phantom record a half-finished start left
   * behind, then client-resume rebuilds from the SDK transcript so the
   * conversation is still there afterwards rather than starting blank.
   */
  const reestablishSession = useCallback(async () => {
    if (!channels || !terminalCwd) throw new Error('no host connection to re-establish the session on')
    await channels.claude.stopSession(sessionId).catch(e => {
      dlog('CLAUDE_SCREEN', `phantom session cleanup failed sessionId=${sessionId}: ${e}`)
    })
    // The mount path's dedupe key would otherwise read as "already loaded" and
    // skip the rebuild the next time this screen mounts.
    loadedSessionKeyRef.current = null
    const model = resolveSessionModel()
    const sdkSessionId = useClaudeStore.getState().sessions[sessionId]?.meta?.sdkSessionId || terminalSdkSessionId
    if (sdkSessionId) {
      await channels.claude.clientResume(sessionId, sdkSessionId, terminalCwd, model, buildResumeOptions(model))
      return
    }
    // Never resumed, so there is no transcript to come back to and a plain
    // start is the whole of the repair.
    await channels.claude.startSession(sessionId, {
      cwd: terminalCwd,
      ...(isClaudeCodeAgent ? { permissionMode } : {}),
      model,
      effort: effortLevel,
      agentPreset,
      ...resolveSessionPermissions(),
      ...worktreeOptions,
    })
  }, [channels, sessionId, terminalCwd, terminalSdkSessionId, resolveSessionModel, buildResumeOptions,
    isClaudeCodeAgent, permissionMode, effortLevel, agentPreset, resolveSessionPermissions,
    worktreeOptions])

  // The retry lives on a message bubble, which has no route back to this
  // screen's session options — so hand the capability to the store instead.
  useEffect(() => registerSessionRecovery(sessionId, reestablishSession), [sessionId, reestablishSession])

  /**
   * Catch up after a reconnect.
   *
   * The snapshot does the work: the host's window carries the same ids the live
   * events did, so `handleSessionState` can splice it over our tail and fill
   * whatever the socket dropped. That covers every gap smaller than the host's
   * 300-message buffer, which is every ordinary disconnect, and it costs one
   * bounded call we were making on refocus anyway.
   *
   * Only when the snapshot shares no id with what we hold is there nothing to
   * anchor to — the host churned past our whole list — and that is the one case
   * worth pulling the entire transcript for. The order is load-bearing: the
   * snapshot has to land *before* the history, because `handleSessionState`
   * treats a short snapshot carrying a compaction summary as authoritative and
   * would re-truncate the transcript the repair just restored.
   */
  const resyncAfterReconnect = useCallback(async (why: string) => {
    if (!channels || useConnectionStore.getState().channels !== channels) return
    const endRecovery = recoverySpan('chat.recover', { sessionId, reason: why })
    try {
      const verdict = await refreshSessionState()
      if (verdict === 'kept-local') {
        dlog('!CLAUDE_SCREEN', `host window shares no id with the local transcript after ${why}; pulling the full transcript`)
        if (!await recoverTranscript(why)) {
          endRecovery('incomplete', { verdict })
          return
        }
      }
      endRecovery(verdict === null ? 'deferred' : 'completed', { verdict })
    } catch (error) {
      endRecovery('error')
      throw error
    }
  }, [channels, refreshSessionState, recoverTranscript, sessionId])

  useEffect(() => {
    const listener = AppState.addEventListener('change', state => {
      if (state !== 'active') snapshotFlightRef.current = null
      if (state === 'active' && isFocusedRef.current && useConnectionStore.getState().channels === channels) {
        void resyncAfterReconnect('return to foreground')
      }
    })
    return () => listener.remove()
  }, [channels, resyncAfterReconnect])

  const archiveRequest = useRef<{ position: object; promise: Promise<number> } | null>(null)
  const [archiveStatus, setArchiveStatus] = useState<'idle' | 'loading' | 'failed'>('idle')
  useLayoutEffect(() => {
    setArchiveStatus('idle')
    return () => {
      snapshotFlightRef.current = null
      archiveRequest.current = null
    }
  }, [readSession])

  const loadOlder = useCallback((): Promise<number> => {
    const { scopeKey, sessions } = useClaudeStore.getState()
    const position = sessions[sessionId]?.archive
    if (!channels || !position || position.before === 0) return Promise.resolve(0)
    if (archiveRequest.current?.position === position) return archiveRequest.current.promise
    const isCurrent = () => {
      const state = useClaudeStore.getState()
      const connection = useConnectionStore.getState()
      return connection.channels === channels && connection.status === 'connected' &&
        (!connection.client?.supportsProfileContext || connection.profileStatus === 'ready') &&
        state.scopeKey === scopeKey && state.sessions[sessionId]?.archive === position &&
        archiveRequest.current?.promise === promise
    }
    setArchiveStatus('loading')
    const promise: Promise<number> = Promise.resolve().then(async () => {
      let failed = false
      try {
        const page = await readArchivePage(channels.claude, sessionId, position, isCurrent)
        if (!page || !isCurrent()) return 0
        useClaudeStore.getState().prependArchive(sessionId,
          page.messages as (ClaudeMessage | ClaudeToolCall)[], page.before, page.total)
        return page.messages.length
      } catch (error) {
        failed = isCurrent()
        dlog('!CLAUDE_SCREEN', `loadArchived error: ${error}`)
        return 0
      } finally {
        if (archiveRequest.current?.promise === promise) {
          archiveRequest.current = null
          setArchiveStatus(failed ? 'failed' : 'idle')
          if (failed) setLoadError('connection')
        }
      }
    })
    archiveRequest.current = { position, promise }
    return promise
  }, [channels, sessionId])

  // Every reconnect is a window we were not listening through, so treat it as a
  // hole until proven otherwise. The mount effect owns the first load.
  const lastRecoveryChannelsRef = useRef(channels)
  useEffect(() => {
    const previous = lastRecoveryChannelsRef.current
    lastRecoveryChannelsRef.current = channels
    if (!channels || previous === channels) return
    if (!focusRefreshedRef.current) return
    const why = 'profile ready after reconnect'
    if (isFocusedRef.current) {
      resyncAfterReconnect(why)
    } else {
      pendingRecoveryRef.current = why
    }
  }, [channels, resyncAfterReconnect])

  // A navigation stack can keep many chats mounted through one reconnect.
  // Only the visible chat owns active-session replay and history reads.
  useEffect(() => {
    if (!focused || !terminalCwd) return
    const store = useClaudeStore.getState()
    store.initSession(sessionId)
    store.setActiveSession(sessionId)
    return () => {
      const current = useClaudeStore.getState()
      if (current.activeSessionId === sessionId) current.setActiveSession(null)
    }
  }, [focused, sessionId, terminalCwd, preferenceScope])

  useFocusEffect(
    useCallback(() => {
      let cancelled = false
      isFocusedRef.current = true

      if (channels && connectionStatus === 'connected') {
        dlog('CLAUDE_SCREEN', `focus health check sessionId=${sessionId}`)
        checkConnection().then(ok => {
          if (!cancelled) {
            dlog(ok ? 'CLAUDE_SCREEN' : '!CLAUDE_SCREEN', `focus health check result=${ok} sessionId=${sessionId}`)
          }
        }).catch(e => {
          dlog('!CLAUDE_SCREEN', `focus health check error sessionId=${sessionId}: ${e}`)
        })

        // Skip the first focus (the mount effect already loads/resumes the
        // session); on later refocuses, re-pull the live state.
        if (focusRefreshedRef.current) {
          // A reconnect we deferred because this screen was in the background:
          // recovery re-pulls the state itself, so don't do both.
          const deferred = pendingRecoveryRef.current
          pendingRecoveryRef.current = null
          if (deferred) {
            resyncAfterReconnect(`${deferred}, deferred to refocus`)
          } else {
            refreshSessionState()
          }
        } else {
          focusRefreshedRef.current = true
        }
      }

      return () => {
        cancelled = true
        isFocusedRef.current = false
      }
    }, [channels, checkConnection, connectionStatus, resyncAfterReconnect, refreshSessionState, sessionId]),
  )

  // Init session in store and load history
  useEffect(() => {
    if (!focused) return
    dlog('CLAUDE_SCREEN', `mount sessionId=${sessionId}`)
    dlog('CLAUDE_SCREEN', `terminal found: ${!!terminalCwd}, sdkSessionId=${terminalSdkSessionId}, agentPreset=${agentPreset}`)

    const seq = ++loadSeqRef.current
    let cancelled = false
    let loadDeadlineTimer: ReturnType<typeof setTimeout> | null = null
    const finishLoading = () => {
      if (!cancelled && seq === loadSeqRef.current) {
        if (loadDeadlineTimer) {
          clearTimeout(loadDeadlineTimer)
          loadDeadlineTimer = null
        }
        setLoading(false)
      }
    }
    const setBackgroundHistoryLoading = (value: boolean) => {
      if (!cancelled && seq === loadSeqRef.current) {
        setHistoryLoadingInBackground(value)
      }
    }
    const reportLoadError = (value: null | 'connection' | 'missing') => {
      if (!cancelled && seq === loadSeqRef.current) {
        setLoadError(value)
      }
    }
    const timedLoadStep = async <T,>(label: string, run: () => Promise<T>): Promise<T> => {
      const startedAt = Date.now()
      const endLoad = recoverySpan('chat.load', { step: label, sessionId })
      dlog('CLAUDE_TIMING', `${label} started`)
      try {
        const result = await run()
        endLoad('completed')
        dlog('CLAUDE_TIMING', `${label} completed in ${Date.now() - startedAt}ms`)
        return result
      } catch (e) {
        endLoad('error')
        dlog('!CLAUDE_TIMING', `${label} failed after ${Date.now() - startedAt}ms: ${e}`)
        throw e
      }
    }

    if (channels && terminalCwd) {
      setLoading(true)
      setBackgroundHistoryLoading(false)
      reportLoadError(null)
      loadDeadlineTimer = setTimeout(() => {
        dlog('CLAUDE_SCREEN', `initial history load still pending after ${INITIAL_LOAD_UI_TIMEOUT_MS}ms; showing session UI`)
        setBackgroundHistoryLoading(true)
        finishLoading()
      }, INITIAL_LOAD_UI_TIMEOUT_MS)
      const buildLoadKey = (sdkSessionIdToResume: string | null) => JSON.stringify({
        sessionId,
        cwd: terminalCwd,
        sdkSessionId: sdkSessionIdToResume,
        model: resolveSessionModel() ?? null,
        agentPreset: agentPreset ?? null,
        ...resolveSessionPermissions(),
      })
      // Always-on load diagnostic (logged even with debug mode off, via the
      // '!' tag) so a "尚無訊息 but history should exist" report can be traced
      // from Settings → Share Debug Logs without a repro session over the wire.
      const diag: Record<string, unknown> = {
        sid: sessionId.slice(0, 8),
        preset: agentPreset ?? null,
        hasSdkId: !!terminalSdkSessionId,
        path: 'none',
      }
      const backfillArchivedHistory = async () => {
        if (cancelled || useClaudeStore.getState().sessions[sessionId]?.messages.length) return
        diag.archived = await loadOlder()
        if (cancelled || useConnectionStore.getState().channels !== channels) throw new Error('Profile selection changed')
        if (diag.archived === 0 && useClaudeStore.getState().sessions[sessionId]?.archive?.before !== 0)
          dlog('CLAUDE_SCREEN', 'Archive unavailable or superseded')
      }
      const loadSessionState = async (
        options?: { archivedFallback?: boolean },
      ): Promise<{ exists: boolean; liveCount: number; isStreaming: boolean }> => {
        // Only a successful missing-runtime response can authorize a start.
        const state = await timedLoadStep(`getSessionState sessionId=${sessionId}`, readSession)
        if (cancelled || useConnectionStore.getState().channels !== channels) throw new Error('Profile selection changed')
        diag.gss = state.exists ? { msgs: state.liveCount, streaming: state.isStreaming, verdict: state.verdict } : 'null'
        if (state.exists && !state.liveCount && options?.archivedFallback !== false) await backfillArchivedHistory()
        return state
      }
      const resumeWithSdkSessionId = async (sdkSessionIdToResume: string) => {
        const loadKey = buildLoadKey(sdkSessionIdToResume)
        if (loadedSessionKeyRef.current === loadKey || inFlightSessionKeyRef.current === loadKey || recoveryInFlightRef.current) {
          dlog('CLAUDE_SCREEN', `skip duplicate history load sdkSessionId=${sdkSessionIdToResume}`)
          return
        }
        dlog('CLAUDE_SCREEN', `resuming session sdkSessionId=${sdkSessionIdToResume}`)
        inFlightSessionKeyRef.current = loadKey
        try {
          const resumeResult = await timedLoadStep(
            `clientResume sessionId=${sessionId} sdkSessionId=${sdkSessionIdToResume}`,
            async () => {
              const resumeModel = resolveSessionModel()
              const resumeOptions = buildResumeOptions(resumeModel)
              try {
                // Opening a session view must not restart it. client-resume
                // re-emits the transcript read-only when the host has it live,
                // and falls back to a real resume when it doesn't.
                return await channels.claude.clientResume(
                  sessionId, sdkSessionIdToResume, terminalCwd, resumeModel, resumeOptions,
                )
              } catch (e) {
                if (cancelled || useConnectionStore.getState().channels !== channels ||
                  !(e instanceof Error) || !isRemoteMethodNotFound(e)) throw e
                // Hosts older than agent:client-resume reject the channel
                // outright. Restarting the session is worse than viewing it,
                // but both beat rendering the conversation blank.
                diag.clientResume = 'unsupported'
                dlog('!CLAUDE_SCREEN', `clientResume unavailable, falling back to resumeSession: ${e}`)
                return await channels.claude.resumeSession(
                  sessionId, sdkSessionIdToResume, terminalCwd, resumeModel, resumeOptions,
                )
              }
            },
          )
          // Capture only the host's resume verdict (ok/stale/alreadyLive); the
          // payload may be large, so don't log it wholesale.
          diag.resume = resumeResult && typeof resumeResult === 'object'
            ? {
                ok: (resumeResult as Record<string, unknown>).ok ?? null,
                stale: (resumeResult as Record<string, unknown>).stale ?? null,
                alreadyLive: (resumeResult as Record<string, unknown>).alreadyLive ?? null,
              }
            : resumeResult ?? null
          // client-resume re-emits the transcript over claude:history, so the
          // archived fallback stays off here or it would clobber that with a
          // stale subset.
          await loadSessionState({ archivedFallback: false })
          // …but if nothing arrived, the archive is the only thing left. A
          // restarting resume against an already-live session answers
          // `alreadyLive` and emits no history, and getSessionState then
          // reports the host's empty in-memory buffer — which is precisely how
          // a session with hundreds of messages rendered blank.
          if ((useClaudeStore.getState().sessions[sessionId]?.messages.length ?? 0) === 0) {
            dlog('!CLAUDE_SCREEN', `resume produced no transcript sdkSessionId=${sdkSessionIdToResume}; falling back to the archive`)
            diag.resumeEmpty = true
            await backfillArchivedHistory()
          }
          loadedSessionKeyRef.current = loadKey
        } finally {
          if (inFlightSessionKeyRef.current === loadKey) {
            inFlightSessionKeyRef.current = null
          }
        }
      }

      const loadHistory = async () => {
        try {
          if (terminalSdkSessionId) {
            const state = await loadSessionState({ archivedFallback: false })
            // Never resume a session with a turn in flight: the host's
            // resumeSession aborts the running query, so merely opening the
            // view would kill the turn. A streaming session is attached by
            // definition — live events flow in without any resume.
            if (state.exists && (state.liveCount > 0 || state.isStreaming)) {
              diag.path = state.liveCount === 0 ? 'sdkId/live-backfill' : 'sdkId/live'
              dlog('CLAUDE_SCREEN', `loaded existing host state; skip resumeSession sdkSessionId=${terminalSdkSessionId} streaming=${state.isStreaming}`)
              // Mid-turn attach with the history archived away: resume is
              // off-limits, so backfill the prior conversation directly.
              if (state.liveCount === 0) await backfillArchivedHistory()
            } else {
              diag.path = 'sdkId/resume'
              dlog('CLAUDE_SCREEN', `no live host messages (liveCount=${state.liveCount}); resuming sdkSessionId=${terminalSdkSessionId}`)
              const hostSdkSessionId = useClaudeStore.getState().sessions[sessionId]?.meta?.sdkSessionId
              await resumeWithSdkSessionId(hostSdkSessionId || terminalSdkSessionId)
            }
          } else {
            dlog('CLAUDE_SCREEN', 'no sdkSessionId, trying getSessionMeta')
            let metaLoaded = false
            let stateLoaded = false
            try {
              const meta = await timedLoadStep(
                `getSessionMeta sessionId=${sessionId}`,
                () => channels.claude.getSessionMeta(sessionId),
              )
              if (cancelled || useConnectionStore.getState().channels !== channels) throw new Error('Profile selection changed')
              if (meta) {
                metaLoaded = true
                useClaudeStore.getState().handleStatus(sessionId, meta)
                if (meta.sdkSessionId) {
                  // Same guard as the sdkSessionId path above: when the host
                  // session is already live (streaming or holding messages),
                  // attach read-only instead of resuming — resume tears down
                  // the running query.
                  const live = await loadSessionState({ archivedFallback: false })
                  if (live.exists && (live.liveCount > 0 || live.isStreaming)) {
                    diag.path = live.liveCount === 0 ? 'meta/live-backfill' : 'meta/live'
                    dlog('CLAUDE_SCREEN', `host session already live; skip resumeSession sdkSessionId=${meta.sdkSessionId} streaming=${live.isStreaming}`)
                    if (live.liveCount === 0) await backfillArchivedHistory()
                  } else {
                    diag.path = 'meta/resume'
                    await resumeWithSdkSessionId(meta.sdkSessionId)
                  }
                  return
                }
              }
            } catch (e) {
              dlog('CLAUDE_SCREEN', `getSessionMeta error: ${e}`)
              if (cancelled || useConnectionStore.getState().channels !== channels ||
                !(e instanceof Error) || !isRemoteMethodNotFound(e)) throw e
            }
            stateLoaded = (await loadSessionState()).exists
            diag.path = metaLoaded ? 'meta/no-sdkId-state' : stateLoaded ? 'state-only' : 'fresh'
            if (!metaLoaded && !stateLoaded) {
              dlog('CLAUDE_SCREEN', 'no existing backend session, starting fresh')
              const loadKey = buildLoadKey(null)
              if (loadedSessionKeyRef.current !== loadKey && inFlightSessionKeyRef.current !== loadKey) {
                inFlightSessionKeyRef.current = loadKey
                try {
                  await timedLoadStep(
                    `startSession sessionId=${sessionId}`,
                    () => channels.claude.startSession(sessionId, {
                      cwd: terminalCwd,
                      ...(isClaudeCodeAgent ? { permissionMode } : {}),
                      model: resolveSessionModel(),
                      effort: effortLevel,
                      agentPreset,
                      ...resolveSessionPermissions(),
                      ...worktreeOptions,
                    }),
                  )
                  loadedSessionKeyRef.current = loadKey
                  // We passed no model, so the host picked its own default.
                  // Pull it back or the session runs on a model the app can't
                  // name — the chip would sit blank until the first result.
                  await loadSessionState({ archivedFallback: false })
                } finally {
                  if (inFlightSessionKeyRef.current === loadKey) {
                    inFlightSessionKeyRef.current = null
                  }
                }
              }
            }
          }
        } catch (e) {
          diag.error = String(e)
          dlog('CLAUDE_SCREEN', `loadHistory error: ${e}`)
          // Tell the empty view why it's empty. "no rollout found" means the
          // host genuinely can't restore this conversation; everything else we
          // see in the wild (Not connected / Disconnected / invoke timeout) is
          // the socket dropping mid-load.
          const msg = String(e).toLowerCase()
          reportLoadError(msg.includes('no rollout') ? 'missing' : 'connection')
        } finally {
          diag.finalMsgs = useClaudeStore.getState().sessions[sessionId]?.messages.length ?? 0
          // '!' tag → always written, even with Debug Mode off, so the user can
          // reproduce once and Settings → Share Debug Logs to pinpoint why a
          // session loaded empty (no sdkSessionId? getSessionState null/empty?
          // resume stale?).
          dlog('!CLAUDE_DIAG', 'session load summary', diag)
          setBackgroundHistoryLoading(false)
          finishLoading()
        }
      }
      loadHistory()
    } else {
      setBackgroundHistoryLoading(false)
      finishLoading()
    }
    return () => {
      cancelled = true
      if (loadDeadlineTimer) {
        clearTimeout(loadDeadlineTimer)
      }
    }
  }, [
    channels,
    focused,
    readSession,
    loadOlder,
    sessionId,
    terminalCwd,
    terminalSdkSessionId,
    resolveSessionModel,
    buildResumeOptions,
    worktreeOptions,
    resolveSessionPermissions,
    agentPreset,
    isClaudeCodeAgent,
    permissionMode,
    effortLevel,
  ])

  // Quota comes from the host's `agent:usage` broadcast (subscribed once in
  // claude-store), not from here. This used to poll agent:get-context-usage and
  // read `fiveHour`/`sevenDay` off the result — but that call returns the
  // session's *context* breakdown and has no such fields, so the two quota
  // chips below were unreachable and the poll was pure traffic every 60s.

  // Sync permission mode from meta
  useEffect(() => {
    setEffortLevel(resolveEffort(session.meta?.effort, session.meta?.effortLevel,
      useAgentPreferencesStore.getState().sessionEffort(preferenceScope, sessionId), terminal?.agentParams?.effortLevel,
      useAgentPreferencesStore.getState().defaultEffort(preferenceScope, terminal?.agentPreset)))
  }, [session.meta?.effortLevel, session.meta?.effort, preferenceScope, sessionId, terminal?.agentParams?.effortLevel, terminal?.agentPreset])

  useEffect(() => {
    if (session.meta?.permissionMode) {
      setPermissionMode(session.meta.permissionMode)
    }
  }, [session.meta?.permissionMode])

  useEffect(() => {
    if (!channels) return
    let cancelled = false
    channels.claude.getSupportedEfforts(sessionId)
      .then(raw => {
        if (!cancelled) setSupportedEffortOptions(normalizeStringOptions(raw))
      })
      .catch(() => {
        if (!cancelled) setSupportedEffortOptions([])
      })

    if (isCodexAgent) {
      channels.claude.getSupportedCodexSandboxModes(sessionId)
        .then(raw => {
          if (!cancelled) setSupportedSandboxOptions(normalizeStringOptions(raw))
        })
        .catch(() => {
          if (!cancelled) setSupportedSandboxOptions([])
        })
      channels.claude.getSupportedCodexApprovalPolicies(sessionId)
        .then(raw => {
          if (!cancelled) setSupportedApprovalOptions(normalizeStringOptions(raw))
        })
        .catch(() => {
          if (!cancelled) setSupportedApprovalOptions([])
        })
    } else {
      setSupportedSandboxOptions([])
      setSupportedApprovalOptions([])
    }

    return () => {
      cancelled = true
    }
  }, [channels, isCodexAgent, sessionId])

  useEffect(() => {
    if (!(effortOptions as readonly string[]).includes(effortLevel)) {
      setEffortLevel(effortOptions[0] ?? 'high')
    }
  }, [effortLevel, effortOptions])

  useEffect(() => {
    if (isCodexAgent && !sandboxOptions.includes(codexSandboxMode)) {
      setCodexSandboxMode(sandboxOptions[0] ?? 'workspace-write')
    }
  }, [codexSandboxMode, isCodexAgent, sandboxOptions])

  useEffect(() => {
    if (isCodexAgent && !approvalOptions.includes(codexApprovalPolicy)) {
      setCodexApprovalPolicy(approvalOptions[0] ?? 'on-request')
    }
  }, [approvalOptions, codexApprovalPolicy, isCodexAgent])

  useEffect(() => {
    const permissions = resolveSessionPermissions()
    setCodexSandboxMode(permissions.codexSandboxMode ?? 'workspace-write')
    setCodexApprovalPolicy(permissions.codexApprovalPolicy ?? 'on-request')
    if (isCodexAgent) recoveryEvent('chat.codex-permissions', { sessionId, ...permissions })
  }, [resolveSessionPermissions, session.meta?.codexSandboxMode, session.meta?.codexApprovalPolicy, isCodexAgent, sessionId])

  const { reload: reloadSession, pending: reloadPending, disabled: reloadDisabled } = useSessionReload(sessionId)
  const supportsSessionReload = isCodexAgent || (isClaudeCodeAgent && agentPreset !== 'claude-code-v2')

  const handleSend = useCallback(async () => {
    if (reloadPending) return
    if (sendInFlightRef.current || interruptRequestRef.current) return
    if ((!inputText.trim() && attachedImages.length === 0) || !channels) return
    sendInFlightRef.current = true
    const text = inputText.trim()

    if (text === '/bat-reload' || text === '/reload') {
      setInputText('')
      try {
        if (supportsSessionReload) await reloadSession()
        else Alert.alert(t('reloadSession.title'), t('reloadSession.unsupported'))
      } finally { sendInFlightRef.current = false }
      return
    }

    // Handle /new command
    if (text === '/new') {
      setInputText('')
      const request = Symbol('reset')
      resetRequestRef.current = request
      const scope = useClaudeStore.getState().scopeKey
      const current = () => resetRequestRef.current === request &&
        useConnectionStore.getState().channels === channels && useClaudeStore.getState().scopeKey === scope
      const endReset = recoverySpan('chat.reset', {
        sessionId,
        previousSdkSessionId: useClaudeStore.getState().sessions[sessionId]?.meta?.sdkSessionId,
      })
      try {
        const result = await channels.claude.resetSession(sessionId)
        if (!current()) { endReset('stale'); return }
        if (result !== true && (!result || typeof result !== 'object' || result.ok !== true)) {
          throw new Error(typeof result === 'object' && result?.error ? result.error : t('claude.errors.resetFailed'))
        }
        // Host reset/status events own the transcript and new SDK identity.
        // Clearing here could erase a new turn received before the RPC ack.
        useChatFilterStore.getState().clearSession(sessionId)
        endReset('completed', {
          sdkSessionId: useClaudeStore.getState().sessions[sessionId]?.meta?.sdkSessionId,
        })
      } catch (error) {
        endReset(current() ? 'error' : 'stale')
        dlog('!CLAUDE_SCREEN', `resetSession failed sid=${sessionId}: ${error}`)
        if (current()) {
          setInputText(draft => draft || text)
          Alert.alert(t('claude.errors.resetFailed'), String(error))
        }
      } finally {
        if (resetRequestRef.current === request) {
          resetRequestRef.current = null
          sendInFlightRef.current = false
        }
      }
      return
    }

    // Handle /resume command
    if (text === '/resume') {
      setInputText('')
      if (!terminal?.cwd) {
        sendInFlightRef.current = false
        return
      }
      setResumeLoading(true)
      setShowResumeList(true)
      try {
        const sessions = isOpenAIAgent
          ? await channels.openai.listSessions(terminal.cwd)
          : await channels.claude.listSessions(terminal.cwd, isCodexAgent ? 'codex' : undefined)
        setResumeSessions(normalizeSessionSummaries(sessions))
      } catch {
        setResumeSessions([])
      } finally {
        setResumeLoading(false)
        sendInFlightRef.current = false
      }
      return
    }

    const images = attachedImages.map(img => img.dataUrl)
    setInputText('')
    setAttachedImages([])

    // Images above ~2 MiB are streamed to the host's tmp dir and referenced
    // by host path (the agent reads them from disk); smaller ones stay inline
    // as data URLs. Upload failures fall back to inline.
    const inlineImages: string[] = []
    const hostPaths: string[] = []
    let inlineChars = 0
    for (const dataUrl of images) {
      const commaIndex = dataUrl.indexOf(',')
      const base64 = commaIndex >= 0 ? dataUrl.slice(commaIndex + 1) : ''
      if (base64.length <= MAX_INLINE_IMAGE_BASE64_CHARS
        && inlineChars + base64.length <= MAX_INLINE_TOTAL_BASE64_CHARS) {
        inlineImages.push(dataUrl)
        inlineChars += base64.length
        continue
      }
      const ext = /^data:image\/png/.test(dataUrl) ? 'png' : 'jpg'
      dlog('CLAUDE_IMAGE', `uploading to host tmp: ${base64.length} base64 chars, ext=${ext}`)
      try {
        hostPaths.push(await channels.fs.uploadToHostTmp(`photo-${Date.now()}.${ext}`, base64))
      } catch (e) {
        dlog('!CLAUDE_IMAGE', `uploadToHostTmp failed, sending inline: ${e}`)
        inlineImages.push(dataUrl)
      }
    }
    if (images.length > 0) {
      dlog('CLAUDE_IMAGE', `sending ${inlineImages.length} inline, ${hostPaths.length} by host path`)
    }

    const messageText = hostPaths.length > 0
      ? [text, ...hostPaths.map(p => `[attached image: ${p}]`)].filter(Boolean).join('\n')
      : text

    const contentParts: string[] = []
    if (text) contentParts.push(text)
    if (images.length > 0) contentParts.push(`[${images.length} image${images.length > 1 ? 's' : ''} attached]`)

    const sendImages = inlineImages.length > 0 ? inlineImages : undefined
    const localId = `user-local-${Date.now()}`
    useClaudeStore.getState().handleMessage(sessionId, {
      id: localId,
      sessionId,
      role: 'user',
      content: contentParts.join('\n'),
      timestamp: Date.now(),
      status: 'sending',
      sendPayload: { messageText, images: sendImages },
    })

    // Delivery, its status and the one-shot repair of a lost host session all
    // live in the store, so the retry link on the bubble runs the same path
    // this does rather than a thinner copy of it.
    useClaudeStore.getState()
      .deliverUserMessage(sessionId, localId, { messageText, images: sendImages })
      .finally(() => {
        sendInFlightRef.current = false
      })
  }, [inputText, attachedImages, channels, sessionId, terminal?.cwd, isOpenAIAgent, isCodexAgent, setInputText, setAttachedImages, reloadPending, reloadSession, supportsSessionReload, t])

  const openResumeList = useCallback(async () => {
    if (!channels || !terminal?.cwd) return
    setResumeLoading(true)
    setShowResumeList(true)
    try {
      const sessions = isOpenAIAgent
        ? await channels.openai.listSessions(terminal.cwd)
        : await channels.claude.listSessions(terminal.cwd, isCodexAgent ? 'codex' : undefined)
      setResumeSessions(normalizeSessionSummaries(sessions))
    } catch (e) {
      dlog('CLAUDE_SCREEN', `listSessions error: ${e}`)
      setResumeSessions([])
    } finally {
      setResumeLoading(false)
    }
  }, [channels, terminal?.cwd, isOpenAIAgent, isCodexAgent])

  useEffect(() => {
    interruptRequestRef.current = null
    setStopping(false)
    return () => {
      interruptRequestRef.current = null
      if (resetRequestRef.current) {
        resetRequestRef.current = null
        sendInFlightRef.current = false
      }
    }
  }, [channels, sessionId])

  const handleStop = useCallback(async () => {
    if (!channels || interruptRequestRef.current || useConnectionStore.getState().channels !== channels) return
    const request = Symbol('interrupt')
    interruptRequestRef.current = request
    setStopping(true)
    const scope = useClaudeStore.getState().scopeKey
    const turnStartedAt = useClaudeStore.getState().sessions[sessionId]?.turnStartedAt
    const current = () => interruptRequestRef.current === request &&
      useConnectionStore.getState().channels === channels && useClaudeStore.getState().scopeKey === scope
    try {
      // stopSession tears down host tracking; abortSession actually interrupts
      // the running turn and retains its conversation, including for Codex.
      const result = await channels.claude.abortSession(sessionId)
      if (!current()) return
      if (result !== true && (!result || typeof result !== 'object' || result.ok !== true)) {
        throw new Error(typeof result === 'object' && result?.error ? result.error : t('claude.errors.stopFailed'))
      }
      const state = useClaudeStore.getState()
      const activeTurn = state.sessions[sessionId]?.turnStartedAt
      // Another device may already have started a new turn before this ack.
      if (activeTurn == null || activeTurn === turnStartedAt) state.handleInterruptConfirmed(sessionId)
    } catch (error) {
      if (current()) Alert.alert(t('claude.errors.stopFailed'), String(error))
    } finally {
      if (interruptRequestRef.current === request) {
        interruptRequestRef.current = null
        setStopping(false)
      }
    }
  }, [channels, sessionId, t])

  const handleNewSession = useCallback(async () => {
    if (!terminal?.workspaceId || newSessionInFlight.current || !channels) return
    newSessionInFlight.current = true
    setCreatingSession(true)
    try {
      const created = await useWorkspaceStore.getState().requestAddSession(terminal.workspaceId, terminal.agentPreset)
      if (useConnectionStore.getState().channels !== channels) return
      navigation.push('Claude', { sessionId: created.id })
    } catch (error) { Alert.alert(t('workspaceDetail.alerts.addSessionFailed'), String(error)) }
    finally { newSessionInFlight.current = false; setCreatingSession(false) }
  }, [terminal, channels, navigation, t])

  const handlePermissionCycle = useCallback(async () => {
    if (!channels) return
    const idx = PERMISSION_MODES.indexOf(permissionMode as typeof PERMISSION_MODES[number])
    const next = PERMISSION_MODES[(idx + 1) % PERMISSION_MODES.length]
    try {
      await channels.claude.setPermissionMode(sessionId, next)
      setPermissionMode(next)
    } catch (e) {
      Alert.alert(t('claude.errors.switchPermissionFailed'), String(e))
    }
  }, [channels, sessionId, permissionMode, t])

  const handleEffortSelect = useCallback(async (effort: string) => {
    if (!channels) return
    setShowEffortPicker(false)
    try {
      const result = await channels.claude.setEffort(sessionId, effort)
      if (result === false) throw new Error(t('claude.errors.switchEffortFailed'))
      if (useConnectionStore.getState().channels !== channels) return
      useAgentPreferencesStore.getState().remember(preferenceScope, sessionId, agentPreset, effort)
      setEffortLevel(effort)
      const meta = useClaudeStore.getState().sessions[sessionId]?.meta
      if (meta) useClaudeStore.getState().handleStatus(sessionId, { ...meta, effort })
    } catch (e) {
      Alert.alert(t('claude.errors.switchEffortFailed'), String(e))
    }
  }, [channels, sessionId, preferenceScope, agentPreset, t])

  const handleCodexSandboxSelect = useCallback(async (mode: string) => {
    if (!channels) return
    setShowSandboxPicker(false)
    const scope = useClaudeStore.getState().scopeKey
    const before = useClaudeStore.getState().sessions[sessionId]?.meta
    try {
      const result = await channels.claude.setCodexSandboxMode(sessionId, mode)
      if (result === false) throw new Error(t('claude.errors.switchSandboxFailed'))
      if (useConnectionStore.getState().channels !== channels || useClaudeStore.getState().scopeKey !== scope) return
      const current = useClaudeStore.getState().sessions[sessionId]?.meta
      // A reset or a newer host setting supersedes this acknowledgement.
      if ((before && !current) || current?.codexSandboxMode !== before?.codexSandboxMode) return
      useClaudeStore.getState().handleSessionState(sessionId, { codexSandboxMode: mode })
    } catch (e) {
      if (useConnectionStore.getState().channels === channels && useClaudeStore.getState().scopeKey === scope)
        Alert.alert(t('claude.errors.switchSandboxFailed'), String(e))
    }
  }, [channels, sessionId, t])

  const handleCodexApprovalSelect = useCallback(async (policy: string) => {
    if (!channels) return
    setShowApprovalPicker(false)
    const scope = useClaudeStore.getState().scopeKey
    const before = useClaudeStore.getState().sessions[sessionId]?.meta
    try {
      const result = await channels.claude.setCodexApprovalPolicy(sessionId, policy)
      if (result === false) throw new Error(t('claude.errors.switchApprovalFailed'))
      if (useConnectionStore.getState().channels !== channels || useClaudeStore.getState().scopeKey !== scope) return
      const current = useClaudeStore.getState().sessions[sessionId]?.meta
      // A reset or a newer host setting supersedes this acknowledgement.
      if ((before && !current) || current?.codexApprovalPolicy !== before?.codexApprovalPolicy) return
      useClaudeStore.getState().handleSessionState(sessionId, { codexApprovalPolicy: policy })
    } catch (e) {
      if (useConnectionStore.getState().channels === channels && useClaudeStore.getState().scopeKey === scope)
        Alert.alert(t('claude.errors.switchApprovalFailed'), String(e))
    }
  }, [channels, sessionId, t])

  const handleCompact = useCallback(async () => {
    if (!channels) return
    await channels.openai.compactNow(sessionId)
  }, [channels, sessionId])

  // Run an action that itself opens a modal or an Alert from inside the
  // overflow sheet. iOS refuses to present a second modal while the first is
  // still dismissing — it lands on a dead screen with no picker — so let the
  // sheet's fade commit before handing over.
  const runFromMoreActions = useCallback((action: () => void) => {
    setShowMoreActions(false)
    setTimeout(action, 250)
  }, [])

  const handleModelPress = useCallback(async () => {
    if (!channels) return
    try {
      const models = await channels.claude.getSupportedModels(sessionId)
      setAvailableModels(normalizeModelOptions(models))
      setShowModelPicker(true)
    } catch (e) {
      console.warn('[Claude] getSupportedModels error:', e)
      Alert.alert(t('claude.errors.loadModelsFailed'), String(e))
    }
  }, [channels, sessionId, t])

  const handleModelSelect = useCallback(async (model: ModelOption) => {
    if (!channels) return
    setShowModelPicker(false)
    try {
      const { model: resolvedModel, autoCompactWindow } = setModelArgsForClaudeSelection(model.value)
      await channels.claude.setModel(sessionId, resolvedModel, autoCompactWindow)
      // The host acks setModel but broadcasts no status event for it, so
      // re-pull the state or the chip keeps showing the previous model and the
      // switch looks like it did nothing.
      await refreshSessionState()
    } catch (e) {
      console.warn('[Claude] setModel error:', e)
      Alert.alert(t('claude.errors.switchModelFailed'), String(e))
    }
  }, [channels, refreshSessionState, sessionId, t])

  const handleFork = useCallback(async () => {
    if (!channels) return
    try {
      await channels.claude.forkSession(sessionId)
      useChatFilterStore.getState().clearSession(sessionId)
    } catch (e) {
      console.warn('[Claude] fork error:', e)
    }
  }, [channels, sessionId])

  const handleResumeSelect = useCallback(async (sdkSessionId: string) => {
    if (!channels || !terminal) return
    setShowResumeList(false)
    setResumeSessions([])
    setHistoryLoadingInBackground(true)
    try {
      const resumeModel = resolveSessionModel()
      const { autoCompactWindow: resumeCompactWindow } = setModelArgsForClaudeSelection(resumeModel ?? '')
      await channels.claude.resumeSession(sessionId, sdkSessionId, terminal.cwd, resumeModel, {
        agentPreset,
        ...(isClaudeCodeAgent ? { permissionMode } : {}),
        effort: effortLevel,
        ...(resumeCompactWindow !== undefined ? { autoCompactWindow: resumeCompactWindow } : {}),
        codexSandboxMode,
        codexApprovalPolicy,
        ...(terminal.worktreePath
          ? { useWorktree: true, worktreePath: terminal.worktreePath, worktreeBranch: terminal.branchName }
          : {}),
      })
      useChatFilterStore.getState().clearSession(sessionId)
    } catch (e) {
      setHistoryLoadingInBackground(false)
      Alert.alert(t('claude.errors.resumeSessionFailed'), String(e))
      return
    }
    try {
      // resumeSession pushes the full conversation via claude:history. Only refresh
      // meta/status from getSessionState here; do NOT fall back to loadArchived, which
      // returns a stale newest-N subset that would clobber the freshly-pushed history.
      const state = await channels.claude.getSessionState(sessionId)
      const stateMessageCount = Array.isArray(state?.messages) ? state.messages.length : 0
      dlog('CLAUDE_SCREEN', `resumeSelect getSessionState messages=${stateMessageCount} sdkSessionId=${sdkSessionId}`)
      if (state) {
        useClaudeStore.getState().handleSessionState(sessionId, state)
        if (state.meta) {
          useClaudeStore.getState().handleStatus(sessionId, state.meta)
        }
      }
    } catch (e) {
      dlog('CLAUDE_SCREEN', `resumeSelect getSessionState error: ${e}`)
    } finally {
      setHistoryLoadingInBackground(false)
    }
  }, [channels, sessionId, terminal, agentPreset, isClaudeCodeAgent, permissionMode, effortLevel, codexSandboxMode, codexApprovalPolicy, resolveSessionModel, t])

  const handleUpload = useCallback(() => {
    if (attachedImages.length >= MAX_IMAGES) {
      Alert.alert(t('claude.errors.imageLimitTitle'), t('claude.errors.imageLimitMessage', { max: MAX_IMAGES }))
      return
    }
    const slots = MAX_IMAGES - attachedImages.length
    dlog('CLAUDE_IMAGE', `launchImageLibrary slots=${slots}`)
    try {
      launchImageLibrary(
        {
          mediaType: 'photo',
          selectionLimit: slots,
          includeBase64: true,
          quality: 0.8,
          maxWidth: 2048,
          maxHeight: 2048,
        },
        (response) => {
          // Every branch below used to be a silent `return`, so a photo the
          // picker couldn't encode was indistinguishable from the button doing
          // nothing. Each one now says which case it was — and if none of them
          // logs at all, the native callback never fired, which is its own answer.
          if (response.didCancel) {
            dlog('CLAUDE_IMAGE', 'picker cancelled')
            return
          }
          if (response.errorCode) {
            dlog('!CLAUDE_IMAGE', `picker error ${response.errorCode}: ${response.errorMessage ?? ''}`)
            Alert.alert(t('claude.errors.imagePickFailedTitle'), response.errorMessage || response.errorCode)
            return
          }
          const assets = response.assets ?? []
          dlog('CLAUDE_IMAGE', `picker returned ${assets.length} asset(s)`, assets.map(a => ({
            type: a.type,
            fileSize: a.fileSize,
            uri: !!a.uri,
            base64Chars: a.base64?.length ?? 0,
          })))
          const newImages = assets
            .filter(a => a.base64 && a.uri)
            .map(a => ({
              uri: a.uri!,
              dataUrl: `data:${a.type || 'image/jpeg'};base64,${a.base64}`,
            }))
          if (newImages.length === 0) {
            // Assets came back with no bytes: the native side read the picked
            // content:// uri but failed to encode it. Silently attaching nothing
            // is what made this look like the picker was broken.
            if (assets.length > 0) {
              dlog('!CLAUDE_IMAGE', `picker returned ${assets.length} asset(s) with no usable base64`)
              Alert.alert(t('claude.errors.imagePickFailedTitle'), t('claude.errors.imageDecodeFailedMessage'))
            }
            return
          }
          setAttachedImages(prev => [...prev, ...newImages].slice(0, MAX_IMAGES))
        },
      )
    } catch (e) {
      dlog('!CLAUDE_IMAGE', `launchImageLibrary threw: ${e}`)
      Alert.alert(t('claude.errors.rebuildRequiredTitle'), t('claude.errors.rebuildRequiredMessage'))
    }
  }, [attachedImages.length, setAttachedImages, t])

  const removeImage = useCallback((index: number) => {
    setAttachedImages(prev => prev.filter((_, i) => i !== index))
  }, [setAttachedImages])

  const kindCounts = useMemo(() => {
    const counts: Record<ChatItemKind, number> = { you: 0, message: 0, tool: 0, thinking: 0 }
    for (const item of session.messages) {
      const kind = classifyChatItem(item)
      if (kind) counts[kind]++
    }
    return counts
  }, [session.messages])

  const filteredEntries = useMemo(
    () => filterChatEntries(session.messages, chatFilters, expandedGroups),
    [chatFilters, session.messages, expandedGroups],
  )

  const renderItem = useCallback(({ item }: { item: ListEntry }) => {
    if (item.kind === 'placeholder') {
      return (
        <HiddenBlocksPlaceholder
          counts={item.counts}
          onPress={() => {
            setExpandedHidden({ sessionId, scope: preferenceScope, sdkSessionId: session.meta?.sdkSessionId,
              filters: chatFilters, groups: new Set([...(expandedGroups ?? []), item.id]) })
          }}
        />
      )
    }
    const row = isToolCall(item.data)
      ? <ToolCallCard tool={item.data} cwd={terminalCwd} />
      : <MessageBubble message={item.data} cwd={terminalCwd} />
    const cursor = item.data.remoteDetail
    return cursor ? <View>{row}<RemoteHistoryDetail sessionId={sessionId} cursor={cursor}
      key={cursor.key + '/' + cursor.index} /></View> : row
  }, [sessionId, preferenceScope, session.meta?.sdkSessionId, chatFilters, expandedGroups, terminalCwd])

  const showStreaming = session.isStreaming && (session.streamingText || session.streamingThinking)

  // A turn is interruptible for its whole span — request sent / tool running /
  // thinking / responding — not only while text streams. Mirror RuntimeStatusBar's
  // "active" so the Stop button is available the entire time the bar shows Working.
  const turnActive = session.isStreaming || session.turnStartedAt != null || !!session.meta?.runtimeStatus

  // Inverted FlatList: data is reversed so newest = index 0 = visible at bottom
  const invertedItems = useMemo(() => [...filteredEntries].reverse(), [filteredEntries])

  const handleScrollToBottomPress = useCallback(() => {
    setShowFab(false)
    // In inverted list, "bottom" is offset 0
    listRef.current?.scrollToOffset({ offset: 0, animated: false })
  }, [])

  const handleScroll = useCallback((e: any) => {
    const { contentOffset } = e.nativeEvent
    // In inverted list, "at bottom" means near offset 0
    const atBottom = contentOffset.y < 80
    setShowFab(!atBottom)
  }, [])

  const modeColor = permissionMode === 'bypassPermissions' || permissionMode === 'planBypass'
    ? appColors.error : appColors.textSecondary

  const currentSdkSessionId = session.meta?.sdkSessionId ?? terminal?.sdkSessionId
  const sdkSessionShort = currentSdkSessionId ? currentSdkSessionId.slice(0, 8) : null

  // The host owns the model; fall back to the session's persisted model so the
  // chip — and with it the only way into the picker — stays reachable before
  // the host has reported one.
  const currentModel = session.meta?.model ?? terminalModel ?? null

  // Context budget for the running model. The host's contextWindow wins — it
  // knows the real window for a bare model id — but a ":1m"/":auto-compact-300k"
  // preset carries its own budget, and picking one sends the *base* model to the
  // host, so without the preset fallback the number on screen would silently
  // drop back to the base model's window.
  //
  // Auto-compact caps it. A turn never gets more than the compact threshold, so
  // that is the budget worth showing: opus-5 reports a 1m contextWindow while a
  // 300k preset is what actually governs the session, and showing 1m for a
  // session configured to 300k is off by a factor of three. Matches the
  // desktop statusline, which takes the same min.
  const hostWindow = (session.meta?.contextWindow ?? 0) > 0
    ? session.meta!.contextWindow
    : contextLimitForModel(currentModel)
  const compactWindow = session.meta?.autoCompactWindow
  const contextLimit = formatContextLimit(
    hostWindow != null && compactWindow != null && compactWindow > 0
      ? Math.min(compactWindow, hostWindow)
      : hostWindow,
  )

  // Everything the controls row no longer shows. Built inline rather than
  // memoised: it is rebuilt only when the sheet re-renders, and a dependency
  // array over five handlers is a staler thing to maintain than the array.
  const moreActions: { key: string; label: string; value?: string; disabled?: boolean; onPress: () => void }[] = [
    { key: 'fork', label: t('claude.modal.actionFork'), onPress: handleFork },
  ]
  if (supportsSessionReload) {
    moreActions.push({ key: 'reload', label: t(reloadPending ? 'reloadSession.pending' : 'reloadSession.title'),
      disabled: reloadDisabled, onPress: reloadSession })
  }
  if (isOpenAIAgent) {
    moreActions.push({ key: 'compact', label: t('claude.modal.actionCompact'), onPress: handleCompact })
  }
  if (isCodexAgent) {
    moreActions.push(
      { key: 'sandbox', label: t('claude.modal.actionSandbox'), value: codexSandboxMode, onPress: () => setShowSandboxPicker(true) },
      { key: 'approval', label: t('claude.modal.actionApproval'), value: codexApprovalPolicy, onPress: () => setShowApprovalPicker(true) },
    )
  }
  if (isCodexAgent || isClaudeCodeAgent) {
    moreActions.push({ key: 'account', label: t('accounts.manage'), disabled: !channels || connectionStatus !== 'connected',
      onPress: () => { if (channels) setAccountManager({ provider: isCodexAgent ? 'codex' : 'claude', channels }) } })
  }

  return (
    <MessageSelectionProvider>
    <View style={styles.container}>
      <SessionContextBar
        workspaceId={terminal?.workspaceId}
        detail={terminal?.cwd}
        right={<TouchableOpacity testID="chat-new-session" accessibilityRole="button" disabled={creatingSession || connectionStatus !== 'connected'} onPress={handleNewSession}>
          <Text style={{ color: agentColor, padding: spacing.sm }}>{creatingSession ? '…' : t('workspaceDetail.button.add')}</Text>
        </TouchableOpacity>}
      />
      <SessionWorkspaceTabs sessionId={sessionId} cwd={terminalCwd}>
      <ChatFilterStrip sessionId={sessionId} counts={kindCounts} />
      {session.remoteHistoryUnavailable && <Text accessibilityRole="alert"
        style={{ color: appColors.warning, padding: spacing.sm }}>{t('toolCall.remoteHistoryUnavailable')}</Text>}
      {/* Message list */}
      <View style={styles.listContainer}>
        {loading && invertedItems.length === 0 && !showStreaming ? (
          <View style={styles.loadingContainer}>
            <ActivityIndicator size="large" color={agentColor} />
            <Text style={styles.loadingText}>{t('claude.loading.session')}</Text>
          </View>
        ) : invertedItems.length === 0 && !showStreaming ? (
          <View style={styles.emptyContainer}>
            <Text style={[styles.emptyIcon, { color: loadError ? appColors.error : agentColor }]}>
              {loadError ? '\u26A0' : isCodexAgent ? '\u2B21' : '\u2726'}
            </Text>
            <Text style={styles.emptyText}>
              {loadError === 'connection'
                ? t('claude.empty.loadFailed')
                : loadError === 'missing'
                  ? t('claude.empty.historyUnavailable')
                  : historyLoadingInBackground
                    ? t('claude.empty.syncingHistory')
                    : t('claude.empty.noMessages')}
            </Text>
            <Text style={styles.emptySubtext}>
              {loadError === 'connection'
                ? t('claude.empty.loadFailedHint')
                : loadError === 'missing'
                  ? t('claude.empty.historyUnavailableHint')
                  : historyLoadingInBackground
                    ? t('claude.empty.historyLoadingBackground')
                    : t('claude.empty.startConversation')}
            </Text>
          </View>
        ) : (
          <ChatFilePreviewProvider key={`${preferenceScope}:${sessionId}`}>
          <ChatHistoryList
            listRef={listRef}
            data={invertedItems}
            renderItem={renderItem}
            contentContainerStyle={styles.listContent}
            keyExtractor={(entry) => entry.kind === 'placeholder' ? entry.id : entry.data.id}
            onScroll={handleScroll}
            ListFooterComponent={channels && session.archive && session.archive.before !== 0 && invertedItems.length > 0 ? (
              <TouchableOpacity testID="chat-load-older" accessibilityRole="button"
                disabled={archiveStatus === 'loading'} onPress={loadOlder} style={styles.loadOlder}>
                <Text style={{ color: agentColor }}>
                  {archiveStatus === 'loading' ? t('claude.loading.session')
                    : archiveStatus === 'failed' ? t('claude.loading.retryOlder') : t('claude.loading.older')}
                </Text>
              </TouchableOpacity>
            ) : null}
            streamingContent={showStreaming ? (
              <StreamingText text={session.streamingText} thinking={session.streamingThinking} cwd={terminalCwd} />
            ) : null}
          />
          </ChatFilePreviewProvider>
        )}
        {/* Scroll to bottom FAB */}
        {showFab && invertedItems.length > 0 && (
          <TouchableOpacity style={[styles.scrollFab, { backgroundColor: agentColor }]} onPress={handleScrollToBottomPress} activeOpacity={0.8}>
            <Text style={styles.scrollFabText}>{'\u2193'}</Text>
          </TouchableOpacity>
        )}
      </View>

      {/* Input area */}
      <View
        style={[
          styles.inputArea,
          {
            marginBottom: keyboardBottomInset,
            paddingBottom: inputAreaPaddingBottom,
          },
        ]}
      >
        {/* Host-side turn status: working / thinking / responding / waiting,
            spanning the whole turn with an elapsed counter. */}
        <RuntimeStatusBar
          runtimeStatus={session.meta?.runtimeStatus ?? null}
          runtimeSince={session.runtimeStatusSince}
          turnStartedAt={session.turnStartedAt}
          responding={!!session.streamingText}
          thinking={!!session.streamingThinking}
        />

        {/* Prompt suggestions */}
        {promptSuggestions.length > 0 && !session.isStreaming && (
          <View style={styles.suggestions}>
            {promptSuggestions.map((s, i) => (
              <TouchableOpacity
                key={i}
                style={styles.suggestionChip}
                onPress={() => setInputText(s)}
              >
                <Text style={styles.suggestionLabel}>{t('claude.suggestion.label')}</Text>
                <Text style={styles.suggestionText} numberOfLines={1}>{s}</Text>
              </TouchableOpacity>
            ))}
          </View>
        )}

        {/* Attached images thumbnails */}
        {attachedImages.length > 0 && (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.thumbStrip} contentContainerStyle={styles.thumbStripContent}>
            {attachedImages.map((img, i) => (
              <View key={i} style={styles.thumbWrap}>
                <TouchableOpacity activeOpacity={0.8} onPress={() => setPreviewImageUri(img.uri)}>
                  <Image source={{ uri: img.uri }} style={styles.thumbImage} />
                </TouchableOpacity>
                <TouchableOpacity style={styles.thumbRemove} onPress={() => removeImage(i)}>
                  <Text style={styles.thumbRemoveText}>{'\u2715'}</Text>
                </TouchableOpacity>
              </View>
            ))}
          </ScrollView>
        )}

        {/* Input row */}
        <View style={styles.inputBar}>
          {/* Attach lives here, not in the controls row. As the 6th-to-9th chip
              in a horizontal scroller it was a ~26x18 target that scrolled off
              screen entirely on a narrow phone — the reason nobody could find
              it was position as much as size. */}
          <TouchableOpacity
            style={[styles.attachButton, attachedImages.length > 0 && { borderColor: agentColor }]}
            onPress={handleUpload}
            accessibilityRole="button"
            accessibilityLabel={t('claude.controls.attach')}
          >
            <Text style={styles.attachIcon}>{'\uD83D\uDCCE'}</Text>
            {attachedImages.length > 0 && (
              <View style={[styles.attachBadge, { backgroundColor: agentColor }]}>
                <Text style={styles.attachBadgeText}>{attachedImages.length}</Text>
              </View>
            )}
          </TouchableOpacity>
          <TextInput
            style={styles.input}
            value={inputText}
            onChangeText={setInputText}
            placeholder={isCodexAgent ? t('claude.input.placeholderCodex') : t('claude.input.placeholderClaude')}
            placeholderTextColor={appColors.textMuted}
            multiline
            maxLength={100000}
            returnKeyType="send"
            onSubmitEditing={handleSend}
            blurOnSubmit={false}
          />
          <TouchableOpacity
            style={[styles.sendButton, { backgroundColor: agentColor }, (stopping || reloadPending || (!inputText.trim() && attachedImages.length === 0)) && styles.sendDisabled]}
            onPress={handleSend}
            disabled={stopping || reloadPending || (!inputText.trim() && attachedImages.length === 0)}
            accessibilityRole="button"
            accessibilityLabel={t('claude.controls.send')}
          >
            <Text style={styles.sendText}>{'\u2191'}</Text>
          </TouchableOpacity>
        </View>

        {/* Controls row: only the settings that get changed mid-task, at a size
            that can actually be read. Everything rarer sits behind the overflow
            button, which is pinned OUTSIDE the scroller — a control parked at
            the end of a scrolling row is one most people never see. */}
        <View style={styles.controlsRow}>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={styles.controlsScroll}
            contentContainerStyle={styles.controlsContent}
          >
            {/* First, so the one control that may be needed urgently is already
                in view when the row sits at its scroll origin. */}
            {(turnActive || stopping) && (
              <TouchableOpacity
                testID="chat-interrupt"
                accessibilityRole="button"
                accessibilityLabel={t('claude.controls.stop')}
                accessibilityState={{ disabled: stopping || !channels, busy: stopping }}
                disabled={stopping || !channels}
                style={[styles.chip, { backgroundColor: appColors.error, borderColor: appColors.error }, stopping && styles.sendDisabled]}
                onPress={handleStop}
              >
                <Text style={[styles.chipText, styles.chipTextOnFill]}>
                  {t(stopping ? 'claude.controls.stopping' : 'claude.controls.stop')}
                </Text>
              </TouchableOpacity>
            )}

            {isClaudeCodeAgent && (
              <TouchableOpacity style={styles.chip} onPress={handlePermissionCycle}>
                <Text style={[styles.chipTextStrong, { color: modeColor }]}>
                  {PERMISSION_LABELS[permissionMode] || permissionMode}
                </Text>
              </TouchableOpacity>
            )}

            <TouchableOpacity style={styles.chip} onPress={handleModelPress}>
              {/* Base id only: the preset suffix names the same window the
                  budget beside it already spells out. */}
              <Text style={styles.chipTextStrong}>
                {baseModelId(currentModel) ?? t('claude.controls.model')}
              </Text>
              {contextLimit ? <Text style={styles.chipSubText}>{contextLimit}</Text> : null}
            </TouchableOpacity>

            {(isClaudeCodeAgent || isCodexAgent) && (
              <FastModeControl sessionId={sessionId} disabled={loading} />
            )}

            <TouchableOpacity style={styles.chip} onPress={() => setShowEffortPicker(true)}>
              <Text style={styles.chipText}>
                {isCodexAgent
                  ? t('claude.controls.thinking', { value: effortLevel })
                  : t('claude.controls.effort', { value: effortLevel })}
              </Text>
            </TouchableOpacity>
          </ScrollView>

          <TouchableOpacity
            style={styles.overflowButton}
            onPress={() => setShowMoreActions(true)}
            accessibilityRole="button"
            accessibilityLabel={t('claude.controls.more')}
          >
            <Text style={styles.overflowIcon}>{'\u22EF'}</Text>
          </TouchableOpacity>
        </View>

        {/* Status + usage info row.
            Quota leads: it is the one thing here that can't be found out any
            other way from a phone, and the reset clock is the half that decides
            whether to keep going or stop. The folder used to trail this row and
            was already spelled out by SessionContextBar at the top of the same
            screen — two copies of the least actionable field. */}
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.infoScroll} contentContainerStyle={styles.infoContent}>
          <UsageChip label="5h" window={usage?.fiveHour} />
          <UsageChip label="7d" window={usage?.sevenDay} />
          {/* Meta now exists as soon as the host reports a model, so gate on
              the counter itself — a session that has never run isn't $0.0000. */}
          {(session.meta?.totalCost ?? 0) > 0 && (
            <Text style={styles.infoText}>${session.meta!.totalCost.toFixed(4)}</Text>
          )}
          {session.meta && session.meta.inputTokens > 0 && (
            <Text style={styles.infoText}>
              {Math.round((session.meta.inputTokens + session.meta.outputTokens) / 1000)}k tok
            </Text>
          )}
          {/* Always reachable: a session that has never run has no sdkSessionId,
              and gating on it left past conversations with no entry point at
              all short of typing /resume. */}
          <TouchableOpacity style={styles.infoChip} onPress={openResumeList}>
            <Text style={[styles.infoText, styles.infoTextClickable]}>
              {sdkSessionShort ? `sid:${sdkSessionShort}` : t('claude.controls.history')}
            </Text>
          </TouchableOpacity>
        </ScrollView>
      </View>

      </SessionWorkspaceTabs>
      {/* Model picker modal */}
      <Modal visible={showModelPicker} transparent animationType="fade" onRequestClose={() => setShowModelPicker(false)}>
        <TouchableOpacity style={styles.modalOverlay} activeOpacity={1} onPress={() => setShowModelPicker(false)}>
          <View style={styles.modalContent}>
            <Text style={styles.modalTitle}>{t('claude.modal.selectModel')}</Text>
            <FlatList
              data={availableModels}
              keyExtractor={(item) => item.value}
              renderItem={({ item }) => {
                const selected = isSameModelSelection(item.value, currentModel)
                return (
                  <TouchableOpacity
                    style={[styles.modelItem, selected && { backgroundColor: agentSelectedBg }]}
                    onPress={() => handleModelSelect(item)}
                  >
                    <View style={styles.modelLabelWrap}>
                      <Text style={[styles.modelItemText, selected && { color: agentColor }]}>
                        {item.displayName}
                        {item.contextLimit ? (
                          <Text style={styles.modelContextText}>{` · ${item.contextLimit}`}</Text>
                        ) : null}
                      </Text>
                      <Text style={styles.modelValueText}>{item.value}</Text>
                      {item.description ? (
                        <Text style={styles.modelDescriptionText}>{item.description}</Text>
                      ) : null}
                    </View>
                    {selected && (
                      <Text style={[styles.modelCheck, { color: agentColor }]}>{'\u2713'}</Text>
                    )}
                  </TouchableOpacity>
                )
              }}
            />
          </View>
        </TouchableOpacity>
      </Modal>

      {/* Overflow sheet: the controls that are set once and then left alone */}
      <Modal visible={showMoreActions} transparent animationType="fade" onRequestClose={() => setShowMoreActions(false)}>
        <TouchableOpacity style={styles.modalOverlay} activeOpacity={1} onPress={() => setShowMoreActions(false)}>
          <View style={styles.modalContent}>
            <Text style={styles.modalTitle}>{t('claude.modal.moreActions')}</Text>
            {moreActions.map((action, i) => (
              <TouchableOpacity
                key={action.key}
                testID={`chat-action-${action.key}`}
                disabled={action.disabled}
                accessibilityState={{ disabled: !!action.disabled }}
                style={[styles.actionRow, i === moreActions.length - 1 && styles.actionRowLast]}
                onPress={() => runFromMoreActions(action.onPress)}
              >
                <Text style={[styles.actionLabel, action.disabled && { color: appColors.textMuted }]}>{action.label}</Text>
                {action.value ? <Text style={styles.actionValue}>{action.value}</Text> : null}
                <Text style={styles.actionChevron}>{'\u203A'}</Text>
              </TouchableOpacity>
            ))}
          </View>
        </TouchableOpacity>
      </Modal>

      {/* Effort / thinking picker modal */}
      <Modal visible={showEffortPicker} transparent animationType="fade" onRequestClose={() => setShowEffortPicker(false)}>
        <TouchableOpacity style={styles.modalOverlay} activeOpacity={1} onPress={() => setShowEffortPicker(false)}>
          <View style={styles.modalContent}>
            <Text style={styles.modalTitle}>{isCodexAgent ? t('claude.modal.selectThinking') : t('claude.modal.selectEffort')}</Text>
            <FlatList
              data={effortOptions}
              keyExtractor={(item) => item}
              renderItem={({ item }) => (
                <TouchableOpacity
                  style={[styles.modelItem, item === effortLevel && { backgroundColor: agentSelectedBg }]}
                  onPress={() => handleEffortSelect(item)}
                >
                  <Text style={[styles.modelItemText, item === effortLevel && { color: agentColor }]}>
                    {isCodexAgent
                      ? t('claude.modal.thinkingOption', { value: item })
                      : t('claude.modal.effortOption', { value: item })}
                  </Text>
                  {item === effortLevel && (
                    <Text style={[styles.modelCheck, { color: agentColor }]}>{'\u2713'}</Text>
                  )}
                </TouchableOpacity>
              )}
            />
          </View>
        </TouchableOpacity>
      </Modal>

      {/* Codex sandbox picker modal */}
      <Modal visible={showSandboxPicker} transparent animationType="fade" onRequestClose={() => setShowSandboxPicker(false)}>
        <TouchableOpacity style={styles.modalOverlay} activeOpacity={1} onPress={() => setShowSandboxPicker(false)}>
          <View style={styles.modalContent}>
            <Text style={styles.modalTitle}>{t('claude.modal.selectSandbox')}</Text>
            <FlatList
              data={sandboxOptions}
              keyExtractor={(item) => item}
              renderItem={({ item }) => (
                <TouchableOpacity
                  style={[styles.modelItem, item === codexSandboxMode && { backgroundColor: agentSelectedBg }]}
                  onPress={() => handleCodexSandboxSelect(item)}
                >
                  <Text style={[styles.modelItemText, item === codexSandboxMode && { color: agentColor }]}>
                    {t('claude.modal.sandboxOption', { value: item })}
                  </Text>
                  {item === codexSandboxMode && (
                    <Text style={[styles.modelCheck, { color: agentColor }]}>{'\u2713'}</Text>
                  )}
                </TouchableOpacity>
              )}
            />
          </View>
        </TouchableOpacity>
      </Modal>

      {/* Codex approval picker modal */}
      <Modal visible={showApprovalPicker} transparent animationType="fade" onRequestClose={() => setShowApprovalPicker(false)}>
        <TouchableOpacity style={styles.modalOverlay} activeOpacity={1} onPress={() => setShowApprovalPicker(false)}>
          <View style={styles.modalContent}>
            <Text style={styles.modalTitle}>{t('claude.modal.selectApproval')}</Text>
            <FlatList
              data={approvalOptions}
              keyExtractor={(item) => item}
              renderItem={({ item }) => (
                <TouchableOpacity
                  style={[styles.modelItem, item === codexApprovalPolicy && { backgroundColor: agentSelectedBg }]}
                  onPress={() => handleCodexApprovalSelect(item)}
                >
                  <Text style={[styles.modelItemText, item === codexApprovalPolicy && { color: agentColor }]}>
                    {t('claude.modal.approvalOption', { value: item })}
                  </Text>
                  {item === codexApprovalPolicy && (
                    <Text style={[styles.modelCheck, { color: agentColor }]}>{'\u2713'}</Text>
                  )}
                </TouchableOpacity>
              )}
            />
          </View>
        </TouchableOpacity>
      </Modal>

      {accountManager && <HostAccountManager {...accountManager} onClose={() => setAccountManager(null)} />}

      {/* Image preview modal */}
      <Modal visible={!!previewImageUri} transparent animationType="fade" onRequestClose={() => setPreviewImageUri(null)}>
        <TouchableOpacity style={styles.imagePreviewOverlay} activeOpacity={1} onPress={() => setPreviewImageUri(null)}>
          {previewImageUri && (
            <Image source={{ uri: previewImageUri }} style={styles.imagePreviewFull} resizeMode="contain" />
          )}
        </TouchableOpacity>
      </Modal>

      {/* Resume session list modal */}
      <Modal visible={showResumeList} transparent animationType="fade" onRequestClose={() => setShowResumeList(false)}>
        <TouchableOpacity style={styles.modalOverlay} activeOpacity={1} onPress={() => setShowResumeList(false)}>
          <View style={styles.modalContent} onStartShouldSetResponder={() => true}>
            <Text style={styles.modalTitle}>{t('claude.resume.title')}</Text>
            {resumeLoading ? (
              <View style={styles.resumeEmpty}>
                <ActivityIndicator size="small" color={appColors.accent} />
                <Text style={styles.resumeEmptyText}>{t('claude.resume.loading')}</Text>
              </View>
            ) : resumeSessions.length === 0 ? (
              <View style={styles.resumeEmpty}>
                <Text style={styles.resumeEmptyText}>{t('claude.resume.noSessions')}</Text>
              </View>
            ) : (
              <FlatList
                data={resumeSessions}
                keyExtractor={(item) => item.sdkSessionId}
                renderItem={({ item }) => {
                  // Most rollouts carry no custom title and no summary, so
                  // falling back through firstPrompt/preview is what makes the
                  // list readable at all — without it a row is an 8-char id and
                  // a timestamp. Same order as the desktop's resume list.
                  const preview = item.preview && item.preview !== '(no preview)' ? item.preview : ''
                  const title = item.customTitle || item.firstPrompt || preview
                  const subtitle = [item.summary, item.firstPrompt, preview]
                    .find(candidate => candidate && candidate !== title)
                  return (
                    <TouchableOpacity
                      style={styles.resumeItem}
                      onPress={() => handleResumeSelect(item.sdkSessionId)}
                    >
                      <View style={styles.resumeItemHeader}>
                        <Text style={styles.resumeItemId}>{item.sdkSessionId.slice(0, 8)}</Text>
                        {item.gitBranch && (
                          <Text style={styles.resumeItemBranch}>{item.gitBranch}</Text>
                        )}
                        <Text style={styles.resumeItemTime}>
                          {new Date(item.createdAt || item.timestamp).toLocaleString()}
                        </Text>
                      </View>
                      {!!title && (
                        <Text style={styles.resumeItemTitle} numberOfLines={1}>{title}</Text>
                      )}
                      {!!subtitle && (
                        <Text style={styles.resumeItemPreview} numberOfLines={2}>{subtitle}</Text>
                      )}
                    </TouchableOpacity>
                  )
                }}
              />
            )}
          </View>
        </TouchableOpacity>
      </Modal>
    </View>
    </MessageSelectionProvider>
  )
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: appColors.background,
  },
  headerBackButton: {
    width: 40,
    height: 40,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerBackText: {
    color: appColors.text,
    fontSize: 28,
    lineHeight: 32,
  },
  headerButton: {
    minHeight: 34,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: appColors.border,
    backgroundColor: appColors.surfaceHover,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: spacing.sm,
  },
  headerButtonText: {
    color: appColors.accent,
    fontSize: fontSize.sm,
    fontWeight: '700',
  },
  // ---- Status bar (top) ----
  statusBar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    borderBottomWidth: 1,
    borderBottomColor: appColors.border,
  },
  statusScroll: {
    flex: 1,
  },
  statusText: {
    fontSize: fontSize.xs,
    color: appColors.textSecondary,
    fontFamily: 'monospace',
  },
  statusSep: {
    fontSize: fontSize.xs,
    color: appColors.textMuted,
    marginHorizontal: spacing.xs,
  },
  stopButton: {
    backgroundColor: appColors.error,
    borderRadius: 6,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    marginLeft: spacing.sm,
  },
  stopText: {
    fontSize: fontSize.xs,
    color: '#fff',
    fontWeight: '700',
  },
  // ---- Message list ----
  listContainer: {
    flex: 1,
  },
  loadOlder: { paddingVertical: spacing.lg, alignItems: 'center' },
  listContent: {
    padding: spacing.lg,
  },
  loadingContainer: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  loadingText: {
    fontSize: fontSize.md,
    color: appColors.textSecondary,
    marginTop: spacing.md,
  },
  emptyContainer: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: spacing.xxl,
  },
  emptyIcon: {
    fontSize: 48,
    color: appColors.accent,
    marginBottom: spacing.md,
  },
  emptyText: {
    fontSize: fontSize.lg,
    color: appColors.text,
    fontWeight: '600',
    marginBottom: spacing.sm,
  },
  emptySubtext: {
    fontSize: fontSize.md,
    color: appColors.textSecondary,
    textAlign: 'center',
  },
  scrollFab: {
    position: 'absolute',
    right: spacing.lg,
    bottom: spacing.lg,
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: appColors.accent,
    alignItems: 'center',
    justifyContent: 'center',
    elevation: 6,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.4,
    shadowRadius: 4,
    zIndex: 10,
  },
  scrollFabText: {
    fontSize: fontSize.lg,
    color: '#fff',
    fontWeight: '700',
  },
  // ---- Input area (bottom) ----
  inputArea: {
    borderTopWidth: 1,
    borderTopColor: appColors.border,
    backgroundColor: appColors.surface,
    paddingBottom: spacing.lg,
  },
  suggestions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    paddingHorizontal: spacing.md,
    paddingTop: spacing.sm,
    paddingBottom: 0,
  },
  suggestionChip: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: appColors.background,
    borderRadius: 8,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    marginRight: spacing.sm,
    marginBottom: spacing.xs,
    borderWidth: 1,
    borderColor: appColors.accent,
  },
  suggestionLabel: {
    fontSize: fontSize.xs,
    color: appColors.accent,
    fontWeight: '600',
    marginRight: spacing.xs,
  },
  suggestionText: {
    fontSize: fontSize.sm,
    color: appColors.text,
    flexShrink: 1,
  },
  thumbStrip: {
    paddingTop: spacing.sm,
    paddingBottom: spacing.xs,
  },
  thumbStripContent: {
    paddingHorizontal: spacing.md,
  },
  thumbWrap: {
    width: 60,
    height: 60,
    marginRight: spacing.sm,
    borderRadius: 8,
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: appColors.border,
  },
  thumbImage: {
    width: 60,
    height: 60,
  },
  thumbRemove: {
    position: 'absolute',
    top: 2,
    right: 2,
    width: 18,
    height: 18,
    borderRadius: 9,
    backgroundColor: 'rgba(0,0,0,0.7)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  thumbRemoveText: {
    fontSize: 10,
    color: '#fff',
    fontWeight: '700',
  },
  inputBar: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    paddingHorizontal: spacing.md,
    paddingTop: spacing.sm,
    paddingBottom: spacing.xs,
  },
  input: {
    flex: 1,
    backgroundColor: appColors.background,
    borderRadius: 20,
    paddingHorizontal: spacing.lg,
    paddingVertical: Platform.OS === 'android' ? spacing.md : spacing.sm,
    fontSize: fontSize.md,
    color: appColors.text,
    maxHeight: 120,
    minHeight: 40,
    borderWidth: 1,
    borderColor: appColors.border,
    textAlignVertical: 'center',
  },
  // 44 is the iOS HIG / Material floor. The old 36 was already under it, and
  // attach — the control this pair replaces from the chip row — was ~26x18.
  attachButton: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: appColors.background,
    borderWidth: 1,
    borderColor: appColors.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: spacing.sm,
  },
  attachIcon: {
    fontSize: fontSize.xl,
  },
  attachBadge: {
    position: 'absolute',
    // Kept inside the button's 44x44 box rather than hung off the corner:
    // Android clips absolutely-positioned children that overflow a parent
    // carrying a background, which would shave the count off on half the
    // fleet. The box corner still reads as "outside" the inscribed circle.
    top: 0,
    right: 0,
    minWidth: 18,
    height: 18,
    borderRadius: 9,
    paddingHorizontal: 4,
    alignItems: 'center',
    justifyContent: 'center',
    // Ringed in the bar's own colour so the count reads as a badge sitting on
    // the button rather than a smudge inside its border.
    borderWidth: 2,
    borderColor: appColors.surface,
  },
  attachBadgeText: {
    fontSize: fontSize.xs,
    color: '#fff',
    fontWeight: '700',
  },
  sendButton: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: appColors.accent,
    alignItems: 'center',
    justifyContent: 'center',
    marginLeft: spacing.sm,
  },
  sendDisabled: {
    opacity: 0.4,
  },
  sendText: {
    fontSize: fontSize.lg,
    color: '#fff',
    fontWeight: '700',
  },
  // ---- Controls row ----
  // The scroller holds the mid-task settings; the overflow button sits outside
  // it so it can never be scrolled out of reach.
  controlsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingRight: spacing.md,
    paddingBottom: spacing.xs,
  },
  controlsScroll: {
    flex: 1,
  },
  controlsContent: {
    paddingHorizontal: spacing.md,
    alignItems: 'center',
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    // 38 keeps the row compact above the keyboard while staying a comfortable
    // target; the 44pt floor is spent on attach and send, which are the two
    // controls people reach for without looking.
    minHeight: 38,
    paddingHorizontal: spacing.md,
    borderRadius: 10,
    backgroundColor: appColors.background,
    borderWidth: 1,
    borderColor: appColors.borderStrong,
    marginRight: spacing.sm,
  },
  chipText: {
    fontSize: fontSize.sm,
    color: appColors.textSecondary,
    fontFamily: 'monospace',
  },
  // The current selection is the thing this row exists to report, so the model
  // id and permission mode carry full text colour and weight.
  chipTextStrong: {
    fontSize: fontSize.sm,
    color: appColors.text,
    fontWeight: '600',
    fontFamily: 'monospace',
  },
  // Secondary detail inside a chip (e.g. the model's context budget), dimmed so
  // the model id stays the thing you read first.
  chipSubText: {
    fontSize: fontSize.xs,
    color: appColors.textMuted,
    fontFamily: 'monospace',
    marginLeft: spacing.xs + 2,
  },
  chipTextOnFill: {
    color: '#fff',
    fontWeight: '700',
  },
  overflowButton: {
    width: 38,
    height: 38,
    borderRadius: 10,
    backgroundColor: appColors.background,
    borderWidth: 1,
    borderColor: appColors.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
    // Holds a gap even when the scroller beside it is mid-scroll and its
    // content runs right up to the shared edge.
    marginLeft: spacing.sm,
  },
  overflowIcon: {
    fontSize: fontSize.lg,
    color: appColors.textSecondary,
    lineHeight: fontSize.lg + 2,
    // The glyph's own bearing sits it low; nudge it back onto the optical
    // centre of the button.
    marginTop: -2,
  },
  // ---- Overflow sheet rows ----
  actionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 48,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: appColors.border,
  },
  actionRowLast: {
    borderBottomWidth: 0,
  },
  actionLabel: {
    flex: 1,
    fontSize: fontSize.md,
    color: appColors.text,
  },
  actionValue: {
    fontSize: fontSize.sm,
    color: appColors.textSecondary,
    fontFamily: 'monospace',
    marginRight: spacing.sm,
  },
  actionChevron: {
    fontSize: fontSize.lg,
    color: appColors.textMuted,
  },
  // ---- Info row (usage + session/cwd) ----
  infoScroll: {
    paddingTop: spacing.xs,
  },
  infoContent: {
    paddingHorizontal: spacing.md,
  },
  infoChip: {
    marginRight: spacing.md,
  },
  infoText: {
    fontSize: fontSize.xs,
    color: appColors.textSecondary,
    fontFamily: 'monospace',
    marginRight: spacing.md,
  },
  infoTextClickable: {
    color: appColors.agentCodex,
    fontWeight: '700',
  },
  // Green below half, amber past 50%, red past 80% — same thresholds as the
  // desktop statusline, so the two don't disagree about what "nearly out" is.
  usageOk: {
    color: appColors.success,
  },
  usageWarn: {
    color: appColors.warning,
  },
  usageHigh: {
    color: appColors.error,
  },
  // ---- Image preview modal ----
  imagePreviewOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.9)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  imagePreviewFull: {
    width: '90%',
    height: '80%',
  },
  // ---- Resume session modal ----
  resumeEmpty: {
    padding: spacing.xl,
    alignItems: 'center' as const,
  },
  resumeEmptyText: {
    fontSize: fontSize.sm,
    color: appColors.textSecondary,
    marginTop: spacing.sm,
  },
  resumeItem: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: appColors.border,
  },
  resumeItemHeader: {
    flexDirection: 'row' as const,
    alignItems: 'center' as const,
    gap: spacing.sm,
  },
  resumeItemId: {
    fontSize: fontSize.xs,
    color: appColors.accent,
    fontFamily: 'monospace',
    fontWeight: '600' as const,
  },
  resumeItemBranch: {
    fontSize: fontSize.xs,
    color: appColors.textSecondary,
    fontFamily: 'monospace',
  },
  resumeItemTime: {
    fontSize: fontSize.xs,
    color: appColors.textMuted,
    marginLeft: 'auto' as const,
  },
  resumeItemTitle: {
    fontSize: fontSize.sm,
    color: appColors.text,
    fontWeight: '600' as const,
    marginTop: spacing.xs,
  },
  resumeItemPreview: {
    fontSize: fontSize.xs,
    color: appColors.textSecondary,
    marginTop: spacing.xs,
  },
  // ---- Model picker modal ----
  modalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.6)',
    justifyContent: 'center',
    paddingHorizontal: spacing.xl,
  },
  modalContent: {
    backgroundColor: appColors.surface,
    borderRadius: 12,
    maxHeight: '60%',
    paddingVertical: spacing.md,
  },
  modalTitle: {
    fontSize: fontSize.lg,
    color: appColors.text,
    fontWeight: '700',
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: appColors.border,
  },
  modelItem: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: appColors.border,
  },
  modelItemActive: {
    backgroundColor: appColors.accentDim,
  },
  modelLabelWrap: {
    flex: 1,
    paddingRight: spacing.md,
  },
  modelItemText: {
    fontSize: fontSize.sm,
    color: appColors.text,
    fontWeight: '600',
  },
  modelItemTextActive: {
    color: appColors.accent,
    fontWeight: '600',
  },
  modelValueText: {
    marginTop: 2,
    fontSize: fontSize.xs,
    color: appColors.textSecondary,
    fontFamily: 'monospace',
  },
  modelContextText: {
    fontSize: fontSize.xs,
    color: appColors.textMuted,
    fontFamily: 'monospace',
  },
  modelDescriptionText: {
    marginTop: 2,
    fontSize: fontSize.xs,
    color: appColors.textMuted,
  },
  modelCheck: {
    fontSize: fontSize.md,
    color: appColors.accent,
    fontWeight: '700',
  },
})
