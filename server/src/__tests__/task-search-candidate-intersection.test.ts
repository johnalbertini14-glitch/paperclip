import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { companies, createDb, documents, issueComments, issueDocuments, issues } from "@paperclipai/db";
import { parseTaskSearch, taskSearchCtes } from "../services/task-search.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const suite = support.supported ? describe : describe.skip;

// Literal candidates are the per-token intersection; every token may come from
// a different field, comment or document, and identifier prefixes still match.
suite("task search literal candidates", () => {
  let db: ReturnType<typeof createDb>;
  let temporaryDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  const companyId = randomUUID(), otherCompanyId = randomUUID();
  const ids: Record<string, string> = {};
  let issueNumber = 0;

  async function issue(name: string, values: Partial<typeof issues.$inferInsert> = {}, company = companyId) {
    const id = randomUUID();
    ids[name] = id;
    await db.insert(issues).values({ id, companyId: company, title: "Plain task", issueNumber: ++issueNumber, ...values });
    return id;
  }

  beforeAll(async () => {
    temporaryDb = await startEmbeddedPostgresTestDatabase("task-search-candidates-");
    db = createDb(temporaryDb.connectionString);
    await db.execute(sql.raw("CREATE EXTENSION IF NOT EXISTS pg_trgm"));
    await db.execute(sql.raw("CREATE EXTENSION IF NOT EXISTS fuzzystrmatch"));
    await db.insert(companies).values([
      { id: companyId, name: "Search", issuePrefix: "SRCH" },
      { id: otherCompanyId, name: "Other", issuePrefix: "OTHR" },
    ]);
    await issue("titleOnly", { title: "Zephyr quartz" });
    await issue("split", { title: "Zephyr widget", description: "notes about quartz" });
    const viaComment = await issue("viaComment", { title: "Zephyr board" });
    await db.insert(issueComments).values({ companyId, issueId: viaComment, body: "the marlin step failed" });
    const viaDocument = await issue("viaDocument", { title: "Quartz plan" });
    const documentId = randomUUID();
    await db.insert(documents).values({ id: documentId, companyId, title: "Marlin notes", latestBody: "nothing", format: "markdown" });
    await db.insert(issueDocuments).values({ companyId, issueId: viaDocument, documentId, key: "plan" });
    await issue("oneToken", { title: "Zephyr only" });
    await issue("hidden", { title: "Zephyr quartz hidden", hiddenAt: new Date() });
    await issue("otherCompany", { title: "Zephyr quartz elsewhere" }, otherCompanyId);
    await issue("identifier", { title: "Unrelated", identifier: "SRCH-4242" });
    await issue("shortWord", { title: "UI zephyr polish" });
    await issue("shortInside", { title: "Build zephyr pipeline" });
  }, 60_000);

  afterAll(async () => { await temporaryDb?.cleanup(); });

  async function literal(q: string) {
    const rows = await db.execute(sql`
      ${taskSearchCtes(companyId, parseTaskSearch(q))}
      SELECT id FROM literal_matches
    `) as unknown as Array<{ id: string }>;
    const byId = new Map(Object.entries(ids).map(([name, id]) => [id, name]));
    return rows.map((row) => byId.get(row.id) ?? row.id).sort();
  }

  it("keeps issues whose tokens are covered by title, description, comment or document", async () => {
    expect(await literal("zephyr quartz")).toEqual(["split", "titleOnly"]);
    expect(await literal("zephyr marlin")).toEqual(["viaComment"]);
    expect(await literal("quartz marlin")).toEqual(["viaDocument"]);
  });

  it("drops issues that match only some tokens, hidden issues and other companies", async () => {
    expect(await literal("zephyr quartz")).not.toContain("oneToken");
    expect(await literal("zephyr quartz")).not.toContain("hidden");
    expect(await literal("zephyr quartz")).not.toContain("otherCompany");
  });

  it("keeps identifier prefix matches that cover no token", async () => {
    expect(await literal("srch-4242")).toEqual(["identifier"]);
    expect(await literal("srch-42")).toEqual(["identifier"]);
    // "srch4242" is no substring of "SRCH-4242"; only the identifier branch keeps it.
    expect(await literal("srch4242")).toEqual(["identifier"]);
  });

  it("requires short tokens to start a word", async () => {
    expect(await literal("ui zephyr")).toEqual(["shortWord"]);
  });
});
