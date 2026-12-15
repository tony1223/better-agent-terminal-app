/**
 * Core data models for BAT Mobile
 * Ported from BAT Desktop:
 *   src/types/index.ts
 *   src/types/claude-agent.ts
 *   src/types/agent-presets.ts
 */

// ============================================
//   Agent Presets
// ============================================

export type AgentPresetId =
  | 'claude-code'
  | 'claude-code-v2'
  | 'claude-code-worktree'
  | 'claude-cli'
  | 'claude-cli-worktree'
  | 'codex-agent'
  | 'codex-agent-worktree'
  | 'codex-cli'
  | 'openai-agent'
  | 'gemini-cli'
  | 'copilot-cli'
  | 'none'

export interface AgentPreset {
  id: string
  name: string
  icon: string
  color: string
  command?: string
}

export const AGENT_PRESETS: AgentPreset[] = [
  { id: 'claude-code', name: 'Claude Agent', icon: '\u2726', color: '#d97706', command: 'claude --continue' },
  { id: 'claude-code-v2', name: 'Claude Agent (V2)', icon: '\u2726', color: '#eab308' },
  { id: 'claude-code-worktree', name: 'Claude Agent (Worktree)', icon: '\u2726', color: '#22c55e' },
  { id: 'claude-cli', name: 'Claude CLI', icon: '\u25B6', color: '#d97706' },
  { id: 'claude-cli-worktree', name: 'Claude CLI (Worktree)', icon: '\u25B6', color: '#22c55e' },
  { id: 'codex-agent', name: 'Codex Agent', icon: '\u2B21', color: '#10a37f' },
  { id: 'codex-agent-worktree', name: 'Codex Agent (Worktree)', icon: '\u2B21', color: '#10a37f' },
  { id: 'openai-agent', name: 'OpenAI (Direct)', icon: '\u25EF', color: '#0ea5e9' },
  { id: 'gemini-cli', name: 'Gemini CLI', icon: '\u25C7', color: '#4285f4', command: 'gemini' },
  { id: 'codex-cli', name: 'Codex', icon: '\u2B21', color: '#10a37f', command: 'codex' },
  { id: 'copilot-cli', name: 'GitHub Copilot', icon: '\u2B22', color: '#6e40c9', command: 'gh copilot' },
  { id: 'none', name: 'Terminal', icon: '\u2318', color: '#888888' },
]

export function getAgentPreset(id: string): AgentPreset | undefined {
  return AGENT_PRESETS.find(p => p.id === id)
}

/**
 * Presets the host drives through the Claude SDK channel rather than a raw pty:
 * the ones that open ClaudeScreen and answer `claude:getSessionState`.
 *
 * Navigation, the workspace store and every session list have to agree on this,
 * and for a while they each kept their own copy of the literal set.
 */
const SDK_AGENT_PRESETS = new Set<string>([
  'claude-code',
  'claude-code-v2',
  'claude-code-worktree',
  'codex-agent',
  'codex-agent-worktree',
  'openai-agent',
])

export function isSdkAgentPreset(preset: string | null | undefined): boolean {
  return !!preset && SDK_AGENT_PRESETS.has(preset)
}

export function isSdkAgentSession(terminal: Pick<TerminalInstance, 'agentPreset'>): boolean {
  return isSdkAgentPreset(terminal.agentPreset)
}

export function normalizeAgentPresetsFromHost(value: unknown): AgentPreset[] {
  if (!Array.isArray(value)) return []

  return value.flatMap(item => {
    if (typeof item === 'string') {
      const fallback = getAgentPreset(item)
      return fallback ? [fallback] : []
    }

    if (!item || typeof item !== 'object') return []

    const record = item as Record<string, unknown>
    const id = typeof record.id === 'string' ? record.id : ''
    if (!id) return []

    const fallback = getAgentPreset(id)
    return [{
      id,
      name: typeof record.name === 'string' && record.name.trim()
        ? record.name
        : fallback?.name ?? id,
      icon: typeof record.icon === 'string' && record.icon
        ? record.icon
        : fallback?.icon ?? '?',
      color: typeof record.color === 'string' && record.color
        ? record.color
        : fallback?.color ?? '#888888',
      command: typeof record.command === 'string'
        ? record.command
        : fallback?.command,
    }]
  })
}

// ============================================
//   Environment Variables
// ============================================

export interface EnvVariable {
  key: string
  value: string
  enabled: boolean
}

// ============================================
//   Workspace
// ============================================

export interface Workspace {
  id: string
  name: string
  alias?: string
  folderPath: string
  createdAt: number
  defaultAgent?: AgentPresetId
  envVars?: EnvVariable[]
  group?: string
  lastSdkSessionId?: string
}

// ============================================
//   Terminal Instance
// ============================================

/**
 * Note this is a *partial* view of the desktop's terminal record. The store
 * spreads whatever the host sends and sends it back unchanged, so fields absent
 * here still survive the round-trip — declaring one only means mobile reads it.
 *
 * `lastActivityTime`, `hasPendingAction`, `pendingPrompt` and `pendingImages`
 * used to be declared and were never read; `lastActivityTime` was stamped once
 * at creation and never updated, so it named something it did not hold. Session
 * recency now lives in `stores/recents-store`, where mobile actually maintains it.
 */
export interface TerminalInstance {
  id: string
  workspaceId: string
  type: 'terminal'
  agentPreset?: AgentPresetId
  title: string
  alias?: string
  pid?: number
  cwd: string
  scrollbackBuffer: string[]
  sdkSessionId?: string
  model?: string
  agentParams?: Record<string, string | number | boolean | null>
  worktreePath?: string
  branchName?: string
  worktreeBranch?: string
  worktreeMergedKind?: 'ancestor' | 'patch-equivalent' | 'ahead' | 'diverged' | 'unknown'
  /**
   * Set on a Procfile worker panel, and the only thing that marks one: the
   * desktop keeps `type: 'terminal'` and no agentPreset on these. The host never
   * spawns a PTY under this record's own id — each Procfile entry runs as
   * `${id}__w__${name}` — so opening one as a plain terminal attaches to
   * nothing. See utils/worker.
   */
  procfilePath?: string
}

/** One `name: command` line of a Procfile, as the host parses it. */
export interface WorkerProcfileEntry {
  name: string
  command: string
}

// ============================================
//   App State (workspace:load response)
// ============================================

export interface AppState {
  workspaces: Workspace[]
  activeWorkspaceId: string | null
  terminals: TerminalInstance[]
  activeTerminalId: string | null
  focusedTerminalId: string | null
}

// ============================================
//   PTY Types
// ============================================

export interface CreatePtyOptions {
  id: string
  cwd: string
  type: 'terminal'
  agentPreset?: AgentPresetId
  shell?: string
  customEnv?: Record<string, string>
}

export interface PtyOutput {
  id: string
  data: string
}

export interface PtyExit {
  id: string
  exitCode: number
}

export type TerminalViewportMode = 'desktop' | 'mobile'
export type TerminalViewportSource = 'desktop' | 'mobile'

export interface TerminalViewportState {
  mode: TerminalViewportMode
  cols: number
  rows: number
  updatedBy: TerminalViewportSource
  updatedAt: number
}

export interface SetViewportModeOptions {
  cols?: number
  rows?: number
  source: TerminalViewportSource
}

// ============================================
//   Claude Agent Types
// ============================================

export interface ClaudeMessage {
  remoteDetail?: { key: string; index: number }
  id: string
  sessionId: string
  role: 'user' | 'assistant' | 'system'
  content: string
  thinking?: string
  parentToolUseId?: string
  timestamp: number
  // Optimistic-send lifecycle for locally-originated user messages over the
  // remote protocol: 'sending' (ghosted) until the host acks via invoke-result,
  // then 'sent' (solid); 'failed' on invoke-error/timeout. Absent =
  // confirmed / host-originated message.
  status?: 'sending' | 'sent' | 'failed'
  // Raw payload as actually sent to the host (host image paths folded into the
  // text, inline images separate) so a 'failed' message can be re-delivered
  // without rebuilding it from the display content.
  sendPayload?: { messageText: string; images?: string[] }
  // Only definitely-unsent messages qualify. The budget survives manual retry
  // and history merges; reconnects must never create an unbounded send loop.
  reconnectRetry?: 'pending' | 'used'
  // Why a 'failed' send failed, shown next to the retry affordance. A bare
  // "failed to send" leaves the user unable to tell a dead link from a host
  // that rejected the message, which is the difference between retrying and
  // doing something else.
  failureReason?: string
  // The SDK's own context-compaction summary, replayed as a user turn. Carries
  // a user role but nothing the user wrote, so the UI collapses it.
  isCompactSummary?: boolean
}

export interface ClaudeToolCall {
  remoteDetail?: { key: string; index: number }
  id: string
  sessionId: string
  toolName: string
  input: Record<string, unknown>
  status: 'running' | 'completed' | 'error'
  result?: string
  description?: string
  denyReason?: string
  denied?: boolean
  parentToolUseId?: string
  /** The host retained full tool details and sent a bounded mobile preview. */
  payloadPreview?: { input?: boolean; result?: boolean }
  timestamp: number
}

export function isToolCall(item: ClaudeMessage | ClaudeToolCall): item is ClaudeToolCall {
  return 'toolName' in item
}

// ============================================
//   Claude Session Meta
// ============================================

export interface SessionMeta {
  /** Host-owned Fast opt-in and runtime state; absent on older hosts. */
  fastMode?: boolean
  supportsFastMode?: boolean
  fastModeState?: 'off' | 'pending' | 'on' | 'cooldown' | string
  fastModeDisabledReason?: string | null
  effortLevel?: string | null
  effort?: string | null
  /** Host-owned turn activity (Codex includes this even between output frames). */
  isStreaming?: boolean
  /** Host epoch milliseconds of the last output; null means none recorded. */
  lastDataAt?: number | null
  model?: string
  sdkSessionId?: string
  cwd?: string
  totalCost: number
  inputTokens: number
  outputTokens: number
  durationMs: number
  numTurns: number
  contextWindow: number
  // Where auto-compact fires, which is the budget a turn actually gets. The
  // model's own window can be far larger: opus-5 reports a 1m contextWindow
  // while a 300k auto-compact preset is what governs the session.
  autoCompactWindow?: number | null
  permissionMode?: string
  codexSandboxMode?: string | null
  codexApprovalPolicy?: string | null
  // Host-side turn lifecycle between the user send and the first model
  // frame: 'starting' (host received, preparing the request), 'queued',
  // 'waiting_for_api', 'compacting'. The host broadcasts null once the
  // model starts responding.
  runtimeStatus?: 'starting' | 'queued' | 'waiting_for_api' | 'compacting' | string | null
  runtimeMessage?: string | null
  runtimeStatusStartedAt?: number | null
}

export interface SessionStateSnapshot {
  pendingPermission?: PermissionRequest | null
  pendingAskUser?: AskUserRequest | null
  sessionId?: string
  messages?: (ClaudeMessage | ClaudeToolCall)[]
  isStreaming?: boolean
  streamingText?: string
  streamingThinking?: string
  meta?: SessionMeta
  // The host returns the authoritative model / permission mode at the top level
  // (not nested under meta); surface them so the client can adopt the host's
  // current model on focus refresh.
  model?: string
  permissionMode?: string
  codexSandboxMode?: string | null
  codexApprovalPolicy?: string | null
}

// ============================================
//   Claude Permission & Ask User
// ============================================

export interface PermissionRequest {
  toolUseId: string
  toolName: string
  input: Record<string, unknown>
  suggestions?: unknown[]
  decisionReason?: string
}

export interface PermissionResult {
  behavior: 'allow' | 'deny'
  updatedInput?: Record<string, unknown>
  message?: string
}

export interface AskUserQuestion {
  question: string
  header: string
  options: Array<{ label: string; description: string; preview?: string; markdown?: string }>
  multiSelect: boolean
}

export interface AskUserRequest {
  toolUseId: string
  questions: AskUserQuestion[]
}

// ============================================
//   Claude Stream Data
// ============================================

export interface ClaudeStreamData {
  text?: string
  thinking?: string
  parentToolUseId?: string
}

// ============================================
//   Claude Result
// ============================================

export interface ClaudeResult {
  subtype?: string
  totalCost?: number
  totalTokens?: number
  result?: unknown
  errors?: string[]
}

// ============================================
//   Saved Host (for mobile host management)
// ============================================

export interface SavedHost {
  id: string
  name: string
  address: string
  port: number
  fingerprint?: string
  useTLS?: boolean
  context?: {
    windowId?: string | null
  }
}

// ============================================
//   Profile
// ============================================

export interface ProfileEntry {
  id: string
  name: string
  type?: 'local' | 'remote'
  createdAt?: number
  updatedAt?: number
}

// ============================================
//   Color Presets (from BAT Desktop)
// ============================================

export const COLOR_PRESETS = [
  { id: 'novel', name: 'Novel (Default)', background: '#1f1d1a', foreground: '#dfdbc3', cursor: '#dfdbc3' },
  { id: 'dracula', name: 'Dracula', background: '#282a36', foreground: '#f8f8f2', cursor: '#f8f8f2' },
  { id: 'monokai', name: 'Monokai', background: '#272822', foreground: '#f8f8f2', cursor: '#f8f8f2' },
  { id: 'solarized-dark', name: 'Solarized Dark', background: '#002b36', foreground: '#839496', cursor: '#839496' },
  { id: 'nord', name: 'Nord', background: '#2e3440', foreground: '#d8dee9', cursor: '#d8dee9' },
  { id: 'one-dark', name: 'One Dark', background: '#282c34', foreground: '#abb2bf', cursor: '#abb2bf' },
] as const

export type ColorPresetId = typeof COLOR_PRESETS[number]['id']
