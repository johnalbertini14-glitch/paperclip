import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, costEvents, createDb } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { agentService } from "../services/agents.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping agent list service tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("agentService.list", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  const companyId = randomUUID();
  const ids = { manager: randomUUID(), worker: randomUUID(), orphan: randomUUID(), retired: randomUUID() };

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-agent-list-");
    db = createDb(tempDb.connectionString);
    await db.insert(companies).values({ id: companyId, name: "List Co", issuePrefix: "LST", requireBoardApprovalForNewAgents: false });
    // The terminated manager is not listed, but its child's org-chain health
    // must still see it.
    await db.insert(agents).values([
      { id: ids.retired, companyId, name: "Retired", status: "terminated" },
      { id: ids.manager, companyId, name: "Manager", status: "idle" },
      { id: ids.worker, companyId, name: "Worker", status: "idle", reportsTo: ids.manager },
      { id: ids.orphan, companyId, name: "Orphan", status: "idle", reportsTo: ids.retired },
    ]);
    await db.insert(costEvents).values({
      companyId,
      agentId: ids.worker,
      provider: "test",
      model: "m",
      costCents: 125,
      occurredAt: new Date(),
    });
  }, 60_000);


  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("lists non-terminated agents with spend and org-chain health from the full company roster", async () => {
    const rows = await agentService(db).list(companyId);
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect([...byId.keys()].sort()).toEqual([ids.manager, ids.worker, ids.orphan].sort());
    expect(byId.get(ids.worker)?.spentMonthlyCents).toBe(125);
    expect(byId.get(ids.manager)?.spentMonthlyCents).toBe(0);
    expect(byId.get(ids.worker)?.orgChainHealth?.status).toBe("healthy");
    expect(byId.get(ids.orphan)?.orgChainHealth?.status).toBe("invalid_org_chain");
  });

  it("includes terminated agents on request", async () => {
    const rows = await agentService(db).list(companyId, { includeTerminated: true });
    expect(rows.map((row) => row.id).sort()).toEqual(Object.values(ids).sort());
    expect(rows.find((row) => row.id === ids.retired)?.status).toBe("terminated");
  });

  it("reads the agents table once per list", async () => {
    const select = db.select.bind(db);
    const fromTables: unknown[] = [];
    const counted = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== "select") return Reflect.get(target, prop, receiver);
        return (...args: Parameters<typeof select>) => {
          const builder = select(...args);
          const from = builder.from.bind(builder);
          return Object.assign(builder, {
            from: (table: unknown) => {
              fromTables.push(table);
              return from(table as never);
            },
          });
        };
      },
    });
    await agentService(counted).list(companyId);
    expect(fromTables.filter((table) => table === agents)).toHaveLength(1);
  });
});
