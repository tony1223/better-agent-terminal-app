/**
 * BAT WebSocket Protocol Types
 * Synced with BAT Desktop remote WebSocket protocol.
 *
 * V2 uses named `params` and canonical remote agent channels under `agent:*`.
 * Legacy v1 uses positional `args`.
 */

export type RemoteFrameType =
  | 'invoke'
  | 'invoke-result'
  | 'invoke-error'
  | 'event'
  | 'auth'
  | 'auth-result'
  | 'ping'
  | 'pong'

export interface RemoteFrame {
  type: RemoteFrameType
  id: string
  channel?: string
  args?: unknown[]
  params?: unknown
  protocols?: string[]
  protocol?: string
  compression?: string | string[]
  result?: unknown
  error?: string
  code?: string
  token?: string
  contextId?: string
  capabilities?: Record<string, unknown>
  toolPayloadPreview?: 1
  serverVersion?: string
}

export const REMOTE_PROTOCOL_V2 = 'bat-remote/v2'
export const REMOTE_PROTOCOL_LEGACY_V1 = 'bat-remote/legacy-v1'
export const REMOTE_COMPRESSION_GZIP = 'gzip'
export const REMOTE_COMPRESSION_NONE = 'none'

// Channels proxied to remote host (client can invoke)
export const PROXIED_CHANNELS = new Set([
  // App metadata + host self-update (drive the desktop host's updater remotely)
  'app:get-version',
  'app:check-update', 'app:install-update', 'app:relaunch',
  // Agent runtime (v2 canonical namespace)
  'agent:get-supported-session-types', 'agent:list-presets',
  'agent:start-session', 'agent:resume-session', 'agent:send-message',
  'agent:stop-session', 'agent:abort-session', 'agent:reset-session',
  'agent:reload-session',
  'agent:rewind-to-prompt', 'agent:stop-task', 'agent:rest-session',
  'agent:wake-session', 'agent:is-resting', 'agent:fork-session',
  'agent:list-sessions',
  'agent:set-model', 'agent:set-effort', 'agent:set-fast-mode', 'agent:set-permission-mode',
  'agent:set-codex-sandbox-mode', 'agent:set-codex-approval-policy',
  'agent:set-auto-continue', 'agent:get-auto-continue',
  'agent:get-supported-models', 'agent:get-supported-efforts',
  'agent:get-supported-codex-sandbox-modes',
  'agent:get-supported-codex-approval-policies',
  'agent:get-supported-commands', 'agent:get-supported-agents',
  'agent:get-session-state', 'agent:sync-session', 'agent:get-session-meta', 'agent:get-account-info',
  'agent:get-context-usage', 'agent:get-worktree-status',
  'agent:cleanup-worktree', 'agent:resolve-permission',
  'agent:resolve-ask-user', 'agent:archive-messages',
  'agent:load-archived', 'agent:clear-archive',
  'agent:fetch-subagent-messages', 'agent:scan-skills',
  'agent:auth-login', 'agent:auth-status', 'agent:auth-logout',
  'agent:auth-login-start', 'agent:auth-login-submit-code', 'agent:auth-login-cancel',
  'agent:account-list', 'agent:account-import-current',
  'agent:account-login-new', 'agent:account-switch',
  'agent:account-remove', 'agent:account-mark-warning-shown',
  'agent:get-cli-path',
  // Codex accounts (host-owned)
  'codex:account-list', 'codex:account-switch',
  'codex:auth-login-device-start', 'codex:auth-login-device-poll', 'codex:auth-login-device-cancel',
  // PTY
  'pty:create', 'pty:write', 'pty:read-buffer', 'pty:resize',
  'pty:get-viewport-state', 'pty:set-viewport-mode', 'pty:set-viewport-size',
  'pty:kill', 'pty:restart', 'pty:get-cwd',
  // Procfile worker panels (host-owned processes and their shared log)
  'worker:buffer-init', 'worker:buffer-append', 'worker:buffer-read-all', 'worker:buffer-clear',
  'worker:procfile-load', 'worker:procfile-start', 'worker:procfile-stop',
  // Standalone worktree operations
  'worktree:create', 'worktree:remove', 'worktree:status', 'worktree:merge', 'worktree:rehydrate',
  // Workspace
  'workspace:save', 'workspace:load', 'workspace:summary',
  // Settings
  'settings:save', 'settings:load', 'settings:get-shell-path',
  // GitHub
  'github:check-cli', 'github:pr-list', 'github:issue-list', 'github:pr-view', 'github:issue-view',
  'github:pr-comment', 'github:issue-comment',
  // Git
  'git:branch', 'git:log', 'git:diff', 'git:diff-files', 'git:status', 'git:get-github-url', 'git:getRoot',
  // FS
  'fs:readdir', 'fs:readFile', 'fs:search', 'fs:watch', 'fs:unwatch',
  'fs:home', 'fs:list-dirs', 'fs:mkdir', 'fs:quick-locations',
  'fs:upload-tmp-begin', 'fs:upload-tmp-chunk', 'fs:upload-tmp-end', 'fs:upload-tmp-abort',
  'image:read-as-data-url',
  // OpenAI direct agent settings
  'openai:list-sessions', 'openai:get-api-key-status', 'openai:set-api-key',
  'openai:clear-api-key', 'openai:compact-now',
  // Snippet
  'snippet:getAll', 'snippet:getById', 'snippet:create', 'snippet:update',
  'snippet:delete', 'snippet:toggleFavorite', 'snippet:search',
  'snippet:getCategories', 'snippet:getFavorites', 'snippet:getByWorkspace',
  // Profile
  'profile:list', 'profile:load', 'profile:load-snapshot', 'profile:get-active-ids', 'profile:activate', 'profile:deactivate',
])

// Events pushed from host to remote clients
export const PROXIED_EVENTS = new Set([
  'pty:output', 'pty:exit', 'pty:viewport-state',
  'agent:message', 'agent:tool-use', 'agent:tool-result',
  'agent:stream', 'agent:result', 'agent:turn-end', 'agent:error',
  'agent:status', 'agent:permission-request', 'agent:permission-resolved',
  'agent:ask-user', 'agent:ask-user-resolved', 'agent:modeChange',
  'agent:history', 'agent:resume-loading', 'agent:prompt-suggestion',
  'agent:session-reset', 'agent:worktree-info', 'agent:rate-limit',
  // Host-wide quota, not session-scoped — the only event here with no
  // sessionId. Dropping it was why the 5h/7d chips never appeared.
  'agent:usage',
  'fs:changed',
  'profile:changed',
  'workspace:detached', 'workspace:reattached', 'workspace:reload',
  'system:resume',
])
