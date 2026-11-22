import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activityLog, agents, companies, createDb, heartbeatRuns, issues } from "@paperclipai/db";
import { activityService } from "../services/activity.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const suite = support.supported ? describe : describe.skip;

suite("runsForIssue run-id bound", () => {
  let db: ReturnType<typeof createDb>;
  let temporaryDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  const companyId = randomUUID(), otherCompanyId = randomUUID();
  const agentId = randomUUID(), otherAgentId = randomUUID();
  const issueId = randomUUID(), otherIssueId = randomUUID(), otherCompanyIssueId = randomUUID();
  const ids = {
    direct: randomUUID(), viaActivity: randomUUID(), both: randomUUID(),
    otherIssue: randomUUID(), otherCompany: randomUUID(), unrelated: randomUUID(),
  };

  beforeAll(async () => {
    temporaryDb = await startEmbeddedPostgresTestDatabase("runs-for-issue-bound-");
    db = createDb(temporaryDb.connectionString);
    await db.insert(companies).values([
      { id: companyId, name: "Runs", issuePrefix: `R${companyId.slice(0, 6)}` },
      { id: otherCompanyId, name: "Other", issuePrefix: `O${otherCompanyId.slice(0, 6)}` },
    ]);
    await db.insert(agents).values([
      { id: agentId, companyId, name: "Codie", role: "engineer", status: "idle", adapterType: "codex_local" },
      { id: otherAgentId, companyId: otherCompanyId, name: "Otto", role: "engineer", status: "idle", adapterType: "codex_local" },
    ]);
    await db.insert(issues).values([
      { id: issueId, companyId, title: "Target", status: "todo", assigneeAgentId: agentId },
      { id: otherIssueId, companyId, title: "Other", status: "todo", assigneeAgentId: agentId },
      { id: otherCompanyIssueId, companyId: otherCompanyId, title: "Foreign", status: "todo", assigneeAgentId: otherAgentId },
    ]);
    const base = Date.parse("2026-10-01T00:00:00.000Z");
    const run = (id: string, minute: number, extra: Record<string, unknown>) => ({
      id, companyId, agentId, status: "succeeded" as const, invocationSource: "timer" as const,
      createdAt: new Date(base + minute * 60_000), ...extra,
    });
    await db.insert(heartbeatRuns).values([
      run(ids.direct, 1, { scopeKind: "issue", issueId }),
      run(ids.viaActivity, 2, { scopeKind: "issue", issueId: otherIssueId }),
      run(ids.both, 3, { scopeKind: "issue", issueId }),
      run(ids.otherIssue, 4, { scopeKind: "issue", issueId: otherIssueId }),
      run(ids.unrelated, 5, { scopeKind: "company" }),
      { ...run(ids.otherCompany, 6, { scopeKind: "issue", issueId: otherCompanyIssueId }), companyId: otherCompanyId, agentId: otherAgentId },
    ]);
    const log = (company: string, entityId: string, runId: string | null) => ({
      companyId: company, actorType: "agent", actorId: agentId, action: "issue.updated",
      entityType: "issue", entityId, runId,
    });
    await db.insert(activityLog).values([
      log(companyId, issueId, ids.viaActivity),
      log(companyId, issueId, ids.both),
      log(companyId, issueId, null),
      log(companyId, otherIssueId, ids.unrelated),
      // A foreign-company activity row naming this issue must not pull its run in.
      log(otherCompanyId, issueId, ids.otherCompany),
      // Same id string under another entity type is not an issue link.
      { ...log(companyId, issueId, ids.otherIssue), entityType: "project" },
    ]);
  }, 60_000);

  afterAll(async () => { await temporaryDb?.cleanup(); });

  it("returns direct and activity-linked runs once each, newest first", async () => {
    const runs = await activityService(db).runsForIssue(companyId, issueId);
    expect(runs.map((r) => r.runId)).toEqual([ids.both, ids.viaActivity, ids.direct]);
  });

  it("returns no runs for an issue with neither link", async () => {
    expect(await activityService(db).runsForIssue(companyId, randomUUID())).toEqual([]);
  });

  it("keeps the other issue's own runs separate", async () => {
    const runs = await activityService(db).runsForIssue(companyId, otherIssueId);
    expect(runs.map((r) => r.runId)).toEqual([ids.unrelated, ids.otherIssue, ids.viaActivity]);
  });
});
