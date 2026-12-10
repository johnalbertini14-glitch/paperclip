---
name: paperclip-agent-gates-and-instructions
description: Locate the EXACT operating instructions, review checklist, evidence gate, and artifact/command paths that a named Paperclip agent applies — and prove it from live state rather than assumption. Use when a task asks "what checklist does agent X use", "where does agent X's policy live", "what evidence/artifact paths does agent X require", or when you must reproduce another agent's review gate exactly.
version: 1.0.0
license: MIT
metadata:
  hermes:
    tags: [paperclip, governance, instructions, review-gate, audit, readback]
---

# Find a Paperclip agent's live gates, checklists, and expected artifact paths

## When to use

- "Find the exact checklist the `<Role>` agent uses to review `<kind of>` tickets."
- "What evidence / artifact / command paths does agent X expect?"
- "Where is agent X's operating policy actually stored?"
- Any question whose answer must be a **verbatim** policy (a numbered checklist, a threshold, a required path) rather than a paraphrase. A paraphrase is a wrong answer here — the gate is a contract.
- Before you file a defect against another agent's review, or before you claim a policy does not exist.

Do **not** use this for: ordinary Paperclip heartbeat work (use the `paperclip` skill), or
agent creation (use `paperclip-create-agent`).

## The one rule

**Resolve the agent by NAME, then prove every claim from live state, and quote the source path + line numbers.** Never answer from the id in the task brief, from a backup file, or from memory of a prior session.

The task brief is frequently wrong about *which agent* it means. A brief that says
"UI Checker" and supplies an agent id can actually name a different role. Verify
before you read anything.

---

## Discovery procedure

### Step 1 — Resolve the agent id from the company roster (never trust the brief)

```bash
curl -s -H "Authorization: Bearer $PAPERCLIP_API_KEY" \
  "http://127.0.0.1:3100/api/companies/$PAPERCLIP_COMPANY_ID/agents" | python3 -c "
import json,sys
d=json.load(sys.stdin)
items = d if isinstance(d,list) else (d.get('agents') or d.get('data') or [])
for a in items:
    print(repr(a.get('id')), '|', a.get('name'), '|', a.get('role'), '|', a.get('adapterType'), '|', a.get('status'))
"
```

Print the id with `repr()` and **count the characters**. Paperclip agent ids are
**36-char UUIDs**; a transcription with a dropped or added trailing character
produces a `404 Agent not found` that looks like "the agent does not exist".

Do not stop at the first name match — several roles contain the same word
(UI Checker / UX Designer / Code Checker / Writing Checker).

### Step 2 — Read the agent, then go to the DB for its config

`GET /api/agents/{id}` returns the agent record but **omits `promptTemplate`**
(the key is absent, and any `adapterConfig` it returns may be `{}`).

The live adapter config — including the prompt template and the managed
instructions path — lives in `agent_config_revisions`. Read it with the port
from `config.json` (see `paperclip-api-from-host` for the connection recipe):

```sql
SELECT after_config::text
FROM agent_config_revisions
WHERE agent_id = '<agent-uuid>'
ORDER BY created_at DESC LIMIT 1;
```

Inside `after_config.adapterConfig` look for:

| key | meaning |
|---|---|
| `promptTemplate` | the adapter prompt (may be tens of KB) |
| `instructionsFilePath` | **absolute path to the managed AGENTS.md** — usually where a checklist lives |
| `instructionsRootPath` | parent dir of the instructions bundle |
| `instructionsEntryFile` | entry filename (`AGENTS.md`) |
| `instructionsBundleMode` | `managed` = the file is server-owned; edit it through the instruction channel, not by hand |
| `paperclipSkillSync.desiredSkills` | the skills this agent is supposed to invoke |

### Step 3 — Read the managed instructions file

`instructionsFilePath` is the live path. Read it and `grep` for the named
policy. Quote `path:line` in your answer.

**Do not assume the prompt template holds the checklist.** On Signatiq the
`promptTemplate` (22 KB) carried the review *workflow* while the numbered
25-item gate lived in the separate managed `instructions/AGENTS.md`. A
`grep` of only the prompt template returns a false negative.

### Step 4 — Check the company docs directory

`/paperclip/instances/default/companies/<companyId>/docs/` holds shared policy
(`*.md`). Grep it for the policy name and for its aliases (`25-item`,
`25 item`, `25-point`, `checklist`, role name).

### Step 5 — Mine the real-usage corpus (this is the proof step)

The strongest evidence is what agents **actually did**, not what a doc says.
Two Postgres tables carry it:

```sql
-- What reviewers actually wrote, and the format they used
SELECT i.identifier, c.created_at, c.body
FROM issue_comments c JOIN issues i ON i.id = c.issue_id
WHERE c.author_agent_id = '<agent-uuid>'
  AND (c.body ILIKE '%<policy-name>%' OR c.body ILIKE '%<policy-name>%')
ORDER BY c.created_at DESC LIMIT 10;

-- Readback/checklist artifacts agents saved as issue documents
SELECT id, title, length(latest_body)
FROM documents
WHERE company_id = '<company-uuid>' AND latest_body ILIKE '%<policy-name>%';
```

This tells you (a) the policy is real and enforced, (b) the **exact output
format** reviewers use, (c) the **exact artifact paths** they expect — those
appear verbatim in review comments, far more reliably than in any doc.

### Step 6 — Check whether the policy is tracked in the repo

Reviewers cite repo-relative paths like `docs/<policy>.md`. Verify it exists
**on the branch that actually ships** (`git ls-tree origin/main --name-only`,
`git cat-file -e <ref>:<path>`), not just in some stale worktree. A policy
cited by every review but absent from `main` is a live finding worth reporting.

### Step 7 — Cross-check for variants and dead references

- Diff the same policy across the agents that carry it. If the copies are
  byte-identical, say so — it proves a single canonical text, not a fork.
- Check that every path the policy cites actually exists (source-research
  files, templates, referenced docs). A policy citing a missing file is
  reportable drift.
- Count how many agents carry it. Scope in your answer.

---

## Pitfalls

- **The agent id in the brief is often the wrong agent.** Resolve by name.
- **A 36-char UUID with a transcription slip** → `404 Agent not found`. Print
  with `repr()` and compare character count before concluding absence.
- **`GET /api/agents/{id}` has no `promptTemplate`.** Use
  `agent_config_revisions.after_config`.
- **The `agents` table has no `prompt_template` column** — don't write SQL
  against a column that doesn't exist; check `information_schema.columns` first.
- **`agent_instruction_heads` / `agent_instruction_revisions` may be EMPTY**
  even on an instance that clearly has managed instructions. On Signatiq both
  tables are empty and instructions live as files. Always check the file path
  from `adapterConfig` too.
- **The embedded-Postgres port is per-instance.** Read
  `database.embeddedPostgresPort` from `config.json`; do not reuse a port
  copied from another skill or note.
- **The `documents` table has `title` / `latest_body`; it has no `key` and no
  `content`.** `key` lives on `issue_documents`, `body` lives on
  `issue_comments`. Read the schema before writing the query.
- **A backup `agentsmd-backups-*` directory is a BACKUP.** It is evidence of
  what the policy was, not where it lives now. Cite the live path; mention the
  backup only as corroboration.
- **Do not treat "the checklist was cited in a comment" as proof it was
  applied.** Mine for the itemized table/output format to prove enforcement.
- **Search all copies, then prove canonical-ness by diff** — don't assert
  "byte-identical" without running the diff.

## Reporting shape

Give the answer as:

1. **Canonical live path** + line range, and the section heading verbatim.
2. **The policy text itself**, quoted — a checklist request is answered with
   the checklist, not a summary of it.
3. **Every other copy**, with paths, and whether it is byte-identical.
4. **The expected artifact / command paths**, separated from the policy text,
   with the evidence (review comment id, document id) that proves them.
5. **Corrections to the request's premises** (wrong agent id, dead path,
   untracked doc, missing cited file) stated plainly and separately.
6. **What you searched** so the absence claims are auditable.

## References

- `references/agent-instruction-storage-map.md` — where agent instructions and
  config actually live per storage mode, with schemas and probe commands.
- `references/signatiq-ui-checker-25-item-gate.md` — worked example: the
  Signatiq 25-item UI gate, its live paths, and the exact artifact/command
  paths the UI Checker expects.
