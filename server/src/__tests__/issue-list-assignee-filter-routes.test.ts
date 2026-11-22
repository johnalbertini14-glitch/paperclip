import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agents, companies, companyMemberships, createDb, heartbeatRuns, issueLabels, issues, labels, principalPermissionGrants } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import {
  __clearIssueListResponseCacheForTests,
  __getIssueListResponseCacheSizeForTests,
  ISSUE_LIST_SERVER_CACHE_MAX_ENTRIES,
  issueRoutes,
} from "../routes/issues.js";
import { issueRecoveryActionService } from "../services/issue-recovery-actions.js";
import { ensureHumanRoleDefaultGrants } from "../services/principal-access-compatibility.js";
import { resolveRequiredSuccessfulRunHandoffOnValidPath } from "../services/successful-run-handoff-state.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres issue list route tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("issue list routes assigneeAgentId filter", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-list-routes-");
    db = createDb(tempDb.connectionString);
  }, 90_000);

  afterEach(async () => {
    __clearIssueListResponseCacheForTests();
    await db.delete(issues);
    await db.delete(activityLog);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(principalPermissionGrants);
    await db.delete(companyMemberships);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  function createApp(
    companyId: string,
    opts: Parameters<typeof issueRoutes>[2] = {},
  ) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const userId = req.header("x-test-user-id") ?? "cloud-user-1";
      (req as any).actor = {
        type: "board",
        userId,
        companyIds: [companyId],
        memberships: [{ companyId, membershipRole: "owner", status: "active", principalId: userId }],
        source: "cloud_tenant",
        isInstanceAdmin: false,
      };
      next();
    });
    app.use("/api", issueRoutes(db, {} as any, opts));
    app.use(errorHandler);
    return app;
  }


  function uniqueIssuePrefix() {
    return `P${randomUUID().replace(/-/g, "").slice(0, 4).toUpperCase()}`;
  }

  async function seedCloudTenantMember(companyId: string, userId = "cloud-user-1") {
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "owner",
      updatedAt: new Date(),
    });
    await ensureHumanRoleDefaultGrants(db, {
      companyId,
      principalId: userId,
      membershipRole: "owner",
      grantedByUserId: null,
    });
  }

  it("filters typed assignees and both-unassigned before paging with the same blocked count", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const otherAgentId = randomUUID();
    const userId = randomUUID();
    const agentIssueId = randomUUID();
    const userIssueId = randomUUID();
    const unassignedIssueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Assignee OR paging", issuePrefix: uniqueIssuePrefix() });
    await seedCloudTenantMember(companyId);
    await seedCloudTenantMember(companyId, userId);
    await db.insert(agents).values([agentId, otherAgentId].map((id) => ({ id, companyId, name: `Agent ${id}`, role: "engineer", status: "active" as const, adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} })));
    await db.insert(issues).values([
      ...Array.from({ length: 55 }, (_, i) => ({ companyId, title: `Other ${i}`, status: "blocked" as const, assigneeAgentId: otherAgentId, updatedAt: new Date("2026-10-28T12:00:00.000Z") })),
      { id: agentIssueId, companyId, title: "Agent match", status: "blocked" as const, assigneeAgentId: agentId, updatedAt: new Date("2026-10-27T12:00:00.000Z") },
      { id: userIssueId, companyId, title: "User match", status: "blocked" as const, assigneeUserId: userId, updatedAt: new Date("2026-10-26T12:00:00.000Z") },
      { id: unassignedIssueId, companyId, title: "Neither assigned", status: "blocked" as const, updatedAt: new Date("2026-10-25T12:00:00.000Z") },
    ]);
    const app = createApp(companyId);
    const base = `/api/companies/${companyId}/issues`;
    const selected = `agent:${agentId},user:${userId},unassigned`;
    expect((await request(app).get(`${base}?view=compact&status=blocked&limit=50`).expect(200)).body).toHaveLength(50);
    expect((await request(app).get(`${base}?view=compact&status=blocked&limit=50&assigneeAny=${selected}`).expect(200)).body.map((row: { id: string }) => row.id).sort()).toEqual([agentIssueId, userIssueId, unassignedIssueId].sort());
    expect((await request(app).get(`${base}/count?attention=blocked&assigneeAny=${selected}`).expect(200)).body.count).toBe(3);
    expect((await request(app).get(`${base}/count?attention=blocked&assigneeAny=user:me`).set("x-test-user-id", userId).expect(200)).body.count).toBe(1);
    await request(app).get(`${base}?assigneeAny=agent:invalid`).expect(400);
    await request(app).get(`${base}/count?attention=blocked&assigneeAny=user:invalid`).expect(400);
  });

  it("applies Inbox set filters before paging and counts the selected touched set", async () => {
    const companyId = randomUUID();
    const labelId = randomUUID();
    const target = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Inbox set filters", issuePrefix: uniqueIssuePrefix() });
    await seedCloudTenantMember(companyId);
    await db.insert(labels).values({ id: labelId, companyId, name: "inbox-filter", color: "#000000" });
    const others = Array.from({ length: 55 }, () => randomUUID());
    await db.insert(issues).values([
      ...others.map((id, i) => ({ id, companyId, title: `Other ${i}`, status: "todo" as const, updatedAt: new Date("2026-10-28T12:00:00.000Z") })),
      { id: target, companyId, title: "Off-page labeled", status: "todo" as const, updatedAt: new Date("2026-10-27T12:00:00.000Z") },
    ]);
    await db.insert(issueLabels).values({ companyId, issueId: target, labelId });
    await db.insert(activityLog).values([target, ...others.slice(0, 3)].map((entityId) => ({
      companyId, actorType: "user", actorId: "cloud-user-1", action: "issue.updated", entityType: "issue", entityId,
    })));
    const app = createApp(companyId);
    const base = `/api/companies/${companyId}/issues`;
    const list = `${base}?view=compact&status=todo&limit=50&sortField=updated&sortDir=desc`;
    expect((await request(app).get(list).expect(200)).body).toHaveLength(50);
    expect((await request(app).get(`${list}&labelIds=${labelId}`).expect(200)).body.map((row: { id: string }) => row.id)).toEqual([target]);
    expect((await request(app).get(`${list}&liveOnly=true`).expect(200)).body).toEqual([]);
    expect((await request(app).get(`${base}/count?touchedByUserId=me&status=todo`).expect(200)).body.count).toBe(4);
    expect((await request(app).get(`${base}/count?touchedByUserId=me&inboxArchivedByUserId=me&labelIds=${labelId}`).expect(200)).body.count).toBe(1);
    expect((await request(app).get(`${base}/count?touchedByUserId=me&q=Off-page`).expect(200)).body.count).toBe(1);
    expect((await request(app).get(`${base}/count?attention=blocked&labelIds=${labelId}`).expect(200)).body.count).toBe(0);
    await request(app).get(`${list}&labelIds=not-a-uuid`).expect(400);
    await request(app).get(`${base}/count?projectIds=not-a-uuid`).expect(400);
    await request(app).get(`${base}/count?externalObjectStatuses=bogus`).expect(400);
    await request(app).get(`${base}/count?liveOnly=maybe`).expect(400);
    await request(app).get(`${base}/count?attention=other`).expect(400);
  });

  it("filters typed creators before paging and shares the blocked count predicate", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const userId = randomUUID();
    const agentIssueId = randomUUID();
    const userIssueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Creator paging", issuePrefix: uniqueIssuePrefix() });
    await seedCloudTenantMember(companyId);
    await seedCloudTenantMember(companyId, userId);
    await db.insert(agents).values({ id: agentId, companyId, name: "Creator", role: "engineer", status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    await db.insert(issues).values([
      ...Array.from({ length: 55 }, (_, i) => ({ companyId, title: `Other ${i}`, status: "blocked" as const, updatedAt: new Date("2026-10-28T12:00:00.000Z") })),
      { id: agentIssueId, companyId, title: "Agent created", status: "blocked" as const, createdByAgentId: agentId, updatedAt: new Date("2026-10-27T12:00:00.000Z") },
      { id: userIssueId, companyId, title: "User created", status: "blocked" as const, createdByUserId: userId, updatedAt: new Date("2026-10-26T12:00:00.000Z") },
    ]);
    const app = createApp(companyId);
    const base = `/api/companies/${companyId}/issues`;
    const creators = `agent:${agentId},user:${userId}`;
    expect((await request(app).get(`${base}?view=compact&status=blocked&limit=50`).expect(200)).body).toHaveLength(50);
    expect((await request(app).get(`${base}?view=compact&status=blocked&limit=50&createdByAny=${creators}`).expect(200)).body.map((row: { id: string }) => row.id).sort()).toEqual([agentIssueId, userIssueId].sort());
    expect((await request(app).get(`${base}/count?attention=blocked&createdByAny=${creators}`).expect(200)).body.count).toBe(2);
    expect((await request(app).get(`${base}/count?attention=blocked&createdByAny=user:me`).set("x-test-user-id", userId).expect(200)).body.count).toBe(1);
    await request(app).get(`${base}?createdByAny=agent:invalid`).expect(400);
    await request(app).get(`${base}/count?attention=blocked&createdByAny=user:invalid`).expect(400);
  });

  it("filters priority alternatives before paging and uses the same blocked count predicate", async () => {
    const companyId = randomUUID();
    const target = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Priority paging", issuePrefix: uniqueIssuePrefix() });
    await seedCloudTenantMember(companyId);
    await db.insert(issues).values([
      ...Array.from({ length: 55 }, (_, i) => ({
        companyId, title: `Ordinary ${i}`, status: "blocked" as const,
        priority: "medium" as const, updatedAt: new Date("2026-10-28T12:00:00.000Z"),
      })),
      { id: target, companyId, title: "Off-page critical", status: "blocked" as const,
        priority: "critical" as const, updatedAt: new Date("2026-10-27T12:00:00.000Z") },
    ]);
    const app = createApp(companyId);
    const path = `/api/companies/${companyId}/issues?view=compact&status=blocked&limit=50&sortField=updated&sortDir=desc`;
    expect((await request(app).get(path).expect(200)).body).toHaveLength(50);
    expect((await request(app).get(`${path}&priorities=critical,high`).expect(200)).body.map((row: { id: string }) => row.id)).toEqual([target]);
    const count = `/api/companies/${companyId}/issues/count?attention=blocked&priorities=critical,high`;
    expect((await request(app).get(count).expect(200)).body.count).toBe(1);
    await request(app).get(`${path}&priorities=bogus`).expect(400);
    await request(app).get(`${count}&priorities=bogus`).expect(400);
  });

  it("filters both-unassigned before paging, unlike agent-unassigned", async () => {
    const companyId = randomUUID();
    const target = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Both unassigned", issuePrefix: uniqueIssuePrefix() });
    await seedCloudTenantMember(companyId);
    await db.insert(issues).values([
      ...Array.from({ length: 55 }, (_, i) => ({
        id: randomUUID(), companyId, title: `User assigned ${i}`, status: "todo" as const,
        priority: "medium" as const, assigneeUserId: "cloud-user-1",
        updatedAt: new Date("2026-10-28T12:00:00.000Z"),
      })),
      { id: target, companyId, title: "Neither assigned", status: "todo" as const,
        priority: "medium" as const, updatedAt: new Date("2026-10-27T12:00:00.000Z") },
      { companyId, title: "User-owned blocked", status: "blocked" as const,
        assigneeUserId: "cloud-user-1" },
      { companyId, title: "Unowned blocked", status: "blocked" as const },
    ]);
    const app = createApp(companyId);
    const path = `/api/companies/${companyId}/issues?view=compact&status=todo&assigneeAgentId=null&limit=50&sortField=updated&sortDir=desc`;
    expect((await request(app).get(path).expect(200)).body).toHaveLength(50);
    const both = await request(app).get(`${path}&unassignedBoth=true`).expect(200);
    expect(both.body.map((issue: { id: string }) => issue.id)).toEqual([target]);
    const blockedCount = `/api/companies/${companyId}/issues/count?attention=blocked&assigneeAgentId=null`;
    expect((await request(app).get(blockedCount).expect(200)).body.count).toBe(2);
    expect((await request(app).get(`${blockedCount}&unassignedBoth=true`).expect(200)).body.count).toBe(1);
    await request(app).get(`${blockedCount}&unassignedBoth=maybe`).expect(400);
    await request(app).get(`${path}&unassignedBoth=maybe`).expect(400);
  });

  it("returns only unassigned issues for assigneeAgentId=null", async () => {
    const companyId = randomUUID();
    const assigneeAgentId = randomUUID();
    const assignedIssueId = randomUUID();
    const unassignedIssueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: uniqueIssuePrefix(),
      requireBoardApprovalForNewAgents: false,
    });
    await seedCloudTenantMember(companyId);
    await db.insert(agents).values({
      id: assigneeAgentId,
      companyId,
      name: "Assignee",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values([
      {
        id: assignedIssueId,
        companyId,
        title: "Assigned issue",
        status: "todo",
        priority: "medium",
        assigneeAgentId,
      },
      {
        id: unassignedIssueId,
        companyId,
        title: "Unassigned issue",
        status: "todo",
        priority: "medium",
        assigneeAgentId: null,
      },
    ]);

    const app = createApp(companyId);
    const res = await request(app)
      .get(`/api/companies/${companyId}/issues`)
      .query({ status: "todo", assigneeAgentId: "null", limit: "20" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.map((issue: { id: string }) => issue.id)).toEqual([unassignedIssueId]);
  });

  it("returns compact issue list rows with recovery chips but without detail-only fields", async () => {
    const companyId = randomUUID();
    const ownerAgentId = randomUUID();
    const issueId = randomUUID();
    const sourceRunId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: uniqueIssuePrefix(),
      requireBoardApprovalForNewAgents: false,
    });
    await seedCloudTenantMember(companyId);
    await db.insert(agents).values({
      id: ownerAgentId,
      companyId,
      name: "Recovery owner",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Compact issue",
      description: "This long detail belongs on the issue detail endpoint, not the board list.",
      status: "todo",
      priority: "medium",
      billingCode: "product",
    });
    const recoveryAction = await issueRecoveryActionService(db).upsertSourceScoped({
      companyId,
      sourceIssueId: issueId,
      kind: "missing_disposition",
      ownerType: "agent",
      ownerAgentId,
      cause: "successful_run_missing_issue_disposition",
      fingerprint: "missing-disposition:compact-route",
      evidence: { sourceRunId: "run-1" },
      nextAction: "Choose a valid issue disposition.",
      wakePolicy: { type: "wake_owner" },
    });
    await db.insert(activityLog).values({
      companyId,
      actorType: "system",
      actorId: "system",
      action: "issue.successful_run_handoff_required",
      entityType: "issue",
      entityId: issueId,
      agentId: ownerAgentId,
      runId: null,
      details: {
        sourceRunId,
        detectedProgressSummary: "Implemented the requested change without choosing a disposition.",
      },
    });

    const app = createApp(companyId);
    const res = await request(app)
      .get(`/api/companies/${companyId}/issues`)
      .query({ view: "compact", limit: "20" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.headers.etag).toMatch(/^"compact-issues:/);
    expect(res.headers["cache-control"]).toBe("private, must-revalidate");
    expect(res.body).toHaveLength(1);
    expect(res.body[0]).toMatchObject({
      id: issueId,
      companyId,
      title: "Compact issue",
      description: "This long detail belongs on the issue detail endpoint, not the board list.",
      status: "todo",
      priority: "medium",
      billingCode: "product",
      activeRecoveryAction: {
        id: recoveryAction.id,
        sourceIssueId: issueId,
        ownerAgentId,
        kind: "missing_disposition",
      },
      successfulRunHandoff: {
        state: "required",
        required: true,
        hasLiveContinuation: false,
        sourceRunId,
        assigneeAgentId: ownerAgentId,
      },
    });
    expect(res.body[0]).not.toHaveProperty("workProducts");
    expect(res.body[0]).not.toHaveProperty("project");
    expect(res.body[0]).not.toHaveProperty("goal");
  });

  it("marks a required successful-run handoff live while a run targets the issue", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: uniqueIssuePrefix(),
      requireBoardApprovalForNewAgents: false,
    });
    await seedCloudTenantMember(companyId);
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Assignee",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Live handoff issue",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
    });
    await db.insert(activityLog).values({
      companyId,
      actorType: "system",
      actorId: "system",
      action: "issue.successful_run_handoff_required",
      entityType: "issue",
      entityId: issueId,
      agentId,
      details: { sourceRunId: randomUUID() },
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      contextSnapshot: { taskId: issueId },
    });

    const app = createApp(companyId);
    const res = await request(app)
      .get(`/api/companies/${companyId}/issues`)
      .query({ view: "compact", limit: "20" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body[0]?.successfulRunHandoff).toMatchObject({
      state: "required",
      required: true,
      hasLiveContinuation: true,
      liveRunId: runId,
    });
  });

  it("marks an escalated successful-run handoff live while a run targets the issue", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: uniqueIssuePrefix(),
      requireBoardApprovalForNewAgents: false,
    });
    await seedCloudTenantMember(companyId);
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Assignee",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Escalated handoff issue",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
    });
    await db.insert(activityLog).values({
      companyId,
      actorType: "system",
      actorId: "system",
      action: "issue.successful_run_handoff_escalated",
      entityType: "issue",
      entityId: issueId,
      agentId,
      details: { sourceRunId: randomUUID() },
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      contextSnapshot: { taskId: issueId },
    });

    const app = createApp(companyId);
    const res = await request(app)
      .get(`/api/companies/${companyId}/issues`)
      .query({ view: "compact", limit: "20" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body[0]?.successfulRunHandoff).toMatchObject({
      state: "escalated",
      required: false,
      hasLiveContinuation: true,
      liveRunId: runId,
    });
  });

  it("logs resolved when a valid-path skip closes a stale required handoff", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const resolverRunId = randomUUID();
    const sourceRunId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: uniqueIssuePrefix(),
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Assignee",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: resolverRunId,
      companyId,
      agentId,
      status: "succeeded",
      contextSnapshot: { issueId },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      identifier: `${uniqueIssuePrefix()}-1`,
      title: "Stale handoff",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
    });
    await db.insert(activityLog).values({
      companyId,
      actorType: "system",
      actorId: "heartbeat",
      action: "issue.successful_run_handoff_required",
      entityType: "issue",
      entityId: issueId,
      agentId,
      details: { sourceRunId },
      createdAt: new Date("2026-07-01T00:00:00.000Z"),
    });

    await expect(resolveRequiredSuccessfulRunHandoffOnValidPath(db, {
      companyId,
      issueId,
      issueIdentifier: "PAP-1",
      agentId,
      runId: resolverRunId,
      skipReason: "persisted issue monitor owns the next action",
    })).resolves.toBe(true);

    const resolved = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.entityId, issueId))
      .then((rows) => rows.find((row) => row.action === "issue.successful_run_handoff_resolved"));
    expect(resolved).toMatchObject({
      runId: resolverRunId,
      details: {
        sourceRunId,
        resolvedByRunId: resolverRunId,
        resolvedBySkipReason: "persisted issue monitor owns the next action",
      },
    });
  });

  it("returns 304 for unchanged compact issue list ETags", async () => {
    const companyId = randomUUID();
    const issueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: uniqueIssuePrefix(),
      requireBoardApprovalForNewAgents: false,
    });
    await seedCloudTenantMember(companyId);
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Cached compact issue",
      status: "todo",
      priority: "medium",
    });

    const app = createApp(companyId);
    const first = await request(app)
      .get(`/api/companies/${companyId}/issues`)
      .query({ view: "compact", limit: "20" });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.headers.etag).toBeTruthy();

    const second = await request(app)
      .get(`/api/companies/${companyId}/issues`)
      .query({ view: "compact", limit: "20" })
      .set("If-None-Match", first.headers.etag);

    expect(second.status).toBe(304);
    expect(second.text).toBe("");
  });

  it("coalesces simultaneous identical compact issue-list requests into one service computation", async () => {
    const companyId = randomUUID();
    const issueId = randomUUID();
    let computeCount = 0;

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: uniqueIssuePrefix(),
      requireBoardApprovalForNewAgents: false,
    });
    await seedCloudTenantMember(companyId);
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Coalesced issue",
      status: "todo",
      priority: "medium",
    });

    const app = createApp(companyId, {
      issueListDiagnostics: {
        async onComputeStart() {
          computeCount += 1;
          await new Promise((resolve) => setTimeout(resolve, 50));
        },
      },
    });
    const responses = await Promise.all(Array.from({ length: 10 }, () =>
      request(app)
        .get(`/api/companies/${companyId}/issues`)
        .query({ view: "compact", limit: "20" })
    ));

    expect(responses.every((res) => res.status === 200)).toBe(true);
    expect(responses.map((res) => res.body.map((issue: { id: string }) => issue.id))).toEqual(
      Array.from({ length: 10 }, () => [issueId]),
    );
    expect(computeCount).toBe(1);
    expect(responses.some((res) => res.headers["x-paperclip-request-cache"] === "coalesced")).toBe(true);
  });

  it("keeps compact issue-list cache keys separated by board user identity", async () => {
    const companyId = randomUUID();
    const issueId = randomUUID();
    let computeCount = 0;

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: uniqueIssuePrefix(),
      requireBoardApprovalForNewAgents: false,
    });
    await seedCloudTenantMember(companyId, "cloud-user-1");
    await seedCloudTenantMember(companyId, "cloud-user-2");
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Separated issue",
      status: "todo",
      priority: "medium",
    });

    const app = createApp(companyId, {
      issueListDiagnostics: {
        async onComputeStart() {
          computeCount += 1;
          await new Promise((resolve) => setTimeout(resolve, 40));
        },
      },
    });
    const [first, second] = await Promise.all([
      request(app)
        .get(`/api/companies/${companyId}/issues`)
        .set("X-Test-User-Id", "cloud-user-1")
        .query({ view: "compact", limit: "20" }),
      request(app)
        .get(`/api/companies/${companyId}/issues`)
        .set("X-Test-User-Id", "cloud-user-2")
        .query({ view: "compact", limit: "20" }),
    ]);

    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(computeCount).toBe(2);
    expect(first.headers["x-paperclip-request-cache"]).toBe("miss");
    expect(second.headers["x-paperclip-request-cache"]).toBe("miss");
  });

  it("serves repeated compact issue-list requests from the short server cache", async () => {
    const companyId = randomUUID();
    const issueId = randomUUID();
    let computeCount = 0;

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: uniqueIssuePrefix(),
      requireBoardApprovalForNewAgents: false,
    });
    await seedCloudTenantMember(companyId);
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Cached issue",
      status: "todo",
      priority: "medium",
    });

    const app = createApp(companyId, {
      issueListDiagnostics: {
        onComputeStart() {
          computeCount += 1;
        },
      },
    });
    const first = await request(app)
      .get(`/api/companies/${companyId}/issues`)
      .query({ view: "compact", limit: "20" });
    const second = await request(app)
      .get(`/api/companies/${companyId}/issues`)
      .query({ view: "compact", limit: "20" });

    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(computeCount).toBe(1);
    expect(first.headers["x-paperclip-request-cache"]).toBe("miss");
    expect(second.headers["x-paperclip-request-cache"]).toBe("hit");
  });

  it("bounds compact issue-list server cache entries", async () => {
    const companyId = randomUUID();
    const issueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: uniqueIssuePrefix(),
      requireBoardApprovalForNewAgents: false,
    });
    await seedCloudTenantMember(companyId);
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Bounded cache issue",
      status: "todo",
      priority: "medium",
    });

    const app = createApp(companyId);
    // Hold the cache clock steady: slow CI can otherwise expire entries during 261 requests.
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    try {
      for (let index = 0; index < ISSUE_LIST_SERVER_CACHE_MAX_ENTRIES + 5; index += 1) {
        const res = await request(app)
          .get(`/api/companies/${companyId}/issues`)
          .query({ view: "compact", limit: "20", q: `cache-key-${index}` });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
      }
      expect(__getIssueListResponseCacheSizeForTests()).toBe(ISSUE_LIST_SERVER_CACHE_MAX_ENTRIES);
    } finally {
      now.mockRestore();
    }
  });

  it("logs request_storm_detected for identical in-flight compact issue-list fanout without query values", async () => {
    const companyId = randomUUID();
    const issueId = randomUUID();
    const stormEvents: unknown[] = [];

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: uniqueIssuePrefix(),
      requireBoardApprovalForNewAgents: false,
    });
    await seedCloudTenantMember(companyId);
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Storm issue",
      status: "todo",
      priority: "medium",
    });

    const app = createApp(companyId, {
      issueListDiagnostics: {
        async onComputeStart() {
          await new Promise((resolve) => setTimeout(resolve, 50));
        },
        onStormDetected(event) {
          stormEvents.push(event);
        },
      },
    });
    const responses = await Promise.all(Array.from({ length: 5 }, () =>
      request(app)
        .get(`/api/companies/${companyId}/issues`)
        .set("Referer", "http://localhost:3100/issues?q=do-not-log-this")
        .set("X-Paperclip-Tab-Visible", "visible")
        .query({ view: "compact", limit: "20", q: "do-not-log-this" })
    ));

    expect(responses.every((res) => res.status === 200)).toBe(true);
    expect(stormEvents).toHaveLength(1);
    expect(stormEvents[0]).toMatchObject({
      event: "request_storm_detected",
      route: "GET /api/companies/:companyId/issues",
      companyId,
      visibilityHint: "visible",
      referer: "/issues",
    });
    expect((stormEvents[0] as { queryKeys: string[] }).queryKeys).toEqual(
      expect.arrayContaining(["limit", "q", "view"]),
    );
    expect(JSON.stringify(stormEvents[0])).not.toContain("do-not-log-this");
  });

  it("keeps UUID assignee filtering behavior unchanged", async () => {
    const companyId = randomUUID();
    const assigneeAgentId = randomUUID();
    const otherAgentId = randomUUID();
    const assignedIssueId = randomUUID();
    const otherIssueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: uniqueIssuePrefix(),
      requireBoardApprovalForNewAgents: false,
    });
    await seedCloudTenantMember(companyId);
    await db.insert(agents).values([
      {
        id: assigneeAgentId,
        companyId,
        name: "Assignee",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: otherAgentId,
        companyId,
        name: "Other",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
    ]);
    await db.insert(issues).values([
      {
        id: assignedIssueId,
        companyId,
        title: "Assigned issue",
        status: "todo",
        priority: "medium",
        assigneeAgentId,
      },
      {
        id: otherIssueId,
        companyId,
        title: "Other issue",
        status: "todo",
        priority: "medium",
        assigneeAgentId: otherAgentId,
      },
    ]);

    const app = createApp(companyId);
    const res = await request(app)
      .get(`/api/companies/${companyId}/issues`)
      .query({ status: "todo", assigneeAgentId, limit: "20" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.map((issue: { id: string }) => issue.id)).toEqual([assignedIssueId]);
  });

  it("returns 422 for malformed assigneeAgentId filters", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: uniqueIssuePrefix(),
      requireBoardApprovalForNewAgents: false,
    });
    await seedCloudTenantMember(companyId);

    const app = createApp(companyId);
    const res = await request(app)
      .get(`/api/companies/${companyId}/issues`)
      .query({ status: "todo", assigneeAgentId: "bad", limit: "20" });

    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({
      error: "assigneeAgentId must be a UUID or 'null'",
    });
  });

  it("returns opt-in live descendant counts for offscreen live descendants only", async () => {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    const agentId = randomUUID();
    const otherAgentId = randomUUID();
    const rootIssueId = randomUUID();
    const childIssueId = randomUUID();
    const grandchildIssueId = randomUUID();
    const hiddenChildIssueId = randomUUID();
    const crossCompanyChildIssueId = randomUUID();
    const rootRunId = randomUUID();
    const grandchildRunId = randomUUID();
    const hiddenRunId = randomUUID();
    const crossCompanyRunId = randomUUID();

    await db.insert(companies).values([
      {
        id: companyId,
        name: "Paperclip",
        issuePrefix: uniqueIssuePrefix(),
        requireBoardApprovalForNewAgents: false,
      },
      {
        id: otherCompanyId,
        name: "Other Company",
        issuePrefix: uniqueIssuePrefix(),
        requireBoardApprovalForNewAgents: false,
      },
    ]);
    await seedCloudTenantMember(companyId);
    await db.insert(agents).values([
      {
        id: agentId,
        companyId,
        name: "Assignee",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: otherAgentId,
        companyId: otherCompanyId,
        name: "Other",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
    ]);
    await db.insert(heartbeatRuns).values([
      {
        id: rootRunId,
        companyId,
        agentId,
        status: "running",
        contextSnapshot: { issueId: rootIssueId },
      },
      {
        id: grandchildRunId,
        companyId,
        agentId,
        status: "queued",
        contextSnapshot: { issueId: grandchildIssueId },
      },
      {
        id: hiddenRunId,
        companyId,
        agentId,
        status: "running",
        contextSnapshot: { issueId: hiddenChildIssueId },
      },
      {
        id: crossCompanyRunId,
        companyId: otherCompanyId,
        agentId: otherAgentId,
        status: "running",
        contextSnapshot: { issueId: crossCompanyChildIssueId },
      },
    ]);
    await db.insert(issues).values([
      {
        id: rootIssueId,
        companyId,
        title: "Blocked parent",
        status: "blocked",
        priority: "critical",
        executionRunId: rootRunId,
        assigneeAgentId: agentId,
      },
      {
        id: childIssueId,
        companyId,
        title: "Offscreen child",
        status: "todo",
        priority: "medium",
        parentId: rootIssueId,
        assigneeAgentId: agentId,
      },
      {
        id: grandchildIssueId,
        companyId,
        title: "Offscreen live grandchild",
        status: "todo",
        priority: "medium",
        parentId: childIssueId,
        executionRunId: grandchildRunId,
        assigneeAgentId: agentId,
      },
      {
        id: hiddenChildIssueId,
        companyId,
        title: "Hidden live child",
        status: "todo",
        priority: "medium",
        parentId: rootIssueId,
        executionRunId: hiddenRunId,
        hiddenAt: new Date("2026-07-02T00:00:00.000Z"),
        assigneeAgentId: agentId,
      },
      {
        id: crossCompanyChildIssueId,
        companyId: otherCompanyId,
        title: "Cross-company live child",
        status: "todo",
        priority: "medium",
        parentId: rootIssueId,
        executionRunId: crossCompanyRunId,
        assigneeAgentId: otherAgentId,
      },
    ]);

    const app = createApp(companyId);
    const withoutSummary = await request(app)
      .get(`/api/companies/${companyId}/issues`)
      .query({ status: "blocked", limit: "20" });

    expect(withoutSummary.status, JSON.stringify(withoutSummary.body)).toBe(200);
    expect(withoutSummary.body).toHaveLength(1);
    expect(withoutSummary.body[0].id).toBe(rootIssueId);
    expect(withoutSummary.body[0].liveDescendantCount).toBeUndefined();

    const withSummary = await request(app)
      .get(`/api/companies/${companyId}/issues`)
      .query({ status: "blocked", includeLiveDescendantSummary: "true", limit: "20" });

    expect(withSummary.status, JSON.stringify(withSummary.body)).toBe(200);
    expect(withSummary.body).toHaveLength(1);
    expect(withSummary.body[0]).toMatchObject({
      id: rootIssueId,
      liveDescendantCount: 1,
    });
  });

  it("does not recurse forever when live descendant summaries encounter a parent cycle", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const parentIssueId = randomUUID();
    const childIssueId = randomUUID();
    const runId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: uniqueIssuePrefix(),
      requireBoardApprovalForNewAgents: false,
    });
    await seedCloudTenantMember(companyId);
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Assignee",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      contextSnapshot: { issueId: childIssueId },
    });
    await db.insert(issues).values([
      {
        id: parentIssueId,
        companyId,
        title: "Cycle parent",
        status: "blocked",
        priority: "medium",
        parentId: childIssueId,
        assigneeAgentId: agentId,
      },
      {
        id: childIssueId,
        companyId,
        title: "Cycle live child",
        status: "in_progress",
        priority: "medium",
        parentId: parentIssueId,
        executionRunId: runId,
        assigneeAgentId: agentId,
      },
    ]);

    const app = createApp(companyId);
    const res = await request(app)
      .get(`/api/companies/${companyId}/issues`)
      .query({ status: "blocked", includeLiveDescendantSummary: "true", limit: "20" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0]).toMatchObject({
      id: parentIssueId,
      liveDescendantCount: 1,
    });
  });

  it("returns exactly the requested ids in one read, matching per-id detail GETs (G21)", async () => {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    const agentId = randomUUID();
    const plain = randomUUID();
    const conversation = randomUUID();
    const foreign = randomUUID();
    await db.insert(companies).values([
      { id: companyId, name: "Exact ids", issuePrefix: uniqueIssuePrefix() },
      { id: otherCompanyId, name: "Other", issuePrefix: uniqueIssuePrefix() },
    ]);
    await seedCloudTenantMember(companyId);
    await db.insert(agents).values({ id: agentId, companyId, name: "Conversation agent", role: "engineer", status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    await db.insert(issues).values([
      ...Array.from({ length: 5 }, (_, i) => ({ companyId, title: `Unrequested ${i}`, status: "todo" as const })),
      { id: plain, companyId, title: "Plain", status: "in_progress" as const },
      { id: conversation, companyId, title: "Conversation", status: "todo" as const, assigneeAgentId: agentId, conversationAgentId: agentId, conversationUserId: "cloud-user-1", conversationState: "active" as const },
      { id: foreign, companyId: otherCompanyId, title: "Foreign", status: "todo" as const },
    ]);
    const app = createApp(companyId);
    const base = `/api/companies/${companyId}/issues`;
    // The default browse list hides conversation issues; a per-id GET does not.
    expect((await request(app).get(base).expect(200)).body.map((row: { id: string }) => row.id)).not.toContain(conversation);
    const rows = (await request(app).get(`${base}?ids=${[conversation, plain, foreign].join(",")}&limit=3`).expect(200)).body as Array<{ id: string; title: string; status: string }>;
    expect(rows.map((row) => row.id).sort()).toEqual([plain, conversation].sort());
    for (const row of rows) {
      const detail = (await request(app).get(`/api/issues/${row.id}`).expect(200)).body;
      expect({ id: row.id, title: row.title, status: row.status }).toEqual({ id: detail.id, title: detail.title, status: detail.status });
    }
    expect((await request(app).get(`${base}/count?ids=${plain},${conversation}`).expect(200)).body.count).toBe(2);
    await request(app).get(`${base}?ids=not-a-uuid`).expect(400);
    await request(app).get(`${base}?ids=${Array.from({ length: 51 }, () => randomUUID()).join(",")}`).expect(400);
  });
});
