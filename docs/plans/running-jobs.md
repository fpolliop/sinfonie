# Running: one place for everything Sinfonie is doing

Feedback #65 ("View running jobs"), 2026-09-22. Status: plan, 2026-10-01; all four phases built, 2026-12-01; the
phone companion's list with Stop, 2026-12-03.

## Problem

Sinfonie runs a lot in the background, but you can only see some of it, one place at a time. Mission
control (0.1.70) lists the workspace agents that are running **in the current space**. Everything else
is invisible or scattered:

| Runs today | Where you can see it now | Can you stop it? |
|---|---|---|
| Workspace agent turns (SDK and CLI) | Mission control, per space | Yes, in the chat |
| An agent's own background tasks (subagents, long Bash) | Resources page, per session | Yes (`resources:stopTask`) |
| Messages queued for a free session slot | Resources page | Yes (`resources:cancelWaiting`) |
| Standalone agent runs (manual, scheduled, `@name`) | Agents view, per agent | Yes (`runs.cancel`) |
| Scheduled agents due later | Agents view, per agent | Pause the schedule |
| AI reviews and fix rounds / iterate | Review inbox, per PR | Yes (`cancelReview`, `stopIteration`) |
| On-call triage and draft-fix PRs | On call view | No |
| Setup and run scripts | The workspace's Run area | Yes (`workspaces:stopScript`) |
| Terminals | The workspace's terminal | Close the tab |
| Maestro conversations | Maestro | Yes (`maestro:stop`) |
| Tool processes started by ACP/native engines | Nowhere | No |

## Goal

One **Running** list across every space: what is running, queued and scheduled next, where, for how
long, what it is doing now, what it costs in memory, and a **Stop** on each row. Opening a row takes you
to the thing itself.

## Design

### A jobs registry in main

`src/main/services/jobs.ts` keeps `Job` records, and every service that starts long work registers one:

```ts
interface Job {
  id: string
  kind: 'agent-turn' | 'agent-task' | 'queued' | 'agent-run' | 'scheduled' | 'review' | 'review-fix'
      | 'triage' | 'fix-pr' | 'script' | 'terminal' | 'maestro' | 'tool'
  title: string                 // "Attribution: Claude Code", "Review fpolliop/sinfonie#76"
  workspaceId?: string; spaceId?: string; agentId?: string; reviewKey?: string; incidentId?: string
  state: 'running' | 'queued' | 'scheduled'
  startedAt?: string; nextAt?: string
  now?: string                  // current tool or step, short
  pid?: number                  // to join with the resources sampler for memory
  stoppable: boolean
}
```

- `jobs.start(job) → handle` with `update(patch)` and `end()`. Services call it where they already
  emit "busy" or register processes; `resources.registerProcess` becomes a thin caller of it.
- `jobs:list` (IPC) and a `jobs:changed` event, throttled to one emit per 500 ms.
- `jobs:stop(id)` dispatches to the owner's existing stop function (table above). On-call triage
  and fix-PR runs get an AbortController (they have none today).
- Memory per row comes from the resources sampler (joined by pid / workspace), so there is no second sampler.

### The Running panel

- A **Running** entry under Build in the rail, with a count badge, plus `⌘K → Running`.
- Grouped by state: Running, Queued, Scheduled next (24 h). Sorted by start time, Maestro last.
- Each row: kind icon, title, space chip, elapsed, current step, memory, and Open / Stop.
  Stop asks only for things that leave the Mac mid-flight (a fix PR that is pushing); otherwise Undo
  is not possible, so the button says what happens ("Stop the review; findings so far are kept").
- Guided lens: only the person's own tasks and Maestro, in plain words ("Working on Attribution",
  "Checking your change"). No scripts, tools or terminals.
- Maestro: a `running_jobs` tool, and the dock on Build can answer "what's running?" and stop things
  (stopping asks first, like every Maestro write).

### Out of scope

Historical runs and logs (Agents and Review keep theirs), CPU graphs, killing arbitrary system processes.

## Phases

1. **Registry**: `jobs.ts` and IPC; register agent turns, queued messages, scripts, Maestro,
   standalone runs and reviews (they already have stop functions).
2. **Panel**: the Running list with Open/Stop, rail entry, ⌘K, guided lens.
3. **Gaps** (built 2026-10-13): commands agents start (foreground or background shells under the agent CLI)
   and ACP/native tool processes as rows, with their memory and a Stop that ends the whole process tree;
   the user's own terminals while a command runs in them (Stop sends Ctrl-C, the terminal stays open);
   memory on script and on-call rows; on-call cancel also ends the commands the agent started; scheduled
   rows show the clock time. On-call triage and fix PRs already had rows and cancellation from phase 1.
4. **Maestro** (built 2026-12-01): `running_jobs` (every row with its id, elapsed minutes, memory and a
   `long` flag over 20 minutes; the guided lens sees only its own tasks and Maestro, like the panel) and
   `stop_job` (routes to `jobs.stop`, asks first by name even under "trusted" autonomy, never resumable);
   Maestro links the list as `sinfonie://running`. The brief on Maestro home adds a "Running" row only when
   something has run for unusually long: "3 things running; Attribution has been running for 1h 12m, longer
   than usual", with Open. Both read the registry through the assistant host, so `jobs.ts` stays the one
   place that lists and stops.

## Open questions (resolved 2026-12-01)

- Should a long-running job notify you? **Yes**, through the existing desktop notification opt-in
  (`settings.desktopNotifications`, the same plumbing as merge watch), conservatively: once per job, only
  agent turns, subagents, standalone runs, reviews and on-call work (never scripts, commands, terminals or
  Maestro, which can legitimately run for hours), at 20 minutes (`LONG_JOB_MS` in `src/shared/types.ts`), and a
  click opens Running. A setup, run or archive script that exits with a non-zero code notifies too, with a click
  opening the workspace; a script stopped by hand exits by signal and stays quiet. Guided mode gets the same
  notifications in plain words, and only for its own tasks and reviews.
- Does the phone companion get the list? **Yes** (built 2026-12-03), on the on-call pattern. The phone sends
  `{ type: 'running' }` when it connects (the drawer shows the count, so it asks for the list, not a screen) and
  the Mac answers `{ type: 'running'; items: RemoteJob[]; guided }`, where `RemoteJob` is the phone-safe shape of a
  `Job` (no pids; memory in MB; `long` already decided; the space's name and colour). From then on, while a phone
  is connected, the Mac pushes a fresh list whenever the registry changes. The precondition that was missing is
  now there: `jobs.ts` has `onChanged` and `touch()`, called where the services already report state (agent
  status, Maestro status, scripts ending, runs, on-call), coalesced to one emit a second, and the existing 3 s
  observer compares a cheap print of the list (ids, states, details, memory in 64 MB steps) so changes nobody
  reports (a command's memory, a terminal going idle) are caught without a second poller. The desktop panel keeps
  its poll and also applies the same `jobs:changed` event, so a stop shows at once. Stop on the phone sends
  `{ type: 'running:stop'; id }`; the Mac routes it to `jobs.stop` and answers with its sentence as a
  `{ type: 'notice' }` (success never travels on the error path), or an `error` when the owner refuses. The phone's
  Running screen groups rows as the desktop does (Running, Waiting, Scheduled next, oldest first), shows elapsed
  time, memory and the long badge, confirms before stopping (the phone's Alert pattern, saying what will happen),
  shows no Stop on rows that are not stoppable, and opens the chat when a row has a workspace. Guided mode is
  decided on the Mac: the list goes out filtered by `GUIDED_JOB_KINDS` with a review titled "A review", and the
  phone says "Working" wherever the desktop does. The phone app is a separate build: these changes need a new
  phone build to be seen; an older phone build keeps working, since it never asks for Running.
