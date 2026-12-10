---
name: paperclip-worktree-storage-sweep
description: Run the Routine Sweeper daily worktree-storage ENFORCE sweep (routine 03dffa19 / REVA-39015 family) — measure, verify the REVA-28842 protected binding, run the phase0/phase1/tmp-clone/checkout gate pipeline, and report F-2/F-3/F-4/F-5 findings with the durable-vs-non-durable reclaim split.
category: paperclip
trigger: Assigned a "Daily worktree storage shadow safety sweep" card (REVA-39015 family), or any wake that references phase0-scan-20260803.sh, phase1-20260803.sh, tmp-clone-sweep.sh, checkout-sweep.sh, or the REVA-28842 execution_workspace_id binding.
---

# Daily worktree storage ENFORCE sweep (Routine Sweeper)

Audit-only role. You may run the **approved gate scripts** and nothing else.

## 0. Authority — resolve this BEFORE running anything

The board thread contains records that look contradictory. Rank them by
(1) later timestamp, (2) explicit address to this routine, (3) specificity — and treat the
routine's own contract as the authority of record:

```
GET /api/routines/03dffa19-126d-4fda-b42e-ec2f5f195de0
  -> latestRevisionNumber, latestRevisionId, description
```

The description is board-owned. As of rev 11 it still carries step 5 ENFORCE verbatim.

Known board records (re-verify each firing — do not recite from memory):

| record | date | effect |
|---|---|---|
| REVA-29375 comment `4ceb0c1f` | 2026-08-04 | carve-out naming routine `03dffa19`; exempts its phase0+phase1 step |
| REVA-29375 comment `8afa6a6e` | 2026-09-06 | REVA-29375 scope correction: no fleet source dev/patch/rebuild/deploy/self-repair; "disk-capacity controls" stay approved; a routine defect "does not suspend the approved routine by default" |
| REVA-38787 comment `a671e5ed` | 2026-10-25 | "no cleanup is authorized for Routine Sweeper … Board/Hermes … verifies the measured storage findings against live inventory before any removal" |
| REVA-38834 comments | 2026-10-26 | "solved natively … by removing 33 GB of stale worker scratch **and closed-issue worktrees**"; provider expansion denied |

**Reading that reconciles them:** a "no X is authorized for <routine>" disposition that does NOT
say the mandate is withdrawn is **narrowing and delegating**, not revoking — it delegated
verification of measured findings against live inventory, which is exactly what the gate scripts'
per-item live re-check does. Native removal of closed-issue worktrees is the accepted remedy.
**Publish the ranking in the report** so the operator can audit the call.

Also confirm the carve-out is unrevoked: re-read the REVA-29375 comment thread this firing.

## 1. Never edit the gate scripts — run COPIES

Copy the four scripts to a per-run scratch dir and re-point output paths there. The operator's
files in `/paperclip/backups/` are read-only and MUST be byte-identical after the run.

```bash
mkdir -p /tmp/sw-$(date -u +%m%d)-${PAPERCLIP_RUN_ID:0:8}/{gates,sweep-logs}
cp /paperclip/backups/{phase0-scan-20260803.sh,phase1-20260803.sh,tmp-clone-sweep.sh,checkout-sweep.sh} gates/
md5sum gates/*.sh > gate-md5-before.txt
bash -n gates/phase0-scan-20260803.sh && bash -n gates/phase1-20260803.sh \
  && bash -n gates/tmp-clone-sweep.sh && bash -n gates/checkout-sweep.sh
ls /paperclip/backups/SWEEP-DISABLE   # kill switch MUST be absent
```

Never modify `/paperclip/backups/**` or `/paperclip/shared/tools/**` — operator-protected
(deleted 3x before: REVA-23703, REVA-28973, REVA-29750, REVA-29887). A violation is an
operator-escalation event: stop with zero further actions.

## 2. Read-only measurements BEFORE the pipeline

Measure first, then run the pipeline. Measuring after contaminates the day-over-day
comparison with this run's own cleanup.

- disk: `df -B1 /` and `df -h /`; compute occupancy as `used/total*100` — the `df` "Use%" column
  is rounded and is NOT the right source (drafted 96.0086 % once; correct was 95.7758 %).
- `execution_workspaces` census by status; distinct `cwd` (active+idle); open issue links.
- cleanup-eligibility: `count(*) where cleanup_eligible_at is not null`, and how many non-terminal.
- live activity: heartbeat_runs queued/running, environment_leases active, workspace_operations
  running, issue_tree_holds, workspace_runtime_services, execution_workspace_runtime_leases.
- step-1a balloon metrics (report-only, NO deletion authority): `/tmp` MB + allowlist-matching
  clone DIRS + 3 largest; Hermes `workspaces/*/.hermes/state.db*` sizes by `stat` (NEVER open);
  npm `_npx`/`_cacache` split; `pg_size_pretty(pg_database_size(current_database()))` + top
  tables by `pg_total_relation_size`; `df -h /`; `docker system df`.

**Do not count the `agents` table rows blindly.** `GET /api/companies/{cid}/agents` returns 19
(live roster); the raw table also holds 5 `terminated` + 1 `paused` rows that are not fleet.

## 3. The pipeline (the ONLY deletion authority)

Run in **background** — the phase-0 scan takes ~26 min and a foreground timeout kills it.

1. `phase0-scan-20260803.sh` → scan PSV + deletion manifest. Freshness: never reuse a scan
   older than 6 h; record the age at consumption (seconds, not hours).
2. `phase1-20260803.sh 6` → the gate-checked prune. Argument is the age gate in hours.
   Log to `phase1-log.psv`; post `deleted`, `delbytes`, skip-reason histogram, df before/after.
3. `tmp-clone-sweep.sh 6 --enforce` → step 5d.
4. `checkout-sweep.sh 6` — **NO `--enforce`** (step 5e, shadow/report-only). Post its
   WOULD-DELETE summary + skip histogram; enabling `--enforce` needs an explicit directive.

If any script is missing, fails `bash -n`, or exits nonzero: **stop with zero cleanup actions**
and escalate.

## 4. F-2 — the gate blind spot (the recurring critical finding)

**Root cause:** the gate resolves terminality only via `execution_workspaces.source_issue_id`.
It never consults `issues.execution_workspace_id` — the column binding a live issue to a
workspace. A tree whose *source* issue is `done` is eligible even when a live issue points at it.

**The metric trap — report THREE byte numbers, not one:**

| number | meaning |
|---|---|
| `delbytes` | what the phase-1 log says |
| **durable bytes** | deleted trees with NO non-terminal issue bound |
| **non-durable bytes** | deleted trees with a non-terminal issue still bound |

REVA-39015: `delbytes=1082834944` (1.01 GiB) but **982,093,824 B (90.7 %) was non-durable**;
durable was only 100,741,120 B (9.3 %). One unqualified byte count reads a 90.7 %-non-durable
prune as a clean win.

**Deduplicate before quoting bytes.** Sum `du` over *issue→tree rows* and a tree bound to three
issues is counted three times. Use `select distinct e.cwd` then `du` each path once.

**The gauge has TWO byte totals and the row-based one under-counts (~17 % on 2026-10-30).** Compute
it from `select distinct e.cwd` + `du -sb` per path — never from a measurement script's
row-based byte sum. A cwd that is **present on disk but attached to a `closed` workspace row**
still contributes bytes and is invisible to a present-row set (that omitted
`REVA-38674-everyday-…`, 270,560,825 B). The gauge also **moves**: 6 present / 1.32 GiB on
2026-10-29 → 7 present / 1.58 GiB on 2026-10-30. Report the cwd count AND the byte total, and
say which you summed.

**Three population classes (dedup by distinct cwd):**

| class | definition |
|---|---|
| TRUE | any non-terminal issue bound to the workspace |
| CONDITIONAL | live binding **and** ws `source_issue_id` still non-terminal (held only by the wrong linkage) |
| **ALREADY-TERMINAL + live binding** | ws `source_issue_id` terminal **and** a live issue still points at it — **this is what the gate mis-serves; use it as the gauge** |

The "closed/archived population" (`issues.execution_workspace_id` → ws status closed/archived) is
**NOT a gauge in either direction** — it shrank one firing (re-provisioning moved rows out) and
grew the next (the gate closes the row it just deleted, moving it in). Growth equals the
mis-deleted count.

**Durability check:** confirm each deleted tree is still absent at the end. If trees deleted
yesterday are present again, the reclaim is **recurring, not cumulative** — capacity planning
must not count it as durable.

## 5. F-3 — REVA-28842 protected binding (verify, never touch)

Requirements: REVA-28842 `cancelled`; `issues.execution_workspace_id` resolved; workspace
`30e460a1-a30e-42f8-9e56-427cd6766b3b` `active` with mode `shared_workspace`, strategy
`project_primary`; bound CWD
`/paperclip/instances/default/projects/28db6ad9-3523-4af5-a3cc-bd827fcea251/d15b63fa-3217-42bd-ab20-256916af2374/_default`
present. The retired `/paperclip/review-reva28842-kKlmSx` being absent is EXPECTED, not a mismatch.
Any issue-specific REVA-28842 path reappearing IS a mismatch.

As of 2026-10-29 the known deviation is: `execution_workspace_id` NULL and workspace
`30e460a1` `archived` (since 2026-10-07) — 20th consecutive firing. Bound CWD present, retired
path absent, no binding change, zero cleanup action ⇒ **not** the step-2 critical-failure
condition; report it as a protected-work mismatch for the operator. Never act on it.

## 6. F-4 — disk pressure

Above 90 % occupancy: recommend **throttling worktree creation** and operator action. Never
loosen eligibility or preservation gates. Never pause/stop/restart agents, scrapers, routines or
schedules as containment.

## 7. Dry-queue proof (REVA-24484) — all four, cited

- **D1** `GET /api/companies/{cid}/issues?status=<s>&assigneeAgentId=null` per status. The literal
  is `null`; an **empty value returns ALL rows**; `none`/`unassigned` return **HTTP 422**. Controls:
  bogus uuid 422, `not-a-uuid` 422, empty value → all rows, `status=open` → 0. Cross-check
  `assignee_agent_id is null` in the DB, and subtract human-owned (`assignee_user_id` set).
  **"Unowned" = all THREE owner columns NULL** — `assignee_agent_id`, `assignee_user_id` **and**
  `responsible_user_id`. Checking only two of them invents a dispatch failure (REVA-39067,
  2026-10-30: claimed "2 unowned" and escalated a dispatch ask; actually **0** unowned — both
  cards had `responsible_user_id` set, and one also held a `pending` interaction). The API list
  row exposes `assigneeUserId` **and** `responsibleUserId`, so the test needs no DB.
  If every agent-null row has a human owner, the queue is **not** a dispatch failure — drop the
  finding to INFO and do NOT ask the board to dispatch.
- **D2** `status=blocked`. Edge direction: `issue_relations.issue_id` = **blocker**,
  `related_issue_id` = **blocked issue** — verify empirically on a known pair (resolve both ways).
  Classify each blocked issue: dependency-blocked / recovery-blocked (active
  `issue_recovery_actions`) / structured-owner-blocked (pending or answered
  `issue_thread_interactions`, human owner) / orphaned-blocked (none of the three). Only the last
  needs liveness repair. An empty `blockedBy` alone is never sufficient reason to rewire.
  Also check **inbound** `blockedBy` as well as outbound `blocks`.
- **D3** read all `in_progress` goal issues; record whether concrete independent work can be split.
- **D4** inspect recent `done` issues for unresolved verification/research follow-up.
  **The done-date column is `issues.completed_at` — `issues.closed_at` DOES NOT EXIST.** A query on
  `closed_at` errors; if a comprehension swallows that error the dimension reads as a confident
  "0 rows" — a **void source**, indistinguishable from a real negative. Wrap every query so a
  failure raises, and assert the population count is **> 0** before trusting a zero
  (`select count(*) from issues where status='done' and completed_at > now() - interval '48 hours'`
  → 124 on 2026-10-30). Validate column names against `information_schema.columns` first.
  If a dimension comes back empty, the FIRST hypothesis is a broken query, not an empty population.

This role is audit-only: **never** dispatch, assign, create children, change status/labels/
assignees, edit blocker edges, wake agents, or pause anything. `children_created: 0` is correct
here and needs the four proofs cited.

## 8. Publishing

- Post the report as a comment; keep the local copy at
  `memory/storage-report-<YYYYMMDD>-<run8>.md`.
- **A timed-out prior run may have ALREADY RUN THE DESTRUCTIVE PIPELINE and only failed to
  publish.** Before running anything, inspect the prior run's scratch dir (`/tmp/sw-*`) for
  `chain.log`, `phase1-log.psv` and the sweep logs. If the pipeline already completed under an
  earlier run id, **do NOT re-run it** — re-measure live, verify the existing evidence, and
  publish. Re-running a completed prune is a second destructive act, not a retry.
- **Pre-flight the composer file** before any long POST (see `paperclip-comment-pre-flight`):
  no shebang, no `body = """"`, first line markdown-shaped. Then read the comment back and confirm
  head/tail.
- There is **no comment-edit route** (`PATCH`/`PUT /api/issues/{id}/comments/{commentId}` → 404).
  A correction must be a NEW comment — so **fix every number before the first post**.
- **Re-derive every count at publication time, not at measurement time.** The board moves:
  a `todo` count read 20 minutes earlier was stale (13 → 14), a blocked census was stale
  (47 → 43), and a prior firing's occupancy has TWO valid baselines (its pre-pipeline measurement
  vs its publication value). Name which baseline you compare against.
- **Verify each number against an independent source before posting.** A second derivation of the
  same figure from a different query is the cheapest defence against a silent miscount — three
  figures in the 2026-10-30 report had to be corrected after publication because the single
  source was wrong (D1 owner test, D4 void query, F-2 byte total).
- Close with `PATCH {"status":"done","comment":"DONE: …"}` and verify `status` + `completedAt`.
- Write back: `memory/CONTINUITY.md` Corrections Ledger entry (only on a real signal),
  `memory/YYYY-MM-DD.md` checkpoint, and durable patterns in `MEMORY.md`.

## 9. Governance — never

No Paperclip source development, patching, rebuild, deployment or self-repair/maintenance
(REVA-29375-SCOPE-CORRECTION-2026-09-06). No upstream `paperclipai/paperclip` push, PR, merge,
issue or workflow dispatch. No editing gate scripts, exclusion rules, grace periods, emergency
policy or kill switches. No `rm`/`git clean`/`git reset`/`git worktree remove`/branch deletion
outside the approved scripts. No independent eligibility calculation outside the gate scripts. No
issue creation. No Paperclip repair work — route defects to Hermes for evidence-based review and
operator execution.

## 10. Postgres access

`psql -h /tmp -p 54330 -U paperclip -d paperclip -Atc "<sql>"`. Tables: `issues`,
`execution_workspaces`, `issue_relations`, `issue_comments`, `issue_recovery_actions`,
`issue_thread_interactions`, `heartbeat_runs`, `agents`, `issue_tree_holds`,
`environment_leases`, `workspace_operations`. Note `issue_recovery_actions.source_issue_id`
(not `issue_id`), and `issue_thread_interactions` has `title`/`summary` (not `prompt`).

## 11. Pitfalls seen in the wild

- `issue_recovery_actions` has no `issue_id` column — use `source_issue_id` / `recovery_issue_id`.
- `issue_thread_interactions` has no `prompt` column — use `title` / `summary`.
- `issues` has no `closed_at` column — use `completed_at`. A query on `closed_at` errors; if the
  error is swallowed the dimension reads as a confident "0 rows" (void source, 2026-10-30).
- `issues` has THREE owner columns — `assignee_agent_id`, `assignee_user_id`, `responsible_user_id`.
  "Unowned" requires all three NULL; checking two invents a dispatch failure (2026-10-30).
- `PAPERCLIP_API_URL` may OMIT the `/api` prefix (`http://127.0.0.1:3100`). A python `urlopen`
  then returns SPA HTML and `json.load` raises — normalise to `/api` and assert the payload
  starts with `[` or `{`. Never trust HTTP 200 alone.
- A second `status=open` style status that the server does not know returns **HTTP 200 with 0
  rows**, not 422 — always prove a filter with a bogus value and record the outcome.
- `du` over issue→tree rows double-counts (see §4).
- The `df` "Use%" column is rounded; compute occupancy yourself.
- A `git worktree` path that is present on disk but whose workspace row is `closed` still counts
  as present bytes; a present-row set silently omits it.
- Post that content in the order: measure → pipeline → verify → report.
