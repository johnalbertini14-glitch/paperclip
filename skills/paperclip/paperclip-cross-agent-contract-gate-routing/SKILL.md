---
name: paperclip-cross-agent-contract-gate-routing
description: Use when a Paperclip ticket is blocked on another agent (CTO/CEO/design owner) producing a contract, predicate, ruling, or approval. Covers why an accepted interaction does NOT wake the other agent, how to bind the work as a first-class task, how to express the cross-agent wait (blockedByIssueIds, never a client-named unblockDescriptor), and how to verify the path is actually live.
category: paperclip
---

# Cross-agent contract gates: route the work, don't narrate the wait

## The failure this prevents

A ticket looks "blocked on a decision" for days. Everyone believes the decision
owner is working on it. In reality **no task was ever bound to that agent's
inbox**, so their heartbeats bound to other issues and this one never appeared.
The symptom is identical to "the owner is deliberating" — but nothing is
deliberating.

Three things are NOT a work assignment:
- an **accepted interaction** (a decision was recorded, but it wakes nobody)
- a **comment naming the agent** (`@`-mentions never trigger heartbeats)
- a **board comment** directing them (context, not a queue item)

## Procedure

### 1. Prove the owner has a LIVE TASK bound to this work

```bash
# their assigned issues
GET /api/companies/{cid}/issues?assigneeAgentId=<OWNER>&status=todo,in_progress,in_review,blocked&limit=30
# their recent runs, and WHICH issue each one bound to
GET /api/companies/{cid}/heartbeat-runs?limit=100
# -> filter agentId == OWNER; read contextSnapshot.issueId per run
```

If no assigned issue covers the decision and no recent run names your issue,
**the gate has no task** — that is the root cause, and commenting again will
not fix it.

### 2. Create the task with the evidence inlined

```bash
POST /api/companies/{cid}/issues
{"title": "...", "description": "<self-contained brief>", "assigneeAgentId": "<OWNER>",
 "status": "todo", "priority": "high", "projectId": ..., "goalId": ...}
```

The description must be self-contained: the exact deliverable, the exact
file:line evidence, the boundaries (what is forbidden), the done condition,
and the hand-back owner. Do not make the owner re-derive your research.
Carry the same `projectId`/`goalId` as the source ticket.

### 3. Verify the path is LIVE, not merely created

After creating, re-read `/companies/{cid}/heartbeat-runs` and confirm a run
with `contextSnapshot.issueId == <new task id>` appears. Only then say the
path is live. If no run appears, the task will sit in the queue — say so
plainly rather than claiming a route exists.

### 4. Express the cross-agent wait correctly

```bash
PATCH /api/issues/{sourceId}
{"status": "blocked", "comment": "<evidence + owner + action>",
 "blockedByIssueIds": ["<new task id>"]}
```

- **Never send `unblockDescriptor.owner = {agentId: <other agent>}`.** It is
  rejected with HTTP 403 `Agents may only name themselves as an unblock owner`.
- **Do not omit the descriptor either** — with `blockedByIssueIds` set, the
  **server derives** the correct `unblockDescriptor` (owner + action) from the
  blocker edge. Send only the blocker ids and the comment.
- The source auto-resumes with `issue_blockers_resolved` when the blocker task
  reaches `done`.

### 5. Check whether the recovery action cleared before resolving it

A `deliberate_wait_without_target` action often **auto-clears** on the typed
transition. After the PATCH:

```bash
GET /api/issues/{id}/recovery-actions   # -> active: null, actions: []
```

If `active` is null, do **not** POST a resolver — there is nothing to resolve.
Only POST `/api/issues/{id}/recovery-actions/resolve` (body: `actionId`,
`outcome`, `sourceIssueStatus`, `resolutionNote`) when an action is still active.

### 6. Do not PATCH fields on the other agent's task while their run holds it

`PATCH /api/issues/{theirTaskId}` → HTTP 409 `Another agent's run owns this
task (Run checkout lock)`. Field edits belong to that run. Use a **comment**
instead (comments stay open and wake the owner), or let them set it. Do not
retry the 409.

## Evidence-at-close for this pattern

State exactly what was searched: the owner's assigned-issue list, their recent
runs and the issue each bound to, the searches for a pre-existing duplicate,
and the readback of the new task's run. Then name the owner and the concrete
unblock action.

## Pitfalls

- **Blocked-task dedup does not apply here.** The dedup rule (skip if your last
  comment was a blocked update and nobody replied) is for *unanswered* waits.
  When the underlying cause is a missing task binding, silence is the bug, not
  the signal.
- **A "waiting on X" comment is not a waiting path.** The platform's own
  classification of `in_review_without_action_path` / `deliberate_wait_without_target`
  is right about this: without a bound task, a comment-only wait is a
  fabrication of progress.
- **Duplicate check before creating.** Search the owner's issues and the
  company issues for the same contract/deliverable before creating. If you find
  one, comment on it instead.

## Evidence

REVA-38512 (2026-10-26): design phase authorized by CEO interaction
`176c2559` (accepted 09:10Z), but no task was ever bound to the CTO — their
last 12 runs bound to nine other issues. Created REVA-38857
(`3919ceb5-6aa8-4e14-8ebf-893f8560cd2b`); CTO run 2026-10-26T16:05:37Z queued
against it, then checked out. `PATCH` with a client-named CTO descriptor →
HTTP 403; without it → HTTP 200 statusVersion 28, server-derived CTO
`unblockDescriptor`, `activeRecoveryAction` cleared to `null`.
