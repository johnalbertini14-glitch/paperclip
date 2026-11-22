import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QueryClient } from "@tanstack/react-query";
import {
  createCoalescingQueryClient,
  createInvalidationBatcher,
} from "./query-invalidation-batcher";
import { LIVE_AGGREGATE_THROTTLES } from "../context/LiveUpdatesProvider";
import { queryKeys } from "./queryKeys";

function fakeClient() {
  const calls: unknown[] = [];
  const client = {
    invalidateQueries: vi.fn((filters?: unknown) => {
      calls.push(filters);
      return Promise.resolve();
    }),
  };
  return { client, calls };
}

describe("createInvalidationBatcher", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it("marks queries stale without refetching when the tab hides before flush", async () => {
    const { client } = fakeClient();
    const batcher = createInvalidationBatcher(client);
    const pending = batcher.schedule({ queryKey: ["dashboard", "c1"] });
    vi.stubGlobal("document", { visibilityState: "hidden" });
    await batcher.flush();
    await pending;
    expect(client.invalidateQueries).toHaveBeenCalledExactlyOnceWith({ queryKey: ["dashboard", "c1"], refetchType: "none" });
  });

  it("coalesces repeated invalidations of the same key into one call per window", () => {
    const { client } = fakeClient();
    const batcher = createInvalidationBatcher(client, 300);

    for (let i = 0; i < 20; i++) batcher.schedule({ queryKey: ["dashboard", "c1"] });
    expect(client.invalidateQueries).not.toHaveBeenCalled(); // nothing until flush

    vi.advanceTimersByTime(300);
    expect(client.invalidateQueries).toHaveBeenCalledTimes(1);
    expect(client.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["dashboard", "c1"] });
  });

  it("keeps distinct keys and distinct refetchType variants separate", () => {
    const { client } = fakeClient();
    const batcher = createInvalidationBatcher(client, 300);

    batcher.schedule({ queryKey: ["a"] });
    batcher.schedule({ queryKey: ["b"] });
    batcher.schedule({ queryKey: ["a"] }); // dup of first
    batcher.schedule({ queryKey: ["a"], refetchType: "inactive" }); // distinct variant

    vi.advanceTimersByTime(300);
    expect(client.invalidateQueries).toHaveBeenCalledTimes(3);
  });

  it("never coalesces predicate-based invalidations", () => {
    const { client } = fakeClient();
    const batcher = createInvalidationBatcher(client, 300);

    // Two distinct predicate filters must both run — they can't be proven equal.
    batcher.schedule({ predicate: () => true });
    batcher.schedule({ predicate: () => false });

    vi.advanceTimersByTime(300);
    expect(client.invalidateQueries).toHaveBeenCalledTimes(2);
  });

  it("schedule() resolves only after the flush has invalidated", async () => {
    const { client } = fakeClient();
    const batcher = createInvalidationBatcher(client, 300);

    let resolved = false;
    const p = batcher.schedule({ queryKey: ["a"] }).then(() => {
      resolved = true;
    });

    await Promise.resolve();
    expect(resolved).toBe(false); // not yet — window still open
    expect(client.invalidateQueries).not.toHaveBeenCalled();

    vi.advanceTimersByTime(300);
    await p;
    expect(resolved).toBe(true);
    expect(client.invalidateQueries).toHaveBeenCalledTimes(1);
  });

  it("starts a fresh window after flushing", () => {
    const { client } = fakeClient();
    const batcher = createInvalidationBatcher(client, 300);

    batcher.schedule({ queryKey: ["a"] });
    vi.advanceTimersByTime(300);
    expect(client.invalidateQueries).toHaveBeenCalledTimes(1);

    batcher.schedule({ queryKey: ["a"] });
    vi.advanceTimersByTime(300);
    expect(client.invalidateQueries).toHaveBeenCalledTimes(2);
  });

  it("dispose cancels a pending flush", () => {
    const { client } = fakeClient();
    const batcher = createInvalidationBatcher(client, 300);

    batcher.schedule({ queryKey: ["a"] });
    batcher.dispose();
    vi.advanceTimersByTime(1000);
    expect(client.invalidateQueries).not.toHaveBeenCalled();
  });

  it("flush() invalidates immediately", () => {
    const { client } = fakeClient();
    const batcher = createInvalidationBatcher(client, 300);

    batcher.schedule({ queryKey: ["a"] });
    batcher.flush();
    expect(client.invalidateQueries).toHaveBeenCalledTimes(1);
  });
});

describe("createCoalescingQueryClient", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it("batches invalidateQueries but passes other methods straight through", () => {
    const setQueryData = vi.fn();
    const getQueryData = vi.fn(() => ({ some: "data" }));
    const realInvalidate = vi.fn(() => Promise.resolve());
    const real = { invalidateQueries: realInvalidate, setQueryData, getQueryData } as unknown as QueryClient;

    const batcher = createInvalidationBatcher(
      { invalidateQueries: realInvalidate } as unknown as QueryClient,
      300,
    );
    const proxied = createCoalescingQueryClient(real, batcher);

    // setQueryData / getQueryData pass through immediately.
    proxied.setQueryData(["k"], 1);
    expect(setQueryData).toHaveBeenCalledWith(["k"], 1);
    expect(proxied.getQueryData(["k"])).toEqual({ some: "data" });

    // invalidateQueries is deferred through the batcher.
    void proxied.invalidateQueries({ queryKey: ["k"] });
    void proxied.invalidateQueries({ queryKey: ["k"] });
    expect(realInvalidate).not.toHaveBeenCalled();

    vi.advanceTimersByTime(300);
    expect(realInvalidate).toHaveBeenCalledTimes(1);
  });
});

describe("createInvalidationBatcher throttles", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const throttles = [{ queryKeyPrefix: ["sidebar-badges"], minIntervalMs: 15_000 }];
  const badgeCalls = (client: ReturnType<typeof fakeClient>["client"]) =>
    client.invalidateQueries.mock.calls.filter(([f]) => (f as { queryKey: unknown[] }).queryKey[0] === "sidebar-badges").length;

  it("refetches a throttled aggregate at most once per interval under a continuous event stream", async () => {
    const { client } = fakeClient();
    const batcher = createInvalidationBatcher(client, 300, throttles);
    // One live event every 500 ms for 40 s (S160: run/activity events never stop while agents run).
    for (let t = 0; t < 40_000; t += 500) {
      batcher.schedule({ queryKey: ["sidebar-badges", "c1"] });
      await vi.advanceTimersByTimeAsync(500);
    }
    await vi.advanceTimersByTimeAsync(15_000);
    // Unthrottled this would be ~80 flushes; spaced >= 15 s it is 0.3 s, 15.3 s, 30.3 s, then the trailing one.
    expect(badgeCalls(client)).toBe(4);
  });

  it("does not delay other keys while a throttled key is held", async () => {
    const { client } = fakeClient();
    const batcher = createInvalidationBatcher(client, 300, throttles);
    batcher.schedule({ queryKey: ["sidebar-badges", "c1"] });
    await vi.advanceTimersByTimeAsync(300);
    batcher.schedule({ queryKey: ["sidebar-badges", "c1"] });
    batcher.schedule({ queryKey: ["issues", "c1"] });
    await vi.advanceTimersByTimeAsync(300);
    expect(client.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["issues", "c1"] });
    expect(badgeCalls(client)).toBe(1);
    await vi.advanceTimersByTimeAsync(14_300); // t = 14.9 s: still within 15 s of the 0.3 s flush
    expect(badgeCalls(client)).toBe(1);
    await vi.advanceTimersByTimeAsync(400);
    expect(badgeCalls(client)).toBe(2);
  });

  it("resolves a held caller only when its invalidation runs; flush() and dispose() release it", async () => {
    const { client } = fakeClient();
    const batcher = createInvalidationBatcher(client, 300, throttles);
    batcher.schedule({ queryKey: ["sidebar-badges", "c1"] });
    await vi.advanceTimersByTimeAsync(300);
    let done = false;
    void batcher.schedule({ queryKey: ["sidebar-badges", "c1"] }).then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(done).toBe(false);
    await batcher.flush();
    expect(done).toBe(true);
    expect(badgeCalls(client)).toBe(2);

    let released = false;
    void batcher.schedule({ queryKey: ["sidebar-badges", "c1"] }).then(() => { released = true; });
    await vi.advanceTimersByTimeAsync(300);
    batcher.dispose();
    await Promise.resolve();
    expect(released).toBe(true);
    expect(badgeCalls(client)).toBe(2);
  });

  it("matches by key prefix only", async () => {
    const { client } = fakeClient();
    const batcher = createInvalidationBatcher(client, 300, throttles);
    for (let i = 0; i < 3; i++) {
      batcher.schedule({ queryKey: ["sidebar"] });
      batcher.schedule({ queryKey: ["dashboard", "c1"] });
      await vi.advanceTimersByTimeAsync(300);
    }
    expect(client.invalidateQueries).toHaveBeenCalledTimes(6);
  });
});

describe("LIVE_AGGREGATE_THROTTLES", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("holds the live-event refetch of the badge and dashboard keys, not issue lists", async () => {
    const { client } = fakeClient();
    const batcher = createInvalidationBatcher(client, 300, LIVE_AGGREGATE_THROTTLES);
    const keys = [queryKeys.sidebarBadges("c1"), queryKeys.dashboard("c1"), queryKeys.issues.list("c1")];
    for (let i = 0; i < 10; i++) {
      for (const queryKey of keys) batcher.schedule({ queryKey });
      await vi.advanceTimersByTimeAsync(1_000);
    }
    const count = (key: readonly unknown[]) =>
      client.invalidateQueries.mock.calls.filter(([f]) => JSON.stringify((f as { queryKey: unknown }).queryKey) === JSON.stringify(key)).length;
    expect(count(queryKeys.sidebarBadges("c1"))).toBe(1);
    expect(count(queryKeys.dashboard("c1"))).toBe(1);
    expect(count(queryKeys.issues.list("c1"))).toBe(10);
  });
});
