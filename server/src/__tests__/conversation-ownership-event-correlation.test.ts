import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRunEvents, heartbeatRuns, issues } from "@paperclipai/db";
import { getConversationOwnershipBlocker } from "../services/conversation-continuation.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const suite = support.supported ? describe : describe.skip;

// Only the run's own adapter.invoke event can mark it as a conversation run.
suite("conversation ownership adapter.invoke correlation", () => {
  let db: ReturnType<typeof createDb>;
  let temporaryDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  const companyId = randomUUID(), otherCompanyId = randomUUID(), agentId = randomUUID(), otherAgentId = randomUUID();
  let issueNumber = 0;

  beforeAll(async () => {
    temporaryDb = await startEmbeddedPostgresTestDatabase("conversation-ownership-events-");
    db = createDb(temporaryDb.connectionString);
    await db.insert(companies).values([
      { id: companyId, name: "Owner", issuePrefix: `W${companyId.slice(0, 6)}` },
      { id: otherCompanyId, name: "Other", issuePrefix: `X${otherCompanyId.slice(0, 6)}` },
    ]);
    await db.insert(agents).values([
      { id: agentId, companyId, name: "Runner", role: "engineer", status: "idle", adapterType: "process",
        adapterConfig: {}, runtimeConfig: {}, permissions: {} },
      { id: otherAgentId, companyId: otherCompanyId, name: "Other", role: "engineer", status: "idle", adapterType: "process",
        adapterConfig: {}, runtimeConfig: {}, permissions: {} },
    ]);
  }, 60_000);

  afterAll(async () => { await temporaryDb?.cleanup(); });

  // A failed legacy run whose process (this test worker) is still alive.
  async function seedOwnedIssue() {
    const issueId = randomUUID(), runId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, title: "Owned", status: "in_progress", issueNumber: ++issueNumber });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "assignment",
      triggerDetail: "system", status: "failed", runtimeMode: "legacy", contextSnapshot: { issueId },
      processPid: process.pid, nextEventSeq: 2 });
    return { issueId, runId };
  }

  async function invoke(input: { company?: string; agent?: string; runId: string; eventType?: string; adapterType?: string }) {
    await db.insert(heartbeatRunEvents).values({ companyId: input.company ?? companyId, agentId: input.agent ?? agentId,
      runId: input.runId, seq: 1, eventType: input.eventType ?? "adapter.invoke",
      payload: { adapterType: input.adapterType ?? "codex_local" } });
  }

  it("blocks on the run's own conversation adapter.invoke event", async () => {
    const { issueId, runId } = await seedOwnedIssue();
    await invoke({ runId });
    expect(await getConversationOwnershipBlocker(db, companyId, issueId)).toMatchObject({
      runId, agentId, cause: "execution_owner_active",
    });
  });

  it("ignores a conversation event that belongs to another run", async () => {
    const { issueId } = await seedOwnedIssue();
    const { runId: otherRunId } = await seedOwnedIssue();
    await invoke({ runId: otherRunId });
    expect(await getConversationOwnershipBlocker(db, companyId, issueId)).toBeNull();
  });

  it("ignores a non-conversation adapter and other event types", async () => {
    const { issueId: processIssue, runId: processRun } = await seedOwnedIssue();
    await invoke({ runId: processRun, adapterType: "process" });
    expect(await getConversationOwnershipBlocker(db, companyId, processIssue)).toBeNull();
    const { issueId: resultIssue, runId: resultRun } = await seedOwnedIssue();
    await invoke({ runId: resultRun, eventType: "adapter.result" });
    expect(await getConversationOwnershipBlocker(db, companyId, resultIssue)).toBeNull();
  });

  it("ignores an event recorded under another company", async () => {
    const { issueId, runId } = await seedOwnedIssue();
    await invoke({ runId, company: otherCompanyId, agent: otherAgentId });
    expect(await getConversationOwnershipBlocker(db, companyId, issueId)).toBeNull();
  });
});
