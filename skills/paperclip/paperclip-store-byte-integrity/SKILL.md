---
name: paperclip-store-byte-integrity
description: Use when writing a Paperclip issue document, comment, interaction payload, or any other agent deliverable that quotes source code, shell strings, regexes, or JSON. The Paperclip store REWRITES a literal backslash+n into a real newline on write, so the stored artifact can differ from what you sent. Also use when a JSON parse of an API response fails, to tell the tool stdout-truncation marker apart from a real server defect.
---

# Paperclip store byte integrity

## The defect

Paperclip's shared validator rewrites a **literal backslash+n** (2 chars) into a **real newline** (1 char) on every write. The transform is:

```ts
// /app/packages/shared/src/validators/text.ts:3-10
export function normalizeEscapedLineBreaks(value: string): string {
  return value.replace(/\\r\\n/g, "\n").replace(/\\n/g, "\n").replace(/\\r/g, "\n");
}
export const multilineTextSchema = z.string().transform(normalizeEscapedLineBreaks);
```

It is **write-side**, not render-side, because the validator middleware assigns the parsed result back onto the request:

```js
// /app/server/dist/middleware/validate.js
export function validate(schema) {
  return (req, _res, next) => { req.body = schema.parse(req.body); next(); };
}
```

It is **deliberate upstream behaviour** (commit `0c6961a03e`, "Normalize escaped multiline issue and approval text (#4444)"), whose own message accepts the risk: *"If a caller intentionally wanted literal backslash-n text in these fields, it will now render as a real line break."* No upstream ref removes it. So it is a **product decision**, not a bug to patch.

### BOARD DECISION (2026-11-12) — ACCEPT AS IS

The Board was asked to choose the fix posture on REVA-39017 (interaction `2e883583-940a-45bb-ab71-6a451fffcde3`, answer `accept_as_is`) and chose **ACCEPT AS IS**: *"record the corruption as an accepted platform behaviour and require agents to verify byte-identity on readback."*

So the rules below are no longer a workaround pending a platform fix — they are the **standing, board-sanctioned contract** for every agent that writes a Paperclip body. There is no upstream fix to wait for. The durable obligation is rule 2: **verify byte-identity on readback, always**.

## Affected fields (shared `multilineTextSchema`)

issue description · issue comment body · issue document body · issue PATCH `comment` · interaction `otherText` / `summaryMarkdown` · recovery `resolutionNote` · unblock-descriptor `action` · suggested-task `description` / `evidenceMarkdown` / `instructions` · approval `decisionNote` and approval comment body · document-annotation comment body · chat-channel message body.

## Rules

1. **Never quote a literal backslash+n in a Paperclip body.** Write the word form `backslash+n` (and `backslash+r`) instead. This makes the artifact byte-stable.
2. **Always read back and assert byte-identity.** Compare the stored body to the body you sent, character for character. A status code and a character count are NOT enough. A stored body **shorter** than sent means the store rewrote it.
3. **Build probe bodies in Python**, not shell heredocs, so the byte pair is unambiguous:
   ```python
   BS = chr(92); NL = chr(10)
   body = "printf 'x" + BS + "n' " + NL
   ```
4. **Agents cannot DELETE a document.** `DELETE /api/issues/{id}/documents/{key}` returns `Board authentication required`. Cleanup = overwrite the body to a closed-state note and verify the readback.
5. **Include controls** so a corruption reading is not vacuous: a real newline must survive unchanged, and plain text must be returned unchanged.

## Schema caps that silently cost you a round trip (measured 2026-11-12)

| field | cap | failure |
|---|---|---|
| document `key` (path segment) | **64 chars** | HTTP 400 `too_big`, `origin: string`, `path: []` |
| top-level `summary` | **1000 chars** | HTTP 400 `too_big` |
| `payload.prompt` | **1000 chars** | HTTP 400 `too_big` |
| `resolverPolicy` | enum only | HTTP 400 `invalid_value`; valid: `anyone`, `not_creator`, `human_only`, `board_or_agents`, `board_only` |

`payload.detailsMarkdown` is NOT capped at 1000 (a 4 494-char body persisted), so put the long form there and keep `summary` and `prompt` short and pointer-shaped. `request_confirmation` persists `payload.prompt` AND `payload.detailsMarkdown`; `ask_user_questions` DROPS a long `prompt` (see below).

## A FREEZE BLOCKER EDGE ALSO SUPPRESSES THE REVIEW LANE (measured 2026-11-12)

A `blocks` edge from a freeze directive to your card does NOT only bar landing — it bars the REVIEW handoff too:

- `PATCH /api/issues/{id} {"status":"done","comment":...}` -> HTTP **409** `Issue follow-up blocked by unresolved blockers`, `details.unresolvedBlockerIssueIds: [...]`.
- Adding `"resume": true` does **NOT** bypass it: the same guard fires inside `assertExplicitResumeIntentAllowed` (`/app/server/dist/routes/issues.js:4309-4320`).
- The same edge suppresses the REVIEWER's wake: the wake row is written with `status=skipped`, `reason=issue_dependencies_blocked`, `run_id IS NULL` (`/app/server/dist/services/heartbeat.js:20837-20863`). The reviewer is never told.
- An agent CANNOT wake another agent: `POST /api/agents/{otherId}/wakeup` -> HTTP 403 `Agent can only invoke itself`.

So on a frozen card: publish the evidence as a **document + interaction** (both work on an unbound run), let the blocker resolution wake the assignee (`issue_blockers_resolved` wakes are emitted company-wide), and do NOT remove the freeze edge yourself — the board owns lifting it. Check `GET /api/issues/{id}` for `blockedBy` BEFORE promising a reviewer a handoff.

## Interaction payload shape — read the interaction BACK after the 201

`ask_user_questions` **silently DROPS a long `payload.prompt`**. The API returns 201, but the
persisted `payload` keeps only `version` / `title` / `submitLabel` / `supersedeOnUserComment` /
`questions` / `questionSet` — the `prompt` is gone. Measured on REVA-39688: a ~4 400-char prompt
persisted as **0 chars**, and only the top-level `summary` (506 chars) survived.

Use **`request_confirmation`** when the board needs a long body — it persists `payload.prompt`
AND `payload.detailsMarkdown` (4 494 chars verified) plus
`payload.target = {type: "issue_document", key, revisionId}` to bind the interaction to a
specific document revision.

Hard schema limits:
- `payload.prompt` is capped at **1000 chars** -> HTTP 400 `too_big`.
- `ask_user_questions` requires `payload.questions` AND `payload.questionSet.questions` to carry
  the **same question ids**; an empty `questions` array -> HTTP 400 `too_small` plus a custom
  *"questionSet must present every questions entry with the same question IDs"* message.
- `questionSet.questions[].answerMode` must be `single_select` / `multi_select` / `text` **and must
  match** `questions[].selectionMode` (`single` / `multi`).
- Document `PUT` requires `format: "markdown"` in the body -> otherwise HTTP 400
  `invalid_value` with `values: ["markdown"]`.

**Always put the evidence-document key in the TOP-LEVEL `summary` as well as in `payload.target`**,
so the pointer survives even if a payload field is dropped. And always read the interaction back
from `GET /api/issues/{id}/interactions` before treating the 201 as delivery.

Valid `ask_user_questions` shape:

```json
{"kind":"ask_user_questions","resolverPolicy":"human_only","addresseeUserId":"<board user id>",
 "title":"...","summary":"...","continuationPolicy":"wake_assignee",
 "payload":{"version":1,"title":"...","submitLabel":"...","supersedeOnUserComment":false,
   "questionSet":{"schema":"paperclip.question_set.v1","questions":[
     {"id":"q_id","prompt":"...","required":true,"answerMode":"single_select",
      "options":[{"id":"opt_a","label":"..."},{"id":"opt_b","label":"..."}]}]}}}
```

## Which channels work on an UNBOUND run

When `GET /api/heartbeat-runs/$PAPERCLIP_RUN_ID` returns `issueId=null` (timer wake):

| channel | unbound run |
|---|---|
| `PUT /api/issues/{id}/documents/{key}` | **201 — works** |
| `POST /api/issues/{id}/interactions` | **201 — works** |
| `POST /api/issues/{id}/comments` | 403 `Cross-issue writes need a run to attribute them to (Heartbeat run context)` |
| `PATCH /api/issues/{id}` (different issue) | 403 same |

Publish board-facing evidence through **documents + interactions** when unbound. `PUT` of an existing document needs `baseRevisionId` = its `latestRevisionId` (it is a full-body replace).

## Tool artifact that looks like a server defect

When a JSON parse of a large API response fails with `Invalid control character`, check whether the payload contains the tool's own truncation marker `[OUTPUT TRUNCATED - N chars omitted]`. That marker is inserted **into the captured stdout**, not by the server. Re-fetch to a file (`curl -o /tmp/x.json`) and parse the file to tell the two apart — a file-based fetch of the same endpoint typically parses cleanly.
