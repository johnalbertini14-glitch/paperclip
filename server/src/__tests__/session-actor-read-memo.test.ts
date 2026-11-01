import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { companyMemberships, instanceUserRoles } from "@paperclipai/db";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";

function createDb(state: { memberships: Array<{ companyId: string; membershipRole: string; status: string }>; admin: boolean }) {
  const counts = { select: 0 };
  const db = {
    select: () => {
      counts.select += 1;
      return {
        from(table: unknown) {
          return {
            where() {
              if (table === instanceUserRoles) return Promise.resolve(state.admin ? [{ id: "role-1" }] : []);
              if (table === companyMemberships) return Promise.resolve(state.memberships.map((row) => ({ ...row })));
              return Promise.resolve([]);
            },
          };
        },
      };
    },
  } as any;
  return { db, counts };
}

function createApp(db: any, resolveSession: (req: express.Request) => Promise<any>) {
  const app = express();
  app.use(express.json());
  // supertest binds a new ephemeral port per request; pin Host like a real proxy does.
  app.use((req, _res, next) => {
    req.headers.host = "paperclip.test";
    next();
  });
  app.use(actorMiddleware(db, { deploymentMode: "authenticated", resolveSession }));
  app.get("/actor", (req, res) => {
    res.json(req.actor);
  });
  app.post("/actor", (req, res) => {
    res.json(req.actor);
  });
  app.get("/mutate-actor", (req, res) => {
    req.actor.companyIds?.push("injected");
    req.actor.memberships?.push({ companyId: "injected" });
    res.json(req.actor);
  });
  app.use(errorHandler);
  return app;
}

const session = {
  session: { id: "session-1", userId: "user-1" },
  user: { id: "user-1", email: "board@example.com", name: "Board" },
};

describe("session actor read memo", () => {
  it("shares one session resolution across concurrent reads with the same cookie", async () => {
    const { db, counts } = createDb({ memberships: [{ companyId: "c1", membershipRole: "owner", status: "active" }], admin: true });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const resolveSession = vi.fn(async () => {
      await gate;
      return session;
    });
    const app = createApp(db, resolveSession);
    const pending = Array.from({ length: 6 }, () =>
      request(app).get("/actor").set("Cookie", "paperclip-default.session_token=abc").then((res) => res));
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    const responses = await Promise.all(pending);
    for (const res of responses) {
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        type: "board",
        userId: "user-1",
        sessionId: "session-1",
        companyIds: ["c1"],
        isInstanceAdmin: true,
        source: "session",
      });
    }
    expect(resolveSession).toHaveBeenCalledTimes(1);
    expect(counts.select).toBe(2);
  });

  it("returns the same actor as an unmemoized resolution", async () => {
    const state = { memberships: [{ companyId: "c1", membershipRole: "member", status: "active" }], admin: false };
    const memoApp = createApp(createDb(state).db, async () => session);
    const freshApp = createApp(createDb(state).db, async () => session);
    const memo = await request(memoApp).get("/actor").set("Cookie", "t=1");
    const fresh = await request(freshApp).post("/actor").set("Cookie", "t=1").send({});
    expect(memo.body).toEqual(fresh.body);
    expect(memo.body.memberships).toEqual([{ companyId: "c1", membershipRole: "member", status: "active" }]);
  });

  it("never memoizes mutations", async () => {
    const { db } = createDb({ memberships: [], admin: false });
    const resolveSession = vi.fn(async () => session);
    const app = createApp(db, resolveSession);
    await request(app).post("/actor").set("Cookie", "t=1").send({});
    await request(app).post("/actor").set("Cookie", "t=1").send({});
    await request(app).get("/actor").set("Cookie", "t=1");
    await request(app).post("/actor").set("Cookie", "t=1").send({});
    expect(resolveSession).toHaveBeenCalledTimes(4);
  });

  it("keys by cookie and skips requests without one", async () => {
    const { db } = createDb({ memberships: [], admin: false });
    const resolveSession = vi.fn(async (req: express.Request) =>
      req.header("cookie") === "t=other" ? { ...session, user: { ...session.user, id: "user-2" }, session: { id: "s2", userId: "user-2" } } : session);
    const app = createApp(db, resolveSession);
    const a = await request(app).get("/actor").set("Cookie", "t=1");
    const b = await request(app).get("/actor").set("Cookie", "t=other");
    await request(app).get("/actor");
    await request(app).get("/actor");
    expect(a.body.userId).toBe("user-1");
    expect(b.body.userId).toBe("user-2");
    expect(resolveSession).toHaveBeenCalledTimes(4);
  });

  it("does not reuse an anonymous result or a failed resolution", async () => {
    const { db } = createDb({ memberships: [], admin: false });
    const resolveSession = vi.fn()
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValue(session);
    const app = createApp(db, resolveSession);
    const anon = await request(app).get("/actor").set("Cookie", "t=1");
    const failed = await request(app).get("/actor").set("Cookie", "t=1");
    const ok = await request(app).get("/actor").set("Cookie", "t=1");
    expect(anon.body.type).toBe("none");
    expect(failed.body.type).toBe("none");
    expect(ok.body.type).toBe("board");
    expect(resolveSession).toHaveBeenCalledTimes(3);
  });

  it("expires after the read window so revocation and membership changes apply", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const state = { memberships: [{ companyId: "c1", membershipRole: "owner", status: "active" }], admin: false };
      const { db } = createDb(state);
      let current: any = session;
      const app = createApp(db, async () => current);
      expect((await request(app).get("/actor").set("Cookie", "t=1")).body.companyIds).toEqual(["c1"]);
      state.memberships = [];
      current = null;
      expect((await request(app).get("/actor").set("Cookie", "t=1")).body.type).toBe("board");
      vi.setSystemTime(Date.now() + 2_001);
      expect((await request(app).get("/actor").set("Cookie", "t=1")).body.type).toBe("none");
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives each request its own actor copy", async () => {
    const { db } = createDb({ memberships: [{ companyId: "c1", membershipRole: "owner", status: "active" }], admin: false });
    const app = createApp(db, async () => session);
    await request(app).get("/mutate-actor").set("Cookie", "t=1");
    const next = await request(app).get("/actor").set("Cookie", "t=1").set("x-paperclip-run-id", "run-9");
    expect(next.body.companyIds).toEqual(["c1"]);
    expect(next.body.memberships).toEqual([{ companyId: "c1", membershipRole: "owner", status: "active" }]);
    expect(next.body.runId).toBe("run-9");
  });
});
