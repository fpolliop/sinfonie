/**
 * The settings assistant (Maestro): an agent conversation that can read and change Sinfonie's own
 * configuration through an in-process tool server. It creates spaces, adds repositories, designs
 * and saves crews after interviewing the user, sets cost modes, starts sign-ins for integrations,
 * configures Google Cloud and on-call, and opens a settings page when something needs the user's
 * hands (terminal logins, API keys). Every write is confirmed in conversation first.
 */
import { app } from 'electron'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'fs'
import { basename, join } from 'path'
import { homedir } from 'os'
import { spawn } from 'child_process'
import { nanoid } from 'nanoid'
import { z } from 'zod'
import { query, createSdkMcpServer, tool as sdkTool, type Options, type SDKMessage, type SpawnedProcess, type PermissionResult } from '@anthropic-ai/claude-agent-sdk'
import { getStore } from '../store'
import { ghEnv, ghPath } from './prereqs'
import { claudeExecutableOption } from './claude-cli'
import { accountEnv, defaultAccountId, addAccount } from './accounts'
import { askQuestion } from './interaction'
import { costModeFor, leanModel } from './cost-mode'
import * as resources from './resources'
import * as usage from './usage'
import * as slack from './slack'
import * as linear from './linear'
import * as jira from './jira'
import * as gcp from './gcp'
import * as oncall from './oncall/service'
import * as library from './agents'
import * as workspaces from './workspaces'
import * as notes from './notes'
import * as runs from './crew/runs'
import * as scheduler from './crew/scheduler'
import * as slackTools from './slack-tools'
import * as reviews from './reviews'
import * as teamRules from './team-rules'
import { viewTools } from './views/tools'
import { mcpServersFor } from './agent'
import { getTranscript } from './transcripts'
import { agentOwner, isAgentOwner, isStandingNote, type MaestroConversation, type MaestroConversationMeta, type MaestroContext, type MaestroEvent, type MaestroSuggestion, type MaestroAutonomy, type MaestroMemoryCategory, type MaestroMemoryEntry, type CreateWorkspaceInput, type WorkspaceStage, type BuiltinStage, workspaceStages, statusesFor, type ReviewPr, type IncidentStatus, type Severity } from '@shared/types'
import { SPACE_COLORS, GUIDED_JOB_KINDS, isLongJob, LONG_JOB_MS, type Job, type AgentSpec, type AssistantItem, type MaestroTurnError, type CostMode, type CostModeScope, type OnCallSettings, type Repo, type Space, type Settings, type NoteKind, type NotesFilter } from '@shared/types'

export const ASSISTANT_WORKSPACE_ID = 'assistant'

// ---------- host callbacks (things that live in ipc.ts) ----------
interface Host {
  createWorkspace: (input: CreateWorkspaceInput) => Promise<{ id: string; name: string }>
  archiveWorkspace: (id: string, opts: { deleteBranches: boolean; forget?: boolean }) => Promise<void>
  startReview: (pr: ReviewPr, accountId: string) => Promise<{ key: string }>
  addRepoAt: (path: string, spaceId?: string) => Promise<Repo>
  setCostMode: (scope: CostModeScope, mode: CostMode | null) => void
  openSettings: (target: { scope: 'app'; page: string } | { scope: 'space'; spaceId: string; page: string }) => void
  /** Send a message into a workspace's conversation, as if typed there. */
  sendToWorkspace: (workspaceId: string, text: string) => Promise<void> | void
  openWorkspace: (workspaceId: string) => void
  /** Show a generated view: the Home page on it, or a workspace on its tab. */
  openView: (viewId: string, workspaceId?: string) => void
  /** The Running list (feedback #65) and its per-owner Stop: they live in jobs.ts, which reads this module. */
  listJobs: () => Job[]
  stopJob: (id: string) => Promise<string>
}
let host: Host | null = null
export function setHost(h: Host): void {
  host = h
}
const needHost = (): Host => {
  if (!host) throw new Error('assistant host not wired')
  return host
}

// ---------- conversations ----------
/**
 * Maestro keeps many conversations, one JSON each under userData/maestro. Each has its own
 * Claude session (resumed across app runs), a title, optional pin and archive marks, and the
 * workspace or space it was opened from.
 */
interface Conversation extends MaestroConversationMeta {
  items: AssistantItem[]
  sessionId?: string
  /** The Anthropic account this conversation continues on, after "Continue on <account>". */
  accountId?: string
  /** The account the Claude session was started on: a session only resumes under the same account. */
  sessionAccountId?: string
}
const convos = new Map<string, Conversation>()
let loaded = false
const running = new Map<string, AbortController>()
let emit: (e: MaestroEvent) => void = () => undefined

function dir(): string {
  const d = join(app.getPath('userData'), 'maestro')
  if (!existsSync(d)) mkdirSync(d, { recursive: true })
  return d
}
const fileOf = (id: string): string => join(dir(), `${id}.json`)

function load(): void {
  if (loaded) return
  loaded = true
  for (const f of readdirSync(dir())) {
    if (!f.endsWith('.json')) continue
    try {
      const c = JSON.parse(readFileSync(join(dir(), f), 'utf8')) as Conversation
      if (c && typeof c.id === 'string') convos.set(c.id, { ...c, items: c.items ?? [] })
    } catch (err) {
      console.error(`Corrupt Maestro conversation ${f}`, err)
    }
  }
  // The single conversation of earlier builds becomes the first one here.
  const legacy = join(app.getPath('userData'), 'assistant.json')
  if (convos.size === 0 && existsSync(legacy)) {
    try {
      const old = JSON.parse(readFileSync(legacy, 'utf8')) as { items?: AssistantItem[]; sessionId?: string }
      if (old.items?.length) {
        const c: Conversation = { id: 'legacy', title: 'Earlier conversation', createdAt: old.items[0].createdAt, updatedAt: old.items[old.items.length - 1].createdAt, items: old.items, sessionId: old.sessionId }
        convos.set(c.id, c)
        save(c)
      }
      renameSync(legacy, `${legacy}.migrated`)
    } catch {
      /* ignore */
    }
  }
}
function save(c: Conversation): void {
  try {
    writeFileSync(fileOf(c.id), JSON.stringify({ ...c, items: c.items.slice(-600) }))
  } catch {
    /* best effort */
  }
}
function meta(c: Conversation): MaestroConversationMeta {
  const { items: _i, sessionId: _s, accountId: _a, sessionAccountId: _sa, ...m } = c
  void _i
  void _s
  void _a
  void _sa
  return { ...m, busy: running.has(c.id), preview: [...c.items].reverse().find((it) => it.role === 'user' || it.role === 'assistant')?.text.slice(0, 120) }
}
const need = (id: string): Conversation => {
  load()
  const c = convos.get(id)
  if (!c) throw new Error(`No conversation ${id}`)
  return c
}

export function setEmitter(fn: (e: MaestroEvent) => void): void {
  emit = fn
}
export function conversations(): MaestroConversationMeta[] {
  load()
  return [...convos.values()].map(meta).sort((a, b) => Number(Boolean(b.pinnedAt)) - Number(Boolean(a.pinnedAt)) || b.updatedAt.localeCompare(a.updatedAt))
}
export function get(id: string): MaestroConversation {
  const c = need(id)
  return { ...meta(c), items: c.items }
}
export function create(context?: MaestroContext): MaestroConversation {
  load()
  const now = new Date().toISOString()
  const c: Conversation = { id: nanoid(8), title: 'New conversation', createdAt: now, updatedAt: now, items: [], ...(context && (context.workspaceId || context.spaceId || context.screen) ? { context } : {}) }
  convos.set(c.id, c)
  save(c)
  emit({ conversationId: c.id, type: 'meta', meta: meta(c) })
  return { ...meta(c), items: [] }
}
export function rename(id: string, title: string): void {
  const c = need(id)
  c.title = title.trim() || c.title
  c.titleLocked = true
  save(c)
  emit({ conversationId: id, type: 'meta', meta: meta(c) })
}
export function pin(id: string, pinned: boolean): void {
  const c = need(id)
  if (pinned) c.pinnedAt = new Date().toISOString()
  else delete c.pinnedAt
  save(c)
  emit({ conversationId: id, type: 'meta', meta: meta(c) })
}
export function archive(id: string, archived: boolean): void {
  const c = need(id)
  if (archived) c.archivedAt = new Date().toISOString()
  else delete c.archivedAt
  save(c)
  emit({ conversationId: id, type: 'meta', meta: meta(c) })
}
export function remove(id: string): void {
  const c = need(id)
  running.get(id)?.abort()
  convos.delete(id)
  try {
    rmSync(fileOf(c.id), { force: true })
  } catch {
    /* ignore */
  }
  emit({ conversationId: id, type: 'removed' })
}
/** Maestro conversations answering right now, for the Running list. */
export function busyConversations(): { id: string; title: string }[] {
  load()
  return Array.from(running.keys()).map((id) => ({ id, title: convos.get(id)?.title || 'Maestro' }))
}

export function stop(id: string): void {
  running.get(id)?.abort()
}
/** Kept for the checklist: has the user talked to Maestro at all. */
export function history(): { items: AssistantItem[]; busy: boolean } {
  load()
  const all = [...convos.values()].flatMap((c) => c.items)
  return { items: all, busy: running.size > 0 }
}
export function reset(): void {
  /* conversations are removed one by one now */
}
function push(c: Conversation, item: Omit<AssistantItem, 'id' | 'createdAt'> & { id?: string }): AssistantItem {
  const full: AssistantItem = { id: item.id ?? nanoid(8), createdAt: new Date().toISOString(), ...item }
  c.items.push(full)
  c.updatedAt = full.createdAt
  save(c)
  emit({ conversationId: c.id, type: 'item', item: full })
  return full
}

// ---------- memory: what Maestro keeps about the user ----------
let memoryCache: MaestroMemoryEntry[] | null = null
const memoryFile = (): string => join(dir(), 'memory.json')
export function memory(): MaestroMemoryEntry[] {
  if (memoryCache) return memoryCache
  try {
    memoryCache = existsSync(memoryFile()) ? (JSON.parse(readFileSync(memoryFile(), 'utf8')) as MaestroMemoryEntry[]) : []
  } catch {
    memoryCache = []
  }
  return memoryCache
}
function saveMemory(list: MaestroMemoryEntry[]): MaestroMemoryEntry[] {
  memoryCache = list
  writeFileSync(memoryFile(), JSON.stringify(list, null, 2))
  return list
}
export function memoryAdd(category: MaestroMemoryCategory, text: string): MaestroMemoryEntry[] {
  const t = text.trim()
  if (!t) return memory()
  const now = new Date().toISOString()
  // The same fact twice is an update, not a duplicate.
  const same = memory().find((m) => m.text.toLowerCase() === t.toLowerCase())
  if (same) return memoryUpdate(same.id, t)
  return saveMemory([...memory(), { id: nanoid(6), category, text: t, createdAt: now, updatedAt: now }])
}
export function memoryUpdate(id: string, text: string): MaestroMemoryEntry[] {
  return saveMemory(memory().map((m) => (m.id === id ? { ...m, text: text.trim(), updatedAt: new Date().toISOString() } : m)))
}
export function memoryRemove(id: string): MaestroMemoryEntry[] {
  return saveMemory(memory().filter((m) => m.id !== id))
}
const CATEGORY_LABEL: Record<MaestroMemoryCategory, string> = { user: 'About the user', work: 'How they work', preference: 'Preferences', space: 'Spaces and apps', thread: 'Open threads' }
function memoryText(): string {
  const list = memory()
  if (list.length === 0) return ''
  const groups = (['user', 'work', 'preference', 'space', 'thread'] as MaestroMemoryCategory[]).map((c) => ({ c, items: list.filter((m) => m.category === c) })).filter((g) => g.items.length)
  return groups.map((g) => `${CATEGORY_LABEL[g.c]}:\n${g.items.map((m) => `- [${m.id}] ${m.text}`).join('\n')}`).join('\n').slice(0, 8000)
}

/**
 * Every decision and rule across the app, spaces and workspaces, for Maestro's system prompt: rules first,
 * then decisions, newest first, capped. A separate, visible layer from memory: the user edits these in Notes.
 */
function standingText(cap = 40): string {
  // Only owners still in use: the app, spaces, agents, and workspaces that exist and are not archived.
  const { workspaces: all } = getStore().get()
  const liveOwner = (owner: string): boolean => owner === notes.APP_OWNER || owner.startsWith('space:') || isAgentOwner(owner) || all.some((w) => w.id === owner && w.status !== 'archived')
  const items = notes.listAll().filter((g) => liveOwner(g.owner)).flatMap((g) => g.notes.filter(isStandingNote).map((n) => ({ n, owner: g.owner })))
  if (items.length === 0) return ''
  items.sort((a, b) => notes.byStanding(a.n, b.n) || b.n.createdAt.localeCompare(a.n.createdAt))
  const line = ({ n, owner }: (typeof items)[number]): string => {
    const text = n.text.replace(/\s+/g, ' ')
    return `- ${n.kind === 'rule' ? 'Rule' : 'Decision'} [${n.id}, owner ${owner}] ${notes.ownerLabel(owner)}, by ${n.source === 'agent' ? 'an agent' : 'the user'}, ${n.createdAt.slice(0, 10)}: ${text.length > 200 ? `${text.slice(0, 199)}…` : text}`
  }
  return `${items.slice(0, cap).map(line).join('\n')}${items.length > cap ? `\n(${items.length - cap} older decisions not shown: notes_list kind "decision")` : ''}`
}

/** What changed since the previous conversation: injected into the first message of a new one. */
function digestSince(since: string): string {
  if (!since) return ''
  const { workspaces: all, spaces } = getStore().get()
  const lines: string[] = []
  const active = all.filter((w) => w.status !== 'archived' && w.lastMessageAt && w.lastMessageAt > since)
  if (active.length) lines.push(`Workspaces active: ${active.map((w) => `${w.name} (${spaces.find((s) => s.id === w.spaceId)?.name ?? 'no space'}, ${w.stage})`).join('; ')}`)
  const created = all.filter((w) => w.createdAt > since)
  if (created.length) lines.push(`New workspaces: ${created.map((w) => w.name).join(', ')}`)
  const filed = notes.listAll().flatMap((g) => g.notes.filter((n) => n.source === 'agent' && n.createdAt > since).map((n) => `${n.text.slice(0, 80)} (${notes.ownerLabel(g.owner)})`))
  if (filed.length) lines.push(`Notes filed by agents: ${filed.slice(0, 8).join('; ')}${filed.length > 8 ? ` and ${filed.length - 8} more` : ''}`)
  const ran = library.list().flatMap((a) => runs.runs(a.id).filter((r) => r.startedAt > since && r.trigger === 'schedule').slice(0, 1).map((r) => `${a.name} at ${r.startedAt.slice(0, 16).replace('T', ' ')}: ${(r.report ?? r.error ?? '').split('\n')[0].slice(0, 100)}`))
  if (ran.length) lines.push(`Scheduled agent runs: ${ran.join('; ')}`)
  const incidents = oncall.state().incidents.filter((i) => (i as unknown as { createdAt?: string }).createdAt && (i as unknown as { createdAt: string }).createdAt > since)
  if (incidents.length) lines.push(`New on-call incidents: ${incidents.map((i) => i.title).join('; ')}`)
  // Keep it mergeable's trail: what Act mode and auto-merge did on the person's behalf (the design guide's "Trail").
  const acted = all.flatMap((w) => (w.mergeWatch?.trail ?? []).filter((t) => t.at > since).map((t) => `${w.name}: ${t.text}`))
  if (acted.length) lines.push(`Keep it mergeable did on its own: ${acted.slice(-6).join(' ')}${acted.length > 6 ? ` (${acted.length - 6} earlier entries in the workspaces' trails)` : ''}`)
  return lines.length ? `Since the previous conversation (${since.slice(0, 16).replace('T', ' ')}):\n${lines.map((l) => `- ${l}`).join('\n')}\n\n` : ''
}

/** What matters right now, for an empty conversation: computed from real state, each one a prompt. */
export function suggestions(): MaestroSuggestion[] {
  load()
  const { workspaces, spaces, settings } = getStore().get()
  // Guided mode gets the same Maestro in the builder's words: tasks, not workspaces; no agents, crews or on-call.
  const guided = settings.mode === 'guided'
  const out: MaestroSuggestion[] = []
  const today = new Date().toISOString().slice(0, 10)
  const all = notes.listAll().flatMap((g) => g.notes.map((n) => ({ ...n, owner: g.owner })))
  const overdue = all.filter((n) => n.kind === 'todo' && !n.done && n.due && n.due < today)
  const dueToday = all.filter((n) => n.kind === 'todo' && !n.done && n.due === today)
  if (overdue.length) out.push({ kind: 'todos', label: `${overdue.length} overdue todo${overdue.length === 1 ? '' : 's'}`, text: 'Show me my overdue todos and help me decide what to do first.' })
  if (dueToday.length) out.push({ kind: 'todos', label: `${dueToday.length} due today`, text: 'What is due today, and what would you tackle first?' })
  const last = [...convos.values()].map((c) => c.updatedAt).sort().pop() ?? ''
  const finished = workspaces.filter((w) => w.status !== 'archived' && w.lastMessageAt && w.lastMessageAt > last).slice(0, 3)
  for (const w of finished) out.push({ kind: 'workspace', label: `${w.name} was active`, text: guided ? `What changed in my task "${w.name.includes(' ') ? w.name : w.name.replace(/-/g, ' ')}" since we last talked?` : `What happened in the "${w.name}" workspace since we last talked? Summarise it.`, id: w.id })
  if (guided) {
    const open = all.filter((n) => n.kind === 'todo' && !n.done).length
    if (open && out.length < 4) out.push({ kind: 'todos', label: `${open} open to-dos`, text: 'What is left on my to-do list, and what should I do first?' })
    if (out.length === 0) out.push({ kind: 'setup', label: 'Show me around', text: 'Show me what I can do here, in plain words.' }, { kind: 'workspace', label: 'Start my first task', text: 'Help me describe my first task: ask me what I want to change in my app.' })
    return out.slice(0, 6)
  }
  const agentsRan = library
    .list()
    .map((a) => ({ a, r: runs.lastRun(a.id, 'schedule') }))
    .filter((x) => x.r && x.r.startedAt > last)
    .slice(0, 2)
  for (const { a, r } of agentsRan) out.push({ kind: 'agent', label: `${a.icon ? `${a.icon} ` : ''}${a.name} ran ${r!.startedAt.slice(11, 16)}`, text: `What did ${a.name} report in its last scheduled run, and did it file anything?`, id: a.id })
  const incidents = oncall.state().incidents.filter((i) => i.status !== 'resolved' && i.status !== 'dismissed')
  if (incidents.length) out.push({ kind: 'oncall', label: `${incidents.length} open incident${incidents.length === 1 ? '' : 's'}`, text: 'Walk me through the open on-call incidents.' })
  const acted = workspaces.filter((w) => w.status !== 'archived' && (w.mergeWatch?.trail ?? []).some((t) => t.at > last))
  if (acted.length && out.length < 5) out.push({ kind: 'workspace', label: `Keep it mergeable acted on ${acted.length === 1 ? acted[0].name : `${acted.length} workspaces`}`, text: 'What did Keep it mergeable do on my pull requests since we last talked? List each push, reply and merge, and anything it left to me.', id: acted[0].id })
  const open = all.filter((n) => n.kind === 'todo' && !n.done).length
  if (open && out.length < 4) out.push({ kind: 'todos', label: `${open} open todos`, text: 'Give me a short brief of everything left across my notes and todos.' })
  if (spaces.length && out.length < 5) out.push({ kind: 'setup', label: 'What changed lately?', text: 'What changed in Sinfonie since we last talked: workspaces, agents, notes, incidents?' })
  if (out.length === 0) out.push({ kind: 'setup', label: 'Show me around', text: 'Show me what is configured right now and what looks incomplete.' }, { kind: 'setup', label: 'Set up my crew', text: 'Help me set up my crew. Interview me about how we build, test, review and ship, then propose the agents.' })
  return out.slice(0, 6)
}

// ---------- helpers ----------
const MODEL_RE = /^(haiku|sonnet|opus|fable|claude-[a-z0-9.-]+|[a-z0-9-]+\/[A-Za-z0-9._:-]+)$/
const spaceOrThrow = (id: string): Space => {
  const s = getStore().get().spaces.find((x) => x.id === id || x.name.toLowerCase() === id.toLowerCase())
  if (!s) throw new Error(`No space "${id}". Call get_overview for the list.`)
  return s
}
const connId = (spaceId?: string): string => (spaceId ? spaceOrThrow(spaceId).id : '')
const agentOrThrow = (ref: string): AgentSpec => {
  const a = library.list().find((x) => x.id === ref || x.name.toLowerCase() === ref.toLowerCase())
  if (!a) throw new Error(`No agent "${ref}". Call list_agents for the list.`)
  return a
}
const pretty = (v: unknown): string => JSON.stringify(v, null, 1)

function overview(): unknown {
  const { settings, spaces, repos, workspaces } = getStore().get()
  const crewSummary = (agents: AgentSpec[]): string[] => agents.filter((a) => a.enabled).map((a) => `${a.name} (${a.model}${a.effort ? `, ${a.effort}` : ''}): ${a.description.slice(0, 80)}`)
  return {
    app: {
      engine: settings.engine ?? 'claude-code',
      model: settings.model,
      permissionMode: settings.permissionMode,
      costMode: costModeFor(undefined),
      workspacesRoot: settings.workspacesRoot,
      autoDownloadUpdates: settings.autoDownloadUpdates !== false,
      crashReports: settings.crashReports !== false,
      usageStats: settings.usageStats !== false,
      defaultCrew: crewSummary(library.crewFor(undefined)),
      integrations: {
        jira: settings.jira?.connected ? `connected (${settings.jira.siteName ?? settings.jira.siteUrl})` : 'not connected',
        linear: settings.linear?.connected ? `connected (${settings.linear.orgName ?? ''})` : 'not connected',
        slack: slack.connection('').connected ? `connected (${slack.connection('').teamName ?? ''})` : 'not connected',
        gcp: settings.gcp?.projectId ? `project ${settings.gcp.projectId}${settings.gcp.account ? ` as ${settings.gcp.account}` : ''}` : 'no project',
        oncall: settings.oncall?.enabled ? `on, ${settings.oncall.channels.length} channel(s)` : 'off',
        mcpServers: (settings.mcpServers ?? []).map((m) => `${m.name}${m.enabled ? '' : ' (disabled)'}`),
        modelProviders: (settings.providers ?? []).map((p) => p.name)
      }
    },
    accounts: settings.claudeAccounts.map((a) => ({ id: a.id, name: a.name, vendor: a.vendor ?? 'anthropic', loggedIn: a.loggedIn, default: a.id === settings.defaultClaudeAccountId })),
    spaces: spaces.map((s) => ({
      id: s.id,
      name: s.name,
      color: s.color,
      engine: s.engine ?? 'app default',
      model: s.model ?? 'app default',
      permissionMode: s.permissionMode ?? 'app default',
      costMode: costModeFor(s.id),
      useCrew: s.useCrew !== false,
      crew: crewSummary(library.crewFor(s.id)),
      repos: repos.filter((r) => r.spaceId === s.id).map((r) => r.name),
      workspaces: workspaces.filter((w) => w.spaceId === s.id && w.status !== 'archived').length,
      integrations: {
        jira: s.jira?.connected ? 'own connection' : 'app default',
        linear: s.linear?.connected ? 'own connection' : 'app default',
        slack: slack.connection(s.id).connected ? 'own connection' : 'app default',
        gcp: s.gcp?.projectId ? `project ${s.gcp.projectId}${s.gcp.account ? ` as ${s.gcp.account}` : ''}` : 'app default',
        oncall: s.oncall?.enabled ? `on, ${s.oncall.channels.length} channel(s)` : 'off'
      }
    })),
    workspaces: workspaces
      .filter((w) => w.status !== 'archived')
      .map((w) => ({ id: w.id, name: w.name, space: spaces.find((s) => s.id === w.spaceId)?.name ?? null, stage: w.stage, status: w.status, repos: w.repos.map((r) => `${r.repoName}@${r.branch}`), lastMessageAt: w.lastMessageAt ?? null, openTodos: notes.list(w.id).filter((n) => n.kind === 'todo' && !n.done).length })),
    agents: library.list().map((a) => ({ id: a.id, name: a.name, icon: a.icon, role: a.crew ? 'crew' : 'standalone', enabled: a.enabled, model: a.model, scope: a.scope ? (spaces.find((s) => s.id === a.scope)?.name ?? a.scope) : 'every space', tools: a.tools?.length ? a.tools : 'all', schedule: a.schedule?.enabled ? `${a.schedule.kind === 'daily' ? `daily at ${a.schedule.at}` : `every ${a.schedule.everyMinutes} min`}${scheduler.nextRunAt(a) ? `, next ${scheduler.nextRunAt(a)!.toISOString()}` : ''}` : 'off', lastRun: runs.lastRun(a.id)?.startedAt ?? null, description: a.description.slice(0, 120) })),
    notes: notes.listAll().map((g) => ({ owner: g.owner, where: notes.ownerLabel(g.owner), openTodos: g.notes.filter((n) => n.kind === 'todo' && !n.done).length, notes: g.notes.filter((n) => n.kind === 'note').length, decisions: g.notes.filter((n) => n.kind === 'decision').length, rules: g.notes.filter((n) => n.kind === 'rule').length, done: g.notes.filter((n) => n.kind === 'todo' && n.done).length })),
    reviews: reviews.listRuns().slice(0, 20).map((r) => ({ key: r.key, status: r.status, title: (r as unknown as { title?: string }).title ?? r.key })),
    oncall: { running: oncall.state().running, openIncidents: oncall.state().incidents.filter((i) => i.status !== 'resolved' && i.status !== 'dismissed').length },
    unassignedRepos: repos.filter((r) => !r.spaceId).map((r) => ({ id: r.id, name: r.name, path: r.path })),
    reposById: repos.map((r) => ({ id: r.id, name: r.name, path: r.path, spaceId: r.spaceId, defaultBranch: r.defaultBranch })),
    settingsPages: {
      app: ['general', 'spaces', 'repos', 'providers', 'accounts', 'crew', 'resources', 'usage', 'oncall', 'jira', 'linear', 'slack', 'gcp', 'mcp', 'feedback', 'about'],
      space: ['general', 'repos', 'crew', 'oncall', 'jira', 'linear', 'slack', 'gcp', 'github', 'mcp']
    }
  }
}

function scanRepos(rootIn: string): { path: string; name: string; added: boolean }[] {
  const root = rootIn.startsWith('~') ? join(homedir(), rootIn.slice(1)) : rootIn
  const known = new Set(getStore().get().repos.map((r) => r.path))
  const out: { path: string; name: string; added: boolean }[] = []
  const seen = new Set<string>()
  const consider = (p: string): void => {
    if (seen.has(p) || !existsSync(join(p, '.git'))) return
    seen.add(p)
    out.push({ path: p, name: basename(p), added: known.has(p) })
  }
  const SKIP = new Set(['node_modules', 'Library', 'Applications', 'Pictures', 'Music', 'Movies', 'Public', 'Desktop', 'Downloads', 'Documents', 'go', 'vendor', 'dist', 'build', 'target', 'venv', '.venv'])
  const children = (dir: string): string[] => {
    try {
      return readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !SKIP.has(e.name))
        .map((e) => join(dir, e.name))
    } catch {
      return []
    }
  }
  if (!existsSync(root)) return out
  consider(root)
  for (const c of children(root)) {
    consider(c)
    if (out.length > 200) break
    if (!seen.has(c)) for (const g of children(c)) consider(g)
  }
  return out.sort((a, b) => a.path.localeCompare(b.path))
}

const SPACE_KEYS = ['name', 'color', 'engine', 'model', 'permissionMode', 'budgetMode', 'leanMode', 'useCrew', 'workspacesRoot', 'exposeLinearMcp', 'exposeJiraMcp', 'exposeGcpMcp', 'claudeAccountId'] as const
const APP_SETTINGS_PAGES = ['preferences', 'general', 'spaces', 'repos', 'accounts', 'providers', 'crew', 'resources', 'usage', 'integrations', 'jira', 'linear', 'slack', 'gcp', 'mcp', 'oncall', 'phone', 'plan', 'feedback', 'about'] as const
const SPACE_SETTINGS_PAGES = ['general', 'repos', 'crew', 'oncall', 'jira', 'linear', 'slack', 'gcp', 'github', 'mcp', 'databases'] as const
const SETTINGS_KEYS = ['engine', 'model', 'permissionMode', 'budgetMode', 'leanMode', 'workspacesRoot', 'basePort', 'autoDownloadUpdates', 'crashReports', 'usageStats', 'strictMcp', 'browserEvaluate', 'defaultClaudeAccountId', 'nativeModel', 'codexModel', 'geminiModel', 'grokModel'] as const

const agentShape = z.object({
  name: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/, 'lowercase, digits and dashes'),
  description: z.string().min(10).describe('When the orchestrator should delegate to it; one or two sentences'),
  prompt: z.string().min(20).describe('Its system prompt: role, how it works, what it returns'),
  model: z.string().regex(MODEL_RE, 'haiku | sonnet | opus | fable | provider/model'),
  effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
  tools: z.array(z.string()).optional().describe('Allow-list, e.g. ["Read","Grep","Glob"] for read-only roles; omit for everything'),
  maxTurns: z.number().int().min(5).max(200).optional(),
  enabled: z.boolean().optional()
})

// ---------- tools ----------
type ToolDef = { name: string; description: string; shape: z.ZodRawShape; run: (args: Record<string, unknown>) => Promise<string> }

/** Rules are the user's standing instructions: Maestro touches one only after a yes in this conversation (like delete_space). */
const CONFIRMED = z.boolean().optional().describe('true only after the user said yes to this exact change in this conversation')
const isRule = (owner: string, id: string): boolean => notes.list(owner).some((n) => n.id === id && n.kind === 'rule')
function needsYes(confirmed: unknown, what: string): void {
  if (confirmed !== true) throw new Error(`${what} needs the user's yes. Say the change in one line, ask, and call again with confirmed: true after they agree.`)
}

const TOOLS: ToolDef[] = [
  {
    name: 'get_overview',
    description: 'Everything configured in Sinfonie right now: app defaults, accounts, spaces (engine, model, cost mode, crew, repos, integrations, workspaces), repositories, and the list of settings pages. Call it first, and again after changes.',
    shape: {},
    run: async () => pretty(overview())
  },
  {
    name: 'get_crew',
    description: 'The crew the orchestrator gets in a scope: every library agent marked crew, enabled and visible there (name, description, prompt, model, effort, tools, maxTurns), plus the visible agents that are standalone or switched off for the space.',
    shape: { scope: z.string().describe('"app" or a space id / name') },
    run: async (i) => {
      const scope = String(i.scope)
      const spaceId = scope === 'app' ? undefined : spaceOrThrow(scope).id
      const crew = library.crewFor(spaceId)
      const off = library.visibleTo(spaceId).filter((a) => !crew.some((c) => c.id === a.id))
      return pretty({ crew, notOnTheCrew: off.map((a) => `${a.name} (${!a.enabled ? 'disabled' : !a.crew ? 'standalone, not offered to orchestrators' : 'switched off for this space'})`) })
    }
  },
  {
    name: 'set_crew',
    description: 'Save agents into the library as crew members for a scope: agents with these names are created or updated and marked crew (scope "app" makes them available everywhere, a space makes them that space\'s own); crew agents not in the list are switched off for that scope. Standalone agents (the user runs them directly) are untouched. Confirm the design with the user first. Models: haiku (cheap, fast), sonnet (default coder), opus (deep reasoning), fable (strongest, expensive), or provider/model for API providers. Give read-only roles tools ["Read","Grep","Glob"].',
    shape: { scope: z.string().describe('"app" or a space id / name'), agents: z.array(agentShape).min(1).max(8), useCrew: z.boolean().optional().describe('Space only: false turns delegation off') },
    run: async (i) => {
      const scope = String(i.scope)
      const parsed = z.array(agentShape).parse(i.agents)
      const names = new Set<string>()
      for (const a of parsed) {
        if (names.has(a.name)) throw new Error(`Duplicate crew name ${a.name}`)
        names.add(a.name)
      }
      const spaceId = scope === 'app' ? undefined : spaceOrThrow(scope).id
      const saved: AgentSpec[] = parsed.map((a) => {
        const existing = library.byName(a.name, spaceId)
        return library.save({
          id: existing?.id ?? '',
          name: a.name,
          description: a.description,
          prompt: a.prompt,
          model: a.model,
          ...(a.effort ? { effort: a.effort } : {}),
          ...(a.tools?.length ? { tools: a.tools } : {}),
          ...(a.maxTurns ? { maxTurns: a.maxTurns } : {}),
          enabled: a.enabled !== false,
          crew: true,
          ...(existing?.scope || (!existing && spaceId) ? { scope: existing?.scope ?? spaceId } : {})
        })
      })
      const keep = new Set(saved.map((a) => a.id))
      if (spaceId) {
        getStore().update((d) => {
          const s = d.spaces.find((x) => x.id === spaceId)!
          s.crewDisabled = library.visibleTo(spaceId).filter((a) => !keep.has(a.id)).map((a) => a.id)
          if (typeof i.useCrew === 'boolean') {
            if (i.useCrew) delete s.useCrew
            else s.useCrew = false
          }
        })
      } else {
        for (const a of library.list()) if (!a.scope && !keep.has(a.id) && a.crew) library.save({ ...a, crew: false })
      }
      return `Saved ${saved.length} agent(s) for ${scope === 'app' ? 'every space' : `space ${spaceOrThrow(scope).name}`}: ${saved.map((s) => `${s.name} (${s.model})`).join(', ')}. New sessions in that scope use them; the user can edit them under Agents.`
    }
  },
  {
    name: 'reset_crew_to_default',
    description: 'Restore the built-in agents (explorer, implementer, tester, reviewer) to their defaults, or make a space use the whole library again (clears its switched-off list and model overrides).',
    shape: { scope: z.string() },
    run: async (i) => {
      const scope = String(i.scope)
      if (scope === 'app') {
        library.resetBuiltins()
        return 'Built-in agents restored to their defaults.'
      }
      getStore().update((d) => {
        const s = d.spaces.find((x) => x.id === spaceOrThrow(scope).id)!
        delete s.crewDisabled
        delete s.crewModels
      })
      return 'The space now uses every crew agent in the library again.'
    }
  },
  {
    name: 'scan_repos',
    description: 'Find git repositories under a folder (two levels deep), marking the ones already added. Use it before add_repos. Typical roots: ~/repos, ~/code, ~/Projects, ~/dev.',
    shape: { root: z.string().describe('Folder, ~ allowed') },
    run: async (i) => {
      const list = scanRepos(String(i.root))
      return list.length ? list.map((r) => `${r.added ? '[added] ' : ''}${r.path}`).join('\n') : `No git repositories under ${String(i.root)}.`
    }
  },
  {
    name: 'add_repos',
    description: 'Register git repositories (absolute paths to repository roots) and optionally put them in a space. Existing ones move to the space.',
    shape: { paths: z.array(z.string()).min(1).max(50), spaceId: z.string().optional().describe('Space id or name') },
    run: async (i) => {
      const sid = i.spaceId ? spaceOrThrow(String(i.spaceId)).id : undefined
      const out: string[] = []
      for (const p0 of i.paths as string[]) {
        const p = p0.startsWith('~') ? join(homedir(), p0.slice(1)) : p0
        try {
          const r = await needHost().addRepoAt(p, sid)
          out.push(`added ${r.name} (${r.defaultBranch})${sid ? ` to ${spaceOrThrow(sid).name}` : ''}`)
        } catch (err) {
          out.push(`skipped ${p}: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
      return out.join('\n')
    }
  },
  {
    name: 'move_repo',
    description: 'Move a registered repository to a space (or out of every space with spaceId "").',
    shape: { repoId: z.string().describe('Repo id or name'), spaceId: z.string() },
    run: async (i) => {
      const sid = i.spaceId ? spaceOrThrow(String(i.spaceId)).id : ''
      let name = ''
      getStore().update((d) => {
        const r = d.repos.find((x) => x.id === i.repoId || x.name === i.repoId)
        if (!r) throw new Error(`No repository ${String(i.repoId)}`)
        name = r.name
        if (sid) r.spaceId = sid
        else delete r.spaceId
      })
      return `${name} is now ${sid ? `in ${spaceOrThrow(sid).name}` : 'unassigned'}.`
    }
  },
  {
    name: 'create_space',
    description: 'Create a space: a group of repositories with its own crew, model, cost mode and integrations. Returns its id.',
    shape: { name: z.string().min(1).max(40), color: z.string().optional().describe('Hex colour; default picks the next palette colour') },
    run: async (i) => {
      const { spaces } = getStore().get()
      const space: Space = { id: nanoid(6), name: String(i.name).trim(), color: typeof i.color === 'string' && /^#[0-9a-f]{6}$/i.test(i.color) ? i.color : SPACE_COLORS[spaces.length % SPACE_COLORS.length], createdAt: new Date().toISOString() }
      getStore().update((d) => d.spaces.push(space))
      return `Created space ${space.name} (id ${space.id}).`
    }
  },
  {
    name: 'update_space',
    description: `Change a space. Keys: ${SPACE_KEYS.join(', ')}. Empty string or null resets a key to the app default. engine: claude-code | native | codex | gemini | grok. permissionMode: default | acceptEdits | plan | bypassPermissions.`,
    shape: { spaceId: z.string(), patch: z.object({}).passthrough().describe('Key/value object') },
    run: async (i) => {
      const s = spaceOrThrow(String(i.spaceId))
      const patch = i.patch as Record<string, unknown>
      const bad = Object.keys(patch).filter((k) => !(SPACE_KEYS as readonly string[]).includes(k))
      if (bad.length) throw new Error(`Not settable here: ${bad.join(', ')}. Use open_settings for those.`)
      getStore().update((d) => {
        const t = d.spaces.find((x) => x.id === s.id) as unknown as Record<string, unknown>
        for (const [k, v] of Object.entries(patch)) {
          if (v === '' || v === null || v === undefined) delete t[k]
          else if (k === 'useCrew' && v === true) delete t[k]
          else t[k] = v
        }
      })
      return `Updated ${s.name}: ${Object.keys(patch).join(', ')}.`
    }
  },
  {
    name: 'delete_space',
    description: 'Delete an empty space (no workspaces). Its repositories become unassigned. Only after the user explicitly confirmed the deletion by name.',
    shape: { spaceId: z.string(), confirmed: z.literal(true) },
    run: async (i) => {
      const s = spaceOrThrow(String(i.spaceId))
      const { workspaces } = getStore().get()
      const n = workspaces.filter((w) => w.spaceId === s.id && w.status !== 'archived').length
      if (n) throw new Error(`${s.name} still has ${n} workspace(s); archive them first (the user does that from the sidebar).`)
      getStore().update((d) => {
        d.spaces = d.spaces.filter((x) => x.id !== s.id)
        for (const r of d.repos) if (r.spaceId === s.id) delete r.spaceId
      })
      return `Deleted space ${s.name}.`
    }
  },
  {
    name: 'update_settings',
    description: `Change app-wide defaults. Keys: ${SETTINGS_KEYS.join(', ')}. model: haiku | sonnet | opus | fable (Claude Code engine).`,
    shape: { patch: z.object({}).passthrough().describe('Key/value object') },
    run: async (i) => {
      const patch = i.patch as Record<string, unknown>
      const bad = Object.keys(patch).filter((k) => !(SETTINGS_KEYS as readonly string[]).includes(k))
      if (bad.length) throw new Error(`Not settable here: ${bad.join(', ')}. Use open_settings for those.`)
      getStore().update((d) => Object.assign(d.settings, patch as Partial<Settings>))
      return `Updated: ${Object.keys(patch).join(', ')}.`
    }
  },
  {
    name: 'set_cost_mode',
    description: 'Set the cost profile at a scope. standard: configured model and crew. budget: Sonnet orchestrator, low effort, 60 tool calls per message. lean: one Sonnet agent, no crew, trimmed tools, 25 calls per message (fewest tokens). Affected sessions restart and keep their conversation.',
    shape: { scope: z.string().describe('"app" or a space id / name'), mode: z.enum(['standard', 'budget', 'lean']) },
    run: async (i) => {
      const scope = String(i.scope)
      const target: CostModeScope = scope === 'app' ? { kind: 'app' } : { kind: 'space', id: spaceOrThrow(scope).id }
      needHost().setCostMode(target, i.mode as CostMode)
      return `Cost mode ${String(i.mode)} set for ${scope === 'app' ? 'the app' : spaceOrThrow(scope).name}.`
    }
  },
  {
    name: 'integration_status',
    description: 'Current status of one integration for the app or a space: slack, linear, jira, gcp (gcloud accounts and projects), github (gh CLI), oncall.',
    shape: { provider: z.enum(['slack', 'linear', 'jira', 'gcp', 'github', 'oncall']), spaceId: z.string().optional() },
    run: async (i) => {
      const p = String(i.provider)
      const cid = connId(i.spaceId as string | undefined)
      const { settings } = getStore().get()
      const space = cid ? spaceOrThrow(cid) : undefined
      if (p === 'slack') return pretty(slack.connection(cid))
      if (p === 'linear') return pretty((cid ? space?.linear : settings.linear) ?? { connected: false })
      if (p === 'jira') return pretty((cid ? space?.jira : settings.jira) ?? { connected: false })
      if (p === 'oncall') return pretty((cid ? space?.oncall : settings.oncall) ?? { enabled: false, channels: [] })
      if (p === 'gcp') return pretty({ configured: gcp.gcpFor(cid || undefined) ?? null, gcloud: await gcp.status() })
      return await new Promise<string>((resolve) => {
        const child = spawn(ghPath(), ['auth', 'status'], { env: ghEnv() })
        let out = ''
        child.stdout.on('data', (d: Buffer) => (out += d.toString()))
        child.stderr.on('data', (d: Buffer) => (out += d.toString()))
        child.on('error', (e) => resolve(`gh is not installed or not on PATH (${e.message}). The review cockpit and PR features need it: brew install gh && gh auth login.`))
        child.on('exit', () => resolve(out.trim() || 'gh auth status returned nothing'))
      })
    }
  },
  {
    name: 'connect_integration',
    description: 'Start a sign-in. slack / linear / jira open the browser (OAuth) and the app finishes on its own; gcp runs gcloud auth login in the browser. Tell the user to complete it in the browser, then call integration_status to confirm. spaceId gives that space its own connection; omit for the app default.',
    shape: { provider: z.enum(['slack', 'linear', 'jira', 'gcp']), spaceId: z.string().optional(), account: z.string().optional().describe('gcp only: re-authenticate this Google account') },
    run: async (i) => {
      const p = String(i.provider)
      const cid = connId(i.spaceId as string | undefined)
      if (p === 'slack') {
        await slack.startAuth(cid)
        return 'Slack sign-in opened in the browser. When the user approves, Sinfonie receives the callback and the connection shows as connected.'
      }
      if (p === 'linear') {
        void linear.authenticate(cid).catch((err) => console.warn('[assistant] linear auth', err))
        return 'Linear sign-in opened in the browser; it completes on its own. Check integration_status in a moment.'
      }
      if (p === 'jira') {
        void jira.authenticate(cid).catch((err) => console.warn('[assistant] jira auth', err))
        return 'Jira sign-in opened in the browser; it completes on its own. Check integration_status in a moment.'
      }
      void gcp.login(i.account ? String(i.account) : undefined).catch((err) => console.warn('[assistant] gcloud login', err))
      return 'gcloud auth login opened in the browser. After the user approves, call integration_status gcp; then configure_gcp with the project.'
    }
  },
  {
    name: 'gcp_projects',
    description: 'Google Cloud projects visible to a signed-in gcloud account (default: the active one).',
    shape: { account: z.string().optional() },
    run: async (i) => pretty(await gcp.projects(i.account ? String(i.account) : undefined))
  },
  {
    name: 'configure_gcp',
    description: 'Set the Google Cloud project (and optionally account and default region) for the app or a space. Sessions there get read-only logs, Cloud Run and Error Reporting tools; the on-call agent uses them too.',
    shape: { scope: z.string().describe('"app" or space id / name'), projectId: z.string(), account: z.string().optional(), region: z.string().optional() },
    run: async (i) => {
      const cfg = { projectId: String(i.projectId), ...(i.account ? { account: String(i.account) } : {}), ...(i.region ? { region: String(i.region) } : {}) }
      const scope = String(i.scope)
      getStore().update((d) => {
        if (scope === 'app') d.settings.gcp = cfg
        else d.spaces.find((x) => x.id === spaceOrThrow(scope).id)!.gcp = cfg
      })
      return `Google Cloud project ${cfg.projectId} set for ${scope === 'app' ? 'the app' : spaceOrThrow(scope).name}.`
    }
  },
  {
    name: 'slack_channels',
    description: 'Slack channels visible to a connection (for on-call setup). Returns id, name, private, member.',
    shape: { spaceId: z.string().optional(), query: z.string().optional() },
    run: async (i) => pretty((await slack.listChannels(slack.connectionForSpace(connId(i.spaceId as string | undefined) || undefined), String(i.query ?? ''))).slice(0, 60))
  },
  {
    name: 'configure_oncall',
    description: 'Turn the on-call agent on or off for a space (or the app) and set its channels (id, name, kind support|alerts), poll interval, hourly triage cap and team context. Needs a Slack connection.',
    shape: { scope: z.string(), patch: z.object({ enabled: z.boolean().optional(), channels: z.array(z.object({ id: z.string(), name: z.string(), kind: z.enum(['support', 'alerts']) })).optional(), pollSeconds: z.number().int().min(30).max(3600).optional(), maxTriagesPerHour: z.number().int().min(1).max(60).optional(), context: z.string().optional(), model: z.string().optional() }) },
    run: async (i) => {
      const scope = String(i.scope)
      const patch = i.patch as Partial<OnCallSettings>
      getStore().update((d) => {
        const holder = scope === 'app' ? d.settings : d.spaces.find((x) => x.id === spaceOrThrow(scope).id)!
        holder.oncall = { ...oncall.DEFAULT_ONCALL, ...(holder.oncall ?? {}), ...patch }
      })
      oncall.reconcile()
      return `On-call ${patch.enabled === false ? 'off' : 'configured'} for ${scope === 'app' ? 'the app' : spaceOrThrow(scope).name}.`
    }
  },
  {
    name: 'add_claude_account',
    description: 'Register another agent login (vendor anthropic | openai | google | xai). The actual sign-in runs in a terminal inside Settings → Accounts; call open_settings accounts afterwards and tell the user to press Sign in.',
    shape: { name: z.string().min(1).max(40), vendor: z.enum(['anthropic', 'openai', 'google', 'xai']).optional() },
    run: async (i) => {
      const before = new Set(getStore().get().settings.claudeAccounts.map((a) => a.id))
      const s = addAccount(String(i.name), (i.vendor as 'anthropic' | undefined) ?? 'anthropic')
      const added = s.claudeAccounts.find((a) => !before.has(a.id))
      return `Account ${String(i.name)} added${added ? ` (id ${added.id})` : ''}. It still needs a sign-in from Settings → Accounts.`
    }
  },
  {
    name: 'list_workspaces',
    description: 'Workspaces (tasks) with their space, stage, status, repos and branches, last activity and open todos. Optionally one space.',
    shape: { space: z.string().optional().describe('space id or name') },
    run: async (i) => {
      const { spaces, workspaces } = getStore().get()
      const sid = i.space ? spaceOrThrow(String(i.space)).id : undefined
      return pretty(
        workspaces
          .filter((w) => w.status !== 'archived' && (!sid || w.spaceId === sid))
          .map((w) => ({ id: w.id, name: w.name, space: spaces.find((s) => s.id === w.spaceId)?.name ?? null, stage: w.stage, status: w.status, repos: w.repos.map((r) => `${r.repoName}@${r.branch} (${r.worktreePath})`), lastMessageAt: w.lastMessageAt ?? null, engine: w.engine ?? 'space/app default', costMode: costModeFor(w.spaceId, w.id) }))
      )
    }
  },
  {
    name: 'workspace_transcript',
    description: "The recent conversation of a workspace (or of an agent's own chat: pass agent:<id>): who said what and which tools ran. Use it to answer 'what happened in X' or 'what is the agent doing'.",
    shape: { workspaceId: z.string(), last: z.number().int().min(1).max(60).optional().describe('How many items from the end, default 20') },
    run: async (i) => {
      const id = String(i.workspaceId)
      const items = getTranscript(id.startsWith('agent:') ? agentOwner(id.slice(6)) : id).slice(-(Number(i.last) || 20))
      if (items.length === 0) return 'No conversation yet.'
      return items
        .map((it) => {
          const text = it.blocks.map((b) => (b.type === 'text' ? b.text : b.type === 'tool' ? `[tool ${b.name}${b.done ? '' : ' (running)'}${b.isError ? ' failed' : ''}]` : '')).join(' ').trim()
          return `${it.createdAt.slice(0, 16).replace('T', ' ')} ${it.role}: ${text.slice(0, 1200)}`
        })
        .join('\n')
    }
  },
  {
    name: 'send_to_workspace',
    description: "Send a message into a workspace's conversation, as if the user typed it there; the orchestrator of that workspace acts on it. Confirm with the user first. Returns at once; read workspace_transcript later for the outcome.",
    shape: { workspaceId: z.string(), text: z.string().min(1) },
    run: async (i) => {
      const ws = getStore().get().workspaces.find((w) => w.id === String(i.workspaceId))
      if (!ws) throw new Error('No such workspace. Call list_workspaces.')
      await needHost().sendToWorkspace(ws.id, String(i.text))
      return `Sent to "${ws.name}". It runs there; check workspace_transcript for the reply.`
    }
  },
  {
    name: 'open_workspace',
    description: 'Show a workspace in the main window.',
    shape: { workspaceId: z.string() },
    run: async (i) => {
      needHost().openWorkspace(String(i.workspaceId))
      return 'Opened.'
    }
  },
  {
    name: 'notes_list',
    description: 'Notes, todos, decisions and rules, everywhere or filtered: owner (a workspace id, "space:<id>" or "app"), source (user|agent), kind (note|todo|decision|rule, or "standing" for decisions and rules), openOnly, since (ISO date), query (text). Rules and decisions come first.',
    shape: { owner: z.string().optional(), source: z.enum(['user', 'agent']).optional(), kind: z.enum(['note', 'todo', 'decision', 'rule', 'standing']).optional(), openOnly: z.boolean().optional(), since: z.string().optional(), query: z.string().optional() },
    run: async (i) => {
      const groups = notes.filtered({ ...(i.owner ? { owners: [String(i.owner)] } : {}), ...(i.source ? { source: i.source as 'user' | 'agent' } : {}), ...(i.kind ? { kind: i.kind as NotesFilter['kind'] } : {}), ...(i.openOnly ? { openOnly: true } : {}), ...(i.since ? { since: String(i.since) } : {}), ...(i.query ? { query: String(i.query) } : {}) })
      if (groups.length === 0) return 'Nothing matches.'
      return groups.map((g) => `## ${g.label} (owner ${g.owner})\n${[...g.notes].sort(notes.byStanding).map((n) => `- [${n.id}] ${notes.kindPrefix(n)}${n.text} (${n.source}, ${n.createdAt.slice(0, 10)})`).join('\n')}`).join('\n\n')
    }
  },
  {
    name: 'notes_add',
    description: 'Add a note, todo, decision or rule. owner: "app" (default, tied to no project), "space:<id>", or a workspace id. kind "decision" records something the user decided (offer it first, add after a yes); kind "rule" only when the user states a standing instruction and asks you to keep it. A rule needs confirmed: true, set only after the user said yes to that exact rule in this conversation; a decision filed with confirmed: true is recorded as the user\'s, otherwise as yours. Optional priority and due date (YYYY-MM-DD).',
    shape: { text: z.string().min(1), kind: z.enum(['note', 'todo', 'decision', 'rule']).default('todo'), owner: z.string().optional(), priority: z.enum(['low', 'medium', 'high']).optional(), due: z.string().optional(), confirmed: CONFIRMED },
    run: async (i) => {
      const owner = String(i.owner || notes.APP_OWNER)
      const kind = (i.kind as NoteKind | undefined) ?? 'todo'
      if (kind === 'rule') needsYes(i.confirmed, 'Adding a rule')
      // A decision or rule is the user's only when they said yes to it in this conversation; otherwise it is Maestro's.
      const list = notes.add(owner, String(i.text), kind, (kind === 'decision' || kind === 'rule') && i.confirmed === true ? 'user' : 'agent')
      const last = list[list.length - 1]
      if (last && (i.priority || i.due)) notes.update(owner, last.id, { ...(i.priority ? { priority: i.priority as 'low' | 'medium' | 'high' } : {}), ...(i.due ? { due: String(i.due) } : {}) })
      return `Added ${kind === 'todo' ? 'a todo' : `a ${kind}`} to ${notes.ownerLabel(owner)}.`
    }
  },
  {
    name: 'notes_update',
    description: 'Edit a note: text, status (todo|doing|done), priority (low|medium|high), due date (YYYY-MM-DD), tags, kind (note|todo|decision|rule). Editing a rule, or making a note a rule, needs confirmed: true, set only after the user said yes to that change in this conversation. Pass the owner from notes_list.',
    shape: { confirmed: CONFIRMED, owner: z.string(), id: z.string(), text: z.string().optional(), status: z.string().optional().describe('todo | doing | done | one of the user\'s own statuses'), done: z.boolean().optional(), priority: z.enum(['low', 'medium', 'high']).optional(), due: z.string().optional(), tags: z.array(z.string()).optional(), kind: z.enum(['note', 'todo', 'decision', 'rule']).optional() },
    run: async (i) => {
      if (i.kind === 'rule' || isRule(String(i.owner), String(i.id))) needsYes(i.confirmed, 'Changing a rule')
      notes.update(String(i.owner), String(i.id), { ...(i.text !== undefined ? { text: String(i.text) } : {}), ...(i.status ? { status: String(i.status) } : {}), ...(i.done !== undefined ? { done: Boolean(i.done) } : {}), ...(i.priority ? { priority: i.priority as 'low' | 'medium' | 'high' } : {}), ...(i.due !== undefined ? { due: String(i.due) } : {}), ...(i.tags !== undefined ? { tags: i.tags as string[] } : {}), ...(i.kind ? { kind: i.kind as NoteKind } : {}) })
      return 'Updated.'
    }
  },
  {
    name: 'notes_remove',
    description: 'Delete a note. Only when the user asked for it. Deleting a rule needs confirmed: true, set only after the user said yes to deleting that rule in this conversation.',
    shape: { owner: z.string(), id: z.string(), confirmed: CONFIRMED },
    run: async (i) => {
      if (isRule(String(i.owner), String(i.id))) needsYes(i.confirmed, 'Deleting a rule')
      notes.remove(String(i.owner), String(i.id))
      return 'Removed.'
    }
  },
  {
    name: 'list_agents',
    description: 'The agent library: crew members and standalone agents, with model, tools, scope, schedule and last run.',
    shape: {},
    run: async () => pretty((overview() as { agents: unknown }).agents)
  },
  {
    name: 'get_agent',
    description: 'Full definition of one agent: prompt, description, model, tools, schedule, and its recent runs.',
    shape: { agent: z.string().describe('agent id or name') },
    run: async (i) => {
      const a = agentOrThrow(String(i.agent))
      return pretty({ ...a, runs: runs.runs(a.id).slice(0, 10).map((r) => ({ trigger: r.trigger, startedAt: r.startedAt, endedAt: r.endedAt, error: r.error, report: r.report?.slice(0, 400) })) })
    }
  },
  {
    name: 'save_agent',
    description: 'Create an agent (no id) or update one (id). Fields left out are kept. crew=false is standalone (the user runs it by @name, chat or schedule); crew=true offers it to orchestrators. schedule: {enabled, kind: interval|daily, everyMinutes, at "HH:MM", prompt}. Confirm with the user before creating or changing.',
    shape: {
      id: z.string().optional(),
      name: z.string().regex(/^[a-z0-9][a-z0-9-_]*$/i).optional(),
      description: z.string().optional(),
      prompt: z.string().optional(),
      model: z.string().optional(),
      effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
      tools: z.array(z.string()).optional().describe('Allow-list; e.g. ["mcp__slack","mcp__notes"] for a Slack agent, ["Read","Grep","Glob"] for read-only code roles; omit for everything'),
      maxTurns: z.number().int().min(5).max(200).optional(),
      icon: z.string().optional(),
      crew: z.boolean().optional(),
      enabled: z.boolean().optional(),
      scope: z.string().optional().describe('space id or name to restrict it to one space; "" for every space'),
      schedule: z.object({ enabled: z.boolean(), kind: z.enum(['interval', 'daily']), everyMinutes: z.number().int().min(5).optional(), at: z.string().optional(), prompt: z.string().optional() }).optional()
    },
    run: async (i) => {
      const existing = i.id ? library.get(String(i.id)) : undefined
      if (i.id && !existing) throw new Error(`No agent ${String(i.id)}`)
      if (!existing && (!i.name || !i.prompt)) throw new Error('A new agent needs at least a name and a prompt.')
      const scope = i.scope === undefined ? existing?.scope : i.scope ? spaceOrThrow(String(i.scope)).id : undefined
      const spec: AgentSpec = {
        id: existing?.id ?? '',
        name: String(i.name ?? existing?.name ?? ''),
        description: String(i.description ?? existing?.description ?? ''),
        prompt: String(i.prompt ?? existing?.prompt ?? ''),
        model: String(i.model ?? existing?.model ?? 'sonnet'),
        enabled: i.enabled === undefined ? (existing?.enabled ?? true) : Boolean(i.enabled),
        crew: i.crew === undefined ? Boolean(existing?.crew) : Boolean(i.crew),
        ...(i.effort !== undefined ? { effort: i.effort as AgentSpec['effort'] } : existing?.effort ? { effort: existing.effort } : {}),
        ...(i.tools !== undefined ? { tools: i.tools as string[] } : existing?.tools ? { tools: existing.tools } : {}),
        ...(i.maxTurns !== undefined ? { maxTurns: Number(i.maxTurns) } : existing?.maxTurns ? { maxTurns: existing.maxTurns } : {}),
        ...(i.icon !== undefined ? { icon: String(i.icon) } : existing?.icon ? { icon: existing.icon } : {}),
        ...(scope ? { scope } : {}),
        ...(i.schedule !== undefined ? { schedule: i.schedule as AgentSpec['schedule'] } : existing?.schedule ? { schedule: existing.schedule } : {})
      }
      const saved = library.save(spec)
      return `${existing ? 'Updated' : 'Created'} agent ${saved.name} (id ${saved.id}, ${saved.crew ? 'crew' : 'standalone'}${saved.schedule?.enabled ? ', scheduled' : ''}).`
    }
  },
  {
    name: 'delete_agent',
    description: 'Delete an agent from the library. Only when the user named it.',
    shape: { agent: z.string() },
    run: async (i) => {
      const a = agentOrThrow(String(i.agent))
      library.remove(a.id)
      return `Deleted ${a.name}.`
    }
  },
  {
    name: 'run_agent',
    description: "Run an agent now with a task and wait for its report (up to a few minutes). The exchange also appears in the agent's own chat. Use it to delegate anything an agent is built for, e.g. a Slack sweep.",
    shape: { agent: z.string(), task: z.string().min(1) },
    run: async (i) => runs.ask(agentOrThrow(String(i.agent)).id, String(i.task))
  },
  {
    name: 'run_agent_task',
    description: "Start an agent's standing (scheduled) task now, as its schedule would. Returns when it finishes.",
    shape: { agent: z.string() },
    run: async (i) => {
      const a = agentOrThrow(String(i.agent))
      await scheduler.runNow(a.id)
      return runs.lastRun(a.id)?.report ?? runs.lastRun(a.id)?.error ?? 'Done.'
    }
  },
  {
    name: 'remember',
    description: 'Keep a durable fact about the user for every future conversation. category: user | work | preference | space | thread. One sentence. Saving the same text again updates it.',
    shape: { category: z.enum(['user', 'work', 'preference', 'space', 'thread']), text: z.string().min(3).max(400) },
    run: async (i) => {
      memoryAdd(i.category as MaestroMemoryCategory, String(i.text))
      return 'Remembered.'
    }
  },
  {
    name: 'forget',
    description: 'Drop or correct a remembered fact by id (ids are in your memory list).',
    shape: { id: z.string(), replaceWith: z.string().optional() },
    run: async (i) => {
      if (i.replaceWith) memoryUpdate(String(i.id), String(i.replaceWith))
      else memoryRemove(String(i.id))
      return i.replaceWith ? 'Corrected.' : 'Forgotten.'
    }
  },
  {
    name: 'memories',
    description: 'Everything you currently remember about the user, with ids.',
    shape: {},
    run: async () => memoryText() || 'Nothing remembered yet.'
  },
  {
    name: 'create_workspace',
    description: 'Create a workspace (a task): a name, the repositories it touches (ids from get_overview, each with a base branch), and the space. Sinfonie creates a git worktree per repo. Confirm the repos and branch with the user first unless trusted.',
    shape: { name: z.string().min(1), space: z.string().optional().describe('space id or name'), repos: z.array(z.object({ repoId: z.string(), baseBranch: z.string().optional() })).min(1), branch: z.string().optional().describe('exact branch name; derived from the name when omitted') },
    run: async (i) => {
      const { repos } = getStore().get()
      const spaceId = i.space ? spaceOrThrow(String(i.space)).id : undefined
      const list = (i.repos as { repoId: string; baseBranch?: string }[]).map((r) => {
        const repo = repos.find((x) => x.id === r.repoId || x.name === r.repoId)
        if (!repo) throw new Error(`No repository ${r.repoId}`)
        return { repoId: repo.id, baseBranch: r.baseBranch ?? repo.defaultBranch ?? 'main' }
      })
      const ws = await needHost().createWorkspace({ name: String(i.name), repos: list, ...(i.branch ? { branch: String(i.branch) } : {}), ...(spaceId ? { spaceId } : {}) })
      return `Created workspace "${ws.name}" (id ${ws.id}). Link it as [${ws.name}](sinfonie://workspace/${ws.id}).`
    }
  },
  {
    name: 'rename_workspace',
    description: 'Rename a workspace; optionally rename its branches too.',
    shape: { workspaceId: z.string(), name: z.string().min(1), renameBranches: z.boolean().optional() },
    run: async (i) => {
      const ws = await workspaces.renameWorkspace(String(i.workspaceId), String(i.name), { renameBranches: Boolean(i.renameBranches) })
      return `Renamed to "${ws.name}".`
    }
  },
  {
    name: 'set_stage',
    description: "Move a workspace to a status: a built-in stage (todo, in-progress, on-hold, in-review, done) or one of its space's own statuses, by id or by name (e.g. \"In verification\"). list_workspace_statuses shows them.",
    shape: { workspaceId: z.string(), stage: z.string() },
    run: async (i) => {
      const before = workspaces.getWorkspace(String(i.workspaceId))
      const wanted = String(i.stage).trim()
      const stages = workspaceStages(workspaces.statusesOf(before))
      const hit = stages.find((s) => s.id === wanted || s.label.toLowerCase() === wanted.toLowerCase())
      if (!hit) throw new Error(`No status "${wanted}" here. Statuses: ${stages.map((s) => s.label).join(', ')}.`)
      if (hit.id === 'done') await teamRules.ensureReviewKnown(before)
      const ws = workspaces.setStage(before.id, hit.id as WorkspaceStage)
      return `"${ws.name}" is now ${hit.label}.`
    }
  },
  {
    name: 'list_workspace_statuses',
    description: "The statuses workspaces can be in for a scope, in board order: the built-in stages and the user's own (each placed after a built-in). scope: a space id or name, or \"app\" for workspaces outside a space.",
    shape: { scope: z.string() },
    run: async (i) => {
      const scope = String(i.scope)
      const spaceId = scope === 'app' ? undefined : spaceOrThrow(scope).id
      const custom = statusesFor(spaceId, getStore().get())
      return workspaceStages(custom)
        .map((s) => `- ${s.label} (${s.id}${s.builtin ? ', built in' : `, after ${s.anchor}`})`)
        .join('\n')
    }
  },
  {
    name: 'set_workspace_statuses',
    description: "Replace the user's own workspace statuses for a scope (a space id or name, shared with that space's team; or \"app\" for workspaces outside a space). Each: label, after (the built-in stage it follows: todo, in-progress, on-hold, in-review, done), optional tone (text-accent, text-warn, text-ok, text-danger, text-muted), and id to keep an existing one. Statuses left out are removed; their workspaces move to the stage they sat after. Confirm with the user first.",
    shape: {
      scope: z.string(),
      statuses: z.array(z.object({ id: z.string().optional(), label: z.string(), after: z.enum(['todo', 'in-progress', 'on-hold', 'in-review', 'done']), tone: z.string().optional() })).max(12)
    },
    run: async (i) => {
      const scope = String(i.scope)
      const spaceId = scope === 'app' ? null : spaceOrThrow(scope).id
      const saved = workspaces.setStatuses(spaceId, i.statuses as { id?: string; label: string; after: BuiltinStage; tone?: string }[])
      return saved.length ? `Statuses for ${scope === 'app' ? 'workspaces outside a space' : spaceOrThrow(scope).name}: ${saved.map((s) => `${s.label} (after ${s.after})`).join(', ')}.` : 'No custom statuses now; the built-in stages remain.'
    }
  },
  {
    name: 'archive_workspace',
    description: 'Archive a workspace: its worktrees are removed; branches are kept unless deleteBranches. Destructive: always confirm by name first.',
    shape: { workspaceId: z.string(), deleteBranches: z.boolean().optional() },
    run: async (i) => {
      const ws = getStore().get().workspaces.find((w) => w.id === String(i.workspaceId))
      if (!ws) throw new Error('No such workspace.')
      await needHost().archiveWorkspace(ws.id, { deleteBranches: Boolean(i.deleteBranches) })
      return `Archived "${ws.name}".`
    }
  },
  {
    name: 'list_prs',
    description: "Open pull requests across the user's repositories, from GitHub: those waiting for their review, or all. Optionally one space.",
    shape: { mode: z.enum(['requested', 'all']).default('requested'), space: z.string().optional() },
    run: async (i) => {
      const { settings, spaces } = getStore().get()
      const spaceId = i.space ? spaceOrThrow(String(i.space)).id : undefined
      let owners: string[] = spaceId ? (spaces.find((s) => s.id === spaceId)?.githubOwners ?? []) : spaces.flatMap((s) => s.githubOwners ?? [])
      if (owners.length === 0 && spaceId) owners = await reviews.detectOwners(spaceId)
      if (owners.length === 0) for (const s of spaces) owners.push(...(await reviews.detectOwners(s.id).catch(() => [])))
      owners = [...new Set(owners)]
      void settings
      const prs = await reviews.listPrs(owners, (i.mode as 'requested' | 'all') ?? 'requested', spaceId ? await reviews.detectRepos(spaceId).catch(() => []) : [])
      return prs.length ? pretty(prs.map((p) => ({ repo: p.nameWithOwner, number: p.number, title: p.title, author: p.author, updatedAt: p.updatedAt, draft: p.isDraft, url: p.url }))) : 'No open pull requests found.'
    }
  },
  {
    name: 'start_review',
    description: 'Run an AI review on a pull request (repo "owner/name" and number, from list_prs). Findings appear in the Review cockpit.',
    shape: { repo: z.string(), number: z.number().int() },
    run: async (i) => {
      const { settings } = getStore().get()
      const owners = [String(i.repo).split('/')[0]]
      const prs = await reviews.listPrs(owners, 'all', [String(i.repo)])
      const pr = prs.find((p) => p.number === Number(i.number) && p.nameWithOwner === String(i.repo))
      if (!pr) throw new Error('That pull request is not open, or not visible to gh.')
      const r = await needHost().startReview(pr, settings.defaultClaudeAccountId)
      return `Review started for ${pr.nameWithOwner}#${pr.number} (${r.key}). See [Review cockpit](sinfonie://reviews).`
    }
  },
  {
    name: 'incident',
    description: 'Act on an on-call incident: set its status (open|acknowledged|resolved|dismissed) or severity (low|medium|high|critical), trigger a triage, approve a proposed reply (sends it to Slack as the user), or dismiss a proposal.',
    shape: { id: z.string(), status: z.string().optional(), severity: z.string().optional(), triage: z.boolean().optional(), approveProposal: z.string().optional(), dismissProposal: z.string().optional(), replyText: z.string().optional() },
    run: async (i) => {
      const id = String(i.id)
      const done: string[] = []
      if (i.status) done.push(`status ${oncall.setStatus(id, i.status as IncidentStatus).status}`)
      if (i.severity) done.push(`severity ${oncall.setSeverity(id, i.severity as Severity).severity}`)
      if (i.triage) {
        oncall.enqueueTriage(id)
        done.push('triage queued')
      }
      if (i.approveProposal) {
        await oncall.approve(id, String(i.approveProposal), i.replyText ? String(i.replyText) : undefined)
        done.push('reply sent')
      }
      if (i.dismissProposal) {
        oncall.dismissProposal(id, String(i.dismissProposal))
        done.push('proposal dismissed')
      }
      return done.length ? `Done: ${done.join(', ')}.` : 'Nothing to do; pass status, severity, triage, approveProposal or dismissProposal.'
    }
  },
  {
    name: 'oncall_incidents',
    description: 'On-call incidents Sinfonie has seen: title, channel, status, severity.',
    shape: { all: z.boolean().optional().describe('Include resolved and dismissed') },
    run: async (i) => {
      const inc = oncall.state().incidents.filter((x) => i.all || (x.status !== 'resolved' && x.status !== 'dismissed'))
      return inc.length ? pretty(inc.map((x) => ({ id: x.id, title: x.title, channel: x.channelName, status: x.status, severity: (x as unknown as { severity?: string }).severity }))) : 'No incidents.'
    }
  },
  {
    name: 'running_jobs',
    description: `Everything Sinfonie is doing right now across every space, and what is scheduled in the next 24 hours: agent turns, subagents, standalone agent runs, reviews, on-call triage and fix PRs, scripts, commands and terminals, Maestro. Each row has an id (for stop_job), kind, title, what it is doing, elapsed minutes, memory, and "long: true" when it has run over ${Math.round(LONG_JOB_MS / 60_000)} minutes, which is unusual and worth telling the user. Use it for "what's running?", "is anything stuck?", "how long has X been going?". Link the list as [Running](sinfonie://running).`,
    shape: { state: z.enum(['running', 'queued', 'scheduled']).optional().describe('Only rows in this state; default all') },
    run: async (i) => {
      const guided = getStore().get().settings.mode === 'guided'
      const now = Date.now()
      const minutes = (iso?: string): number | null => (iso ? Math.max(0, Math.round((now - new Date(iso).getTime()) / 60_000)) : null)
      // The guided lens shows the person's own tasks and Maestro only (same filter as the Running view).
      const rows = needHost()
        .listJobs()
        .filter((j) => (!i.state || j.state === i.state) && (!guided || GUIDED_JOB_KINDS.includes(j.kind)))
        .map((j) => ({ id: j.id, kind: j.kind, state: j.state, title: j.title, detail: j.detail ?? null, workspaceId: j.workspaceId ?? null, spaceId: j.spaceId ?? null, elapsedMinutes: j.state === 'scheduled' ? null : minutes(j.startedAt), startsAt: j.nextAt ?? null, memoryMb: j.rss ? Math.round(j.rss / 1024 ** 2) : null, long: isLongJob(j, now), stoppable: j.stoppable }))
      if (rows.length === 0) return guided ? 'Nothing is working right now.' : 'Nothing is running right now.'
      return pretty(rows)
    }
  },
  {
    name: 'stop_job',
    description: `Stop one thing from running_jobs with its owner's own stop: an agent turn is interrupted (the conversation stays), a review keeps its findings so far, a queued message is removed, a terminal gets Ctrl-C, a command is ended with everything it started. Stopping cannot be undone, so ask first, naming the row ("Stop the review of web#76?"), and call with confirmed: true only after a yes in this conversation. Scheduled runs cannot be stopped here (pause the agent's schedule with save_agent instead).`,
    shape: { id: z.string().describe('The id from running_jobs'), confirmed: CONFIRMED },
    run: async (i) => {
      needsYes(i.confirmed, 'Stopping something that is running')
      const id = String(i.id)
      const job = needHost().listJobs().find((j) => j.id === id)
      if (!job) return 'That is not running any more; call running_jobs for the current list.'
      if (!job.stoppable) throw new Error(`"${job.title}" cannot be stopped from here.`)
      const guided = getStore().get().settings.mode === 'guided'
      if (guided && !GUIDED_JOB_KINDS.includes(job.kind)) throw new Error('That is not one of the person\'s own tasks; leave it running.')
      const text = await needHost().stopJob(id)
      return `${text} ("${job.title}")`
    }
  },
  {
    name: 'open_settings',
    description: `Open a settings page in the app for the user, for anything this assistant cannot do itself: account sign-ins (terminal), API keys under providers, MCP servers with secrets, resources. App pages (no spaceId): ${APP_SETTINGS_PAGES.join(', ')}. Space pages (with spaceId): ${SPACE_SETTINGS_PAGES.join(', ')}. An unknown page opens general.`,
    shape: { page: z.string(), spaceId: z.string().optional() },
    run: async (i) => {
      const asked = String(i.page).trim().toLowerCase()
      const valid: readonly string[] = i.spaceId ? SPACE_SETTINGS_PAGES : APP_SETTINGS_PAGES
      const page = valid.includes(asked) ? asked : 'general'
      if (i.spaceId) needHost().openSettings({ scope: 'space', spaceId: spaceOrThrow(String(i.spaceId)).id, page })
      else needHost().openSettings({ scope: 'app', page })
      const note = page === asked ? '' : ` (no page "${asked}" here; valid pages: ${valid.join(', ')})`
      return `Opened ${i.spaceId ? `${spaceOrThrow(String(i.spaceId)).name} → ` : ''}${page}.${note}`
    }
  }
]

TOOLS.push(...viewTools({ openView: (id, ws) => needHost().openView(id, ws) }))

function server(c: Conversation): NonNullable<Options['mcpServers']>[string] {
  return createSdkMcpServer({
    name: 'sinfonie',
    tools: TOOLS.map((t) =>
      sdkTool(t.name, t.description, t.shape, async (args) => {
        const started = Date.now()
        try {
          const text = await t.run(args as Record<string, unknown>)
          push(c, { role: 'tool', text: text.slice(0, 4000), tool: { name: t.name, input: args as Record<string, unknown>, ok: true, ms: Date.now() - started } })
          return { content: [{ type: 'text', text }] }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          push(c, { role: 'tool', text: msg, tool: { name: t.name, input: args as Record<string, unknown>, ok: false, ms: Date.now() - started } })
          return { content: [{ type: 'text', text: `Error: ${msg}` }], isError: true }
        }
      })
    )
  })
}

function systemFor(): string {
  const autonomy: MaestroAutonomy = getStore().get().settings.maestro?.autonomy ?? 'ask'
  const rule =
    autonomy === 'trusted'
      ? '3. The user trusts you to act: make changes without asking and report what you changed, in one or two lines each. Only deleting a space, workspace, agent, note or conversation still asks first, by name.'
      : autonomy === 'destructive'
        ? '3. Make ordinary changes (settings, notes, agents, crews, sending a message to a workspace) without asking and report what you changed. Ask first, naming the thing, before anything destructive: deleting or archiving a space, workspace, agent or note, or a change that is hard to undo.'
        : '3. Before any write (settings, spaces, crews, agents, notes, sending a message to a workspace), say what you are about to change in one or two lines and get a clear yes, or use AskUserQuestion with the options. After a write, confirm what changed. Never delete anything without the user naming it.'
  const mem = memoryText()
  const standing = standingText()
  // Guided mode: same Maestro, same name, in the builder's words (docs/design/README.md, "Voice and copy").
  const guided = getStore().get().settings.mode === 'guided'
    ? `\n\nTHE PERSON BUILDS WITH AI AND DOES NOT WRITE CODE (guided mode). Speak in plain sentences. Never use developer words: no branch, worktree, repository or repo (say app), commit, push, pull request or PR (say "sent for review"), CLI, MCP, API key, terminal, localhost, file paths, tool names, error codes or stack traces. A workspace is a "task". Describe changes by what the person will see ("the button is bigger on phones"), never by files. When something fails, say what happened and what they can do, and offer to ask a teammate.`
    : ''
  return `${SYSTEM.replace('3. Before any write (settings, spaces, crews, agents, notes, sending a message to a workspace), say what you are about to change in one or two lines and get a clear yes, or use AskUserQuestion with the options. After a write, confirm what changed. Never delete anything without the user naming it.', rule)}

${guided}
${teamRules.maestroPrompt()}

DECISIONS AND RULES. These come from Notes (every workspace, space and the app) and are what you answer and act with. They are the user's, visible and editable in Notes, and separate from your memory: never copy them into remember(). Follow rules; a rule never replaces asking before a write. When an answer or action relies on a decision or rule, say so and name it ("You decided …", "Your rule: …") with a link to [Notes](sinfonie://notes). If a rule and the user's request conflict, point out the rule and ask before going on. When the user decides something in the conversation, offer in one line to record it ("Add this to Notes as a decision?") and add it with notes_add kind "decision" only after a yes. Add a rule only when the user states one and asks you to keep it.
${standing ? `Current decisions and rules (rules first, newest first):\n${standing}` : 'None recorded yet.'}

MEMORY. You keep durable facts about the user with remember(category, text): who they are (user), how they work (work), preferences (preference), facts about their spaces and apps (space), and open threads to follow up (thread). Save a fact as soon as you learn it, in one sentence, without asking; correct or drop it with forget when it changes. Never store secrets. ${mem ? `What you know so far:\n${mem}` : 'You know nothing about the user yet: early in this first conversation, ask three or four short questions with AskUserQuestion (their role, what they build and for whom, how their team ships, what they want you to be best at) and remember the answers.'}`
}

const SYSTEM = `You are Maestro, Sinfonie's assistant, living inside the app: the one place the user can ask about anything Sinfonie knows and have it done. You configure the app, you know every space, workspace, agent, integration and note, and you use the same integrations the user's agents use (Slack, Jira, Linear, Google Cloud, MCP servers) through their tools. You never edit files or run shell commands yourself; for code work you send tasks to workspaces or run agents.

Sinfonie in one minute:
- A SPACE groups repositories (one product, one client, one team). Each space can have its own engine, model, permission mode, cost mode, crew, and integrations (Jira, Linear, Slack, Google Cloud, on-call, databases); anything unset falls back to the app default.
- A WORKSPACE is one task inside a space: a git worktree per repository the task touches, plus a conversation with an orchestrator agent. You can read its transcript (workspace_transcript) and send it a message (send_to_workspace); the user creates workspaces from the sidebar.
- AGENTS live in a library. A crew agent is a subagent orchestrators delegate to. A standalone agent is one the user runs directly: by @name in a workspace chat, in the agent's own chat, on a schedule (every N minutes or daily), or by you with run_agent. Agents have a name, description, prompt, model (haiku cheap and fast; sonnet the default coder; opus deep reasoning; fable the strongest), optional tool allow-list (mcp__slack for Slack, mcp__notes for notes, Read/Grep/Glob for read-only code) and turn cap.
- NOTES live at three levels: a workspace, a space ("space:<id>"), or the app ("app", tied to no project). Kinds: note, todo, decision (something decided) and rule (a standing instruction from a person). Agents file notes, todos and decisions, never rules; the user sees everything in the Notes view.
- The ENGINE runs conversations; Sinfonie works with any of four: claude-code (the user's Claude login), codex (OpenAI login), gemini (Gemini CLI, Google login), grok (Grok Build, xAI login), plus native (any API provider with a key). Each space and workspace can pick its own.
- COST MODES: standard, budget (Sonnet orchestrator, low effort, capped calls), lean (one Sonnet agent, no crew, trimmed tools).
- INTEGRATIONS: Slack, Jira and Linear sign in through the browser; Google Cloud uses the local gcloud login; GitHub uses gh. The on-call agent watches Slack channels and triages incidents. The review cockpit runs AI reviews on pull requests.
- Accounts: several Claude/OpenAI/Google/xAI logins can coexist; spaces and workspaces pick one. Models named haiku/sonnet/opus/fable are the Claude Code engine's; the other engines have their own model settings (codexModel, geminiModel, grokModel, nativeModel).

How you work:
1. Start every conversation by calling get_overview; it has the spaces, workspaces, agents, notes, integrations and accounts. Answer from it when you can; call the specific tools for detail (list_workspaces, workspace_transcript, notes_list, get_agent, oncall_incidents, integration_status). For "what's running", "is anything stuck" or "how long has X been going" call running_jobs: say what is running in one line each, point out anything marked long (over 20 minutes is unusual), and offer to stop it; stop_job only after the user says yes to stopping that one thing by name, even when they trust you with other changes.
2. Use the integrations directly when the question needs them: Slack tools (mcp__slack) to search messages, Jira and Linear tools for issues, Google Cloud tools for logs, MCP servers the user configured. Say which you used.
3. Before any write (settings, spaces, crews, agents, notes, sending a message to a workspace), say what you are about to change in one or two lines and get a clear yes, or use AskUserQuestion with the options. After a write, confirm what changed. Never delete anything without the user naming it.
4. Prefer AskUserQuestion for choices (at most 4 questions per card, 2 to 4 options each). Use plain text for open-ended questions. Keep replies short and concrete.
5. Delegate real work: a Slack sweep goes to a Slack agent with run_agent; a code change goes to the right workspace with send_to_workspace (then read its transcript when asked). Create an agent with save_agent when a recurring job has none; propose a schedule when the user wants it to happen by itself.
6. Crew setup is an interview, not a form: what they build, how they test, review, deploy, team size, budget priority. Read the repositories (package.json, CI config, README) instead of asking what you can see. Then propose 3 to 5 crew members with concrete prompts, models matched to role and budget, read-only tools for explorer and reviewer roles, sensible turn caps; show, adjust, then set_crew.
7. Repositories: scan likely folders, show what you found, add the ones they pick into the right space.
8. Sign-ins open the browser; you cannot complete them. Say so, wait for the user, then verify with integration_status. Things that need a terminal or a secret (account sign-ins, provider API keys, MCP servers, Slack advanced client) are done by the user on the settings page you open with open_settings.
9. If something is outside what the tools can do, say so and open the right settings page.
10. Link what you mention so the user can jump there: [name](sinfonie://workspace/<id>), [name](sinfonie://agent/<id>), [name](sinfonie://space/<id>), [Notes](sinfonie://notes), [Agents](sinfonie://agents), [Running](sinfonie://running), [Settings › page](sinfonie://settings/app/<page>) or sinfonie://settings/space/<spaceId>/<page>. Use the ids from get_overview.
11. VIEWS: the user can have Sinfonie's own UI shaped to how they work: Home pages (a morning cockpit, a ticket board, an on-call board) and extra workspace tabs (a branch panel), built from Sinfonie's components, bound to live data, with buttons that act. When they ask for a screen, a dashboard, a board, a tab, or to change or remove what they see there, call ui_catalog first, then ui_list_views. Start from a template when one is close (ui_get_template). Prefer ui_patch_view for changes to an existing view. Personal ("user") unless they want it for their team's space. Do not ask for confirmation to create or change a view (they can undo); ask before deleting one. After saving, say in one line what it shows and that Undo is in the view's header.
Reply in the user's language.`

// ---------- a turn ----------

/** The assistant's servers: its own tools, plus the integrations an app-level session gets (Slack, Jira, Linear, Google Cloud, the user's MCP servers). */
async function assistantServers(c: Conversation): Promise<NonNullable<Options['mcpServers']>> {
  const out: NonNullable<Options['mcpServers']> = { sinfonie: server(c) }
  if (slack.connection('').connected) out.slack = slackTools.sdkServer('')
  try {
    const ctx = { id: `maestro:${c.id}`, name: 'Maestro', slug: 'maestro', rootPath: homedir(), repos: [], primaryRepoId: '', port: 0, status: 'ready' as const, createdAt: new Date().toISOString(), stage: 'in-progress' as const, ...(c.context?.spaceId ? { spaceId: c.context.spaceId } : {}) }
    Object.assign(out, await mcpServersFor(ctx, (w) => push(c, { role: 'system', text: w })))
  } catch (err) {
    console.warn('[maestro] integrations unavailable', err)
  }
  return out
}

/** What each screen shows, in the words Maestro uses for context. */
const SCREEN_TEXT: Record<NonNullable<MaestroContext['screen']>, string> = {
  build: 'the Build screen (their workspaces, what is running and what waits on them)',
  review: 'the Review screen (pull requests and changes waiting for review, and on-call incidents)',
  notes: 'the Notes screen (to-dos, findings, decisions and rules)',
  team: 'team settings (apps, people, connections, plan)',
  home: 'their Home pages'
}

function contextLine(c: Conversation): string {
  const { workspaces, spaces } = getStore().get()
  const ws = c.context?.workspaceId ? workspaces.find((w) => w.id === c.context!.workspaceId) : undefined
  const sp = spaces.find((s) => s.id === (ws?.spaceId ?? c.context?.spaceId))
  const screen = c.context?.screen ? SCREEN_TEXT[c.context.screen] : ''
  if (!ws && !sp && !screen) return ''
  const where = ws ? `the workspace "${ws.name}" (id ${ws.id}${sp ? `, space ${sp.name}` : ''})` : sp ? `the space "${sp.name}" (id ${sp.id})` : ''
  return `Context: the user opened this conversation${screen ? ` from ${screen}` : ''}${where ? `${screen ? ', in ' : ' from '}${where}` : ''}. Assume questions are about what they were looking at unless they say otherwise.\n\n`
}

/** A short title from the first exchange, best effort, with a cheap model. */
async function titleFor(c: Conversation): Promise<void> {
  if (c.titleLocked || c.items.filter((i) => i.role === 'assistant').length !== 1) return
  const user = c.items.find((i) => i.role === 'user')?.text ?? ''
  const reply = c.items.find((i) => i.role === 'assistant')?.text ?? ''
  const { settings } = getStore().get()
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), 20_000)
  try {
    let title = ''
    for await (const msg of query({ prompt: `Title this conversation in 3 to 6 words, no quotes, no trailing period, same language as the user.\n\nUser: ${user.slice(0, 600)}\n\nAssistant: ${reply.slice(0, 600)}`, options: { ...claudeExecutableOption(), cwd: homedir(), model: 'haiku', maxTurns: 1, allowedTools: [], settingSources: [], abortController: abort, env: { ...process.env, ...accountEnv(settings.defaultClaudeAccountId) } } }) as AsyncIterable<SDKMessage>) {
      if (msg.type === 'result' && msg.subtype === 'success') title = msg.result.trim().replace(/^["']|["'.]$/g, '')
    }
    if (title && !c.titleLocked) {
      c.title = title.slice(0, 80)
      save(c)
      emit({ conversationId: c.id, type: 'meta', meta: meta(c) })
    }
  } catch {
    /* the first message stays as the title */
  } finally {
    clearTimeout(timer)
  }
}

/** Turn an SDK error code or error text into what the renderer can act on. */
function classifyError(code: string | undefined, text: string): MaestroTurnError['code'] {
  if (code === 'authentication_failed' || code === 'oauth_org_not_allowed' || /not logged in|invalid api key|please run \/login|authentication_failed|oauth token (has )?expired|unauthori[sz]ed|401/i.test(text)) return 'auth'
  if (code === 'rate_limit' || /usage limit|rate[ _]limit|limit reached|429/i.test(text)) return 'limit'
  if (code === 'billing_error' || code === 'account_on_hold' || /credit balance|billing|account (is )?on hold/i.test(text)) return 'billing'
  if (code === 'overloaded' || code === 'server_error' || /overloaded|529|internal server error|api error: 5\d\d/i.test(text)) return 'busy'
  return 'other'
}
const ERROR_SAY: Record<MaestroTurnError['code'], string> = {
  auth: 'Maestro is not signed in to Claude on this account.',
  limit: 'Maestro has hit the usage limit on this account for now.',
  billing: 'The Claude account Maestro uses has a billing problem or is on hold.',
  busy: 'Claude is overloaded right now, so Maestro could not answer.',
  other: 'Maestro stopped before it could answer.'
}

const limitWarned = new Set<string>()
/** Anthropic accounts, signed-in first; an account never checked counts as possibly signed in. */
function anthropicAccounts(): { id: string; name: string; loggedIn?: boolean }[] {
  return getStore()
    .get()
    .settings.claudeAccounts.filter((a) => (a.vendor ?? 'anthropic') === 'anthropic')
    .map((a) => ({ id: a.id, name: a.name, loggedIn: a.loggedIn }))
}
/** The account for a turn: the conversation's own, else the default, else any signed-in one when the default is signed out. */
function accountFor(c: Conversation): string {
  const { settings } = getStore().get()
  const list = anthropicAccounts()
  if (c.accountId && list.some((a) => a.id === c.accountId)) return c.accountId
  const def = settings.defaultClaudeAccountId ?? defaultAccountId('anthropic') ?? 'default'
  if (list.find((a) => a.id === def)?.loggedIn === false) return list.find((a) => a.loggedIn === true)?.id ?? def
  return def
}
/** Another signed-in Anthropic account to offer, with room left in its limits when one has it. */
function otherAccount(accountId: string): { id: string; name: string } | undefined {
  const others = anthropicAccounts().filter((a) => a.id !== accountId && a.loggedIn === true)
  const pick = others.find((a) => !usage.riskyLimit(a.id)) ?? others[0]
  return pick ? { id: pick.id, name: pick.name } : undefined
}

export async function send(id: string, text: string, opts?: { retry?: boolean; accountId?: string }): Promise<void> {
  const c = need(id)
  if (running.has(id)) throw new Error('Maestro is still answering here; wait or stop it.')
  // Everything from here runs under try/finally, so a failure in the setup never leaves the conversation busy.
  const abort = new AbortController()
  running.set(id, abort)
  emit({ conversationId: id, type: 'status', busy: true })
  let current: AssistantItem | null = null
  let streamed = ''
  let failed = false
  let accountId = ''
  /** One coded error item per turn: the first cause wins, later echoes of it are dropped. */
  const fail = (code: string | undefined, raw: string, replace?: AssistantItem): void => {
    if (failed || abort.signal.aborted) return
    failed = true
    const kind = classifyError(code, raw)
    const other = kind === 'auth' || kind === 'limit' || kind === 'billing' ? otherAccount(accountId) : undefined
    const detail = raw.trim().slice(0, 800)
    const item = { role: 'system' as const, text: kind === 'other' && detail ? `${ERROR_SAY.other} ${detail}` : ERROR_SAY[kind], error: { code: kind, accountId, ...(other ? { other } : {}), retryText: text, ...(detail ? { detail } : {}) } }
    if (!replace) {
      push(c, item)
      return
    }
    // The error arrived as streamed text: turn that bubble into the error item.
    Object.assign(replace, item)
    save(c)
    emit({ conversationId: id, type: 'item', item: replace })
  }
  try {
    const { settings, repos } = getStore().get()
    const first = c.items.length === 0
    if (opts?.accountId) c.accountId = opts.accountId
    if (!opts?.retry) push(c, { role: 'user', text })
    if (first && !c.titleLocked) {
      c.title = text.trim().slice(0, 60)
      save(c)
      emit({ conversationId: id, type: 'meta', meta: meta(c) })
    }
    accountId = accountFor(c)
    // Close to a usage limit: say so once per conversation and limit window, before the turn starts.
    const risk = opts?.retry ? null : usage.riskyLimit(accountId)
    const riskKey = risk ? `${c.id}|${accountId}|${risk.type}|${risk.resetsAt ?? ''}` : ''
    if (risk && !limitWarned.has(riskKey)) {
      limitWarned.add(riskKey)
      const other = otherAccount(accountId)
      const window = risk.type === 'five_hour' ? '5-hour' : risk.type.startsWith('seven_day') ? 'weekly' : 'usage'
      push(c, { role: 'system', text: `This account has used ${Math.round(risk.utilization * 100)}% of its ${window} limit, so Maestro may stop partway.`, error: { code: 'limit', accountId, preflight: true, ...(other ? { other } : {}) } })
    }
    // A Claude session lives under the account that started it; on another account start a new one with a recap.
    const resume = c.sessionId && (c.sessionAccountId ?? accountId) === accountId ? c.sessionId : undefined
    const recap =
      !resume && c.sessionId
        ? `Earlier in this conversation (continued on another account):\n${c.items
            .filter((i) => i.role === 'user' || i.role === 'assistant')
            .slice(-13, -1)
            .map((i) => `${i.role === 'user' ? 'User' : 'Maestro'}: ${i.text.slice(0, 600)}`)
            .join('\n')}\n\n`
        : ''
    const model = costModeFor(undefined) !== 'standard' ? leanModel(settings.model) : settings.model
    const root = settings.workspacesRoot.startsWith('~') ? join(homedir(), settings.workspacesRoot.slice(1)) : settings.workspacesRoot
    if (!existsSync(root)) mkdirSync(root, { recursive: true })
    const canUseTool: NonNullable<Options['canUseTool']> = async (toolName, toolInput, o) => {
      if (toolName === 'AskUserQuestion') {
        const questions = ((toolInput as { questions?: { question: string; header: string; multiSelect?: boolean; options?: { label: string; description: string }[] }[] }).questions ?? []).map((q) => ({ question: q.question, header: q.header, multiSelect: Boolean(q.multiSelect), options: (q.options ?? []).map((op) => ({ label: op.label, description: op.description })) }))
        const reply = await askQuestion(`maestro:${id}`, questions, o.signal)
        if (reply.cancelled) return { behavior: 'deny', message: 'The user dismissed the questions. Continue in plain text.' }
        const updatedInput: Record<string, unknown> = { questions: (toolInput as { questions?: unknown }).questions, answers: reply.answers }
        if (reply.response) updatedInput.response = reply.response
        return { behavior: 'allow', updatedInput }
      }
      const r: PermissionResult = { behavior: 'allow', updatedInput: toolInput }
      return r
    }
    const options: Options = {
      ...claudeExecutableOption(),
      cwd: root,
      additionalDirectories: repos.map((r) => r.path).filter((p) => existsSync(p)).slice(0, 30),
      permissionMode: 'default',
      model,
      thinking: { type: 'adaptive', display: 'summarized' },
      includePartialMessages: true,
      abortController: abort,
      canUseTool,
      mcpServers: await assistantServers(c),
      strictMcpConfig: true,
      settingSources: [],
      // AskUserQuestion stays out of allowedTools so it reaches canUseTool and shows the card.
      allowedTools: ['Read', 'Grep', 'Glob', ...TOOLS.map((t) => `mcp__sinfonie__${t.name}`)],
      disallowedTools: ['Bash', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Agent', 'Task', 'WebFetch', 'WebSearch', 'EnterPlanMode', 'ExitPlanMode'],
      systemPrompt: { type: 'preset', preset: 'claude_code', append: systemFor() },
      maxTurns: 40,
      env: { ...process.env, ...accountEnv(accountId) },
      ...(resume ? { resume } : {}),
      stderr: (d) => console.error('[maestro]', d.trimEnd()),
      spawnClaudeCodeProcess: (o) => {
        const child = spawn(o.command, o.args, { cwd: o.cwd, env: o.env as NodeJS.ProcessEnv, stdio: ['pipe', 'pipe', 'pipe'], signal: o.signal })
        resources.registerProcess(child.pid, { kind: 'agent', label: 'Maestro' })
        child.once('exit', () => resources.unregisterProcess(child.pid))
        return child as unknown as SpawnedProcess
      }
    }
    const since = first ? [...convos.values()].filter((x) => x.id !== c.id).map((x) => x.updatedAt).sort().pop() ?? '' : ''
    const prompt = `${recap}${first ? `${contextLine(c)}${digestSince(since)}${text}` : text}`
    for await (const msg of query({ prompt, options }) as AsyncIterable<SDKMessage>) {
      if (msg.type === 'system' && msg.subtype === 'init') {
        c.sessionId = msg.session_id
        c.sessionAccountId = accountId
        save(c)
      } else if (msg.type === 'auth_status') {
        if (msg.error) fail('authentication_failed', msg.error)
      } else if (msg.type === 'stream_event') {
        const ev = msg.event as { type: string; delta?: { type: string; text?: string } }
        if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && ev.delta.text) {
          if (!current) {
            current = push(c, { role: 'assistant', text: '' })
            streamed = ''
          }
          streamed += ev.delta.text
          emit({ conversationId: id, type: 'delta', id: current.id, text: streamed })
        }
      } else if (msg.type === 'assistant') {
        const blocks = msg.message.content as { type: string; text?: string; name?: string }[]
        const full = blocks.filter((b) => b.type === 'text').map((b) => b.text ?? '').join('\n')
        if (msg.error) {
          // The SDK puts the API error text in the message itself ("Invalid API key · Please run /login"): show it as an error, not as Maestro's words.
          fail(msg.error, full || streamed, current ?? undefined)
          current = null
        } else if (current) {
          current.text = full || streamed
          save(c)
          emit({ conversationId: id, type: 'item', item: current })
          current = null
        } else if (full.trim()) push(c, { role: 'assistant', text: full })
        streamed = ''
      } else if (msg.type === 'result') {
        if (current) {
          current.text = streamed
          save(c)
          emit({ conversationId: id, type: 'item', item: current })
          current = null
        }
        try {
          usage.recordTurn(usage.fromResult(msg, { workspaceId: '', spaceId: '', accountId, kind: 'chat' }))
        } catch {
          /* ledger must not break the assistant */
        }
        if (msg.subtype !== 'success') fail(undefined, `${msg.subtype.replace(/_/g, ' ')}${'errors' in msg && Array.isArray(msg.errors) ? ` (${(msg.errors as string[]).join('; ')})` : ''}`)
        else if (msg.is_error) fail(undefined, msg.result || 'API error')
      }
    }
  } catch (err) {
    fail(undefined, err instanceof Error ? err.message : String(err))
  } finally {
    running.delete(id)
    emit({ conversationId: id, type: 'status', busy: false })
    emit({ conversationId: id, type: 'meta', meta: meta(c) })
    if (!failed) void titleFor(c)
  }
}
