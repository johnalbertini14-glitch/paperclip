import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { agentRoutes, DEFAULT_COMPANY_HEARTBEAT_RUN_LIST_LIMIT } from "../routes/agents.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("company heartbeat run list default limit", { concurrent: false }, () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const companyId = randomUUID();
  const agentA = randomUUID();
  const agentB = randomUUID();
  const total = DEFAULT_COMPANY_HEARTBEAT_RUN_LIST_LIMIT + 60;
  let newestFirst: string[] = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-run-list-default-limit-");
    db = createDb(tempDb.connectionString);
    await db.insert(companies).values({
      id: companyId,
      name: "Run List",
      issuePrefix: "RLD",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values([agentA, agentB].map((id, index) => ({
      id,
      companyId,
      name: `Agent ${index}`,
      role: "engineer",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    })));
    const base = Date.parse("2026-10-01T00:00:00.000Z");
    const rows = Array.from({ length: total }, (_, index) => ({
      id: randomUUID(),
      companyId,
      // Agent B owns the newest run and every fifth run; agent A owns the rest.
      agentId: index % 5 === 0 || index === total - 1 ? agentB : agentA,
      scopeKind: "company" as const,
      invocationSource: "timer" as const,
      status: "succeeded" as const,
      createdAt: new Date(base + index * 1000),
      contextSnapshot: { wakeReason: "heartbeat_timer" },
    }));
    await db.insert(heartbeatRuns).values(rows);
    newestFirst = rows.map((row) => row.id).reverse();
  }, 120_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  function createApp() {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = { type: "agent", agentId: agentA, companyId, source: "agent_jwt" };
      next();
    });
    app.use("/api", agentRoutes(db));
    app.use(errorHandler);
    return app;
  }

  const ids = (body: Array<{ id: string }>) => body.map((run) => run.id);

  it("returns the newest default page for a company-wide list without limit", async () => {
    const response = await request(createApp()).get(`/api/companies/${companyId}/heartbeat-runs`);
    expect(response.status).toBe(200);
    expect(ids(response.body)).toEqual(newestFirst.slice(0, DEFAULT_COMPANY_HEARTBEAT_RUN_LIST_LIMIT));

    const summary = await request(createApp()).get(`/api/companies/${companyId}/heartbeat-runs?summary=true`);
    expect(ids(summary.body)).toEqual(newestFirst.slice(0, DEFAULT_COMPANY_HEARTBEAT_RUN_LIST_LIMIT));
  });

  it("keeps an explicit limit and the unbounded agent-scoped list", async () => {
    const all = await request(createApp()).get(`/api/companies/${companyId}/heartbeat-runs?limit=1000`);
    expect(ids(all.body)).toEqual(newestFirst);

    const five = await request(createApp()).get(`/api/companies/${companyId}/heartbeat-runs?limit=5`);
    expect(ids(five.body)).toEqual(newestFirst.slice(0, 5));

    const agentRuns = await request(createApp()).get(`/api/companies/${companyId}/heartbeat-runs?agentId=${agentA}`);
    const expectedA = (await db.select({ id: heartbeatRuns.id, agentId: heartbeatRuns.agentId, createdAt: heartbeatRuns.createdAt }).from(heartbeatRuns))
      .filter((row) => row.agentId === agentA)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map((row) => row.id);
    expect(expectedA.length).toBeGreaterThan(DEFAULT_COMPANY_HEARTBEAT_RUN_LIST_LIMIT);
    expect(ids(agentRuns.body)).toEqual(expectedA);
  });
});
