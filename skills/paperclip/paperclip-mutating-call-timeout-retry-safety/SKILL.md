---
name: paperclip-mutating-call-timeout-retry-safety
description: Use when a Paperclip PATCH/POST times out client-side and you must decide whether to re-send. Establishes the outcome (server log first, never a blind retry), documents the deployed build's body-equality comment reuse guard, the Bearer-prefix 404 trap, and why the repo checkout may disagree with the running server.
category: paperclip
trigger: After any Paperclip API call that timed out, hung, or returned no HTTP status, before re-sending the same mutation. Also when a read returns 404 "Issue not found" for an issue you know exists.
---

# Paperclip mutating-call timeout & retry safety

## The failure this prevents

A mutating PATCH that times out **client-side** has an **UNKNOWN outcome**. The
server may have received it, committed it, and simply failed to get the response
back before the client gave up. Re-sending blindly is how you get a duplicate
comment, a double status transition, or a second mutation on a card the board
already saw you close.

The reflex "it timed out, so it didn't happen" is wrong. The reflex "it timed
out, so I'll send it again" is worse.

## Procedure

### 1. Do NOT re-send yet

Establish the outcome first. The server's own request log is authoritative —
it shows what was received and what status it returned.

```bash
docker logs paperclip-bttt-paperclip-1 --since '2026-10-24T14:15:00' --until '2026-10-24T14:25:00' 2>&1 \
 | grep -F '<issue-uuid>' \
 | python3 -c "
import sys, json
for line in sys.stdin:
    try: d = json.loads(line)
    except Exception: continue
    req, res = d.get('req', {}), d.get('res', {})
    u = req.get('url', '')
    if '/api/issues/' in u:
        print(d.get('time'), req.get('method'), u.replace('/api/issues/<issue-uuid>', '<ISSUE>'),
              '->', res.get('statusCode'), 'rt_ms=', d.get('responseTime'))
"
```

Reading the output:

| Log line | Meaning | Action |
|---|---|---|
| `PATCH -> None rt_ms=90206` | Request received, **no status ever returned to the client** | Mutation very likely committed — do NOT re-send blindly |
| `PATCH -> 200 rt_ms=80810` | Completed normally | Check whether this is your retry, and whether it duplicated anything |
| No line at all | Request never reached the server | Safe to re-send — **but only if the window filter is proven non-empty (see 1a)** |

### 1a. `docker logs --since <ISO>` can return ZERO lines and mean NOTHING

Verified 2026-10-26 on `paperclip-bttt-paperclip-1`: an ISO-8601 `--since/--until` window
covering a known-busy 4-minute period returned **0 lines**, while the same container returned
645 lines for `--since <epoch-seconds>` over a 10-minute window and 200 lines for `--tail 200`.
The ISO form is also what the procedure above prescribes — so following it literally yields a
**false zero**, and "no line at all -> safe to re-send" would then license exactly the blind
re-send this skill exists to prevent.

**Always use epoch seconds for the window, and cross-check that the window is non-empty before
concluding anything from it:**

```bash
SINCE=$(( $(date +%s) - 900 ))          # NOT an ISO string
timeout 40 docker logs paperclip-bttt-paperclip-1 --since "$SINCE" 2>&1 | wc -l   # must be > 0
```

If the container's clock or the window is wrong you get the same false zero, so treat
**0 lines from a filter as "the filter is suspect"** and re-run with `--tail N` before
concluding the request never arrived.

### 1b. The API itself is slow — a 45 s client timeout manufactures phantom timeouts

Observed on 2026-10-26: ordinary Paperclip API calls took **7-26 s** each (`GET ... -> 200
rt_ms=12600`, `POST .../comments -> 201 rt_ms=26201`). A client timeout set at 45 s therefore
times out on a request the server is still happily completing — the server log showed
`PATCH -> None rt_ms=44819`, i.e. it finished at 44.8 s and the response never reached the
client.

**Use a client timeout of at least 90 s for Paperclip API calls.** A timeout just under the
server's own latency ceiling is the most likely way to accidentally trigger this whole
procedure. And when you do hit one, the cheap and sufficient outcome check is an **API
readback of the effect** (`GET /api/issues/{id}` and
`GET /api/issues/{id}/diagnostics/blockers`), which needs no log access at all — read the
state, not the status code you failed to receive.

### 2. Verify the effect, not the call

Count the actual objects in the database, scoped to your run:

```sql
SELECT c.id, c.created_at, c.created_by_run_id, length(c.body)
FROM issue_comments c WHERE c.issue_id='<issue-uuid>' ORDER BY c.created_at;
```

Two comment rows with the same `created_by_run_id` = you double-posted. One row
= you are fine, regardless of how many PATCH attempts appear in the log.

### 3. The deployed build's reuse guard (and its limits)

The deployed `addComment` reuses an existing comment row when
`(companyId, issueId, createdByRunId, authorType, authorAgentId, body)` all
match, ordered by `(createdAt, id)` limit 1. So re-sending the **same body from
the same run** returns the existing row instead of inserting a second one.

Observable signature in `activity_log`: **two `issue.comment_added` rows
referencing the same comment id**.

This is a courtesy, not a licence to re-send. The guard fires only when body
AND run match — a re-worded body, a different run, or a `user` actor
(`clientRequestId` dedup is a *different* path, gated on `authorUserId`) will
insert a new row.

## Pitfalls

- **`Bearer ` prefix is load-bearing.** A missing prefix (or no auth header)
  makes `GET /api/issues/{id}` return **HTTP 404 `{"error":"Issue not found"}`**
  — not 401. The credential was never parsed as a bearer token, so the route
  resolved no accessible resource. Control before believing a 404:
  `Bearer `+real id → 200; `Bearer `+bogus uuid → 404; raw token+real id → 404.
  If bearer+real is 200 and bearer+bogus is 404, the 404 on a real id was an
  auth-shape bug, not a missing issue.
- **The repo checkout can disagree with the running server.** Read platform
  behaviour from the DEPLOYED build: `docker exec <ctr> sh -lc 'grep -n ... /app/server/dist/...'`.
  Compare `git log -1` of `/paperclip/repos/paperclip` against the container's
  build date (`docker inspect <ctr> --format '{{.Created}}'`) before citing
  either. "The repo says X" and "the server does X" are separate claims.
- **`activity_log.entity_id` is TEXT**, not uuid. Join with
  `JOIN issues i ON i.id::text = a.entity_id`; a direct `= (SELECT id ...)`
  fails with `operator does not exist: text = uuid`.
- **Scope every census to your run id.** `created_by_run_id` without an issue
  filter can report tens of thousands of "touched" issues — that is a join bug,
  not a mutation count. For "did I wake anything?", scope the wakeup table to
  your run: the scheduler legitimately wakes your own agent too, and those
  rows are not yours.
- **Comments are append-only** — there is no `PATCH /issues/{id}/comments/{cid}`.
  You cannot delete a bad comment; you can only supersede it.

## Verification

After any retried mutation, confirm by reading state, not by trusting the
status code you got back:

- `issue_comments` for the issue has exactly the expected number of rows
- the issue row shows the expected `status` / `status_version`
- `activity_log` shows no two `comment_added` rows with different comment ids
  for one attempt

## Origin

REVA-38755 pipeline-health-sentinel closeout, 2026-10-24. The atomic
`PATCH {"status":"done","comment":...}` timed out client-side (~90 s); the
server log showed the first attempt had completed (`-> None rt_ms=90206`) and
the retry returned 200. No duplicate comment was created — because the
deployed build's body-equality reuse guard fired, and that guard is absent from
the repo checkout.
