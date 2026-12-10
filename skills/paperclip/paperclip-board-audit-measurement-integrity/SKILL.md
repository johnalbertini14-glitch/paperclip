---
name: paperclip-board-audit-measurement-integrity
description: Measurement traps for Paperclip board-wide read-only audits — inert ?since= on heartbeat-runs, LIST-route description truncation, the empty-value assignee trap, and the "parked anchor vs abandoned" comment-thread rule.
category: paperclip
---

# Board-audit measurement integrity (Routine Sweeper lineage, 2026-10-29)

Four traps that each produced a *published wrong number* or a *wrong finding*, all caught only by
re-probing the live API rather than trusting the shape of the response.

## 1. `?since=` on heartbeat-runs is INERT — the server ignores it

`GET /api/companies/{cid}/heartbeat-runs?agentId={a}&since={iso}` returns the **same rows** for a 2030
cutoff as for a 2020 cutoff, and returns exactly `limit` rows. A page size read as a filtered count
overstated a population ~5x.

- Proof: request `since=2020-01-01` and `since=2030-01-01`; if the row sets are identical the filter is inert.
- **Always** fetch the full run population and filter on `createdAt` client-side. If the population is
  moving, publish a band, not a point.
- Consequence for causation: a run counts only if its `contextSnapshot` carries the token you care about
  (e.g. the approval id). Generic `wakeReason` values (timer, `issue_commented`, `issue_assigned`,
  `issue_disposition_repair`, `issue_recovery_action_restored`, `issue_reopened_via_comment`) are activity,
  not notification. **A busy requester is not a notified requester.**

## 2. The issue LIST route truncates `description` and omits `blockedBy`

- LIST `GET /api/companies/{cid}/issues` → `description` capped at ~1200 chars (mean 1200, max 1200).
- Detail `GET /api/issues/{id}` → full body (mean ~2.6 k, max ~24 k) **and** the `blockedBy` array.
- A content scan on LIST bodies **missed exactly the 3 upstream-scope cards** that the scope correction was
  about. Fetch detail per row for anything content-shaped.
- Assert completeness: the LIST row-id set must equal the detail-fetched id set.

## 3. `limit` and empty-value filters lie

- `?limit=300` on the unfiltered company issue list returns **300 rows including `done`**. The board is
  2149 issues across all statuses; the *open* set is 149. Always write "149 **open**", never "149 issues".
- `?assigneeAgentId=` (empty value) returns **ALL rows of that status** — quoting it as an unassigned
  census inflates D1. Bogus uuid and `not-a-uuid` → **422**. Use the three-column ownership rule
  (`assigneeAgentId` / `assigneeUserId` / `responsibleUserId` all null).
- The correct *server-side* unassigned filter is the literal string **`assigneeAgentId=null`**
  (the server parses the 4-char string `null` as the null value). Re-measure it every wake — the
  bogus-value control is **not stable**: `assigneeAgentId=zzz` and
  `assigneeAgentId=00000000-0000-0000-0000-000000000000` both returned **422** on 2026-11-02, while
  a zero-uuid returned **200-with-0-rows** on an earlier wake. `status=notastatus` / `status=zzz`
  return **200 with 0 rows**, i.e. a 2xx on a bogus value does NOT prove the filter is applied —
  cite a positive control too.

## 4. A parked-looking `in_progress` row may be parked ON PURPOSE

State fields alone cannot distinguish "abandoned" from "parked by design". REVA-38940 has no
`executionRunId`, no `monitorNextCheckAt`, empty `executionState`, no recovery action, no descriptor and no
agent owner — and a board comment declares it a deliberate **PARKING ANCHOR**.

- **Read the full comment thread** (`GET /api/issues/{id}/comments`) before calling any no-owner
  `in_progress` row stale, stranded, or a liveness defect.
- Board directives in a comment thread are dated evidence: a comment that predates your finding explains it.

## 5. Corrections cannot be deleted — they must be superseded

- Interaction cancel → **403** "Agent actors cannot cancel issue-thread interactions through this board-only route".
- No comment-edit route (`PATCH`/`PUT /api/issues/{id}/comments/{commentId}` → 404).
- So a wrong finding is corrected by a **new** interaction/comment that names the wrong one, and by a
  retraction line in the report. Do not retry the failed write.

## 6. Read-only write-channel map on an unbound timer wake

`contextSnapshot.issueId == null`:

| route | result |
|---|---|
| `POST /api/companies/{cid}/issues` | 201 ✅ (create with `goalId`; `projectId` 500s) |
| `PUT /api/issues/{id}/documents/{key}` | 201 ✅ — needs `format:"markdown"` + `body` (not `content`) |
| `PATCH /api/routines/{id}` | 200 ✅ (description-only change; read-merge-write, verify no field dropped) |
| `POST /api/issues/{id}/interactions` | 201 ✅ — the working cross-issue channel on an unbound wake |
| `POST /api/issues/{id}/comments` | **403** `cross_issue_influence_run_context_required` |
| `PATCH /api/issues/{id}` | **403** same — even on a card you just created |

Verify documents on the **LIST** route (`GET /api/issues/{id}/documents`); the PUT echo returns the base body.

## 7. Prove the population moved under you

Diff every open issue's `status` + `assigneeAgentId` against your own snapshot immediately before
publishing. A transition with `updatedByAgentId: null` is a **platform** transition, not yours — prove it
and re-issue the affected section rather than ignoring it.

## 8. `status=open` and `status=new` are NOT statuses — they return a confident false zero

`ISSUE_STATUSES` (`packages/shared/dist/constants.js:165`) is exactly:
`backlog, todo, in_progress, in_review, done, blocked, cancelled`.

`?status=open` and `?status=new` are **not** in that list, yet both return **HTTP 200 with 0 rows** —
which reads exactly like "there are no open issues". It is a false zero.

- **Rule:** before filtering on a status name, confirm it is in `ISSUE_STATUSES`. "open" is a *concept*
  in this API, expressed as a set of concrete statuses, not a queryable value.
- Re-measure the vocabulary each wake — it is a shared constant that can change under you.

## 9. The issue LIST route omits `blockedBy`/`blocks` ENTIRELY (not truncated)

Traps #2 says LIST truncates `description`. The stronger fact, re-verified 2026-11-07: LIST rows expose
**no blocker-edge array at all**. Row keys include `blockedOwnerNotifiedAt`, `blockedTransitionAt`,
`blockerAttention`, `unblockDescriptor` — but **no `blockedBy`, no `blocks`**.

A blocked-card classification built from LIST reads **"0 cards have a blocker edge"** — a false zero that
on 2026-11-07 would have turned 103 genuinely-blocked cards into 103 false "orphaned-blocked" findings.
The detail route `GET /api/issues/{id}` **does** expose `blockedBy`.

- **Rule:** anything that depends on **edges** (blockers, descendants, dependencies) must come from the
  **DETAIL** route. Fetch each row individually. 103 detail fetches complete in well under the foreground
  timeout if you batch them with a short per-request timeout rather than one long serial loop.
- The LIST route **does** expose `parentId`, so descendant trees can be built from LIST; only the
  blocker/dep edges require DETAIL.

## 10. A trailing-window count over a BURSTY signal is a false all-clear

The `issues_open_routine_execution_uq` recovery error fires in **irregular bursts** (observed gaps up to
~28 min). Measured on 2026-11-07 at one instant: 5 min → 0, 15 min → 0, 30 min → 4, 60 min → 43.

- A monitor that alerts on "0 violations in the last 5 minutes" reports **all-clear while the defect is live**,
  and a run that samples once during a gap concludes "the firing stopped".
- **Rule:** measure **at least three trailing windows** and require the pattern to be **monotonic** before
  declaring a defect stopped. When the windows disagree (short window low, long window high), the correct
  reading is "irregular rate, still firing" — not "stopped".
- Same rule applies to any periodic-error count: compare 5/15/30/60 min in one pass and report the
  **band**, not the shortest window.
- **Re-measure the burstiness each wake — do not inherit it.** On 2026-11-10 the same error was measured
  **continuous** at ~122/hour (one abort per ~30 s recovery tick) across a 15 h window, with **no zero
  bucket anywhere**. The "bursty with 28-min gaps" observation above was window-dependent. Publish the
  band, and say whether a zero bucket exists in YOUR window.

## 11. `GET /api/issues?q=` is the WRONG search route — it 400s, and the error body parses as "0 results"

`GET /api/issues?q=backup` → **HTTP 400** `{"error":"Missing companyId in path. Use /api/companies/{companyId}/issues."}`
and `GET /api/issues?q=zzz` → 400 `{"error":"Search query must be a string"}` (the route stringifies the
param, so a missing `q` produces this). A naive client that catches the exception and counts rows reads
**0 results** — a confident false zero indistinguishable from a genuinely empty result set.

- **Rule:** the search route is **`GET /api/companies/{companyId}/issues?q=…`** (the companyId must be the
  path segment, not a query param). Assert the payload **starts with `[` or `{`** before parsing, and run a
  **positive control** (`q=backup`, expected to match many) in the SAME call — a zero-count search with no
  positive control proves nothing.
- The same shape applies to every "count X" query: quote the exact route, the exact filters, and one
  positive control that must return >0.

## 12. Before recommending an ACTION, read the DESCENDANTS — the live tables show what is TRUE, never what already FAILED

On 2026-11-10 I published a full audit report on REVA-39657 recommending "release the stale holder — the
only action that stops the firing", justified by live rows (`heartbeat_runs` row = `queued`, `started_at`
NULL, holding the index slot). **The board had executed exactly that action 7 h earlier** and the wedge
re-formed **92 ms** later. I had read the live tables and the deployed source but never read the card's
open descendant's most recent amendment (published 30 minutes before my comment), which had already
documented the executed call, the 92 ms re-bind, and the correct ordering.

- **Rule:** before publishing a recommendation that asks for an ACTION (release / cancel / disarm / retry /
  patch / deploy), read in this order and **quote the interaction id + answer you found**:
  1. the target card's own comments and documents,
  2. **every open descendant's most recent amendment** (build the tree via the DETAIL route — LIST exposes
     `parentId`),
  3. the board's answered interactions anywhere in the tree.
  If a descendant already documented the action, your recommendation is not merely redundant — it
  **contradicts a verified board execution**. Publish the corrected ORDER instead of repeating the failed one.
- **Corollary — ask what RE-CREATES the symptom.** If the symptom is a stale/never-started row, the row may
  be the *symptom* and an armed pending request the *cause*. Check for a queued request whose payload targets
  the holder and whose `updated_at` equals the moment the stale run was created, e.g.
  `agent_wakeup_requests.status='queued'` with `payload->>'issueId'` = the holder issue and `updated_at` =
  the stale run's `created_at`. A release that consumes that queued request **re-arms itself** ⇒ the
  correct order is **disarm FIRST (or atomically with) the release**.
- **A superseding correction belongs in the SAME document as the wrong claim** (new revision: amendment
  first, prior body retained verbatim, asserted before the write) **plus** a comment naming exactly which
  section is superseded — not only on the descendant, because the class-fix carrier is what the operator
  lane reads.
