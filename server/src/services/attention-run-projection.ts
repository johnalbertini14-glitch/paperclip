import { sql, type SQL } from "drizzle-orm";
import { heartbeatRuns } from "@paperclipai/db";

// Share only in-flight internal timestamp projections, never actor-specific feed
// data or completed reads. Routes/services construct attentionService(db) separately.
export interface AttentionRunProjectionRow {
  agentId: string;
  runKey: string | null;
  createdAt: Date;
}

type Projection = AttentionRunProjectionRow[];
type CompanyState = {
  tail: Promise<unknown>;
  pending: Map<string, Promise<Projection>>;
};

export function createAttentionRunProjectionMemo() {
  const databases = new WeakMap<object, Map<string, CompanyState>>();
  return (db: object, companyId: string, key: string, load: () => PromiseLike<Projection>): Promise<Projection> => {
    let companies = databases.get(db);
    if (!companies) {
      companies = new Map();
      databases.set(db, companies);
    }
    let state = companies.get(companyId);
    if (!state) {
      state = { tail: Promise.resolve(), pending: new Map() };
      companies.set(companyId, state);
    }
    const pending = state.pending.get(key);
    if (pending) return pending;
    // Different key sets also serialize per company; a facet burst cannot launch
    // multiple JSONB scans. Failures must not poison later work or be cached.
    const result = state.tail.then(() => load());
    state.tail = result.catch(() => undefined);
    state.pending.set(key, result);
    const settled = () => {
      state.pending.delete(key);
      if (state.pending.size === 0) companies.delete(companyId);
    };
    void result.then(settled, settled);
    return result;
  };
}

export const memoAttentionRunProjection = createAttentionRunProjectionMemo();

// Latest newer-run timestamp per exact failed (agentId, key) pair, key = issueId
// first, taskId fallback, null = unresolved. Every branch is a LIMIT 1 probe on
// an existing expression index; see attention.ts for the production measurement.
export function attentionNewerRunsSql(
  companyId: string,
  pairs: ReadonlyArray<readonly [agentId: string, key: string | null]>,
  oldestFailedRunCreatedAt: Date,
): SQL {
  const since = oldestFailedRunCreatedAt.toISOString();
  const window = sql`h.company_id = ${companyId} and h.agent_id = p.agent_id and h.created_at > ${since}::timestamptz`;
  return sql`
    select p.agent_id as "agentId", p.k as "runKey", greatest(a.ts, b.ts, c.ts, d.ts) as "createdAt"
    from (values ${sql.join(pairs.map(([agentId, key]) => sql`(${agentId}::uuid, ${key}::text)`), sql`, `)}) as p(agent_id, k)
    left join lateral (
      select h.created_at as ts from ${heartbeatRuns} h
      where p.k is not null and (h.context_snapshot ->> 'issueId') = p.k and ${window}
      order by h.created_at desc limit 1) a on true
    left join lateral (
      select h.created_at as ts from ${heartbeatRuns} h
      where p.k is not null and (h.context_snapshot ->> 'taskId') = p.k and ${window}
        and exists (
          select 1 from ${heartbeatRuns} h2
          where h2.company_id = ${companyId} and (h2.context_snapshot ->> 'issueId') is null
            and h2.created_at = h.created_at and h2.id::text = h.id::text
          offset 0)
      order by h.created_at desc limit 1) b on true
    left join lateral (
      select h.created_at as ts from ${heartbeatRuns} h
      where p.k is null and (h.context_snapshot ->> 'issueId') = '' and ${window}
      order by h.created_at desc limit 1) c on true
    left join lateral (
      select h.created_at as ts from ${heartbeatRuns} h
      where p.k is null and (h.context_snapshot ->> 'issueId') is null
        and coalesce(h.context_snapshot ->> 'taskId', '') = '' and ${window}
      order by h.created_at desc limit 1) d on true
  `;
}
