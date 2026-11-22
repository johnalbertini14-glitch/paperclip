// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { HeartbeatRun } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_DETAIL_RUN_LIST_LIMIT, useAgentDetailRuns } from "./AgentDetail";

const mockHeartbeatsApi = vi.hoisted(() => ({
  list: vi.fn(),
  get: vi.fn(),
}));

vi.mock("../api/heartbeats", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/heartbeats")>()),
  heartbeatsApi: mockHeartbeatsApi,
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function makeRun(id: string, agentId = "agent-1"): HeartbeatRun {
  return { id, agentId, companyId: "company-1", status: "succeeded", createdAt: new Date(0) } as unknown as HeartbeatRun;
}

async function flush() {
  for (let i = 0; i < 10; i++) {
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  }
}

describe("useAgentDetailRuns", () => {
  let container: HTMLDivElement;
  let root: Root;
  let result: ReturnType<typeof useAgentDetailRuns> | null;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    result = null;
    mockHeartbeatsApi.list.mockReset();
    mockHeartbeatsApi.get.mockReset();
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
  });

  function render(urlRunId: string | null) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    function Harness() {
      result = useAgentDetailRuns({ companyId: "company-1", agentId: "agent-1", urlRunId, enabled: true });
      return null;
    }
    flushSync(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Harness />
        </QueryClientProvider>,
      );
    });
  }

  it("asks the server for the newest runs only, not every run of the agent", async () => {
    mockHeartbeatsApi.list.mockResolvedValue([makeRun("run-2"), makeRun("run-1")]);
    render(null);
    await flush();
    expect(mockHeartbeatsApi.list).toHaveBeenCalledWith("company-1", "agent-1", AGENT_DETAIL_RUN_LIST_LIMIT);
    expect(AGENT_DETAIL_RUN_LIST_LIMIT).toBe(200);
    expect(mockHeartbeatsApi.get).not.toHaveBeenCalled();
    expect(result?.runDetailRuns.map((r) => r.id)).toEqual(["run-2", "run-1"]);
  });

  it("does not fetch a deep-linked run that is already in the list", async () => {
    mockHeartbeatsApi.list.mockResolvedValue([makeRun("run-2"), makeRun("run-1")]);
    render("run-1");
    await flush();
    expect(mockHeartbeatsApi.get).not.toHaveBeenCalled();
    expect(result?.runDetailRuns.map((r) => r.id)).toEqual(["run-2", "run-1"]);
  });

  it("fetches a deep-linked run older than the list and keeps it selectable", async () => {
    mockHeartbeatsApi.list.mockResolvedValue([makeRun("run-2"), makeRun("run-1")]);
    mockHeartbeatsApi.get.mockResolvedValue(makeRun("old-run"));
    render("old-run");
    await flush();
    expect(mockHeartbeatsApi.get).toHaveBeenCalledWith("old-run");
    expect(result?.runs?.map((r) => r.id)).toEqual(["run-2", "run-1"]);
    expect(result?.runDetailRuns.map((r) => r.id)).toEqual(["run-2", "run-1", "old-run"]);
  });

  it("does not add a deep-linked run that belongs to another agent", async () => {
    mockHeartbeatsApi.list.mockResolvedValue([makeRun("run-1")]);
    mockHeartbeatsApi.get.mockResolvedValue(makeRun("foreign-run", "agent-2"));
    render("foreign-run");
    await flush();
    expect(mockHeartbeatsApi.get).toHaveBeenCalledWith("foreign-run");
    expect(result?.runDetailRuns.map((r) => r.id)).toEqual(["run-1"]);
  });
});
