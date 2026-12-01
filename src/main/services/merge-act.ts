/**
 * Keep it mergeable (feedback #50), phases 3 and 4.
 *
 * Act mode (phase 3): the Propose cards' actions, run without the click. After every look (merge-watch.ts) a
 * workspace on Act takes its pending proposals one at a time: a failing check or new review threads become a
 * normal agent turn in the workspace (so it shows in the chat, Running and the usage ledger), and when the agent
 * has committed, Sinfonie pushes the branch and, for review threads, posts the agent's own words on each thread,
 * signed "— via Sinfonie", resolving only the threads the agent says are fully met. A branch behind its base is
 * updated on GitHub; a conflicting one is merged in the worktree, the agent resolving what git could not, and
 * pushed when the merge finished. Everything it did is written to the workspace's trail and announced.
 *
 * Guardrails (docs/plans/pr-babysitter.md): guided mode and the team rule `mergeAutonomy` keep a workspace on
 * Propose; at most MERGE_ACT_LIMITS.roundsPerDay rounds a day per workspace; the Budget per-turn tool cap applies
 * to every round (agent.ts asks isActTurn); the same failure gets two rounds, then the card waits for the person;
 * only the person's own pull requests; never a force-push (a rebase style leaves the card to the person), never
 * CI config, never a protected branch, never a resolved thread without a reply.
 *
 * Auto-merge (phase 4): a space opt-in (team rule `autoMerge`). A watched PR that is approved, green, free of
 * unresolved threads and reported CLEAN by GitHub is merged with the repository's own merge method, once per
 * head commit. Branch protection is GitHub's to enforce: a refusal is written to the trail and the Ready card
 * stays for the person. Never `--admin`, never a draft, never someone else's PR.
 */
import { execFile } from 'child_process'
import { BrowserWindow, Notification } from 'electron'
import { nanoid } from 'nanoid'
import { getStore } from '../store'
import { mergePr, replyOnThread, repoMergeMethod, repoPrStatus, resolveThread, viewerLogin } from './github'
import { push as gitPush } from './git'
import { bringInBase, headOf, inProgressOp } from './merge-update'
import { getTranscript } from './transcripts'
import * as usage from './usage'
import { advanceStage, getWorkspace, patchWorkspace } from './workspaces'
import { parseThreadVerdicts, VIA_SINFONIE, withActPostscript } from '@shared/merge-prompts'
import { MERGE_ACT_LIMITS, PLAIN_ERROR_MARK } from '@shared/types'
import type { MergeAutonomy, MergeProposal, MergeTrailEntry, MergeWatch, PrInfo, RepoPr, ReviewThread, Space, Workspace, WorkspaceRepo } from '@shared/types'

interface Host {
  /** The same path a typed message takes (spend limit, limit warnings, the resources governor). */
  send: (workspaceId: string, text: string) => Promise<void> | void
  isBusy: (workspaceId: string) => boolean
  /** Drop a message the resources governor parked, so a round that never started does not run later unattended. */
  cancelWaiting: (workspaceId: string) => void
  /** A line in the workspace's chat saying what Sinfonie did. */
  notice: (workspaceId: string, level: 'info' | 'warn' | 'error', text: string) => void
}
let host: Host | null = null
export function setHost(h: Host): void {
  host = h
}

/** Workspaces whose agent is in an Act round right now; agent.ts applies the Budget per-turn tool cap to them. */
const actTurns = new Set<string>()
export function isActTurn(workspaceId: string): boolean {
  return actTurns.has(workspaceId)
}
/** Workspaces Act mode is working on (one round at a time per workspace). */
const acting = new Set<string>()

const TRAIL_MAX = 40
/** A round that is still running after this long is left alone: the card waits for the person; nothing is pushed. */
const ROUND_MAX_MS = 45 * 60 * 1000

const pad = (n: number): string => String(n).padStart(2, '0')
const localDay = (d = new Date()): string => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const spaceOf = (ws: Pick<Workspace, 'spaceId'>): Space | undefined => (ws.spaceId ? getStore().get().spaces.find((s) => s.id === ws.spaceId) : undefined)
const plain = (err: unknown): string => (err instanceof Error ? err.message : String(err)).replace(PLAIN_ERROR_MARK, '').split('\n')[0]

// ---------- settings ----------

/** Why this workspace cannot be on Act, or null when the person may choose. */
export function autonomyLock(ws: Pick<Workspace, 'spaceId'>): string | null {
  if (getStore().get().settings.mode === 'guided') return 'In guided mode every fix waits for your go-ahead.'
  const space = spaceOf(ws)
  if (space?.rules?.mergeAutonomy === 'propose') return `Your team's guardrails keep Keep it mergeable on Propose in ${space.name}.`
  return null
}

/** What applies now: the workspace's choice, unless guided mode or a team rule holds it on Propose. */
export function effectiveAutonomy(ws: Workspace): MergeAutonomy {
  if (autonomyLock(ws)) return 'propose'
  return ws.mergeWatch?.autonomy === 'act' ? 'act' : 'propose'
}

export function setAutonomy(workspaceId: string, autonomy: MergeAutonomy): Workspace {
  const ws = getWorkspace(workspaceId)
  if (!ws.mergeWatch) throw new Error('Turn on Keep it mergeable first.')
  if (autonomy === 'act') {
    const lock = autonomyLock(ws)
    if (lock) throw new Error(lock)
  }
  return patchWorkspace(workspaceId, { mergeWatch: { ...ws.mergeWatch, autonomy } })
}

export function autoMergeOn(ws: Pick<Workspace, 'spaceId'>): boolean {
  return Boolean(spaceOf(ws)?.rules?.autoMerge)
}

// ---------- state ----------

function patchWatch(workspaceId: string, fn: (w: MergeWatch) => MergeWatch): void {
  const w = getWorkspace(workspaceId).mergeWatch
  if (!w) return
  patchWorkspace(workspaceId, { mergeWatch: fn(w) })
}
function patchProposal(workspaceId: string, proposalId: string, fn: (p: MergeProposal) => MergeProposal | null): void {
  patchWatch(workspaceId, (w) => ({
    ...w,
    proposals: (w.proposals ?? []).flatMap((p) => {
      if (p.id !== proposalId) return [p]
      const next = fn(p)
      return next ? [next] : []
    })
  }))
}
function proposalOf(workspaceId: string, proposalId: string): MergeProposal | undefined {
  return getWorkspace(workspaceId).mergeWatch?.proposals?.find((p) => p.id === proposalId)
}

function trail(workspaceId: string, entry: Omit<MergeTrailEntry, 'id' | 'at'>): void {
  patchWatch(workspaceId, (w) => ({ ...w, trail: [...(w.trail ?? []), { id: nanoid(8), at: new Date().toISOString(), ...entry }].slice(-TRAIL_MAX) }))
}
const trailFor = (p: MergeProposal): Pick<MergeTrailEntry, 'repoId' | 'repoName' | 'pr' | 'prUrl'> => ({ repoId: p.repoId, repoName: p.repoName, pr: p.pr, prUrl: p.prUrl })

/** The card stays, with one line saying why Act mode left it to the person. */
function hold(workspaceId: string, p: MergeProposal, why: string, note = true): void {
  patchProposal(workspaceId, p.id, (cur) => {
    const { acting: _a, ...rest } = cur
    void _a
    return { ...rest, heldBack: why }
  })
  if (note) trail(workspaceId, { ...trailFor(p), kind: 'stopped', text: `Left ${p.repoName} #${p.pr} to you: ${why}` })
  host?.notice(workspaceId, 'info', `Keep it mergeable left ${p.repoName} #${p.pr} to you: ${why}`)
  if (note) notifyDesktop(getWorkspace(workspaceId), `#${p.pr} needs you`, `${p.title} ${why}`)
}

/** Through the person's desktop notification setting, like every other Keep it mergeable notice. */
function notifyDesktop(ws: Workspace, title: string, body: string): void {
  if (!getStore().get().settings.desktopNotifications || !Notification.isSupported()) return
  const n = new Notification({ title: `${ws.name}: ${title}`, body: body.slice(0, 180) })
  n.on('click', () => {
    const win = BrowserWindow.getAllWindows()[0]
    if (!win) return
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
    win.webContents.send('ui:openWorkspace', { workspaceId: ws.id })
  })
  n.show()
}

// ---------- after every look ----------

/**
 * Called by merge-watch.check after it saved what it saw. Auto-merge first (a space opt-in, whatever the autonomy),
 * then the Act rounds. Never throws: a failure is written to the trail and the card stays.
 */
export async function afterCheck(workspaceId: string, statuses: Map<string, RepoPr>): Promise<void> {
  const ws = getWorkspace(workspaceId)
  if (!ws.mergeWatch?.on || ws.status !== 'ready') return
  if (autoMergeOn(ws)) {
    for (const repo of ws.repos) {
      const st = statuses.get(repo.repoId)
      if (st) await tryAutoMerge(ws, repo, st).catch((err) => trail(workspaceId, { repoId: repo.repoId, repoName: repo.repoName, pr: st.pr?.number ?? 0, prUrl: st.pr?.url ?? '', kind: 'stopped', text: `Auto-merge could not run on ${repo.repoName}: ${plain(err)}` }))
    }
  }
  if (effectiveAutonomy(getWorkspace(workspaceId)) === 'act') await actOnPending(workspaceId)
}

// ---------- phase 4: auto-merge ----------

/**
 * What stops an automatic merge, or null when GitHub and the team's rule both say go. "Approved" means GitHub's
 * review decision; a repository that requires no review (decision empty) counts only for someone working alone,
 * the same rule the solo Publish button uses.
 */
export function autoMergeBlocker(ws: Pick<Workspace, 'spaceId'>, pr: PrInfo, threads: ReviewThread[]): string | null {
  if (pr.state !== 'OPEN') return 'not open'
  if (pr.isDraft) return 'a draft'
  if (pr.mergeable !== 'MERGEABLE') return 'not mergeable'
  if (pr.mergeStateStatus !== 'CLEAN') return `GitHub reports it ${(pr.mergeStateStatus ?? '').toLowerCase() || 'not clean'}`
  if (pr.checks.some((c) => c.status === 'failure')) return 'a check is failing'
  if (pr.checks.some((c) => c.status === 'pending')) return 'a check is still running'
  if (threads.some((t) => !t.isResolved)) return 'review threads are unresolved'
  if (pr.reviewDecision === 'APPROVED') return null
  if (pr.reviewDecision) return pr.reviewDecision === 'CHANGES_REQUESTED' ? 'a reviewer requested changes' : 'a review is required'
  const space = spaceOf(ws)
  const solo = !space?.orgId && (space?.guided?.reviewers ?? []).length === 0 && !space?.rules?.requireReview
  return solo ? null : 'it has no approving review'
}

async function tryAutoMerge(ws: Workspace, repo: WorkspaceRepo, st: RepoPr): Promise<void> {
  const pr = st.pr
  if (!pr || pr.state !== 'OPEN' || !st.nameWithOwner) return
  const seen = getWorkspace(ws.id).mergeWatch?.seen?.[repo.repoId]
  if (seen?.autoMergeTried && seen.autoMergeTried === pr.headRefOid) return
  if (autoMergeBlocker(ws, pr, st.threads)) return
  const me = await viewerLogin(repo.worktreePath).catch(() => '')
  if (!me || pr.author !== me) return
  const method = await repoMergeMethod(repo.worktreePath)
  if (!method) return
  // Marked before the call: a crash mid-merge must not try again on the same head every few minutes.
  patchWatch(ws.id, (w) => ({ ...w, seen: { ...(w.seen ?? {}), [repo.repoId]: { ...(w.seen?.[repo.repoId] ?? { pr: pr.number, failing: [], threads: [], conflict: false, ready: true }), autoMergeTried: pr.headRefOid ?? 'unknown' } } }))
  const where = { repoId: repo.repoId, repoName: repo.repoName, pr: pr.number, prUrl: pr.url }
  try {
    await mergePr(st.nameWithOwner, pr.number, method)
  } catch (err) {
    const why = plain(err)
    trail(ws.id, { ...where, kind: 'stopped', text: `Auto-merge did not merge #${pr.number}: ${why}` })
    patchWatch(ws.id, (w) => ({ ...w, proposals: (w.proposals ?? []).map((p) => (p.repoId === repo.repoId && p.kind === 'ready' ? { ...p, heldBack: why } : p)) }))
    return
  }
  trail(ws.id, { ...where, kind: 'merged', text: `Merged ${repo.repoName} #${pr.number} (${method}): approved, green and clean on GitHub.` })
  patchWatch(ws.id, (w) => ({ ...w, proposals: (w.proposals ?? []).filter((p) => !(p.repoId === repo.repoId && p.pr === pr.number)) }))
  host?.notice(ws.id, 'info', `Keep it mergeable merged ${repo.repoName} #${pr.number}: it was approved, green and clean on GitHub.`)
  notifyDesktop(ws, `merged #${pr.number}`, `${pr.title}. Approved and green, merged with ${method === 'squash' ? 'a squash' : method === 'merge' ? 'a merge commit' : 'a rebase'} on GitHub.`)
  // Merged means done only when every PR of the workspace is merged and nothing was added after (feedback #85).
  try {
    const all = await Promise.all(ws.repos.map((r) => repoPrStatus(r.repoId, r.worktreePath, r.branch)))
    const prs = all.map((r) => r.pr).filter((p): p is PrInfo => Boolean(p))
    if (prs.length && prs.every((p) => p.state === 'MERGED' && !p.workAfter)) advanceStage(ws.id, 'done')
  } catch {
    /* the stage follows on the next look */
  }
}

// ---------- phase 3: act rounds ----------

async function actOnPending(workspaceId: string): Promise<void> {
  if (acting.has(workspaceId)) return
  acting.add(workspaceId)
  try {
    const pending = (getWorkspace(workspaceId).mergeWatch?.proposals ?? []).filter((p) => !p.acting && !p.heldBack && !p.inProgress && !p.resolvedLocally && p.kind !== 'ready')
    for (const p of pending) {
      if (!proposalOf(workspaceId, p.id)) continue
      await actOn(workspaceId, p.id).catch((err) => {
        const cur = proposalOf(workspaceId, p.id)
        if (cur) hold(workspaceId, cur, plain(err))
      })
    }
  } finally {
    acting.delete(workspaceId)
  }
}

/** The attempts key per thing that can survive a round: a check name, a thread id, or the conflict itself. */
function attemptKeys(p: MergeProposal): string[] {
  const subjects = p.subjects?.length ? p.subjects : [p.kind]
  return subjects.map((s) => `${p.repoId}#${p.pr}:${p.kind}:${s}`)
}

async function actOn(workspaceId: string, proposalId: string): Promise<void> {
  if (!host) return
  const ws = getWorkspace(workspaceId)
  const p = proposalOf(workspaceId, proposalId)
  const w = ws.mergeWatch
  if (!p || !w?.on) return
  const repo = ws.repos.find((r) => r.repoId === p.repoId)
  if (!repo) return
  // The person (or a crew) is using the agent: the card waits for the next look.
  if (host.isBusy(workspaceId)) return
  // Scope: only the person's own pull requests.
  const me = await viewerLogin(repo.worktreePath).catch(() => '')
  if (!me || !p.author || p.author !== me) return hold(workspaceId, p, p.author && me ? `it was opened by ${p.author}, not you.` : 'Sinfonie could not confirm the pull request is yours.')
  // Limits.
  const day = localDay()
  const rounds = w.rounds?.day === day ? w.rounds.count : 0
  if (rounds >= MERGE_ACT_LIMITS.roundsPerDay) return hold(workspaceId, p, `Act mode already ran ${rounds} round${rounds === 1 ? '' : 's'} today, its daily limit.`)
  if (attemptKeys(p).some((k) => (w.attempts?.[k] ?? 0) >= MERGE_ACT_LIMITS.sameFailureRounds)) return hold(workspaceId, p, `the same problem survived ${MERGE_ACT_LIMITS.sameFailureRounds} rounds.`)
  if ((p.kind === 'behind' || p.kind === 'conflict') && w.style === 'rebase') return hold(workspaceId, p, 'a rebase needs a force-push, which Act mode never does.', false)

  if (p.kind === 'behind') {
    const r = await bringInBase(workspaceId, p.id)
    trail(workspaceId, { ...trailFor(p), kind: 'behind', text: r.message })
    host.notice(workspaceId, 'info', `Keep it mergeable: ${r.message}`)
    return
  }
  if (p.kind === 'conflict') {
    const before = await headOf(repo.worktreePath)
    const r = await bringInBase(workspaceId, p.id)
    if (r.outcome === 'up-to-date') return trail(workspaceId, { ...trailFor(p), kind: 'conflict', text: r.message })
    if (r.outcome === 'merged') {
      await gitPush(repo.worktreePath)
      trail(workspaceId, { ...trailFor(p), kind: 'conflict', text: `Merged the latest ${p.baseRefName ?? 'base'} into ${repo.repoName} #${p.pr} without conflicts and pushed.` })
      host.notice(workspaceId, 'info', `Keep it mergeable merged the latest ${p.baseRefName ?? 'base'} into #${p.pr} and pushed.`)
      notifyDesktop(ws, `updated #${p.pr}`, `Merged the latest ${p.baseRefName ?? 'base'} and pushed; no conflicts.`)
      return
    }
    if (r.outcome !== 'conflicts' || !r.prompt) return
    // git stopped on conflicts: the agent finishes the merge (and asks about what is not mechanical); a finished merge is pushed.
    return round(workspaceId, repo, { ...p, inProgress: proposalOf(workspaceId, p.id)?.inProgress }, withActPostscript(r.prompt, 'conflict'), before)
  }
  if (!p.prompt) return
  return round(workspaceId, repo, p, withActPostscript(p.prompt, p.kind === 'review' ? 'review' : 'ci'), await headOf(repo.worktreePath))
}

/** A normal agent turn in the workspace, then Sinfonie's own step: push, and on review threads reply and resolve. */
async function round(workspaceId: string, repo: WorkspaceRepo, p: MergeProposal, prompt: string, before: string): Promise<void> {
  if (!host) return
  const cwd = repo.worktreePath
  const startedAt = Date.now()
  const day = localDay()
  // round() only runs for a failing check, review threads, or a conflict the agent is finishing.
  const kind: MergeTrailEntry['kind'] = p.kind === 'ci' || p.kind === 'review' ? p.kind : 'conflict'
  patchWatch(workspaceId, (w) => {
    const attempts = { ...(w.attempts ?? {}) }
    for (const k of attemptKeys(p)) attempts[k] = (attempts[k] ?? 0) + 1
    return { ...w, rounds: { day, count: (w.rounds?.day === day ? w.rounds.count : 0) + 1 }, attempts, proposals: (w.proposals ?? []).map((x) => (x.id === p.id ? { ...x, acting: { startedAt: new Date(startedAt).toISOString() }, heldBack: undefined } : x)) }
  })
  actTurns.add(workspaceId)
  try {
    host.notice(workspaceId, 'info', `Keep it mergeable (Act mode) is on ${repo.repoName} #${p.pr}: ${p.title} When the agent is done, Sinfonie pushes${p.kind === 'review' ? ' and replies on the threads' : ''}.`)
    await host.send(workspaceId, prompt)
    const started = await waitFor(() => host!.isBusy(workspaceId), 15_000)
    if (started) {
      const idle = await waitFor(() => !host!.isBusy(workspaceId), ROUND_MAX_MS, 2000)
      if (!idle) return hold(workspaceId, p, 'the round is taking very long; nothing was pushed. Look at the chat.')
    }
    const after = await headOf(cwd)
    const cost = usage.spentByWorkspaceSince(workspaceId, startedAt)
    if (!started && after === before) {
      host.cancelWaiting(workspaceId)
      return hold(workspaceId, p, 'the agent did not start (another session may hold the slot); it will be tried again on a later look.', false)
    }
    if (await inProgressOp(cwd)) return hold(workspaceId, p, 'the merge is not finished; the agent may be asking you something in the chat.')
    const dirty = await dirtyFiles(cwd)
    if (dirty.length) return hold(workspaceId, p, `the agent left uncommitted changes in ${dirty.length} file${dirty.length === 1 ? '' : 's'}; nothing was pushed.`)
    const answer = lastAssistantText(workspaceId)
    if (after === before) {
      trail(workspaceId, { ...trailFor(p), kind, text: `Ran a round on ${repo.repoName} #${p.pr} and changed nothing${firstLine(answer) ? `: ${firstLine(answer)}` : '.'}`, costUsd: cost })
      return hold(workspaceId, p, 'the agent changed nothing; its answer is in the chat.', false)
    }
    const commits = await commitCount(cwd, before, after)
    await gitPush(cwd)
    const pushed = `Pushed ${commits} commit${commits === 1 ? '' : 's'} to ${repo.repoName} #${p.pr}`
    let text = `${pushed}: ${p.kind === 'ci' ? 'a fix for the failing check' : p.kind === 'conflict' ? `the merge of ${p.baseRefName ?? 'the base'}, conflicts resolved` : 'changes for the review comments'}.`
    if (p.kind === 'review' && p.threads?.length) {
      const replies = await replyOnThreads(cwd, p.threads, answer)
      if (replies.replied) text += ` Replied on ${replies.replied} thread${replies.replied === 1 ? '' : 's'}${replies.resolved ? `, resolved ${replies.resolved}` : ''}, signed "${VIA_SINFONIE}".`
      else text += ' The agent named no thread to reply on, so none was answered.'
      if (replies.failed) text += ` ${replies.failed} repl${replies.failed === 1 ? 'y' : 'ies'} could not be posted.`
    }
    trail(workspaceId, { ...trailFor(p), kind, text, costUsd: cost })
    patchProposal(workspaceId, p.id, () => null)
    host.notice(workspaceId, 'info', `Keep it mergeable: ${text}`)
    notifyDesktop(getWorkspace(workspaceId), `pushed to #${p.pr}`, text)
  } finally {
    actTurns.delete(workspaceId)
    patchProposal(workspaceId, p.id, (cur) => {
      const { acting: _a, ...rest } = cur
      void _a
      return rest
    })
  }
}

/** Post the agent's per-thread verdicts, each signed; resolve only the ones it called fully met, and only after the reply went up. */
async function replyOnThreads(cwd: string, threads: { id: string; url: string }[], answer: string): Promise<{ replied: number; resolved: number; failed: number }> {
  const out = { replied: 0, resolved: 0, failed: 0 }
  const byUrl = new Map(threads.map((t) => [t.url.replace(/\/$/, ''), t.id]))
  const done = new Set<string>()
  for (const v of parseThreadVerdicts(answer)) {
    const id = byUrl.get(v.url.replace(/\/$/, '')) ?? threads.find((t) => v.url.includes(t.url) || t.url.includes(v.url))?.id
    if (!id || done.has(id)) continue
    done.add(id)
    try {
      await replyOnThread(cwd, id, `${v.text}\n\n${VIA_SINFONIE}`)
      out.replied += 1
      if (v.resolved) {
        await resolveThread(cwd, id)
        out.resolved += 1
      }
    } catch {
      out.failed += 1
    }
  }
  return out
}

// ---------- helpers ----------

function waitFor(cond: () => boolean, maxMs: number, everyMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    const t0 = Date.now()
    const tick = (): void => {
      if (cond()) return resolve(true)
      if (Date.now() - t0 >= maxMs) return resolve(false)
      setTimeout(tick, everyMs)
    }
    tick()
  })
}

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => (err ? reject(new Error(`${stderr || ''}${stdout || ''}`.trim() || err.message)) : resolve(stdout)))
  })
}
async function dirtyFiles(cwd: string): Promise<string[]> {
  return (await git(cwd, ['status', '--porcelain', '--untracked-files=no'])).split('\n').map((l) => l.slice(3).trim()).filter(Boolean)
}
async function commitCount(cwd: string, before: string, after: string): Promise<number> {
  return Number((await git(cwd, ['rev-list', '--count', `${before}..${after}`]).catch(() => '1')).trim()) || 1
}
/** The agent's final answer this round, from the transcript. */
function lastAssistantText(workspaceId: string): string {
  const items = getTranscript(workspaceId)
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].role !== 'assistant') continue
    const text = items[i].blocks.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n').trim()
    if (text) return text
  }
  return ''
}
const firstLine = (s: string): string => s.split('\n').map((l) => l.trim()).filter((l) => l && !/^THREAD\s/i.test(l))[0]?.slice(0, 160) ?? ''
