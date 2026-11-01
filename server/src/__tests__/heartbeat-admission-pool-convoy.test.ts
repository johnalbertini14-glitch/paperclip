import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests,
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      execute: vi.fn(async () => ({
        exitCode: 0,
        signal: null,
        timedOut: false,
        errorMessage: null,
        summary: "Admission pool convoy test run.",
        provider: "test",
        model: "test-model",
      })),
    })),
  };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const PROBE_APP = "paperclip-admission-pool-probe";

// Production convoy (2026-10-31): the issue-lock admission transaction read
// through the pool while every other pool connection waited FOR UPDATE on the
// same issue row, so the holder never got a connection back. A one-connection
// pool makes any pool read under the lock stall deterministically.
describeEmbeddedPostgres("heartbeat wake admission under a saturated pool", () => {
  let db!: ReturnType<typeof createDb>;
  let probeDb!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-heartbeat-admission-pool-");
    db = createDb(tempDb.connectionString);
    probeDb = createDb(tempDb.connectionString, { maxConnections: 1, applicationName: PROBE_APP });
  }, 20_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("admits a queued issue wake without a second pool connection while holding the issue lock", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Admission under a full pool",
      status: "todo",
      priority: "medium",
      assigneeAgentId: agentId,
      responsibleUserId: "responsible-user",
    });

    const heartbeat = heartbeatService(probeDb);
    const wake = heartbeat.wakeup(agentId, {
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: { issueId },
      contextSnapshot: { issueId, wakeReason: "issue_assigned" },
      requestedByActorType: "system",
      requestedByActorId: "test",
    });
    const outcome = await Promise.race([
      wake.then(() => "admitted" as const),
      new Promise<"stalled">((resolve) => setTimeout(() => resolve("stalled"), 8_000)),
    ]);
    if (outcome === "stalled") {
      // Release the stalled holder so the suite can tear down.
      await db.execute(sql`select pg_terminate_backend(pid) from pg_stat_activity where application_name = ${PROBE_APP}`);
      await wake.catch(() => undefined);
    }
    expect(outcome).toBe("admitted");

    const [request] = await db
      .select({ status: agentWakeupRequests.status, runId: agentWakeupRequests.runId })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId));
    expect(request?.runId).toBeTruthy();
    const [run] = await db
      .select({ responsibleUserId: heartbeatRuns.responsibleUserId })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, request!.runId!));
    expect(run?.responsibleUserId).toBe("responsible-user");
    await drainHeartbeatRunsToQuiescence(probeDb, heartbeat);
  }, 30_000);
});
