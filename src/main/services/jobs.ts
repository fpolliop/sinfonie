/**
 * Running (feedback #65): everything Sinfonie is doing right now across every space, and what is
 * scheduled next, read from the services that already track it, with Stop routed to each one's own
 * stop. Nothing here starts work; it only looks and stops.
 */
import { BrowserWindow, Notification } from 'electron'
import { getStore } from '../store'
import * as agent from './agent'
import * as cliSession from './cli-session'
import * as resources from './resources'
import * as scripts from './scripts'
import * as assistant from './assistant'
import * as reviews from './reviews'
import * as runs from './crew/runs'
import * as library from './agents'
import * as scheduler from './crew/scheduler'
import * as oncall from './oncall/service'
import * as terminal from './terminal'
import { isLongJob, LONG_JOB_MS, type Job, type ScriptOutputEvent } from '@shared/types'

/** First time each running thing was seen, so a turn without its own start time still shows how long it has run. */
const firstSeen = new Map<string, string>()
/** Jobs already announced as running unusually long: one notification each, never a second. */
const longNotified = new Set<string>()
const DAY_MS = 24 * 60 * 60 * 1000

function seen(id: string): string {
  let at = firstSeen.get(id)
  if (!at) {
    at = new Date().toISOString()
    firstSeen.set(id, at)
  }
  return at
}

export function list(): Job[] {
  const { workspaces, spaces, repos } = getStore().get()
  const out: Job[] = []
  const live = workspaces.filter((w) => w.status !== 'archived')
  const snap = resources.current()
  const rssOf = (workspaceId: string): number | undefined => snap.sessions.find((s) => s.workspaceId === workspaceId)?.rss || undefined

  for (const w of live) {
    if (agent.isBusy(w.id)) out.push({ id: `turn:${w.id}`, kind: 'agent-turn', state: 'running', title: w.name, detail: 'Agent working', workspaceId: w.id, spaceId: w.spaceId, startedAt: seen(`turn:${w.id}`), rss: rssOf(w.id), stoppable: true })
    else if (cliSession.isRunning(w.id)) out.push({ id: `cli:${w.id}`, kind: 'cli', state: 'running', title: w.name, detail: 'CLI session open', workspaceId: w.id, spaceId: w.spaceId, startedAt: seen(`cli:${w.id}`), rss: rssOf(w.id), stoppable: true })
    for (const t of resources.runningTasks(w.id)) out.push({ id: `task:${w.id}:${t.taskId}`, kind: 'agent-task', state: 'running', title: t.description || 'Subagent', detail: `In ${w.name}`, workspaceId: w.id, spaceId: w.spaceId, startedAt: t.startedAt, stoppable: true })
  }
  // Commands agents started (a test run, a dev server, a background job) and the other engines' tool processes:
  // each with its memory, stoppable on its own without stopping the agent.
  for (const c of resources.agentCommands()) {
    const w = live.find((x) => x.id === c.workspaceId)
    if (!w) continue
    out.push({ id: `cmd:${c.pid}`, kind: 'command', state: 'running', title: c.command || 'A command', detail: `${c.kind === 'tool' ? 'Tool process' : 'Started by the agent'} · ${w.name}`, workspaceId: w.id, spaceId: w.spaceId, startedAt: c.since ?? seen(`cmd:${c.pid}`), rss: c.bytes || undefined, stoppable: true })
  }
  // The user's own terminals, while a command runs in them (an idle shell is not "running").
  for (const t of terminal.userTerminals()) {
    const fg = resources.terminalForeground(t.pid)
    if (!fg) continue
    const w = live.find((x) => x.rootPath && (t.cwd === x.rootPath || t.cwd.startsWith(x.rootPath + '/')))
    out.push({ id: `term:${t.id}`, kind: 'terminal', state: 'running', title: fg.command || 'A command', detail: `Terminal${w ? ` · ${w.name}` : ` · ${t.cwd.split('/').pop()}`}`, workspaceId: w?.id, spaceId: w?.spaceId, startedAt: seen(`term:${t.id}:${fg.pid}`), rss: fg.bytes || undefined, stoppable: true })
  }
  for (const id of snap.waiting) {
    const w = live.find((x) => x.id === id)
    out.push({ id: `queued:${id}`, kind: 'queued', state: 'queued', title: w?.name ?? 'A workspace', detail: 'Message waiting for a free session slot', workspaceId: id, spaceId: w?.spaceId, startedAt: seen(`queued:${id}`), stoppable: true })
  }
  for (const s of scripts.runningScripts()) {
    const w = live.find((x) => x.id === s.workspaceId)
    const repo = repos.find((r) => r.id === s.repoId)
    out.push({ id: `script:${s.workspaceId}:${s.repoId}:${s.kind}`, kind: 'script', state: 'running', title: `${s.kind === 'run' ? 'Run' : s.kind === 'setup' ? 'Setup' : s.kind} script · ${repo?.name ?? 'repository'}`, detail: w ? `In ${w.name}` : undefined, workspaceId: s.workspaceId, spaceId: w?.spaceId, startedAt: s.startedAt, rss: resources.treeBytes(s.pid), stoppable: s.kind !== 'archive' })
  }
  for (const c of assistant.busyConversations()) out.push({ id: `maestro:${c.id}`, kind: 'maestro', state: 'running', title: c.title, detail: 'Maestro answering', conversationId: c.id, startedAt: seen(`maestro:${c.id}`), stoppable: true })
  for (const r of runs.activeRuns()) out.push({ id: `run:${r.runId}`, kind: 'agent-run', state: 'running', title: r.agentName, detail: r.prompt.replace(/\s+/g, ' ').slice(0, 120), agentId: r.agentId, startedAt: r.startedAt, stoppable: true })
  for (const r of reviews.listRuns()) {
    if (r.status !== 'preparing' && r.status !== 'running' && r.status !== 'fixing') continue
    const what = r.status === 'fixing' ? 'Fixing review findings' : r.status === 'preparing' ? 'Preparing the review' : 'Reviewing'
    out.push({ id: `review:${r.key}`, kind: 'review', state: 'running', title: `${r.pr.nameWithOwner}#${r.pr.number}`, detail: `${what}: ${r.pr.title}`, reviewKey: r.key, startedAt: r.startedAt, stoppable: true })
  }
  for (const inc of oncall.state().incidents) {
    if (inc.status === 'triaging') out.push({ id: `triage:${inc.id}`, kind: 'triage', state: 'running', title: inc.title, detail: `On call triage · #${inc.channelName}`, incidentId: inc.id, spaceId: inc.spaceId || undefined, startedAt: seen(`triage:${inc.id}`), rss: resources.jobBytes(`oncall:${inc.id}`), stoppable: true })
    if (inc.fix?.status === 'running') out.push({ id: `fix:${inc.id}`, kind: 'fix-pr', state: 'running', title: inc.title, detail: `Drafting a fix PR${inc.fix.phase ? ` · ${inc.fix.phase}` : ''}`, incidentId: inc.id, spaceId: inc.spaceId || undefined, startedAt: seen(`fix:${inc.id}`), rss: resources.jobBytes(`oncall:fix:${inc.id}`), stoppable: true })
  }
  const now = Date.now()
  for (const spec of library.list()) {
    if (!spec.enabled) continue
    const next = scheduler.nextRunAt(spec)
    if (next && next.getTime() - now < DAY_MS) out.push({ id: `scheduled:${spec.id}`, kind: 'scheduled', state: 'scheduled', title: spec.name, detail: 'Scheduled run', agentId: spec.id, nextAt: next.toISOString(), spaceId: spec.scope, stoppable: false })
  }
  // Forget start times of things that are no longer running.
  const ids = new Set(out.map((j) => j.id))
  for (const id of firstSeen.keys()) if (!ids.has(id)) firstSeen.delete(id)
  for (const id of longNotified) if (!ids.has(id)) longNotified.delete(id)
  void spaces
  return out
}

/** The running jobs that have gone on for unusually long (LONG_JOB_MS, agent work and reviews only), longest first. */
export function longRunning(all = list(), now = Date.now()): Job[] {
  return all.filter((j) => isLongJob(j, now)).sort((a, b) => (a.startedAt ?? '').localeCompare(b.startedAt ?? ''))
}

// ---------- desktop notifications (the same opt-in setting as a finished turn and merge watch) ----------
function desktopNotify(title: string, body: string, onClick: (win: BrowserWindow) => void): void {
  if (!getStore().get().settings.desktopNotifications || !Notification.isSupported()) return
  const n = new Notification({ title: title.slice(0, 120), body: body.slice(0, 180) })
  n.on('click', () => {
    const win = BrowserWindow.getAllWindows()[0]
    if (!win) return
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
    onClick(win)
  })
  n.show()
}

/** Say once, per job, that it has run for unusually long; a click opens Running. Plain words in guided mode. */
function announceLong(jobs: Job[]): void {
  const guided = getStore().get().settings.mode === 'guided'
  const minutes = Math.round(LONG_JOB_MS / 60_000)
  for (const j of jobs) {
    if (longNotified.has(j.id)) continue
    longNotified.add(j.id)
    if (guided && j.kind !== 'agent-turn' && j.kind !== 'review') continue
    const verb = guided ? 'working' : 'running'
    // Guided words: a review's title is owner/repo#N, which the person never sees.
    const who = guided && j.kind === 'review' ? 'A review' : j.title
    desktopNotify(`${who} has been ${verb} for ${minutes} minutes`, guided ? 'That is longer than usual. Open Working now to check on it or stop it.' : `${j.detail ?? 'Still running'}. Open Running to check on it or stop it.`, (win) => win.webContents.send('ui:openRunning', {}))
  }
}

/** A setup, run or archive script ended with a non-zero exit code (not stopped by hand: that exits by signal, with no code). */
export function scriptFailed(e: ScriptOutputEvent): void {
  if (!e.done || typeof e.exitCode !== 'number' || e.exitCode === 0) return
  const ws = getStore().get().workspaces.find((w) => w.id === e.workspaceId)
  if (!ws) return
  const guided = getStore().get().settings.mode === 'guided'
  const what = e.kind === 'setup' ? 'setup' : e.kind === 'run' ? (guided ? 'preview' : 'run script') : guided ? 'clean-up' : 'archive script'
  desktopNotify(guided ? `${ws.name}: something went wrong` : `${ws.name}: the ${what} failed`, guided ? `The ${what} did not finish. Open the task to see what happened.` : `Exit code ${e.exitCode}. Open the workspace to see its output.`, (win) => win.webContents.send('ui:openWorkspace', { workspaceId: ws.id }))
}

// ---------- change notifications (the phone's Running list is pushed, not polled) ----------
type Listener = (jobs: Job[]) => void
const listeners = new Set<Listener>()
let emitTimer: NodeJS.Timeout | null = null
let lastEmitAt = 0
let lastPrint = ''
/** At most one emit a second, however many services report in a burst. */
const EMIT_MIN_MS = 1000

/**
 * The list is read from the services, not registered with us, so a change is noticed by comparing a cheap
 * print of what matters: rows, states, details, and memory in coarse steps (so drift alone is not a change).
 */
function fingerprint(all: Job[]): string {
  return all.map((j) => `${j.id}|${j.state}|${j.detail ?? ''}|${j.nextAt ?? ''}|${j.rss ? Math.round(j.rss / (64 * 1024 ** 2)) : 0}|${j.stoppable ? 1 : 0}`).join('\n')
}
function publish(all: Job[]): void {
  lastEmitAt = Date.now()
  lastPrint = fingerprint(all)
  for (const fn of listeners) {
    try {
      fn(all)
    } catch {
      /* one listener must not silence the rest */
    }
  }
}
/** Something that owns a job reported a change (a turn started or ended, a script exited): emit soon, coalesced. */
export function touch(): void {
  if (listeners.size === 0 || emitTimer) return
  emitTimer = setTimeout(
    () => {
      emitTimer = null
      try {
        publish(list())
      } catch {
        /* a service mid-shutdown */
      }
    },
    Math.max(0, EMIT_MIN_MS - (Date.now() - lastEmitAt))
  )
}
/** Hear about changes to the Running list; returns the unsubscribe. */
export function onChanged(fn: Listener): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

/** Stop one job with its owner's own stop. Returns a short sentence of what happened. */
export async function stop(id: string): Promise<string> {
  const text = await stopWithOwner(id)
  touch()
  return text
}
async function stopWithOwner(id: string): Promise<string> {
  const [kind, ...rest] = id.split(':')
  const a = rest[0] ?? ''
  switch (kind) {
    case 'turn':
      runs.interrupt(a)
      await agent.interrupt(a)
      return 'Stopped the agent.'
    case 'cli':
      cliSession.interrupt(a)
      return 'Interrupted the CLI.'
    case 'task':
      await agent.stopTask(a, rest.slice(1).join(':'))
      return 'Stopped the subagent.'
    case 'queued':
      resources.cancelWaiting(a)
      return 'Removed the waiting message.'
    case 'script':
      scripts.stopScript(a, rest[1] ?? '', rest[2] ?? '')
      return 'Stopped the script.'
    case 'maestro':
      assistant.stop(a)
      return 'Stopped Maestro.'
    case 'run':
      runs.cancel(a)
      return 'Stopped the agent run.'
    case 'review':
      reviews.cancelReview(rest.join(':'))
      return 'Stopped the review; findings so far are kept.'
    case 'cmd':
      resources.stopProcessTree(Number(a))
      return 'Stopped the command and everything it started.'
    case 'term':
      terminal.interruptTerminal(a)
      return 'Sent Ctrl-C to the terminal; it stays open.'
    case 'triage':
    case 'fix':
      oncall.cancel(a)
      return kind === 'fix' ? 'Stopped drafting the fix.' : 'Stopped the triage.'
    default:
      throw new Error('This cannot be stopped from here.')
  }
}

let timer: NodeJS.Timeout | null = null
/**
 * Observe every few seconds, so elapsed times are right even before anyone opens Running, and notice jobs running
 * unusually long. The same tick catches changes nobody reports (a command's memory, a terminal going idle) for
 * the listeners, so there is no second poller.
 */
export function start(): void {
  if (timer) return
  timer = setInterval(() => {
    try {
      const all = list()
      announceLong(longRunning(all))
      if (listeners.size > 0 && !emitTimer && fingerprint(all) !== lastPrint) publish(all)
    } catch {
      /* a service mid-shutdown must not break the timer */
    }
  }, 3000)
}
export function stopObserving(): void {
  if (timer) clearInterval(timer)
  timer = null
}
