/**
 * One connection to the relay and the state it produces, shared by every screen through a tiny
 * subscribe/useStore pair. The pairing key lives in SecureStore.
 */
import { useEffect, useState } from 'react'
import { AppState, Platform } from 'react-native'
import * as SecureStore from 'expo-secure-store'
import * as Device from 'expo-device'
import { derive, seal, unseal, wsUrl, type ChatItem, type FromPhone, type IncidentStatus, type Pairing, type RemoteIncident, type RemoteJob, type RemotePrompt, type RemoteReviewPr, type RemoteSpace, type RemoteWorkspace, type Severity, type ToPhone } from './protocol'

export interface State {
  pairing: Pairing | null
  connected: boolean
  host: string
  workspaces: RemoteWorkspace[]
  spaces: RemoteSpace[]
  prompts: RemotePrompt[]
  /** Transcripts by workspace id, for the ones opened in this session. */
  transcripts: Record<string, ChatItem[]>
  /** Whether older messages exist beyond what we've loaded, per workspace. */
  transcriptHasMore: Record<string, boolean>
  /** A history page is in flight for this workspace. */
  loadingHistory: Record<string, boolean>
  busy: Record<string, boolean>
  /** Short replies the Mac suggested for a chat's last message; hidden once that message is no longer the last. */
  suggestions: Record<string, { itemId: string; replies: string[] }>
  lastError: string | null
  /** A short sentence from the Mac about something it just did for us (a stop), shown once. */
  lastNotice: string | null
  /** Set when the Mac confirms a device-started conversation; the New screen navigates to it, then clears it. */
  created: string | null
  reviews: RemoteReviewPr[]
  onCall: RemoteIncident[]
  /** Whether the desktop's on-call watcher is polling. */
  onCallRunning: boolean
  /** Everything the Mac is doing (Running), pushed whenever it changes. */
  running: RemoteJob[]
  /** The Mac is in guided mode: the Running list came filtered to the person's own tasks, and it speaks plainly. */
  runningGuided: boolean
  /** The Mac has answered at least one Running request this connection. */
  runningLoaded: boolean
}
let state: State = { pairing: null, connected: false, host: '', workspaces: [], spaces: [], prompts: [], transcripts: {}, transcriptHasMore: {}, loadingHistory: {}, busy: {},
  suggestions: {}, lastError: null, lastNotice: null, created: null, reviews: [], onCall: [], onCallRunning: false, running: [], runningGuided: false, runningLoaded: false }
const listeners = new Set<(s: State) => void>()
function set(patch: Partial<State> | ((s: State) => Partial<State>)): void {
  state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) }
  for (const l of listeners) l(state)
}
export function getState(): State {
  return state
}

// Tray-notification dismissal is registered by notifications.ts (which owns expo-notifications), so the
// store can trigger it without importing that module and creating a cycle.
let dismissWorkspaceNotifs: (workspaceId: string) => void = () => {}
let dismissRequestNotifs: (requestId: string) => void = () => {}
export function registerNotifDismiss(byWorkspace: (id: string) => void, byRequest: (id: string) => void): void {
  dismissWorkspaceNotifs = byWorkspace
  dismissRequestNotifs = byRequest
}

function sameWs(a: RemoteWorkspace, b: RemoteWorkspace): boolean {
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.busy === b.busy &&
    a.needsInput === b.needsInput &&
    a.awaitingReply === b.awaitingReply &&
    a.stage === b.stage &&
    a.status === b.status &&
    a.lastMessageAt === b.lastMessageAt &&
    a.lastText === b.lastText &&
    a.space?.name === b.space?.name &&
    a.space?.color === b.space?.color
  )
}
/**
 * The Mac re-pushes the workspace list on every status ping, often unchanged. Reuse the previous array
 * and objects when nothing changed, so the list does not re-render and lose scroll position mid-scroll.
 * Returns the SAME array reference when there is no change at all.
 */
function reconcileWorkspaces(prev: RemoteWorkspace[], next: RemoteWorkspace[]): RemoteWorkspace[] {
  if (prev.length === next.length && next.every((w, i) => sameWs(prev[i], w))) return prev
  const byId = new Map(prev.map((w) => [w.id, w]))
  return next.map((w) => {
    const old = byId.get(w.id)
    return old && sameWs(old, w) ? old : w
  })
}
export function useStore<T>(select: (s: State) => T): T {
  const [v, setV] = useState(() => select(state))
  useEffect(() => {
    const l = (s: State): void => setV(select(s))
    listeners.add(l)
    l(state)
    return () => {
      listeners.delete(l)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  return v
}

// ---- pairing persistence ----
const KEY = 'sinfonie.pairing'
export async function loadPairing(): Promise<Pairing | null> {
  const raw = await SecureStore.getItemAsync(KEY)
  if (!raw) return null
  try {
    const { k, relay } = JSON.parse(raw) as { k: string; relay: string }
    const p = derive(k, relay)
    set({ pairing: p })
    return p
  } catch {
    return null
  }
}
export async function savePairing(k: string, relay: string): Promise<Pairing> {
  await SecureStore.setItemAsync(KEY, JSON.stringify({ k, relay }))
  const p = derive(k, relay)
  set({ pairing: p, lastError: null })
  connect()
  return p
}
export async function unpair(): Promise<void> {
  await SecureStore.deleteItemAsync(KEY)
  disconnect()
  set({ pairing: null, workspaces: [], spaces: [], prompts: [], transcripts: {}, transcriptHasMore: {}, loadingHistory: {}, busy: {}, suggestions: {}, host: '', created: null, reviews: [], onCall: [], onCallRunning: false, running: [], runningGuided: false, runningLoaded: false, lastNotice: null })
}

// ---- device identity (so the Mac can list and name paired devices) ----
let deviceId: string | null = null
async function ensureDeviceId(): Promise<string> {
  if (deviceId) return deviceId
  try {
    let id = await SecureStore.getItemAsync('sinfonie.deviceId')
    if (!id) {
      id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
      await SecureStore.setItemAsync('sinfonie.deviceId', id)
    }
    deviceId = id
  } catch {
    deviceId = deviceId ?? `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
  }
  return deviceId
}
async function sendDeviceInfo(): Promise<void> {
  const id = await ensureDeviceId()
  const platform: 'ios' | 'android' | 'web' = Platform.OS === 'android' ? 'android' : Platform.OS === 'ios' ? 'ios' : 'web'
  const name = Device.deviceName || Device.modelName || (platform === 'ios' ? 'iPhone' : platform === 'android' ? 'Android' : 'Device')
  send({ type: 'device', id, name, platform, model: Device.modelName ?? undefined })
}

// ---- connection ----
let ws: WebSocket | null = null
let backoff = 1000
let reconnectTimer: ReturnType<typeof setTimeout> | null = null
let heartbeat: ReturnType<typeof setInterval> | null = null
const subscribed = new Set<string>()
let onPushOk: (() => void) | null = null
export function setPushOkListener(fn: (() => void) | null): void {
  onPushOk = fn
}

export function connect(): void {
  const p = state.pairing
  if (!p || ws) return
  const sock = new WebSocket(wsUrl(p))
  ws = sock
  sock.onopen = () => {
    if (ws !== sock) return
    backoff = 1000
    set({ connected: true, lastError: null })
    send({ type: 'sync' })
    // Running is asked for on every connection: the drawer shows its count, and the Mac pushes changes from here on.
    send({ type: 'running' })
    void sendDeviceInfo()
    for (const id of subscribed) send({ type: 'subscribe', workspaceId: id })
    heartbeat = setInterval(() => {
      if (sock.readyState !== 1) return
      sock.send('ping')
      void sendDeviceInfo() // keep the Mac's online/last-seen for this device fresh
    }, 25_000)
  }
  sock.onmessage = (m) => {
    if (ws !== sock) return
    const text = String(m.data)
    if (text === 'pong') return
    if (text.startsWith('{"ctl"')) {
      try {
        const ctl = JSON.parse(text) as { ctl: string }
        if (ctl.ctl === 'push-ok') onPushOk?.()
      } catch {
        /* ignore */
      }
      return
    }
    try {
      handle(unseal(p, text))
    } catch {
      /* wrong key or garbage */
    }
  }
  sock.onclose = (e) => {
    if (ws !== sock) return
    ws = null
    if (heartbeat) clearInterval(heartbeat)
    heartbeat = null
    set({ connected: false })
    if (e.code === 4001) {
      void unpair()
      set({ lastError: 'The Mac unpaired this device.' })
      return
    }
    scheduleReconnect()
  }
  sock.onerror = () => set({ lastError: 'Could not reach the relay.' })
}
function scheduleReconnect(): void {
  if (reconnectTimer || !state.pairing) return
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    connect()
  }, backoff)
  backoff = Math.min(backoff * 2, 15_000)
}
export function disconnect(): void {
  if (reconnectTimer) clearTimeout(reconnectTimer)
  reconnectTimer = null
  if (heartbeat) clearInterval(heartbeat)
  heartbeat = null
  const s = ws
  ws = null
  try {
    s?.close(1000)
  } catch {
    /* closed */
  }
  set({ connected: false })
}
export function send(msg: FromPhone): void {
  const p = state.pairing
  if (!p || !ws || ws.readyState !== 1) return
  ws.send(seal(p, msg))
}
/** Plaintext control message for the relay itself (push registration). */
export function control(ctl: Record<string, unknown>): void {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(ctl))
}
export function subscribe(workspaceId: string): void {
  subscribed.add(workspaceId)
  send({ type: 'subscribe', workspaceId })
}
export function unsubscribe(workspaceId: string): void {
  subscribed.delete(workspaceId)
  send({ type: 'unsubscribe', workspaceId })
}
/** Ask for the page of messages before the oldest one loaded; the reply arrives as `history`. */
export function loadHistory(workspaceId: string): void {
  const items = state.transcripts[workspaceId]
  if (!items || items.length === 0) return
  if (!state.transcriptHasMore[workspaceId] || state.loadingHistory[workspaceId]) return
  set((s) => ({ loadingHistory: { ...s.loadingHistory, [workspaceId]: true } }))
  send({ type: 'history', workspaceId, beforeId: items[0].id })
}

// Reconnect when the app comes back; iOS suspends sockets in the background.
AppState.addEventListener('change', (s) => {
  if (s === 'active') {
    if (!ws) connect()
    else {
      send({ type: 'sync' })
      send({ type: 'running' })
      void sendDeviceInfo()
    }
  }
})

function handle(msg: ToPhone): void {
  switch (msg.type) {
    case 'hello':
      set({ host: msg.host })
      break
    case 'workspaces': {
      const w = reconcileWorkspaces(state.workspaces, msg.items)
      if (w !== state.workspaces) set({ workspaces: w })
      break
    }
    case 'spaces':
      set({ spaces: msg.items })
      break
    case 'created':
      set({ created: msg.workspaceId })
      break
    case 'reviews':
      set({ reviews: msg.items })
      break
    case 'oncall':
      set({ onCall: msg.items, onCallRunning: msg.running })
      break
    case 'running':
      set({ running: msg.items, runningGuided: msg.guided, runningLoaded: true })
      break
    case 'notice':
      set({ lastNotice: msg.message })
      break
    case 'prompts':
      set({ prompts: msg.items })
      break
    case 'prompt':
      set((s) => ({ prompts: [...s.prompts.filter((p) => p.request.requestId !== msg.prompt.request.requestId), msg.prompt] }))
      break
    case 'prompt:resolved':
      set((s) => ({ prompts: s.prompts.filter((p) => p.request.requestId !== msg.requestId) }))
      dismissRequestNotifs(msg.requestId)
      break
    case 'transcript':
      set((s) => ({
        transcripts: { ...s.transcripts, [msg.workspaceId]: msg.items },
        transcriptHasMore: { ...s.transcriptHasMore, [msg.workspaceId]: msg.hasMore },
        loadingHistory: { ...s.loadingHistory, [msg.workspaceId]: false }
      }))
      break
    case 'history':
      set((s) => {
        const existing = s.transcripts[msg.workspaceId] ?? []
        const seen = new Set(existing.map((x) => x.id))
        const older = msg.items.filter((x) => !seen.has(x.id))
        return {
          transcripts: { ...s.transcripts, [msg.workspaceId]: [...older, ...existing] },
          transcriptHasMore: { ...s.transcriptHasMore, [msg.workspaceId]: msg.hasMore },
          loadingHistory: { ...s.loadingHistory, [msg.workspaceId]: false }
        }
      })
      break
    case 'item':
      set((s) => {
        let items = s.transcripts[msg.workspaceId] ?? []
        if (msg.item.role === 'user') items = items.filter((x) => !x.id.startsWith('local-'))
        const i = items.findIndex((x) => x.id === msg.item.id)
        items = i >= 0 ? items.map((x, j) => (j === i ? msg.item : x)) : [...items, msg.item]
        return { transcripts: { ...s.transcripts, [msg.workspaceId]: items } }
      })
      break
    case 'busy':
      set((s) => ({ busy: { ...s.busy, [msg.workspaceId]: msg.busy } }))
      if (msg.busy) clearSuggestions(msg.workspaceId)
      break
    case 'suggestions':
      set((s) => ({ suggestions: { ...s.suggestions, [msg.workspaceId]: { itemId: msg.itemId, replies: msg.replies } } }))
      break
    case 'notifClear':
      dismissWorkspaceNotifs(msg.workspaceId)
      break
    case 'error':
      set({ lastError: msg.message })
      break
  }
}

/** Shows the message immediately; the desktop's own copy replaces it. */
/** Ask the Mac to start a new conversation; the reply arrives as `created`. */
export function createConversation(spaceId: string | undefined, name: string | undefined, text: string): void {
  set({ created: null })
  send({ type: 'create', spaceId, name, text })
}
export function clearCreated(): void {
  set({ created: null })
}
export function refreshReviews(): void {
  send({ type: 'reviews' })
}
export function refreshOnCall(): void {
  send({ type: 'oncall' })
}
export function refreshRunning(): void {
  send({ type: 'running' })
}
/** Stop one Running row with its owner's own stop on the Mac; the Mac answers with a `notice` sentence and a fresh list. */
export function stopJob(id: string): void {
  send({ type: 'running:stop', id })
}
export function clearNotice(): void {
  if (state.lastNotice !== null) set({ lastNotice: null })
}
export function clearError(): void {
  if (state.lastError !== null) set({ lastError: null })
}
export function oncallSetStatus(id: string, status: IncidentStatus): void {
  send({ type: 'oncall:setStatus', id, status })
  set((s) => ({ onCall: s.onCall.map((i) => (i.id === id ? { ...i, status } : i)) }))
}
export function oncallSetSeverity(id: string, severity: Severity): void {
  send({ type: 'oncall:setSeverity', id, severity })
  set((s) => ({ onCall: s.onCall.map((i) => (i.id === id ? { ...i, severity } : i)) }))
}
export function oncallApprove(id: string, proposalId: string): void {
  send({ type: 'oncall:approve', id, proposalId })
  set((s) => ({ onCall: s.onCall.map((i) => (i.id === id ? { ...i, proposals: i.proposals.map((p) => (p.id === proposalId ? { ...p, status: 'sent' as const } : p)) } : i)) }))
}
export function oncallDismissProposal(id: string, proposalId: string): void {
  send({ type: 'oncall:dismissProposal', id, proposalId })
  set((s) => ({ onCall: s.onCall.map((i) => (i.id === id ? { ...i, proposals: i.proposals.map((p) => (p.id === proposalId ? { ...p, status: 'dismissed' as const } : p)) } : i)) }))
}
function clearSuggestions(workspaceId: string): void {
  set((s) => {
    if (!(workspaceId in s.suggestions)) return s
    const { [workspaceId]: _gone, ...rest } = s.suggestions
    return { suggestions: rest }
  })
}
export function sendMessage(workspaceId: string, text: string): void {
  send({ type: 'send', workspaceId, text })
  clearSuggestions(workspaceId)
  set((s) => ({ transcripts: { ...s.transcripts, [workspaceId]: [...(s.transcripts[workspaceId] ?? []), { id: 'local-' + Date.now(), role: 'user', blocks: [{ type: 'text', text }], createdAt: new Date().toISOString() }] } }))
}
export function answerPermission(requestId: string, decision: 'allow' | 'always' | 'deny'): void {
  send({ type: 'permission', requestId, decision })
  set((s) => ({ prompts: s.prompts.filter((p) => p.request.requestId !== requestId) }))
}
export function answerQuestion(requestId: string, answers: Record<string, string>, response?: string): void {
  send({ type: 'question', requestId, answers, response })
  set((s) => ({ prompts: s.prompts.filter((p) => p.request.requestId !== requestId) }))
}

// Development: reach the store from the Hermes debugger.
if (__DEV__) {
  const g = globalThis as unknown as { __sinfonie?: Record<string, unknown> }
  g.__sinfonie = { ...(g.__sinfonie ?? {}), state: getState, send: sendMessage, answerPermission, answerQuestion }
}
