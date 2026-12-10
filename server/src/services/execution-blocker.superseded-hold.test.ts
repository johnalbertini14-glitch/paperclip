import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issueRecoveryActions, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { getExecutionBlocker } from "./execution-blocker.js";

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("D1 settled no-replay hold superseded by leaving blocked", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let companyId: string;
  let agentId: string;
  let issueId: string;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("execution-blocker-superseded-");
    db = createDb(database.connectionString);
    companyId = randomUUID();
    issueId = randomUUID();
    agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "D1 test", issuePrefix: "DONE" });
    await db.insert(agents).values({ id: agentId, companyId, name: "D1 agent", role: "engineer", adapterType: "claude_local" });
    await db.insert(issues).values({ id: issueId, companyId, title: "D1 fixture", status: "blocked", assigneeAgentId: agentId });
  }, 30_000);

  afterAll(async () => { await database?.cleanup(); });

  async function reset(issueStatus: string, status: string, evidence: Record<string, unknown>,
    cause = "legacy_execution_requires_reconciliation", options: { runStatus?: string; outcome?: string } = {}) {
    await db.delete(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issueId));
    await db.update(issues).set({ status: issueStatus }).where(eq(issues.id, issueId));
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: options.runStatus ?? "failed" }).returning();
    const automaticRecovery = evidence.automaticRecovery as Record<string, unknown> | undefined;
    await db.insert(issueRecoveryActions).values({
      companyId, sourceIssueId: issueId, kind: "active_run_watchdog", status,
      outcome: options.outcome ?? (status === "resolved" ? "blocked" : null),
      cause, fingerprint: randomUUID(), nextAction: "Fixture recovery action",
      evidence: { runId: run.id, ...evidence,
        ...(automaticRecovery?.policy ? { automaticRecovery: { runId: run.id, ...automaticRecovery } } : {}) },
    });
  }
  const settled = { automaticRecovery: { policy: "preserve_without_replay_v1", replay: "blocked", actionOutcome: "unknown" } };

  it("keeps the settled hold while the source issue is still blocked", async () => {
    await reset("blocked", "resolved", settled);
    expect(await getExecutionBlocker(db, companyId, issueId)).not.toBeNull();
  });

  it.each(["backlog", "todo", "in_progress", "in_review", "done", "cancelled"])("releases the settled hold once the issue moved to %s", async status => {
    await reset(status, "resolved", settled);
    expect(await getExecutionBlocker(db, companyId, issueId)).toBeNull();
  });

  it.each(["failed", "timed_out", "interrupted", "cancelled"])("releases a superseded REVA-38932 backlog hold after a %s run", async runStatus => {
    await reset("backlog", "resolved", settled, undefined, { runStatus });
    expect(await getExecutionBlocker(db, companyId, issueId)).toBeNull();
  });

  it("releases a settled finalization-deadline hold once the issue left blocked", async () => {
    await reset("in_review", "resolved", settled, "execution_finalization_deadline_exceeded");
    expect(await getExecutionBlocker(db, companyId, issueId)).toBeNull();
  });

  it("keeps the settled hold while its source run is not terminal", async () => {
    await reset("in_progress", "resolved", settled, undefined, { runStatus: "running" });
    expect(await getExecutionBlocker(db, companyId, issueId)).not.toBeNull();
  });

  it("keeps a settled hold that names no source run", async () => {
    await reset("in_progress", "resolved", { automaticRecovery: { ...settled.automaticRecovery, runId: undefined } });
    await db.update(issueRecoveryActions).set({ evidence: { automaticRecovery: settled.automaticRecovery } })
      .where(eq(issueRecoveryActions.sourceIssueId, issueId));
    expect(await getExecutionBlocker(db, companyId, issueId)).not.toBeNull();
  });

  it("keeps a settled hold whose source run id is malformed", async () => {
    await reset("in_progress", "resolved", settled);
    await db.update(issueRecoveryActions).set({ evidence: { automaticRecovery: { ...settled.automaticRecovery, runId: "not-a-uuid" } } })
      .where(eq(issueRecoveryActions.sourceIssueId, issueId));
    expect(await getExecutionBlocker(db, companyId, issueId)).not.toBeNull();
  });

  it("keeps a disposition that closed recovery without blocking the task", async () => {
    await reset("in_progress", "resolved", settled, undefined, { outcome: "cancelled" });
    expect(await getExecutionBlocker(db, companyId, issueId)).not.toBeNull();
  });

  it("keeps an action-specific uncertain external action hold after the issue leaves blocked", async () => {
    await reset("in_progress", "resolved", settled, "uncertain_external_action");
    expect(await getExecutionBlocker(db, companyId, issueId)).not.toBeNull();
  });

  it("keeps a no-replay hold that the automatic disposition did not create", async () => {
    await reset("in_progress", "resolved", { automaticRecovery: { replay: "blocked" } });
    expect(await getExecutionBlocker(db, companyId, issueId)).not.toBeNull();
  });

  it("keeps an unsafe workspace restore hold after the issue leaves blocked", async () => {
    await reset("in_progress", "resolved", { ...settled, workspaceRestoreFailure: "restore_unsafe_archive" });
    expect(await getExecutionBlocker(db, companyId, issueId)).not.toBeNull();
  });

  it.each(["active", "escalated"])("still holds an unsettled %s action in any status", async status => {
    await reset("in_progress", status, {});
    expect(await getExecutionBlocker(db, companyId, issueId)).not.toBeNull();
  });

  it("ignores resolved rows without a replay hold", async () => {
    await reset("blocked", "resolved", {});
    expect(await getExecutionBlocker(db, companyId, issueId)).toBeNull();
  });
});
