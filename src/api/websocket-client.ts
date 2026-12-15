/**
 * WebSocket Client for BAT Remote Protocol
 * Reference: BAT Desktop electron/remote/remote-client.ts
 *
 * Supports wss:// with SHA-256 certificate fingerprint pinning via native TLS module.
 * Falls back to plain ws:// when TLS is not requested.
 * Implements auth, request-response correlation, event dispatch, and exponential backoff reconnect.
 */

import {
  PROXIED_EVENTS,
  REMOTE_COMPRESSION_GZIP,
  REMOTE_COMPRESSION_NONE,
  REMOTE_PROTOCOL_LEGACY_V1,
  REMOTE_PROTOCOL_V2,
  type RemoteFrame,
} from './protocol'
import { TLSWebSocket } from '@/native/tls-websocket'
import { dlog } from '@/utils/debug-log'
import { recoveryEvent, recoverySpan } from '@/utils/recovery-diagnostics'
import { supportsMobileSync } from '@/utils/host-version'

export type ConnectionStatus =
  | 'disconnected'
  | 'connecting'
  | 'authenticating'
  | 'connected'
  | 'reconnecting'
  | 'error'

interface PendingInvoke {
  resolve: (result: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

interface PendingPing {
  resolve: () => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

type EventHandler = (...args: unknown[]) => void
type StatusListener = (status: ConnectionStatus) => void
export type ChannelTransport = Pick<WebSocketClient, 'invoke' | 'invokeParams' | 'on'>
type RemoteProtocol = typeof REMOTE_PROTOCOL_V2 | typeof REMOTE_PROTOCOL_LEGACY_V1
type RemoteCompression = typeof REMOTE_COMPRESSION_GZIP | typeof REMOTE_COMPRESSION_NONE

export interface RemoteClientContext {
  windowId?: string | null
  clientInfo?: object | null
}

const AUTH_TIMEOUT_MS = 10_000
const CONNECT_TIMEOUT_MS = 15_000
const INVOKE_TIMEOUT_MS = 30_000
const HEARTBEAT_MS = 10_000
// A mobile socket dies quietly — Wi-Fi/LTE handoff, carrier NAT dropping an
// idle mapping, the host sleeping — and the OS keeps calling it open. With a
// ping going out every HEARTBEAT_MS, silence this long means the link is gone
// no matter what readyState claims.
const LIVENESS_TIMEOUT_MS = 25_000
// A round trip on a congested LTE link routinely takes several seconds — a
// 200-byte get-session-state has been measured at 4.9s — so the old 3s probe
// was below the normal latency of the network it was meant to be judging, and
// answered "dead" for links that were merely slow.
const PROBE_TIMEOUT_MS = 10_000
// And one unanswered probe still isn't a verdict. Tearing down a working
// socket costs a reconnect plus every in-flight request; waiting one more
// round costs PROBE_TIMEOUT_MS. Only a link that misses twice in a row is
// gone.
const PROBE_FAILURES_BEFORE_CLOSE = 2
// Above this, a frame takes long enough to clear a phone's uplink that
// everything queued behind it — including our own heartbeat pings — waits for
// it. See queueDrainEstimateMs.
const LARGE_FRAME_BYTES = 256 * 1024
// A deliberately pessimistic mobile uplink, ~200 kbit/s. This is not used to
// predict anything; it exists so a big frame gets a deadline it can actually
// meet, and so the liveness check knows how long to stop drawing conclusions.
const SLOW_UPLINK_BYTES_PER_MS = 25
// However bad the link, stop waiting eventually.
const MAX_DRAIN_GRACE_MS = 4 * 60_000
const RECONNECT_BASE_MS = 1_000
const RECONNECT_MAX_MS = 30_000

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function canonicalRemoteChannel(channel: string): string {
  const rest = channel.startsWith('claude:') ? channel.slice('claude:'.length) : null
  if (!rest || rest === 'list-presets') return channel
  return `agent:${rest}`
}

function legacyRemoteChannel(channel: string): string {
  if (channel === 'agent:list-presets' || channel === 'agent:get-supported-session-types') {
    return channel
  }
  return channel.startsWith('agent:')
    ? `claude:${channel.slice('agent:'.length)}`
    : channel
}

function valueAt(record: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : null
}

function summarizeRemoteValue(value: unknown): string {
  if (Array.isArray(value)) return `array(${value.length})`
  const record = asRecord(value)
  if (!record) return value == null ? String(value) : typeof value
  const parts = Object.keys(record).slice(0, 8).map(key => {
    const field = record[key]
    return Array.isArray(field) ? `${key}:array(${field.length})` : `${key}:${field == null ? String(field) : typeof field}`
  })
  return `{${parts.join(',')}}`
}

export function isRemoteMethodNotFound(error: Error): boolean {
  return /method not found/i.test(error.message)
}

export function eventParamsToArgs(channel: string, params: unknown): unknown[] {
  if (Array.isArray(params)) return params
  const record = asRecord(params)
  if (!record) return params === undefined ? [] : [params]

  switch (canonicalRemoteChannel(channel)) {
    case 'pty:output':
      return [valueAt(record, 'id'), valueAt(record, 'data')]
    case 'pty:exit':
      return [valueAt(record, 'id'), valueAt(record, 'exitCode')]
    case 'pty:viewport-state':
      return [valueAt(record, 'id'), valueAt(record, 'state')]
    case 'agent:session-reset':
      return [valueAt(record, 'sessionId')]
    case 'agent:message':
      return [valueAt(record, 'sessionId'), valueAt(record, 'message')]
    case 'agent:tool-use':
      return [valueAt(record, 'sessionId'), valueAt(record, 'toolCall')]
    case 'agent:tool-result':
      return [valueAt(record, 'sessionId'), valueAt(record, 'result')]
    case 'agent:stream':
      return [valueAt(record, 'sessionId'), valueAt(record, 'data')]
    case 'agent:result':
      return [valueAt(record, 'sessionId'), valueAt(record, 'result')]
    case 'agent:turn-end':
      return [valueAt(record, 'sessionId'), valueAt(record, 'payload')]
    case 'agent:error':
      return [valueAt(record, 'sessionId'), valueAt(record, 'error')]
    case 'agent:status':
      return [valueAt(record, 'sessionId'), valueAt(record, 'meta')]
    case 'agent:modeChange':
      return [valueAt(record, 'sessionId'), valueAt(record, 'mode')]
    case 'agent:history':
      return [valueAt(record, 'sessionId'), record.items ?? record.payload ?? null]
    case 'agent:resume-loading':
      return [valueAt(record, 'sessionId'), record.loading ?? record.payload ?? null]
    case 'agent:permission-request':
    case 'agent:ask-user':
      return [valueAt(record, 'sessionId'), valueAt(record, 'data')]
    case 'agent:permission-resolved':
    case 'agent:ask-user-resolved':
      return [valueAt(record, 'sessionId'), valueAt(record, 'toolUseId')]
    case 'agent:prompt-suggestion':
      return [valueAt(record, 'sessionId'), valueAt(record, 'suggestion')]
    case 'agent:worktree-info':
      return [valueAt(record, 'sessionId'), valueAt(record, 'payload')]
    case 'agent:rate-limit':
      return [valueAt(record, 'sessionId'), valueAt(record, 'info')]
    case 'agent:usage':
      return [valueAt(record, 'payload')]
    default:
      return [params]
  }
}

/**
 * Roughly how long `bytes` could sit in the send queue on a bad mobile uplink,
 * or 0 for a frame small enough that the question doesn't arise.
 *
 * Deliberately generous. Being wrong high costs a slower reconnect on a link
 * that really did die; being wrong low kills a healthy connection in the middle
 * of an upload, which is the failure this exists to prevent.
 */
function queueDrainEstimateMs(bytes: number): number {
  if (bytes < LARGE_FRAME_BYTES) return 0
  return Math.min(Math.round(bytes / SLOW_UPLINK_BYTES_PER_MS), MAX_DRAIN_GRACE_MS)
}

export class WebSocketClient {
  private ws: TLSWebSocket | null = null
  private pending: Map<string, PendingInvoke> = new Map()
  private pendingPings: Map<string, PendingPing> = new Map()
  private listeners: Map<string, Set<EventHandler>> = new Map()
  private statusListeners: Set<StatusListener> = new Set()
  private _status: ConnectionStatus = 'disconnected'
  private _counter = 0
  private _error: string | null = null
  private protocol: RemoteProtocol = REMOTE_PROTOCOL_LEGACY_V1
  private capabilities: Record<string, unknown> = {}
  serverVersion: string | null = null

  get supportsMobileSync(): boolean { return supportsMobileSync(this.serverVersion) }

  get supportsProfileContext(): boolean {
    return this.protocol === REMOTE_PROTOCOL_V2 && this.capabilities.profileContext === 1
  }

  get profileCacheKey(): string {
    return `${this.host}:${this.port}/${this.fingerprint ?? 'ws'}`
  }

  scoped(contextId: string): ChannelTransport {
    const generation = this.generation
    const current = () => {
      if (generation !== this.generation || !this.isConnected) throw new Error('Profile connection changed')
    }
    return {
      invoke: async <T = unknown>(channel: string, ...args: unknown[]) => {
        current()
        return this.invokeWithContext<T>(contextId, channel, args)
      },
      invokeParams: async <T = unknown>(channel: string, params: unknown, args: unknown[] = [], opts?: { timeoutMs?: number }) => {
        current()
        return this.invokeParams<T>(channel, params, args, { ...opts, contextId })
      },
      on: (channel, handler) => this.on(`${contextId}/${canonicalRemoteChannel(channel)}`, handler),
    }
  }

  // Connection params
  private host = ''
  private port = 0
  private token = ''
  private fingerprint: string | null = null
  private useTLS = false
  private label = ''
  private context: RemoteClientContext | null = null
  private shouldReconnect = false
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectAttempt = 0
  private generation = 0
  private compression: RemoteCompression = REMOTE_COMPRESSION_NONE
  // Set once this client has authenticated at least once. Everything after
  // that is a *drop* and gets retried; a first attempt that never got in is a
  // failure the caller reports to the user instead.
  private sessionEstablished = false
  private connectInFlight = false
  private cancelConnect: (() => void) | null = null

  // Heartbeat
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private lastFrameAt = 0
  // While a large frame is plausibly still going out, silence on the wire says
  // nothing about the link — see sendFrame.
  private outboundDrainUntil = 0
  private activeProbe: { generation: number; promise: Promise<boolean> } | null = null
  private probeFailures = 0

  get status(): ConnectionStatus {
    return this._status
  }

  get error(): string | null {
    return this._error
  }

  get isConnected(): boolean {
    return this._status === 'connected' && this.ws?.isOpen === true
  }

  /**
   * Whether a drop is being retried in the background.
   *
   * The UI uses this to tell "we're coming back" apart from "this session is
   * over" — the first must keep the user where they were, the second sends
   * them back to the host list.
   */
  get willRetry(): boolean {
    return this.shouldReconnect && this.sessionEstablished
  }

  get connectionInfo(): { host: string; port: number; tls: boolean; compression: RemoteCompression } | null {
    if (!this.isConnected) return null
    return { host: this.host, port: this.port, tls: this.useTLS, compression: this.compression }
  }

  get clientContext(): RemoteClientContext | null {
    return this.context
  }

  // ============================================
  //   Status Management
  // ============================================

  private setStatus(status: ConnectionStatus, error?: string) {
    this._status = status
    this._error = error ?? null
    for (const listener of this.statusListeners) {
      listener(status)
    }
  }

  onStatusChange(listener: StatusListener): () => void {
    this.statusListeners.add(listener)
    return () => { this.statusListeners.delete(listener) }
  }

  // ============================================
  //   Connect / Disconnect
  // ============================================

  connect(
    host: string,
    port: number,
    token: string,
    label?: string,
    fingerprint?: string | null,
    context?: RemoteClientContext | null,
    useTLS?: boolean,
  ): Promise<boolean> {
    if (this.ws) this.disconnect()

    this.host = host
    this.port = port
    this.token = token
    this.fingerprint = fingerprint ?? null
    this.useTLS = useTLS ?? !!this.fingerprint
    this.label = label || `BAT-Mobile-${Date.now()}`
    this.context = context ?? null
    this.shouldReconnect = true
    this.sessionEstablished = false
    this.reconnectAttempt = 0
    this.protocol = REMOTE_PROTOCOL_LEGACY_V1
    this.compression = REMOTE_COMPRESSION_NONE
    this.generation++

    return this.attemptConnect()
  }

  disconnect(): void {
    this.shouldReconnect = false
    this.sessionEstablished = false
    this.cancelConnect?.()
    this.generation++
    this.stopHeartbeat()

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }

    this.failPending(new Error('Disconnected'))

    if (this.ws) {
      this.ws.close(1000, 'client disconnect')
      this.ws = null
    }

    this.setStatus('disconnected')
  }

  // ============================================
  //   Internal Connect
  // ============================================

  // Single-flight wrapper: a foreground resume, a parked backoff timer and a
  // close handler can all decide to reconnect at the same moment, and two live
  // sockets would fight over the same session.
  private async attemptConnect(): Promise<boolean> {
    if (this.connectInFlight) return false
    this.connectInFlight = true
    try {
      return await this.doConnect()
    } finally {
      this.connectInFlight = false
    }
  }

  private doConnect(): Promise<boolean> {
    return new Promise((resolve) => {
      const gen = this.generation
      const endConnect = recoverySpan('socket.connect', { generation: gen, attempt: this.reconnectAttempt, tls: this.useTLS })
      this.setStatus('connecting')

      const scheme = this.useTLS ? 'wss' : 'ws'
      const url = `${scheme}://${this.host}:${this.port}`
      dlog('WS', `connecting to ${url} (TLS=${this.useTLS}, pin=${!!this.fingerprint})`)

      const ws = new TLSWebSocket()
      this.ws = ws

      let authResolved = false
      let retired = false
      let authTimeout: ReturnType<typeof setTimeout>
      const current = () => !retired && gen === this.generation && this.ws === ws
      const cancel = () => {
        retired = true
        clearTimeout(authTimeout)
        this.cancelConnect = null
        authResolved = true
        endConnect('cancelled')
        resolve(false)
      }
      this.cancelConnect = cancel
      const armDeadline = (stage: 'connect' | 'auth', timeoutMs: number) => setTimeout(() => {
        if (!authResolved && current()) {
          authResolved = true
          retired = true
          this.cancelConnect = null
          endConnect(`${stage}-timeout`)
          dlog('!WS', `${stage} timeout waiting for server response`, { host: this.host, port: this.port, tls: this.useTLS })
          this.setFailedStatus(stage === 'connect' ? 'Connection timeout' : 'Authentication timeout')
          ws.close()
          resolve(false)
        }
      }, timeoutMs)
      authTimeout = armDeadline('connect', CONNECT_TIMEOUT_MS)

      ws.connect(url, this.fingerprint, {
        onOpen: () => {
          if (!current() || authResolved) return
          clearTimeout(authTimeout)
          authTimeout = armDeadline('auth', AUTH_TIMEOUT_MS)
          recoveryEvent('socket.open', { generation: gen })
          dlog('WS', 'socket opened, sending auth...')
          this.setStatus('authenticating')
          const authFrame: RemoteFrame = {
            type: 'auth',
            id: this.nextId(),
            token: this.token,
            protocols: [REMOTE_PROTOCOL_V2, REMOTE_PROTOCOL_LEGACY_V1],
            compression: ws.supportsGzip ? [REMOTE_COMPRESSION_GZIP] : [],
            toolPayloadPreview: 1,
            args: this.context ? [this.label, this.context] : [this.label],
          }
          ws.send(JSON.stringify(authFrame))
        },

        onMessage: (data: string) => {
          if (!current()) return
          // Any frame proves the link is alive — that is what the heartbeat
          // watches, so record it before we care what the frame says.
          this.lastFrameAt = Date.now()
          let frame: RemoteFrame
          try {
            frame = JSON.parse(data)
          } catch {
            return
          }

          if (frame.type === 'auth-result') {
            clearTimeout(authTimeout)
            this.cancelConnect = null
            if (!authResolved) {
              authResolved = true
              if (frame.error) {
                retired = true
                endConnect('auth-rejected')
                dlog('!WS', `auth failed: ${frame.error}`)
                // A rejected token stays rejected: retrying would hammer the
                // host and keep the user staring at a spinner instead of the
                // error that tells them to re-pair.
                this.shouldReconnect = false
                this.setStatus('error', frame.error)
                ws.close()
                resolve(false)
              } else {
                this.protocol = frame.protocol === REMOTE_PROTOCOL_V2
                  ? REMOTE_PROTOCOL_V2
                  : REMOTE_PROTOCOL_LEGACY_V1
                this.compression = frame.compression === REMOTE_COMPRESSION_GZIP
                  ? REMOTE_COMPRESSION_GZIP
                  : REMOTE_COMPRESSION_NONE
                dlog('WS', `auth success, connected! protocol=${this.protocol} compression=${this.compression}`)
                this.sessionEstablished = true
                this.capabilities = frame.capabilities ?? {}
                this.serverVersion = typeof frame.serverVersion === 'string' ? frame.serverVersion : null
                endConnect('connected', { hostVersion: this.serverVersion, replay: this.supportsMobileSync })
                this.setStatus('connected')
                this.reconnectAttempt = 0
                this.startHeartbeat()
                resolve(true)
              }
            }
            return
          }

          if (frame.type === 'invoke-result' || frame.type === 'invoke-error') {
            const pending = this.pending.get(frame.id)
            if (pending) {
              clearTimeout(pending.timer)
              this.pending.delete(frame.id)
              if (frame.type === 'invoke-error') {
                pending.reject(Object.assign(new Error(frame.error || 'Remote invoke failed'), { code: frame.code }))
              } else {
                pending.resolve(frame.result)
              }
            }
            return
          }

          if (frame.type === 'pong') {
            const pendingPing = this.pendingPings.get(frame.id)
            if (pendingPing) {
              clearTimeout(pendingPing.timer)
              this.pendingPings.delete(frame.id)
              pendingPing.resolve()
            }
            return
          }

          if (frame.type === 'event' && frame.channel) {
            const channel = canonicalRemoteChannel(frame.channel)
            if (!PROXIED_EVENTS.has(frame.channel) && !PROXIED_EVENTS.has(channel) && channel !== 'profile:status' && channel !== 'agent:sync-event') return
            const handlers = this.listeners.get(frame.contextId ? `${frame.contextId}/${channel}` : channel)
            if (handlers) {
              const args = frame.params !== undefined
                ? eventParamsToArgs(channel, frame.params)
                : frame.args || []
              for (const handler of handlers) {
                try {
                  handler(...args)
                } catch (e) {
                  console.warn(`[WS] Event handler error for ${frame.channel}:`, e)
                }
              }
            }
          }
        },

        onClose: (code: number, reason: string) => {
          if (!current()) return
          retired = true
          this.cancelConnect = null
          endConnect('closed', { code })
          recoveryEvent('socket.closed', { generation: gen, code, status: this._status })
          const closeTag = authResolved && this._status === 'connected' ? 'WS' : '!WS'
          dlog(closeTag, `socket closed: code=${code} reason=${reason}`, { status: this._status, authResolved })
          clearTimeout(authTimeout)
          this.stopHeartbeat()
          this.failPending(new Error('Connection closed'))

          // Retry on every drop this client suffers after it once got in —
          // including one that lands mid-auth on a retry. Requiring the
          // *current* attempt to have reached 'connected' is what used to
          // strand the app on a dead socket until it was restarted.
          if (this.willRetry) {
            if (!authResolved) {
              authResolved = true
              resolve(false)
            }
            this.setStatus('reconnecting')
            this.scheduleReconnect(gen)
          } else if (!authResolved) {
            authResolved = true
            this.setStatus('error', 'Connection closed before auth')
            resolve(false)
          } else {
            this.setStatus('disconnected')
          }
        },

        onError: (message: string) => {
          if (!current()) return
          endConnect('error')
          recoveryEvent('socket.error', { generation: gen, status: this._status })
          dlog('!WS', `socket error: ${message}`)

          if (message.includes('TLS fingerprint mismatch')) {
            clearTimeout(authTimeout)
            if (!authResolved) {
              authResolved = true
              retired = true
              this.cancelConnect = null
              this.shouldReconnect = false
              this.setStatus('error', message)
              ws.close()
              resolve(false)
            }
            return
          }

          if (!authResolved) {
            clearTimeout(authTimeout)
            authResolved = true
            retired = true
            this.cancelConnect = null
            this.setFailedStatus(message || 'Connection failed')
            ws.close()
            resolve(false)
          } else if (this._status === 'connected') {
            // Native onFailure need not be followed by onClose. A known broken
            // socket must not wait another heartbeat/liveness window to retry.
            this.handleSilentDrop('Socket error')
          }
        },
      })
    })
  }

  // A failed attempt means different things before and after a session
  // exists: the first is an error the user acts on, the rest are just this
  // retry not landing — surfacing those as 'error' made the UI flash a
  // failure (and tear the session down) between attempts.
  private setFailedStatus(message: string) {
    if (this.willRetry) this.setStatus('reconnecting')
    else this.setStatus('error', message)
  }

  private failPending(error: Error) {
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
    this.rejectPendingPings(error)
  }

  // ============================================
  //   Reconnection (exponential backoff + jitter)
  // ============================================

  // Called when the app returns to the foreground. Background suspension
  // freezes timers and the OS silently kills sockets: a dead socket can
  // still report 'connected' (the close was never delivered), and a
  // scheduled reconnect may sit on a stale backoff delay. Only probe a fresh
  // connection; stale or closed sockets must reconnect without waiting for
  // suspended heartbeat/probe timers or a native close callback.
  resume(): void {
    recoveryEvent('socket.resume', { status: this._status, connecting: this.connectInFlight,
      silentMs: Date.now() - this.lastFrameAt, socketOpen: this.ws?.isOpen ?? false })
    if (!this.shouldReconnect || this.connectInFlight) return
    if (this._status === 'connected') {
      const silentFor = Date.now() - this.lastFrameAt
      if (this.ws?.isOpen && silentFor < LIVENESS_TIMEOUT_MS) {
        void this.checkConnection()
        return
      }
      dlog('WS', `resume: reconnecting stale/closed socket (silent ${silentFor}ms)`)
      const staleSocket = this.ws
      // Invalidate the old socket's callbacks and profile transports before
      // closing it: a late close/reply must not affect the replacement.
      this.generation++
      this.ws = null
      this.stopHeartbeat()
      this.outboundDrainUntil = 0
      this.failPending(new Error('Connection stale after foreground resume'))
      staleSocket?.close(4000, 'foreground reconnect')
    }
    if (!this.sessionEstablished) return
    // Backgrounded timers don't fire, so a parked attempt can be minutes stale
    // — and an attempt that failed while we were away left the client sitting
    // in 'error'. Either way the useful move on foreground is to try now.
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.reconnectAttempt = 0
    this.setStatus('reconnecting')
    this.retryUntilConnected(this.generation)
  }

  private retryUntilConnected(gen: number): void {
    void this.attemptConnect()
      .then(ok => {
        if (!ok && this.shouldReconnect && gen === this.generation) this.scheduleReconnect(gen)
      })
      .catch(() => {
        if (this.shouldReconnect && gen === this.generation) this.scheduleReconnect(gen)
      })
  }

  private scheduleReconnect(gen: number) {
    if (this.reconnectTimer) return
    if (gen !== this.generation) return

    this.reconnectAttempt++
    const base = Math.min(RECONNECT_BASE_MS * Math.pow(2, this.reconnectAttempt - 1), RECONNECT_MAX_MS)
    const jitter = base * (0.75 + Math.random() * 0.5)
    const delay = Math.round(jitter)
    recoveryEvent('socket.retry-scheduled', { generation: gen, attempt: this.reconnectAttempt, delayMs: delay })

    dlog('WS', `reconnect #${this.reconnectAttempt} in ${delay}ms`)

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (!this.shouldReconnect || gen !== this.generation) return
      // A resume() may have got us back in while this was parked.
      if (this._status === 'connected') return
      this.retryUntilConnected(gen)
    }, delay)
  }

  // ============================================
  //   Heartbeat
  // ============================================

  private startHeartbeat() {
    this.stopHeartbeat()
    this.lastFrameAt = Date.now()
    // Misses are counted against one socket, not carried into its replacement.
    this.probeFailures = 0
    this.heartbeatTimer = setInterval(() => this.heartbeatTick(), HEARTBEAT_MS)
  }

  /**
   * Keep the path warm *and* watch what comes back.
   *
   * The old heartbeat only sent pings and never looked at the answers, so a
   * half-open socket — the normal way a phone loses a connection — stayed
   * 'connected' forever: every request sat out its full 30s timeout and
   * nothing ever reconnected until the user backgrounded the app.
   */
  private heartbeatTick() {
    if (this._status !== 'connected') return

    if (!this.ws?.isOpen) {
      // Gone without a close frame ever reaching us; nothing else will
      // notice, so drive the reconnect from here.
      dlog('!WS', 'heartbeat: socket is no longer open')
      this.handleSilentDrop('Connection lost')
      return
    }

    const silentFor = Date.now() - this.lastFrameAt
    const draining = Date.now() < this.outboundDrainUntil
    if (silentFor > LIVENESS_TIMEOUT_MS && !draining) {
      dlog('!WS', `heartbeat: no frame for ${silentFor}ms, closing`)
      this.handleSilentDrop('heartbeat timeout')
      return
    }
    if (silentFor > LIVENESS_TIMEOUT_MS) {
      // Not evidence of anything: our pings are stuck behind a large upload, so
      // nobody has been asked a question to stay silent about. A dead socket is
      // still caught here — the in-flight invoke times out and probes.
      dlog('WS', `heartbeat: silent ${silentFor}ms but still draining a large frame`)
    }

    this.sendFrame({ type: 'ping', id: this.nextId() })
  }

  private handleSilentDrop(reason: string) {
    const staleSocket = this.ws
    // close() removes native event listeners immediately. Own the transition
    // here, invalidate late callbacks, and never wait for a native onClose.
    this.generation++
    this.ws = null
    this.outboundDrainUntil = 0
    this.stopHeartbeat()
    this.failPending(new Error(reason))
    staleSocket?.close(4000, reason)
    recoveryEvent('socket.drop', { generation: this.generation, reason })
    if (this.willRetry) {
      this.setStatus('reconnecting')
      this.scheduleReconnect(this.generation)
    } else {
      this.setStatus('disconnected')
    }
  }

  private stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  /**
   * A request that timed out is the loudest evidence of a half-open socket:
   * the frame went out and nothing came back. Probe once so the *next*
   * request isn't spent discovering the same thing.
   */
  private probeAfterFailure() {
    if (this._status !== 'connected') return
    void this.checkConnection(PROBE_TIMEOUT_MS)
  }

  checkConnection(timeoutMs = PROBE_TIMEOUT_MS): Promise<boolean> {
    if (!this.isConnected) {
      return Promise.resolve(false)
    }
    // Resume, screen focus and RPC timeouts can all ask at once. One missed
    // round trip must count only once, and an old socket must never lend its
    // pending result to a newly connected socket.
    if (this.activeProbe?.generation === this.generation) return this.activeProbe.promise

    const probe = { generation: this.generation, promise: this.runConnectionProbe(timeoutMs) }
    this.activeProbe = probe
    void probe.promise.finally(() => {
      if (this.activeProbe === probe) this.activeProbe = null
    })
    return probe.promise
  }

  private runConnectionProbe(timeoutMs: number): Promise<boolean> {
    this.ws?.inspectTransport()
    const id = this.nextId()
    const frame: RemoteFrame = { type: 'ping', id }
    const endProbe = recoverySpan('socket.probe', { id, timeoutMs })
    dlog('WS', `health check ping id=${id}`)

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingPings.delete(id)
        this.ws?.inspectTransport()
        // Our own large upload is still clearing the uplink, so the probe was
        // queued behind it and never reached the host. Nothing was asked, so
        // the silence says nothing — don't count it against the link.
        if (Date.now() < this.outboundDrainUntil) {
          endProbe('upload-draining')
          dlog('WS', `health check timeout id=${id} while draining a large frame, not counted`)
          resolve(false)
          return
        }
        this.probeFailures += 1
        const verdict = this.probeFailures >= PROBE_FAILURES_BEFORE_CLOSE
        dlog('!WS', `health check timeout id=${id} after ${timeoutMs}ms `
          + `(${this.probeFailures}/${PROBE_FAILURES_BEFORE_CLOSE})`
          + `${verdict ? ', closing' : ', giving it one more round'}`)
        endProbe('timeout', { failures: this.probeFailures, silentMs: Date.now() - this.lastFrameAt,
          pendingRequests: this.pending.size })
        if (verdict && this.ws && this._status === 'connected') {
          this.handleSilentDrop('health check timeout')
        }
        resolve(false)
      }, timeoutMs)

      this.pendingPings.set(id, {
        resolve: () => {
          endProbe('pong')
          dlog('WS', `health check pong id=${id}`)
          // A link that answers has earned back its full allowance.
          this.probeFailures = 0
          resolve(true)
        },
        reject: (error: Error) => {
          endProbe('disconnected')
          dlog('!WS', `health check failed id=${id}: ${error.message}`)
          resolve(false)
        },
        timer,
      })

      this.sendFrame(frame)
    })
  }

  // ============================================
  //   Invoke (Request-Response)
  // ============================================

  invoke<T = unknown>(channel: string, ...args: unknown[]): Promise<T> {
    return this.invokeWithContext<T>(undefined, channel, args)
  }

  private invokeWithContext<T>(contextId: string | undefined, channel: string, args: unknown[]): Promise<T> {
    if (!this.isConnected) {
      return Promise.reject(new Error('Not connected to remote server'))
    }

    const frameChannel = this.protocol === REMOTE_PROTOCOL_V2
      ? canonicalRemoteChannel(channel)
      : legacyRemoteChannel(channel)
    const frame: RemoteFrame = { type: 'invoke', id: this.nextId(), channel: frameChannel, args, ...(contextId ? { contextId } : {}) }
    const endInvoke = recoverySpan('rpc', { id: frame.id, channel: frameChannel, contextId })
    dlog('WS_INVOKE', `send ${frame.channel} id=${frame.id} args=${args.length}`)

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(frame.id)
        endInvoke('timeout')
        dlog('!WS_INVOKE', `timeout ${frame.channel} id=${frame.id}`)
        this.probeAfterFailure()
        reject(new Error(`Remote invoke timeout: ${channel}`))
      }, INVOKE_TIMEOUT_MS)

      this.pending.set(frame.id, {
        resolve: (result: unknown) => {
          endInvoke('ok')
          dlog('WS_INVOKE', `result ${frame.channel} id=${frame.id} ${summarizeRemoteValue(result)}`)
          resolve(result as T)
        },
        reject: (error: Error) => {
          endInvoke('error')
          dlog('!WS_INVOKE', `error ${frame.channel} id=${frame.id}: ${error.message}`)
          reject(error)
        },
        timer,
      })

      this.sendFrame(frame)
    })
  }

  invokeParams<T = unknown>(
    channel: string,
    params: unknown,
    legacyArgs: unknown[] = [],
    opts?: { timeoutMs?: number; contextId?: string },
  ): Promise<T> {
    if (!this.isConnected) {
      return Promise.reject(new Error('Not connected to remote server'))
    }

    const timeoutMs = opts?.timeoutMs ?? INVOKE_TIMEOUT_MS

    // v2 carries `params` only. The host's invoke_params_for_protocol reaches
    // for `args` solely when `params` is absent, so sending both put a second
    // copy of every payload on the wire for the host to discard — and on the
    // biggest thing this app sends, an inline image, that was the difference
    // between 273 KB and 546 KB. gzip can't collapse it either: the two copies
    // sit ~273 KB apart and DEFLATE's window is 32 KB, so it never sees the
    // first one while writing the second.
    const makeFrame = (frameChannel: string): RemoteFrame => this.protocol === REMOTE_PROTOCOL_V2
      ? {
        type: 'invoke',
        id: this.nextId(),
        channel: frameChannel,
        params,
        ...(opts?.contextId ? { contextId: opts.contextId } : {}),
      }
      : {
        type: 'invoke',
        id: this.nextId(),
        channel: frameChannel,
        args: legacyArgs,
      }
    const initialChannel = this.protocol === REMOTE_PROTOCOL_V2
      ? canonicalRemoteChannel(channel)
      : legacyRemoteChannel(channel)
    const sendFrame = (frame: RemoteFrame, allowAgentFallback: boolean): Promise<T> => {
      const endInvoke = recoverySpan('rpc', { id: frame.id, channel: frame.channel, contextId: opts?.contextId })
      dlog('WS_INVOKE', `send ${frame.channel} id=${frame.id} protocol=${this.protocol} params=${summarizeRemoteValue(params)}`)

      return new Promise((resolve, reject) => {
        // Queue the frame before arming the deadline: how long this is allowed
        // to take depends on how many bytes we just handed the socket, and a
        // 30s budget that a 2 MB attachment cannot physically meet is just a
        // scheduled failure. Safe to send first — a reply can only arrive on a
        // later tick, after this executor has registered the pending entry.
        const queuedBytes = this.sendFrame(frame)
        const deadline = timeoutMs + queueDrainEstimateMs(queuedBytes)

        const timer = setTimeout(() => {
          this.pending.delete(frame.id)
          endInvoke('timeout')
          dlog('!WS_INVOKE', `timeout ${frame.channel} id=${frame.id} after ${deadline}ms`)
          this.probeAfterFailure()
          reject(new Error(`Remote invoke timeout: ${channel}`))
        }, deadline)

        this.pending.set(frame.id, {
          resolve: (result: unknown) => {
            endInvoke('ok')
            dlog('WS_INVOKE', `result ${frame.channel} id=${frame.id} ${summarizeRemoteValue(result)}`)
            resolve(result as T)
          },
          reject: (error: Error) => {
            endInvoke('error')
            dlog('!WS_INVOKE', `error ${frame.channel} id=${frame.id}: ${error.message}`)
            if (allowAgentFallback && frame.channel?.startsWith('agent:') && isRemoteMethodNotFound(error)) {
              const fallbackChannel = legacyRemoteChannel(frame.channel)
              dlog('WS_INVOKE', `fallback ${frame.channel} -> ${fallbackChannel}`)
              sendFrame(makeFrame(fallbackChannel), false).then(resolve, reject)
              return
            }
            reject(error)
          },
          timer,
        })
      })
    }

    return sendFrame(makeFrame(initialChannel), this.protocol === REMOTE_PROTOCOL_V2)
  }

  // ============================================
  //   Event Subscription
  // ============================================

  on(channel: string, handler: EventHandler): () => void {
    if (!this.listeners.has(channel)) {
      this.listeners.set(channel, new Set())
    }
    this.listeners.get(channel)!.add(handler)

    return () => {
      const handlers = this.listeners.get(channel)
      if (handlers) {
        handlers.delete(handler)
        if (handlers.size === 0) {
          this.listeners.delete(channel)
        }
      }
    }
  }

  removeAllListeners(): void {
    this.listeners.clear()
  }

  // ============================================
  //   ID Generator
  // ============================================

  private nextId(): string {
    return `${Date.now()}-${++this._counter}`
  }

  private rejectPendingPings(error: Error) {
    for (const [, pending] of this.pendingPings) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pendingPings.clear()
  }

  /**
   * Queue a frame, and report how many bytes went into the socket.
   *
   * The native socket is fire-and-forget — no bufferedAmount, no drain event —
   * so the byte count is the only handle we have on "this will take a while".
   */
  private sendFrame(frame: RemoteFrame): number {
    const ws = this.ws
    // The socket can go away between the isConnected check and here (a close
    // event mid-turn); dropping the frame beats throwing out of whatever
    // promise executor we're inside — the pending entry times out normally.
    if (!ws) return 0
    const payload = JSON.stringify(frame)
    if (this.compression === REMOTE_COMPRESSION_GZIP) {
      ws.sendGzip(payload)
    } else {
      ws.send(payload)
    }

    // A frame big enough to occupy the uplink also blocks every ping behind it,
    // so the heartbeat must stop treating silence as death until it has plausibly
    // drained. Without this a slow image upload makes the client sever its own
    // connection mid-send: pings can't get out, nothing comes back, and at 25s
    // the liveness check closes a socket that was working fine.
    // Hold off for exactly as long as the invoke's own deadline, so the two
    // can't disagree about who declares the send dead: while a large frame is
    // outstanding its timeout owns that call, and the moment it lapses the
    // heartbeat takes the job back.
    const drainMs = queueDrainEstimateMs(payload.length)
    if (drainMs > 0) {
      this.outboundDrainUntil = Math.max(this.outboundDrainUntil, Date.now() + INVOKE_TIMEOUT_MS + drainMs)
    }
    return payload.length
  }
}
