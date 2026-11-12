/**
 * Workspace Store - manages workspaces and terminals
 * Data is loaded from BAT server via workspace:load channel
 */

import { create } from 'zustand'
import type {
  Workspace,
  TerminalInstance,
  AppState,
  ProfileEntry,
  AgentPresetId,
} from '@/types'
import { getAgentPreset, isSdkAgentSession } from '@/types'
import { useConnectionStore, workspaceShortcutServerKey } from './connection-store'
import { useWorkspaceBrowserStore } from './workspace-browser-store'
import { useAgentPreferencesStore, agentPreferenceScope } from './agent-preferences-store'
import { isWorkerSession, procfileBasename } from '@/utils/worker'
import { withWorkspaceProfile } from './workspace-profile-access'

type ProfileSummary = { profiles: ProfileEntry[]; activeProfileIds: string[] }
let profileLoadGeneration = 0

/**
 * Result of the last `load()` attempt.
 * - 'ok'         : data loaded with at least one workspace
 * - 'empty'      : server returned a valid snapshot with zero workspaces
 * - 'no-window'  : server returned null (connection isn't bound to a window —
 *                  typically because the saved QR predates window-context support)
 * - 'no-channel' : not connected yet
 * - 'parse-error': server returned invalid JSON
 * - 'rpc-error'  : invoke threw (timeout, channel-not-exposed, etc.)
 */
export type WorkspaceLoadStatus =
  | 'idle'
  | 'ok'
  | 'empty'
  | 'no-window'
  | 'no-channel'
  | 'parse-error'
  | 'rpc-error'

interface WorkspaceState {
  workspaces: Workspace[]
  activeWorkspaceId: string | null
  terminals: TerminalInstance[]
  activeTerminalId: string | null
  profiles: ProfileEntry[]
  activeProfileIds: string[]
  // The single profile this device is viewing. The host may have several
  // active profiles at once (one per desktop window); each workspace list
  // belongs to exactly one of them, so the device pins its choice here and
  // host-side profile switching no longer yanks the view to another profile.
  activeLocalProfileId: string | null
  loadStatus: WorkspaceLoadStatus
  loadError: string | null

  // Actions
  requestAddWorkspace: (name: string, folderPath: string, profileId?: string) => Promise<Workspace>
  load: () => Promise<void>
  loadProfileWorkspace: (profileId: string) => Promise<void>
  applySnapshot: (raw: string, options?: { preserveActiveWorkspace?: boolean }) => void
  applyReload: (payload: unknown) => void
  applyState: (state: AppState, options?: { preserveActiveWorkspace?: boolean }) => void
  applySessionMeta: (sessionId: string, meta: {
    sdkSessionId?: string | null
    codexSandboxMode?: string | null
    codexApprovalPolicy?: string | null
  }) => void
  handleProfileChanged: (payload: unknown) => void
  switchWorkspace: (id: string) => void
  setActiveTerminal: (id: string) => void
  requestAddSession: (workspaceId: string, agentPreset?: AgentPresetId) => Promise<TerminalInstance>
  /** A Procfile worker panel: a terminal record whose only mark is `procfilePath`. */
  requestAddWorker: (workspaceId: string, procfilePath: string) => Promise<TerminalInstance>
  requestCloseSession: (terminalId: string, options?: { cleanWorktree?: boolean }) => Promise<void>
  renameSession: (terminalId: string, name: string) => Promise<void>

  // Computed helpers
  getWorkspaceTerminals: (workspaceId: string) => TerminalInstance[]
  getActiveWorkspace: () => Workspace | undefined
  getActiveTerminal: () => TerminalInstance | undefined
}

export const useWorkspaceStore = create<WorkspaceState>((set, get) => ({
  workspaces: [],
  activeWorkspaceId: null,
  terminals: [],
  activeTerminalId: null,
  profiles: [],
  activeProfileIds: [],
  activeLocalProfileId: null,
  loadStatus: 'idle',
  loadError: null,

  // Reflect host status locally; the host owns persistence and no workspace
  // save is sent here (it could overwrite newer settings from another client).
  applySessionMeta: (sessionId, meta) => {
    const terminal = get().terminals.find(item => item.id === sessionId)
    if (!terminal) return
    const params: Record<string, string> = {}
    if (meta.codexSandboxMode && ['read-only', 'workspace-write', 'danger-full-access'].includes(meta.codexSandboxMode)) {
      params.sandboxMode = meta.codexSandboxMode
    }
    if (meta.codexApprovalPolicy && ['untrusted', 'on-request', 'never'].includes(meta.codexApprovalPolicy)) {
      params.approvalPolicy = meta.codexApprovalPolicy
    }
    const hasSdkId = Object.prototype.hasOwnProperty.call(meta, 'sdkSessionId')
      && (meta.sdkSessionId === null || typeof meta.sdkSessionId === 'string')
    const sdkSessionId = hasSdkId ? (meta.sdkSessionId || undefined) : terminal.sdkSessionId
    if (sdkSessionId === terminal.sdkSessionId
      && Object.entries(params).every(([key, value]) => terminal.agentParams?.[key] === value)) return
    set({ terminals: get().terminals.map(item => item.id === sessionId ? {
      ...item, sdkSessionId,
      ...(Object.keys(params).length ? { agentParams: { ...item.agentParams, ...params } } : {}),
    } : item) })
  },

  load: async () => {
    if (useConnectionStore.getState().profileStatus === 'loading') return
    const generation = profileLoadGeneration
    const channels = useConnectionStore.getState().channels
    if (!channels) {
      set({ loadStatus: 'no-channel', loadError: null })
      return
    }

    // Load the active profile's workspaces so the list matches the profile
    // shown in the header. The host's workspace:load falls back to the
    // "default" profile when no profileId is supplied, which would otherwise
    // diverge from the profile selected on the device.
    let summary: ProfileSummary = {
      profiles: get().profiles,
      activeProfileIds: get().activeProfileIds,
    }
    const loadedSummary = await loadProfileSummary(channels, value => {
      if (generation !== profileLoadGeneration) return
      summary = value
      set(value)
    })
    if (loadedSummary) summary = loadedSummary
    if (generation !== profileLoadGeneration) return

    // Keep the device's pinned profile across refreshes; only re-resolve
    // from the host's active set when no pin exists or it disappeared.
    const sticky = get().activeLocalProfileId
    const activeProfileId = (sticky && (useConnectionStore.getState().client?.supportsProfileContext || summary.profiles.some(p => p.id === sticky)))
      ? sticky
      : resolveActiveLocalProfileId(summary.profiles, summary.activeProfileIds)

    if (activeProfileId) {
      await get().loadProfileWorkspace(activeProfileId)
      return
    }
    set({ activeLocalProfileId: null })

    // No active profile resolved — fall back to the window/default snapshot.
    let raw: string | null
    try {
      raw = await channels.workspace.load()
    } catch (e) {
      const loaded = await loadFromActiveProfileSnapshot(channels, get().applyState)
      if (!loaded) {
        set({ loadStatus: 'rpc-error', loadError: String(e) })
      }
      return
    }

    if (raw == null) {
      set({ workspaces: [], terminals: [], loadStatus: 'no-window', loadError: null })
      return
    }

    get().applySnapshot(raw)
  },

  loadProfileWorkspace: async (profileId) => {
    const generation = ++profileLoadGeneration
    const channels = useConnectionStore.getState().channels
    if (!channels) {
      set({ loadStatus: 'no-channel', loadError: null })
      return
    }
    // Clear the pinned workspace when switching to a different profile so
    // applyState's sticky-active logic doesn't latch onto a coincidentally
    // matching id from the previous profile.
    const prevProfileId = get().activeLocalProfileId
    const isProfileSwitch = prevProfileId && prevProfileId !== profileId
    if (isProfileSwitch) {
      set({
        activeLocalProfileId: profileId,
        activeWorkspaceId: null,
        activeTerminalId: null,
        workspaces: [],
        terminals: [],
        loadStatus: 'idle',
        loadError: null,
      })
    } else {
      set({ activeLocalProfileId: profileId })
    }

    const connection = useConnectionStore.getState()
    if (connection.client?.supportsProfileContext) {
      try {
        const scopedChannels = await connection.selectProfile(profileId)
        if (generation !== profileLoadGeneration) return
        const raw = await scopedChannels.workspace.load(profileId)
        if (generation !== profileLoadGeneration) return
        if (raw == null) {
          set({ workspaces: [], terminals: [], loadStatus: 'no-window', loadError: null })
        } else {
          get().applySnapshot(raw, { preserveActiveWorkspace: !isProfileSwitch })
        }
      } catch (error) {
        if (generation !== profileLoadGeneration) return
        set({ loadStatus: 'rpc-error', loadError: String(error) })
        throw error
      }
      return
    }
    if (get().profiles.find(p => p.id === profileId)?.type === 'remote') {
      const error = new Error('Update BAT to open this profile')
      set({ loadStatus: 'rpc-error', loadError: error.message })
      throw error
    }

    await loadProfileSummary(channels, ({ profiles, activeProfileIds }) => {
      if (generation !== profileLoadGeneration) return
      set({ profiles, activeProfileIds })
    })

    // Prefer the host's live workspace for this profile so terminals carry
    // their current sdkSessionId and resolve to the running agent sessions.
    // The persisted profile snapshot lags behind (stale sdkSessionId / closed
    // terminals), which made reopened sessions show old, archived messages.
    try {
      const raw = await channels.workspace.load(profileId)
      if (generation !== profileLoadGeneration) return
      if (raw != null) {
        get().applySnapshot(raw, { preserveActiveWorkspace: !isProfileSwitch })
        return
      }
    } catch (e) {
      // Host couldn't serve the live workspace; fall back to the snapshot.
      void e
    }

    try {
      const snapshot = await channels.profile.loadSnapshot(profileId)
      if (generation !== profileLoadGeneration) return
      const state = stateFromProfileSnapshot(snapshot)
      if (!state) {
        set({ loadStatus: 'parse-error', loadError: `Invalid profile snapshot: ${profileId}` })
        return
      }
      get().applyState(state, { preserveActiveWorkspace: !isProfileSwitch })
    } catch (e) {
      if (generation !== profileLoadGeneration) return
      set({ loadStatus: 'rpc-error', loadError: String(e) })
    }
  },

  applySnapshot: (raw: string, options) => {
    try {
      const state: AppState = JSON.parse(raw)
      get().applyState(state, options)
    } catch (e) {
      set({ loadStatus: 'parse-error', loadError: String(e) })
      console.warn('[WorkspaceStore] Failed to parse workspace data:', e)
    }
  },

  applyReload: (payload: unknown) => {
    if (typeof payload === 'string') {
      // Bare-string reloads (legacy hosts <= v3.1.8) carry no profileId, so
      // the snapshot may belong to a profile this device isn't viewing. Per
      // the v2 protocol they are never adopted directly — re-fetch through
      // our own workspace:load routing instead.
      const activeProfileId = viewedProfileId(get())
      if (activeProfileId) {
        get().loadProfileWorkspace(activeProfileId).catch(() => {})
      } else {
        get().load().catch(() => {})
      }
      return
    }

    if (payload && typeof payload === 'object') {
      const record = payload as Record<string, unknown>
      if (record.refresh === true) {
        const id = viewedProfileId(get())
        if (id && (!record.profileId || record.profileId === id)) get().loadProfileWorkspace(id).catch(() => {})
        return
      }
      // The host broadcasts workspace:reload to every connected client, so a
      // payload may belong to a profile this device isn't viewing. When the host
      // stamps a profileId, drop reloads for any other profile; apply only when
      // it matches our active local profile (or when no profileId is present,
      // for hosts that predate this field).
      const targetProfileId = typeof record.profileId === 'string' ? record.profileId : null
      if (targetProfileId) {
        const activeProfileId = viewedProfileId(get())
        if (activeProfileId && activeProfileId !== targetProfileId) {
          return
        }
      }
      const snapshot = record.snapshot ?? record.data ?? record.workspace
      if (typeof snapshot === 'string') {
        profileLoadGeneration++
        get().applySnapshot(snapshot)
        return
      }
      if (Array.isArray(record.workspaces) || Array.isArray(record.terminals)) {
        profileLoadGeneration++
        get().applyState(record as unknown as AppState)
        return
      }
    }

    set({
      loadStatus: 'parse-error',
      loadError: 'Invalid workspace reload payload',
    })
  },

  applyState: (state: AppState, options) => {
    const workspaces = state.workspaces || []
    const connection = useConnectionStore.getState()
    const serverKey = workspaceShortcutServerKey(connection)
    const profileId = get().activeLocalProfileId
    if (serverKey && profileId) {
      const profileName = get().profiles.find(profile => profile.id === profileId)?.name
        ?? connection.selectedProfileName ?? profileId
      useWorkspaceBrowserStore.getState().remember(serverKey, profileId, profileName, workspaces)
    }
    const terminals = (state.terminals || []).map(t => ({
      ...t,
      scrollbackBuffer: Array.isArray(t.scrollbackBuffer) ? t.scrollbackBuffer.slice(-500) : [],
    }))
    // Keep the device's pinned workspace across host reloads (focus-driven
    // load(), profile:changed broadcasts, etc.) instead of yanking the user
    // back to whatever workspace the desktop window is on. switchWorkspace
    // is device-only — the host's activeWorkspaceId never sees it — so
    // trusting the host's value would silently undo every tap. The choice
    // is dropped only when that workspace disappears from the snapshot
    // (typically because the profile itself changed).
    const preserveActiveWorkspace = options?.preserveActiveWorkspace !== false
    const localActive = preserveActiveWorkspace ? get().activeWorkspaceId : null
    const activeWorkspaceId =
      localActive && workspaces.some(w => w.id === localActive)
        ? localActive
        : state.activeWorkspaceId && workspaces.some(w => w.id === state.activeWorkspaceId)
          ? state.activeWorkspaceId
          : workspaces[0]?.id ?? null
    const activeTerminalExists = state.activeTerminalId
      ? terminals.some(t => t.id === state.activeTerminalId)
      : false
    const firstTerminalInWorkspace = activeWorkspaceId
      ? terminals.find(t => t.workspaceId === activeWorkspaceId)
      : terminals[0]
    set({
      workspaces,
      activeWorkspaceId,
      terminals,
      activeTerminalId: activeTerminalExists ? state.activeTerminalId : firstTerminalInWorkspace?.id ?? null,
      loadStatus: workspaces.length > 0 ? 'ok' : 'empty',
      loadError: null,
    })
  },

  handleProfileChanged: (payload: unknown) => {
    const summary = profileSummaryFromPayload(payload)
    if (!summary) return

    // Always pull the active profile's workspace fresh from the host rather
    // than trusting local state. The host serves workspace:load from the same
    // live window a profile-targeted workspace:save writes to, so a session
    // this device just added is included in the reload instead of being wiped.
    // Host-side profile activation changes don't move the device off its
    // pinned profile — only its disappearance forces a re-resolve.
    set(summary)
    const sticky = get().activeLocalProfileId
    const activeId = (sticky && (useConnectionStore.getState().client?.supportsProfileContext || summary.profiles.some(p => p.id === sticky)))
      ? sticky
      : resolveActiveLocalProfileId(summary.profiles, summary.activeProfileIds)
    if (activeId) {
      get().loadProfileWorkspace(activeId).catch(() => {})
    } else {
      set({ workspaces: [], terminals: [], loadStatus: 'empty', loadError: null, activeLocalProfileId: null })
    }
  },

  switchWorkspace: (id: string) => {
    const { workspaces, terminals } = get()
    if (!workspaces.find(w => w.id === id)) return

    // Auto-select first terminal in the new workspace
    const workspaceTerminals = terminals.filter(t => t.workspaceId === id)
    const firstTerminal = workspaceTerminals[0]

    set({
      activeWorkspaceId: id,
      activeTerminalId: firstTerminal?.id ?? null,
    })
  },

  setActiveTerminal: (id: string) => {
    set({ activeTerminalId: id })
  },

  requestAddWorkspace: async (name, folderPath, targetProfileId) => {
    const profileId = targetProfileId ?? get().activeLocalProfileId
    if (!profileId) throw new Error('Open a profile before creating a workspace')
    if (!name.trim() || !folderPath.trim()) throw new Error('Workspace name and folder are required')
    const viewedProfileIdAtStart = get().activeLocalProfileId
    return withWorkspaceProfile(profileId, viewedProfileIdAtStart, async ({ channels, current: connected, emptyProfileAllowed }) => {
      const current = () => connected() && get().activeLocalProfileId === viewedProfileIdAtStart
      const apply = (snapshot: AppState) => {
        if (get().activeLocalProfileId === profileId) get().applyState(snapshot, { preserveActiveWorkspace: true })
        else {
          const server = workspaceShortcutServerKey(useConnectionStore.getState())
          if (server) useWorkspaceBrowserStore.getState().remember(server, profileId,
            get().profiles.find(profile => profile.id === profileId)?.name ?? profileId, snapshot.workspaces)
        }
      }
      const directory = await channels.fs.listDirs(folderPath.trim())
      if (!current()) throw new Error('Profile changed while creating workspace')
      if (directory.error || !directory.current || !Array.isArray(directory.entries)) {
        throw new Error(directory.error || 'Invalid folder')
      }
      // Read immediately before saving: never persist the mobile page's cached
      // terminals or discard fields belonging to newer host versions.
      const raw = await channels.workspace.load(profileId)
      if (!current()) throw new Error('Profile changed while creating workspace')
      const emptyProfile = emptyProfileAllowed && (profileId !== viewedProfileIdAtStart ||
        (get().workspaces.length === 0 && get().terminals.length === 0))
      if (raw == null && !emptyProfile) throw new Error('Workspace snapshot is unavailable; refresh and retry')
      const snapshot = raw == null ? { workspaces: [], terminals: [], activeWorkspaceId: null, activeTerminalId: null } : JSON.parse(raw)
      if (!Array.isArray(snapshot?.workspaces) || !Array.isArray(snapshot?.terminals)) {
        throw new Error('Invalid workspace snapshot')
      }
      const pathKey = (path: string) => {
        const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '')
        return /^[a-z]:/i.test(normalized) || normalized.startsWith('//') ? normalized.toLowerCase() : normalized
      }
      const existing = snapshot.workspaces.find((workspace: Workspace) =>
        typeof workspace.folderPath === 'string' && pathKey(workspace.folderPath) === pathKey(directory.current!))
      if (existing) {
        apply(snapshot)
        return existing
      }
      const workspace: Workspace = { id: `workspace-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`,
        name: name.trim(), folderPath: directory.current, createdAt: Date.now() }
      const saved = await channels.workspace.save(JSON.stringify({ ...snapshot,
        workspaces: [...snapshot.workspaces, workspace] }), profileId)
      if (!saved) throw new Error('Host rejected workspace save')
      // Reload the canonical host response, including any runtime changes.
      if (current()) {
        const updated = await channels.workspace.load(profileId)
        if (current()) {
          if (updated == null) throw new Error('Workspace saved, but refresh failed. Refresh the workspace list.')
          const confirmed = JSON.parse(updated)
          if (!Array.isArray(confirmed?.workspaces) || !confirmed.workspaces.some((item: Workspace) => item.id === workspace.id)) {
            throw new Error('Workspace could not be confirmed. Refresh and retry.')
          }
          apply(confirmed)
        }
      }
      return workspace
    })
  },

  requestAddSession: async (workspaceId, agentPreset) => {
    const channels = useConnectionStore.getState().channels
    if (!channels) throw new Error('Not connected to remote server')
    const activeProfileId = viewedProfileId(get())
    const stillViewing = () => useConnectionStore.getState().channels === channels && viewedProfileId(get()) === activeProfileId

    const { workspaces, terminals, activeWorkspaceId, activeTerminalId } = get()
    const workspace = workspaces.find(w => w.id === workspaceId)
    if (!workspace) throw new Error('Workspace not found')

    let terminal = createTerminalForWorkspace(workspace, agentPreset)
    if (isWorktreePreset(agentPreset)) {
      const result = await channels.worktree.create(terminal.id, workspace.folderPath, false)
      if (!stillViewing()) throw new Error('Profile selection changed')
      const worktree = normalizeWorktreeResult(result)
      if (!worktree.success || !worktree.worktreePath) {
        throw new Error(worktree.error || 'Host failed to create worktree')
      }
      terminal = {
        ...terminal,
        cwd: worktree.worktreePath,
        worktreePath: worktree.worktreePath,
        branchName: worktree.branchName,
        worktreeBranch: worktree.branchName,
        title: agentPreset === 'codex-agent-worktree'
          ? 'Codex Agent (worktree)'
          : 'Claude Agent (worktree)',
      }
    }

    const nextState: AppState = {
      workspaces,
      terminals: [...terminals, terminal],
      activeWorkspaceId: workspaceId,
      activeTerminalId: terminal.id,
      focusedTerminalId: terminal.id,
    }
    const previousState: AppState = {
      workspaces,
      terminals,
      activeWorkspaceId,
      activeTerminalId,
      focusedTerminalId: activeTerminalId,
    }

    get().applyState(nextState)

    try {
      const saved = await channels.workspace.save(JSON.stringify(nextState), activeProfileId)
      if (!saved) throw new Error('Host rejected workspace save')
    } catch (e) {
      if (stillViewing()) get().applyState(previousState)
      if (terminal.worktreePath) {
        await ignoreMissingRuntime(() => channels.worktree.remove(terminal.id, true))
      }
      throw e
    }

    return terminal
  },

  requestAddWorker: async (workspaceId, procfilePath) => {
    const channels = useConnectionStore.getState().channels
    if (!channels) throw new Error('Not connected to remote server')
    const activeProfileId = viewedProfileId(get())
    const stillViewing = () => useConnectionStore.getState().channels === channels && viewedProfileId(get()) === activeProfileId

    const { workspaces, terminals, activeWorkspaceId, activeTerminalId } = get()
    const workspace = workspaces.find(w => w.id === workspaceId)
    if (!workspace) throw new Error('Workspace not found')

    // The shape the desktop writes for its own worker panels, so the record
    // opens as one there too. No PTY is created: nothing runs under this id.
    const terminal: TerminalInstance = {
      ...createTerminalForWorkspace(workspace),
      title: `Worker: ${procfileBasename(procfilePath)}`,
      procfilePath,
    }
    const nextState: AppState = {
      workspaces,
      terminals: [...terminals, terminal],
      activeWorkspaceId: workspaceId,
      activeTerminalId: terminal.id,
      focusedTerminalId: terminal.id,
    }
    const previousState: AppState = {
      workspaces,
      terminals,
      activeWorkspaceId,
      activeTerminalId,
      focusedTerminalId: activeTerminalId,
    }
    get().applyState(nextState)
    try {
      const saved = await channels.workspace.save(JSON.stringify(nextState), activeProfileId)
      if (!saved) throw new Error('Host rejected workspace save')
    } catch (e) {
      if (stillViewing()) get().applyState(previousState)
      throw e
    }
    return terminal
  },

  requestCloseSession: async (terminalId, options) => {
    const channels = useConnectionStore.getState().channels
    if (!channels) throw new Error('Not connected to remote server')
    const activeProfileId = viewedProfileId(get())

    const { workspaces, terminals, activeWorkspaceId, activeTerminalId } = get()
    const terminal = terminals.find(t => t.id === terminalId)
    if (!terminal) return

    if (isSdkAgentSession(terminal)) {
      await ignoreMissingRuntime(() => channels.claude.stopSession(terminalId))
    } else if (isWorkerSession(terminal)) {
      // Nothing runs under the panel's own id, and its processes are the
      // host's: a remote client closing its view must not take them down (the
      // desktop's WorkerPanel skips teardown for remote clients too). Stopping
      // them is an explicit action on the panel.
    } else {
      await ignoreMissingRuntime(() => channels.pty.kill(terminalId))
    }
    if (options?.cleanWorktree && terminal.worktreePath) {
      if (terminal.agentPreset === 'claude-code-worktree') {
        await ignoreMissingRuntime(() => channels.claude.cleanupWorktree(terminalId))
      } else {
        await ignoreMissingRuntime(() => channels.worktree.remove(terminalId, true))
      }
    }

    const remaining = terminals.filter(t => t.id !== terminalId)
    const fallback = restoredTerminalForWorkspace(
      terminal.workspaceId || activeWorkspaceId,
      remaining,
    )
    const nextActiveTerminalId = activeTerminalId === terminalId
      ? fallback?.id ?? null
      : activeTerminalId
    const nextState: AppState = {
      workspaces,
      terminals: remaining,
      activeWorkspaceId,
      activeTerminalId: nextActiveTerminalId,
      focusedTerminalId: nextActiveTerminalId,
    }

    const saved = await channels.workspace.save(JSON.stringify(nextState), activeProfileId)
    if (!saved) throw new Error('Host rejected workspace save')
    if (useConnectionStore.getState().channels === channels && viewedProfileId(get()) === activeProfileId) await get().load()
  },

  renameSession: async (terminalId, name) => {
    const alias = name.trim()
    if (!alias) throw new Error('Session name cannot be empty')
    const { channels } = useConnectionStore.getState()
    if (!channels) throw new Error('Not connected to remote server')
    const profileId = viewedProfileId(get())
    const isCurrent = () => useConnectionStore.getState().channels === channels && viewedProfileId(get()) === profileId
    // Preserve the host's latest sessions and snapshot fields, including data
    // this mobile client does not know about. Desktop rename also sets alias.
    const raw = await channels.workspace.load(profileId)
    if (!isCurrent()) throw new Error('Profile changed while renaming session')
    if (raw == null) throw new Error('Workspace is unavailable')
    const snapshot = JSON.parse(raw)
    if (!Array.isArray(snapshot?.terminals) || !snapshot.terminals.some((item: TerminalInstance) => item.id === terminalId)) {
      throw new Error('Session no longer exists')
    }
    const next = { ...snapshot, terminals: snapshot.terminals.map((item: TerminalInstance) =>
      item.id === terminalId ? { ...item, alias } : item) }
    const saved = await channels.workspace.save(JSON.stringify(next), profileId)
    if (!saved) throw new Error('Host rejected workspace save')
    if (isCurrent()) set(state => ({ terminals: state.terminals.map(item => item.id === terminalId ? { ...item, alias } : item) }))
  },

  getWorkspaceTerminals: (workspaceId: string) => {
    return get().terminals.filter(t => t.workspaceId === workspaceId)
  },

  getActiveWorkspace: () => {
    const { workspaces, activeWorkspaceId } = get()
    return workspaces.find(w => w.id === activeWorkspaceId)
  },

  getActiveTerminal: () => {
    const { terminals, activeTerminalId } = get()
    return terminals.find(t => t.id === activeTerminalId)
  },
}))

function createTerminalForWorkspace(workspace: Workspace, agentPreset?: AgentPresetId): TerminalInstance {
  const normalizedPreset = agentPreset && agentPreset !== 'none' ? agentPreset : undefined
  const preset = normalizedPreset ? getAgentPreset(normalizedPreset) : null
  return {
    id: generateSessionId(),
    workspaceId: workspace.id,
    type: 'terminal',
    agentPreset: normalizedPreset,
    title: preset ? preset.name : 'New Terminal',
    cwd: workspace.folderPath,
    scrollbackBuffer: [],
    agentParams: normalizeAgentParams(normalizedPreset),
  }
}

function generateSessionId(): string {
  return `session-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

function normalizeAgentParams(agentPreset?: AgentPresetId): TerminalInstance['agentParams'] {
  const scope = agentPreferenceScope(useConnectionStore.getState(), useWorkspaceStore.getState().activeLocalProfileId)
  const effort = useAgentPreferencesStore.getState().defaultEffort(scope, agentPreset) ?? 'high'
  if (agentPreset === 'codex-agent' || agentPreset === 'codex-agent-worktree') {
    return {
      sandboxMode: 'workspace-write',
      approvalPolicy: 'on-request',
      effortLevel: effort,
    }
  }
  return agentPreset?.startsWith('claude-code') || agentPreset === 'openai-agent' ? { effortLevel: effort } : undefined
}

function isWorktreePreset(agentPreset?: AgentPresetId): boolean {
  return agentPreset === 'claude-code-worktree' || agentPreset === 'codex-agent-worktree'
}

function normalizeWorktreeResult(value: unknown): {
  success: boolean
  worktreePath?: string
  branchName?: string
  error?: string
} {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { success: false, error: 'Invalid worktree response' }
  }
  const record = value as Record<string, unknown>
  return {
    success: record.success === true,
    worktreePath: typeof record.worktreePath === 'string' ? record.worktreePath : undefined,
    branchName: typeof record.branchName === 'string' ? record.branchName : undefined,
    error: typeof record.error === 'string' ? record.error : undefined,
  }
}

function restoredTerminalForWorkspace(
  workspaceId: string | null | undefined,
  terminals: TerminalInstance[],
): TerminalInstance | undefined {
  return workspaceId
    ? terminals.find(t => t.workspaceId === workspaceId) ?? terminals[0]
    : terminals[0]
}

async function ignoreMissingRuntime(action: () => Promise<unknown>): Promise<void> {
  try {
    await action()
  } catch (e) {
    const message = String(e)
    if (
      /not found/i.test(message) ||
      /not exist/i.test(message) ||
      /no such/i.test(message) ||
      /not running/i.test(message) ||
      /already stopped/i.test(message)
    ) {
      return
    }
    throw e
  }
}

async function loadFromActiveProfileSnapshot(
  channels: NonNullable<ReturnType<typeof useConnectionStore.getState>['channels']>,
  applyState: (state: AppState) => void,
): Promise<boolean> {
  try {
    const list = await channels.profile.list()
    const profiles = normalizeProfiles(list.profiles)
    const profilesById = new Map(profiles.map((profile: ProfileEntry) => [profile.id, profile]))
    const activeIds = Array.isArray(list.activeProfileIds)
      ? list.activeProfileIds.map(id => String(id)).filter(Boolean)
      : list.activeProfileId ? [String(list.activeProfileId)] : []
    const activeLocalIds = activeIds.filter(id => profilesById.get(id)?.type !== 'remote')
    const fallbackIds = profiles
      .filter((profile: ProfileEntry) => profile.type !== 'remote')
      .map(profile => profile.id)
    const ids = [...new Set([...activeLocalIds, ...fallbackIds])]

    for (const id of ids) {
      const snapshot = await channels.profile.loadSnapshot(id)
      const state = stateFromProfileSnapshot(snapshot)
      if (state && state.workspaces.length > 0) {
        applyState(state)
        return true
      }
    }
  } catch {
    return false
  }
  return false
}

async function loadProfileSummary(
  channels: NonNullable<ReturnType<typeof useConnectionStore.getState>['channels']>,
  apply: (summary: ProfileSummary) => void,
): Promise<ProfileSummary | null> {
  try {
    const list = await channels.profile.list()
    const summary = profileSummaryFromPayload(list)
    if (!summary) return null
    apply(summary)
    return summary
  } catch {
    return null
  }
}

function resolveActiveLocalProfileId(
  profiles: ProfileEntry[],
  activeProfileIds: string[],
): string | undefined {
  const profilesById = new Map(profiles.map(profile => [profile.id, profile]))
  return activeProfileIds.find(id => profilesById.get(id)?.type !== 'remote')
    ?? activeProfileIds[0]
}

// The profile the store's current workspaces/terminals were loaded from.
//
// The pin comes FIRST and is not optional. resolveActiveLocalProfileId reads
// the HOST's active set, which lists one profile per desktop window in window
// order — so on a multi-window host it routinely names a profile this device
// is not viewing. Every read path already prefers the pin; a save that
// re-resolved instead would stamp the viewed profile's workspace list onto
// whichever profile the host happened to list first and wipe it wholesale.
// That is not hypothetical: adding a session while viewing "bat" wrote bat's
// 11 workspaces into "game", and the host cannot detect it because it trusts
// the client's profileId.
function viewedProfileId(state: WorkspaceState): string | undefined {
  return state.activeLocalProfileId
    ?? resolveActiveLocalProfileId(state.profiles, state.activeProfileIds)
}

function profileSummaryFromPayload(payload: unknown): { profiles: ProfileEntry[]; activeProfileIds: string[] } | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  const record = payload as Record<string, unknown>
  const profiles = normalizeProfiles(record.profiles)
  const activeProfileIds = Array.isArray(record.activeProfileIds)
    ? record.activeProfileIds.map(id => String(id)).filter(Boolean)
    : record.activeProfileId ? [String(record.activeProfileId)] : []
  return { profiles, activeProfileIds }
}

/**
 * Named-field copy, deliberately — do not turn this into a spread.
 *
 * A remote-type profile is the host's alias for a *different* machine, and the
 * host's entry for it carries that machine's connection secrets. At the time of
 * writing `profile:list` and `profile:changed` ship `remoteToken` in the clear
 * (BAT Desktop src-tauri/src/commands/profile.rs — `hydrate_remote_tokens` fills
 * it back in on every index read), so the wire payload holds a credential this
 * device was never granted and has no use for.
 *
 * Listing the fields is what keeps it out of the store, out of MMKV, and out of
 * anything a future screen might render. `{ ...item }` would quietly adopt it,
 * and the leak would be invisible from this side. There is a test that fails if
 * a secret survives this function.
 *
 * The client never needs those fields: it only has to know which profiles exist
 * and which it may operate. Dialling a remote profile is the host's job.
 */
function normalizeProfiles(value: unknown): ProfileEntry[] {
  return Array.isArray(value)
    ? value
      .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
      .map(item => {
        const id = String(item.id ?? '')
        const type: ProfileEntry['type'] = item.type === 'remote' ? 'remote' : 'local'
        return {
          id,
          name: String(item.name ?? id),
          type,
          createdAt: typeof item.createdAt === 'number' ? item.createdAt : undefined,
          updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : undefined,
        }
      })
      .filter(profile => profile.id)
    : []
}

function stateFromProfileSnapshot(snapshot: unknown): AppState | null {
  if (!snapshot || typeof snapshot !== 'object') return null
  const value = snapshot as Record<string, unknown>

  if (Array.isArray(value.workspaces) || Array.isArray(value.terminals)) {
    return {
      workspaces: normalizeWorkspaces(value.workspaces),
      activeWorkspaceId: typeof value.activeWorkspaceId === 'string' ? value.activeWorkspaceId : null,
      terminals: normalizeTerminals(value.terminals),
      activeTerminalId: typeof value.activeTerminalId === 'string' ? value.activeTerminalId : null,
      focusedTerminalId: typeof value.focusedTerminalId === 'string' ? value.focusedTerminalId : null,
    }
  }

  if (!Array.isArray(value.windows)) return null
  const windows = value.windows.filter((win): win is Record<string, unknown> =>
    !!win && typeof win === 'object',
  )
  const preferred = windows.find(win =>
    (typeof win.activeWorkspaceId === 'string' && normalizeWorkspaces(win.workspaces).length > 0) ||
    normalizeTerminals(win.terminals).length > 0,
  ) ?? windows[0]

  const workspacesById = new Map<string, Workspace>()
  const terminalsById = new Map<string, TerminalInstance>()
  for (const win of windows) {
    for (const workspace of normalizeWorkspaces(win.workspaces)) {
      workspacesById.set(workspace.id, workspace)
    }
    for (const terminal of normalizeTerminals(win.terminals)) {
      terminalsById.set(terminal.id, terminal)
    }
  }

  const workspaces = [...workspacesById.values()]
  const terminals = [...terminalsById.values()]
  return {
    workspaces,
    activeWorkspaceId: typeof preferred?.activeWorkspaceId === 'string'
      ? preferred.activeWorkspaceId
      : workspaces[0]?.id ?? null,
    terminals,
    activeTerminalId: typeof preferred?.activeTerminalId === 'string'
      ? preferred.activeTerminalId
      : terminals[0]?.id ?? null,
    focusedTerminalId: typeof preferred?.focusedTerminalId === 'string'
      ? preferred.focusedTerminalId
      : null,
  }
}

function normalizeWorkspaces(value: unknown): Workspace[] {
  return Array.isArray(value) ? value.filter(isWorkspaceLike) : []
}

function normalizeTerminals(value: unknown): TerminalInstance[] {
  return Array.isArray(value) ? value.filter(isTerminalLike) : []
}

function isWorkspaceLike(value: unknown): value is Workspace {
  return !!value &&
    typeof value === 'object' &&
    typeof (value as Workspace).id === 'string' &&
    typeof (value as Workspace).folderPath === 'string'
}

function isTerminalLike(value: unknown): value is TerminalInstance {
  return !!value &&
    typeof value === 'object' &&
    typeof (value as TerminalInstance).id === 'string' &&
    typeof (value as TerminalInstance).workspaceId === 'string'
}
