/**
 * Suggested replies: when the agent finishes a turn and waits for the person, a small, fast Claude call
 * proposes two or three short things they might say next. They show as one-tap chips on the desktop chat and
 * the phone, where typing is slow. Runs on the Claude login (no API key), records its cost in the usage
 * ledger, and is off when Settings says so. A failure only means no chips.
 */
import { query, type Options, type SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { claudeExecutableOption } from './claude-cli'
import { getStore } from '../store'
import { accountEnv, defaultAccountId } from './accounts'
import { getTranscript } from './transcripts'
import * as agent from './agent'
import * as usage from './usage'
import type { AgentEvent, ChatItem, ReplySuggestions } from '@shared/types'

/** Wait this long after a turn ends, so a queued message or an immediate follow-up cancels the call. */
const SETTLE_MS = 1500
const TIMEOUT_MS = 20_000
const MAX_REPLIES = 3
const MAX_REPLY_CHARS = 60
/** After this many failures in a row (not signed in, offline) stop asking for a while. */
const MAX_FAILURES = 3
const COOLDOWN_MS = 10 * 60_000

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    replies: {
      type: 'array',
      maxItems: MAX_REPLIES,
      items: { type: 'string' },
      description: 'Two or three short replies the person could send next, each under 8 words, in the first person.'
    }
  },
  required: ['replies']
}

const latest = new Map<string, ReplySuggestions>()
const timers = new Map<string, NodeJS.Timeout>()
const aborts = new Map<string, AbortController>()
let failures = 0
let pausedUntil = 0

const textOf = (it: ChatItem): string =>
  it.blocks
    .filter((b) => b.type === 'text')
    .map((b) => (b as { text: string }).text)
    .join('\n')
    .trim()

/** The suggestions still valid for this workspace: its last message is the one they answer. */
export function cachedFor(workspaceId: string): ReplySuggestions | null {
  const s = latest.get(workspaceId)
  if (!s) return null
  const last = getTranscript(workspaceId).at(-1)
  return last && last.id === s.itemId && !agent.isBusy(workspaceId) ? s : null
}

function drop(workspaceId: string): void {
  const t = timers.get(workspaceId)
  if (t) clearTimeout(t)
  timers.delete(workspaceId)
  aborts.get(workspaceId)?.abort()
  aborts.delete(workspaceId)
  latest.delete(workspaceId)
}

/** Keep what the model returned that is usable: short, distinct, non-empty. */
function clean(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : []
  const seen = new Set<string>()
  const out: string[] = []
  for (const r of list) {
    if (typeof r !== 'string') continue
    const text = r.trim().replace(/^["'“”]+|["'“”]+$/g, '')
    const key = text.toLowerCase()
    if (!text || text.length > MAX_REPLY_CHARS || seen.has(key)) continue
    seen.add(key)
    out.push(text)
    if (out.length === MAX_REPLIES) break
  }
  return out
}

async function generate(workspaceId: string, publish: (s: ReplySuggestions) => void): Promise<void> {
  const { workspaces, spaces } = getStore().get()
  const ws = workspaces.find((w) => w.id === workspaceId)
  if (!ws || agent.isBusy(workspaceId)) return
  const items = getTranscript(workspaceId)
  const last = items.at(-1)
  // Only when the agent spoke last, and said something in words.
  if (!last || last.role !== 'assistant') return
  const reply = textOf(last)
  if (!reply) return
  const lastUser = [...items].reverse().find((i) => i.role === 'user')
  const space = spaces.find((s) => s.id === ws.spaceId)

  const prompt = [
    `A person is chatting with an AI coding agent. The agent just finished and is waiting for the person.`,
    lastUser ? `What the person last said:\n"""${textOf(lastUser).slice(0, 800)}"""\n` : '',
    `What the agent just said:\n"""${reply.slice(-2500)}"""\n`,
    `Write two or three short replies the person might plausibly send next, from their point of view, each under 8 words.`,
    `Make them different from each other (for example: agree and continue, ask to see the detail, decline or stop). If the agent asked a question, the replies answer it.`,
    `Write them in the same language as the agent's message. No quotes, no numbering, no explanations. If no reply makes sense, return an empty list.`
  ]
    .filter(Boolean)
    .join('\n')

  const abort = new AbortController()
  aborts.set(workspaceId, abort)
  const timer = setTimeout(() => abort.abort(), TIMEOUT_MS)
  const options: Options = {
    ...claudeExecutableOption(),
    cwd: process.env.HOME ?? '/',
    model: 'haiku',
    maxTurns: 1,
    allowedTools: [],
    canUseTool: async (tool) => ({ behavior: 'deny', message: `${tool} is not needed; answer from the message.` }),
    abortController: abort,
    settingSources: [],
    outputFormat: { type: 'json_schema', schema: SCHEMA as unknown as Record<string, unknown> },
    env: { ...process.env, ...accountEnv(space?.claudeAccountId) }
  }
  try {
    let structured: unknown
    for await (const msg of query({ prompt, options }) as AsyncIterable<SDKMessage>) {
      if (msg.type !== 'result') continue
      try {
        usage.recordTurn(usage.fromResult(msg, { workspaceId, spaceId: ws.spaceId ?? '', accountId: space?.claudeAccountId ?? defaultAccountId('anthropic') ?? 'default', kind: 'suggest' }))
      } catch {
        /* the ledger must never break a chat */
      }
      if (msg.subtype === 'success') structured = msg.structured_output
    }
    failures = 0
    const replies = clean((structured as { replies?: unknown } | undefined)?.replies)
    // The conversation may have moved on while the model answered.
    if (abort.signal.aborted || replies.length === 0) return
    if (agent.isBusy(workspaceId) || getTranscript(workspaceId).at(-1)?.id !== last.id) return
    const out: ReplySuggestions = { workspaceId, itemId: last.id, replies }
    latest.set(workspaceId, out)
    publish(out)
  } catch {
    if (!abort.signal.aborted && ++failures >= MAX_FAILURES) {
      pausedUntil = Date.now() + COOLDOWN_MS
      failures = 0
    }
  } finally {
    clearTimeout(timer)
    if (aborts.get(workspaceId) === abort) aborts.delete(workspaceId)
  }
}

/**
 * Called for every agent event after the transcript has recorded it. A finished turn schedules the call;
 * anything that moves the conversation on (the person typing, the agent starting again) drops the chips.
 */
export function onAgentEvent(e: AgentEvent, publish: (s: ReplySuggestions) => void): void {
  const id = 'workspaceId' in e ? e.workspaceId : e.result.workspaceId
  if (e.type === 'user_message' || e.type === 'assistant_start' || (e.type === 'status' && e.busy)) {
    if (latest.has(id) || timers.has(id) || aborts.has(id)) drop(id)
    return
  }
  if (e.type !== 'result' || e.result.isError) return
  if (getStore().get().settings.replySuggestions === false || Date.now() < pausedUntil) return
  drop(id)
  timers.set(
    id,
    setTimeout(() => {
      timers.delete(id)
      void generate(id, publish)
    }, SETTLE_MS)
  )
}
