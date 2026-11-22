import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { companies, createDb, documents, issueComments, issueDocuments, issues } from "@paperclipai/db";
import { parseTaskSearch, taskSearchCtes } from "../services/task-search.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const suite = support.supported ? describe : describe.skip;

// Multi-token candidates are chained longest token first. Every matched row must
// still carry the comment/document flags of the full (unchained) scan.
suite("task search candidate chain", () => {
  let db: ReturnType<typeof createDb>;
  let temporaryDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  const companyId = randomUUID();
  const ids: Record<string, string> = {};
  let issueNumber = 0;

  async function issue(name: string, values: Partial<typeof issues.$inferInsert> = {}) {
    const id = randomUUID();
    ids[name] = id;
    await db.insert(issues).values({ id, companyId, title: "Plain task", issueNumber: ++issueNumber, ...values });
    return id;
  }
  async function comment(issueId: string, body: string) {
    await db.insert(issueComments).values({ companyId, issueId, body });
  }
  async function document(issueId: string, title: string, latestBody = "nothing") {
    const documentId = randomUUID();
    await db.insert(documents).values({ id: documentId, companyId, title, latestBody, format: "markdown" });
    await db.insert(issueDocuments).values({ companyId, issueId, documentId, key: `doc-${documentId.slice(0, 8)}` });
  }

  beforeAll(async () => {
    temporaryDb = await startEmbeddedPostgresTestDatabase("task-search-chain-");
    db = createDb(temporaryDb.connectionString);
    await db.execute(sql.raw("CREATE EXTENSION IF NOT EXISTS pg_trgm"));
    await db.execute(sql.raw("CREATE EXTENSION IF NOT EXISTS fuzzystrmatch"));
    await db.insert(companies).values({ id: companyId, name: "Chain", issuePrefix: "CHN" });
    const chain = await issue("chain", { title: "Quartzite board" });
    await comment(chain, "the zephyr step failed");
    await document(chain, "Marlin notes");
    const laterOnly = await issue("laterOnly");
    await comment(laterOnly, "zephyr and marlin");
    await document(laterOnly, "Marlin zephyr");
    const fuzzyRow = await issue("fuzzyRow", { title: "Quartzite marlin" });
    await comment(fuzzyRow, "marlin notes");
    await document(fuzzyRow, "Marlin plan");
  }, 60_000);

  afterAll(async () => { await temporaryDb?.cleanup(); });

  async function matched(q: string) {
    const rows = await db.execute(sql`
      ${taskSearchCtes(companyId, parseTaskSearch(q))}
      SELECT id, comment_match, document_match, comment_coverage, document_coverage,
        issue_coverage, token_coverage, fuzzy_title
      FROM matched
    `) as unknown as Array<Record<string, unknown> & { id: string }>;
    const byId = new Map(Object.entries(ids).map(([name, id]) => [id, name]));
    return rows.map(({ id, ...flags }) => ({ name: byId.get(id) ?? id, ...flags }))
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  it("keeps a row whose later tokens match only in a comment or document, with full flags", async () => {
    // Longest token "quartzite" is second in the query, so chain step and ord differ.
    expect(await matched("zephyr quartzite marlin")).toEqual([{
      name: "chain", comment_match: true, document_match: true, comment_coverage: 1, document_coverage: 1,
      issue_coverage: 1, token_coverage: 3, fuzzy_title: false,
    }]);
  });

  it("drops rows that match the later tokens but not the first one", async () => {
    expect((await matched("marlin zephyr quartzite")).map((row) => row.name)).toEqual(["chain"]);
    expect((await matched("marlin zephyr")).map((row) => row.name)).toEqual(["chain", "laterOnly"]);
  });

  it("gives fuzzy rows the comment and document flags of the full scan", async () => {
    expect(await matched("quartzitx marlin")).toEqual([{
      name: "fuzzyRow", comment_match: true, document_match: true, comment_coverage: 1, document_coverage: 1,
      issue_coverage: 1, token_coverage: 1, fuzzy_title: true,
    }]);
  });
});
