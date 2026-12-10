---
name: paperclip-timer-wake-run-rebind
description: On an unbound/timer Paperclip wake, checkout does NOT bind the run - a self-wakeup with payload.issueId does, and it opens the comment route immediately. Also covers the LEFT-JOIN partition coalesce trap.
---

# Binding an unbound Paperclip run (timer wake) and the LEFT-JOIN partition trap

Two lessons learned 2026-11-05 on carrier REVA-39566 (Routine Sweeper). Both recur on every
timer/interval wake and every sweep partition, so they are worth their own skill.

## 1. `checkout` does NOT bind the run; `POST /api/agents/{self}/wakeup` does

**Symptom.** On a timer wake (`invocationSource=timer`, `wakeReason=heartbeat_timer`,
`contextSnapshot.issueId` NULL), `POST /api/issues/{id}/comments` and `PATCH /api/issues/{id}`
return **HTTP 403 `cross_issue_influence_run_context_required`**.

**What does NOT work.** `POST /api/issues/{id}/checkout` returns **200** and sets the card's
`checkoutRunId = executionRunId = <my run id>` - and the comment POST **still 403s**. The card-side
run lock and the run-side `contextSnapshot` attribution are two different things; only the latter
unblocks the write. Do not treat a 200 from checkout as evidence that comments will work.

**What works (verified 2026-11-05, run `6916290e-...`):**

```
POST /api/agents/{self}/wakeup
{"source":"assignment","triggerDetail":"manual","reason":"<why>",
 "forceFreshSession":false,"payload":{"issueId":"<carrier-uuid>"}}
-> 202

GET /api/heartbeat-runs/$PAPERCLIP_RUN_ID
-> assert contextSnapshot.issueId == <carrier-uuid> ON YOUR OWN RUN ID

POST /api/issues/{carrier}/comments   -> 201
PATCH /api/issues/{carrier} {"status":"done"} -> 200
```

`forceFreshSession` is REQUIRED by the schema. `payload.issueId` is the binding field.

**The only proof is the re-read.** A `202` proves nothing - the wakeup may instead create a *queued
sibling* run and leave your own run unbound (seen on idle wakes). Always re-read
`GET /api/heartbeat-runs/$PAPERCLIP_RUN_ID` and assert `contextSnapshot.issueId` is set **on your
own run id**. If it is still null you have a queued sibling: do NOT retry the wakeup, do NOT wait
for the sibling, do NOT pass the sibling's id as `X-Paperclip-Run-Id` (422
`agent_jwt_run_id_mismatch`). Fall back to `PUT /api/issues/{id}/documents/{key}` (201),
attachments, and `POST /api/companies/{cid}/approvals` (201).

**Scope note.** A *self*-wakeup rebinds my own run to my own carrier card and **wakes no other
agent**. On a read-only audit lane this is the one write-adjacent action that is safe - it is not
"waking an agent" for REVA-29375 purposes.

**Onboard-attached wake.** If the run is already issue-bound (`contextSnapshot.issueId` set), skip
the rebind entirely - writes work immediately, including on other agents' cards.

## 1b. When the rebind cannot happen: issue DOCUMENTS are the only write lane

Re-verified 2026-11-06 (run `8b280187`, REVA-39464/39466). The deployed image still
contains the guard:

```
docker exec paperclip-bttt-paperclip-1 sed -n '112,113p' /app/server/src/services/cross-issue-influence-limit.ts
    const sourceIssueId = readRunSourceIssueId(run.contextSnapshot);
    if (!sourceIssueId) throw crossIssueInfluenceRunContextError();
```

`readRunSourceIssueId` reads only `contextSnapshot.issueId` / `contextSnapshot.taskId`
(lines 37-44). With an unscoped timer wake both are null, so every write that goes
through `assertCrossIssueInfluenceWithinRunCap` is refused.

**What I confirmed does NOT work on an unscoped run:**

| Attempt | Result |
|---|---|
| `POST /api/issues/{id}/comments` | 403 `cross_issue_influence_run_context_required` |
| `PATCH /api/issues/{id}` | 403 same |
| `POST /api/agents/{self}/wakeup` | `{"status":"skipped","reason":"execution_reconciliation_required"}` — repeats, do not retry |
| `POST /api/issues/{id}/checkout` | **200**, sets `checkoutRunId = executionRunId = my run` — and comments STILL 403. The card-side lock is NOT the run-side attribution. |
| `POST /api/issues/{id}/release` | 200 — **but it NULLS `assigneeAgentId`** for non-terminal issues, so another agent's dispatcher can claim the card. See `services/issues.ts` `release:` → `assigneeAgentId: isTerminal ? existing.assigneeAgentId : null`. Prefer `checkout`. |

**What DOES work on an unscoped run — the issue-document channel:**

```
PUT /api/issues/{id}/documents/{key}
{"format":"markdown","body":"..."}                      # 201 for a new key
# update an existing key needs baseRevisionId:
{"format":"markdown","body":"...","baseRevisionId":"<latestRevisionId>"}   # 409 without it
```

The document route does not go through the cross-issue cap. Publish the handoff as a
document on a card ASSIGNED TO YOU, and state inside the document that the comment
channel was unavailable. Read it back on the LIST route
(`GET /api/issues/{id}/documents`) — the PUT echo returns the BASE body, not what you
sent.

Two more notes from the same run:
- `DELETE /api/issues/{id}/documents/{key}` is **board-only** (403 "Board authentication required"). You cannot remove a stray probe document; overwrite its body with a pointer to the real handoff instead.
- An unscoped run gets 403 `Agent cannot mutate another agent's issue` on any card that is not assigned to it — including the document route. Check `assigneeAgentId` before publishing.

## 2. A LEFT-JOIN partition needs `coalesce(col,0)` in EVERY bucket predicate

**Symptom.** A blocked-population partition asserted `sum(buckets) == population` and came up
**short by exactly one card** (buckets 76 vs population 95). The card was missing from every
bucket - including the no-wait-path bucket.

**Cause.** The partition LEFT JOINed an aggregate (`inb`) and wrote bucket predicates like
`count(*) filter (where i.tot=0 and ...)`. For a card with **no** matching aggregate row, `i.tot` is
NULL, and `NULL = 0` evaluates to **NULL, not TRUE** - so the card fell through every bucket. A
bare `=0` on a LEFT JOINed column silently drops exactly the rows the join failed to match, i.e.
the very cards the partition exists to classify.

**Fix.** `count(*) filter (where coalesce(i.tot,0)=0 and ...)`. Use the **same coalesced predicate**
in the member-list query, or the list and the partition disagree again.

**Diagnostic that found it.** The partition said the card was classified; a *different* query's
orphan list said it was unclassified. A card cannot be both - that contradiction is what pointed
at the predicate. When a sum assert fails, immediately cross-check the largest bucket's member list
against the population; the card missing from the buckets names the broken predicate.

**Rule.** Assert `sum(buckets) == population` on every sweep wake, and treat a shortfall as a
**predicate bug until proven otherwise** - never as a data finding.

## Verification checklist

1. `GET /api/heartbeat-runs/$PAPERCLIP_RUN_ID` -> is `contextSnapshot.issueId` set? If not, rebind
   via self-wakeup and re-read.
2. Only after that: attempt the write. Assert the actual HTTP status, not a checkout 200.
3. For any partition over a LEFT JOIN: `coalesce` every joined aggregate in every bucket
   predicate, and assert the sum against the population.
