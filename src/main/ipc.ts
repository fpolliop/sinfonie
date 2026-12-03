import { app, BrowserWindow, clipboard, dialog, ipcMain, shell } from 'electron'
import { basename } from 'path'
import { spawn } from 'child_process'
import { nanoid } from 'nanoid'
import type { SinfonieEvents, SinfonieInvoke } from '@shared/ipc'
import type { Label, McpServerSpec, Repo, RepoGitStatus, ScannedRepo, Space } from '@shared/types'
import { existsSync, readFileSync, readdirSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'

interface RawMcp {
  type?: string
  url?: string
  headers?: Record<string, string>
  command?: string
  args?: string[]
  env?: Record<string, string>
}
import { SPACE_COLORS, AGENT_TEMPLATES, isAgentOwner, PLAIN_ERROR_MARK } from '@shared/types'
import { getStore } from './store'
import * as git from './services/git'
import * as workspaces from './services/workspaces'
import * as agent from './services/agent'
import * as terminal from './services/terminal'
import * as agentCli from './services/agent-cli'
import * as cliSession from './services/cli-session'
import { clearTranscript, flushAllTranscripts, getTranscript, markInterrupted, recordEvent } from './services/transcripts'
import { runScript, stopScript, workspaceEnv, runCommandOnce } from './services/scripts'
import { repoPrStatus } from './services/github'
import * as jira from './services/jira'
import * as linear from './services/linear'
import * as cloud from './services/cloud'
import * as sharedSpace from './services/shared-space'
import * as orgSpaces from './services/org-spaces'
import * as prereqs from './services/prereqs'
import type { SendBlocker, SendPreflight } from '@shared/types'
import * as remote from './services/remote'
import * as replySuggestions from './services/reply-suggestions'
import { setAuthLinkEmitters, authDone, cancelAuth, authFailureText, AUTH_CANCELLED } from './services/auth-link'
import * as accounts from './services/accounts'
import * as mcpTest from './services/mcp-test'
import * as reviews from './services/reviews'
import * as inbox from './services/inbox'
import * as sessionsSvc from './services/sessions'
import { checkForUpdate, latestKnownUpdate, downloadUpdate, installUpdate, installWhenIdle, setIdleProbe, cancelDownload } from './services/updates'
import { clearErrors, listErrors, logsDir, sendFeedback, noteMessage, noteBreadcrumb, reportRendererCrash } from './services/telemetry'
import * as interaction from './services/interaction'
import * as providers from './services/providers'
import * as acp from './services/acp/engine'
import * as crewSuggest from './services/crew/suggest'
import * as notes from './services/notes'
import * as agentLib from './services/agents'
import * as runs from './services/crew/runs'
import * as scheduler from './services/crew/scheduler'
import * as resources from './services/resources'
import * as browser from './services/browser/service'
import * as browserHttp from './services/browser/http'
import * as previewShots from './services/browser/preview'
import * as builder from './services/builder'
import * as logins from './services/logins'
import * as workspaceTools from './services/workspace-tools'
import { saveImages } from './services/images'
import * as files from './services/files'
import * as completions from './services/completions'
import * as plan from './services/plan'
import * as slack from './services/slack'
import * as oncall from './services/oncall/service'
import * as gcp from './services/gcp'
import * as assistant from './services/assistant'
import * as db from './services/db/service'
import * as mergeWatch from './services/merge-watch'
import * as mergeUpdate from './services/merge-update'
import * as mergeAct from './services/merge-act'
import * as apiDiscover from './services/api/discover'
import * as designs from './services/designs'
import * as designSystem from './services/design-system'
import * as apiRequests from './services/api/requests'
import * as apiCollections from './services/api/collections'
import * as jobs from './services/jobs'
import * as viewStore from './services/views/store'
import * as viewData from './services/views/data'
import * as viewActions from './services/views/actions'
import { TEMPLATES as VIEW_TEMPLATES } from '@shared/views/templates'
import type { CostMode, CostModeScope } from '@shared/types'
import * as usage from './services/usage'
import * as power from './services/power'
import { costModeFor } from './services/cost-mode'
import * as limits from './services/limits'
import * as teamRules from './services/team-rules'
import type { ChatImageInput, ChatImageRef, Engine } from '@shared/types'
import { carrySessionToAccount } from './services/sessions'

function send<C extends keyof SinfonieEvents>(channel: C, payload: SinfonieEvents[C]): void {
  for (const win of BrowserWindow.getAllWindows()) win.webContents.send(channel, payload)
}

function handle<C extends keyof SinfonieInvoke>(
  channel: C,
  fn: (...args: Parameters<SinfonieInvoke[C]>) => ReturnType<SinfonieInvoke[C]> | Promise<ReturnType<SinfonieInvoke[C]>>
): void {
  ipcMain.handle(channel, (_e, ...args) => fn(...(args as Parameters<SinfonieInvoke[C]>)))
}

const emitScript = (e: Parameters<typeof send<'script:output'>>[1]): void => {
  send('script:output', e)
  jobs.scriptFailed(e)
  if (e.done) jobs.touch()
}
const emitAgent = (e: Parameters<typeof send<'agent:event'>>[1]): void => {
  recordEvent(e)
  send('agent:event', e)
  remote.onAgentEvent(e)
  if (e.type === 'status') jobs.touch()
  replySuggestions.onAgentEvent(e, (s) => {
    send('agent:suggestions', s)
    remote.onSuggestions(s)
  })
  // A session went idle: a waiting message may take its slot.
  if (e.type === 'status' && !e.busy) void resources.release()
}
const emitPermission = (e: Parameters<typeof send<'agent:permission'>>[1]): void => send('agent:permission', e)

export function registerIpc(): void {
  slack.setOnConnected((connId) => {
    oncall.reconcile()
    authDone('slack', connId)
  })
  setAuthLinkEmitters(
    (l) => send('ui:authLink', l),
    (l) => send('ui:authDone', l)
  )
  interaction.setInteractionEmitters(
    (p) => {
      send('agent:permission', p)
      remote.onPermission(p)
    },
    (q) => {
      send('agent:question', q)
      remote.onQuestion(q)
    }
  )
  interaction.setAnsweredListener((id) => {
    remote.onAnswered(id)
    send('agent:promptResolved', { requestId: id })
  })
  remote.setStatusEmitter((s) => send('remote:status', s))
  // The change card goes out at once; its before/after pictures follow when the preview has reloaded (bounded).
  agent.setGuidedChangedEmitter((e) => {
    const changeId = nanoid(8)
    send('guided:changed', { ...e, changeId })
    void previewShots.pictures(e.workspaceId, changeId).then((p) => p && send('guided:pictures', p))
  })
  getStore().subscribe(() => send('store:changed', getStore().public()))
  workspaceTools.setScriptEmitter(emitScript)
  // The app quit or crashed while a workspace was setting up or archiving: fix those states now.
  workspaces.reconcileInterrupted(emitScript)

  handle('store:get', () => getStore().public())
  handle('settings:update', (patch) => {
    const out = getStore().update((d) => Object.assign(d.settings, patch)).settings
    if ('oncall' in patch) oncall.reconcile()
    return out
  })

  // ---- spaces ----
  handle('spaces:create', (name) => {
    cloud.assertWithin('spaces', getStore().get().spaces.length)
    const space: Space = { id: nanoid(6), name: name.trim() || 'Space', color: SPACE_COLORS[getStore().get().spaces.length % SPACE_COLORS.length], createdAt: new Date().toISOString() }
    getStore().update((d) => d.spaces.push(space))
    return space
  })
  handle('spaces:update', (id, patch) => {
    let out: Space | undefined
    getStore().update((d) => {
      const s = d.spaces.find((x) => x.id === id)
      if (s) {
        // Empty strings mean "back to the app default".
        const target = s as unknown as Record<string, unknown>
        for (const [k, v] of Object.entries(patch)) {
          if (v === '' || v === undefined || v === null || (Array.isArray(v) && v.length === 0 && k !== 'mcpServers' && k !== 'agents')) delete target[k]
          else if (v === false && k === 'strictMcp') delete target[k]
          else if ((k === 'budgetMode' || k === 'leanMode') && typeof v === 'boolean') target[k] = v
          else if (v === true && k === 'useCrew') delete target[k]
          else target[k] = v
        }
        out = s
      }
    })
    if (!out) throw new Error('Unknown space')
    if ('oncall' in patch) oncall.reconcile()
    orgSpaces.pushSoon(id)
    return out
  })
  // Guardrail changes are published right away, not debounced, so a failure reaches the admin instead of "saved".
  // A stale version means a teammate pushed first: the sync takes theirs, then this admin's change is re-applied on top.
  const shareRules = async (spaceId: string, apply: () => unknown): Promise<Space> => {
    apply()
    const s = teamRules.spaceOf(spaceId)
    if (!s?.orgSpace || !s.orgId || !cloud.hasSession()) return s as Space
    // The cloud's own words stay in the log (and in the message for experts); guided mode gets the plain sentence.
    const fail = (err: unknown): Error => {
      const detail = (err instanceof Error ? err.message : String(err)).replace(PLAIN_ERROR_MARK, '')
      console.warn('[team] sharing guardrails failed', detail)
      const expert = getStore().get().settings.mode !== 'guided'
      return new Error(`Only saved on this Mac: the guardrails could not be shared with the team${expert ? ` (${detail})` : ''}. Try again.`)
    }
    try {
      await orgSpaces.publish(spaceId, s.orgId)
    } catch (err) {
      if (!/updated this space since/i.test(err instanceof Error ? err.message : String(err))) throw fail(err)
      apply()
      try {
        await orgSpaces.publish(spaceId, s.orgId)
      } catch (again) {
        throw fail(again)
      }
    }
    return teamRules.spaceOf(spaceId) as Space
  }
  handle('team:setRules', (spaceId, rules) => shareRules(spaceId, () => teamRules.setRules(spaceId, rules)))
  handle('team:setAppLookOnly', async (spaceId, repoId, lookOnly) => {
    const apply = await teamRules.setAppLookOnly(spaceId, repoId, lookOnly)
    return shareRules(spaceId, apply)
  })
  handle('team:appKeys', (spaceId) => teamRules.appKeys(spaceId))
  handle('team:spend', (spaceId) => teamRules.spendStatus(spaceId))
  handle('team:overrideSpend', (spaceId) => teamRules.overrideSpend(spaceId))
  handle('team:allowSpendFor', (spaceId, userId, login) => shareRules(spaceId, teamRules.allowSpendFor(spaceId, userId, login)))
  // A member stopped by the limit pulls the team's rules soon, so an admin's "allow more today" reaches them.
  let lastSpendSync = 0
  teamRules.setOnSpendBlocked(() => {
    if (Date.now() - lastSpendSync < 30_000) return
    lastSpendSync = Date.now()
    void orgSpaces.sync().catch(() => undefined)
  })
  handle('spaces:delete', (id) => {
    for (const a of agentLib.list()) if (a.scope === id) agentLib.remove(a.id)
    notes.deleteAll(notes.spaceOwner(id))
    getStore().update((d) => {
      d.spaces = d.spaces.filter((s) => s.id !== id)
      for (const w of d.workspaces) if (w.spaceId === id) delete w.spaceId
      for (const r of d.repos) if (r.spaceId === id) delete r.spaceId
    })
  })
  handle('workspaces:setSpace', (wid, spaceId) => workspaces.patchWorkspace(wid, { spaceId: spaceId ?? undefined }))
  handle('workspaces:setLabels', (wid, labelIds) => workspaces.patchWorkspace(wid, { labelIds }))

  // ---- labels ----
  handle('labels:create', (name, color, spaceId) => {
    const label: Label = { id: nanoid(6), name: name.trim() || 'label', color, ...(spaceId ? { spaceId } : {}) }
    getStore().update((d) => d.labels.push(label))
    return label
  })
  handle('labels:update', (id, patch) => {
    let out: Label | undefined
    getStore().update((d) => {
      const l = d.labels.find((x) => x.id === id)
      if (l) {
        Object.assign(l, patch)
        out = l
      }
    })
    if (!out) throw new Error('Unknown label')
    return out
  })
  handle('labels:delete', (id) => {
    getStore().update((d) => {
      d.labels = d.labels.filter((l) => l.id !== id)
      for (const w of d.workspaces) if (w.labelIds?.includes(id)) w.labelIds = w.labelIds.filter((x) => x !== id)
    })
  })
  handle('repos:setSpace', (rid, spaceId) => {
    let out: Repo | undefined
    if (spaceId && getStore().get().repos.find((x) => x.id === rid)?.spaceId !== spaceId) cloud.assertWithin('reposPerSpace', reposInSpace(spaceId))
    getStore().update((d) => {
      const r = d.repos.find((x) => x.id === rid)
      if (r) {
        if (spaceId) r.spaceId = spaceId
        else delete r.spaceId
        out = r
      }
    })
    if (!out) throw new Error('Unknown repo')
    if (spaceId) orgSpaces.pushSoon(spaceId)
    return out
  })

  handle('mcp:test', (spec) => mcpTest.testServer(spec))
  handle('mcp:importable', () => {
    // Claude Code keeps user-scope servers at the top level and project-scope ones under projects[path].mcpServers.
    const file = join(homedir(), '.claude.json')
    if (!existsSync(file)) return []
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { mcpServers?: Record<string, RawMcp>; projects?: Record<string, { mcpServers?: Record<string, RawMcp> }> }
    const found = new Map<string, RawMcp>()
    for (const [n, c] of Object.entries(raw.mcpServers ?? {})) found.set(n, c)
    for (const p of Object.values(raw.projects ?? {})) for (const [n, c] of Object.entries(p.mcpServers ?? {})) if (!found.has(n)) found.set(n, c)
    return Array.from(found.entries()).map(([name, c]) => ({
      id: nanoid(6),
      name,
      transport: (c.type === 'http' || c.type === 'sse' ? c.type : 'stdio') as McpServerSpec['transport'],
      url: c.url,
      headers: c.headers,
      command: c.command,
      args: c.args,
      env: c.env,
      enabled: true
    }))
  })

  // ---- repos ----
  const reposInSpace = (spaceId: string): number => getStore().get().repos.filter((r) => r.spaceId === spaceId).length
  const addRepoAt = async (pathIn: string, spaceId?: string): Promise<Repo> => {
    // A folder inside a repository adds the repository itself; a plain folder or a Mac without git says what to do.
    const found = await prereqs.inspectFolder(pathIn)
    if (found.kind === 'needs-git') throw new Error('Git is not installed on this Mac. Install the Xcode command line tools (run xcode-select --install in Terminal), then add the folder again.')
    if (found.kind === 'unsafe') throw new Error(`${basename(found.path) || found.path} holds much more than one repository. Choose the folder of one repository.`)
    if (found.kind === 'not-repo') throw new Error(`${basename(pathIn)} is not a git repository yet. Make it one (git init in that folder, or "Add a repository from disk" offers to), then add it again.`)
    const path = found.kind === 'inside-repo' ? found.path : pathIn
    const existing = getStore().get().repos.find((x) => x.path === path)
    if (spaceId && existing?.spaceId !== spaceId) cloud.assertWithin('reposPerSpace', reposInSpace(spaceId))
    if (existing) {
      if (spaceId && existing.spaceId !== spaceId) {
        getStore().update((d) => {
          const x = d.repos.find((y) => y.id === existing.id)
          if (x) x.spaceId = spaceId
        })
      }
      return existing
    }
    const repo: Repo = {
      id: nanoid(8),
      name: basename(path),
      path,
      defaultBranch: await git.detectDefaultBranch(path),
      config: git.readConductorConfig(path),
      addedAt: new Date().toISOString(),
      ...(spaceId ? { spaceId } : {})
    }
    getStore().update((d) => d.repos.push(repo))
    if (spaceId) orgSpaces.pushSoon(spaceId)
    return repo
  }
  handle('repos:pickAndAdd', async (spaceId) => {
    const r = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'], title: 'Add a repository from disk', buttonLabel: 'Add' })
    if (r.canceled || r.filePaths.length === 0) return null
    const picked = r.filePaths[0]
    const found = await prereqs.inspectFolder(picked)
    if (found.kind === 'unsafe') {
      await dialog.showMessageBox({ type: 'warning', message: `${basename(found.path) || found.path} holds much more than one repository`, detail: 'Choose the folder of one repository instead.', buttons: ['Choose another folder'] })
      return null
    }
    if (found.kind === 'needs-git') {
      const { response } = await dialog.showMessageBox({
        type: 'warning',
        message: 'Git is not installed on this Mac',
        detail: 'Sinfonie needs git to work with repositories. Apple installs it with the Xcode command line tools; once they are installed, add the folder again.',
        buttons: ['Install the command line tools', 'Cancel'],
        defaultId: 0,
        cancelId: 1
      })
      if (response === 0) void prereqs.installXcodeTools()
      return null
    }
    if (found.kind === 'not-repo') {
      const { response } = await dialog.showMessageBox({
        type: 'question',
        message: `${basename(picked)} is not a git repository`,
        detail: 'Sinfonie works with git repositories. It can make this folder one: git init, a .gitignore that keeps out dependencies, build output and secrets, and a first commit of the files. Nothing is uploaded.',
        buttons: ['Make it a repository', 'Cancel'],
        defaultId: 0,
        cancelId: 1
      })
      if (response !== 0) return null
      await prereqs.initFolder(picked)
    }
    return addRepoAt(picked, spaceId)
  })
  handle('repos:addPaths', async (paths, spaceId) => {
    const out: Repo[] = []
    for (const p of paths) out.push(await addRepoAt(p, spaceId))
    return out
  })
  handle('repos:scan', async (rootIn) => {
    const root = rootIn.startsWith('~') ? join(homedir(), rootIn.slice(1)) : rootIn
    const known = new Set(getStore().get().repos.map((r) => r.path))
    const out: ScannedRepo[] = []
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
  })
  handle('dialog:pickFolder', async (title, defaultPath) => {
    const r = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'], title, ...(defaultPath ? { defaultPath } : {}) })
    return r.canceled || r.filePaths.length === 0 ? null : r.filePaths[0]
  })
  handle('repos:remove', (repoId) => {
    getStore().update((d) => {
      d.repos = d.repos.filter((r) => r.id !== repoId)
    })
  })
  handle('repos:branches', (repoId) => git.listBranches(workspaces.getRepo(repoId).path))
  handle('repos:reloadConfig', (repoId) => {
    let out: Repo | undefined
    getStore().update((d) => {
      const r = d.repos.find((x) => x.id === repoId)
      if (r) {
        r.config = git.readConductorConfig(r.path)
        out = r
      }
    })
    if (!out) throw new Error('Unknown repo')
    return out
  })
  handle('repos:setMeta', (repoId, meta) => {
    let out: Repo | undefined
    let spaceId: string | undefined
    getStore().update((d) => {
      const r = d.repos.find((x) => x.id === repoId)
      if (r) {
        if (meta.displayName !== undefined) r.displayName = meta.displayName.trim() || undefined
        if (meta.description !== undefined) r.description = meta.description.trim() || undefined
        out = r
        spaceId = r.spaceId
      }
    })
    if (!out) throw new Error('Unknown repo')
    if (spaceId) orgSpaces.pushSoon(spaceId)
    return out
  })
  handle('repos:writeConfig', (repoId, patch) => {
    const repo = getStore().get().repos.find((x) => x.id === repoId)
    if (!repo) throw new Error('Unknown repo')
    git.writeConductorConfig(repo.path, patch)
    let out: Repo | undefined
    getStore().update((d) => {
      const r = d.repos.find((x) => x.id === repoId)
      if (r) {
        r.config = git.readConductorConfig(r.path)
        out = r
      }
    })
    return out ?? repo
  })

  // ---- workspaces ----
  handle('workspaces:create', (input) => workspaces.createWorkspace(input, emitScript))
  handle('workspaces:archive', async (id, opts) => {
    agent.closeSession(id)
    const ws = await workspaces.archiveWorkspace(id, opts, emitScript)
    if (opts.forget) {
      clearTranscript(id)
      workspaces.deleteWorkspaceRecord(id)
      return null
    }
    return ws
  })
  handle('workspaces:safety', (id) => workspaces.safetyReport(id))
  handle('workspaces:health', (id) => ({ missing: workspaces.missingWorktrees(workspaces.getWorkspace(id)).map((r) => ({ repoName: r.repoName, worktreePath: r.worktreePath, branch: r.branch })) }))
  handle('workspaces:repair', (id) => workspaces.repairWorkspace(id, emitScript))
  handle('workspaces:setOrder', (ids) => {
    getStore().update((d) => {
      ids.forEach((id, i) => {
        const w = d.workspaces.find((x) => x.id === id)
        if (w) w.order = i
      })
    })
  })
  handle('workspaces:setStage', async (id, stage) => {
    // A PR opened outside Sinfonie counts as sent for review for the team's review gate.
    if (stage === 'done') await teamRules.ensureReviewKnown(workspaces.getWorkspace(id))
    return workspaces.setStage(id, stage)
  })
  handle('workspaces:setStatuses', (spaceId, defs) => workspaces.setStatuses(spaceId, defs))
  handle('workspaces:refreshJira', (id) => workspaces.refreshJiraStatus(id))
  handle('workspaces:delete', (id) => {
    browser.closeWorkspace(id)
    previewShots.forget(id)
    agent.closeSession(id)
    clearTranscript(id)
    notes.deleteAll(id)
    workspaces.deleteWorkspaceRecord(id)
  })
  handle('workspaces:rename', (id, name, opts) => workspaces.renameWorkspace(id, name, opts))
  handle('workspaces:renameBranch', (id, branch) => workspaces.renameWorkspaceBranch(id, branch))
  handle('workspaces:addRepo', async (id, repoId, base) => {
    const out = await workspaces.addRepoToWorkspace(id, repoId, base, emitScript)
    agent.closeSession(id) // next message resumes with the new directory in scope
    return out
  })
  handle('workspaces:removeRepo', async (id, repoId, opts) => {
    agent.closeSession(id)
    return workspaces.removeRepoFromWorkspace(id, repoId, opts, emitScript)
  })
  handle('workspaces:openIn', async (id, target) => {
    const ws = workspaces.getWorkspace(id)
    if (target === 'finder') return shell.showItemInFolder(ws.rootPath)
    const appName = target === 'vscode' ? 'Visual Studio Code' : target === 'cursor' ? 'Cursor' : 'Terminal'
    // `open -a` fails silently from here when the app is missing: check first and say so.
    const installed = await new Promise<boolean>((res) => spawn('open', ['-Ra', appName], { stdio: 'ignore' }).on('close', (code) => res(code === 0)).on('error', () => res(false)))
    if (!installed) throw new Error(`${appName} is not installed on this Mac (Sinfonie looks for it in Applications). Install it, or use Reveal in Finder or Open in Terminal instead.`)
    spawn('open', ['-a', appName, ws.rootPath], { detached: true, stdio: 'ignore' }).unref()
  })
  handle('workspaces:runScript', (id, kind) => workspaces.runWorkspaceScript(id, kind, emitScript))
  handle('guided:plan', (spaceId, description) => plan.planTask(spaceId, description))
  handle('guided:askTeammate', async (workspaceId, message) => {
    const ws = workspaces.getWorkspace(workspaceId)
    const space = getStore().get().spaces.find((s) => s.id === ws.spaceId)
    const channel = space?.guided?.askChannel
    if (!channel) throw new Error('Nobody to ask yet: whoever set up Sinfonie for your team needs to pick a Slack channel for questions (space settings, Guided mode).')
    const connId = slack.connectionForSpace(ws.spaceId)
    const who = getStore().get().settings.cloud?.account?.user
    const header = `:wave: *${who?.name || who?.login || 'A teammate'}* needs a hand on the task *${ws.name}*:`
    const ts = await slack.post(connId, channel, `${header}\n${message.trim()}`)
    const url = await slack.permalink(connId, channel, ts).catch(() => undefined)
    return { ok: true as const, url }
  })
  handle('workspaces:check', async (id) => {
    const ws = workspaces.getWorkspace(id)
    const out: { repoId: string; name: string; ran: boolean; ok: boolean; output: string }[] = []
    for (const wr of ws.repos) {
      const repo = workspaces.getRepo(wr.repoId)
      const cmd = workspaces.configFor(repo, wr.worktreePath)?.scripts?.check
      if (!cmd) {
        out.push({ repoId: repo.id, name: repo.displayName || repo.name, ran: false, ok: true, output: '' })
        continue
      }
      const { code, output } = await runCommandOnce(ws, repo, wr.worktreePath, cmd)
      out.push({ repoId: repo.id, name: repo.displayName || repo.name, ran: true, ok: code === 0, output })
    }
    return out
  })
  handle('workspaces:stopScript', (id, kind) => {
    for (const r of workspaces.getWorkspace(id).repos) stopScript(id, r.repoId, kind)
  })

  // ---- git ----
  handle('git:status', async (id) => {
    const ws = workspaces.getWorkspace(id)
    const out: RepoGitStatus[] = []
    for (const wr of ws.repos) {
      try {
        const s = await git.status(wr.worktreePath)
        out.push({ repoId: wr.repoId, ...s })
      } catch {
        out.push({ repoId: wr.repoId, branch: wr.branch, ahead: 0, behind: 0, hasUpstream: false, files: [] })
      }
    }
    return out
  })
  handle('git:diff', (id, repoId, path) => {
    const wr = workspaces.getWorkspace(id).repos.find((r) => r.repoId === repoId)
    if (!wr) throw new Error('Repo not in workspace')
    return git.diff(wr.worktreePath, path)
  })
  const worktreeOf = (id: string, repoId: string): { worktreePath: string; baseBranch: string } => {
    const wr = workspaces.getWorkspace(id).repos.find((r) => r.repoId === repoId)
    if (!wr) throw new Error('Repo not in workspace')
    return wr
  }
  handle('git:changes', (id, repoId, scope) => {
    const wr = worktreeOf(id, repoId)
    return git.changes(wr.worktreePath, scope, wr.baseBranch)
  })
  handle('git:fileDiff', (id, repoId, path, scope) => {
    const wr = worktreeOf(id, repoId)
    return git.fileDiff(wr.worktreePath, scope, wr.baseBranch, path)
  })
  handle('git:restoreFile', (id, repoId, path) => git.restoreFile(worktreeOf(id, repoId).worktreePath, path))
  handle('git:undoRestore', (id, repoId, path, saved, hash) => git.undoRestore(worktreeOf(id, repoId).worktreePath, path, saved, hash))
  handle('git:commit', (id, repoId, message) => {
    const wr = workspaces.getWorkspace(id).repos.find((r) => r.repoId === repoId)
    if (!wr) throw new Error('Repo not in workspace')
    return git.commitAll(wr.worktreePath, message)
  })
  handle('git:push', (id, repoId) => {
    const wr = workspaces.getWorkspace(id).repos.find((r) => r.repoId === repoId)
    if (!wr) throw new Error('Repo not in workspace')
    return git.push(wr.worktreePath)
  })
  handle('git:createPr', (id, repoId, title, body, reviewers) => createPr(id, repoId, title, body, reviewers))
  viewActions.setActionHost({ createPr: (id, repoId, title, body, draft) => createPr(id, repoId, title, body, undefined, draft) })

  // ---- github / jira / shell ----
  // ---- GitHub connection and prerequisites (services/prereqs.ts) ----
  prereqs.setConnectEmitter((st) => send('github:connectProgress', st))
  handle('github:connection', (refresh) => prereqs.connection(Boolean(refresh)))
  handle('github:connect', () => prereqs.connect())
  handle('github:cancelConnect', () => prereqs.cancelConnect())
  handle('github:connectState', () => prereqs.connectState())
  handle('github:installXcodeTools', () => prereqs.installXcodeTools())
  handle('github:ensureIdentity', (repoPath) => prereqs.ensureIdentity(repoPath))
  handle('repos:inspectFolder', (path) => prereqs.inspectFolder(path))
  handle('repos:initFolder', (path) => prereqs.initFolder(path))
  handle('github:preflight', async (id) => {
    const ws = workspaces.getWorkspace(id)
    const space = getStore().get().spaces.find((s) => s.id === ws.spaceId)
    const reviewers = space?.guided?.reviewers ?? []
    const connection = await prereqs.connection(true)
    const veto = teamRules.prVeto(ws, reviewers) ?? undefined
    const repos: SendPreflight['repos'] = []
    for (const wr of ws.repos) {
      const repo = getStore().get().repos.find((r) => r.id === wr.repoId)
      const access = connection.git === 'ok' ? await prereqs.repoAccess(repo?.path ?? wr.worktreePath) : { remote: 'none' as const, identity: false }
      const blocker: SendBlocker | undefined =
        connection.git !== 'ok' ? 'needs-git' : access.remote === 'other' ? 'not-github' : connection.gh !== 'ok' || !connection.signedIn ? 'needs-github' : access.remote === 'none' ? 'no-remote' : access.canPush === false ? 'no-push' : undefined
      repos.push({ ...access, repoId: wr.repoId, repoName: wr.repoName, ...(blocker ? { blocker } : {}) })
    }
    const order: SendBlocker[] = ['needs-git', 'needs-github', 'no-remote', 'not-github', 'no-push']
    const blocker = veto ? 'veto' : order.find((b) => repos.some((r) => r.blocker === b))
    // Solo: an app of the person's own (no team behind the space, no reviewer): they may publish it themselves.
    const solo = !space?.orgId && reviewers.length === 0 && !space?.rules?.requireReview
    return { connection, repos, ...(blocker ? { blocker } : {}), ...(veto ? { veto } : {}), solo }
  })
  handle('github:publishRepo', async (id, repoId) => {
    const wr = workspaces.getWorkspace(id).repos.find((r) => r.repoId === repoId)
    const repo = getStore().get().repos.find((r) => r.id === repoId)
    if (!wr || !repo) throw new Error('Repo not in workspace')
    return prereqs.publishRepo(repo.path, repo.name)
  })
  handle('github:forkRepo', async (id, repoId) => {
    const wr = workspaces.getWorkspace(id).repos.find((r) => r.repoId === repoId)
    const repo = getStore().get().repos.find((r) => r.id === repoId)
    if (!wr || !repo) throw new Error('Repo not in workspace')
    return prereqs.forkRepo(repo.path)
  })
  handle('github:mergePr', async (id, repoId, url) => {
    const ws = workspaces.getWorkspace(id)
    const wr = ws.repos.find((r) => r.repoId === repoId)
    if (!wr) throw new Error('Repo not in workspace')
    // Only someone working alone publishes from here (the preflight's `solo`): in a team space the change goes
    // through review, whatever reviewers are set.
    const space = getStore().get().spaces.find((s) => s.id === ws.spaceId)
    const solo = !space?.orgId && (space?.guided?.reviewers ?? []).length === 0 && !space?.rules?.requireReview
    if (!solo) throw new Error(PLAIN_ERROR_MARK + 'Your team requires a review first. Use Send for review so a teammate sees it.')
    await prereqs.mergePr(wr.worktreePath, url)
  })
  handle('orgSpaces:retryMissing', () => orgSpaces.retryMissing())
  handle('github:status', async (id) => {
    const ws = workspaces.getWorkspace(id)
    const result = await Promise.all(ws.repos.map((wr) => repoPrStatus(wr.repoId, wr.worktreePath, wr.branch)))
    // Let PR state pull the stage forward: any PR means review, all PRs merged means done.
    const prs = result.map((r) => r.pr).filter((p): p is NonNullable<typeof p> => Boolean(p))
    if (prs.length > 0 && ws.status === 'ready') {
      // Merged means done only when nothing was added after the PR (feedback #85: an earlier PR on the branch).
      if (prs.every((p) => p.state === 'MERGED' && !p.workAfter)) workspaces.advanceStage(id, 'done')
      else if (prs.some((p) => p.state === 'OPEN')) workspaces.advanceStage(id, 'in-review')
    }
    return result
  })
  // Every sign-in ends with ui:authDone, success or not, so its dialog never waits forever.
  const signInTo = async (provider: 'jira' | 'linear', name: string, conn: string, run: () => Promise<void>): Promise<void> => {
    try {
      await run()
      authDone(provider, conn)
    } catch (err) {
      const text = authFailureText(name, err)
      // Cancelled (from the dialog, the settings page, or a newer attempt): just close the dialog, nothing failed.
      authDone(provider, conn, text === AUTH_CANCELLED ? undefined : text)
      throw new Error(PLAIN_ERROR_MARK + text)
    }
  }
  handle('jira:authenticate', (conn) => signInTo('jira', 'Jira', conn, () => jira.authenticate(conn)))
  handle('auth:cancel', (provider, conn) => cancelAuth(provider, conn))
  handle('jira:disconnect', (conn) => jira.disconnect(conn))
  handle('jira:saveToken', (conn, token) => jira.saveToken(conn, token))
  handle('jira:updateSettings', (conn, patch) => jira.updateJiraSettings(conn, patch))
  handle('jira:search', (conn, q) => jira.search(conn, q))
  handle('jira:issue', (conn, key) => jira.issue(conn, key))
  handle('linear:authenticate', (conn) => signInTo('linear', 'Linear', conn, () => linear.authenticate(conn)))
  handle('linear:disconnect', (conn) => linear.disconnect(conn))
  handle('linear:updateSettings', (conn, patch) => linear.updateLinearSettings(conn, patch))
  handle('linear:search', (conn, q) => linear.search(conn, q))
  handle('linear:issue', (conn, id) => linear.issue(conn, id))
  handle('workspaces:refreshLinear', (id) => workspaces.refreshLinearStatus(id))
  handle('updates:check', async () => (await checkForUpdate()) ?? latestKnownUpdate())
  handle('updates:download', () => downloadUpdate())
  handle('updates:install', () => installUpdate())
  handle('updates:installWhenIdle', (on) => installWhenIdle(Boolean(on)))
  handle('updates:cancel', () => cancelDownload())
  handle('updates:latest', () => latestKnownUpdate())
  // Idle for the updater: no agent turn, no review run or fix round, no on-call triage or fix PR in flight.
  setIdleProbe(() => {
    const { workspaces: all } = getStore().get()
    if (all.some((w) => agent.isBusy(w.id))) return false
    if (reviews.listRuns().some((r) => r.status === 'preparing' || r.status === 'running' || r.status === 'fixing' || r.iteration?.status === 'running')) return false
    const oc = oncall.state()
    if (oc.triaging || oc.incidents.some((i) => i.fix?.status === 'running')) return false
    return true
  })
  handle('app:version', () => app.getVersion())
  handle('feedback:send', async (p) => {
    let logs: string | undefined
    if (p.includeLogs) {
      try {
        logs = listErrors()
          .slice(0, 30)
          .map((e) => `${e.ts} [${e.where}] ${e.message}${e.stack ? '\n' + e.stack.split('\n').slice(0, 6).join('\n') : ''}`)
          .join('\n\n')
          .slice(0, 15000)
      } catch {
        logs = undefined
      }
    }
    return sendFeedback({ kind: p.kind, message: p.message, email: p.email, context: logs ? { errorsLog: logs } : undefined, attachments: p.attachments?.slice(0, 4) })
  })
  handle('telemetry:rendererCrash', (p) => reportRendererCrash(p))
  handle('telemetry:breadcrumb', (p) => noteBreadcrumb(p))
  handle('logs:open', () => {
    void shell.openPath(logsDir())
  })
  handle('logs:list', () => listErrors())
  handle('logs:clear', () => clearErrors())
  ipcMain.handle('window:focus', (e) => {
    const win = BrowserWindow.fromWebContents(e.sender)
    if (!win || win.isDestroyed()) return
    if (win.isMinimized()) win.restore()
    if (!win.isVisible()) win.show()
    app.focus({ steal: true })
    win.focus()
  })
  handle('shell:openExternal', (url) => {
    // Web links, plus the one System Settings pane the app points to (Notifications, when macOS blocks them).
    if (/^https?:\/\//.test(url) || /^x-apple\.systempreferences:com\.apple\.Notifications-Settings\.extension(\?id=[\w.-]+)?$/.test(url)) void shell.openExternal(url).catch(() => undefined)
  })

  // ---- claude accounts ----
  handle('accounts:add', (name, vendor) => {
    const v = vendor ?? 'anthropic'
    cloud.assertWithin('accountsPerVendor', getStore().get().settings.claudeAccounts.filter((a) => (a.vendor ?? 'anthropic') === v).length, v)
    return accounts.addAccount(name, vendor)
  })
  // ---- Sinfonie account and plan ----
  handle('cloud:signIn', (provider) => cloud.signIn(provider))
  handle('cloud:signOut', () => cloud.signOut())
  handle('cloud:refresh', () => cloud.refresh())
  handle('cloud:checkout', (plan, period, seats) => cloud.checkout(plan, period, seats))
  handle('cloud:portal', () => cloud.portal())
  handle('cloud:orgs', () => cloud.orgs())
  handle('cloud:invite', (orgId, role, email) => cloud.createInvite(orgId, role, email))
  handle('cloud:revokeInvite', (orgId, token) => cloud.revokeInvite(orgId, token))
  handle('cloud:setMemberRole', (orgId, userId, role) => cloud.setMemberRole(orgId, userId, role))
  handle('cloud:removeMember', (orgId, userId) => cloud.removeMember(orgId, userId))
  handle('cloud:renameOrg', (orgId, name) => cloud.renameOrg(orgId, name))
  handle('cloud:leaveOrg', (orgId) => cloud.leaveOrg(orgId))
  handle('cloud:deleteOrg', (orgId) => cloud.deleteOrg(orgId))
  handle('cloud:acceptInvite', (code) => cloud.acceptInvite(code))
  handle('cloud:redeem', (code) => cloud.redeem(code))
  handle('cloud:addEmail', (provider) => cloud.addEmail(provider))
  handle('cloud:removeEmail', (email) => cloud.removeEmail(email))
  handle('cloud:createOrg', (name) => cloud.createOrg(name))
  handle('cloud:setDomainJoin', (orgId, policy) => cloud.setDomainJoin(orgId, policy))
  handle('cloud:setOrgDefaultMode', (orgId, mode) => cloud.setOrgDefaultMode(orgId, mode))
  handle('cloud:addDomain', (orgId, domain) => cloud.addDomain(orgId, domain))
  handle('cloud:verifyDomain', (orgId, domain) => cloud.verifyDomain(orgId, domain))
  handle('cloud:removeDomain', (orgId, domain) => cloud.removeDomain(orgId, domain))
  handle('cloud:discover', () => cloud.discover())
  handle('cloud:joinOrg', (orgId) => cloud.joinOrg(orgId))
  handle('cloud:decideRequest', (orgId, userId, action) => cloud.decideRequest(orgId, userId, action))
  handle('orgSpaces:publish', (spaceId, orgId) => orgSpaces.publish(spaceId, orgId))
  handle('orgSpaces:unshare', (spaceId, deleteRemote) => orgSpaces.unshare(spaceId, deleteRemote))
  handle('orgSpaces:sync', () => orgSpaces.sync())
  handle('orgSpaces:missing', (spaceId) => orgSpaces.missing(spaceId))
  handle('orgSpaces:resolve', (spaceId, resolutions) => orgSpaces.resolve(spaceId, resolutions))
  handle('orgSpaces:teammates', (spaceId) => orgSpaces.teammates(spaceId))
  handle('orgSpaces:openTeammate', (spaceId, remote) => orgSpaces.openTeammate(spaceId, remote, emitScript))
  // ---- shared spaces ----
  handle('shared:definition', (spaceId) => sharedSpace.definitionFor(spaceId))
  handle('shared:export', (spaceId, repoId) => sharedSpace.exportSpace(spaceId, repoId))
  handle('shared:pickFile', async () => {
    const r = await dialog.showOpenDialog({ properties: ['openFile'], title: 'Open a shared space definition', filters: [{ name: 'Sinfonie space', extensions: ['json'] }] })
    return r.canceled || r.filePaths.length === 0 ? null : r.filePaths[0]
  })
  handle('shared:preview', (file) => sharedSpace.previewImport(file))
  handle('shared:import', (file, resolutions) => sharedSpace.importSpace(file, resolutions))
  handle('shared:pending', () => sharedSpace.pendingUpdates())
  handle('shared:apply', (spaceId) => sharedSpace.applyUpdate(spaceId))
  handle('shared:unlink', (spaceId) => sharedSpace.unlink(spaceId))
  handle('accounts:remove', (id) => accounts.removeAccount(id))
  handle('accounts:setDefault', (id) => accounts.setDefaultAccount(id))
  handle('accounts:check', (id) => accounts.checkAccount(id))
  handle('accounts:login', (id) =>
    accounts.startLogin(
      id,
      (terminalId, data) => send('terminal:data', { terminalId, data }),
      (terminalId, exitCode) => send('terminal:exit', { terminalId, exitCode }),
      (p) => send('accounts:loginProgress', p)
    )
  )
  handle('accounts:install', (what) =>
    accounts.startInstall(
      what,
      (terminalId, data) => send('terminal:data', { terminalId, data }),
      (terminalId, exitCode) => send('terminal:exit', { terminalId, exitCode })
    )
  )

  // ---- review cockpit ----
  const emitReview = (run: Parameters<typeof send<'review:changed'>>[1]): void => send('review:changed', run)
  handle('reviews:orgs', () => reviews.listOrgs())
  handle('reviews:list', (owners, mode, repos) => reviews.listPrs(owners, mode, repos ?? []))
  handle('reviews:detectOwners', (spaceId) => reviews.detectOwners(spaceId))
  handle('reviews:detectRepos', (spaceId) => reviews.detectRepos(spaceId))
  handle('reviews:otherHosts', (spaceId) => reviews.otherHosts(spaceId))
  handle('reviews:checkLogins', (logins) => reviews.checkLogins(logins))
  handle('reviews:runs', () => reviews.listRuns())
  handle('reviews:start', (pr, accountId) => reviews.startReview(pr, accountId, emitReview))
  handle('reviews:cancel', (key) => reviews.cancelReview(key))
  handle('reviews:discard', (key) => reviews.discardReview(key))
  handle('reviews:updateFinding', (key, fid, patch) => reviews.updateFinding(key, fid, patch, emitReview))
  handle('reviews:setAll', (key, approved) => reviews.setAllFindings(key, approved, emitReview))
  handle('reviews:setVerdict', (key, verdict) => reviews.setVerdict(key, verdict, emitReview))
  handle('reviews:submit', (key) => reviews.submitReview(key, emitReview))
  handle('reviews:fix', (key, ids) => reviews.fixFindings(key, ids, emitReview))
  handle('reviews:iterate', (key, max) => reviews.iterate(key, max ?? 3, emitReview))
  handle('reviews:stopIteration', (key) => reviews.stopIteration(key))
  // ---- review inbox ----
  handle('inbox:preread', (pr, force) => inbox.prereadPr(pr, force))
  handle('inbox:prereadWorkspace', (id, force) => inbox.prereadWorkspace(id, force))
  handle('inbox:marks', () => inbox.marks())
  handle('inbox:mark', (key, mark) => inbox.setMark(key, mark))
  handle('inbox:noteBackPr', (pr, text) => inbox.noteBackPr(pr, text))
  handle('inbox:approvePr', (pr, head) => inbox.approvePr(pr, head))
  handle('inbox:repoRemotes', () => inbox.repoRemotes())
  handle('inbox:takeOverPr', (pr) => inbox.takeOverPr(pr, emitScript))

  // ---- agent ----
  // Messages held back by a limit warning, until the user picks a way forward.
  const parked = new Map<string, { itemId: string; text: string; images?: ChatImageRef[] }>()
  const sendMessage = (id: string, text: string, images?: ChatImageInput[]): void | Promise<void> => {
    // The agent's own conversation: no workspace, no orchestrator.
    if (isAgentOwner(id)) return runs.chat(id.slice(6), text)
    // Team guardrail: the space's daily spend limit stops new turns.
    const overSpend = teamRules.spendBlock(workspaces.getWorkspace(id))
    // Thrown, not emitted: the turn never starts, so the composer stops being busy and keeps the draft (stores/chat.ts).
    if (overSpend) throw new Error(overSpend)
    // "@name …" goes straight to that agent, outside the orchestrator.
    if (!images?.length && !agent.isBusy(id)) {
      const mention = runs.parseMention(text, workspaces.getWorkspace(id).spaceId)
      if (mention) return runs.invoke(id, mention.agent.id, mention.prompt, text)
    }
    noteMessage(agent.engineFor(id))
    const refs = images?.length ? saveImages(id, images) : undefined
    if (agent.engineFor(id) === 'claude-code' && !agent.isBusy(id)) {
      const ev = limits.preflightEvent(workspaces.getWorkspace(id))
      if (ev) {
        parked.set(id, { itemId: ev.itemId, text, images: refs })
        emitAgent(ev)
        return
      }
    }
    return resources.submit(id, text, refs)
  }
  handle('agent:send', (id, text, images) => sendMessage(id, text, images))
  handle('designs:build', async (id, designId, extra) => {
    const b = designs.brief(id, designId, extra)
    return sendMessage(id, b.text, b.images)
  })
  handle('designSystem:sync', async (spaceId, wsId) => {
    const text = designSystem.syncPrompt(spaceId)
    await sendMessage(wsId, text)
    designSystem.markSynced(spaceId)
  })
  remote.setBridge({
    // In CLI mode the phone types into the terminal; otherwise the SDK session takes the message.
    send: async (id, text) => {
      if (!cliSession.isRunning(id)) return sendMessage(id, text)
      // The spend limit holds for phone messages typed into a CLI session too (sendMessage checks it otherwise).
      const overSpend = teamRules.spendBlock(workspaces.getWorkspace(id))
      if (overSpend) throw new Error(overSpend)
      return cliSession.type(id, text)
    },
    interrupt: async (id) => (cliSession.isRunning(id) ? cliSession.interrupt(id) : agent.interrupt(id)),
    permission: (r) => interaction.answerPermission(r),
    question: (r) => interaction.answerQuestion(r),
    // Start a conversation from the phone: a workspace in the chosen space (its repos), then the first message.
    create: async ({ spaceId, name, text }) => {
      const store = getStore().get()
      const space = spaceId ? store.spaces.find((s) => s.id === spaceId) : undefined
      const repos = spaceId ? store.repos.filter((r) => r.spaceId === spaceId) : []
      const words = text.trim().replace(/\s+/g, ' ').split(' ').slice(0, 6).join(' ')
      const wsName = (name?.trim() || words || 'New task').slice(0, 60)
      // Over the spend limit: refuse before making a task, so the phone gets the reason and no empty task is left.
      const overSpend = teamRules.spendBlock({ spaceId })
      if (overSpend) throw new Error(overSpend)
      try {
        const ws = await workspaces.createWorkspace(
          {
            name: wsName,
            repos: repos.map((r) => ({ repoId: r.id, baseBranch: r.defaultBranch })),
            ...(repos[0] ? { primaryRepoId: repos[0].id } : {}),
            ...(space?.claudeAccountId ? { claudeAccountId: space.claudeAccountId } : {}),
            ...(spaceId ? { spaceId } : {})
          },
          emitScript
        )
        if (ws.status === 'ready') await sendMessage(ws.id, text.trim())
        return ws.id
      } catch (err) {
        console.error('remote create failed', err)
        return null
      }
    },
    // Pull requests across the person's spaces where they are asked to review, for the phone's review list.
    reviews: async () => {
      const { spaces } = getStore().get()
      const owners = new Set<string>()
      for (const s of spaces) for (const o of s.githubOwners ?? []) owners.add(o)
      for (const s of spaces) for (const o of await reviews.detectOwners(s.id).catch(() => [])) owners.add(o)
      for (const o of await reviews.detectOwners('').catch(() => [])) owners.add(o)
      if (owners.size === 0) return []
      const prs = (await reviews.listPrs([...owners], 'requested').catch(() => [])).slice(0, 100)
      const tagged = await reviews.attachSpaces(prs).catch(() => prs.map((p) => ({ ...p, spaceId: undefined as string | undefined })))
      const byId = new Map(spaces.map((s) => [s.id, s]))
      return tagged.map(({ spaceId, ...p }) => {
        const sp = spaceId ? byId.get(spaceId) : undefined
        return sp ? { ...p, space: { name: sp.name, color: sp.color } } : p
      })
    },
    // On-call incidents, and the actions the phone can take on them.
    oncall: () => {
      const s = oncall.state()
      return { running: s.running, incidents: s.incidents }
    },
    oncallSetStatus: (id, status) => void oncall.setStatus(id, status),
    oncallSetSeverity: (id, sev) => void oncall.setSeverity(id, sev),
    oncallApprove: (id, pid) => oncall.approve(id, pid),
    oncallDismiss: (id, pid) => void oncall.dismissProposal(id, pid),
    // The Running list and its Stop (feedback #65): jobs.ts stays the one place that lists and stops.
    running: () => jobs.list(),
    stopJob: (id) => jobs.stop(id)
  })
  // ---- phone companion ----
  handle('remote:status', () => remote.status())
  handle('remote:pair', () => remote.pair())
  handle('remote:unpair', () => remote.unpair())
  handle('remote:reconnect', () => remote.reconnect())
  handle('remote:updateSettings', (patch) => remote.updateSettings(patch))
  handle('remote:seen', (workspaceId) => remote.markSeen(workspaceId))
  usage.setEmitter((s) => send('usage:changed', s))
  handle('usage:get', () => usage.snapshot())
  power.setOnChange((on) => send('power:changed', on))
  handle('power:get', () => power.active())
  handle('power:set', (on) => power.set(on ?? !power.active()))
  handle('usage:resolveLimit', async (id, itemId, choice) => {
    emitAgent({ type: 'limit_resolved', workspaceId: id, itemId })
    const held = parked.get(id)
    parked.delete(id)
    const ws = workspaces.getWorkspace(id)
    const accountId = limits.accountIdOf(ws)
    // Something to send afterwards: the held message, or the last user message when a running turn was cut off.
    const pending = held ?? (() => {
      const items = getTranscript(id)
      const last = [...items].reverse().find((i) => i.role === 'user')
      const text = last?.blocks.map((b) => (b.type === 'text' ? b.text : '')).join('').trim()
      return text ? ({ itemId, text } as { itemId: string; text: string; images?: ChatImageRef[] }) : null
    })()
    const go = async (text: string, images?: ChatImageRef[]): Promise<void> => resources.submit(id, text, images)
    switch (choice.kind) {
      case 'cancel':
        emitAgent({ type: 'status', workspaceId: id, busy: false })
        return
      case 'proceed': {
        const risk = usage.riskyLimit(accountId)
        if (risk) usage.ack(accountId, risk.type, risk.resetsAt)
        if (held) await go(held.text, held.images)
        return
      }
      case 'account': {
        agent.closeSession(id)
        workspaces.patchWorkspace(id, { claudeAccountId: choice.id })
        carrySessionToAccount(id, ws.claudeAccountId)
        emitAgent({ type: 'notice', workspaceId: id, itemId: nanoid(8), level: 'info', text: `Continuing on ${choice.label.replace(/^Continue on /, '')}. The conversation carries over.`, createdAt: new Date().toISOString() })
        if (pending) await go(pending.text, pending.images)
        return
      }
      case 'lean': {
        agent.closeSession(id)
        workspaces.patchWorkspace(id, { costMode: 'lean' })
        emitAgent({ type: 'notice', workspaceId: id, itemId: nanoid(8), level: 'info', text: 'Lean mode is on for this workspace: one Sonnet agent, no crew, trimmed context, capped turns. The conversation continues. Change it from the session pill next to the composer.', createdAt: new Date().toISOString() })
        if (pending) await go(pending.text, pending.images)
        return
      }
      case 'engine':
      case 'native': {
        agent.closeSession(id)
        const engine = (choice.kind === 'native' ? 'native' : choice.id) as Engine
        workspaces.patchWorkspace(id, { engine })
        const items = getTranscript(id)
        const summary = limits.recap(items)
        emitAgent({ type: 'notice', workspaceId: id, itemId: nanoid(8), level: 'info', text: `Continuing on ${choice.label.replace(/^Continue (on|with) /, '')} with a recap of this conversation. Switch back any time from the workspace menu.`, createdAt: new Date().toISOString() })
        const text = pending ? `${summary ? `Context: here is the conversation so far with another agent.\n\n${summary}\n\n---\n\n` : ''}${pending.text}` : summary
        if (text) await go(text, pending?.images)
        return
      }
    }
  })
  // ---- resources ----
  resources.start({
    emit: (s) => send('resources:snapshot', s),
    notice: (workspaceId, level, text) => emitAgent({ type: 'notice', workspaceId, itemId: nanoid(8), level, text, createdAt: new Date().toISOString() }),
    stopTask: (workspaceId, taskId) => agent.stopTask(workspaceId, taskId),
    send: (workspaceId, text, images) => agent.sendMessage(workspaceId, text, emitAgent, emitPermission, images),
    busyCount: () => getStore().get().workspaces.filter((w) => agent.isBusy(w.id)).length,
    isBusy: (workspaceId) => agent.isBusy(workspaceId)
  })
  // ---- on call ----
  oncall.setEmitters(
    (s) => {
      send('oncall:changed', s)
      remote.pushOnCall(s)
      jobs.touch()
    },
    (incidentId) => send('ui:openOnCall', { incidentId })
  )
  handle('oncall:state', () => oncall.state())
  handle('slack:connection', (conn) => slack.connection(conn))
  handle('oncall:slackSetClient', (conn, id, secret) => slack.setClient(conn, id, secret))
  handle('oncall:slackConnect', (conn) => slack.startAuth(conn))
  handle('oncall:slackFinish', (code, conn) => slack.finishAuth(code, conn))
  handle('oncall:slackDisconnect', (conn) => {
    const c = slack.disconnect(conn)
    oncall.reconcile()
    return c
  })
  handle('oncall:slackClearClient', (conn) => slack.clearClient(conn))
  handle('oncall:slackChannels', (conn, q) => slack.listChannels(conn, q))
  handle('oncall:pollNow', () => oncall.pollOnce())
  handle('oncall:triage', (id) => oncall.enqueueTriage(id))
  handle('oncall:setStatus', (id, status) => oncall.setStatus(id, status))
  handle('oncall:setSeverity', (id, sev) => oncall.setSeverity(id, sev))
  handle('oncall:approve', (id, pid, text) => oncall.approve(id, pid, text))
  handle('oncall:dismissProposal', (id, pid) => oncall.dismissProposal(id, pid))
  handle('oncall:addProposal', (id, text) => oncall.addProposal(id, text))
  handle('oncall:ask', (id, q) => oncall.ask(id, q))
  handle('oncall:remove', (id) => oncall.remove(id))
  handle('oncall:restore', (inc) => oncall.restore(inc))
  handle('oncall:bulk', (ids, op) => oncall.bulk(ids, op))
  handle('oncall:openFixPr', (id) => oncall.openFixPr(id))
  handle('oncall:cancel', (id) => oncall.cancel(id))
  // ---- google cloud ----
  handle('gcp:status', (force) => gcp.status(Boolean(force)))
  handle('gcp:projects', (account, force) => gcp.projects(account || undefined, Boolean(force)))
  handle('gcp:login', (account) => gcp.login(account || undefined))
  handle('gcp:cancelLogin', () => gcp.cancelLogin())
  handle('gcp:test', (spaceId) => gcp.test(spaceId))
  // ---- databases ----
  db.setHistoryEmitter((connectionId) => send('db:history', { connectionId }))
  handle('db:list', (spaceId) => db.list(spaceId))
  handle('db:save', (spaceId, conn, secrets) => db.save(spaceId, conn, secrets))
  handle('db:remove', (spaceId, id) => db.remove(spaceId, id))
  handle('db:test', (spaceId, conn, secrets) => db.test(spaceId, conn, secrets))
  handle('db:schema', (spaceId, id, refresh) => db.schema(spaceId, id, Boolean(refresh)))
  handle('db:query', (spaceId, id, sql, opts) => db.runQuery(spaceId, id, sql, { ...(opts ?? {}), source: 'user' }))
  handle('db:cancel', (spaceId, id) => db.cancel(spaceId, id))
  handle('db:history', (connectionId) => db.getHistory(connectionId))
  handle('db:cloudSqlInstances', (spaceId) => db.cloudSqlInstances(spaceId))
  handle('db:classify', (spaceId, id, text) => db.classify(spaceId, id, text))
  handle('db:explain', (spaceId, id, text) => db.explain(spaceId, id, text))
  handle('db:update', (spaceId, id, req) => db.updateRow(spaceId, id, req))
  handle('db:updatePreview', (spaceId, id, req) => db.updatePreview(db.get(spaceId, id), req))
  handle('db:csvPreview', (path) => db.csvPreview(path || undefined))
  handle('db:import', (spaceId, id, req) => db.importCsv(spaceId, id, req))
  handle('db:export', (spaceId, id, text, format) => db.exportResult(spaceId, id, text, format))
  handle('db:pickSqlite', () => db.pickSqliteFile())
  // ---- setup assistant ----
  assistant.setEmitter((e) => {
    send('maestro:event', e)
    if (e.type === 'status') jobs.touch()
  })
  assistant.setHost({
    createWorkspace: async (input) => {
      const ws = await workspaces.createWorkspace(input, emitScript)
      return { id: ws.id, name: ws.name }
    },
    archiveWorkspace: async (id, opts) => {
      agent.closeSession(id)
      await workspaces.archiveWorkspace(id, opts, emitScript)
      if (opts.forget) {
        clearTranscript(id)
        workspaces.deleteWorkspaceRecord(id)
      }
    },
    startReview: async (pr, accountId) => ({ key: (await reviews.startReview(pr, accountId, emitReview)).key }),
    addRepoAt, setCostMode: (scope, mode) => applyCostMode(scope, mode), openSettings: (t) => send('ui:openSettings', t), sendToWorkspace: (id, text) => {
      // Rules bind Maestro: sendMessage throws the spend limit, so Maestro is told instead of reporting it as sent.
      return sendMessage(id, text)
    }, openView: (viewId, workspaceId) => send('ui:openView', { viewId, workspaceId }), openWorkspace: (id) => send('ui:openWorkspace', { workspaceId: id }), listJobs: () => jobs.list(), stopJob: (id) => jobs.stop(id) })
  // ---- generated views ----
  handle('views:save', (input, scope) => viewStore.save(input, scope, 'user'))
  handle('views:undo', (id) => viewStore.undo(id))
  handle('views:delete', (id) => viewStore.remove(id))
  handle('views:fork', (id) => viewStore.fork(id))
  handle('views:resetToTeam', (id) => viewStore.resetToTeam(id))
  handle('views:setHidden', (id, hidden) => viewStore.setHidden(id, hidden))
  handle('views:move', (id, dir) => viewStore.move(id, dir))
  handle('views:installTemplate', (templateId, scope) => viewStore.installTemplate(templateId, scope))
  handle('views:templates', () => VIEW_TEMPLATES.map(({ view: _v, ...t }) => ({ ...t, slot: _v.slot, icon: _v.icon })))
  handle('views:data', (binding, ctx, force) => viewData.data(binding, ctx, force))
  handle('views:action', (name, params, confirmed) => viewActions.run(name, params, confirmed))
  handle('maestro:conversations', () => assistant.conversations())
  handle('maestro:get', (id) => assistant.get(id))
  handle('maestro:new', (ctx) => assistant.create(ctx))
  handle('maestro:send', (id, text, opts) => assistant.send(id, text, opts))
  handle('maestro:stop', (id) => assistant.stop(id))
  handle('maestro:rename', (id, title) => assistant.rename(id, title))
  handle('maestro:pin', (id, pinned) => assistant.pin(id, pinned))
  handle('maestro:archive', (id, archived) => assistant.archive(id, archived))
  handle('maestro:delete', (id) => assistant.remove(id))
  handle('maestro:suggestions', () => assistant.suggestions())
  handle('maestro:memory', () => assistant.memory())
  handle('maestro:memoryAdd', (c, t) => assistant.memoryAdd(c, t))
  handle('maestro:memoryUpdate', (id, t) => assistant.memoryUpdate(id, t))
  handle('maestro:memoryRemove', (id) => assistant.memoryRemove(id))
  handle('assistant:history', () => assistant.history())
  setTimeout(() => oncall.reconcile(), 5_000)

  // ---- files ----
  handle('fs:list', (id, dir, hidden) => files.list(id, dir, hidden))
  handle('fs:read', (id, p) => files.read(id, p))
  handle('fs:write', (id, p, text, expected) => files.write(id, p, text, expected))
  handle('git:show', async (id, repoId, p) => {
    const ws = workspaces.getWorkspace(id)
    const wr = ws.repos.find((r) => r.repoId === repoId)
    if (!wr) throw new Error('Repo not in workspace')
    return git.showHead(wr.worktreePath, p)
  })
  handle('completions:suggest', (req) => completions.suggest(req))
  handle('completions:cancel', (id) => completions.cancel(id))
  handle('fs:reveal', (id, p) => files.reveal(id, p))
  handle('fs:open', (id, p) => files.open(id, p))

  // ---- workspace browser ----
  browser.setEmitters(
    (s) => send('browser:state', s),
    (workspaceId) => send('browser:agentActive', { workspaceId })
  )
  handle('browser:state', (id) => browser.snapshot(id))
  handle('logins:detect', () => logins.detect())
  handle('logins:import', (spaceId, browserId) => logins.importLogins(spaceId ?? undefined, browserId))
  handle('browser:setBounds', (id, bounds) => browser.setBounds(id, bounds))
  handle('browser:open', (id, url) => {
    browser.newTab(id, url)
    return browser.snapshot(id)
  })
  handle('browser:navigate', (id, url) => void browser.activeTab(id).navigate(url).catch((err) => console.warn('[browser]', err)))
  handle('browser:tabAction', (id, action, tabId) => {
    if (action === 'new') browser.newTab(id)
    else if (action === 'select' && tabId) browser.selectTab(id, tabId)
    else if (action === 'close' && tabId) browser.closeTab(id, tabId)
    else {
      const t = browser.activeTab(id)
      if (action === 'back' && t.wc.navigationHistory.canGoBack()) t.wc.navigationHistory.goBack()
      if (action === 'forward' && t.wc.navigationHistory.canGoForward()) t.wc.navigationHistory.goForward()
      if (action === 'reload') t.wc.reload()
    }
    return browser.snapshot(id)
  })
  handle('browser:setPaused', (id, paused) => browser.setPaused(id, paused))
  handle('browser:suspend', (on) => browser.setSuspended(on))
  // ---- builder: the guided task screen's preview ----
  handle('preview:capture', (id) => previewShots.thumbnail(id))
  handle('preview:reachable', (url) => previewShots.reachable(url))
  handle('preview:thumbnails', (ids) => previewShots.thumbnails(ids))
  handle('preview:pick', (id, token) => previewShots.pick(id, token))
  handle('preview:cancelPick', (id, token) => previewShots.cancelPick(id, token))
  handle('preview:checks', (id) => previewShots.checks(id))
  handle('preview:cancelChecks', (id) => previewShots.cancelChecks(id))
  handle('builder:undoChange', (id, checkpoints) => builder.undoChange(id, checkpoints))
  handle('resources:get', () => resources.current())
  handle('jobs:list', () => jobs.list())
  handle('jobs:stop', (id) => jobs.stop(id))
  // One change event for the panel (fresher than its poll) and the phone (which does not poll at all).
  jobs.onChanged((all) => {
    send('jobs:changed', all)
    remote.pushRunning(all)
  })
  jobs.start()
  handle('api:discover', (id, force) => apiDiscover.discover(id, Boolean(force)))
  handle('designs:list', (id) => designs.list(id))
  handle('designs:link', (id, url, title) => designs.link(id, url, title))
  handle('designs:addFiles', (id, designId) => designs.addFiles(id, designId))
  handle('designs:addData', (id, files, designId) => designs.addData(id, files, designId))
  handle('designs:update', (id, designId, patch) => designs.update(id, designId, patch))
  handle('designs:remove', (id, designId) => designs.remove(id, designId))
  handle('designs:removeFile', (id, designId, fileId) => designs.removeFile(id, designId, fileId))
  handle('designs:openFile', (id, designId, fileId) => designs.openFile(id, designId, fileId))
  handle('designSystem:probe', (force) => designSystem.probe(Boolean(force)))
  handle('designSystem:last', () => designSystem.lastProbe())
  handle('designSystem:save', (spaceId, ds) => designSystem.save(spaceId, ds))
  handle('api:state', (id) => apiRequests.state(id))
  handle('api:setSettings', (id, settings, secret) => apiRequests.setSettings(id, settings, secret))
  handle('api:send', (id, req) => apiRequests.send(id, req))
  handle('api:curl', (id, req) => apiRequests.curl(id, req))
  handle('api:clearHistory', (id) => apiRequests.clearHistory(id))
  handle('api:preview', (id, req) => apiRequests.preview(id, req))
  handle('api:setEnvironment', (id, env, def, secret) => apiRequests.setEnvironment(id, env, def, secret))
  handle('api:saveRequest', (id, item) => (apiCollections.saveRequest(id, item), apiRequests.state(id)))
  handle('api:renameSaved', (id, savedId, name, folder) => (apiCollections.renameSaved(id, savedId, name, folder), apiRequests.state(id)))
  handle('api:deleteSaved', (id, savedId) => (apiCollections.deleteSaved(id, savedId), apiRequests.state(id)))
  handle('api:import', async (id) => {
    const r = await apiCollections.importFile(id)
    return r ? { ...r, state: apiRequests.state(id) } : null
  })
  handle('api:export', (id, what) => (what === 'openapi' ? apiCollections.exportOpenApi(id) : apiCollections.exportCollection(id)))
  handle('mergeWatch:set', (id, on) => mergeWatch.setWatch(id, on))
  handle('mergeWatch:check', (id) => mergeWatch.check(id))
  handle('mergeWatch:dismiss', (id, proposalId) => mergeWatch.dismiss(id, proposalId))
  handle('mergeWatch:bringInBase', (id, proposalId) => mergeUpdate.bringInBase(id, proposalId))
  handle('mergeWatch:abort', (id, proposalId) => mergeUpdate.abort(id, proposalId))
  handle('mergeWatch:setStyle', (id, style) => mergeUpdate.setStyle(id, style))
  handle('mergeWatch:setAutonomy', (id, autonomy) => mergeAct.setAutonomy(id, autonomy))
  // Act rounds take the same path as a typed message (spend limit, limit warnings, the governor) and speak in the chat.
  mergeAct.setHost({ send: (id, text) => sendMessage(id, text), isBusy: (id) => agent.isBusy(id), cancelWaiting: (id) => resources.cancelWaiting(id), notice: (id, level, text) => emitAgent({ type: 'notice', workspaceId: id, itemId: nanoid(8), level, text, createdAt: new Date().toISOString() }) })
  mergeWatch.start()
  handle('resources:stopTask', (workspaceId, taskId) => agent.stopTask(workspaceId, taskId))
  handle('resources:cancelWaiting', (workspaceId) => resources.cancelWaiting(workspaceId))
  handle('agent:interrupt', (id) => {
    runs.interrupt(id)
    return agent.interrupt(id)
  })
  handle('agent:contextUsage', (id) => agent.contextUsage(id))
  handle('agent:compact', (id) => agent.compact(id, emitAgent))
  handle('agent:permission', (r) => interaction.answerPermission(r))
  handle('agent:answerQuestion', (r) => interaction.answerQuestion(r))

  // ---- vendor agents over ACP ----
  handle('acp:probe', (engine, accountId) => acp.probe(engine, accountId))
  handle('acp:probes', () => acp.probeCache)
  // ---- session notes ----
  notes.setNotesEmitter((workspaceId, list) => send('notes:changed', { workspaceId, notes: list }))
  handle('notes:list', (wsId) => notes.list(wsId))
  handle('notes:add', (wsId, text, kind) => notes.add(wsId, text, kind, 'user'))
  handle('notes:update', (wsId, id, patch) => notes.update(wsId, id, patch))
  handle('notes:remove', (wsId, id) => notes.remove(wsId, id))
  handle('notes:move', (from, id, to) => notes.move(from, id, to))
  handle('slack:testMcp', (connId) => slack.testMcp(connId))
  handle('notes:all', () => notes.listAll().map((g) => ({ ...g, label: notes.ownerLabel(g.owner) })))
  handle('notes:summarize', (filter, question) => notes.summarize(filter, question))
  agentLib.setAgentsEmitter((list) => send('agents:changed', list))
  runs.setRunEmitters(
    (e) => {
      send('agents:run', e)
      if (e.type === 'done' || e.type === 'error') jobs.touch()
    },
    emitAgent,
    (agentId, list) => {
      send('agents:runsChanged', { agentId, runs: list })
      jobs.touch()
    },
    (id) => agent.isBusy(id)
  )
  agent.addBusySource((id) => runs.isBusy(id))
  handle('agents:runs', (agentId) => runs.runs(agentId))
  handle('agents:runNow', (agentId) => scheduler.runNow(agentId))
  scheduler.start()
  handle('agents:list', () => agentLib.list())
  handle('agents:save', (spec) => agentLib.save(spec))
  handle('agents:remove', (id) => agentLib.remove(id))
  handle('agents:duplicate', (id) => agentLib.duplicate(id))
  handle('agents:fromTemplate', (name, spaceId) => {
    const t = AGENT_TEMPLATES.find((x) => x.name === name)
    if (!t) throw new Error(`No template ${name}`)
    return agentLib.fromTemplate(t, spaceId)
  })
  handle('agents:resetBuiltins', () => agentLib.resetBuiltins())
  handle('agents:draft', (description, spaceId) => crewSuggest.draft(description, spaceId))
  handle('agents:run', (agentId, workspaceId, prompt, override, runId) => runs.start(agentId, workspaceId, prompt, override, runId))
  handle('agents:cancelRun', (runId) => runs.cancel(runId))
  handle('agents:importDir', (dir, spaceId) => agentLib.importDir(dir, spaceId))
  handle('agents:export', (id, dir) => agentLib.exportTo(id, dir))
  handle('crew:inventory', () => crewSuggest.inventory())
  handle('crew:suggest', (spaceId, priority) => crewSuggest.suggest(spaceId, priority))
  handle('crew:preset', (spaceId, priority) => crewSuggest.preset(spaceId, priority))
  handle('acp:authenticate', (engine, methodId) => acp.authenticate(engine, methodId))
  // ---- model providers (native engine) ----
  handle('providers:add', (cfg) => providers.addProvider(cfg))
  handle('providers:update', (id, patch) => providers.updateProvider(id, patch))
  handle('providers:remove', (id) => providers.removeProvider(id))
  handle('providers:models', (id) => providers.fetchModels(id))
  handle('agent:unqueue', (id, mid) => agent.unqueue(id, mid, emitAgent))
  handle('sessions:list', (id, scope, q) => sessionsSvc.listResumable(id, scope, q))
  handle('sessions:resume', (id, sid) => sessionsSvc.resumeInto(id, sid))
  handle('workspaces:fork', async (id, name) => {
    const created = await sessionsSvc.forkWorkspace(id, name, emitScript)
    notes.copy(id, created.id)
    return created
  })
  handle('agent:reset', (id) => {
    agent.resetSession(id)
    clearTranscript(id)
  })
  const applyCostMode = (scope: CostModeScope, mode: CostMode | null): void => {
    const all = getStore().get().workspaces
    const before = new Map(all.map((w) => [w.id, costModeFor(w.spaceId, w.id)]))
    if (scope.kind === 'workspace') {
      workspaces.patchWorkspace(scope.id, { costMode: mode ?? undefined })
      if (mode === null)
        getStore().update((d) => {
          const w = d.workspaces.find((x) => x.id === scope.id)
          if (w) delete w.costMode
        })
    }
    else
      getStore().update((d) => {
        // Space and app keep the two booleans; lean wins over budget when both are set.
        const target = scope.kind === 'space' ? d.spaces.find((s) => s.id === scope.id) : d.settings
        if (!target) return
        if (mode === null) {
          delete target.leanMode
          delete target.budgetMode
        } else {
          target.leanMode = mode === 'lean'
          target.budgetMode = mode === 'budget'
        }
      })
    // Only sessions whose effective mode changed restart; they resume the same conversation on the next message.
    for (const w of getStore().get().workspaces) {
      if (before.get(w.id) === costModeFor(w.spaceId, w.id)) continue
      if (agent.isBusy(w.id)) agent.restartAfterTurn(w.id)
      else {
        agent.closeSession(w.id)
        emitAgent({ type: 'status', workspaceId: w.id, busy: false })
      }
    }
  }
  handle('costMode:set', (scope, mode) => applyCostMode(scope, mode))
  handle('chat:load', (id) => {
    if (!agent.isBusy(id)) markInterrupted(id)
    return { items: getTranscript(id), busy: agent.isBusy(id) }
  })
  handle('agent:setMode', (id, mode) => {
    if (isAgentOwner(id)) {
      const spec = agentLib.get(id.slice(6))
      if (!spec) throw new Error('Unknown agent')
      const saved = agentLib.save({ ...spec, permissionMode: mode })
      return runs.contextFor(saved)
    }
    return agent.setMode(id, mode)
  })

  // ---- terminal ----
  handle('terminal:create', (id, repoId, cols, rows, agent) => {
    const ws = workspaces.getWorkspace(id)
    // No repo: a shell at the workspace root, where every worktree sits side by side.
    const wr = repoId ? ws.repos.find((r) => r.repoId === repoId) : undefined
    if (repoId && !wr) throw new Error('Repo not in workspace')
    // A workspace without repositories has no primary to describe; the env then points at the root.
    const envRepo = wr ?? ws.repos.find((r) => r.repoId === ws.primaryRepoId) ?? ws.repos[0]
    const repo = envRepo ? workspaces.getRepo(envRepo.repoId) : null
    const cwd = wr?.worktreePath ?? ws.rootPath
    // An agent CLI instead of a plain shell: the vendor's own interactive program, on the workspace's account.
    const launch = agent ? agentCli.cliLaunch(agent, ws, cwd) : null
    return terminal.createTerminal(
      cwd,
      { ...workspaceEnv(ws, repo, cwd), ...(launch?.env ?? {}) },
      (terminalId, data) => send('terminal:data', { terminalId, data }),
      (terminalId, exitCode) => send('terminal:exit', { terminalId, exitCode }),
      launch?.command,
      cols && rows ? { cols, rows } : undefined
    )
  })
  handle('terminal:clis', () => agentCli.availableClis())
  // ---- CLI mode ----
  cliSession.setEmitter(emitAgent)
  cliSession.setTerminalEmitters(
    (terminalId, data) => send('terminal:data', { terminalId, data }),
    (terminalId, exitCode) => send('terminal:exit', { terminalId, exitCode })
  )
  handle('cli:status', (id) => cliSession.status(id))
  handle('cli:start', (id, opts) => cliSession.start(id, opts))
  handle('cli:stop', (id) => cliSession.stop(id))
  handle('cli:type', (id, text) => cliSession.type(id, text))
  handle('workspaces:setAgentMode', (id, mode) => {
    // Leaving CLI mode ends the CLI so the chat can resume the same session.
    if (mode === 'chat') cliSession.stop(id)
    return workspaces.patchWorkspace(id, { agentMode: mode })
  })
  handle('terminal:write', (tid, data) => terminal.writeTerminal(tid, data))
  handle('clipboard:hasImage', async () => {
    for (const t of ['image/png', 'image/jpeg', 'image/tiff']) if (await clipboard.has(t).catch(() => false)) return true
    return false
  })
  handle('terminal:resize', (tid, cols, rows) => terminal.resizeTerminal(tid, cols, rows))
  handle('terminal:dispose', (tid) => terminal.disposeTerminal(tid))

  app.on('before-quit', () => {
    oncall.stop()
    browserHttp.stop()
    browser.closeAll()
    resources.stop()
    flushAllTranscripts()
    agent.closeAllSessions()
    cliSession.stopAll()
    cliSession.stopHookServer()
    terminal.disposeAllTerminals()
  })
  // keep runScript referenced for the archive path's typing
  void runScript
}

/** gh pr create for one repo of a workspace, with a footer linking the ticket and the sibling branches. */
/**
 * A pull request needs the branch on GitHub with at least one commit past the base: say so when there is nothing
 * yet, and push first when the branch was never pushed or has commits the remote does not.
 */
async function pushBeforePr(wr: { worktreePath: string; baseBranch: string; branch: string; repoName: string }): Promise<void> {
  const branchCommits = await git
    .git(wr.worktreePath)
    .raw(['rev-list', '--count', `origin/${wr.baseBranch}..HEAD`])
    .catch(() => git.git(wr.worktreePath).raw(['rev-list', '--count', `${wr.baseBranch}..HEAD`]))
    .then((n) => Number(n.trim()) || 0)
    .catch(() => null)
  if (branchCommits === 0) {
    const dirty = (await git.status(wr.worktreePath).catch(() => null))?.files.length ?? 0
    throw new Error(
      dirty
        ? `No commits yet on ${wr.branch} in ${wr.repoName}: the ${dirty} changed file${dirty === 1 ? ' is' : 's are'} not committed. Commit them first, then open the pull request.`
        : `No commits yet on ${wr.branch} in ${wr.repoName}, so there is nothing for a pull request to show. Make a change and commit it first.`
    )
  }
  const { count, hasUpstream } = await git.unpushedCount(wr.worktreePath, wr.baseBranch)
  if (!hasUpstream || count > 0) await git.push(wr.worktreePath)
}

async function createPr(id: string, repoId: string, title: string, body: string, reviewers?: string[], draft?: boolean): Promise<string> {
  const ws = workspaces.getWorkspace(id)
  // Team guardrail: builders go out through Send for review (with the team's reviewers) when reviews are required.
  const reviewVeto = teamRules.prVeto(ws, reviewers)
  if (reviewVeto) throw new Error(reviewVeto)
  const wr = ws.repos.find((r) => r.repoId === repoId)
  if (!wr) throw new Error('Repo not in workspace')
  await pushBeforePr(wr)
  const siblings = ws.repos.filter((r) => r.repoId !== repoId).map((r) => `- ${r.repoName} on branch \`${r.branch}\``)
  const footer: string[] = []
  if (ws.jira) footer.push(`Jira: [${ws.jira.key}](${ws.jira.url}) ${ws.jira.summary}`)
  if (ws.linear) footer.push(`Linear: [${ws.linear.identifier}](${ws.linear.url}) ${ws.linear.title}`)
  if (siblings.length) footer.push(`Part of workspace **${ws.name}**. Related branches:\n${siblings.join('\n')}`)
  const fullBody = footer.length ? `${body}\n\n---\n${footer.join('\n\n')}` : body
  const reviewerArgs = (reviewers ?? []).flatMap((r) => ['--reviewer', r])
  // --head is owner:branch when the changes went to the person's own copy (Make your own copy).
  const head = await prereqs.prHead(wr.worktreePath, wr.branch).catch(() => wr.branch)
  return new Promise<string>((resolve, reject) => {
    const child = spawn(prereqs.ghPath(), ['pr', 'create', '--title', title, '--body', fullBody, '--head', head, ...reviewerArgs, ...(draft ? ['--draft'] : [])], { cwd: wr.worktreePath, env: prereqs.ghEnv() })
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (out += d))
    child.on('close', (code) => {
      if (code === 0) {
        workspaces.advanceStage(id, 'in-review')
        if (!workspaces.getWorkspace(id).reviewRequestedAt) workspaces.patchWorkspace(id, { reviewRequestedAt: new Date().toISOString() })
        resolve(out.trim())
      } else reject(new Error(explainPrError(out.trim()) || `gh exited ${code}`))
    })
    child.on('error', reject)
  })
}

/** gh's GraphQL refusals, in words that say what to do (sign-in and a missing gh are explained where gh is set up). */
function explainPrError(raw: string): string {
  if (/a pull request for branch .* already exists/i.test(raw)) {
    const url = /https:\/\/\S+/.exec(raw)?.[0]
    return `A pull request for this branch is already open${url ? `: ${url}` : ''}. Refresh Checks to see it.`
  }
  if (/No commits between|Head sha can't be blank|must be a valid ref/i.test(raw)) return 'The branch has no commits the base branch does not already have, so there is nothing for a pull request to show. Commit a change, push, then try again.'
  if (/Base ref must be a branch|base.*(not found|invalid)|Could not resolve to a Ref/i.test(raw)) return `The base branch was not found on GitHub. Push it, or change the workspace's base branch, then try again.\n\ngh said: ${raw.split('\n').slice(-2).join(' ')}`
  if (/could not find any reviewers|reviewers? .*(not found|could not be requested)|Could not resolve to a User/i.test(raw)) return `GitHub could not add a reviewer (the name may be wrong, or they have no access to the repository). Open the pull request without them, or fix the name.\n\ngh said: ${raw.split('\n').slice(-2).join(' ')}`
  if (/must first push the current branch|aborted: you must first push/i.test(raw)) return 'The branch is not on GitHub yet and could not be pushed automatically. Push it first, then open the pull request.'
  if (/GraphQL|was submitted too quickly|secondary rate limit/i.test(raw) && /rate/i.test(raw)) return 'GitHub is rate-limiting requests right now. Wait a minute, then try again.'
  return raw
}
