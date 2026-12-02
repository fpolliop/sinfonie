# Keep it mergeable: an agent that looks after open pull requests

Feedback #50 ("monitor PR and address / resolve comments, issues etc. (keep it mergeable)"),
2026-09-08. Status: plan, 2026-10-01.

## Problem

Opening the pull request is where most of the waiting starts. CI fails, a reviewer leaves comments, `main`
moves and the branch conflicts. Each of those needs someone to notice, then go back to the workspace and
ask the agent to deal with it. Sinfonie already has the pieces, just not tied together:

- `github.repoPrStatus`: the PR, its checks, review decision, mergeable state and review threads.
- The workspace agent, which can fix code, commit and push (`sendToWorkspace`).
- Review fix rounds (`reviews.fixFindings`, `iterate`), which apply findings and push.
- Stage automation (PR opens: In review; merged: Done), notifications, the Maestro brief and trail.
- Team guardrails (`rules`) and cost modes (Budget/Lean caps).

## Goal

Per workspace (or per PR), a **Keep it mergeable** switch. While it's on, Sinfonie watches the PR and,
when something needs doing, has the workspace's agent do it within limits you set, then tells you what
it did.

## What it watches and what it does

| Signal | Detected from | Action |
|---|---|---|
| A check fails | `statusCheckRollup` → failure | Agent reads the failing job's log (`gh run view --log-failed`), fixes the cause, commits, pushes |
| New review comment / changes requested | Unresolved review threads newer than the last round | Agent addresses each thread, replies on it saying what changed, and resolves it **only** when the reviewer's request is fully met |
| Conflicts with the base branch | `mergeable = CONFLICTING` | Agent merges or rebases (per team rule) and resolves conflicts; ambiguous conflicts stop and ask |
| Behind base, required to be up to date | `mergeStateStatus = BEHIND` | Update the branch (`gh pr update-branch`) |
| Flaky check | The same check passes on re-run | Re-run once; a second failure is treated as real |
| Approved, green, mergeable | All of the above clear | Notify "Ready to merge" (merging stays a person's call unless the team turns on auto-merge) |

## Guardrails (the important part)

Everything here leaves the Mac (pushes, comments, resolved threads), so the design guide's rule applies:
**confirm what leaves the Mac**, unless the person explicitly turned that confirmation off.

- **Autonomy, per workspace**: *Propose* (default) means the agent prepares the fix and a one-click card
  asks to push and reply. *Act* means it pushes and replies on its own, within the limits below. Guided
  users only get Propose.
- **Limits**: at most N rounds per day (default 3) and a spend cap per round (reuses the Budget
  per-turn cap). It also stops after the same failure survives two rounds, and never force-pushes.
- **Scope**: only PRs from Sinfonie workspaces, and only branches the user opened. Never someone else's PR.
- **Never**: dismiss a review, resolve a thread the reviewer did not get an answer to, change CI
  config to make checks pass, or touch protected branches.
- Team rules can require Propose for a space (for example production repos).

## Design

- `src/main/services/babysitter.ts`: one poller (every 3–5 min with backoff, on wake, and on focus)
  over workspaces with the switch on. It diffs the PR state against the last seen state, so it acts on
  what *changed*, not on everything every time.
- A round is a normal agent turn in the workspace, so it shows in the chat, in Running (#65) and in the
  usage ledger. The prompt carries the exact failing log excerpt or the thread text and the rules above.
- After a round: a trail entry in the Maestro brief ("Fixed the failing lint check on #412 and
  replied to 2 of Marta's comments"), and a desktop notification when something needs the person.
- UI: the switch and autonomy level in the workspace's PR area and in the status pill menu; a small
  "Watching" badge on the workspace; history of rounds in the PR area.
- Maestro: `babysit_pr(workspaceId, on, autonomy)` and the brief entries. A Home views action
  (`keepMergeable`) builds on the existing `fixWithAgent`.

## Phases

1. **Watch and propose**: poller, state diff, failing checks and new review threads, *Propose* cards
   only. Gets real-world signal before any autonomous push.
2. **Conflicts and up-to-date** (built 2026-10-13, `merge-update.ts`): a branch GitHub reports `BEHIND` gets an
   *Update on GitHub* card (GitHub's update-branch, a merge commit; the card says it changes the PR) or, with
   the workspace set to rebase, *Rebase locally*. *Resolve conflicts* merges (or rebases onto) the base in the
   worktree; a clean result waits for the person to push, and conflicts go to the agent with a prompt that
   resolves only mechanical conflicts and asks (AskUserQuestion) about the rest. A worktree with uncommitted
   changes is refused (never stashed or discarded); *Abort* runs `git merge --abort` / `git rebase --abort`.
   Merge or rebase is a per-workspace choice next to the switch (default merge).
3. **Act mode** (built 2026-12-01, `merge-act.ts`): a per-workspace *Propose fixes* / *Act within limits* choice
   next to the switch (experts only; guided mode and the team rule below hold a workspace on Propose, and the main
   process refuses Act when either applies). On Act, after every look the pending cards run themselves, one at a
   time: a failing check or new review threads become a normal agent turn in the workspace (chat, Running, usage
   ledger), with the Budget per-turn tool cap applied to the round; when the agent has committed and the worktree
   is clean, Sinfonie pushes the branch and, for review threads, posts the agent's own per-thread note on each
   thread signed "— via Sinfonie", resolving only the threads the agent marked RESOLVED (a reply always goes
   up first). A branch behind its base is updated on GitHub; a conflicting one is merged in the worktree, the
   agent finishes what git could not, and the finished merge is pushed. Limits: 3 rounds a day per workspace,
   the same failure (check name, thread, conflict) gets 2 rounds, only the person's own PRs (`gh api user`),
   never a force-push (a rebase style leaves the card to the person), and the prompt forbids CI config,
   protected branches and dismissed reviews. Whatever Act mode could not take stays as a card with one line
   saying why ("Left to you: …"). A trail of what left the Mac (push, replies, merge, what was left to the
   person, with the round's estimated cost) sits under the cards and feeds Maestro's digest and suggestions;
   notifications go through the existing desktop notification setting. Team → Guardrails: *Propose only*
   (`rules.mergeAutonomy`) for production spaces.
4. **Auto-merge** (built 2026-12-01, `merge-act.ts`): a team rule per space (`rules.autoMerge`, Guardrails),
   default off. After each look, a watched PR that is open, not a draft, the person's own, `MERGEABLE`, reported
   `CLEAN` by GitHub, with every check passed, no unresolved threads and an approving review (a repository that
   requires no review counts only for someone working alone, the solo Publish rule) is merged with the
   repository's own method (squash, else merge commit, else GitHub's rebase), once per head commit, never
   `--admin`. A refusal (branch protection, permissions) is written to the trail and the Ready card says why.
   Merged means Done only when every PR of the workspace is merged and nothing was added after.

## Open questions (resolved 2026-12-01)

- Merge or rebase to resolve conflicts: a per-workspace choice next to the switch, defaulting to merge (phase 2).
  Act mode only acts in merge style, because a rebase needs a force-push.
- Replies on review threads are signed "— via Sinfonie" (`VIA_SINFONIE` in `merge-prompts.ts`), and only the
  agent's own words are posted; a thread is resolved only after its reply went up and only when the agent said
  the request is fully met.
- PRs opened outside Sinfonie from a workspace's branch are watched: `gh pr view <branch>` finds the branch's
  pull request whoever opened it. Act mode and auto-merge still touch only PRs authored by the gh login on this Mac.
- Not built: a Maestro tool (`babysit_pr`) and a Home views action; the switch, autonomy and rules are set from
  the PR pane and Team → Guardrails, and Maestro sees the trail in its digest.
