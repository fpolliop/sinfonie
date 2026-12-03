// Shared types between main, preload and renderer.
import type { ViewDef } from './views/types'
export type * from './views/types'

export interface ConductorScripts {
  setup?: string
  run?: string
  archive?: string
  /** Build, tests and lint. Run before a guided task is sent for review; a non-zero exit blocks the send. */
  check?: string
}

/** sinfonie.json per repository (conductor.json is read as a fallback). */
export interface ConductorConfig {
  scripts?: ConductorScripts
  runScriptMode?: 'concurrent' | 'sequential'
  /**
   * Where this app serves once its run script is up, so guided mode knows what to open in Preview.
   * ${PORT} expands to the workspace's SINFONIE_PORT. Example: "http://localhost:${PORT}/".
   */
  preview?: string
}

/** An MCP server Claude can use in workspaces of a space (or everywhere, when set at app level). */
export interface McpServerSpec {
  id: string
  name: string
  transport: 'http' | 'sse' | 'stdio'
  url?: string
  headers?: Record<string, string>
  command?: string
  args?: string[]
  env?: Record<string, string>
  enabled: boolean
}

/** A tag for workspaces. Belongs to a space, or to every space when spaceId is absent. */
export interface Label {
  id: string
  name: string
  color: string
  spaceId?: string
}

/**
 * A member of the crew: a subagent the orchestrator can delegate to, with its
 * own model, effort and tool surface. Maps onto the Agent SDK's AgentDefinition.
 */
export interface AgentSpec {
  id: string
  /** Also the subagent_type the orchestrator uses to call it. */
  name: string
  description: string
  prompt: string
  model: string
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  /** Allow-list of tools; empty means everything the orchestrator has. */
  tools?: string[]
  disallowedTools?: string[]
  maxTurns?: number
  permissionMode?: PermissionMode
  /** Off means nowhere: not in any crew, not mentionable, not runnable. */
  enabled: boolean
  /** Offered to orchestrators as a subagent. Off (the default) means standalone: you run it yourself with @name, Try it or a schedule. */
  crew?: boolean
  /** Runs on its own while the app is open. */
  schedule?: AgentSchedule
  /** An emoji shown on the card and in mentions. */
  icon?: string
  /** Space id when the agent belongs to one space; absent means every space. */
  scope?: string
  /** Where it came from: shipped with Sinfonie, made here, or imported from a .claude/agents file. */
  source?: 'builtin' | 'user' | 'imported'
  /** For imported agents: the markdown file it was read from. */
  filePath?: string
  createdAt?: string
  updatedAt?: string
}

/** When an agent runs by itself: every N minutes, or once a day at a local time. */
export interface AgentSchedule {
  enabled: boolean
  kind: 'interval' | 'daily'
  /** For interval: minutes between runs. */
  everyMinutes?: number
  /** For daily: "HH:MM" local time. */
  at?: string
  /** The standing task; the agent's description when empty. */
  prompt?: string
}

/** One run of an agent, whatever started it. */
export interface AgentRun {
  id: string
  trigger: 'manual' | 'chat' | 'mention' | 'schedule'
  startedAt: string
  endedAt?: string
  prompt: string
  report?: string
  error?: string
  /** Workspace it ran in, when it did; absent for runs in the agent's own context. */
  workspaceId?: string
  /** Set by main on a run going on right now (never stored). */
  running?: boolean
}

/** Transcript and task id of an agent's own conversation (no workspace). */
/**
 * Marks an error message main already wrote for the person (guided voice): it survives the IPC boundary, the
 * renderer's friendlyError() shows the text as is and rawMessage() strips the marker.
 */
export const PLAIN_ERROR_MARK = '[plain] '

export const agentOwner = (agentId: string): string => `agent-${agentId}`
export const isAgentOwner = (id: string): boolean => id.startsWith('agent-')

/** Where notes tools resolve their scopes from: a workspace, a space, or neither (the app). */
export interface NotesContext {
  workspaceId?: string
  spaceId?: string
}

/** A starting point for a new agent: everything but id, scope and timestamps. */
export type AgentTemplate = Omit<AgentSpec, 'id' | 'enabled' | 'scope' | 'source' | 'filePath' | 'createdAt' | 'updatedAt' | 'schedule'> & { blurb: string }

/** What "Describe it" returns: a proposed agent, ready to edit before saving. */
export interface AgentDraft {
  name: string
  description: string
  prompt: string
  model: string
  effort?: AgentSpec['effort']
  tools?: string[]
  maxTurns?: number
  icon?: string
  why: string
}

/** One step of an agent run started from the editor's "Try it" pane or an @mention. */
export type AgentRunEvent =
  | { runId: string; type: 'step'; step: SubagentStep; model?: string }
  | { runId: string; type: 'done'; report: string; durationMs: number }
  | { runId: string; type: 'error'; message: string }

/** Tools Claude Code offers a subagent; the native loop maps the same names. */
export const AGENT_TOOL_NAMES: { name: string; hint: string; readOnly: boolean }[] = [
  { name: 'Read', hint: 'Read files', readOnly: true },
  { name: 'Grep', hint: 'Search file contents', readOnly: true },
  { name: 'Glob', hint: 'Find files by pattern', readOnly: true },
  { name: 'LS', hint: 'List directories', readOnly: true },
  { name: 'Edit', hint: 'Edit files', readOnly: false },
  { name: 'Write', hint: 'Create and overwrite files', readOnly: false },
  { name: 'Bash', hint: 'Run any shell command', readOnly: false },
  { name: 'Bash(git diff:*)', hint: 'git diff only', readOnly: true },
  { name: 'Bash(git log:*)', hint: 'git log only', readOnly: true },
  { name: 'Bash(git show:*)', hint: 'git show only', readOnly: true },
  { name: 'Bash(git blame:*)', hint: 'git blame only', readOnly: true },
  { name: 'Bash(git status:*)', hint: 'git status only', readOnly: true },
  { name: 'WebFetch', hint: 'Fetch a URL', readOnly: true },
  { name: 'WebSearch', hint: 'Search the web', readOnly: true },
  { name: 'mcp__notes', hint: 'Session notes and todos of the workspace: list, add, update (always allowed)', readOnly: true },
  { name: 'mcp__slack', hint: "Slack through Sinfonie's sign-in: search across channels, DMs and threads; history; permalinks; post", readOnly: false },
  { name: 'mcp__jira', hint: "Jira through Sinfonie's sign-in: search and read issues, comment, transition", readOnly: false },
  { name: 'mcp__linear', hint: "Linear through Sinfonie's sign-in", readOnly: false },
  { name: 'mcp__gcp', hint: 'Google Cloud, read-only, over the local gcloud login', readOnly: true },
  { name: 'mcp__db', hint: "The space's databases, read-only unless a connection allows writes", readOnly: true }
]

export const DEFAULT_CREW: AgentSpec[] = [
  {
    id: 'explorer',
    name: 'explorer',
    description: 'Fast, cheap codebase exploration: find where something lives, how a function is used, which files a change touches. Read-only.',
    prompt: 'You explore code and report back. Answer the question precisely with file paths and line numbers, quoting the relevant snippets. Do not propose changes unless asked, and do not modify anything.',
    model: 'haiku',
    effort: 'low',
    tools: ['Read', 'Grep', 'Glob', 'LS', 'Bash(git log:*)', 'Bash(git diff:*)', 'Bash(git show:*)', 'Bash(git blame:*)'],
    maxTurns: 30,
    enabled: true,
    crew: true
  },
  {
    id: 'implementer',
    name: 'implementer',
    description: 'Implements a well-specified change inside one repository: the task must say which worktree, which files or area, and what done looks like.',
    prompt: 'You implement exactly the change described, inside the worktree you are given. Read the surrounding code first, keep the diff minimal and consistent with the codebase, run the relevant tests or type-check if they are cheap, and finish with a short summary of what you changed and anything the caller should double-check.',
    model: 'sonnet',
    effort: 'high',
    maxTurns: 80,
    enabled: true,
    crew: true
  },
  {
    id: 'tester',
    name: 'tester',
    description: 'Runs tests, linters and type-checks and reports failures with the exact error output. Does not fix anything.',
    prompt: 'Run the requested checks from the worktree you are given and report the results: which command, pass or fail, and the relevant error output trimmed to what matters. Do not edit files.',
    model: 'haiku',
    effort: 'medium',
    tools: ['Read', 'Grep', 'Glob', 'Bash'],
    maxTurns: 20,
    enabled: true,
    crew: true
  },
  {
    id: 'reviewer',
    name: 'reviewer',
    description: 'Careful review of a diff before it is committed: correctness, edge cases, security, tests. Read-only, thorough.',
    prompt: 'Review the change like a senior engineer who will be paged if it breaks. Read the diff and the surrounding code. Report findings ordered by severity with file and line, what is wrong, why it matters, and the fix. Say clearly whether it is safe to commit. Do not modify anything.',
    model: 'opus',
    effort: 'xhigh',
    tools: ['Read', 'Grep', 'Glob', 'LS', 'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(git show:*)'],
    maxTurns: 40,
    enabled: true,
    crew: true
  }
]

/** Extra archetypes offered by "New agent → From template", on top of the built-in crew. */
export const AGENT_TEMPLATES: AgentTemplate[] = [
  {
    name: 'docs-writer',
    icon: '📝',
    blurb: 'Writes and updates documentation from the code.',
    description: 'Writes or updates README, docs and inline comments for a change or a module, matching the existing tone. Reads the code first; edits only documentation files.',
    prompt: 'You write documentation. Read the code you are asked to document and any existing docs, then write clear, concise prose in the same style as the surrounding documentation. Keep examples runnable. Only edit documentation files (Markdown, doc comments); never change behaviour. Finish with the list of files you touched.',
    model: 'sonnet',
    effort: 'medium',
    tools: ['Read', 'Grep', 'Glob', 'LS', 'Edit', 'Write'],
    maxTurns: 40
  },
  {
    name: 'security-reviewer',
    icon: '🛡️',
    blurb: 'Audits a diff for security problems only.',
    description: 'Security-focused review of a diff or a module: injection, auth and authorization gaps, secrets, unsafe deserialization, SSRF, path traversal, dependency risks. Read-only.',
    prompt: 'You are a security reviewer. Read the diff and the code paths it touches. Report only security-relevant findings, ordered by severity, each with file and line, the attack scenario, and the fix. Say explicitly when you found nothing. Do not modify anything.',
    model: 'opus',
    effort: 'high',
    tools: ['Read', 'Grep', 'Glob', 'LS', 'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(git show:*)'],
    maxTurns: 40
  },
  {
    name: 'release-notes',
    icon: '🚀',
    blurb: 'Turns commits and PRs into release notes.',
    description: 'Drafts release notes or a changelog entry from the git history between two refs, grouped by area, in user-facing language. Read-only.',
    prompt: 'You write release notes. Use git log and git show between the refs you are given to understand what changed, then write notes for users, not developers: what is new, what changed, what was fixed, grouped by area, with breaking changes first. Skip internal refactors unless they matter to users. Do not modify files unless asked to write the notes into one.',
    model: 'sonnet',
    effort: 'medium',
    tools: ['Read', 'Grep', 'Glob', 'Bash(git log:*)', 'Bash(git show:*)', 'Bash(git diff:*)'],
    maxTurns: 30
  },
  {
    name: 'migration-checker',
    icon: '🗄️',
    blurb: 'Checks database migrations for safety.',
    description: 'Reviews database migrations for production safety: locking, backfills on large tables, missing indexes, irreversible steps, and mismatches with the ORM models. Read-only.',
    prompt: 'You review database migrations. For each migration in the diff, check: table locks and how long they hold; backfills that should be batched; new NOT NULL columns without defaults; missing or concurrent index creation; whether the down migration is safe; whether the models and the schema agree. Report findings with file, line and the safer alternative. Do not modify anything.',
    model: 'opus',
    effort: 'high',
    tools: ['Read', 'Grep', 'Glob', 'LS', 'Bash(git diff:*)'],
    maxTurns: 30
  },
  {
    name: 'debugger',
    icon: '🐛',
    blurb: 'Finds the root cause of a failure.',
    description: 'Given a failing test, stack trace or bug report, finds the root cause: reproduces it, narrows it down, and explains it with evidence. Proposes the fix but does not apply it.',
    prompt: 'You debug. Start from the failure you are given, reproduce it if you can, then narrow down the cause with targeted reads, greps and commands. Distinguish what you verified from what you suspect. Finish with the root cause, the evidence, and the minimal fix as a description or patch; do not apply it.',
    model: 'sonnet',
    effort: 'high',
    tools: ['Read', 'Grep', 'Glob', 'LS', 'Bash'],
    maxTurns: 60
  }
]

// ---- Engines and providers ----

/**
 * Which agent runtime drives a chat. `claude-code` is the Claude Agent SDK
 * (uses the Claude Code login, Claude models only). `native` is Sinfonie's own
 * tool loop on the AI SDK: any provider, any model, including local ones.
 */
export type Engine = 'claude-code' | 'native' | 'codex' | 'gemini' | 'grok'

/** Engines that run a vendor CLI agent over the Agent Client Protocol, with the vendor's own login. */
export const ACP_ENGINES: { id: Extract<Engine, 'codex' | 'gemini' | 'grok'>; label: string; vendor: string; loginHint: string }[] = [
  { id: 'codex', label: 'Codex (OpenAI)', vendor: 'OpenAI', loginHint: 'Sign in with your ChatGPT account (Plus, Pro, Team) or an OpenAI API key.' },
  { id: 'gemini', label: 'Gemini CLI (Google)', vendor: 'Google', loginHint: 'Google retired the personal Google-account login for the Gemini CLI (it points to Antigravity instead). Add a Gemini API key under Model providers → Google and the engine signs in with it.' },
  { id: 'grok', label: 'Grok Build (xAI)', vendor: 'xAI', loginHint: 'Sign in with your grok.com account (SuperGrok) in the Grok CLI.' }
]

/** Progress of a vendor sign-in running in the background for one account. */
export interface LoginProgress {
  accountId: string
  terminalId: string
  phase: 'starting' | 'browser' | 'success' | 'failed'
  /** The sign-in URL once the CLI printed it, for a "browser did not open" fallback. */
  url?: string
  message?: string
  /** The sign-in could not start because a tool is not installed (Node.js for npx, or the Grok CLI). */
  missing?: AgentPrereq
}

/** A tool a vendor agent needs on this Mac before it can start: Node.js (npx) or the Grok CLI. */
export type AgentPrereq = 'node' | 'grok'

export interface AcpProbe {
  engine: Engine
  installed: boolean
  agent?: string
  authMethods: { id: string; name: string; description?: string; terminal?: boolean }[]
  models: string[]
  currentModel?: string
  modes: string[]
  /** A session could be created, so the agent is usable as configured. */
  signedIn: boolean
  error?: string
  /** Set when the agent could not start because its tool is not installed. */
  missing?: AgentPrereq
}

export type ProviderKind = 'anthropic' | 'openai' | 'google' | 'deepseek' | 'openai-compatible' | 'ollama' | 'lmstudio'

export const PROVIDER_KINDS: { id: ProviderKind; label: string; baseUrl?: string; needsKey: boolean; hint: string }[] = [
  { id: 'anthropic', label: 'Anthropic', needsKey: true, hint: 'API key from console.anthropic.com. Independent of the Claude Code login.' },
  { id: 'openai', label: 'OpenAI', needsKey: true, hint: 'API key from platform.openai.com.' },
  { id: 'google', label: 'Google Gemini', needsKey: true, hint: 'API key from aistudio.google.com.' },
  { id: 'deepseek', label: 'DeepSeek', needsKey: true, hint: 'API key from platform.deepseek.com.' },
  { id: 'ollama', label: 'Ollama (local)', baseUrl: 'http://localhost:11434/v1', needsKey: false, hint: 'Models you pulled with `ollama pull`, e.g. Qwen or Llama.' },
  { id: 'lmstudio', label: 'LM Studio (local)', baseUrl: 'http://localhost:1234/v1', needsKey: false, hint: 'Models loaded in LM Studio with the local server on.' },
  { id: 'openai-compatible', label: 'OpenAI-compatible endpoint', needsKey: true, hint: 'OpenRouter, Groq, Mistral, Together, a vLLM box: any /v1 API.' }
]

export interface ProviderConfig {
  id: string
  kind: ProviderKind
  name: string
  baseUrl?: string
  /** An API key is stored (encrypted) for this provider. */
  hasKey: boolean
  /** Model ids last fetched from the provider, for the pickers. */
  models?: string[]
  modelsFetchedAt?: string
}

/** A model reference for the native engine: "<providerId>/<modelId>". */
export function parseModelRef(ref: string): { providerId: string; modelId: string } | null {
  if (typeof ref !== 'string') return null
  const i = ref.indexOf('/')
  if (i <= 0) return null
  return { providerId: ref.slice(0, i), modelId: ref.slice(i + 1) }
}

/**
 * Every model a crew member can run on, in one vocabulary:
 * - "sonnet" or "claude-opus-5": a Claude model through Claude Code and your Claude login;
 * - "<providerId>/<modelId>": an API-key provider from Model providers, through the native loop;
 * - "codex/<model>", "gemini/<model>", "grok/<model>": a vendor agent with its own login.
 */
export type ModelKind = 'claude' | 'provider' | 'agent'
export type AgentEngine = Extract<Engine, 'codex' | 'gemini' | 'grok'>
export const AGENT_ENGINES: AgentEngine[] = ['codex', 'gemini', 'grok']
export function classifyModel(ref: string): { kind: ModelKind; modelId: string; providerId?: string; engine?: AgentEngine } {
  const p = parseModelRef(ref)
  if (!p) return { kind: 'claude', modelId: ref }
  if ((AGENT_ENGINES as string[]).includes(p.providerId)) return { kind: 'agent', modelId: p.modelId, engine: p.providerId as AgentEngine }
  return { kind: 'provider', modelId: p.modelId, providerId: p.providerId }
}

/** Claude models Claude Code accepts, with list prices per million tokens (input / output). */
export const CLAUDE_MODELS: { id: string; label: string; alias?: boolean; price?: [number, number] }[] = [
  { id: 'fable', label: 'Claude Fable, most capable', alias: true, price: [10, 50] },
  { id: 'opus', label: 'Claude Opus', alias: true, price: [5, 25] },
  { id: 'sonnet', label: 'Claude Sonnet', alias: true, price: [2, 10] },
  { id: 'haiku', label: 'Claude Haiku, fastest and cheapest', alias: true, price: [1, 5] },
  { id: 'claude-fable-5-1', label: 'Claude Fable 5.1', price: [10, 50] },
  { id: 'claude-opus-5', label: 'Claude Opus 5', price: [5, 25] },
  { id: 'claude-opus-4-8', label: 'Claude Opus 4.8', price: [5, 25] },
  { id: 'claude-opus-4-7', label: 'Claude Opus 4.7', price: [5, 25] },
  { id: 'claude-opus-4-6', label: 'Claude Opus 4.6', price: [5, 25] },
  { id: 'claude-sonnet-5', label: 'Claude Sonnet 5', price: [2, 10] },
  { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', price: [3, 15] },
  { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', price: [1, 5] }
]

/** One model the user can pick, with where it comes from and whether it is usable right now. */
export interface ModelInventoryItem {
  ref: string
  kind: ModelKind
  /** "Claude (your Claude login)", the provider's name, or "Codex (ChatGPT login)". */
  source: string
  label: string
  /** "$2 / $10 per M tokens" when known; "subscription" for vendor agents. */
  price?: string
  available: boolean
  note?: string
}

export interface CrewSuggestion {
  orchestrator: { model: string; why: string }
  agents: { id: string; name: string; model: string; effort?: AgentSpec['effort']; why: string }[]
  notes?: string
}

/** A group of workspaces and repositories, e.g. "Personal", "Work", "Client". */
export interface Space {
  id: string
  name: string
  color: string
  createdAt: string
  /** Account used by default for workspaces created in this space. */
  claudeAccountId?: string
  /** The space's own Jira connection. Absent means "use the default one from Settings". */
  jira?: JiraSettings
  linear?: LinearSettings
  /** Google Cloud project for this space (overrides the app one). */
  gcp?: GcpSettings
  /** Sessions in this space get the read-only gcp_* tools when a project is set (default true). */
  exposeGcpMcp?: boolean
  /** Database connections for this space; passwords are in the keychain. */
  databases?: DbConnection[]
  /** This space's own Slack sign-in; falls back to the application's. */
  slack?: SlackConnection
  /** This space's on-call agent: its channels, context and limits. */
  oncall?: OnCallSettings
  /** GitHub users/orgs whose PRs the review cockpit lists for this space. Empty means "detect from the space's repos". */
  githubOwners?: string[]
  mcpServers?: McpServerSpec[]
  /** Hand Claude the Atlassian MCP using this space's Jira login. Default on when Jira is connected. */
  exposeJiraMcp?: boolean
  /** Expose the Linear MCP server (with this space's login) to sessions. Default on. */
  exposeLinearMcp?: boolean
  /** Ignore MCP servers from Claude Code's own config (claude.ai connectors, plugins, ~/.claude.json). Absent = app default. */
  strictMcp?: boolean
  /** Pre-library crew (moved into the agent library on first start; kept for older builds). */
  agents?: AgentSpec[]
  /** Give the orchestrator its crew at all. Default on. */
  useCrew?: boolean
  /** Library agents this space leaves out of its crew. */
  crewDisabled?: string[]
  /** Model overrides per agent id for this space. */
  crewModels?: Record<string, string>
  /** Budget mode: Sonnet orchestrator, low effort, two subagents, a per-turn spend cap. Absent = app default. */
  budgetMode?: boolean
  /** Overrides the app default; undefined inherits. */
  leanMode?: boolean
  /** Which runtime drives chats in this space. Absent = app default. */
  engine?: Engine
  /** Default for new workspaces: chat (SDK) or the CLI. */
  agentMode?: AgentMode
  /** Per-space overrides; absent means the app default from Settings. */
  model?: string
  permissionMode?: PermissionMode
  workspacesRoot?: string
  /** Extra hostnames (optionally with a path prefix) where every browser action asks first. */
  browserSensitiveOrigins?: string[]
  /** Set when this space follows a sinfonie.space.json shared with a team. */
  shared?: SharedSpaceLink
  /** The organisation this space belongs to; absent means personal. */
  orgId?: string
  /** Set when the space is shared inside its organisation and synced from the server. */
  orgSpace?: { id: string; version: number; syncedAt: string; updatedBy?: string; repos?: SharedRepo[]; pushError?: string }
  /** Shared apps that could not be downloaded on this Mac, one entry per app (org-spaces.ts resolve). Never shared. */
  cloneErrors?: RepoCloneError[]
  /** What guided-mode members of this space get: who reviews, how the assistant should behave, what it may do. */
  guided?: GuidedSpace
  /** Generated views of this space (Home pages, workspace tabs), shared with its team. */
  views?: ViewDef[]
  /** This space's own workspace statuses, on top of the built-in stages. Shared with its team. */
  workspaceStatuses?: WorkspaceStatusDef[]
  /** API explorer: saved requests and the staging/production base URLs. Shared; secrets stay per person. */
  apiCollection?: ApiSavedRequest[]
  apiEnvironments?: Partial<Record<ApiRemoteEnv, ApiEnvDef>>
  /** Team guardrails every agent (and Maestro) in this space follows. Travels with the shared definition. */
  rules?: TeamRules
  /** An admin lifted the daily spend limit on this Mac for one day (YYYY-MM-DD, UTC). Never shared. */
  rulesOverride?: { spendDay?: string }
  /** Claude Design: the design-system project this space's components sync to, and where they live (shared). */
  designSystem?: SpaceDesignSystem
}

/** Claude Design: where a space's component library lives and which claude.ai design-system project it syncs to. */
export interface SpaceDesignSystem {
  /** The claude.ai design-system project; absent means "create one" on the first sync. */
  projectId?: string
  projectName?: string
  repoId?: string
  /** The component library's folder inside that repository, e.g. packages/ui/src. */
  folder?: string
  lastSyncAt?: string
}

/** What a quick DesignSync check found: whether Claude Design is authorized here, and the projects it can write to. */
export interface DesignSystemProbe {
  authorized: boolean
  projects: { id: string; name: string }[]
  checkedAt: string
  error?: string
}

/** One exported artboard (image) or export (PDF) of a linked design, copied into the app's data folder. */
export interface DesignFile {
  id: string
  name: string
  kind: 'image' | 'pdf'
  mimeType: string
  path: string
  /** sinfonie-image:// URL for images, so the Design pane can show them. */
  url?: string
}

/** A design linked to a workspace: a Claude Design canvas link and/or exported artboards, plus what the agent learned. */
export interface DesignLink {
  id: string
  title: string
  url?: string
  linkedAt: string
  files: DesignFile[]
  /** Where each artboard maps (repo, route, component), written by the person or recorded by the agent. */
  notes?: string
  /** When "Build this design" last sent it to the agent. */
  sentAt?: string
}

/**
 * Team guardrails, set in Team → Guardrails and enforced in the agent permission layer of every engine
 * (src/main/services/team-rules.ts).
 */
export interface TeamRules {
  /** Repository names builders (guided mode) may not change: agents in guided tasks treat them as read-only. */
  builderReadOnly?: string[]
  /** Path globs, relative to each repository root, that no agent writes (e.g. "payments/", "**\/*.sql", ".env*"). */
  protectedPaths?: string[]
  /** Builders must send a task for review before it is opened as a PR or marked done; experts see a warning. */
  requireReview?: boolean
  /** Estimated agent spend per person per day in this space, in USD; new turns stop when it is reached. */
  dailySpendUsd?: number
  /** When an admin last saved these rules (the setup checklist's "guardrails reviewed"). */
  reviewedAt?: string
  /**
   * "Allow more today" for one member, given by an admin from the Team console. It travels with the rules through the
   * organisation sync and lifts the spend limit for that person for the rest of their local day in which it was given.
   */
  spendAllowances?: { userId: string; login?: string; grantedAt: string }[]
  /** Keep it mergeable may only propose in this space: no workspace here pushes or replies on GitHub on its own. */
  mergeAutonomy?: 'propose'
  /**
   * Keep it mergeable merges a watched pull request once it is approved, green and GitHub reports it clean, with the
   * repository's own merge method. Off unless an admin turns it on. Never bypasses branch protection.
   */
  autoMerge?: boolean
}

/** The tech lead's setup for guided-mode members of a space. Travels with the shared definition. */
export interface GuidedSpace {
  /** GitHub logins requested as reviewers on every pull request from a guided task. */
  reviewers?: string[]
  /** Appended to the assistant's system prompt for guided tasks: product vocabulary, what to avoid, where things live. */
  instructions?: string
  /** Overrides the shipped guardrail policy for guided tasks in this space. */
  guardrails?: GuardrailPolicy
  /** Slack channel (name or id) where a guided user's "Ask a teammate" message is posted. */
  askChannel?: string
}

/** What the assistant may and may not do in a guided task. A person never sees a permission prompt; this decides. */
export interface GuardrailPolicy {
  /** Extra shell-command prefixes to allow without asking (on top of the shipped safe set). */
  allow?: string[]
  /** Shell-command prefixes to always refuse, explained to the person in words. */
  deny?: string[]
  /** Branch names that must never be pushed to (on top of the repo's default branch). */
  protectedBranches?: string[]
}

// ---------- shared spaces ----------

/** Name of the definition file a team commits next to its code. */
export const SPACE_FILE = 'sinfonie.space.json'
export interface SharedSpaceLink {
  /** Absolute path of the definition file on this Mac. */
  file: string
  /** Hash of the file content last applied, to notice changes. */
  hash: string
  /** The repository the file lives in, when it was written from this app. */
  repoId?: string
  appliedAt: string
}
/** One repository in a shared space, identified by its remote rather than a local path. */
export interface SharedRepo {
  remote: string
  name: string
  defaultBranch: string
  /** Friendly name a guided user sees instead of the repo slug, e.g. "Shop". */
  displayName?: string
  /** One line telling the assistant what this app is, so it can pick the right apps for a task. */
  description?: string
}
/** The keys of a Space that are shared; everything about accounts, secrets and local paths stays personal. */
export type SharedSpaceSettings = Pick<Space, 'engine' | 'model' | 'permissionMode' | 'useCrew' | 'agents' | 'budgetMode' | 'leanMode' | 'strictMcp' | 'githubOwners' | 'browserSensitiveOrigins' | 'exposeGcpMcp' | 'exposeJiraMcp' | 'exposeLinearMcp' | 'guided' | 'views' | 'rules' | 'workspaceStatuses' | 'apiCollection' | 'apiEnvironments' | 'designSystem'> & {
  mcpServers?: McpServerSpec[]
  jira?: Pick<JiraSettings, 'siteUrl' | 'defaultJql'>
  linear?: Pick<LinearSettings, 'defaultQuery'>
  gcp?: Pick<GcpSettings, 'projectId' | 'region'>
  oncall?: Pick<OnCallSettings, 'enabled' | 'channels' | 'pollSeconds' | 'model' | 'maxTriagesPerHour' | 'context'>
}
export interface SpaceDefinition {
  /** Format version. */
  sinfonie: 1
  name: string
  color?: string
  /** Team that owns the definition; members join it under the Team plan. */
  orgId?: string
  updatedAt: string
  repos: SharedRepo[]
  settings: SharedSpaceSettings
}
/** What importing a definition would do, repo by repo. */
export interface SpaceImportPreview {
  file: string
  definition: SpaceDefinition
  /** An existing space already following this file, if any. */
  existingSpaceId?: string
  repos: { remote: string; name: string; defaultBranch: string; match?: { repoId: string; path: string; spaceId?: string } }[]
}
/** How to get each repository that is not on this Mac yet. */
export interface SpaceImportResolution {
  remote: string
  /** Use this existing checkout. */
  path?: string
  /** Clone into this parent folder. */
  cloneInto?: string
}

export const SPACE_COLORS = ['#7c9cff', '#60a5fa', '#22d3ee', '#2dd4bf', '#4ade80', '#a3e635', '#fbbf24', '#fb923c', '#f87171', '#f472b6', '#e879f9', '#a78bfa', '#c084fc', '#f5d0a9', '#94a3b8', '#e5e7eb']

export interface Repo {
  id: string
  name: string
  path: string
  spaceId?: string
  defaultBranch: string
  config: ConductorConfig | null
  addedAt: string
  /** Friendly name shown to guided users instead of the repo slug. From the shared definition, or set locally. */
  displayName?: string
  /** One line telling the assistant what this app is. From the shared definition, or set locally. */
  description?: string
}

export interface WorkspaceRepo {
  repoId: string
  repoName: string
  worktreePath: string
  branch: string
  baseBranch: string
}

export type WorkspaceStatus = 'creating' | 'ready' | 'error' | 'archiving' | 'archived'

/** Where the work is, as the user sees it. Distinct from `status`, which is the app's own lifecycle. */
/** The stages Sinfonie itself moves workspaces through (a PR opens: in review; it merges: done). */
export type BuiltinStage = 'todo' | 'in-progress' | 'on-hold' | 'in-review' | 'done'
/** A built-in stage, or one of the user's own statuses ("custom:<slug>"). */
export type WorkspaceStage = BuiltinStage | `custom:${string}`

export const WORKSPACE_STAGES: { id: BuiltinStage; label: string }[] = [
  { id: 'todo', label: 'To do' },
  { id: 'in-progress', label: 'In progress' },
  { id: 'on-hold', label: 'On hold' },
  { id: 'in-review', label: 'In review' },
  { id: 'done', label: 'Done' }
]

/**
 * A status the user added (feedback #62: "In verification"). It sits right after a built-in stage,
 * on the board and in pickers, and ranks just after it, so automation never pulls a workspace back
 * past it (a PR opening does not move "In verification" back to "In review").
 */
export interface WorkspaceStatusDef {
  id: `custom:${string}`
  label: string
  /** Tailwind text class: text-accent, text-warn, text-ok, text-danger, text-muted. */
  tone?: string
  after: BuiltinStage
}
export interface StageInfo {
  id: WorkspaceStage
  label: string
  tone?: string
  builtin: boolean
  /** The built-in stage it belongs to (itself for a built-in). */
  anchor: BuiltinStage
}
export const isCustomStage = (s: string | undefined): s is `custom:${string}` => typeof s === 'string' && s.startsWith('custom:')
export const isBuiltinStage = (s: string | undefined): s is BuiltinStage => WORKSPACE_STAGES.some((b) => b.id === s)

/** Every stage in board order: each built-in followed by the user's statuses placed after it. */
export function workspaceStages(custom: WorkspaceStatusDef[] | undefined): StageInfo[] {
  const out: StageInfo[] = []
  for (const b of WORKSPACE_STAGES) {
    out.push({ id: b.id, label: b.label, builtin: true, anchor: b.id })
    for (const c of custom ?? []) if (c.after === b.id) out.push({ id: c.id, label: c.label, tone: c.tone, builtin: false, anchor: b.id })
  }
  return out
}

/** The user's statuses for a space (its own, shared with the team), or the app-wide ones outside a space. */
export function statusesFor(spaceId: string | undefined, data: { settings: Pick<Settings, 'workspaceStatuses'>; spaces: Pick<Space, 'id' | 'workspaceStatuses'>[] }): WorkspaceStatusDef[] {
  const space = spaceId ? data.spaces.find((s) => s.id === spaceId) : undefined
  return (space ? space.workspaceStatuses : data.settings.workspaceStatuses) ?? []
}

/** The built-in a stage belongs to. A custom status that no longer exists falls back to In progress. */
export function anchorOf(stage: WorkspaceStage | undefined, custom: WorkspaceStatusDef[] | undefined): BuiltinStage {
  if (isBuiltinStage(stage)) return stage
  return custom?.find((c) => c.id === stage)?.after ?? 'in-progress'
}

const STAGE_RANK: Record<BuiltinStage, number> = { todo: 0, 'on-hold': 1, 'in-progress': 2, 'in-review': 3, done: 4 }
/** How far along a stage is, for automatic moves that must only go forward. Custom statuses rank just after their anchor. */
export function stageRank(stage: WorkspaceStage | undefined, custom: WorkspaceStatusDef[] | undefined): number {
  return isBuiltinStage(stage) ? STAGE_RANK[stage] : STAGE_RANK[anchorOf(stage, custom)] + 0.5
}

/** Pre-flight for archive/delete: what would be lost. */
export interface RepoSafety {
  repoId: string
  repoName: string
  uncommitted: number
  unpushed: number
  hasUpstream: boolean
  error?: string
}

/**
 * Keep it mergeable (feedback #50): Sinfonie watches the workspace's pull requests and, when something
 * changes that needs doing (a check fails, a reviewer comments, the branch conflicts), proposes a fix
 * the person starts with one click. Phase 1 only proposes: nothing is pushed or posted on its own.
 */
export interface MergeWatch {
  on: boolean
  since: string
  checkedAt?: string
  lastError?: string
  /** What was true at the last look, per repository, so only changes become proposals. */
  seen?: Record<string, { pr: number; failing: string[]; threads: string[]; conflict: boolean; ready: boolean; behind?: boolean; /** The PR head auto-merge was last tried on, so a refusal is not retried every few minutes. */ autoMergeTried?: string }>
  proposals?: MergeProposal[]
  /** How the branch takes in its base: a merge commit (default, never needs a force-push) or a local rebase. */
  style?: 'merge' | 'rebase'
  /**
   * Phase 3. Propose (default): every fix waits for a click. Act: the same actions run on their own, within the
   * limits (MERGE_ACT_LIMITS), and what left the Mac is listed in the trail. Guided mode and a team rule
   * (TeamRules.mergeAutonomy) keep a workspace on Propose whatever this says.
   */
  autonomy?: MergeAutonomy
  /** Act rounds started on the person's local day, for the rounds-per-day limit. */
  rounds?: { day: string; count: number }
  /** Act rounds spent on the same failure (a check name, a thread id, "conflict"), per PR; two rounds and it stops. */
  attempts?: Record<string, number>
  /** What Sinfonie did on its own on these pull requests, newest last; capped. */
  trail?: MergeTrailEntry[]
}
export type MergeAutonomy = 'propose' | 'act'
/** Act mode's limits (the plan's Guardrails): rounds per day per workspace, and the per-round tool cap Budget mode uses. */
export const MERGE_ACT_LIMITS = { roundsPerDay: 3, sameFailureRounds: 2 } as const
/** One line of the trail: what Act mode or auto-merge did, in expert words (the guided lens maps the kind). */
export interface MergeTrailEntry {
  id: string
  at: string
  repoId: string
  repoName: string
  pr: number
  prUrl: string
  kind: 'ci' | 'review' | 'conflict' | 'behind' | 'merged' | 'stopped'
  text: string
  costUsd?: number
}
export interface MergeProposal {
  id: string
  repoId: string
  repoName: string
  pr: number
  prUrl: string
  kind: 'ci' | 'review' | 'conflict' | 'ready' | 'behind'
  /** One sentence: what happened. */
  title: string
  /** What the agent is asked to do when the person accepts; absent for "ready" and "behind" (Sinfonie does those). */
  prompt?: string
  createdAt: string
  /** The PR's base branch, for updating or merging it in. */
  baseRefName?: string
  /** Who opened the pull request (GitHub login): Act mode and auto-merge only touch the person's own. */
  author?: string
  /** What this is about, for the same-failure limit: check names (ci), thread ids (review). */
  subjects?: string[]
  /** The unresolved threads a review proposal covers, so Act mode can reply on them by id. */
  threads?: { id: string; url: string }[]
  /** A merge or rebase of the base that stopped on conflicts in the worktree, waiting for the agent or an abort. */
  inProgress?: { op: 'merge' | 'rebase'; files: string[]; startedAt: string; /** HEAD before it started: back there means it was aborted. */ head?: string }
  /** The merge Sinfonie started was finished in the worktree; the pull request updates when the person pushes. */
  resolvedLocally?: boolean
  /** Act mode is on this one now: the agent's round, then the push and replies. No buttons until it is done. */
  acting?: { startedAt: string }
  /** Act mode left this one for the person, and why (a limit, a rule, not their PR). */
  heldBack?: string
}

/** What happened when Sinfonie brought a PR's base branch into its worktree or updated it on GitHub. */
export interface MergeUpdateResult {
  outcome: 'updated-on-github' | 'merged' | 'rebased' | 'conflicts' | 'up-to-date'
  /** One or two sentences for the person, including what to do next (push). */
  message: string
  /** On conflicts: the prompt that hands them to the workspace's agent. */
  prompt?: string
  files?: string[]
}

export interface Workspace {
  id: string
  name: string
  slug: string
  rootPath: string
  repos: WorkspaceRepo[]
  primaryRepoId: string
  port: number
  status: WorkspaceStatus
  error?: string
  /** The error is an archive that could not finish (after a quit mid-archive): the way out is Finish archiving, never Retry setup. */
  archiveFailed?: boolean
  createdAt: string
  archivedAt?: string
  /** Claude Code session id, so the chat can be resumed across app restarts. */
  sessionId?: string
  lastMessageAt?: string
  /** Per-workspace override of the settings default; changed live from the chat. */
  permissionMode?: PermissionMode
  jira?: WorkspaceJira
  linear?: WorkspaceLinear
  linearStatus?: string
  linearStatusAt?: string
  /** Engine override for this workspace (set when the user continued elsewhere after a rate limit). */
  engine?: Engine
  /** How the agent is driven in this workspace: the chat (SDK) or the vendor's CLI in a terminal. Absent = the space default, then chat. */
  agentMode?: AgentMode
  /** Cost profile for this workspace only; undefined inherits the space, then the app. */
  costMode?: CostMode
  stage: WorkspaceStage
  /** Keep it mergeable: watch this workspace's PRs and propose fixes. */
  mergeWatch?: MergeWatch
  /** Position in the sidebar's manual order; unset sorts last. */
  order?: number
  labelIds?: string[]
  spaceId?: string
  claudeAccountId?: string
  /** Last known status of the linked Jira ticket, refreshed when the workspace is opened. */
  jiraStatus?: string
  jiraStatusAt?: string
  /** When a pull request was first opened from this workspace (Send for review or Open PR): the team's review gate. */
  reviewRequestedAt?: string
  /** Claude Design: designs linked to this workspace (canvas links and exported artboards). */
  designs?: DesignLink[]
}

/** Same modes as the Claude Code CLI (Shift+Tab cycles them there and here). */
export type AppMode = 'guided' | 'expert'

export type PermissionMode = 'default' | 'acceptEdits' | 'plan' | 'auto' | 'bypassPermissions'

export const PERMISSION_MODES: { id: PermissionMode; label: string; hint: string }[] = [
  { id: 'default', label: 'Ask', hint: 'Prompts before risky tools' },
  { id: 'acceptEdits', label: 'Accept edits', hint: 'Auto-approves file edits, asks for the rest' },
  { id: 'plan', label: 'Plan', hint: 'Read-only: explores and plans, no changes' },
  { id: 'auto', label: 'Auto', hint: 'Routine actions run without asking; risky ones still ask or are refused' },
  { id: 'bypassPermissions', label: 'Bypass', hint: 'Never asks. Use with care' }
]

export interface JiraSettings {
  /** OAuth through Atlassian's MCP server: the preferred path. */
  connected: boolean
  connectedAt?: string
  siteName?: string
  /** Site URL: filled in by OAuth, or typed for the API-token fallback. */
  siteUrl: string
  email: string
  /** Set when an API token is stored (encrypted) in the store. */
  hasToken: boolean
  /** JQL used for the default list in the New workspace dialog. */
  defaultJql: string
}

/** Who issues the login: each vendor has its own coding agent CLI with its own credentials. */
export type Vendor = 'anthropic' | 'openai' | 'google' | 'xai'

export const VENDORS: { id: Vendor; label: string; agent: string; engine: Engine; hint: string; envVar: string }[] = [
  { id: 'anthropic', label: 'Anthropic', agent: 'Claude Code', engine: 'claude-code', hint: 'Claude Pro / Max login, or an API key, through the Claude Code CLI.', envVar: 'CLAUDE_CONFIG_DIR' },
  { id: 'openai', label: 'OpenAI', agent: 'Codex', engine: 'codex', hint: 'ChatGPT Plus / Pro / Team login, or an API key, through the Codex CLI.', envVar: 'CODEX_HOME' },
  { id: 'google', label: 'Google', agent: 'Gemini CLI', engine: 'gemini', hint: 'Google retired the personal Google login for the Gemini CLI; it signs in with the Gemini API key from Model providers.', envVar: 'HOME' },
  { id: 'xai', label: 'xAI', agent: 'Grok Build', engine: 'grok', hint: 'grok.com (SuperGrok) login through the Grok CLI.', envVar: 'HOME' }
]

/**
 * A login for one vendor's agent. Each account is a separate config folder for
 * that CLI, which is how they keep independent credentials. `configDir: null`
 * is the user's normal login (~/.claude, ~/.codex, …).
 */
export interface ClaudeAccount {
  id: string
  name: string
  /** Absent on records from before multi-vendor accounts: treated as anthropic. */
  vendor?: Vendor
  configDir: string | null
  loggedIn?: boolean
  detail?: string
  /** Why the last check could not sign in: the agent's tool is not installed on this Mac. */
  missing?: AgentPrereq
  checkedAt?: string
}

/** How hard Sinfonie leans on the Mac. Missing fields fall back to DEFAULT_RESOURCES in main. */
export interface ResourceSettings {
  /** off: measure only. warn: notices only. enforce: refuse and stop subagents under pressure. */
  governor?: 'off' | 'warn' | 'enforce'
  /** Subagents one session may run at once; further delegations are refused with an explanation. */
  maxSubagentsPerSession?: number
  /** Sessions that may be generating at once app-wide; further messages wait for a slot. */
  maxActiveSessions?: number
  /** Share of RAM Sinfonie's whole process tree may use before pressure counts as warn (80%) and critical (100%). */
  memoryBudgetPct?: number
  /** Under critical pressure, stop the newest subagent each tick until it eases. */
  stopSubagentsOnCritical?: boolean
}
export type PressureLevel = 'normal' | 'warn' | 'critical'
export interface ResourceTask {
  taskId: string
  toolUseId?: string
  description: string
  startedAt: string
}
export interface ResourceSession {
  workspaceId: string
  /** Bytes of resident memory across the agent process and everything it spawned. */
  rss: number
  terminalsRss: number
  procs: number
  tasks: ResourceTask[]
  busy: boolean
}
/** An HTTP endpoint found in a workspace's code (feedback #42, API explorer). */
export interface ApiEndpoint {
  id: string
  /** GET, POST, …; ANY when the code does not say (a Next.js pages API route). */
  method: string
  /** As the service serves it, with :params. */
  path: string
  source: 'openapi' | 'running' | 'nestjs' | 'nextjs' | 'fastapi' | 'express'
  repoId: string
  repoName: string
  /** The package (folder with its own package.json or pyproject) inside the repo, for monorepos; '' at the root. */
  service: string
  /** Absolute path of the file that defines it, when found in code. */
  file?: string
  line?: number
  summary?: string
  /** Controller, OpenAPI tag or route folder: how the list groups it. */
  group?: string
  params?: string[]
  hasBody?: boolean
}
export interface ApiDiscovery {
  endpoints: ApiEndpoint[]
  repos: { repoId: string; repoName: string; sources: ApiEndpoint['source'][]; specFiles: string[]; runningDoc?: string; error?: string }[]
  scannedAt: string
  /** The workspace's port, for "this workspace" requests and curl examples. */
  port: number
}

/** Where a request goes. Phase 2: only this Mac (the workspace's app, or another local port). */
export type ApiEnv = 'workspace' | 'local' | 'staging' | 'production'
/** Environments off this Mac: every request to them is shown in full and confirmed first. */
export type ApiRemoteEnv = 'staging' | 'production'
export const API_REMOTE_ENVS: ApiRemoteEnv[] = ['staging', 'production']
/** How requests are signed. The secret itself (token, password, key) lives in the encrypted secrets. */
export interface ApiAuth {
  kind: 'none' | 'bearer' | 'basic' | 'header'
  /** basic: the user name; header: the header name (e.g. x-api-key). */
  name?: string
}
export interface ApiSettings {
  env: ApiEnv
  /** The "Local" environment's base URL, e.g. http://localhost:3001. */
  localBase?: string
  auth: ApiAuth
  /** Whether a secret is stored for the auth (never sent to the renderer). */
  hasSecret?: boolean
}
/** A space's staging or production API: shared with the team. The auth secret stays per person in the encrypted secrets. */
export interface ApiEnvDef {
  baseUrl: string
  auth: ApiAuth
}
/** A request saved to the space's collection, shared with its team. Never carries a secret. */
export interface ApiSavedRequest {
  id: string
  name: string
  folder?: string
  request: Omit<ApiRequest, 'confirmed'>
  updatedAt: string
}
export interface ApiRequest {
  method: string
  /** Path and query, e.g. /v1/orders/12?expand=items. */
  path: string
  headers: [string, string][]
  body?: string
  env: ApiEnv
  endpointId?: string
  /** Set only after the person confirmed the full request; main refuses a request off this Mac without it. */
  confirmed?: boolean
}
/** Exactly what a request will send, for the confirm step: auth values masked. */
export interface ApiPreview {
  method: string
  url: string
  headers: [string, string][]
  body?: string
  /** Leaves this Mac: needs the person's confirmation. */
  remote: boolean
}
export interface ApiResponse {
  url: string
  status: number
  statusText: string
  headers: [string, string][]
  body: string
  /** The body shown is cut at 2 MB. */
  truncated: boolean
  bytes: number
  ms: number
}
export interface ApiHistoryEntry {
  id: string
  at: string
  request: ApiRequest
  url: string
  status?: number
  ms?: number
  error?: string
  /** Sent by the workspace's agent through its api_request tool, not from the pane. */
  by?: 'agent'
}
export interface ApiState {
  settings: ApiSettings
  history: ApiHistoryEntry[]
  bases: Record<ApiEnv, string | null>
  /** The space's staging and production definitions, with whether this person stored a secret for each. */
  envs: Partial<Record<ApiRemoteEnv, ApiEnvDef & { hasSecret: boolean }>>
  /** The space's saved requests (the app's own when the workspace has no space). */
  saved: ApiSavedRequest[]
}

/** Something Sinfonie is doing right now, or will do soon, for the Running list (feedback #65). */
export interface Job {
  id: string
  kind: 'agent-turn' | 'cli' | 'agent-task' | 'queued' | 'agent-run' | 'scheduled' | 'review' | 'triage' | 'fix-pr' | 'script' | 'maestro' | 'command' | 'terminal'
  state: 'running' | 'queued' | 'scheduled'
  title: string
  /** One line about what it is doing or what it is for. */
  detail?: string
  workspaceId?: string
  spaceId?: string
  agentId?: string
  reviewKey?: string
  incidentId?: string
  conversationId?: string
  startedAt?: string
  nextAt?: string
  /** Memory of the process tree behind it, when Sinfonie can attribute it. */
  rss?: number
  stoppable: boolean
}
/** A job of these kinds still running after this long is "unusually long": the brief says so and a desktop notification goes out once. */
export const LONG_JOB_MS = 20 * 60_000
export const LONG_JOB_KINDS: Job['kind'][] = ['agent-turn', 'agent-task', 'agent-run', 'review', 'triage', 'fix-pr']
/** The Running rows the guided lens shows: the person's own tasks and Maestro, never scripts, tools or terminals. */
export const GUIDED_JOB_KINDS: Job['kind'][] = ['agent-turn', 'queued', 'maestro', 'review']
/** Running longer than LONG_JOB_MS, of a kind where that is worth a look. */
export const isLongJob = (j: Job, now = Date.now()): boolean => j.state === 'running' && LONG_JOB_KINDS.includes(j.kind) && !!j.startedAt && now - new Date(j.startedAt).getTime() >= LONG_JOB_MS

export interface ResourceSnapshot {
  at: string
  /**
   * What the governor acts on: Sinfonie's own level against its budget, raised to critical when macOS
   * reports critical pressure. macOS's routine "warn" alone does not raise it: other apps cause it and
   * holding back Sinfonie's subagents does not relieve it.
   */
  level: PressureLevel
  /** Sinfonie's process tree against its budget only: warn at 80%, critical over 100%. */
  appLevel: PressureLevel
  /** What the macOS kernel reports, independent of Sinfonie's own budget. */
  osPressure: PressureLevel
  /** The largest apps outside Sinfonie, for "close something to free memory". */
  topOthers: { name: string; rss: number }[]
  /** The whole Mac, as Activity Monitor counts it (Memory Used = apps + wired + compressed). Null when vm_stat is unavailable. */
  mac: { used: number; apps: number; wired: number; compressed: number; cached: number } | null
  totalMem: number
  budget: number
  /** Everything under the Sinfonie process, renderer included. */
  appRss: number
  swapUsed: number
  sessions: ResourceSession[]
  terminalsRss: number
  otherRss: number
  /** Workspaces whose message is waiting for a free session slot. */
  waiting: string[]
}

export interface Settings {
  workspacesRoot: string
  basePort: number
  model: string
  permissionMode: PermissionMode
  jira: JiraSettings
  linear?: LinearSettings
  /** App-wide Google Cloud project; spaces can override. */
  gcp?: GcpSettings
  /** Accounts for every vendor (the name predates multi-vendor support). */
  claudeAccounts: ClaudeAccount[]
  /** Default Anthropic account. */
  defaultClaudeAccountId: string
  /** Default account per other vendor. */
  defaultAccounts?: Partial<Record<Vendor, string>>
  /** MCP servers available in every space. */
  mcpServers?: McpServerSpec[]
  /** Default for spaces: only use MCP servers configured in Sinfonie. */
  strictMcp?: boolean
  /** Pre-library crew (moved into the agent library on first start; kept for older builds). */
  agents: AgentSpec[]
  /** Set once settings.agents and every space's agents were copied into the library. */
  agentLibraryMigratedAt?: string
  /** Default engine for spaces without their own. */
  engine?: Engine
  /** Model providers for the native engine. */
  providers?: ProviderConfig[]
  /** Default native-engine model, as "<providerId>/<modelId>". */
  nativeModel?: string
  /** Default model per vendor agent engine, from that agent's own list. */
  codexModel?: string
  geminiModel?: string
  grokModel?: string
  /** Send anonymised crash reports (error message, stack, version, OS) to sinfonie.dev. Default on. */
  crashReports?: boolean
  /** Download new releases as soon as they are found (default true); the banner then only asks when to restart. */
  autoDownloadUpdates?: boolean
  /** Send an anonymous daily usage ping (random install id, version, OS, engines, counts). Default on. */
  usageStats?: boolean
  /** Random id for the usage ping; never tied to an account. */
  installId?: string
  installFirstSeen?: string
  /**
   * How the app presents itself. Guided mode is for people who build with AI without writing code: tasks
   * instead of workspaces, two tabs, no commands, plain words. Unset means expert; an organisation can set the
   * default for members on their first sign-in.
   */
  mode?: AppMode
  /** Light or dark, or follow macOS. Unset: light in guided mode, dark in expert mode. */
  theme?: 'system' | 'light' | 'dark'
  /** First-run setup, tour and getting-started checklist state. */
  onboarding?: { setupDoneAt?: string; tourDoneAt?: string; checklistDismissedAt?: string }
  maestro?: MaestroSettings
  /** Desktop notification when a turn finishes while the app is in the background. Off until the user opts in under Preferences. */
  desktopNotifications?: boolean
  /** Two or three short suggested replies after the agent finishes a turn (one small model call on the Claude login). On unless set to false. */
  replySuggestions?: boolean
  /** The user's own todo statuses, shown as board columns between In progress and Done. */
  noteStatuses?: NoteStatusDef[]
  resources?: ResourceSettings
  /** Expose browser_evaluate (arbitrary JavaScript in pages) to agents. Off by default. */
  browserEvaluate?: boolean
  slack?: SlackConnection
  oncall?: OnCallSettings
  usage?: UsageSettings
  /** Budget mode default for spaces that do not set their own. */
  budgetMode?: boolean
  /** Lean mode: one Sonnet agent, no crew, trimmed tools and context, a tool-call cap per turn. Beats budget mode. */
  leanMode?: boolean
  /** Per-turn spend cap in budget mode, USD at list price. */
  turnBudgetUsd?: number
  /** Sinfonie account and plan, as last confirmed by sinfonie.dev. The session token itself lives in secrets. */
  cloud?: CloudState
  /** Inline suggestions in the Files editor: on/off and the "<providerId>/<modelId>" that writes them. */
  completions?: CompletionSettings
  /** Organisation spaces this Mac stopped syncing; the sync leaves them alone until shared again. */
  ignoredOrgSpaces?: string[]
  /** The phone companion: pairing state and what to be notified about. The pairing key lives in secrets. */
  remote?: RemoteSettings
  /** The user's own generated views (Home pages, workspace tabs), for every space. */
  views?: ViewDef[]
  /** Workspace statuses for workspaces outside a space (each space keeps its own). */
  workspaceStatuses?: WorkspaceStatusDef[]
  /** API explorer collection and environments for workspaces outside a space. */
  apiCollection?: ApiSavedRequest[]
  apiEnvironments?: Partial<Record<ApiRemoteEnv, ApiEnvDef>>
  /** Space views this user replaced with a personal copy or hid: space view id -> 'hidden' or the personal view id. */
  viewOverrides?: Record<string, string>
}

// ---------- phone companion ----------

export interface RemoteSettings {
  pairedAt?: string
  /** Push to the phone only after this many minutes without input on the Mac. Default 1. */
  awayMinutes?: number
  notifyPrompts?: boolean
  notifyFinished?: boolean
  notifyErrors?: boolean
}
/** A Chromium browser whose saved logins can be imported into a space's in-app browser. */
export interface LoginBrowser {
  id: 'chrome' | 'arc' | 'brave' | 'edge'
  name: string
  /** Installed on this Mac with cookies to import. */
  available: boolean
}
/** A paired device as the Mac knows it, from the identity the device reports when it connects. */
export interface RemoteDevice {
  id: string
  name: string
  platform: 'ios' | 'android' | 'web'
  model?: string
  /** ISO time the device was last heard from; used to show online/offline. */
  lastSeen: string
}
export interface RemoteStatus {
  paired: boolean
  connected: boolean
  phones: number
  relay: string
  pairedAt?: string
  lastError?: string
  /** Devices that have identified themselves this session, newest activity first. */
  devices: RemoteDevice[]
}
/** What the phone shows in its workspace list. */
export interface RemoteWorkspace {
  id: string
  name: string
  space?: { name: string; color: string }
  /** A built-in stage: a custom status travels as the stage it sits after (the phone knows only these). */
  stage: BuiltinStage
  /** The custom status's own name, when the workspace is in one. */
  stageLabel?: string
  status: WorkspaceStatus
  busy: boolean
  needsInput: boolean
  /** The agent replied and it is the user's move: last item is the assistant's, nothing running, no open prompt. */
  awaitingReply: boolean
  lastMessageAt?: string
  lastText?: string
}
export type RemotePrompt = { kind: 'permission'; request: PermissionRequest } | { kind: 'question'; request: QuestionRequest }
/** A space the phone can start a new conversation in. */
export interface RemoteSpace {
  id: string
  name: string
  color: string
  repoCount: number
}
/** A pull request the person is asked to review, for the phone's review list. */
export interface RemoteReviewPr {
  nameWithOwner: string
  number: number
  title: string
  author: string
  url: string
  updatedAt: string
  isDraft: boolean
  /** The space of the registered repo whose origin matches, when Sinfonie knows it. */
  space?: { name: string; color: string }
}
/** One drafted on-call reply, shaped for the phone. */
export interface RemoteIncidentProposal {
  id: string
  text: string
  status: 'proposed' | 'sent' | 'dismissed'
}
/** One message in an incident's Slack thread, shaped for the phone. */
export interface RemoteIncidentMessage {
  user: string
  text: string
  at: string
}
/** An on-call incident, shaped for the phone's on-call list and detail. */
export interface RemoteIncident {
  id: string
  space?: { name: string; color: string }
  channelName: string
  kind: 'support' | 'alerts'
  title: string
  status: IncidentStatus
  severity?: Severity
  permalink?: string
  occurrences?: number
  /** The triage decided a person is needed. */
  needsHuman: boolean
  costUsd: number
  createdAt: string
  updatedAt: string
  report?: TriageReport
  fix?: IncidentFix
  proposals: RemoteIncidentProposal[]
  messages: RemoteIncidentMessage[]
  notes: { at: string; role: string; text: string }[]
}
/** Desktop → phone, inside the encrypted envelope. */
/** Short replies the person might send next, offered as one-tap chips on the desktop chat and the phone. */
export interface ReplySuggestions {
  workspaceId: string
  /** The assistant message they answer; the chips are stale once the transcript moves past it. */
  itemId: string
  replies: string[]
}

/** One Running row (feedback #65) shaped for the phone: no pids, memory in MB, the long flag already decided, guided words already applied. */
export interface RemoteJob {
  id: string
  kind: Job['kind']
  state: Job['state']
  title: string
  detail?: string
  workspaceId?: string
  /** The workspace's name, for a row whose title is not the workspace itself (a subagent, a command). */
  workspaceLabel?: string
  spaceId?: string
  space?: { name: string; color: string }
  startedAt?: string
  nextAt?: string
  /** Running longer than LONG_JOB_MS, of a kind where that is worth a look. */
  long: boolean
  memoryMb?: number
  stoppable: boolean
}

export type RemoteToPhone =
  | { type: 'suggestions'; workspaceId: string; itemId: string; replies: string[] }
  | { type: 'running'; items: RemoteJob[]; guided: boolean }
  | { type: 'notice'; message: string }
  | { type: 'hello'; host: string; version: string }
  | { type: 'workspaces'; items: RemoteWorkspace[] }
  | { type: 'spaces'; items: RemoteSpace[] }
  | { type: 'created'; workspaceId: string }
  | { type: 'reviews'; items: RemoteReviewPr[] }
  | { type: 'oncall'; items: RemoteIncident[]; running: boolean }
  | { type: 'transcript'; workspaceId: string; items: ChatItem[]; hasMore: boolean }
  | { type: 'history'; workspaceId: string; items: ChatItem[]; hasMore: boolean }
  | { type: 'item'; workspaceId: string; item: ChatItem }
  | { type: 'busy'; workspaceId: string; busy: boolean }
  | { type: 'notifClear'; workspaceId: string }
  | { type: 'prompts'; items: RemotePrompt[] }
  | { type: 'prompt'; prompt: RemotePrompt }
  | { type: 'prompt:resolved'; requestId: string }
  | { type: 'error'; workspaceId?: string; message: string }
/** Phone → desktop, inside the encrypted envelope. */
export type RemoteFromPhone =
  | { type: 'sync' }
  | { type: 'device'; id: string; name: string; platform: 'ios' | 'android' | 'web'; model?: string }
  | { type: 'subscribe'; workspaceId: string }
  | { type: 'unsubscribe'; workspaceId: string }
  | { type: 'history'; workspaceId: string; beforeId: string }
  | { type: 'send'; workspaceId: string; text: string }
  | { type: 'interrupt'; workspaceId: string }
  | { type: 'create'; spaceId?: string; name?: string; text: string }
  | { type: 'reviews' }
  | { type: 'oncall' }
  | { type: 'oncall:setStatus'; id: string; status: IncidentStatus }
  | { type: 'oncall:setSeverity'; id: string; severity: Severity }
  | { type: 'oncall:approve'; id: string; proposalId: string }
  | { type: 'oncall:dismissProposal'; id: string; proposalId: string }
  | { type: 'running' }
  | { type: 'running:stop'; id: string }
  | { type: 'permission'; requestId: string; decision: PermissionResponse['decision'] }
  | { type: 'question'; requestId: string; answers: Record<string, string>; response?: string }

export interface CompletionSettings {
  enabled: boolean
  model?: string
}
export interface CompletionRequest {
  workspaceId: string
  path: string
  language?: string
  prefix: string
  suffix: string
}

// ---------- plans ----------

export type Plan = 'free' | 'pro' | 'team'
export const PLAN_LABELS: Record<Plan, string> = { free: 'Free', pro: 'Pro', team: 'Team' }
/** null means unlimited. */
export interface PlanLimits {
  spaces: number | null
  reposPerSpace: number | null
  accountsPerVendor: number | null
}
export const PLAN_LIMITS: Record<Plan, PlanLimits> = {
  free: { spaces: 1, reposPerSpace: 2, accountsPerVendor: 1 },
  pro: { spaces: null, reposPerSpace: null, accountsPerVendor: null },
  team: { spaces: null, reposPerSpace: null, accountsPerVendor: null }
}
export type PlanFeature = 'crew' | 'reviewCockpit' | 'jira' | 'linear' | 'oncall' | 'sharedSpaces'
export const PLAN_FEATURES: Record<Plan, PlanFeature[]> = {
  free: [],
  pro: ['crew', 'reviewCockpit', 'jira', 'linear', 'oncall'],
  team: ['crew', 'reviewCockpit', 'jira', 'linear', 'oncall', 'sharedSpaces']
}
/**
 * The billing kill switch. While it is false nothing is gated and the Plan page sells nothing, whatever
 * the server answers; flip it to true (and set PLANS_ENFORCED on sinfonie.dev) the day plans go on sale.
 */
export const BILLING_ENABLED: boolean = false
export type BillingPeriod = 'month' | 'year'

export interface CloudUser {
  id: string
  login: string
  name?: string
  email?: string
  avatarUrl?: string
}
export interface CloudOrg {
  id: string
  name: string
  slug?: string
  role: 'admin' | 'member'
  plan: Plan
  seats: number
  /** How members start on their first sign-in; their own setting wins afterwards. */
  defaultMode?: AppMode
}
export interface CloudEmail {
  email: string
  provider?: string
  primary: boolean
}
export interface CloudDomain {
  domain: string
  verified: boolean
  /** The TXT value to publish at _sinfonie.<domain>; admins only, until verified. */
  token?: string
}
export interface CloudJoinRequest {
  userId: string
  login: string
  name?: string
  email?: string
  avatarUrl?: string
  at: string
}
/** An organisation that verified a domain of one of the user's emails and could be joined. */
export interface DiscoveredOrg {
  id: string
  name: string
  slug?: string
  domain: string
  domainJoin: 'open' | 'approval' | 'off'
  requested: boolean
  denied: boolean
}
/** A teammate's workspace inside a shared space: names, branches, stage and times only. */
export interface TeammateWorkspace {
  id: string
  workspaceId: string
  user: CloudUser
  name: string
  slug: string
  stage?: WorkspaceStage
  status?: string
  repos: { name: string; branch: string }[]
  ticket?: string
  lastActivityAt?: string
  updatedAt: string
}
/** A space shared inside an organisation, as the server stores it. */
export interface OrgSpace {
  id: string
  orgId: string
  name: string
  definition: SpaceDefinition
  version: number
  updatedBy?: string
  updatedAt: string
}
export interface CloudMember {
  id: string
  login: string
  name?: string
  avatarUrl?: string
  role: 'admin' | 'member'
  since: string
}
export interface CloudInvite {
  token: string
  email?: string
  role: 'admin' | 'member'
  createdAt: string
  url: string
}
/** An organisation as /api/orgs describes it: members and domains for everyone, invites and join requests for admins. */
export interface CloudOrgDetail extends CloudOrg {
  subscription?: CloudSubscription
  domainJoin: 'open' | 'approval' | 'off'
  domains: CloudDomain[]
  sharedSpaces: number
  /** null: unlimited (Team plan). */
  sharedSpaceLimit: number | null
  members: CloudMember[]
  invites: CloudInvite[]
  requests: CloudJoinRequest[]
}
export interface CloudSubscription {
  /** Paddle status: active, trialing, past_due, paused, canceled. */
  status: string
  period?: BillingPeriod
  renewsAt?: string
  /** Set when the subscription ends at the period end. */
  endsAt?: string
}
/** What sinfonie.dev says about the signed-in user. */
export interface CloudAccount {
  user: CloudUser
  emails?: CloudEmail[]
  orgs: CloudOrg[]
  plan: Plan
  subscription?: CloudSubscription
  /** A plan granted without billing: the trial every new account gets, a coupon, or a manual grant. */
  grant?: { kind: 'trial' | 'coupon' | 'manual'; plan: Plan; until?: string }
  /** Plan limits are enforced in the app only when the server says so (off until checkout works). */
  enforce: boolean
  /** True when the server can sell plans (Paddle configured). */
  billing: boolean
}
export interface CloudState {
  account?: CloudAccount
  /** When the account was last confirmed by the server. */
  checkedAt?: string
  /** Last refresh problem, for the Plan page. */
  error?: string
}

/** What the crew optimizer favours when assigning models. */
export type CrewPriority = 'cost' | 'balanced' | 'quality'

/** A session note or todo on a workspace. The orchestrator can read and edit them too. */
/** Built-in statuses plus any the user added in Settings (noteStatuses). "done" always means finished. */
export type NoteStatus = string
export interface NoteStatusDef {
  id: string
  label: string
  /** Tailwind text class, e.g. "text-warn". */
  tone?: string
}
export const BUILTIN_NOTE_STATUSES: NoteStatusDef[] = [
  { id: 'todo', label: 'To do', tone: 'text-muted' },
  { id: 'doing', label: 'In progress', tone: 'text-warn' },
  { id: 'done', label: 'Done', tone: 'text-ok' }
]
/** Every status in board order: to do, in progress, the user's own, done. */
export function noteStatuses(custom: NoteStatusDef[] | undefined): NoteStatusDef[] {
  const own = (custom ?? []).filter((c) => !BUILTIN_NOTE_STATUSES.some((b) => b.id === c.id))
  return [BUILTIN_NOTE_STATUSES[0], BUILTIN_NOTE_STATUSES[1], ...own, BUILTIN_NOTE_STATUSES[2]]
}
export type NotePriority = 'low' | 'medium' | 'high'
/**
 * What a note is. A decision records something decided ("Legacy tiers keep the 2023 table until Q1");
 * a rule is a standing instruction from a person ("Staging migrations are fine; production needs a person").
 * Decisions and rules are what Maestro and agents answer and act with. Older data only has note and todo.
 */
export type NoteKind = 'note' | 'todo' | 'decision' | 'rule'
/** Decisions and rules: the notes Maestro answers and acts with. */
export const isStandingNote = (n: Pick<Note, 'kind'>): boolean => n.kind === 'decision' || n.kind === 'rule'
export interface Note {
  id: string
  text: string
  kind: NoteKind
  /** Kept in step with status === 'done' for older readers. */
  done: boolean
  /** Todos only: to do, in progress, done. Absent means to do (or done when `done`). */
  status?: NoteStatus
  priority?: NotePriority
  /** ISO date (YYYY-MM-DD). */
  due?: string
  tags?: string[]
  /** Who wrote it. */
  source: 'user' | 'agent'
  createdAt: string
  updatedAt: string
  /** Put away (e.g. old done todos): hidden from boards, lists and agents unless asked for. */
  archived?: boolean
}
export const noteStatus = (n: Note): NoteStatus => n.status ?? (n.done ? 'done' : 'todo')
/** Fields the user or an agent may change on a note. */
export type NotePatch = Partial<Pick<Note, 'text' | 'done' | 'kind' | 'status' | 'priority' | 'due' | 'tags' | 'archived'>>

/** Where a note lives, from inside a workspace: the workspace, its space, or the app (tied to no project). */
export type NoteScope = 'workspace' | 'space' | 'app'

/** What the Notes view shows: owners are workspace ids, "space:<id>" or "app". */
export interface NotesFilter {
  owners?: string[]
  source?: Note['source']
  /** A kind, or "standing" for decisions and rules together. */
  kind?: Note['kind'] | 'standing'
  openOnly?: boolean
  /** ISO date; notes created at or after it. */
  since?: string
  query?: string
  /** Exactly these note ids (what the Notes view shows), on top of the other fields. */
  ids?: string[]
}

/** A git repository found by scanning a folder, for the setup assistant. */
export interface ScannedRepo {
  path: string
  name: string
  /** Already in the app. */
  added: boolean
}

// ---- Review cockpit ----

export interface ReviewPr {
  nameWithOwner: string
  number: number
  title: string
  author: string
  url: string
  updatedAt: string
  isDraft: boolean
}

export type ReviewSeverity = 'critical' | 'major' | 'minor' | 'nit'

export interface ReviewFinding {
  id: string
  path: string
  /** Line on the new side of the diff, when the finding points at changed code. */
  line: number | null
  severity: ReviewSeverity
  title: string
  body: string
  suggestion?: string
  approved: boolean
  /** The lines the finding points at, from the PR head at review time. */
  snippet?: { start: number; lines: string[] }
  /** Set once a fix round changed code for it. */
  addressedRound?: number
}
/** One pass of the fixer over a set of findings, ending in a commit pushed to the PR branch. */
export interface FixRound {
  n: number
  status: 'fixing' | 'pushing' | 'done' | 'error'
  findingIds: string[]
  startedAt: string
  finishedAt?: string
  summary?: string
  commit?: string
  error?: string
  costUsd: number
}
export interface ReviewIteration {
  status: 'running' | 'done' | 'stopped' | 'error'
  maxRounds: number
  round: number
  phase?: string
  startedAt: string
  finishedAt?: string
  summary?: string
  error?: string
}

export interface ReviewVerdict {
  decision: 'approve' | 'request_changes' | 'comment'
  summary: string
}

export type ReviewRunStatus = 'preparing' | 'running' | 'fixing' | 'done' | 'error' | 'submitted' | 'cancelled'

export interface ReviewRun {
  key: string
  pr: ReviewPr
  accountId: string
  status: ReviewRunStatus
  phase?: string
  error?: string
  findings: ReviewFinding[]
  verdict?: ReviewVerdict
  baseRefName?: string
  headRefName?: string
  startedAt: string
  finishedAt?: string
  costUsd?: number
  submittedUrl?: string
  /** When the review was posted and the head commit it was posted on (the inbox compares it with the PR's head). */
  submittedAt?: string
  submittedHead?: string
  checkoutPath?: string
  /** owner/name of the head repository; pushes are only possible when it is the PR's own repository. */
  headRepo?: string
  isFork?: boolean
  fixes?: FixRound[]
  iteration?: ReviewIteration
  /** How many review passes ran for this PR (each fix round triggers one more). */
  passes?: number
}

export interface StoreData {
  spaces: Space[]
  labels: Label[]
  repos: Repo[]
  workspaces: Workspace[]
  settings: Settings
  /** Encrypted with Electron safeStorage, base64, keyed per connection. Never sent to the renderer. */
  secrets?: Record<string, string | undefined>
}

export interface JiraIssue {
  key: string
  summary: string
  status: string
  type: string
  priority?: string
  assignee?: string
  updated?: string
  url: string
  /** Plain-text rendering of the description; only present on jira:issue. */
  description?: string
}

/** Which Jira connection a space resolves to: its own when set up, else '' (the default in Settings). */
export function jiraConnectionFor(space: Space | undefined): string {
  const j = space?.jira
  if (!space || !j) return ''
  return j.connected || Boolean(j.siteUrl && j.email && j.hasToken) ? space.id : ''
}

export interface LinearSettings {
  /** OAuth through Linear's MCP server (dynamic client registration; nothing to create). */
  connected: boolean
  connectedAt?: string
  userName?: string
  orgName?: string
  /** Text search used when the picker's box is empty; empty means "my open issues". */
  defaultQuery: string
}
export interface LinearIssue {
  id: string
  identifier: string
  title: string
  state: string
  priority?: string
  assignee?: string
  updated?: string
  url: string
  description?: string
}
export interface WorkspaceLinear {
  id: string
  identifier: string
  title: string
  url: string
}
export function linearConnectionFor(space: Space | undefined): string {
  return space?.linear?.connected ? space.id : ''
}

export interface WorkspaceJira {
  key: string
  summary: string
  url: string
}

export interface CreateWorkspaceInput {
  name: string
  /** Use exactly this branch (and folder) name instead of deriving one from the name. */
  branch?: string
  repos: { repoId: string; baseBranch: string }[]
  primaryRepoId?: string
  jira?: WorkspaceJira
  claudeAccountId?: string
  spaceId?: string
  linear?: WorkspaceLinear
}

// ---- GitHub ----

export interface PrCheck {
  name: string
  status: 'success' | 'failure' | 'pending' | 'skipped' | 'neutral'
  url?: string
}

export interface PrInfo {
  number: number
  title: string
  url: string
  state: 'OPEN' | 'MERGED' | 'CLOSED'
  isDraft: boolean
  author: string
  reviewDecision: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | ''
  mergeable: string
  /** GitHub's merge state: BEHIND when branch protection requires the branch to be up to date with its base. */
  mergeStateStatus?: string
  baseRefName: string
  headRefName: string
  additions: number
  deletions: number
  checks: PrCheck[]
  /** The PR's last commit. */
  headRefOid?: string
  /**
   * A merged (or closed) PR found by branch name may be an earlier one: true when the worktree has work the PR
   * does not contain (commits after its head, or uncommitted changes), so it does not mean the work is done.
   */
  workAfter?: boolean
}

export interface ReviewComment {
  id: string
  author: string
  body: string
  url: string
  createdAt: string
}

export interface ReviewThread {
  id: string
  path: string
  line: number | null
  isResolved: boolean
  isOutdated: boolean
  comments: ReviewComment[]
}

export interface RepoPr {
  repoId: string
  branch: string
  nameWithOwner?: string
  pr: PrInfo | null
  threads: ReviewThread[]
  error?: string
  /** Why GitHub could not be asked, when that is fixable: gh missing, not signed in, or the app is not on GitHub. */
  errorKind?: 'gh-missing' | 'gh-auth' | 'not-github'
  fetchedAt: string
}

export interface FsEntry {
  name: string
  path: string
  dir: boolean
  size: number
}

export interface GitFileStatus {
  path: string
  /** M, A, D, R, ?, etc. */
  status: string
  staged: boolean
}

/** Which changes the Changes tab lists: uncommitted work (against HEAD) or the whole branch (against its merge-base). */
export type ChangeScope = 'uncommitted' | 'branch'

/** One changed file with its +/− line counts; null counts for binary files and untracked files not counted. */
export interface ChangedFileStat {
  path: string
  adds: number | null
  dels: number | null
  /** M, A, D, T, ? (untracked). */
  status: string
  binary?: boolean
}

export interface RepoGitStatus {
  repoId: string
  branch: string
  ahead: number
  behind: number
  files: GitFileStatus[]
  hasUpstream: boolean
}

export interface ScriptOutputEvent {
  workspaceId: string
  repoId: string
  kind: 'setup' | 'run' | 'archive'
  data: string
  done?: boolean
  exitCode?: number | null
}

export interface TerminalDataEvent {
  terminalId: string
  data: string
}

// ---- Chat ----

export type ChatRole = 'user' | 'assistant' | 'system'

/** An image attached by the user, as sent from the renderer (base64). */
export interface ChatImageInput {
  name?: string
  mimeType: string
  data: string
}
/** A stored image: a file in the app data folder, shown through the sinfonie-image scheme. */
export interface ChatImageRef {
  id: string
  name: string
  mimeType: string
  path: string
  url: string
}
export interface ChatImageBlock {
  type: 'image'
  image: ChatImageRef
}
export interface ChatTextBlock {
  type: 'text'
  text: string
}
export interface ChatThinkingBlock {
  type: 'thinking'
  text: string
}
/** One thing a subagent did: a tool call with its headline, or a piece of text it wrote. */
export interface SubagentStep {
  kind: 'tool' | 'text'
  name?: string
  detail: string
}

export interface ChatToolBlock {
  type: 'tool'
  toolUseId: string
  name: string
  input: unknown
  result?: string
  isError?: boolean
  done: boolean
  /** For Agent delegations: what the subagent has done so far. */
  sub?: { model?: string; toolCalls: number; lastTool?: string; text?: string; steps?: SubagentStep[] }
}
export type ChatBlock = ChatTextBlock | ChatThinkingBlock | ChatToolBlock | ChatImageBlock

export interface ChatItem {
  id: string
  role: ChatRole
  blocks: ChatBlock[]
  createdAt: string
  /** For system items: how loud to render it. */
  level?: 'info' | 'warn' | 'error'
}

/** What fills the model's context window right now, from Claude Code's own accounting. */
export interface ContextUsage {
  model: string
  totalTokens: number
  maxTokens: number
  /** 0..100 */
  percentage: number
  overLimit?: { tokensOver: number; kind: 'hard_limit' | 'compaction_window' }
  categories: { name: string; tokens: number; kind: 'used' | 'free' | 'buffer' | 'deferred' }[]
  mcpTools: { name: string; serverName: string; tokens: number }[]
  memoryFiles: { path: string; type: string; tokens: number }[]
  agents: { agentType: string; source: string; tokens: number }[]
  skills: { name: string; source: string; tokens: number }[]
  at: string
}

export interface ChatTurnResult {
  workspaceId: string
  costUsd: number
  durationMs: number
  numTurns: number
  isError: boolean
  errorText?: string
  /** Running cost of the session split by model, from the SDK's modelUsage. */
  byModel?: { model: string; costUsd: number; outputTokens: number }[]
}

/** Chat drives the agent through the SDK; CLI runs the vendor's own program in a terminal, transcript mirrored. */
export type AgentMode = 'chat' | 'cli'
export interface CliStatus {
  running: boolean
  terminalId: string | null
  sessionId: string | null
}

/** Events the agent service emits to the renderer. Kept deliberately small. */
export type AgentEvent =
  | { type: 'init'; workspaceId: string; sessionId: string; model: string; cwd: string }
  | { type: 'user_message'; workspaceId: string; itemId: string; text: string; createdAt: string; images?: ChatImageRef[] }
  | { type: 'notice'; workspaceId: string; itemId: string; level: 'info' | 'warn' | 'error'; text: string; createdAt: string }
  | { type: 'queue'; workspaceId: string; items: { id: string; text: string }[] }
  | { type: 'subagent'; workspaceId: string; parentToolUseId: string; model?: string; tools: string[]; text?: string; steps: SubagentStep[] }
  | { type: 'assistant_start'; workspaceId: string; itemId: string }
  | { type: 'text_delta'; workspaceId: string; itemId: string; text: string }
  | { type: 'thinking_delta'; workspaceId: string; itemId: string; text: string }
  | { type: 'tool_start'; workspaceId: string; itemId: string; toolUseId: string; name: string }
  | { type: 'tool_input'; workspaceId: string; itemId: string; toolUseId: string; input: unknown }
  | { type: 'tool_result'; workspaceId: string; toolUseId: string; result: string; isError: boolean }
  | { type: 'assistant_end'; workspaceId: string; itemId: string }
  | { type: 'result'; result: ChatTurnResult }
  | { type: 'status'; workspaceId: string; busy: boolean }
  /** Current context size of the session, from the last model call. cacheRead: how much of it came from the prompt cache. */
  | { type: 'context'; workspaceId: string; tokens: number; window?: number; cacheRead?: number; compacted?: { pre: number; post?: number; trigger: 'manual' | 'auto' } }
  /** A usage limit is near (preflight, message parked) or was hit mid-task; the chat shows a card with the alternatives. */
  | { type: 'limit'; workspaceId: string; itemId: string; mode: 'preflight' | 'hit'; accountId: string; accountName: string; limitType?: LimitType; utilization?: number; resetsAt?: string; text: string; alternatives: LimitAlternative[]; createdAt: string }
  | { type: 'limit_resolved'; workspaceId: string; itemId: string }
  | { type: 'error'; workspaceId: string; message: string }

export interface PermissionRequest {
  requestId: string
  workspaceId: string
  toolName: string
  input: Record<string, unknown>
  blockedPath?: string
  canAlwaysAllow: boolean
}

/** Claude's AskUserQuestion, surfaced as a card in the chat. */
export interface QuestionOption {
  label: string
  description: string
  preview?: string
}
export interface Question {
  question: string
  header: string
  multiSelect: boolean
  options: QuestionOption[]
}
export interface QuestionRequest {
  requestId: string
  workspaceId: string
  questions: Question[]
}
export interface QuestionResponse {
  requestId: string
  /** question text -> chosen label(s) joined with ", " or free text */
  answers: Record<string, string>
  /** A general reply instead of answering, when the user dismisses the card with text. */
  response?: string
  cancelled?: boolean
}

/** A Claude Code session on disk, as shown in the Resume picker. */
export interface SessionSummary {
  sessionId: string
  title: string
  firstPrompt?: string
  cwd?: string
  gitBranch?: string
  lastModified: number
  fileSize?: number
  /** True when the session was recorded inside one of the workspace's worktrees. */
  inWorkspace: boolean
}

/** One line of errors.log, parsed for the in-app Errors view. */
export interface ErrorEntry {
  id: string
  ts: string
  where: string
  message: string
  stack?: string
  extra?: string
}

/** A sign-in URL the renderer shows with Open / Copy, instead of the app opening a browser on its own. */
export interface AuthLink {
  provider: 'jira' | 'linear' | 'slack' | 'cloud'
  /** '' for the application connection, else the space id. */
  connId: string
  url: string
  /** Who the user approves access on, when the provider alone does not say (cloud: GitHub or Google). */
  label?: string
  /** cloud: this approval adds an email to the signed-in account instead of signing in (Start again repeats that). */
  addEmail?: boolean
  /** Main already opened the link in the default browser; the dialog is the "didn't open? copy it" fallback. */
  opened?: boolean
}

// ---- On call ----

export interface SlackConnection {
  connected: boolean
  connectedAt?: string
  teamName?: string
  userName?: string
  userId?: string
  /** The user stored their own Slack OAuth client id/secret (Advanced). */
  hasClient: boolean
  clientId?: string
  /** This build carries Sinfonie's registered Slack client, so plain Sign in works. */
  vendorClient: boolean
}
export interface OnCallChannel {
  id: string
  name: string
  /** support: human requests, each top-level message is a ticket. alerts: monitoring posts; "resolved" messages close incidents. */
  kind: 'support' | 'alerts'
}
export interface OnCallSettings {
  enabled: boolean
  /** Legacy (app-level config only): space whose repositories the triage agent may read. */
  spaceId?: string
  channels: OnCallChannel[]
  pollSeconds: number
  model?: string
  claudeAccountId?: string
  maxTriagesPerHour: number
  /** Free text: services, owners, runbook pointers, what normal looks like. */
  context: string
}
export type IncidentStatus = 'new' | 'triaging' | 'open' | 'waiting' | 'resolved' | 'dismissed'
export type Severity = 'low' | 'medium' | 'high' | 'critical'
export interface IncidentMessage {
  ts: string
  user: string
  userName?: string
  text: string
}
export interface TriageReport {
  summary: string
  severity: Severity
  category: 'customer' | 'bug' | 'infra' | 'question' | 'noise'
  likelyCause: string
  evidence: string[]
  nextSteps: string[]
  customerReply?: string
  needsHuman: boolean
  confidence: 'low' | 'medium' | 'high'
  /** Present when the agent is confident the root cause is in the code and can describe the change. */
  proposedFix?: ProposedFix
}
export interface ProposedFix {
  /** Repository name as registered in Sinfonie (or the top folder of the evidence paths). */
  repo: string
  summary: string
  changes: string[]
  risks: string
}
export interface IncidentFix {
  status: 'running' | 'done' | 'failed'
  phase?: string
  branch?: string
  prUrl?: string
  commit?: string
  error?: string
  costUsd?: number
  startedAt: string
  finishedAt?: string
}
export interface Proposal {
  id: string
  kind: 'slack_reply'
  channelId: string
  threadTs: string
  text: string
  status: 'proposed' | 'sent' | 'dismissed'
  createdAt: string
  sentAt?: string
}
export interface Incident {
  id: string
  /** Space whose on-call config produced it; '' for the application-level config. */
  spaceId: string
  source: 'slack'
  channelId: string
  channelName: string
  kind: 'support' | 'alerts'
  threadTs: string
  permalink?: string
  title: string
  messages: IncidentMessage[]
  status: IncidentStatus
  severity?: Severity
  report?: TriageReport
  proposals: Proposal[]
  notes: { at: string; role: 'user' | 'agent' | 'system'; text: string }[]
  costUsd: number
  createdAt: string
  updatedAt: string
  triagedAt?: string
  error?: string
  /** The draft-PR run for the proposed fix, when the user asked for one. */
  fix?: IncidentFix
  /** Alerts only: how many times the same alert fired while this incident was open (1 when absent). */
  occurrences?: number
  lastSeenAt?: string
}
/** One change applied to a selection of incidents. */
export type OnCallBulkOp = { action: 'setStatus'; status: IncidentStatus } | { action: 'setSeverity'; severity: Severity } | { action: 'triage' } | { action: 'remove' }
export interface OnCallState {
  running: boolean
  /** Space ids with an active watcher ('' for the application-level config). */
  activeSpaces: string[]
  lastPollAt?: string
  nextPollAt?: string
  lastError?: string
  /** What kind of problem lastError is, so the view can offer one fitting action (reconnect, open the channel). */
  lastErrorKind?: 'auth' | 'channel' | 'rate' | 'network' | 'other'
  /** The channel lastError is about, when it is about one. */
  lastErrorChannel?: { id: string; name: string; spaceId: string }
  incidents: Incident[]
  triagesThisHour: number
  triaging: string | null
}

export interface BrowserDownload {
  name: string
  path: string
  size: number
  at: string
  state: 'progressing' | 'completed' | 'failed'
}
export interface BrowserTabInfo {
  id: string
  url: string
  title: string
  loading: boolean
  /** The last page load failed (nothing answered at that address). */
  failed?: boolean
}
/** The workspace browser as the renderer sees it. */
export interface BrowserState {
  workspaceId: string
  tabs: BrowserTabInfo[]
  activeId: string | null
  /** An agent tool is acting on the browser right now (or did in the last moment). */
  agentBusy: boolean
  /** The user paused agent control; tool calls wait until resumed. */
  paused: boolean
  downloads: BrowserDownload[]
}

// ---- Usage ----

export type LimitType = 'five_hour' | 'seven_day' | 'seven_day_opus' | 'seven_day_sonnet' | 'seven_day_overage_included' | 'overage'
export interface UsageLimit {
  type: LimitType
  /** 0..1 */
  utilization: number
  status: 'allowed' | 'allowed_warning' | 'rejected'
  resetsAt?: string
  /** When this reading was taken. */
  at: string
  /** Linear projection of when the window fills at the recent pace, if it will before the reset. */
  projectedExhaustAt?: string
}
export interface UsageAccount {
  accountId: string
  name: string
  limits: UsageLimit[]
}
export interface UsageTurn {
  at: string
  workspaceId: string
  spaceId: string
  accountId: string
  engine: string
  kind: 'chat' | 'review' | 'oncall' | 'crew' | 'suggest'
  costUsd: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  durationMs: number
  byModel: { model: string; costUsd: number; inputTokens: number; outputTokens: number; cacheReadTokens: number }[]
}
export interface UsageDay {
  day: string
  costUsd: number
  inputTokens: number
  outputTokens: number
  turns: number
  byModel: Record<string, number>
  bySpace: Record<string, number>
  byWorkspace: Record<string, number>
  byKind: Record<string, number>
}
export interface UsageSnapshot {
  accounts: UsageAccount[]
  days: UsageDay[]
  today: UsageDay
  topWorkspaces: { workspaceId: string; costUsd: number; turns: number }[]
  /** Current context size per workspace session, in tokens. */
  contextTokens: Record<string, number>
  warnAtPct: number
  contextWarnTokens: number
}
export interface UsageSettings {
  /** Warn before a task when the fullest window is at or above this percentage. */
  warnAtPct?: number
  /** Nudge to start a new session when the context passes this many tokens. */
  contextWarnTokens?: number
}
/** What the user can do when a limit is near or hit. */
// ---- Databases ----

export type DbKind = 'postgres' | 'mysql' | 'sqlite' | 'mongodb' | 'bigquery'
export interface DbTunnel {
  kind: 'none' | 'ssh' | 'cloudsql'
  sshHost?: string
  sshPort?: number
  sshUser?: string
  /** Private key path; ~ allowed. Password/passphrase live in the keychain. */
  sshKeyPath?: string
  /** Cloud SQL: project:region:instance */
  instance?: string
  ipType?: 'PUBLIC' | 'PRIVATE' | 'PSC'
  /** Cloud SQL IAM database authentication: no password, user = the Google account. */
  iamAuth?: boolean
  /** gcloud account to authenticate the connector with; default the space's Google Cloud account. */
  account?: string
}
export interface DbConnection {
  id: string
  name: string
  kind: DbKind
  host?: string
  port?: number
  database: string
  user?: string
  ssl?: boolean
  tunnel?: DbTunnel
  /** SQLite: database file path (~ allowed). */
  path?: string
  /** MongoDB: authentication database (default admin). */
  authSource?: string
  /** BigQuery: project, location (e.g. US, EU, us-central1) and gcloud account; defaults come from the space's Google Cloud settings. */
  projectId?: string
  location?: string
  account?: string
  /** Writes stay refused unless this is on; even then the user confirms each statement from an agent. */
  allowWrites?: boolean
  createdAt: string
  /** Derived on read: a password is stored in the keychain. */
  hasPassword?: boolean
}
export interface DbSecrets {
  password?: string
  /** MongoDB: a full connection URI (mongodb+srv://…) instead of host/user/password. */
  uri?: string
  sshPassword?: string
  sshPassphrase?: string
}
export interface DbColumn {
  name: string
  type: string
  nullable: boolean
  default?: string
  pk?: boolean
  /** Foreign key target as schema.table + column. */
  fk?: { table: string; column: string }
}
export interface DbTable {
  schema: string
  name: string
  kind: 'table' | 'view'
  columns?: DbColumn[]
  /** Estimated row count when the engine offers one. */
  rows?: number
  /** False when the connection's user lacks SELECT on it (Postgres reports every table, greyed out). */
  readable?: boolean
}
export interface DbSchema {
  tables: DbTable[]
  fetchedAt: string
}
export interface DbQueryResult {
  id: string
  connectionId: string
  sql: string
  columns: { name: string; type?: string }[]
  rows: unknown[][]
  /** Rows the statement produced (before the cap). */
  rowCount: number
  affected?: number
  command?: string
  truncated: boolean
  ms: number
  readOnly: boolean
}
export interface DbHistoryEntry {
  at: string
  sql: string
  ms: number
  rowCount?: number
  error?: string
  source: 'user' | 'agent'
}

/** One entry of the setup assistant's conversation. */
/** Where a Maestro conversation was opened from. */
export interface MaestroContext {
  workspaceId?: string
  spaceId?: string
  /** The screen the dock was opened from, so Maestro knows what the person is looking at. */
  screen?: MaestroScreen
}
export type MaestroScreen = 'build' | 'review' | 'notes' | 'team' | 'home'
export interface MaestroConversationMeta {
  id: string
  title: string
  /** True once the user renamed it; the auto title then stops. */
  titleLocked?: boolean
  createdAt: string
  updatedAt: string
  pinnedAt?: string
  archivedAt?: string
  context?: MaestroContext
  busy?: boolean
  preview?: string
}
export interface MaestroConversation extends MaestroConversationMeta {
  items: AssistantItem[]
}
export type MaestroEvent = { conversationId: string } & ({ type: 'item'; item: AssistantItem } | { type: 'delta'; id: string; text: string } | { type: 'status'; busy: boolean } | { type: 'meta'; meta: MaestroConversationMeta } | { type: 'removed' })
/** A durable fact Maestro keeps about the user and their work. */
export type MaestroMemoryCategory = 'user' | 'work' | 'preference' | 'space' | 'thread'
export interface MaestroMemoryEntry {
  id: string
  category: MaestroMemoryCategory
  text: string
  createdAt: string
  updatedAt: string
}
/** How much Maestro may do without asking. Deletions always ask. */
export type MaestroAutonomy = 'ask' | 'destructive' | 'trusted'
export interface MaestroSettings {
  autonomy?: MaestroAutonomy
}

/** One prompt Maestro offers on an empty conversation, computed from real state. */
export interface MaestroSuggestion {
  kind: 'todos' | 'workspace' | 'agent' | 'oncall' | 'setup'
  label: string
  text: string
  id?: string
}

export interface AssistantItem {
  id: string
  role: 'user' | 'assistant' | 'tool' | 'system'
  text: string
  tool?: { name: string; input: Record<string, unknown>; ok: boolean; ms?: number }
  /** A system item that is a failed turn, with what the renderer can offer to fix it. */
  error?: MaestroTurnError
  createdAt: string
}
/** Why a Maestro turn failed, in a form the renderer can act on. */
export interface MaestroTurnError {
  /** auth: the account is not signed in. limit: usage limit reached. billing: account on hold or out of credit. busy: overloaded or server error. */
  code: 'auth' | 'limit' | 'billing' | 'busy' | 'other'
  /** The account the turn ran on. */
  accountId?: string
  /** Another signed-in Anthropic account the conversation can continue on. */
  other?: { id: string; name: string }
  /** The text to send again for Try again. */
  retryText?: string
  /** The raw error, for "Show details". */
  detail?: string
  /** Not a failure: a warning before the turn that the account is close to its limit. */
  preflight?: boolean
}

export interface GcpSettings {
  projectId: string
  /** gcloud account to run as; default the active one. */
  account?: string
  region?: string
}
export interface GcpStatus {
  installed: boolean
  path?: string
  version?: string
  /** valid is false when the account's tokens need an interactive re-login (Workspace session policies). */
  accounts: { account: string; active: boolean; valid?: boolean }[]
  defaultProject?: string
  error?: string
}

/** How hard a session tries to save tokens. */
export type CostMode = 'standard' | 'budget' | 'lean'
export type CostModeScope = { kind: 'workspace'; id: string } | { kind: 'space'; id: string } | { kind: 'app' }

export interface LimitAlternative {
  kind: 'proceed' | 'account' | 'engine' | 'native' | 'lean' | 'cancel'
  id?: string
  label: string
  hint?: string
}

export interface UpdateInfo {
  /** available: offer the download. downloading: show progress. ready: offer the restart. error: the download failed. */
  state: 'available' | 'downloading' | 'ready' | 'error'
  /** The download started on its own (auto-download); the banner stays quiet until ready. */
  auto?: boolean
  /** Ready and armed: the app restarts by itself once no agent runs and the user has stepped away. */
  installWhenIdle?: boolean
  percent?: number
  error?: string
  /** Which step failed when state is error: the download, or the restart that installs it. */
  phase?: 'download' | 'install'
  version: string
  current: string
  /** Direct DMG download when available, else the release page. */
  url: string
  releaseUrl: string
  notes: string
}

export interface PermissionResponse {
  requestId: string
  decision: 'allow' | 'always' | 'deny'
  message?: string
}

// ---- builder (guided task screen) ----

/** Guided mode: an element the person pointed at in the preview. */
export interface PickedElement {
  /** Role from the page's accessibility tree ("button", "heading", "img"). */
  role: string
  /** Accessible name ("Add to cart"); may be empty. */
  name: string
  /** Visible text, trimmed and shortened. */
  text: string
  tag: string
  /** A CSS path to find it again, for Maestro; never shown in guided mode. */
  selector: string
  /** The page it was on. */
  url: string
  /** A picture of the element (JPEG data URL), when the preview could be captured. */
  image?: string
}

/** The save a guided turn made in one app (a git commit), which "Undo this change" reverts. */
export interface ChangeCheckpoint {
  repoId: string
  sha: string
}

/** A guided turn changed the app: which apps, the saves to undo, and where the card goes in the conversation. */
export interface GuidedChange {
  workspaceId: string
  /** Pairs the card with its pictures, which follow in a `guided:pictures` event. */
  changeId: string
  apps: string[]
  checkpoints: ChangeCheckpoint[]
  /** The turn's last assistant message, which the card follows. */
  afterItemId: string | null
  /** The turn's file edits (tool name and paths only), for the card's plain summary. */
  edits: { name: string; input: Record<string, unknown> }[]
}

/** The preview before and after a change (JPEG data URLs), plus a small copy for the task's thumbnail. */
export interface GuidedPictures {
  workspaceId: string
  changeId: string
  before: string
  after: string
  thumb?: string
}

/** One quick check on the preview before sending for review. `fix` is the instruction for Maestro when it failed. */
export interface VisualCheck {
  id: 'loads' | 'console' | 'images' | 'requests' | 'overflow'
  ok: boolean
  /** Plain sentence: what was checked, or what is wrong. */
  title: string
  /** Plain detail for the person, when useful. */
  detail?: string
  /** The plain request to Maestro when it failed. */
  fix?: string
  /** What the page itself reported (errors, addresses): untrusted text, sent to Maestro fenced as data. */
  evidence?: string
}

// ---- GitHub connection and prerequisites (main: services/prereqs.ts; renderer: lib/github.ts, ConnectGitHub.tsx) ----

/** What this Mac has for talking to GitHub. Checked by `github:connection`. */
export interface GitHubConnection {
  /** git itself: ok, missing, or missing because Apple's developer tools are not installed (macOS). */
  git: 'ok' | 'missing' | 'needs-xcode'
  /** The GitHub command-line tool: on this Mac (the person's own or the copy Sinfonie downloaded), or not. */
  gh: 'ok' | 'missing'
  /** The gh in use is the copy Sinfonie downloaded into its own folder. */
  ghBundled?: boolean
  /** Signed in to github.com through gh. */
  signedIn: boolean
  /** The GitHub login, when signed in. */
  login?: string
  /** Global git identity (user.name / user.email), when set. */
  identity: { name?: string; email?: string }
  checkedAt: string
}

/** Where an in-app "Connect GitHub" stands. Pushed as `github:connectProgress`. */
export interface GitHubConnectState {
  phase: 'idle' | 'checking' | 'installing' | 'starting' | 'code' | 'finishing' | 'done' | 'failed' | 'cancelled'
  /** The one-time code to type on github.com/login/device. */
  code?: string
  /** Where to type it. */
  url?: string
  /** The GitHub login once connected. */
  login?: string
  /** Plain words for a person when it failed. */
  message?: string
  /** What is missing when it could not start: Apple's developer tools (git). */
  missing?: 'xcode'
}

/** Per app: can Sinfonie send changes to GitHub from here? */
export interface RepoGitHubAccess {
  repoId?: string
  repoName?: string
  /** origin: on github.com, another host, or none at all. */
  remote: 'github' | 'other' | 'none'
  nameWithOwner?: string
  /** GitHub's viewerPermission for the signed-in account (ADMIN, MAINTAIN, WRITE, TRIAGE, READ), when known. */
  permission?: string
  /** True when the account may push; undefined when it could not be checked (not signed in). */
  canPush?: boolean
  /** git user.email is set for this app (or globally). */
  identity: boolean
}

/**
 * The first thing in the way of sending a task for review, in the order a person fixes them. Absent: ready.
 * needs-git: install Apple's developer tools. needs-github: connect GitHub (install gh and/or sign in).
 * no-remote: the app is not on GitHub yet ("Put this app on GitHub"). not-github: it lives on another host.
 * no-push: the account may not change the app ("Ask the owner for access" / "Make your own copy").
 * veto: a team rule says no (the text says why).
 */
export type SendBlocker = 'needs-git' | 'needs-github' | 'no-remote' | 'not-github' | 'no-push' | 'veto'

export interface SendPreflight {
  connection: GitHubConnection
  repos: (RepoGitHubAccess & { repoId: string; repoName: string; blocker?: SendBlocker })[]
  /** The first blocker across the task, if any. */
  blocker?: SendBlocker
  /** A team rule's refusal, written for a person. */
  veto?: string
  /** No team reviewer and not a team space: the person can publish it themselves after a preview. */
  solo: boolean
}

/** Why cloning an app failed, so the screen can offer the one action that fixes it. */
export type CloneFailure = 'needs-github' | 'no-access' | 'not-found' | 'needs-git' | 'folder-exists' | 'offline' | 'cancelled' | 'other'

export type CloneResult = { ok: true; path: string } | { ok: false; kind: CloneFailure; message: string; dest?: string }

export interface CloneProgress {
  url: string
  /** 0–100 while receiving, when git reports it. */
  percent?: number
  phase: 'starting' | 'receiving' | 'resolving' | 'done'
}

/** What a folder picked as "my app" is. */
export type FolderKind =
  | { kind: 'repo'; path: string }
  /** Inside an app: `path` is the app's top folder, used instead. */
  | { kind: 'inside-repo'; path: string }
  /** A plain folder: offer "Set this folder up for Sinfonie". */
  | { kind: 'not-repo'; path: string }
  | { kind: 'needs-git'; path: string }
  | { kind: 'unsafe'; path: string }

/** A team app that could not be downloaded, recorded per app on its space so the team card can offer a fix. */
export interface RepoCloneError {
  remote: string
  name: string
  kind: CloneFailure
  message: string
  at: string
}
