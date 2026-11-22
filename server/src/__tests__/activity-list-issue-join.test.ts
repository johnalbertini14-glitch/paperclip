import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activityLog, companies, createDb, issues } from "@paperclipai/db";
import { activityService } from "../services/activity.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const suite = support.supported ? describe : describe.skip;

suite("company activity list issue join", () => {
  let db: ReturnType<typeof createDb>;
  let temporaryDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  const companyId = randomUUID(), otherCompanyId = randomUUID();
  const visibleId = randomUUID(), hiddenId = randomUUID(), harnessId = randomUUID();
  const rows: Record<string, string> = {};

  beforeAll(async () => {
    temporaryDb = await startEmbeddedPostgresTestDatabase("activity-list-issue-join-");
    db = createDb(temporaryDb.connectionString);
    await db.insert(companies).values([
      { id: companyId, name: "Feed", issuePrefix: `F${companyId.slice(0, 6)}` },
      { id: otherCompanyId, name: "Other", issuePrefix: `O${otherCompanyId.slice(0, 6)}` },
    ]);
    await db.insert(issues).values([
      { id: visibleId, companyId, title: "Visible", status: "todo" },
      { id: hiddenId, companyId, title: "Hidden", status: "todo", hiddenAt: new Date() },
      { id: harnessId, companyId, title: "Harness", status: "todo", harnessKind: "eval" },
    ]);
    const base = Date.parse("2026-10-01T00:00:00.000Z");
    const entries: Array<[string, string, string, string]> = [
      // [key, company, entityType, entityId]
      ["visible", companyId, "issue", visibleId],
      ["hidden", companyId, "issue", hiddenId],
      ["harness", companyId, "issue", harnessId],
      ["project", companyId, "project", hiddenId],
      ["identifier", companyId, "issue", "FEED-1"],
      // Upper-case text never equalled issues.id::text, so the hidden issue does not match it.
      ["upperHidden", companyId, "issue", hiddenId.toUpperCase()],
      ["missingIssue", companyId, "issue", randomUUID()],
      ["foreign", otherCompanyId, "issue", visibleId],
    ];
    for (const [index, [key, company, entityType, entityId]] of entries.entries()) {
      const [row] = await db.insert(activityLog).values({
        companyId: company, actorType: "system", actorId: "test", action: "issue.updated",
        entityType, entityId, createdAt: new Date(base + index * 60_000),
      }).returning({ id: activityLog.id });
      rows[key] = row!.id;
    }
  }, 60_000);

  afterAll(async () => { await temporaryDb?.cleanup(); });

  it("drops hidden and harness issue rows and keeps everything else, newest first", async () => {
    const list = await activityService(db).list({ companyId });
    expect(list.map((r) => r.id)).toEqual([
      rows.missingIssue, rows.upperHidden, rows.identifier, rows.project, rows.visible,
    ]);
  });

  it("applies the limit after the visibility filter", async () => {
    const list = await activityService(db).list({ companyId, limit: 2 });
    expect(list.map((r) => r.id)).toEqual([rows.missingIssue, rows.upperHidden]);
  });

  it("keeps tenants separate", async () => {
    const list = await activityService(db).list({ companyId: otherCompanyId });
    expect(list.map((r) => r.id)).toEqual([rows.foreign]);
  });
});
