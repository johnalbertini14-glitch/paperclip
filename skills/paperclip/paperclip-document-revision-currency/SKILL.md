---
name: paperclip-document-revision-currency
description: When a Paperclip card cites a document by key + sha256, verify the citation against the LATEST revision, not just "some revision hashes to the cited value" — and treat a gate card cancelled on interaction expiry as an UNMET precondition, not a satisfied one.
---

# Citing a Paperclip document: prove it is CURRENT, not merely authentic

## Trigger
Any card whose description/acceptance criteria cite a document by `key` and/or a `sha256`,
e.g. `AUTHORITATIVE PLAN: sig-v1-plan-20260826, SHA-256 c5c5fb73…`.
Also any audit of a card's "remaining blockers are X, Y, Z" census.

## The trap (measured 2026-11-01, REVA-32895)
The card's cited SHA-256 was **byte-exact for revision 1** of the document — the citation was
not corrupt — and a naive "does the hash match?" check **passes**. But the document had a
**second revision** authored later, whose change summary superseded exactly the
prerequisites the same card listed as outstanding. The card was citing a plan the board had
already superseded, while quoting that plan's census as current.

**"The citation is authentic" and "the citation is current" are two separate claims.**
Prove both.

## Procedure

1. Fetch the revision list, not just the head:
   ```
   GET /api/issues/{issueId}/documents/{key}/revisions
   ```
   Each row carries `id`, `createdAt`, `body`, `changeSummary`, and the authoring user/agent.
2. Hash **every** revision body and compare against the card's cited SHA-256:
   ```python
   import hashlib
   hashlib.sha256(r['body'].encode()).hexdigest()
   ```
3. Report **cited revision id + sha** and **latest revision id + sha** side by side.
   If they differ, the card's spec is stale — say so explicitly and quote the latest
   revision's `changeSummary` as the evidence of what changed.
4. Check the `changeSummary` of revisions newer than the cited one for words that bear on
   the card's scope (e.g. *"supersede X/Y launch prerequisites"*).

### Reading the revision route
`GET /api/issues/{id}/documents/{key}` returns the **current** body (its hash will NOT match
the cited sha when the doc has been revised). Only the revisions route exposes history.

## Companion trap: a cancelled gate card is an UNMET precondition
In the same audit, two of the three named human-account gates were `cancelled`. The activity
feed showed the cause:

```
issue.thread_interaction_expired   (immediately followed by)
issue.updated                      (→ status cancelled)
```

**A cancelled asking card does NOT mean the precondition was met** — it means the human
interaction expired, the platform cancelled the card, and nobody is waiting on an answer.
Distinguish:
- precondition **satisfied** → some artifact proves the human action happened;
- precondition **unmet, ask died** → the asking card is cancelled/expired and nothing carries it.

If nothing carries the ask, that is the actionable finding (a path to re-ask), **not** grounds
to file a duplicate issue (see the duplicate-prevention rule) and not grounds to declare the
gate satisfied.

## Also cross-check the blocker count
`blockerAttention.unresolvedBlockerCount` can exceed the number of first-class `blockedBy`
edges, because mention-only cards get counted. Before quoting the count, list `blockedBy`
and `relatedWork.outbound` and say which card the extra unit is.

## Pitfalls
- Do not treat `sha256(body) == cited` as "the citation is correct" — check for later revisions.
- Do not infer a gate's state from a title, a status snapshot in an old comment, or a census
  date in a description; re-read each gate live.
- A document PUT echo returns the **BASE** body, not what you wrote — verify on the LIST
  route and compare hashes (see the unbound-run delivery skill for the write route set).
